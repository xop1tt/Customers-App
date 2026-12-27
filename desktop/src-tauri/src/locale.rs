//! Тексты, которые ядро показывает без окна (меню значка в трее, уведомления Windows), на языке интерфейса.
//! Код пишет их по-русски; переводы — `locales/core.json`, его собирает тест интерфейса из общих словарей (docs/I18N.md).

use std::collections::BTreeMap;
use std::sync::LazyLock;

/// Язык → русский текст или шаблон с `${v}` (любой текст) и `${#}` (число) → перевод с `$1`, `$2`…
static CORE: LazyLock<BTreeMap<String, BTreeMap<String, String>>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../locales/core.json")).unwrap_or_default());

/// Код языка интерфейса в точном написании («zh-hant» → «zh-Hant») или None, если такого языка нет.
pub fn known(code: &str) -> Option<&'static str> {
    let code = code.trim();
    if code.eq_ignore_ascii_case("ru") {
        return Some("ru");
    }
    CORE.keys().map(String::as_str).find(|k| k.eq_ignore_ascii_case(code))
}

/// Язык интерфейса по коду: «ru_RU» — русский, неизвестный — английский, как и у окна.
pub fn parse(code: &str) -> &'static str {
    known(code).unwrap_or_else(|| if code.trim().to_lowercase().starts_with("ru") { "ru" } else { "en" })
}

/// Перевод русского текста ядра; нет перевода — текст остаётся русским.
pub fn tr(lang: &str, ru: &str) -> String {
    CORE.get(lang).and_then(|d| find(d, ru)).unwrap_or_else(|| ru.to_string())
}

fn find(dict: &BTreeMap<String, String>, text: &str) -> Option<String> {
    if let Some(out) = dict.get(text) {
        return Some(out.clone());
    }
    // Чем длиннее неизменяемая часть шаблона, тем он точнее.
    let (_, out, slots) = dict
        .iter()
        .filter(|(k, _)| k.contains("${"))
        .filter_map(|(k, out)| capture(k, text).map(|slots| (k.replace("${v}", "").replace("${#}", "").len(), out, slots)))
        .max_by_key(|(fixed, _, _)| *fixed)?;
    // Вставка бывает списком русских названий: «RSS-ленты, Telegram-каналы».
    let slots: Vec<String> = slots.iter().map(|s| s.split(", ").map(|w| dict.get(w).map_or(w, String::as_str)).collect::<Vec<_>>().join(", ")).collect();
    let mut done = String::new();
    let mut rest = out.as_str();
    while let Some(at) = rest.find('$') {
        done.push_str(&rest[..at]);
        let index = rest[at + 1..].chars().next().and_then(|c| c.to_digit(10));
        match index.and_then(|i| slots.get((i as usize).wrapping_sub(1))) {
            Some(slot) => {
                done.push_str(slot);
                rest = &rest[at + 2..];
            }
            None => {
                done.push('$');
                rest = &rest[at + 1..];
            }
        }
    }
    done.push_str(rest);
    Some(done)
}

/// Значения вставок, если текст подходит под шаблон целиком.
fn capture<'a>(key: &str, text: &'a str) -> Option<Vec<&'a str>> {
    let mut slots = vec![];
    let mut parts = key.split("${");
    let mut rest = text.strip_prefix(parts.next()?)?;
    let mut parts = parts.peekable();
    while let Some(part) = parts.next() {
        let (kind, literal) = part.split_once('}')?;
        let end = if parts.peek().is_none() {
            // Последняя вставка тянется до конца текста.
            rest.len().checked_sub(literal.len()).filter(|_| rest.ends_with(literal))?
        } else {
            rest.find(literal)?
        };
        let slot = &rest[..end];
        if slot.is_empty() || (kind == "#" && !slot.bytes().all(|b| b.is_ascii_digit())) {
            return None;
        }
        slots.push(slot);
        rest = &rest[end + literal.len()..];
    }
    Some(slots)
}

/// Уведомление Windows на языке интерфейса. Чужие слова (сообщения коллег, названия задач, ответы Ai) не переводятся.
pub fn notification(lang: &str, kind: &str, title: &str, body: &str) -> (String, String) {
    if kind == "ai" {
        return (title.to_string(), body.to_string());
    }
    let own_body = match kind {
        "reminder" => false,
        "message" => title == "Новые сообщения" || body == "Карточка CRM",
        _ => true,
    };
    (tr(lang, title), if own_body { tr(lang, body) } else { body.to_string() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_codes() {
        assert_eq!(parse("ru"), "ru");
        assert_eq!(parse(" RU_ru "), "ru");
        assert_eq!(parse("zh-hant"), "zh-Hant");
        assert_eq!(parse("de-AT"), "de-AT");
        assert_eq!(parse("sv"), "en");
        assert_eq!(parse(""), "en");
        assert_eq!(known("sv"), None);
    }

    #[test]
    fn every_language_has_every_text() {
        let keys: Vec<_> = CORE["en"].keys().collect();
        assert!(CORE.len() >= 16 && keys.len() > 30);
        for (lang, d) in CORE.iter() {
            assert_eq!(d.keys().collect::<Vec<_>>(), keys, "{lang}");
            assert!(d.values().all(|v| !v.trim().is_empty()), "{lang}");
        }
    }

    #[test]
    fn templates() {
        assert_eq!(tr("en", "Новых лидов: 7"), "New leads: 7");
        assert_eq!(
            tr("en", "Поиск завершён: новых 3, обновлено 0. С ошибками: RSS-ленты, Telegram-каналы"),
            "Search finished: 3 new, 0 updated. With errors: RSS feeds, Telegram channels"
        );
        assert_eq!(tr("en", "Анна упоминает вас в «Продажи»"), "Анна mentions you in “Продажи”");
        assert_eq!(tr("en", "Анна в «Продажи»"), "Анна in “Продажи”");
        assert_eq!(tr("ru", "Новых лидов: 7"), "Новых лидов: 7");
        assert_eq!(tr("en", "Такого текста нет"), "Такого текста нет");
        assert_eq!(tr("en", ""), "");
        // Цена со знаком доллара в чужом тексте не ломает подстановку.
        assert_eq!(tr("en", "Анна в «$5»"), "Анна in “$5”");
    }

    #[test]
    fn words_of_other_people_stay_as_written() {
        assert_eq!(notification("de", "reminder", "Напоминание о задаче", "Синхронизация").1, "Синхронизация");
        assert_eq!(notification("en", "message", "Анна", "Синхронизация"), ("Анна".into(), "Синхронизация".into()));
        assert_eq!(notification("en", "message", "Новые сообщения", "И ещё 4"), ("New messages".into(), "And 4 more".into()));
        assert_eq!(notification("en", "newLeads", "Найдены новые лиды", "Новых лидов: 2"), ("New leads found".into(), "New leads: 2".into()));
        assert_eq!(notification("en", "ai", "Синхронизация", "x").0, "Синхронизация");
    }
}
