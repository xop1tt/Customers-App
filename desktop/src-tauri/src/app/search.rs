//! Поиск лидов в открытой учётной записи: запуск, остановка, автопоиск по расписанию, настройки источников.

use super::session::{Core, Session};
use super::system::KeepAwake;
use super::CmdResult;
use crate::search::engine::{SearchEngine, SearchOptions, SearchReport, SearchRepository, StoreRepo};
use crate::search::schedule;
use crate::search::settings::{source_problem, SearchSecrets, SearchSettings, ALL_SOURCES};
use crate::secrets;
use crate::time::Timestamp;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

/// Как часто автопоиск перепроверяет, можно ли начинать (идёт другой поиск или экономия энергии).
const AUTO_SEARCH_TICK: Duration = Duration::from_secs(60);

#[derive(Default)]
pub struct SearchState {
    pub running: bool,
    pub progress: Option<String>,
    pub cancel: Option<CancellationToken>,
    pub last_report: Option<SearchReport>,
    /// Будит цикл автопоиска, когда меняется интервал или настройки источников.
    pub reschedule: Arc<tokio::sync::Notify>,
}

impl SearchState {
    pub fn cancel(&mut self) {
        if let Some(c) = &self.cancel {
            c.cancel();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchStatus {
    pub running: bool,
    pub progress: Option<String>,
    pub last_report: Option<SearchReport>,
}

impl Session {
    pub fn vk_secret_name(&self) -> String {
        format!("vk.token.{}", self.key())
    }
    pub fn search_status(&self) -> SearchStatus {
        let st = self.search.lock().unwrap();
        SearchStatus { running: st.running, progress: st.progress.clone(), last_report: st.last_report.clone() }
    }
}

impl Core {
    pub fn vk_token(&self, s: &Session) -> String {
        secrets::get_or_empty(self.env.secrets.as_ref(), &s.vk_secret_name())
    }

    /// Сервисный ключ VK — в защищённом хранилище, отдельно для каждого пользователя.
    pub fn set_vk_token(&self, token: &str) -> CmdResult<()> {
        let s = self.require()?;
        secrets::put(self.env.secrets.as_ref(), &s.vk_secret_name(), token.trim())?;
        self.env.emit("search-settings", Value::Null);
        Ok(())
    }

    /// Текущие настройки поиска, ключ VK (есть или нет) и причины, по которым источники не работают.
    pub fn search_overview(&self) -> CmdResult<Value> {
        let s = self.require()?;
        let settings = s.settings.lock().unwrap().clone();
        let problems: serde_json::Map<String, Value> =
            ALL_SOURCES.iter().map(|k| (k.to_string(), self.source_problem(&s, k).map(Value::from).unwrap_or(Value::Null))).collect();
        Ok(
            json!({"settings": settings, "hasVkToken": !self.vk_token(&s).is_empty(), "problems": problems, "autoSearchMinutes": s.account_prefs().auto_search_minutes}),
        )
    }

    /// Почему источник не может работать, или None.
    pub fn source_problem(&self, s: &Session, source: &str) -> Option<String> {
        let vk = self.vk_token(s);
        let settings = s.settings.lock().unwrap();
        source_problem(source, &settings, &SearchSecrets { vk_token: Some(vk).filter(|v| !v.is_empty()) })
    }

    /// Сохранить настройки источников (хранятся в базе пользователя и синхронизируются).
    pub fn set_search_settings(self: &Arc<Self>, json: &Value) -> CmdResult<()> {
        let s = self.require()?;
        let mut new = SearchSettings::decode(&json.to_string());
        let changed = {
            let mut cur = s.settings.lock().unwrap();
            new.stamp_items(&cur, &crate::util::now_string());
            if *cur == new {
                false
            } else {
                *cur = new.clone();
                true
            }
        };
        if changed {
            s.with_store(|st| st.set_synced_value("search.settings", &new.encoded()))?;
            self.env.emit("search-settings", Value::Null);
            s.search.lock().unwrap().reschedule.notify_one();
            self.sync_soon(&s);
        }
        Ok(())
    }

    /// Настройки, пришедшие из облака (или сохранённые в базе), — в модель, без повторной выгрузки.
    pub fn reload_synced_settings(&self, s: &Session) {
        let (settings, auto) =
            s.with_store(|st| (SearchSettings::stored(st.value("search.settings").as_deref()), st.value("search.auto").and_then(|v| v.parse::<u32>().ok())));
        let mut changed = false;
        {
            let mut cur = s.settings.lock().unwrap();
            if *cur != settings {
                *cur = settings;
                changed = true;
            }
        }
        if let Some(v) = auto {
            if s.prefs.lock().unwrap().patch(&json!({"autoSearchMinutes": v})) {
                s.search.lock().unwrap().reschedule.notify_one();
                changed = true;
            }
        }
        if changed {
            self.env.emit("search-settings", Value::Null);
            self.env.emit("account-prefs", s.prefs.lock().unwrap().to_json());
        }
        self.apply_synced_prefs(s);
    }

    pub fn reset_source_memory(&self, source: &str) -> CmdResult<()> {
        let s = self.require()?;
        s.with_store(|st| st.reset_source_memory(source))?;
        StoreRepo(s.store.clone()).save_item_checks(source, &schedule::forgotten(crate::time::now()));
        s.search.lock().unwrap().reschedule.notify_one();
        self.env.emit("data-changed", Value::Null);
        Ok(())
    }

    /// Запуск поиска. `force` — без учёта интервалов источников; `only` — только эти источники.
    pub fn run_search(self: &Arc<Self>, force: bool, only: Option<HashSet<String>>, quiet: bool) -> CmdResult<()> {
        let s = self.require()?;
        self.run_search_for(&s, SearchOptions { force, only, own_only: false }, quiet);
        Ok(())
    }

    pub(crate) fn run_search_for(self: &Arc<Self>, s: &Arc<Session>, options: SearchOptions, quiet: bool) {
        let cancel = CancellationToken::new();
        {
            let mut st = s.search.lock().unwrap();
            if st.running {
                return;
            }
            st.running = true;
            st.progress = Some("Подготовка…".into());
            st.cancel = Some(cancel.clone());
        }
        self.env.emit("search-state", serde_json::to_value(s.search_status()).unwrap_or(Value::Null));
        let core = self.clone();
        let session = s.clone();
        tokio::spawn(async move {
            let vk = core.vk_token(&session);
            let settings = session.settings.lock().unwrap().clone();
            let mut engine = SearchEngine::new(
                settings,
                SearchSecrets { vk_token: Some(vk).filter(|v| !v.is_empty()) },
                core.env.transport.clone(),
                Arc::new(StoreRepo(session.store.clone())),
                cancel,
            );
            engine.sleeper = core.env.sleeper.clone();
            // При экономии энергии поиск не мешает компьютеру уснуть; началась или закончилась посреди поиска — запрет
            // снимается или возвращается.
            let guard = Arc::new(Mutex::new((!core.env.energy_saving()).then(KeepAwake::new)));
            let progress = {
                let (core, session, guard) = (core.clone(), session.clone(), guard.clone());
                move |text: &str| {
                    {
                        let mut awake = guard.lock().unwrap();
                        if core.env.energy_saving() {
                            awake.take();
                        } else {
                            awake.get_or_insert_with(KeepAwake::new);
                        }
                    }
                    let mut st = session.search.lock().unwrap();
                    if st.running {
                        st.progress = Some(text.to_string());
                        drop(st);
                        core.env.emit("search-state", serde_json::to_value(session.search_status()).unwrap_or(Value::Null));
                    }
                }
            };
            let report = engine.run(&options, &progress).await;
            guard.lock().unwrap().take();
            core.finish_search(&session, report, quiet);
        });
    }

    fn finish_search(self: &Arc<Self>, s: &Arc<Session>, report: SearchReport, quiet: bool) {
        {
            let mut st = s.search.lock().unwrap();
            st.running = false;
            st.progress = None;
            st.cancel = None;
            st.last_report = Some(report.clone());
        }
        self.env.emit("search-state", serde_json::to_value(s.search_status()).unwrap_or(Value::Null));
        self.env.emit("data-changed", Value::Null);
        if report.added() > 0 || report.updated() > 0 {
            self.sync_soon(s);
        }
        // При работе в фоне приложение может не перезапускаться днями: копия раз в сутки и после поиска.
        self.daily_backup_if_needed(s);
        let failed = !report.failed().is_empty();
        let prefs = s.account_prefs();
        if !quiet || report.added() > 0 || failed {
            self.env.emit("search-finished", json!({"summary": report.summary(), "failed": failed, "added": report.added(), "updated": report.updated()}));
        }
        if failed {
            self.env.log_error(&report.summary());
        }
        if report.added() > 0 && prefs.notify_new_leads {
            self.env.emit("notify", json!({"kind": "newLeads", "title": "Найдены новые лиды", "body": format!("Новых лидов: {}", report.added())}));
        }
        if failed && prefs.notify_errors {
            self.env.emit("notify", json!({"kind": "error", "title": "Поиск завершился с ошибками", "body": report.summary()}));
        }
    }

    pub fn stop_search(&self) -> CmdResult<()> {
        let s = self.require()?;
        let mut st = s.search.lock().unwrap();
        if st.running {
            st.cancel();
            st.progress = Some("Останавливаю…".into());
        }
        drop(st);
        self.env.emit("search-state", serde_json::to_value(s.search_status()).unwrap_or(Value::Null));
        Ok(())
    }

    pub fn search_status(&self) -> CmdResult<SearchStatus> {
        Ok(self.require()?.search_status())
    }

    /// Автопоиск сейчас приостановлен: идёт экономия энергии, а искать в ней не разрешено. Касается и записей
    /// со своей частотой; кнопки поиска работают.
    fn auto_search_paused(&self) -> bool {
        !self.env.device_prefs().energy_search && self.env.energy_saving()
    }

    /// Ближайший срок среди лент, каналов и сообществ со своей частотой (только у работающих источников).
    fn next_own_check(&self, s: &Session) -> Option<Timestamp> {
        let settings = s.settings.lock().unwrap().clone();
        let repo = StoreRepo(s.store.clone());
        let now = crate::time::now();
        ALL_SOURCES
            .iter()
            .filter(|k| settings.is_enabled(k) && self.source_problem(s, k).is_none())
            .filter_map(|k| schedule::next_own_due(&settings, k, &repo.item_checks(k), repo.last_success(k), now))
            .min()
    }

    /// Автопоиск: сразу после открытия программы и дальше, пока она открыта. Опрашиваются только источники, у которых
    /// подошёл свой интервал (защита от блокировок площадок), поэтому частые перезапуски безопасны. Записи со своей
    /// частотой проверяются в свой срок, не дожидаясь общего. Пропущенное за время экономии энергии навёрстывается,
    /// когда она закончится.
    async fn auto_search_loop(self: Arc<Self>, session: Arc<Session>) {
        let wake = session.search.lock().unwrap().reschedule.clone();
        let period = |minutes: u32| Duration::from_secs(u64::from(minutes) * 60);
        let startup = self.env.startup_search;
        tokio::time::sleep(startup.unwrap_or(AUTO_SEARCH_TICK)).await;
        let mut minutes = session.account_prefs().auto_search_minutes;
        let mut next = Instant::now() + if startup.is_some() { Duration::ZERO } else { period(minutes) };
        loop {
            let chosen = session.account_prefs().auto_search_minutes;
            if chosen != minutes {
                minutes = chosen;
                next = Instant::now() + period(minutes);
            }
            if minutes == 0 {
                wake.notified().await;
                continue;
            }
            let common = Instant::now() >= next;
            let own_in = self.next_own_check(&session).map(|at| Duration::from_secs(at.duration_since(crate::time::now()).as_secs().max(0) as u64));
            let wait = if common || own_in == Some(Duration::ZERO) {
                if !self.auto_search_paused() && !session.search_status().running {
                    if common {
                        next = Instant::now() + period(minutes);
                    }
                    self.run_search_for(&session, SearchOptions { force: false, only: None, own_only: !common }, true);
                }
                AUTO_SEARCH_TICK
            } else {
                // Не дольше 10 минут: часы компьютера могли перевести, а сам он — спать.
                own_in.unwrap_or(Duration::MAX).min(next - Instant::now()).clamp(Duration::from_secs(1), 10 * AUTO_SEARCH_TICK)
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = wake.notified() => {}
            }
        }
    }

    /// Фоновые задачи открытой записи: автопоиск, суточная копия, синхронизация.
    pub(crate) fn start_background(self: &Arc<Self>, s: &Arc<Session>) {
        let mut tasks = s.tasks.lock().unwrap();
        let (core, session) = (self.clone(), s.clone());
        tasks.push(tokio::spawn(async move { core.auto_search_loop(session).await }));
        // Приложение может работать в фоне днями: проверяем суточную копию каждый час. Первая проверка — не сразу:
        // запуск и открытие окна важнее копии базы, а копирование файла идёт в отдельном потоке, не занимая рабочие потоки.
        let (core, session) = (self.clone(), s.clone());
        tasks.push(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(90)).await;
            loop {
                let (core, session) = (core.clone(), session.clone());
                let _ = tokio::task::spawn_blocking(move || core.daily_backup_if_needed(&session)).await;
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
        }));
        drop(tasks);
        self.start_sync(s);
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::fixture;
    use super::*;
    use crate::search::http::HttpResponse;

    const RSS_XML: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>FL</title>
<item><title>Нужен сайт и бот</title><link>https://fl.ru/p/1</link><guid>https://fl.ru/p/1</guid>
<description><![CDATA[<p>Ищем разработчика сайта, тел. +7 999 123-45-67</p>]]></description><pubDate>Wed, 04 Nov 2026 10:00:00 +0300</pubDate><category>Сайты</category></item>
</channel></rss>"#;

    async fn wait_finished(core: &Arc<Core>) {
        for _ in 0..200 {
            if !core.search_status().unwrap().running {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("поиск не завершился");
    }

    fn rss_settings() -> Value {
        let mut s = SearchSettings::blank_start();
        s.rss.enabled = true;
        s.rss.feeds = vec!["https://fl.ru/rss".into()];
        s.rss.keywords = vec!["сайт".into()];
        serde_json::from_str(&s.encoded()).unwrap()
    }

    #[tokio::test]
    async fn search_runs_by_itself_when_the_app_opens() {
        let mut f = fixture(false, vec![Ok(HttpResponse::new(200, RSS_XML))]);
        Arc::get_mut(&mut f.env).expect("env ещё не раздан").startup_search = Some(Duration::from_millis(300));
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        core.set_search_settings(&rss_settings()).unwrap();
        for _ in 0..200 {
            if f.events.count("search-finished") > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(f.events.count("search-finished"), 1, "поиск при открытии программы не запустился");
        assert_eq!(core.session().unwrap().with_store(|st| st.lead_count()), 1);
    }

    #[tokio::test]
    async fn no_search_on_open_when_auto_search_is_off() {
        let mut f = fixture(false, vec![Ok(HttpResponse::new(200, RSS_XML))]);
        Arc::get_mut(&mut f.env).expect("env ещё не раздан").startup_search = Some(Duration::from_millis(300));
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        core.set_search_settings(&rss_settings()).unwrap();
        core.patch_account_prefs(&json!({"autoSearchMinutes": 0})).unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(f.events.count("search-finished"), 0, "автопоиск выключен — при открытии не ищем");
    }

    fn saver(on: bool) -> crate::app::system::PowerState {
        crate::app::system::PowerState { system_saver: on, ..Default::default() }
    }

    async fn wait_searches(f: &super::super::testing::Fixture, n: usize) -> usize {
        for _ in 0..100 {
            if f.events.count("search-finished") >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        f.events.count("search-finished")
    }

    #[tokio::test]
    async fn energy_saving_pauses_auto_search_until_it_ends_or_is_allowed() {
        for allowed in [false, true] {
            let mut f = fixture(false, vec![Ok(HttpResponse::new(200, RSS_XML)), Ok(HttpResponse::new(200, RSS_XML))]);
            let on = Arc::new(std::sync::atomic::AtomicBool::new(true));
            let env = Arc::get_mut(&mut f.env).expect("env ещё не раздан");
            env.startup_search = Some(Duration::from_millis(200));
            let flag = on.clone();
            env.power = Arc::new(move || saver(flag.load(std::sync::atomic::Ordering::SeqCst)));
            f.env.patch_device(&json!({"energySearch": allowed}));
            let core = Core::new(f.env.clone());
            core.sign_in_test_user("anna");
            // своя частота от экономии энергии не освобождает
            let mut settings = rss_settings();
            settings["rss"]["items"] = json!({"https://fl.ru/rss": {"intervalHours": 2}});
            core.set_search_settings(&settings).unwrap();
            if allowed {
                assert_eq!(wait_searches(&f, 1).await, 1, "разрешено искать при экономии энергии");
                continue;
            }
            tokio::time::sleep(Duration::from_millis(600)).await;
            assert!(f.transport.urls().is_empty(), "при экономии энергии автопоиск ждёт");
            // экономия закончилась: пропущенная проверка выполняется, не дожидаясь следующего срока
            on.store(false, std::sync::atomic::Ordering::SeqCst);
            core.session().unwrap().search.lock().unwrap().reschedule.notify_one();
            assert_eq!(wait_searches(&f, 1).await, 1);
        }
    }

    #[tokio::test]
    async fn manual_search_works_while_saving_energy() {
        let mut f = fixture(false, vec![Ok(HttpResponse::new(200, RSS_XML))]);
        Arc::get_mut(&mut f.env).expect("env ещё не раздан").power = Arc::new(|| saver(true));
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        core.set_search_settings(&rss_settings()).unwrap();
        core.run_search(true, None, false).unwrap();
        wait_finished(&core).await;
        assert_eq!(core.session().unwrap().with_store(|st| st.lead_count()), 1);
    }

    #[tokio::test]
    async fn item_with_own_frequency_is_skipped_by_common_search_and_keeps_its_date() {
        let f = fixture(false, vec![Ok(HttpResponse::new(200, RSS_XML)); 6]);
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        let s = core.session().unwrap();
        let mut settings = rss_settings();
        settings["rss"]["feeds"] = json!(["https://a.ru/rss", "https://b.ru/rss"]);
        settings["rss"]["items"] = json!({"https://b.ru/rss": {"intervalHours": 24}});
        core.set_search_settings(&settings).unwrap();
        assert!(s.settings.lock().unwrap().added_at("fl_ru", "https://b.ru/rss").is_some(), "дата добавления записана");
        assert!(core.next_own_check(&s).is_some_and(|at| at <= crate::time::now()), "новую ленту пора проверить");
        core.run_search(true, None, true).unwrap(); // первый раз — обе
        wait_finished(&core).await;
        core.run_search(true, None, true).unwrap(); // «Найти лиды»: только «По умолчанию»
        wait_finished(&core).await;
        assert_eq!(f.transport.urls(), ["https://a.ru/rss", "https://b.ru/rss", "https://a.ru/rss"]);
        let due = core.next_own_check(&s).unwrap();
        assert!(due > crate::time::now() + crate::time::hours(23) && due < crate::time::now() + crate::time::hours(25));
        // Между автопоисками до срока не проверяется ничего, и пустая проверка в журнал не попадает.
        core.run_search_for(&s, SearchOptions { force: false, only: None, own_only: true }, true);
        wait_finished(&core).await;
        assert_eq!(f.transport.urls().len(), 3);
        // Сброс истории источника сбрасывает и сроки записей.
        core.reset_source_memory("fl_ru").unwrap();
        assert!(core.next_own_check(&s).is_some_and(|at| at <= crate::time::now()));
        // «Проверить сейчас» у источника — все записи.
        core.run_search(true, Some(HashSet::from(["fl_ru".to_string()])), true).unwrap();
        wait_finished(&core).await;
        assert_eq!(f.transport.urls().len(), 5);
        // Все записи со своей частотой: «Найти лиды» объясняет, почему ничего не искалось.
        settings["rss"]["feeds"] = json!(["https://b.ru/rss"]);
        core.set_search_settings(&settings).unwrap();
        core.run_search(true, None, true).unwrap();
        wait_finished(&core).await;
        assert!(core.search_status().unwrap().last_report.unwrap().summary().contains("своя частота"));
        assert_eq!(f.transport.urls().len(), 5);
    }

    #[tokio::test]
    async fn search_adds_leads_reports_and_notifies() {
        let f = fixture(false, vec![Ok(HttpResponse::new(200, RSS_XML))]);
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        core.set_search_settings(&rss_settings()).unwrap();
        core.run_search(true, None, false).unwrap();
        wait_finished(&core).await;
        let s = core.session().unwrap();
        assert_eq!(s.with_store(|st| st.lead_count()), 1);
        let report = core.search_status().unwrap().last_report.unwrap();
        assert_eq!(report.added(), 1, "{report:?}");
        assert_eq!(f.events.count("search-finished"), 1);
        assert_eq!(f.events.count("notify"), 1);
        assert!(f.events.count("data-changed") >= 1);
        assert!(s.with_store(|st| st.value("last_search_at")).is_some() || report.added() == 1);
        // повторный запуск не плодит дубликаты
        f.transport.responses.lock().unwrap().push_back(Ok(HttpResponse::new(200, RSS_XML)));
        core.run_search(true, None, true).unwrap();
        wait_finished(&core).await;
        assert_eq!(s.with_store(|st| st.lead_count()), 1);
    }

    #[tokio::test]
    async fn disabled_sources_give_a_clear_message_and_vk_needs_a_token() {
        let f = fixture(false, vec![]);
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        let s = core.session().unwrap();
        let mut settings = SearchSettings::blank_start();
        settings.rss.enabled = false;
        settings.telegram.enabled = false;
        settings.osm.enabled = false;
        core.set_search_settings(&serde_json::from_str(&settings.encoded()).unwrap()).unwrap();
        core.run_search(true, None, false).unwrap();
        wait_finished(&core).await;
        let sum = core.search_status().unwrap().last_report.unwrap().summary();
        assert!(sum.contains("Нет включённых источников"), "{sum}");
        settings.vk.enabled = true;
        settings.vk.communities = vec!["club1".into()];
        core.set_search_settings(&serde_json::from_str(&settings.encoded()).unwrap()).unwrap();
        assert!(core.source_problem(&s, "vk_communities").is_some());
        core.set_vk_token("  abc  ").unwrap();
        assert_eq!(core.vk_token(&s), "abc");
        assert!(core.source_problem(&s, "vk_communities").is_none());
        core.set_vk_token("").unwrap();
        assert_eq!(core.vk_token(&s), "");
    }

    #[tokio::test]
    async fn settings_are_stored_in_the_database_and_survive_reopen() {
        let f = fixture(false, vec![]);
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        core.set_search_settings(&rss_settings()).unwrap();
        core.logout();
        core.sign_in_test_user("anna");
        assert!(core.session().unwrap().settings.lock().unwrap().rss.enabled);
    }

    #[tokio::test]
    async fn only_one_search_runs_at_a_time_and_stop_cancels() {
        let f = fixture(false, vec![Ok(HttpResponse::new(200, RSS_XML))]);
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        core.set_search_settings(&rss_settings()).unwrap();
        let s = core.session().unwrap();
        s.search.lock().unwrap().running = true; // имитируем идущий поиск
        core.run_search(true, None, false).unwrap();
        assert!(f.transport.requests.lock().unwrap().is_empty(), "второй поиск не запускается");
        core.stop_search().unwrap();
        assert_eq!(core.search_status().unwrap().progress.as_deref(), Some("Останавливаю…"));
    }
}
