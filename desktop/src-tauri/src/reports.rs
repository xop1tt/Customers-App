//! Отчёты о вылетах, зависаниях и ошибках. Ничего не отправляется само: приложение собирает текст, показывает его,
//! и по кнопке открывает в браузере новое обращение в Issues репозитория. Отправляет его сам пользователь
//! со своей учётной записью GitHub, поэтому в приложении нет ни ключей, ни сервера.

use crate::time::Timestamp;
use crate::updates::REPOSITORY;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

// ------------------------------------------------------------------ журнал ошибок

/// Журнал ошибок: последние сообщения, по строке на сообщение. Лежит в папке журналов приложения
/// (macOS ~/Library/Logs/LeadGenerator, Windows %LOCALAPPDATA%\Customers\logs) и никуда не отправляется сам.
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

fn kind_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_lowercase).as_deref() {
        Some("hang") | Some("spin") => "Зависание",
        Some("diag") => "Сбой ресурсов",
        _ => "Вылет",
    }
}

const SYSTEM_EXTENSIONS: [&str; 5] = ["ips", "crash", "hang", "spin", "diag"];

/// Каталоги отчётов macOS (~/Library/Logs/DiagnosticReports и Retired).
pub fn system_report_dirs(home: &Path) -> Vec<PathBuf> {
    let logs = home.join("Library/Logs/DiagnosticReports");
    vec![logs.clone(), logs.join("Retired")]
}

/// Отчёт относится к этому приложению: macOS называет файлы по имени процесса.
/// Отчёты снятой с выпуска Customers Beta («customers-beta…», «Customers Beta…») сюда не попадают.
pub fn is_ours(file_name: &str) -> bool {
    let ext = Path::new(file_name).extension().and_then(|e| e.to_str()).map(str::to_lowercase).unwrap_or_default();
    if !SYSTEM_EXTENSIONS.contains(&ext.as_str()) {
        return false;
    }
    let beta = ["customers-beta", "Customers Beta", "Customers-Beta"].iter().any(|p| file_name.starts_with(p));
    !beta && ["LeadGenerator", "Lead Generator", "Customers", "customers"].iter().any(|p| file_name.starts_with(p))
}

fn modified(path: &Path) -> Timestamp {
    fs::metadata(path).ok().and_then(|m| m.modified().ok()).and_then(crate::time::from_system).unwrap_or(crate::time::NEVER)
}

/// Отчёты этого приложения, новые сначала: системные (macOS) и собственные (`crash-*.txt` после паники).
pub fn find(system_dirs: &[PathBuf], own_dir: Option<&Path>, newer_than: Option<Timestamp>) -> Vec<CrashFile> {
    let mut found = vec![];
    let mut scan = |dir: &Path, own: bool| {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let ok = if own { name.starts_with("crash-") && name.ends_with(".txt") } else { is_ours(&name) };
            if !ok {
                continue;
            }
            let date = modified(&e.path());
            if newer_than.is_some_and(|n| date <= n) {
                continue;
            }
            found.push(CrashFile { kind: kind_of(&e.path()).to_string(), path: e.path(), date });
        }
    };
    for d in system_dirs {
        scan(d, false);
    }
    if let Some(d) = own_dir {
        scan(d, true);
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

/// Главное из отчёта: тип исключения и стек упавшего потока.
/// Отчёт .ips — строка-заголовок JSON и тело JSON; если разобрать не вышло, берётся начало текста.
pub fn summary(text: &str, frames: usize, fallback_limit: usize) -> String {
    let fallback = || text.chars().take(fallback_limit).collect::<String>();
    let Some((head, body)) = text.split_once('\n') else { return fallback() };
    let (Ok(header), Ok(body)) = (serde_json::from_str::<Value>(head), serde_json::from_str::<Value>(body)) else { return fallback() };
    if !header.is_object() || !body.is_object() {
        return fallback();
    }
    let mut out: Vec<String> = vec![];
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    if let Some(v) = s(&header, "app_version") {
        out.push(format!("Версия: {v}"));
    }
    if let Some(v) = s(&header, "os_version") {
        out.push(format!("macOS: {v}"));
    }
    if let Some(v) = s(&header, "timestamp") {
        out.push(format!("Время: {v}"));
    }
    if let Some(e) = body.get("exception") {
        let fields: Vec<String> = ["type", "signal", "codes", "subtype"].iter().filter_map(|k| s(e, k)).collect();
        out.push(format!("Исключение: {}", fields.join(", ")));
    }
    if let Some(ind) = body.get("termination").and_then(|t| s(t, "indicator")) {
        out.push(format!("Завершение: {ind}"));
    }
    if let Some(asi) = body.get("asi").and_then(Value::as_object) {
        for (lib, msgs) in asi {
            let m: Vec<&str> = msgs.as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            out.push(format!("{lib}: {}", m.join(" ")));
        }
    }
    let images = body.get("usedImages").and_then(Value::as_array).cloned().unwrap_or_default();
    if let Some(threads) = body.get("threads").and_then(Value::as_array) {
        let faulting = body
            .get("faultingThread")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .or_else(|| threads.iter().position(|t| t.get("triggered").and_then(Value::as_bool) == Some(true)))
            .unwrap_or(0);
        if let Some(fs) = threads.get(faulting).and_then(|t| t.get("frames")).and_then(Value::as_array) {
            out.push(String::new());
            out.push(format!("Поток {faulting}:"));
            for (i, f) in fs.iter().take(frames).enumerate() {
                let image = f
                    .get("imageIndex")
                    .and_then(Value::as_i64)
                    .filter(|i| *i >= 0)
                    .and_then(|i| images.get(i as usize))
                    .and_then(|im| s(im, "name"))
                    .unwrap_or_else(|| "?".into());
                let symbol = s(f, "symbol").unwrap_or_else(|| format!("+0x{:x}", f.get("imageOffset").and_then(Value::as_u64).unwrap_or(0)));
                out.push(format!("{i}  {image}  {symbol}"));
            }
        }
    }
    if out.is_empty() {
        fallback()
    } else {
        out.join("\n")
    }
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
    issue_url(REPOSITORY, title, &issue_body(body), 6000)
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

/// Сколько верхних кадров стека входит в отпечаток: глубже начинаются кадры, которые зависят от пути вызова.
const FINGERPRINT_FRAMES: usize = 8;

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
/// и в соседних версиях: в него входят вид сбоя, тип исключения и верхние кадры стека, но не время, адреса,
/// пути и номера строк. Личных данных в отпечатке нет, и восстановить по нему текст нельзя.
/// `None`, если в отчёте не нашлось ни исключения, ни стека: такие отчёты не группируются.
pub fn fingerprint(kind: &str, raw: &str) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut parts: Vec<String> = vec![kind.to_string()];
    let ips = raw.split_once('\n').and_then(|(h, b)| {
        let h = serde_json::from_str::<Value>(h).ok().filter(Value::is_object)?;
        let b = serde_json::from_str::<Value>(b).ok().filter(Value::is_object)?;
        Some((h, b))
    });
    if let Some((_, body)) = ips {
        let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
        if let Some(e) = body.get("exception") {
            parts.push(format!("{} {}", s(e, "type"), s(e, "signal")));
        }
        let images = body.get("usedImages").and_then(Value::as_array).cloned().unwrap_or_default();
        let threads = body.get("threads").and_then(Value::as_array).cloned().unwrap_or_default();
        let faulting = body
            .get("faultingThread")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .or_else(|| threads.iter().position(|t| t.get("triggered").and_then(Value::as_bool) == Some(true)))
            .unwrap_or(0);
        if let Some(frames) = threads.get(faulting).and_then(|t| t.get("frames")).and_then(Value::as_array) {
            for f in frames.iter().take(FINGERPRINT_FRAMES) {
                let image = f
                    .get("imageIndex")
                    .and_then(Value::as_i64)
                    .filter(|i| *i >= 0)
                    .and_then(|i| images.get(i as usize))
                    .map(|im| s(im, "name"))
                    .unwrap_or_default();
                // Без символа смещение внутри образа меняется от сборки к сборке: остаётся только имя образа.
                parts.push(format!("{image} {}", normalize(&s(f, "symbol"))));
            }
        }
    } else if let Some(at) = raw.lines().find_map(|l| l.strip_prefix("Где: ")) {
        // Собственный отчёт о панике: место (файл без номера строки) и сообщение без чисел и значений.
        let file = at.rsplit_once(':').map(|(f, _)| f).unwrap_or(at).replace('\\', "/");
        let message = raw.lines().skip_while(|l| !l.starts_with("Где: ")).nth(1).unwrap_or_default();
        parts.push(file);
        parts.push(normalize(message));
    } else {
        // Текстовый отчёт macOS (.crash и подобные): заголовок одинаков у разных сбоев, поэтому берутся только
        // тип исключения и кадры упавшего потока. Нет ни того, ни другого — отпечатка нет и группировать нечего.
        let exception = raw.lines().filter_map(|l| l.trim().strip_prefix("Exception Type:")).map(normalize).next();
        let frames: Vec<String> = raw
            .lines()
            .skip_while(|l| !is_crashed_thread(l))
            .skip(1)
            .map(str::trim)
            .take_while(|l| !l.is_empty())
            .take(FINGERPRINT_FRAMES)
            .map(normalize)
            .collect();
        if exception.is_none() && frames.is_empty() {
            return None;
        }
        parts.extend(exception);
        parts.extend(frames);
    }
    let digest = Sha256::digest(parts.join("\n").as_bytes());
    Some(hex::encode(digest)[..12].to_string())
}

/// Строка «Thread 3 Crashed:» (или «Thread 3 crashed with …») в текстовом отчёте macOS.
fn is_crashed_thread(line: &str) -> bool {
    let l = line.trim_start();
    l.starts_with("Thread ") && l.to_lowercase().contains(" crashed")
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
            (r"\+?\d[\d\s()-]{9,}\d", "<телефон>"),
        ]
        .into_iter()
        .map(|(re, to)| (regex::Regex::new(re).unwrap(), to))
        .collect()
    });
    let mut s = scrub(text);
    for (re, to) in RULES.iter() {
        s = re.replace_all(&s, *to).into_owned();
    }
    s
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
    fn crash_reports_of_old_beta_are_not_ours() {
        for n in ["customers-beta-2026-11-09-120000.ips", "Customers Beta_2026-11-09.hang"] {
            assert!(!is_ours(n), "{n}");
        }
        for n in ["customers-2026-11-09-120000.ips", "LeadGenerator-2026-11-06-120000.ips", "Customers-2026-11-07.ips"] {
            assert!(is_ours(n), "{n}");
        }
        assert!(!is_ours("customers-notes.txt"));
    }

    #[test]
    fn only_own_reports_are_found() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "LeadGenerator-2026-11-06-120000.ips",
            "LeadGenerator_2026-11-06-120500.hang",
            "Customers-2026-11-07.ips",
            "Safari-2026-11-06-120000.ips",
            "LeadGenerator-notes.txt",
        ] {
            fs::write(dir.path().join(name), "x").unwrap();
        }
        let missing = dir.path().join("missing");
        let found = find(&[dir.path().to_path_buf(), missing], None, None);
        let names: std::collections::HashSet<String> = found.iter().map(|f| f.path.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(
            names,
            ["LeadGenerator-2026-11-06-120000.ips", "LeadGenerator_2026-11-06-120500.hang", "Customers-2026-11-07.ips"].map(String::from).into_iter().collect()
        );
        assert_eq!(found.iter().find(|f| f.path.extension().unwrap() == "hang").unwrap().kind, "Зависание");
        assert!(find(&[dir.path().to_path_buf()], None, Some(crate::time::now() + crate::time::secs(60))).is_empty());
    }

    #[test]
    fn own_panic_reports_are_found_in_own_dir() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("crash-20261107-120000.txt"), "x").unwrap();
        fs::write(dir.path().join("other.txt"), "x").unwrap();
        let f = find(&[], Some(dir.path()), None);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].kind, "Вылет");
    }

    #[test]
    fn summary_of_ips() {
        let header = r#"{"app_name":"LeadGenerator","app_version":"1.0.3","os_version":"macOS 15.1 (24B83)","timestamp":"2026-11-06 12:00:00.00 +0300"}"#;
        let body = r#"{"exception":{"type":"EXC_BREAKPOINT","signal":"SIGTRAP"},"faultingThread":0,"usedImages":[{"name":"SwiftUI"},{"name":"LeadGenerator"}],"threads":[{"triggered":true,"frames":[{"imageIndex":0,"symbol":"EnvironmentValues.subscript.getter"},{"imageIndex":1,"imageOffset":4096}]}]}"#;
        let s = summary(&format!("{header}\n{body}"), 30, 4000);
        assert!(s.contains("Версия: 1.0.3") && s.contains("EXC_BREAKPOINT, SIGTRAP"));
        assert!(s.contains("0  SwiftUI  EnvironmentValues.subscript.getter"));
        assert!(s.contains("1  LeadGenerator  +0x1000"));
    }

    #[test]
    fn summary_falls_back_to_text() {
        assert_eq!(summary("Process: LeadGenerator\nCrashed Thread: 0", 30, 7), "Process");
        assert_eq!(summary("одна строка", 30, 5), "одна ");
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
    fn fingerprint_ignores_addresses_times_and_lines() {
        let body = |off: u64, sym: &str| {
            format!(
                r#"{{"exception":{{"type":"EXC_BAD_ACCESS","signal":"SIGSEGV"}},"faultingThread":0,"usedImages":[{{"name":"customers"}}],"threads":[{{"frames":[{{"imageIndex":0,"symbol":"{sym}","imageOffset":{off}}}]}}]}}"#
            )
        };
        let a = format!("{{\"timestamp\":\"2026-11-06\"}}\n{}", body(10, "core::panic 0x1f2e"));
        let b = format!("{{\"timestamp\":\"2026-12-01\"}}\n{}", body(99, "core::panic 0xaaaa"));
        let c = format!("{{\"timestamp\":\"2026-12-01\"}}\n{}", body(99, "store::open"));
        assert_eq!(fingerprint("Вылет", &a), fingerprint("Вылет", &b));
        assert_ne!(fingerprint("Вылет", &a), fingerprint("Вылет", &c));
        assert_ne!(fingerprint("Вылет", &a), fingerprint("Зависание", &a));
        assert_eq!(fingerprint("Вылет", &a).unwrap().len(), 12);
        assert!(fingerprint("Вылет", &a).unwrap().chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn fingerprint_of_panic_ignores_line_numbers_and_values() {
        let p = |line: u32, v: &str, home: &str| {
            format!("Customers 1.2.{line}, macos aarch64\n2026-12-0{}\nГде: src{home}workspace/store.rs:{line}\nindex out of bounds: len is {v} but index is 7 \"{home}\"\n\nbacktrace", line % 9)
        };
        assert_eq!(fingerprint("Вылет", &p(120, "3", "/")), fingerprint("Вылет", &p(131, "5", "/")));
        assert_eq!(fingerprint("Вылет", &p(120, "3", "/")), fingerprint("Вылет", &p(120, "3", "\\")));
        let other = "Где: src/db.rs:5\nattempt to divide by zero\n";
        assert_ne!(fingerprint("Вылет", &p(1, "1", "/")), fingerprint("Вылет", other));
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
    fn issue_body_gets_marker_only_with_fingerprint() {
        let b = issue_body("Customers 1.0\nОтпечаток сбоя: 0123456789ab (Вылет)\nпочта a.b@c.io");
        assert!(b.starts_with("<!-- customers-crash: 0123456789ab -->\n"), "{b}");
        assert!(!b.contains("a.b@c.io"));
        assert_eq!(issue_body("Просто проблема"), "Просто проблема");
        assert!(!issue_body("Отпечаток сбоя: XYZ").contains("customers-crash"));
    }

    #[test]
    fn fingerprint_of_legacy_text_report_uses_exception_and_crashed_thread() {
        let report = |exc: &str, frame: &str| {
            format!("Process: Customers [{}]\nPath: /Applications/Customers.app\nVersion: 1.2.3\n\nException Type: {exc}\n\nThread 0:\n0 libsystem 0x1 idle + 4\n\nThread 2 Crashed:\n0   customers   0x000000010 {frame} + 16\n1   customers   0x000000020 main + 8\n\nThread 3:\n0 x 0x1 y\n", exc.len())
        };
        let a = report("EXC_BAD_ACCESS (SIGSEGV)", "store::open");
        let b = report("EXC_BAD_ACCESS (SIGSEGV)", "store::open").replace("0x000000010", "0x000000777");
        let c = report("EXC_BAD_ACCESS (SIGSEGV)", "db::migrate");
        let d = report("EXC_CRASH (SIGABRT)", "store::open");
        assert_eq!(fingerprint("Вылет", &a), fingerprint("Вылет", &b));
        assert_ne!(fingerprint("Вылет", &a), fingerprint("Вылет", &c));
        assert_ne!(fingerprint("Вылет", &a), fingerprint("Вылет", &d));
        assert_eq!(fingerprint("Вылет", "Process: Customers\nVersion: 1.2.3\nбез стека"), None, "без сигнатуры сбоя нет отпечатка");
    }
}
