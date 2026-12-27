//! Обновления: проверка релизов на GitHub, скачивание с проверкой SHA-256, установка и экран «Что нового».

use super::session::Core;
use super::{CmdError, CmdResult};
use crate::time::Timestamp;
use crate::updates::{self, AvailableUpdate, ReleaseInfo, StagedRecord};
use crate::util::{parse_date, AppVersion};
use crate::whatsnew::{self, Decision, InstalledNotes};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

/// Список последних релизов запоминается: пока окно «Что нового» открыто, сеть не нужна.
const RELEASES_TTL_OK: i64 = 6 * 3600;
const RELEASES_TTL_FAIL: i64 = 10 * 60;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum Phase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Ready,
    Installing,
    Failed { message: String },
}

/// Что показывает окно-заставка при запуске.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub enum LaunchStage {
    Checking,
    Downloading { version: String, size: Option<u64> },
    Installing { version: String },
    Opening,
}

/// Чем закончилась проверка при запуске.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchOutcome {
    /// Открыть приложение как обычно.
    Open,
    /// Установщик запущен: приложение сейчас закроется и откроется уже новой версией.
    Installing,
}

pub struct UpdateState {
    pub phase: Phase,
    pub available: Option<AvailableUpdate>,
    pub staged: Option<StagedRecord>,
    pub last_attempt: Option<Timestamp>,
    pub releases: Option<(Timestamp, Vec<ReleaseInfo>)>,
    pub releases_failed_at: Option<Timestamp>,
    pub notes_request: Option<ReleaseInfo>,
    /// Состояние заставки при запуске; кнопка «Запустить без обновления» будит `launch_skip`.
    pub launch: LaunchStage,
    pub launch_skip: Arc<tokio::sync::Notify>,
    /// Интерфейс сообщает, что открыто окно или идёт ввод: установку в простое откладываем.
    pub ui_busy: bool,
    /// Обновление найдено, но загрузка отложена: шла экономия энергии.
    pub download_postponed: bool,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            available: None,
            staged: None,
            last_attempt: None,
            releases: None,
            releases_failed_at: None,
            notes_request: None,
            launch: LaunchStage::Opening,
            launch_skip: Arc::new(tokio::sync::Notify::new()),
            ui_busy: false,
            download_postponed: false,
        }
    }
}

/// Свободное место на диске, где лежит `path` (поднимаясь к существующей папке).
pub fn free_space(path: &std::path::Path) -> Option<u64> {
    let mut p = path.to_path_buf();
    while !p.exists() {
        if !p.pop() {
            return None;
        }
    }
    fs4::available_space(&p).ok()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub phase: Phase,
    pub current: String,
    pub can_update: bool,
    pub available: Option<Value>,
    pub staged_version: Option<String>,
    pub last_check: Option<String>,
    pub releases_page: &'static str,
}

impl Core {
    fn staged_file(&self) -> PathBuf {
        self.env.paths.updates().join("staged.json")
    }

    fn installed_notes_file(&self) -> PathBuf {
        self.env.paths.root.join("installed-notes.json")
    }

    fn set_phase(&self, phase: Phase) {
        self.updates.lock().unwrap().phase = phase;
        self.env.emit("update-state", serde_json::to_value(self.update_info()).unwrap_or(Value::Null));
    }

    fn available_json(u: &AvailableUpdate) -> Value {
        json!({"version": u.version.to_string(), "title": u.title, "notes": updates::plain_notes(&u.notes, None), "page": u.page, "size": u.installer.size})
    }

    pub fn update_info(&self) -> UpdateInfo {
        let st = self.updates.lock().unwrap();
        UpdateInfo {
            phase: st.phase.clone(),
            current: self.env.version.to_string(),
            can_update: self.env.can_update,
            available: st.available.as_ref().map(Self::available_json),
            staged_version: st.staged.as_ref().map(|s| s.version.clone()),
            last_check: self.env.device_prefs().last_update_check,
            releases_page: updates::RELEASES_PAGE,
        }
    }

    /// Скачанное ранее обновление, которое ещё не установлено: после перезапуска оно остаётся готовым.
    pub fn restore_staged(&self) {
        let Some(rec) = std::fs::read_to_string(self.staged_file()).ok().and_then(|t| serde_json::from_str::<StagedRecord>(&t).ok()) else { return };
        let newer = AppVersion::parse(&rec.version).map(|v| v > self.env.version).unwrap_or(false);
        if newer && PathBuf::from(&rec.path).exists() {
            let mut st = self.updates.lock().unwrap();
            st.staged = Some(rec);
            st.phase = Phase::Ready;
        } else {
            let _ = std::fs::remove_dir_all(self.env.paths.updates());
        }
    }

    /// Проверка. `manual` — по кнопке: показывает «Установлена последняя версия» и ошибки; фоновая молчит.
    pub async fn check_updates(self: &Arc<Self>, manual: bool) -> CmdResult<UpdateInfo> {
        self.check_updates_with(manual, true).await
    }

    /// `background` — сразу начать фоновую загрузку найденного обновления (если она включена в настройках).
    async fn check_updates_with(self: &Arc<Self>, manual: bool, background: bool) -> CmdResult<UpdateInfo> {
        if matches!(self.updates.lock().unwrap().phase, Phase::Checking | Phase::Downloading | Phase::Installing) {
            return Ok(self.update_info());
        }
        let was = self.updates.lock().unwrap().phase.clone();
        self.updates.lock().unwrap().last_attempt = Some(crate::time::now());
        self.set_phase(Phase::Checking);
        let result = updates::check(self.env.transport.as_ref(), &self.env.version).await;
        match result {
            Ok(found) => {
                self.env.patch_device(&json!({"lastUpdateCheck": updates::stamp(&crate::time::now())}));
                let has = found.is_some();
                let staged_same = {
                    let mut st = self.updates.lock().unwrap();
                    let same = matches!((&found, &st.staged), (Some(f), Some(s)) if f.version.to_string() == s.version);
                    st.available = found;
                    same
                };
                self.set_phase(if staged_same {
                    Phase::Ready
                } else if has {
                    Phase::Available
                } else {
                    Phase::UpToDate
                });
                let postpone = self.env.energy_saving();
                self.updates.lock().unwrap().download_postponed = has && !staged_same && postpone;
                if background && has && !staged_same && !postpone && self.env.device_prefs().background_download && self.env.can_update {
                    let core = self.clone();
                    tokio::spawn(async move {
                        let _ = core.prepare_update().await;
                    });
                }
            }
            Err(e) => {
                let message = e.to_string();
                self.env.log_error(&format!("Проверка обновлений: {message}"));
                if manual {
                    self.set_phase(Phase::Failed { message: message.clone() });
                    return Err(CmdError::msg(message));
                }
                self.set_phase(if matches!(was, Phase::Checking) { Phase::Idle } else { was });
            }
        }
        Ok(self.update_info())
    }

    /// Скачивает и проверяет установщик.
    pub async fn prepare_update(self: &Arc<Self>) -> CmdResult<UpdateInfo> {
        if !self.env.can_update {
            return Err(CmdError::msg("Эта копия приложения не обновляется автоматически: скачайте новую версию на странице релизов."));
        }
        let update = {
            let st = self.updates.lock().unwrap();
            if matches!(st.phase, Phase::Downloading | Phase::Installing | Phase::Ready) {
                drop(st);
                return Ok(self.update_info());
            }
            st.available.clone()
        };
        let Some(update) = update else { return Err(CmdError::msg("Нет доступного обновления.")) };
        let dir = self.env.paths.updates();
        if let Some(avail) = free_space(&self.env.paths.root) {
            if !whatsnew::space::is_enough(avail, update.installer.size) {
                let message = whatsnew::space::message(avail, update.installer.size);
                self.set_phase(Phase::Failed { message: message.clone() });
                return Err(CmdError::msg(message));
            }
        }
        self.set_phase(Phase::Downloading);
        let file = match updates::download(&update, &dir, self.env.transport.as_ref(), &self.env.sleeper).await {
            Ok(f) => f,
            Err(e) => return Err(self.update_failed(e.to_string())),
        };
        let sha256 = updates::sha256_file(&file).map_err(|e| self.update_failed(e.to_string()))?;
        let record = StagedRecord {
            version: update.version.to_string(),
            path: file.display().to_string(),
            title: update.title.clone(),
            notes: update.notes.clone(),
            sha256,
        };
        let _ = std::fs::write(self.staged_file(), serde_json::to_string(&record).unwrap_or_default());
        self.updates.lock().unwrap().staged = Some(record);
        self.set_phase(Phase::Ready);
        Ok(self.update_info())
    }

    fn update_failed(&self, message: String) -> CmdError {
        self.env.log_error(&format!("Обновление: {message}"));
        self.set_phase(Phase::Failed { message: message.clone() });
        CmdError::msg(message)
    }

    /// Запускает установку. После успеха интерфейс получает `exit-requested` и закрывает приложение.
    pub fn install_update(self: &Arc<Self>) -> CmdResult<()> {
        let rec = self.updates.lock().unwrap().staged.clone().ok_or("Обновление ещё не скачано.")?;
        // Файл мог измениться на диске после скачивания: такой не запускаем, а удаляем и предлагаем скачать снова.
        if let Err(e) = rec.verify_file() {
            let _ = std::fs::remove_dir_all(self.env.paths.updates());
            self.updates.lock().unwrap().staged = None;
            return Err(self.update_failed(e.to_string()));
        }
        // Описание запоминается до установки: «Что нового» покажется после перезапуска без сети.
        let notes = InstalledNotes { version: rec.version.clone(), title: rec.title.clone(), notes: rec.notes.clone() };
        let _ = std::fs::write(self.installed_notes_file(), notes.encoded());
        self.set_phase(Phase::Installing);
        let result = self.launch_installer(&rec);
        match result {
            Ok(()) => {
                self.env.emit("exit-requested", Value::Null);
                Ok(())
            }
            Err(message) => {
                let _ = std::fs::remove_file(self.installed_notes_file());
                self.set_phase(Phase::Ready);
                Err(CmdError::msg(message))
            }
        }
    }

    #[cfg(windows)]
    fn launch_installer(&self, rec: &StagedRecord) -> Result<(), String> {
        updates::launch_windows_installer(&PathBuf::from(&rec.path)).map_err(|e| e.to_string())
    }

    #[cfg(not(windows))]
    fn launch_installer(&self, _rec: &StagedRecord) -> Result<(), String> {
        Err("Автоматическая установка доступна только в Windows.".into())
    }

    /// Раз в 10 минут: пора ли проверять по настройкам. Загрузка, отложенная из-за экономии энергии, начинается,
    /// когда экономия закончилась.
    pub async fn automatic_update_check(self: &Arc<Self>) {
        let prefs = self.env.device_prefs();
        let resume = {
            let st = self.updates.lock().unwrap();
            st.download_postponed && st.phase == Phase::Available
        };
        if resume && prefs.check_updates && prefs.background_download && self.env.can_update && !self.env.energy_saving() {
            self.updates.lock().unwrap().download_postponed = false;
            let _ = self.prepare_update().await;
            return;
        }
        let last = prefs.last_update_check.as_deref().and_then(parse_date);
        let attempt = self.updates.lock().unwrap().last_attempt;
        if updates::should_check(prefs.check_updates, prefs.update_interval(self.env.energy_saving()), last, attempt, crate::time::now()) {
            let _ = self.check_updates(false).await;
        }
    }

    pub(crate) fn start_update_loop(self: &Arc<Self>) {
        self.restore_staged();
        let core = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            loop {
                core.automatic_update_check().await;
                tokio::time::sleep(std::time::Duration::from_secs(600)).await;
            }
        });
    }

    // ------------------------------------------------------------------ проверка при запуске (окно-заставка)

    fn relaunch_hidden_file(&self) -> PathBuf {
        self.env.paths.root.join("relaunch-hidden")
    }

    /// Показывать ли при этом запуске заставку с проверкой обновлений.
    pub fn launch_check_wanted(&self, hidden_launch: bool) -> bool {
        let prefs = self.env.device_prefs();
        !cfg!(e2e)
            && updates::launch_check_wanted(self.env.can_update, prefs.check_updates, prefs.check_on_launch, hidden_launch)
            && !self.launch_check_postponed(&prefs)
    }

    /// При экономии энергии проверка при запуске тоже не чаще увеличенного интервала, если он задан.
    fn launch_check_postponed(&self, prefs: &crate::prefs::DevicePrefs) -> bool {
        prefs.energy_update_hours > 0
            && self.env.energy_saving()
            && !updates::should_check(true, prefs.update_interval(true), prefs.last_update_check(), None, crate::time::now())
    }

    pub fn launch_state(&self) -> LaunchStage {
        self.updates.lock().unwrap().launch.clone()
    }

    fn set_launch(&self, stage: LaunchStage) {
        self.updates.lock().unwrap().launch = stage.clone();
        self.env.emit("launch-update", serde_json::to_value(stage).unwrap_or(Value::Null));
    }

    /// Кнопка «Запустить без обновления» (или закрытие заставки): приложение открывается сразу,
    /// начатая загрузка продолжается в фоне.
    pub fn skip_launch_update(&self) {
        let skip = self.updates.lock().unwrap().launch_skip.clone();
        skip.notify_one();
    }

    /// Проверка при запуске, как в Steam и Discord: нашлось обновление — скачиваем и ставим,
    /// нет обновлений, нет сети или пользователь не хочет ждать — открываем приложение.
    pub async fn launch_update(self: &Arc<Self>) -> LaunchOutcome {
        let skip = self.updates.lock().unwrap().launch_skip.clone();
        self.set_launch(LaunchStage::Checking);
        let check = tokio::time::timeout(std::time::Duration::from_secs(updates::LAUNCH_CHECK_TIMEOUT_SECS), self.check_updates_with(false, false));
        let checked = tokio::select! {
            biased;
            _ = skip.notified() => return self.launch_interrupted(true),
            r = check => r.is_ok(),
        };
        if !checked {
            self.launch_interrupted(false);
        }
        let (phase, available, staged) = {
            let st = self.updates.lock().unwrap();
            (st.phase.clone(), st.available.clone(), st.staged.clone())
        };
        // Новая версия на GitHub — скачать; иначе поставить скачанную ранее (она проверена по SHA-256, сеть не нужна).
        let (version, download) = match (&phase, &available, &staged) {
            (Phase::Available, Some(a), _) => (Some(a.version.clone()), true),
            (_, _, Some(s)) => (AppVersion::parse(&s.version), false),
            _ => (None, false),
        };
        let Some(version) = version.filter(|v| *v > self.env.version) else { return self.launch_open() };
        let prefs = self.env.device_prefs();
        let last_at = prefs.launch_install_at.as_deref().and_then(parse_date);
        if !self.env.can_update || !updates::may_install_at_launch(&version, prefs.launch_install_version.as_deref(), last_at, crate::time::now()) {
            return self.launch_open();
        }
        if download && self.env.energy_saving() {
            return self.launch_open(); // скачается, когда экономия энергии закончится, или по кнопке
        }
        if download {
            let size = available.as_ref().and_then(|a| a.installer.size);
            self.set_launch(LaunchStage::Downloading { version: version.to_string(), size });
            // Загрузка — отдельная задача: если пользователь не стал ждать, она продолжается в фоне.
            let core = self.clone();
            let job = tokio::spawn(async move { core.prepare_update().await });
            let ready = tokio::select! {
                biased;
                _ = skip.notified() => false,
                r = job => matches!(r, Ok(Ok(_))),
            };
            let staged_now = self.updates.lock().unwrap().staged.as_ref().map(|s| s.version.clone());
            if !ready || staged_now != Some(version.to_string()) {
                return self.launch_open();
            }
        }
        self.set_launch(LaunchStage::Installing { version: version.to_string() });
        self.env.patch_device(&json!({"launchInstallVersion": version.to_string(), "launchInstallAt": updates::stamp(&crate::time::now())}));
        match self.install_update() {
            Ok(()) => LaunchOutcome::Installing,
            Err(e) => {
                self.env.log_error(&format!("Установка при запуске: {}", e.message));
                self.launch_open()
            }
        }
    }

    /// Проверку прервали: кнопкой (`skipped`) — сразу открываем приложение; по времени — продолжаем
    /// с тем, что уже скачано. Состояние «Проверяем» не должно застрять.
    fn launch_interrupted(&self, skipped: bool) -> LaunchOutcome {
        {
            let mut st = self.updates.lock().unwrap();
            if st.phase == Phase::Checking {
                st.phase = if st.staged.is_some() { Phase::Ready } else { Phase::Idle };
            }
        }
        self.env.emit("update-state", serde_json::to_value(self.update_info()).unwrap_or(Value::Null));
        if skipped {
            self.launch_open()
        } else {
            LaunchOutcome::Open
        }
    }

    fn launch_open(&self) -> LaunchOutcome {
        self.set_launch(LaunchStage::Opening);
        LaunchOutcome::Open
    }

    // ------------------------------------------------------------------ установка, пока компьютером не пользуются

    pub fn set_ui_busy(&self, busy: bool) {
        self.updates.lock().unwrap().ui_busy = busy;
    }

    /// Раз в минуту: поставить скачанное обновление, если за компьютером давно никого нет и приложение
    /// ничем не занято. `window_hidden` — окно было убрано в трей: после перезапуска оно тоже не появится.
    /// true — установка запущена, приложение сейчас закроется.
    pub fn idle_install_tick(self: &Arc<Self>, idle_secs: Option<u64>, window_hidden: bool) -> bool {
        if !self.env.can_update || cfg!(e2e) {
            return false;
        }
        let (staged, ui_busy) = {
            let st = self.updates.lock().unwrap();
            (st.staged.clone().filter(|_| st.phase == Phase::Ready), st.ui_busy)
        };
        let ready = staged.is_some();
        let searching = self.session().map(|s| s.search_status().running).unwrap_or(false);
        if !updates::should_install_when_idle(self.env.device_prefs().install_when_idle, ready, idle_secs, ui_busy || searching) {
            return false;
        }
        // Та же защита от цикла, что при запуске: не встало меньше часа назад — не повторяем.
        let version = staged.as_ref().and_then(|s| AppVersion::parse(&s.version));
        let prefs = self.env.device_prefs();
        let last_at = prefs.launch_install_at.as_deref().and_then(parse_date);
        if let Some(v) = &version {
            if !updates::may_install_at_launch(v, prefs.launch_install_version.as_deref(), last_at, crate::time::now()) {
                return false;
            }
            self.env.patch_device(&json!({"launchInstallVersion": v.to_string(), "launchInstallAt": updates::stamp(&crate::time::now())}));
        }
        if window_hidden {
            let _ = std::fs::write(self.relaunch_hidden_file(), updates::stamp(&crate::time::now()));
        }
        match self.install_update() {
            Ok(()) => true,
            Err(e) => {
                let _ = std::fs::remove_file(self.relaunch_hidden_file());
                self.env.log_error(&format!("Установка в простое: {}", e.message));
                false
            }
        }
    }

    /// Запуск после установки в простое, когда окно было в трее: снова открыться без окна.
    /// Метка одноразовая и действует 15 минут, чтобы не прятать окно при обычном запуске.
    pub fn take_relaunch_hidden(&self) -> bool {
        let file = self.relaunch_hidden_file();
        let Ok(text) = std::fs::read_to_string(&file) else { return false };
        let _ = std::fs::remove_file(&file);
        parse_date(text.trim()).map(|at| crate::time::now().duration_since(at) < crate::time::minutes(15)).unwrap_or(false)
    }

    // ------------------------------------------------------------------ последние релизы и «Что нового»

    /// Три последних релиза для экрана «Обновления»; результат запоминается.
    pub async fn recent_releases(self: &Arc<Self>) -> CmdResult<Value> {
        let now = crate::time::now();
        let cached = {
            let st = self.updates.lock().unwrap();
            match (&st.releases, st.releases_failed_at) {
                (Some((at, list)), _) if now.duration_since(*at) < crate::time::secs(RELEASES_TTL_OK) => Some(list.clone()),
                (_, Some(failed)) if now.duration_since(failed) < crate::time::secs(RELEASES_TTL_FAIL) => {
                    return Err(CmdError::msg("Не удалось загрузить список версий. Повторите позже."))
                }
                _ => None,
            }
        };
        let list = match cached {
            Some(l) => l,
            None => match updates::fetch_recent(self.env.transport.as_ref(), &self.env.version.to_string(), 3).await {
                Ok(l) => {
                    self.updates.lock().unwrap().releases = Some((now, l.clone()));
                    l
                }
                Err(e) => {
                    self.updates.lock().unwrap().releases_failed_at = Some(now);
                    return Err(CmdError::msg(e.to_string()));
                }
            },
        };
        Ok(Value::Array(
            list.iter()
                .map(|r| json!({"tag": r.tag_name, "title": r.title(), "date": r.published_at, "notes": updates::plain_notes(r.body.as_deref().unwrap_or(""), None), "page": r.html_url, "current": AppVersion::parse(&r.tag_name).map(|v| v == self.env.version).unwrap_or(false)}))
                .collect(),
        ))
    }

    /// Нужно ли при запуске показать «Что нового», и что именно.
    pub async fn whats_new(self: &Arc<Self>) -> CmdResult<Value> {
        let prefs = self.env.device_prefs();
        // Первый запуск без входа только запоминает версию; обновление у вошедшего пользователя показывает экран.
        match whatsnew::decide(prefs.last_seen_version.as_deref(), &self.env.version, self.session().is_some()) {
            Decision::None => Ok(json!({"show": false})),
            Decision::RecordOnly => {
                self.mark_whats_new_seen();
                Ok(json!({"show": false}))
            }
            Decision::Show => {
                // Описание: запомненное перед установкой, иначе из GitHub.
                let remembered = InstalledNotes::decode(std::fs::read_to_string(self.installed_notes_file()).ok().as_deref(), &self.env.version);
                let (title, notes, page) = match remembered {
                    Some(n) => (n.title, n.notes, None),
                    None => match updates::fetch_release(self.env.transport.as_ref(), &self.env.version, &self.env.version.to_string()).await {
                        Ok(Some(r)) => (r.title(), r.body.clone().unwrap_or_default(), r.html_url.clone()),
                        _ => {
                            // Без сети экран не показываем: версия не помечается, попробуем в следующий запуск.
                            return Ok(json!({"show": false}));
                        }
                    },
                };
                let features = whatsnew::build(&notes);
                Ok(
                    json!({"show": true, "version": self.env.version.to_string(), "title": title, "page": page, "features": features, "notes": updates::plain_notes(&notes, Some(1200))}),
                )
            }
        }
    }

    pub fn mark_whats_new_seen(&self) {
        self.env.patch_device(&json!({"lastSeenVersion": self.env.version.to_string()}));
        let _ = std::fs::remove_file(self.installed_notes_file());
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::fixture;
    use super::*;
    use crate::search::http::HttpResponse;

    fn release(tag: &str, installer: &str, sum: &str) -> String {
        json!({
            "tag_name": tag, "name": format!("Customers {tag}"), "body": "## Интерфейс\n- Новый вид", "html_url": "https://github.com/x/y/releases/1",
            "assets": [
                {"name": installer, "browser_download_url": "https://dl.example/installer", "size": 4, "digest": format!("sha256:{sum}")},
            ],
        })
        .to_string()
    }

    fn installer_name() -> &'static str {
        "Customers-v9.9.9-Windows-x64-Setup.exe"
    }

    #[tokio::test]
    async fn check_finds_a_newer_release_and_stays_quiet_when_up_to_date() {
        let f = fixture(
            false,
            vec![
                Ok(HttpResponse::new(200, release("v1.1.0", installer_name(), &"0".repeat(64)))),
                Ok(HttpResponse::new(200, release("v9.9.9", installer_name(), &"0".repeat(64)))),
            ],
        );
        let core = super::super::session::Core::new(f.env.clone());
        let info = core.check_updates(true).await.unwrap();
        assert_eq!(info.phase, Phase::UpToDate);
        assert!(info.last_check.is_some());
        let info = core.check_updates(true).await.unwrap();
        // can_update выключен в тестах: фоновая загрузка не стартует
        assert_eq!(info.phase, Phase::Available);
        assert_eq!(info.available.unwrap()["version"], "9.9.9");
    }

    #[tokio::test]
    async fn manual_check_reports_errors_but_automatic_stays_silent() {
        let f = fixture(false, vec![Ok(HttpResponse::new(500, "")), Ok(HttpResponse::new(500, ""))]);
        let core = super::super::session::Core::new(f.env.clone());
        assert!(core.check_updates(false).await.is_ok());
        assert_eq!(core.update_info().phase, Phase::Idle);
        let e = core.check_updates(true).await.unwrap_err();
        assert!(e.message.contains("500"));
        assert!(matches!(core.update_info().phase, Phase::Failed { .. }));
    }

    #[test]
    fn background_tasks_start_on_the_main_thread_like_in_the_app() {
        // Запуск приложения: setup идёт на главном потоке, где нет контекста tokio. Без входа в общий runtime это паника.
        let f = fixture(false, vec![]);
        let core = super::super::session::Core::new(f.env.clone());
        let _runtime = crate::shell::enter_async_runtime();
        core.start_update_loop();
    }

    #[test]
    fn whats_new_decision_follows_last_seen_version() {
        let f = fixture(false, vec![]);
        let core = super::super::session::Core::new(f.env.clone());
        f.env.patch_device(&json!({"lastSeenVersion": "1.0.0"}));
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        // нет сети (пустая заглушка) — экран не показывается и версия не помечается
        let v = rt.block_on(core.whats_new()).unwrap();
        assert_eq!(v["show"], false);
        assert_eq!(f.env.device_prefs().last_seen_version.as_deref(), Some("1.0.0"));
        // запомненное описание показывается без сети
        let notes = InstalledNotes { version: "1.1.0".into(), title: "Customers 1.1.0".into(), notes: "## Поиск\n- Быстрее".into() };
        std::fs::write(f.env.paths.root.join("installed-notes.json"), notes.encoded()).unwrap();
        let v = rt.block_on(core.whats_new()).unwrap();
        assert_eq!(v["show"], true);
        core.mark_whats_new_seen();
        assert_eq!(f.env.device_prefs().last_seen_version.as_deref(), Some("1.1.0"));
        assert!(!f.env.paths.root.join("installed-notes.json").exists());
        assert_eq!(rt.block_on(core.whats_new()).unwrap()["show"], false);
    }

    #[test]
    fn first_install_records_version_without_showing() {
        let f = fixture(false, vec![]);
        let core = super::super::session::Core::new(f.env.clone());
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        assert_eq!(rt.block_on(core.whats_new()).unwrap()["show"], false);
        assert_eq!(f.env.device_prefs().last_seen_version.as_deref(), Some("1.1.0"));
    }

    #[test]
    fn staged_update_survives_restart_only_if_newer_and_present() {
        let f = fixture(false, vec![]);
        let core = super::super::session::Core::new(f.env.clone());
        let dir = f.env.paths.updates();
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Setup.exe");
        std::fs::write(&file, b"x").unwrap();
        let rec = StagedRecord { version: "9.9.9".into(), path: file.display().to_string(), title: "t".into(), notes: "n".into(), sha256: String::new() };
        std::fs::write(dir.join("staged.json"), serde_json::to_string(&rec).unwrap()).unwrap();
        core.restore_staged();
        assert_eq!(core.update_info().phase, Phase::Ready);
        assert_eq!(core.update_info().staged_version.as_deref(), Some("9.9.9"));
        // устаревшая запись (версия не новее) удаляется вместе с файлами
        let core2 = super::super::session::Core::new(f.env.clone());
        let old = StagedRecord { version: "1.0.0".into(), ..rec };
        std::fs::write(dir.join("staged.json"), serde_json::to_string(&old).unwrap()).unwrap();
        core2.restore_staged();
        assert_eq!(core2.update_info().phase, Phase::Idle);
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn changed_installer_is_not_launched() {
        let sum = updates::sha256_hex(b"good");
        let replies = vec![Ok(HttpResponse::new(200, release("v9.9.9", installer_name(), &sum))), Ok(HttpResponse::new(200, "good"))];
        let (f, core) = core_with(replies, true);
        f.env.patch_device(&json!({"backgroundDownload": false}));
        core.check_updates(true).await.unwrap();
        assert_eq!(core.prepare_update().await.unwrap().phase, Phase::Ready);
        let path = core.updates.lock().unwrap().staged.clone().unwrap().path;
        std::fs::write(&path, b"evil").unwrap();
        let e = core.install_update().unwrap_err();
        assert!(e.message.contains("Контрольная сумма"), "{}", e.message);
        assert!(!PathBuf::from(&path).exists(), "подменённый файл удалён");
        assert_eq!(core.update_info().staged_version, None);
        assert!(matches!(core.update_info().phase, Phase::Failed { .. }));
    }

    #[tokio::test]
    async fn recent_releases_are_cached() {
        let one = json!([{"tag_name": "v1.1.0", "name": "Customers 1.1.0", "body": "- a", "html_url": "u", "assets": []}]).to_string();
        let f = fixture(false, vec![Ok(HttpResponse::new(200, one))]);
        let core = super::super::session::Core::new(f.env.clone());
        let a = core.recent_releases().await.unwrap();
        assert_eq!(a[0]["current"], true);
        // второй вызов — из памяти: заглушка пуста и вызвала бы ошибку
        let b = core.recent_releases().await.unwrap();
        assert_eq!(a, b);
        assert_eq!(f.transport.urls().len(), 1);
    }

    fn core_with(replies: Vec<Result<HttpResponse, crate::search::http::SearchError>>, can_update: bool) -> (super::super::testing::Fixture, Arc<Core>) {
        let f = super::super::testing::fixture_with(false, replies, can_update);
        let core = Core::new(f.env.clone());
        (f, core)
    }

    #[tokio::test]
    async fn launch_opens_the_app_when_up_to_date_or_offline() {
        let (_f, core) = core_with(vec![Ok(HttpResponse::new(200, release("v1.1.0", installer_name(), &"0".repeat(64))))], true);
        assert_eq!(core.launch_update().await, LaunchOutcome::Open);
        assert_eq!(core.launch_state(), LaunchStage::Opening);
        assert_eq!(core.update_info().phase, Phase::UpToDate);
        let (_f, core) = core_with(vec![Err(crate::search::http::SearchError::http("dns error", None, true))], true);
        assert_eq!(core.launch_update().await, LaunchOutcome::Open, "без сети приложение открывается как обычно");
        assert_eq!(core.update_info().phase, Phase::Idle);
    }

    #[tokio::test]
    async fn launch_skip_opens_at_once_and_does_not_leave_checking() {
        let (f, core) = core_with(vec![Ok(HttpResponse::new(200, release("v9.9.9", installer_name(), &"0".repeat(64))))], true);
        core.skip_launch_update();
        assert_eq!(core.launch_update().await, LaunchOutcome::Open);
        assert_eq!(core.update_info().phase, Phase::Idle);
        assert!(f.transport.urls().is_empty(), "проверка не начиналась");
        let stages: Vec<Value> = f.events.0.lock().unwrap().iter().filter(|(n, _)| n == "launch-update").map(|(_, p)| p.clone()).collect();
        assert_eq!(stages.first().unwrap()["stage"], "checking");
        assert_eq!(stages.last().unwrap()["stage"], "opening");
    }

    #[tokio::test]
    async fn launch_does_not_retry_the_same_version_in_a_loop() {
        let (f, core) = core_with(vec![Ok(HttpResponse::new(200, release("v9.9.9", installer_name(), &"0".repeat(64))))], true);
        f.env.patch_device(&json!({"launchInstallVersion": "9.9.9", "launchInstallAt": updates::stamp(&crate::time::now())}));
        assert_eq!(core.launch_update().await, LaunchOutcome::Open);
        assert_eq!(core.update_info().phase, Phase::Available, "обновление осталось доступным в настройках");
        assert_eq!(f.transport.urls().len(), 1, "установщик не скачивался");
    }

    #[tokio::test]
    async fn launch_without_self_update_only_checks() {
        let (f, core) = core_with(vec![Ok(HttpResponse::new(200, release("v9.9.9", installer_name(), &"0".repeat(64))))], false);
        assert!(!core.launch_check_wanted(false), "копия без автообновления не показывает заставку");
        assert_eq!(core.launch_update().await, LaunchOutcome::Open);
        assert_eq!(f.transport.urls().len(), 1);
    }

    #[test]
    fn launch_check_follows_settings() {
        let (f, core) = core_with(vec![], true);
        assert_eq!(core.launch_check_wanted(false), !cfg!(e2e));
        assert!(!core.launch_check_wanted(true), "запуск свёрнутым");
        f.env.patch_device(&json!({"checkOnLaunch": false}));
        assert!(!core.launch_check_wanted(false));
        f.env.patch_device(&json!({"checkOnLaunch": true, "checkUpdates": false}));
        assert!(!core.launch_check_wanted(false));
    }

    #[tokio::test]
    async fn energy_saving_makes_update_checks_rarer() {
        let mut f = super::super::testing::fixture_with(false, vec![], true);
        Arc::get_mut(&mut f.env).expect("env ещё не раздан").power = Arc::new(|| crate::app::system::PowerState { system_saver: true, ..Default::default() });
        let core = super::super::session::Core::new(f.env.clone());
        let checked = |hours| f.env.patch_device(&json!({"lastUpdateCheck": updates::stamp(&(crate::time::now() - crate::time::hours(hours)))}));
        checked(30); // обычный срок (сутки) прошёл, увеличенный (3 дня) — нет
        core.automatic_update_check().await;
        assert!(f.transport.urls().is_empty());
        assert!(!core.launch_check_wanted(false), "и при запуске тоже");
        f.env.patch_device(&json!({"energyUpdateHours": 0}));
        assert_eq!(core.launch_check_wanted(false), !cfg!(e2e), "«как обычно» — при каждом запуске");
        core.automatic_update_check().await;
        assert_eq!(f.transport.urls().len(), 1);
        f.env.patch_device(&json!({"energyUpdateHours": 72}));
        checked(80);
        assert_eq!(core.launch_check_wanted(false), !cfg!(e2e), "увеличенный срок прошёл");
    }

    #[tokio::test]
    async fn energy_saving_postpones_download_until_it_ends() {
        let sum = "0".repeat(64);
        let mut f = super::super::testing::fixture_with(
            false,
            vec![Ok(HttpResponse::new(200, release("v9.9.9", installer_name(), &sum))), Ok(HttpResponse::new(200, release("v9.9.9", installer_name(), &sum)))],
            true,
        );
        let on = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let flag = on.clone();
        Arc::get_mut(&mut f.env).expect("env ещё не раздан").power =
            Arc::new(move || crate::app::system::PowerState { system_saver: flag.load(std::sync::atomic::Ordering::SeqCst), ..Default::default() });
        let core = super::super::session::Core::new(f.env.clone());
        assert_eq!(core.launch_update().await, LaunchOutcome::Open, "при запуске не скачиваем");
        core.check_updates(true).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        core.automatic_update_check().await;
        assert_eq!(core.update_info().phase, Phase::Available);
        assert_eq!(f.transport.urls().len(), 2, "установщик не скачивался");
        on.store(false, std::sync::atomic::Ordering::SeqCst);
        core.automatic_update_check().await;
        assert_eq!(f.transport.urls().get(2).map(String::as_str), Some("https://dl.example/installer"), "загрузка началась сама");
    }

    #[test]
    fn idle_install_waits_for_ready_update_idle_computer_and_free_app() {
        let (f, core) = core_with(vec![], true);
        let long = Some(updates::IDLE_INSTALL_MINUTES * 60);
        assert!(!core.idle_install_tick(long, false), "нечего ставить");
        // Готовое обновление, но интерфейс занят или компьютером пользуются: не ставим.
        {
            let mut st = core.updates.lock().unwrap();
            st.phase = Phase::Ready;
            st.staged = None;
        }
        assert!(!core.idle_install_tick(long, false), "запись о скачанном файле обязательна");
        core.set_ui_busy(true);
        assert!(!core.idle_install_tick(long, true));
        core.set_ui_busy(false);
        assert!(!core.idle_install_tick(Some(60), true));
        assert!(!core.idle_install_tick(None, true));
        f.env.patch_device(&json!({"installWhenIdle": false}));
        assert!(!core.idle_install_tick(long, true));
        assert!(!f.env.paths.root.join("relaunch-hidden").exists());
        // Недавняя неудачная попытка той же версии: не перезапускаемся по кругу.
        {
            let mut st = core.updates.lock().unwrap();
            st.staged =
                Some(StagedRecord { version: "9.9.9".into(), path: "/nonexistent".into(), title: "t".into(), notes: "n".into(), sha256: String::new() });
        }
        f.env.patch_device(&json!({"installWhenIdle": true, "launchInstallVersion": "9.9.9", "launchInstallAt": updates::stamp(&crate::time::now())}));
        assert!(!core.idle_install_tick(long, true));
        assert!(!f.env.paths.root.join("relaunch-hidden").exists());
        // Копия без автообновления не ставит ничего.
        let (_f2, plain) = core_with(vec![], false);
        plain.updates.lock().unwrap().phase = Phase::Ready;
        assert!(!plain.idle_install_tick(long, false));
    }

    #[test]
    fn relaunch_hidden_mark_is_one_time_and_fresh_only() {
        let (f, core) = core_with(vec![], true);
        assert!(!core.take_relaunch_hidden());
        std::fs::create_dir_all(&f.env.paths.root).unwrap();
        let file = f.env.paths.root.join("relaunch-hidden");
        std::fs::write(&file, updates::stamp(&crate::time::now())).unwrap();
        assert!(core.take_relaunch_hidden());
        assert!(!file.exists());
        assert!(!core.take_relaunch_hidden(), "одноразовая");
        std::fs::write(&file, updates::stamp(&(crate::time::now() - crate::time::hours(2)))).unwrap();
        assert!(!core.take_relaunch_hidden(), "старая метка не прячет окно");
    }

    #[test]
    fn free_space_walks_up_to_an_existing_folder() {
        let dir = tempfile::tempdir().unwrap();
        assert!(free_space(&dir.path().join("a/b/c")).unwrap() > 0);
    }
}
