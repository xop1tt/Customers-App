//! Подписи меню в трее (Windows) на языке интерфейса. Отдельно от оболочки, чтобы проверять без окна.

use crate::locale::tr;

/// Язык заголовков выгрузки CRM: они есть только на русском и английском (`workspace/export.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Ru,
    En,
}

impl Lang {
    /// "ru" и "en" (в том числе "en-US", "ru_RU"); всё остальное — английский, для остальных языков интерфейса тоже.
    pub fn parse(code: &str) -> Lang {
        if code.trim().to_lowercase().starts_with("ru") {
            Lang::Ru
        } else {
            Lang::En
        }
    }
}

/// Пункты меню, которые можно убрать в «Настройки → Система → Меню значка в трее». `search` — и «Остановить поиск».
pub const OPTIONAL: [&str; 4] = ["open", "search", "new", "sync"];

/// Состав меню под строкой состояния: id пунктов по порядку, `None` — разделитель.
/// Проверка обновлений, настройки и выход есть всегда, что бы ни было в `hidden`.
pub fn layout(searching: bool, cloud: bool, hidden: &[String]) -> Vec<Option<&'static str>> {
    let shown = |id: &str| !hidden.iter().any(|h| h == id);
    let mut items = vec![None];
    if shown("open") {
        items.push(Some("open"));
    }
    if shown("search") {
        items.push(Some(if searching { "stop" } else { "search" }));
    }
    if shown("new") {
        items.push(Some("new"));
    }
    if cloud && shown("sync") {
        items.push(Some("sync"));
    }
    // Убрано всё необязательное: второй разделитель подряд не нужен.
    if items.len() > 1 {
        items.push(None);
    }
    items.extend([Some("updates"), Some("settings"), None, Some("quit")]);
    items
}

pub struct TrayText {
    pub tooltip: &'static str,
    pub open: String,
    pub search: String,
    pub stop: String,
    pub new_leads: String,
    pub sync: String,
    pub updates: String,
    pub settings: String,
    pub quit: String,
}

/// Подписи меню на языке интерфейса (код из `locale::parse`).
pub fn text(lang: &str) -> TrayText {
    TrayText {
        tooltip: "Customers",
        open: tr(lang, "Открыть Customers"),
        search: tr(lang, "Найти лидов сейчас"),
        stop: tr(lang, "Остановить поиск"),
        new_leads: tr(lang, "Показать новые лиды"),
        sync: tr(lang, "Синхронизировать"),
        updates: tr(lang, "Проверить обновления"),
        settings: tr(lang, "Настройки…"),
        quit: tr(lang, "Выйти"),
    }
}

/// Строка состояния вверху меню: «Идёт поиск · новых: 3».
pub fn status(lang: &str, searching: bool, new_leads: i64) -> String {
    let s = tr(lang, if searching { "Идёт поиск" } else { "Поиск не идёт" });
    tr(lang, &format!("{s} · новых: {new_leads}"))
}

/// Подсказка у значка: число новых лидов, если они есть.
pub fn tooltip(lang: &str, new_leads: i64) -> String {
    let base = text(lang).tooltip;
    if new_leads > 0 {
        tr(lang, &format!("{base}: новых лидов {new_leads}"))
    } else {
        base.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_codes() {
        assert_eq!(Lang::parse("ru"), Lang::Ru);
        assert_eq!(Lang::parse("ru-RU"), Lang::Ru);
        assert_eq!(Lang::parse(" RU_ru "), Lang::Ru);
        assert_eq!(Lang::parse("en-US"), Lang::En);
        assert_eq!(Lang::parse("de"), Lang::En);
        assert_eq!(Lang::parse(""), Lang::En);
    }

    #[test]
    fn every_language_has_every_label() {
        for lang in ["ru", "en", "uk", "de-CH", "fr-CA", "pt-PT", "zh-Hans", "zh-Hant", "ja"] {
            let t = text(lang);
            for s in [t.tooltip.to_string(), t.open, t.search, t.stop, t.new_leads, t.sync, t.updates, t.settings, t.quit] {
                assert!(!s.trim().is_empty());
            }
        }
        assert_ne!(text("ru").open, text("en").open);
        assert!(text("en").open.is_ascii());
        assert_eq!(text("en").quit, "Quit");
        assert_eq!(text("de").quit, "Beenden");
    }

    #[test]
    fn hidden_items_leave_the_required_ones() {
        let all = layout(false, true, &[]);
        assert_eq!(all, [None, Some("open"), Some("search"), Some("new"), Some("sync"), None, Some("updates"), Some("settings"), None, Some("quit")]);
        assert!(!layout(false, false, &[]).contains(&Some("sync")), "без учётной записи синхронизировать нечего");
        assert!(layout(true, false, &[]).contains(&Some("stop")));
        let hidden = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let one = layout(true, true, &hidden(&["search"]));
        assert!(!one.contains(&Some("stop")) && !one.contains(&Some("search")) && one.contains(&Some("open")));
        let min = layout(false, true, &hidden(&["open", "search", "new", "sync", "updates", "settings", "quit"]));
        assert_eq!(min, [None, Some("updates"), Some("settings"), None, Some("quit")]);
    }

    #[test]
    fn status_and_tooltip() {
        assert_eq!(status("ru", true, 3), "Идёт поиск · новых: 3");
        assert_eq!(status("en", false, 0), "Idle · new: 0");
        assert_eq!(tooltip("en", 0), "Customers");
        assert_eq!(tooltip("en", 5), "Customers: 5 new leads");
        assert_eq!(tooltip("ru", 5), "Customers: новых лидов 5");
        assert_eq!(status("de", true, 3), "Suche läuft · neu: 3");
    }
}
