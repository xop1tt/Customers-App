//! Отчёты о вылетах, зависаниях и ошибках. Ничего не отправляется само: приложение собирает текст, показывает его,
//! и по кнопке открывает в браузере новое обращение в Issues репозитория. Отправляет его сам пользователь
//! со своей учётной записью GitHub, поэтому в приложении нет ни ключей, ни сервера.

use crate::time::Timestamp;
use crate::updates::REPOSITORY;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

// ------------------------------------------------------------------ журнал ошибок

/// Журнал ошибок: последние сообщения, по строке на сообщение. Лежит в папке журналов приложения
/// (Windows %LOCALAPPDATA%\Customers\logs) и никуда не отправляется сам.
#[derive(Debug, Clone)]
pub struct ErrorLog {
    path: PathBuf,
    keep: usize,
}

impl ErrorLog {
    pub fn new(logs_dir: &Path) -> Self {
        Self { path: logs_dir.join("errors.log"), keep: 300 }
    }
    pub fn with_keep(mut self, keep: usize) -> Self {
        self.keep = keep.max(1);
        self
    }
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Добавляет строку и оставляет только последние `keep` строк. Журнал не должен ронять приложение.
    pub fn append(&self, message: &str, at: Timestamp) {
        if let Some(dir) = self.path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let line = format!("{}  {}", crate::util::format_date(&at), scrub(&message.replace(['\n', '\r'], " ")));
        let mut lines = self.recent(self.keep - 1);
        lines.push(line);
        let _ = fs::write(&self.path, lines.join("\n") + "\n");
    }

    /// Последние `count` строк журнала, старые сначала.
    pub fn recent(&self, count: usize) -> Vec<String> {
        if count == 0 {
            return vec![];
        }
        let Ok(text) = fs::read_to_string(&self.path) else { return vec![] };
        let lines: Vec<String> = text.lines().filter(|l| !l.is_empty()).map(str::to_string).collect();
        lines[lines.len().saturating_sub(count)..].to_vec()
    }

    pub fn clear(&self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Убирает параметры запроса из адресов (в них бывают ключи доступа).
pub fn scrub(message: &str) -> String {
    use once_cell::sync::Lazy;
    static RE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"(https?://[^\s?#]+)[?#]\S*").unwrap());
    RE.replace_all(message, "$1?…").into_owned()
}

// ------------------------------------------------------------------ файлы отчётов

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashFile {
    pub path: PathBuf,
    #[serde(with = "crate::time::serde_auto")]
    pub date: Timestamp,
    pub kind: String,
}

fn modified(path: &Path) -> Timestamp {
    fs::metadata(path).ok().and_then(|m| m.modified().ok()).and_then(crate::time::from_system).unwrap_or(crate::time::NEVER)
}

/// Собственные отчёты приложения о сбоях (`crash-*.txt` после паники), новые сначала.
pub fn find(own_dir: &Path, newer_than: Option<Timestamp>) -> Vec<CrashFile> {
    let mut found = vec![];
    let Ok(entries) = fs::read_dir(own_dir) else { return found };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !(name.starts_with("crash-") && name.ends_with(".txt")) {
            continue;
        }
        let date = modified(&e.path());
        if newer_than.is_some_and(|n| date <= n) {
            continue;
        }
        found.push(CrashFile { kind: "Вылет".to_string(), path: e.path(), date });
    }
    found.sort_by_key(|c| std::cmp::Reverse(c.date));
    found
}

/// Убирает из текста домашнюю папку и имя пользователя.
pub fn redact(text: &str, home: &str, user: &str) -> String {
    let mut s = text.to_string();
    if !home.is_empty() {
        s = s.replace(home, "~");
        if home.contains('\\') {
            s = s.replace(&home.replace('\\', "/"), "~");
        }
    }
    if user.chars().count() >= 3 {
        s = s.replace(user, "<user>");
    }
    s
}

/// Начало отчёта для обращения: не больше `limit` знаков.
pub fn summary(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// Ссылка на новое обращение (Issue) с готовым текстом. GitHub не принимает очень длинные адреса,
/// поэтому текст в ссылке обрезается.
pub fn issue_url(repository: &str, title: &str, body: &str, max_body: usize) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    let mut text: String = body.to_string();
    if text.chars().count() > max_body {
        text = text.chars().take(max_body).collect::<String>() + "\n\n…(текст обрезан: полный отчёт скопирован в буфер обмена, вставьте его ниже)";
    }
    format!(
        "https://github.com/{repository}/issues/new?title={}&body={}",
        utf8_percent_encode(title, NON_ALPHANUMERIC),
        utf8_percent_encode(&text, NON_ALPHANUMERIC)
    )
}

pub fn default_issue_url(title: &str, body: &str) -> String {
    issue_url(REPOSITORY, &redact_secrets(title), &issue_body(body), 6000)
}

/// Текст обращения перед отправкой: секреты скрыты, а если в тексте есть отпечаток сбоя, в начало ставится
/// невидимая метка для робота сортировки. Метка идёт первой, чтобы её не отрезало ограничение длины ссылки.
pub fn issue_body(body: &str) -> String {
    use once_cell::sync::Lazy;
    static FP: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"Отпечаток сбоя: ([0-9a-f]{12})\b").unwrap());
    let clean = redact_secrets(body);
    match FP.captures(&clean) {
        Some(c) => format!("<!-- {FINGERPRINT_MARKER} {} -->\n{clean}", &c[1]),
        None => clean,
    }
}

// ------------------------------------------------------------------ отпечаток и очистка

/// Метка отпечатка в тексте обращения. По ней робот в репозитории (`.github/workflows/crash-triage.yml`)
/// группирует одинаковые сбои. Формат менять только вместе со скриптом `.github/scripts/crash_triage.py`.
pub const FINGERPRINT_MARKER: &str = "customers-crash:";

/// Убирает из строки то, что меняется от запуска к запуску: адреса, числа, строки в кавычках и номера строк.
fn normalize(line: &str) -> String {
    use once_cell::sync::Lazy;
    static HEX: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"0x[0-9a-fA-F]+").unwrap());
    static QUOTED: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r#""[^"]*"|'[^']*'|`[^`]*`"#).unwrap());
    static LINE: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r":\d+(:\d+)?\b").unwrap());
    static NUM: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"\d+").unwrap());
    let s = HEX.replace_all(line, "#");
    let s = QUOTED.replace_all(&s, "…");
    let s = LINE.replace_all(&s, "");
    let s = NUM.replace_all(&s, "#");
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Отпечаток сбоя: 12 шестнадцатеричных знаков. Одинаковый у одной и той же неполадки на разных компьютерах
/// и в соседних версиях: в него входят вид сбоя, место паники и её сообщение, но не время, адреса, пути, числа
/// и номера строк. Личных данных в отпечатке нет, и восстановить по нему текст нельзя.
/// `None`, если в отчёте нет места паники («Где: …»): такие отчёты не группируются.
pub fn fingerprint(kind: &str, raw: &str) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut parts: Vec<String> = vec![kind.to_string()];
    // Собственный отчёт о панике: место (файл без номера строки) и сообщение без чисел и значений.
    let at = raw.lines().find_map(|l| l.strip_prefix("Где: "))?;
    let file = at.rsplit_once(':').map(|(f, _)| f).unwrap_or(at).replace('\\', "/");
    let message = raw.lines().skip_while(|l| !l.starts_with("Где: ")).nth(1).unwrap_or_default();
    parts.push(file);
    parts.push(normalize(message));
    let digest = Sha256::digest(parts.join("\n").as_bytes());
    Some(hex::encode(digest)[..12].to_string())
}

/// Скрывает в тексте отчёта то, что похоже на секреты и личные данные: адреса почты, токены и ключи
/// известных сервисов, значения после «password=», «token:» и подобных. Срабатывает с запасом: лучше
/// скрыть лишнее, чем отправить ключ.
pub fn redact_secrets(text: &str) -> String {
    use once_cell::sync::Lazy;
    static RULES: Lazy<Vec<(regex::Regex, &'static str)>> = Lazy::new(|| {
        [
            (r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "<почта>"),
            (r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}", "$1 <скрыто>"),
            (r"\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|sb_(publishable|secret)_[A-Za-z0-9_-]{10,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b", "<ключ>"),
            (r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", "<токен>"),
            (r#"(?i)\b(password|passwd|pwd|пароль|token|secret|api[_-]?key|access[_-]?key|authorization)(["']?\s*[:=]\s*)["']?[^\s"',;}]+"#, "$1$2<скрыто>"),
        ]
        .into_iter()
        .map(|(re, to)| (regex::Regex::new(re).unwrap(), to))
        .collect()
    });
    let mut s = scrub(text);
    for (re, to) in RULES.iter() {
        s = re.replace_all(&s, *to).into_owned();
    }
    redact_phones(&s)
}

/// Скрывает телефоны: с «+» и без, слитно и через пробелы, скобки, точки и любые тире. Любые 10 и больше цифр
/// подряд считаются телефоном, поэтому вместе с ними скрываются ИНН, метки времени Unix и номера карт. Даты, версии,
/// адреса памяти, хеши и UUID остаются: без них отчёт бесполезен.
/// Те же правила у робота сортировки (`.github/scripts/crash_triage.py`), общие примеры для тестов обоих —
/// `tests/fixtures/report_phones.json`.
fn redact_phones(text: &str) -> String {
    use once_cell::sync::Lazy;
    static RE: Lazy<regex::Regex> = Lazy::new(|| {
        regex::Regex::new(concat!(
            r"(?P<keep>",
            r"\b(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?)?\b",
            r"|\b20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[-_]?(?:[01]\d|2[0-3])[0-5]\d[0-5]\d\b",
            r"|\b0x[0-9a-fA-F]+\b",
            r"|\b[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\b",
            r"|(?:Отпечаток сбоя|customers-crash): [0-9a-f]{12}\b",
            r")|(?P<hex>\bh?[0-9a-fA-F]{16,}\b)",
            r"|(?:\+[^\S\r\n]?)?\(?\d(?:(?:[^\S\r\n]|[().\-\x{2010}-\x{2015}\x{2212}]){0,4}\d){6,}",
        ))
        .unwrap()
    });
    RE.replace_all(text, |c: &regex::Captures| {
        let found = &c[0];
        let keep = c.name("keep").is_some()
            || match c.name("hex") {
                Some(_) => found.contains(|ch: char| ch.is_ascii_alphabetic()),
                None => !looks_like_phone(found),
            };
        if keep {
            found.to_string()
        } else {
            "<телефон>".to_string()
        }
    })
    .into_owned()
}

/// Телефон ли это: `s` — цифры с разделителями, не меньше семи цифр.
fn looks_like_phone(s: &str) -> bool {
    use once_cell::sync::Lazy;
    static LOCAL: Lazy<regex::Regex> = Lazy::new(|| regex::Regex::new(r"(?:^|\D)\d{3}[-\x{2010}-\x{2015}\s]\d\d[-\x{2010}-\x{2015}\s]\d\d(?:\D|$)").unwrap());
    if s.starts_with('+') {
        return true;
    }
    // Версии и дроби: 10.0.26100.1234, 0.8571428571. В телефоне отдельной группы «0» не бывает.
    if s.chars().all(|c| c.is_numeric() || c == '.') && s.split('.').any(|group| group == "0") {
        return false;
    }
    let digits = s.chars().filter(|c| c.is_numeric()).count();
    digits >= 10 || (s.chars().count() >= 11 && !s.contains('.')) || LOCAL.is_match(s)
}

// ------------------------------------------------------------------ паника

/// Сохраняет отчёт о панике в `crash-ГГГГММДД-ЧЧММСС.txt` и добавляет строку в журнал ошибок.
/// При следующем запуске приложение предложит отчёт посмотреть и отправить.
pub fn install_panic_hook(logs_dir: PathBuf, app_version: String) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let now = crate::time::now();
        let location = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_else(|| "?".into());
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "без сообщения".into());
        let report = format!(
            "Customers {app_version}, {} {}\n{}\nГде: {location}\n{message}\n\n{}\n",
            std::env::consts::OS,
            std::env::consts::ARCH,
            crate::util::format_date(&now),
            std::backtrace::Backtrace::force_capture()
        );
        let dir = logs_dir.join("crashes");
        let _ = fs::create_dir_all(&dir);
        let _ = fs::write(dir.join(format!("crash-{}.txt", now.strftime("%Y%m%d-%H%M%S"))), scrub(&report));
        ErrorLog::new(&logs_dir).append(&format!("Паника: {message} ({location})"), now);
        previous(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_panic_reports_are_found_in_own_dir() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("crash-20261107-120000.txt"), "x").unwrap();
        fs::write(dir.path().join("other.txt"), "x").unwrap();
        let f = find(dir.path(), None);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].kind, "Вылет");
        assert!(find(dir.path(), Some(crate::time::now() + crate::time::secs(60))).is_empty());
        assert!(find(&dir.path().join("missing"), None).is_empty());
    }

    #[test]
    fn summary_is_the_start_of_the_text() {
        assert_eq!(summary("Process: LeadGenerator\nCrashed Thread: 0", 7), "Process");
        assert_eq!(summary("одна строка", 5), "одна ");
    }

    #[test]
    fn redaction() {
        assert_eq!(redact("/Users/maksim/Library/x and maksim", "/Users/maksim", "maksim"), "~/Library/x and <user>");
        assert_eq!(redact(r"C:\Users\Anna\x и C:/Users/Anna/y", r"C:\Users\Anna", "Anna"), "~\\x и ~/y".replace("~\\x", r"~\x"));
        assert_eq!(redact("ab", "", "ab"), "ab", "короткие имена не скрываются");
    }

    #[test]
    fn issue_url_is_truncated_and_has_no_plus() {
        let url = issue_url("o/r", "Вылет", &format!("{} C++", "a".repeat(50)), 40);
        let u = url::Url::parse(&url).unwrap();
        assert_eq!(u.path(), "/o/r/issues/new");
        let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
        assert_eq!(q["title"], "Вылет");
        assert!(q["body"].starts_with(&"a".repeat(40)) && q["body"].contains("текст обрезан"));
        assert!(!url.contains('+'));
        assert!(default_issue_url("t", "b").starts_with("https://github.com/xop1tt/Customers-App/issues/new"));
    }

    #[test]
    fn error_log_keeps_last_lines_and_scrubs_urls() {
        let dir = tempfile::tempdir().unwrap();
        let log = ErrorLog::new(dir.path()).with_keep(3);
        for i in 1..=5 {
            log.append(&format!("ошибка {i}\nвторая строка"), crate::time::now());
        }
        let lines = log.recent(10);
        assert_eq!(lines.len(), 3);
        assert!(lines.last().unwrap().ends_with("ошибка 5 вторая строка"));
        log.append("GET https://api.example.com/x?key=SECRET#frag не удалось", crate::time::now());
        let last = log.recent(1).remove(0);
        assert!(last.contains("https://api.example.com/x?…") && !last.contains("SECRET"));
        log.clear();
        assert!(log.recent(10).is_empty());
    }

    #[test]
    fn fingerprint_of_panic_ignores_line_numbers_and_values() {
        let p = |line: u32, v: &str, home: &str| {
            format!("Customers 1.2.{line}, windows x86_64\n2026-12-0{}\nГде: src{home}workspace/store.rs:{line}\nindex out of bounds: len is {v} but index is 7 \"{home}\"\n\nbacktrace", line % 9)
        };
        assert_eq!(fingerprint("Вылет", &p(120, "3", "/")), fingerprint("Вылет", &p(131, "5", "/")));
        assert_eq!(fingerprint("Вылет", &p(120, "3", "/")), fingerprint("Вылет", &p(120, "3", "\\")));
        let other = "Где: src/db.rs:5\nattempt to divide by zero\n";
        assert_ne!(fingerprint("Вылет", &p(1, "1", "/")), fingerprint("Вылет", other));
        assert_ne!(fingerprint("Вылет", other), fingerprint("Зависание", other));
        assert_eq!(fingerprint("Вылет", &p(1, "1", "/")).unwrap().len(), 12);
        assert_eq!(fingerprint("Вылет", "Customers 1.2.3\nбез места паники"), None, "без места сбоя нет отпечатка");
    }

    #[test]
    fn secrets_and_contacts_are_redacted() {
        let raw = format!(
            "mail anna.k@example.ru, auth Bearer abcdefghijklmnop, key {}, jwt {}, {}=hunter2x, tel +7 (900) 123-45-67, url https://x.io/a?token=1",
            ["ghp", "_", &"A".repeat(30)].concat(),
            ["eyJ", "hbGciOiJIUzI1NiJ9.", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0.", "c2lnbmF0dXJlc2ln"].concat(),
            ["pass", "word"].concat()
        );
        let s = redact_secrets(&raw);
        for leaked in ["anna.k", "abcdefghijklmnop", "AAAAAAAAAA", "eyJhbGci", "hunter2x", "123-45-67", "token=1"] {
            assert!(!s.contains(leaked), "{leaked} в {s}");
        }
        assert!(s.contains("<почта>") && s.contains("<ключ>") && s.contains("<телефон>"));
        assert_eq!(redact_secrets("store.rs: index 7 of 3, версия 1.2.3"), "store.rs: index 7 of 3, версия 1.2.3");
    }

    #[test]
    fn phones_are_redacted_and_debug_numbers_stay() {
        let cases: serde_json::Value = serde_json::from_str(include_str!("../tests/fixtures/report_phones.json")).unwrap();
        let list = |key: &str| cases[key].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect::<Vec<_>>();
        for phone in list("redacted") {
            assert_eq!(redact_secrets(&phone), "<телефон>", "{phone}");
            for around in list("around") {
                let clean = redact_secrets(&around.replace("{}", &phone));
                assert_eq!(clean, around.replace("{}", "<телефон>"), "{phone}");
                assert_eq!(redact_secrets(&clean), clean, "повторная очистка ничего не меняет");
            }
        }
        for text in list("kept") {
            assert_eq!(redact_secrets(&text), text);
        }
    }

    #[test]
    fn issue_title_is_redacted() {
        let url = default_issue_url("Не звонит 9001234567", "9001234567");
        assert!(!url.contains("9001234567"), "{url}");
    }

    #[test]
    fn issue_body_gets_marker_only_with_fingerprint() {
        let b = issue_body("Customers 1.0\nОтпечаток сбоя: 0123456789ab (Вылет)\nпочта a.b@c.io");
        assert!(b.starts_with("<!-- customers-crash: 0123456789ab -->\n"), "{b}");
        assert!(!b.contains("a.b@c.io"));
        assert!(issue_body("Отпечаток сбоя: 123456789012 (Вылет)").starts_with("<!-- customers-crash: 123456789012 -->"), "отпечаток из одних цифр");
        assert_eq!(issue_body("Просто проблема"), "Просто проблема");
        assert!(!issue_body("Отпечаток сбоя: XYZ").contains("customers-crash"));
    }
}
