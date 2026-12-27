//! Обновления из GitHub Releases: проверка, список релизов для «Что нового», скачивание с проверкой SHA-256,
//! установка. Без серверов и ключей: публичный API и файлы, которые публикует release.yml.
//! Сетевые вызовы идут через `HttpTransport`, поэтому вся логика проверяется тестами без интернета.

use crate::search::http::{HttpRequest, HttpTransport, SearchError, Sleeper};
use crate::time::Timestamp;
use crate::util::{format_date, parse_date, AppVersion};
use fancy_regex::Regex as FRegex;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const REPOSITORY: &str = "xop1tt/Customers-App";
/// Начало имён файлов снятых с выпуска Beta-сборок (Customers-Beta-v1.3.0-beta.1-Windows-x64-Setup.exe): их приложение не ставит.
pub const BETA_ASSET_PREFIX: &str = "Customers-Beta-";
pub const RELEASES_PAGE: &str = "https://github.com/xop1tt/Customers-App/releases";
pub const WIKI_PAGE: &str = "https://github.com/xop1tt/Customers-App/wiki";

/// Приложение выпускается только для Windows (ADR-115).
pub fn user_agent(version: &str) -> String {
    format!("Customers/{version} (Windows)")
}

#[derive(Debug, Clone, PartialEq)]
pub enum UpdateError {
    BadResponse(u16),
    NoInstaller,
    NoChecksum,
    ChecksumMismatch,
    BadSignature,
    CannotInstall(String),
    NotEnoughSpace(String),
    Network(String),
}

impl std::fmt::Display for UpdateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            UpdateError::BadResponse(code) => write!(f, "GitHub ответил с кодом {code}"),
            UpdateError::NoInstaller => f.write_str("В релизе нет установщика для этой системы"),
            UpdateError::NoChecksum => f.write_str("В релизе нет контрольной суммы установщика, установка небезопасна"),
            UpdateError::ChecksumMismatch => f.write_str("Контрольная сумма скачанного файла не совпала: файл повреждён или подменён"),
            UpdateError::BadSignature => f.write_str("У обновления нет верной подписи разработчика, установка небезопасна"),
            UpdateError::CannotInstall(why) => write!(f, "Не удалось установить обновление: {why}"),
            UpdateError::NotEnoughSpace(why) | UpdateError::Network(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for UpdateError {}

impl From<SearchError> for UpdateError {
    fn from(e: SearchError) -> Self {
        match &e {
            SearchError::Http { status: Some(code), .. } => UpdateError::BadResponse(*code),
            _ => UpdateError::Network(friendly_network(&e.message())),
        }
    }
}

/// Понятное сообщение вместо технической ошибки сети.
pub fn friendly_network(raw: &str) -> String {
    let l = raw.to_lowercase();
    if ["dns", "resolve", "not connected", "offline", "network is unreachable", "no route"].iter().any(|k| l.contains(k)) {
        "Нет подключения к интернету. Приложение работает как прежде, попробуйте позже.".into()
    } else if ["timed out", "timeout", "connection reset", "connection refused", "connection closed", "broken pipe", "error sending request", "connect"]
        .iter()
        .any(|k| l.contains(k))
    {
        "Соединение прервалось, обновление не скачано. Приложение работает как прежде, попробуйте позже.".into()
    } else {
        raw.to_string()
    }
}

// ------------------------------------------------------------------ релизы GitHub

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ReleaseAsset {
    pub name: String,
    #[serde(rename = "browser_download_url")]
    pub download_url: String,
    #[serde(default)]
    pub size: Option<u64>,
    /// «sha256:…», GitHub считает сам для каждого файла релиза.
    #[serde(default)]
    pub digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct ReleaseInfo {
    pub tag_name: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<ReleaseAsset>,
    #[serde(default)]
    pub published_at: Option<String>,
}

impl ReleaseInfo {
    pub fn parse(data: &[u8]) -> Option<Self> {
        serde_json::from_slice(data).ok()
    }
    pub fn published_date(&self) -> Option<Timestamp> {
        self.published_at.as_deref().and_then(parse_date)
    }
    /// Название для списка: «Customers 1.1.0» или тег, если названия нет.
    pub fn title(&self) -> String {
        self.name.clone().filter(|n| !n.is_empty()).unwrap_or_else(|| self.tag_name.clone())
    }
    pub fn checksum_for(&self, installer: &ReleaseAsset) -> Option<&ReleaseAsset> {
        let want = format!("{}.sha256", installer.name);
        self.assets.iter().find(|a| a.name == want)
    }
    /// Подпись файла .sha256 (base64), её делает release.yml.
    pub fn signature_for(&self, installer: &ReleaseAsset) -> Option<&ReleaseAsset> {
        let want = format!("{}.sha256.sig", installer.name);
        self.assets.iter().find(|a| a.name == want)
    }
    /// Установщик Windows: Customers-…-Windows-x64-Setup.exe. Файлы старых Beta-сборок (Customers-Beta-…) и образы
    /// macOS (.dmg) прежних релизов не устанавливаются.
    pub fn installer(&self) -> Option<&ReleaseAsset> {
        self.assets
            .iter()
            .find(|a| a.name.starts_with("Customers-") && !a.name.starts_with(BETA_ASSET_PREFIX) && a.name.to_lowercase().ends_with("-windows-x64-setup.exe"))
    }
}

/// Найденное обновление: версия, установщик и его контрольная сумма.
#[derive(Debug, Clone, PartialEq)]
pub struct AvailableUpdate {
    pub version: AppVersion,
    pub title: String,
    pub notes: String,
    pub page: Option<String>,
    pub installer: ReleaseAsset,
    /// Файл .sha256 рядом с установщиком (запасной способ, если GitHub не прислал digest).
    pub checksum_file: Option<ReleaseAsset>,
    /// Подпись файла .sha256; обязательна, если в программу вшит открытый ключ.
    pub signature_file: Option<ReleaseAsset>,
}

impl AvailableUpdate {
    /// Ожидаемая SHA-256 из ответа GitHub, если она есть.
    pub fn expected_digest(&self) -> Option<String> {
        let d = self.installer.digest.as_deref()?.to_lowercase();
        let hex = d.strip_prefix("sha256:")?;
        is_sha256(hex).then(|| hex.to_string())
    }
}

/// Последние опубликованные релизы, новые сначала (без черновиков и предварительных версий).
pub fn recent(releases: Vec<ReleaseInfo>, limit: usize) -> Vec<ReleaseInfo> {
    releases.into_iter().filter(|r| !r.draft && !r.prerelease).take(limit).collect()
}

/// Есть ли в релизе версия новее установленной и установщик для этой системы.
pub fn update_from(release: &ReleaseInfo, current: &AppVersion) -> Option<AvailableUpdate> {
    if release.draft || release.prerelease {
        return None;
    }
    let version = AppVersion::parse(&release.tag_name).filter(|v| current < v)?;
    let installer = release.installer()?.clone();
    let checksum_file = release.checksum_for(&installer).cloned();
    let signature_file = release.signature_for(&installer).cloned();
    Some(AvailableUpdate {
        version: version.clone(),
        title: release.name.clone().unwrap_or_else(|| format!("Customers {version}")),
        notes: release.body.clone().unwrap_or_default(),
        page: release.html_url.clone(),
        installer,
        checksum_file,
        signature_file,
    })
}

fn api_request(url: String, version: &str) -> HttpRequest {
    HttpRequest {
        method: "GET".into(),
        url,
        headers: vec![
            ("Accept".into(), "application/vnd.github+json".into()),
            ("X-GitHub-Api-Version".into(), "2022-11-28".into()),
            ("User-Agent".into(), user_agent(version)),
        ],
        body: None,
        timeout: 20.0,
    }
}

async fn api_get(t: &dyn HttpTransport, url: String, version: &str) -> Result<crate::search::http::HttpResponse, UpdateError> {
    Ok(t.send(api_request(url, version)).await?)
}

/// Последний релиз из публичного API (без токена: 60 запросов в час на адрес, проверке раз в сутки хватает).
pub async fn fetch_latest(t: &dyn HttpTransport, version: &str) -> Result<ReleaseInfo, UpdateError> {
    let r = api_get(t, format!("https://api.github.com/repos/{REPOSITORY}/releases/latest"), version).await?;
    if r.status != 200 {
        return Err(UpdateError::BadResponse(r.status));
    }
    ReleaseInfo::parse(&r.data).ok_or(UpdateError::BadResponse(200))
}

/// Три последних релиза для раздела «Что нового?».
pub async fn fetch_recent(t: &dyn HttpTransport, version: &str, limit: usize) -> Result<Vec<ReleaseInfo>, UpdateError> {
    let r = api_get(t, format!("https://api.github.com/repos/{REPOSITORY}/releases?per_page=10"), version).await?;
    if r.status != 200 {
        return Err(UpdateError::BadResponse(r.status));
    }
    let all: Vec<ReleaseInfo> = serde_json::from_slice(&r.data).map_err(|_| UpdateError::BadResponse(200))?;
    Ok(recent(all, limit))
}

/// Релиз по номеру версии (для «Что нового» после ручной установки). None — такого релиза нет.
pub async fn fetch_release(t: &dyn HttpTransport, version: &AppVersion, app_version: &str) -> Result<Option<ReleaseInfo>, UpdateError> {
    for tag in [format!("v{version}"), version.to_string()] {
        let r = api_get(t, format!("https://api.github.com/repos/{REPOSITORY}/releases/tags/{tag}"), app_version).await?;
        match r.status {
            404 => continue,
            200 => {
                if let Some(rel) = ReleaseInfo::parse(&r.data).filter(|r| !r.draft) {
                    return Ok(Some(rel));
                }
            }
            code => return Err(UpdateError::BadResponse(code)),
        }
    }
    Ok(None)
}

/// Проверка: есть ли обновление для этой системы. Релиза без установщика для неё считается «обновлений нет».
pub async fn check(t: &dyn HttpTransport, current: &AppVersion) -> Result<Option<AvailableUpdate>, UpdateError> {
    let release = fetch_latest(t, &current.to_string()).await?;
    Ok(update_from(&release, current))
}

// ------------------------------------------------------------------ контрольные суммы

pub fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit())
}

/// Первая 64-символьная шестнадцатеричная строка из файла вида «<sha256>  <имя файла>».
pub fn parse_checksum_file(text: &str) -> Option<String> {
    text.split_whitespace().map(str::to_lowercase).find(|w| is_sha256(w))
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// SHA-256 файла, читается по частям.
pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

// ------------------------------------------------------------------ подпись

/// Открытый ключ разработчика. Закрытый лежит только в окружении `production` на GitHub, поэтому тот, кто подменит
/// файлы релиза, но не доберётся до ключа, обновить программу у людей не сможет.
const UPDATE_KEY_FILE: &str = include_str!("../update-key.pub");

/// Ключи из файла update-key.pub, по одному в строке: обычно один, на время замены — старый и новый.
/// Пусто — ключа ещё нет; Err — ключ записан с ошибкой.
pub fn parse_update_keys(text: &str) -> Result<Vec<[u8; 32]>, UpdateError> {
    use base64::Engine;
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|line| {
            let raw = base64::engine::general_purpose::STANDARD.decode(line).map_err(|_| UpdateError::BadSignature)?;
            raw.try_into().map_err(|_| UpdateError::BadSignature)
        })
        .collect()
}

/// Проверяет подпись файла .sha256 и возвращает сумму из него. Имя установщика в подписанном файле содержит версию:
/// старый, но верно подписанный файл нельзя выдать за новый релиз.
fn signed_digest(update: &AvailableUpdate, sums: &[u8], signature: &str, keys: &[[u8; 32]]) -> Result<String, UpdateError> {
    use base64::Engine;
    let sig = base64::engine::general_purpose::STANDARD.decode(signature.trim()).map_err(|_| UpdateError::BadSignature)?;
    if !keys.iter().any(|key| ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key).verify(sums, &sig).is_ok()) {
        return Err(UpdateError::BadSignature);
    }
    let text = std::str::from_utf8(sums).map_err(|_| UpdateError::BadSignature)?;
    let mut words = text.split_whitespace();
    let (Some(hash), Some(name), None) = (words.next(), words.next(), words.next()) else { return Err(UpdateError::BadSignature) };
    let version = name.strip_prefix("Customers-v").and_then(|r| r.strip_suffix("-Windows-x64-Setup.exe")).and_then(AppVersion::parse);
    if !is_sha256(hash) || name != update.installer.name || version.as_ref() != Some(&update.version) {
        return Err(UpdateError::BadSignature);
    }
    Ok(hash.to_lowercase())
}

// ------------------------------------------------------------------ скачивание

async fn small_file(asset: &ReleaseAsset, t: &dyn HttpTransport) -> Result<Option<Vec<u8>>, UpdateError> {
    let req = HttpRequest {
        method: "GET".into(),
        url: asset.download_url.clone(),
        headers: vec![("User-Agent".into(), user_agent("updater"))],
        body: None,
        timeout: 30.0,
    };
    let r = t.send_limited(req, 64 * 1024).await?;
    Ok((r.status < 400).then_some(r.data))
}

/// Скачивает установщик в `dir/<версия>/`, сверяет подпись (если в программу вшит ключ) и SHA-256.
/// Без контрольной суммы не скачивает.
/// Папка `dir` очищается: старые и недокачанные версии не копятся.
pub async fn download(update: &AvailableUpdate, dir: &Path, t: &dyn HttpTransport, sleeper: &Sleeper) -> Result<PathBuf, UpdateError> {
    download_with_keys(update, dir, t, sleeper, &parse_update_keys(UPDATE_KEY_FILE)?).await
}

async fn download_with_keys(update: &AvailableUpdate, dir: &Path, t: &dyn HttpTransport, sleeper: &Sleeper, keys: &[[u8; 32]]) -> Result<PathBuf, UpdateError> {
    let expected = if !keys.is_empty() {
        // Ключ есть: верим только сумме, которую подписал разработчик.
        let (Some(sum), Some(sig)) = (&update.checksum_file, &update.signature_file) else { return Err(UpdateError::BadSignature) };
        let sums = small_file(sum, t).await?.ok_or(UpdateError::NoChecksum)?;
        let sig = small_file(sig, t).await?.ok_or(UpdateError::BadSignature)?;
        signed_digest(update, &sums, &String::from_utf8_lossy(&sig), keys)?
    } else {
        // Сумма: digest от GitHub, иначе файл .sha256 из релиза.
        let mut expected = update.expected_digest();
        if expected.is_none() {
            if let Some(sum) = &update.checksum_file {
                expected = small_file(sum, t).await?.and_then(|b| parse_checksum_file(&String::from_utf8_lossy(&b)));
            }
        }
        expected.ok_or(UpdateError::NoChecksum)?
    };

    let mut data = None;
    for attempt in 1..=3u32 {
        let req = HttpRequest {
            method: "GET".into(),
            url: update.installer.download_url.clone(),
            headers: vec![("User-Agent".into(), user_agent("updater"))],
            body: None,
            timeout: 900.0,
        };
        match t.send(req).await {
            Ok(r) if r.status == 200 => {
                data = Some(r.data);
                break;
            }
            Ok(r) => return Err(UpdateError::BadResponse(r.status)),
            Err(SearchError::Http { transient: true, .. }) if attempt < 3 => sleeper(f64::from(attempt) * 4.0).await, // обрыв связи: пробуем снова
            Err(e) => return Err(e.into()),
        }
    }
    let data = data.ok_or_else(|| UpdateError::Network("Соединение прервалось, обновление не скачано.".into()))?;
    if sha256_hex(&data) != expected {
        return Err(UpdateError::ChecksumMismatch);
    }
    let _ = std::fs::remove_dir_all(dir);
    let work = dir.join(update.version.to_string());
    std::fs::create_dir_all(&work).map_err(|e| UpdateError::CannotInstall(e.to_string()))?;
    let file = work.join(&update.installer.name);
    std::fs::write(&file, &data).map_err(|e| UpdateError::CannotInstall(e.to_string()))?;
    Ok(file)
}

// ------------------------------------------------------------------ установка

/// Скачанное и проверенное обновление, запомненное между запусками.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StagedRecord {
    pub version: String,
    pub path: String,
    pub title: String,
    pub notes: String,
    /// Сумма проверенного файла: перед запуском сверяется ещё раз. В записях до ADR-119 её нет.
    #[serde(default)]
    pub sha256: String,
}

impl StagedRecord {
    /// Файл лежит на диске, возможно, несколько дней: перед запуском убеждаемся, что он тот же самый.
    pub fn verify_file(&self) -> Result<(), UpdateError> {
        match sha256_file(Path::new(&self.path)) {
            Ok(sum) if is_sha256(&self.sha256) && sum == self.sha256 => Ok(()),
            Ok(_) => Err(UpdateError::ChecksumMismatch),
            Err(e) => Err(UpdateError::CannotInstall(e.to_string())),
        }
    }
}

/// Параметры тихой установки Inno Setup. RELAUNCH сообщает установщику, что приложение нужно открыть снова.
pub const WINDOWS_INSTALLER_ARGS: [&str; 5] = ["/SILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CLOSEAPPLICATIONS", "/RELAUNCH=1"];

/// Windows: запускает скачанный установщик тихо; он сам закроет приложение и откроет его снова.
#[cfg(windows)]
pub fn launch_windows_installer(path: &Path) -> Result<(), UpdateError> {
    std::process::Command::new(path).args(WINDOWS_INSTALLER_ARGS).spawn().map(|_| ()).map_err(|e| UpdateError::CannotInstall(e.to_string()))
}

// ------------------------------------------------------------------ расписание проверок

/// Варианты частоты автоматической проверки: часы и подпись.
pub const INTERVALS: [(u32, &str); 6] =
    [(1, "Каждый час"), (3, "Каждые 3 часа"), (6, "Каждые 6 часов"), (12, "Каждые 12 часов"), (24, "Раз в сутки"), (168, "Раз в неделю")];

pub fn normalized_interval(hours: Option<i64>) -> u32 {
    hours.and_then(|h| INTERVALS.iter().find(|(x, _)| i64::from(*x) == h)).map(|(h, _)| *h).unwrap_or(24)
}

/// Пора ли проверять обновления. Небольшой запас, чтобы проверка «раз в час» не сдвигалась на следующий тик;
/// после неудачи повторяем не чаще раза в час.
pub fn should_check(automatic: bool, interval_hours: u32, last_check: Option<Timestamp>, last_attempt: Option<Timestamp>, now: Timestamp) -> bool {
    if !automatic {
        return false;
    }
    if let Some(l) = last_check {
        if now.duration_since(l) < crate::time::secs(i64::from(interval_hours) * 3600 - 300) {
            return false;
        }
    }
    if let Some(a) = last_attempt {
        if now.duration_since(a) < crate::time::secs(3600 - 300) {
            return false;
        }
    }
    true
}

pub fn stamp(d: &Timestamp) -> String {
    format_date(d)
}

// ------------------------------------------------------------------ проверка при запуске и установка в простое

/// Сколько ждать ответа GitHub при запуске: дольше окно-заставка не держит, приложение открывается как обычно.
pub const LAUNCH_CHECK_TIMEOUT_SECS: u64 = 8;
/// Через сколько минут без действий за компьютером скачанное обновление ставится само.
pub const IDLE_INSTALL_MINUTES: u64 = 15;
/// Повторная попытка поставить ту же версию при запуске — не раньше, чем через час (защита от цикла перезапусков).
pub const LAUNCH_RETRY_MINUTES: i64 = 60;

/// Показывать ли окно-заставку с проверкой обновлений при запуске.
/// Не показывается, если копия не обновляется сама (отладка, ручная сборка), проверки выключены
/// или приложение запущено свёрнутым (автозапуск с системой, перезапуск после установки в простое).
pub fn launch_check_wanted(can_update: bool, check_updates: bool, check_on_launch: bool, hidden_launch: bool) -> bool {
    can_update && check_updates && check_on_launch && !hidden_launch
}

/// Можно ли ставить версию при запуске: та же версия уже ставилась меньше часа назад и не встала — не повторяем.
pub fn may_install_at_launch(version: &AppVersion, last_version: Option<&str>, last_at: Option<Timestamp>, now: Timestamp) -> bool {
    match (last_version, last_at) {
        (Some(v), Some(at)) if v == version.to_string() => now.duration_since(at) >= crate::time::minutes(LAUNCH_RETRY_MINUTES),
        _ => true,
    }
}

/// Пора ли поставить скачанное обновление само: включено, оно готово, за компьютером давно никого нет
/// и приложение ничем не занято (идёт поиск, открыто окно с вводом). `idle_secs` — None, если система не сообщает.
pub fn should_install_when_idle(enabled: bool, ready: bool, idle_secs: Option<u64>, busy: bool) -> bool {
    enabled && ready && !busy && idle_secs.map(|s| s >= IDLE_INSTALL_MINUTES * 60).unwrap_or(false)
}

// ------------------------------------------------------------------ описание релиза: Markdown → обычный текст

static RE_COMMENT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<!--.*?-->").unwrap());
static RE_HEADING: Lazy<Regex> = Lazy::new(|| Regex::new(r"^#{1,6}\s*").unwrap());
static RE_HEADING_END: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+#+$").unwrap());
static RE_LIST: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[-*+]\s+(\[[ xX]\]\s+)?(.*)$").unwrap());
static RE_ORDERED: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d+[.)]\s+").unwrap());
static RE_TRAIL: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+$").unwrap());

static INLINE: Lazy<Vec<(FRegex, &'static str)>> = Lazy::new(|| {
    [
        (r"!\[([^\]]*)\]\([^)]*\)", "$1"),
        (r"\[([^\]]+)\]\(([^)\s]+)[^)]*\)", "$1"),
        (r"<(https?://[^>\s]+)>", "$1"),
        (r"</?[A-Za-z][^>]*>", ""),
        (r"`+([^`]*)`+", "$1"),
        (r"\*\*\*(.+?)\*\*\*", "$1"),
        (r"\*\*(.+?)\*\*", "$1"),
        (r"(?<![A-Za-z0-9_])__(.+?)__(?![A-Za-z0-9_])", "$1"),
        (r"(?<![\*\w])\*(?!\s)([^*]+?)(?<!\s)\*(?![\*\w])", "$1"),
        (r"(?<![A-Za-z0-9_])_(?!\s)([^_]+?)(?<!\s)_(?![A-Za-z0-9_])", "$1"),
        (r"~~(.+?)~~", "$1"),
    ]
    .into_iter()
    .map(|(p, r)| (FRegex::new(p).expect("regex"), r))
    .collect()
});

/// Разметка внутри строки: ссылки, картинки, жирный, курсив, зачёркнутый, код, HTML-теги.
fn inline(s: &str) -> String {
    let mut t = s.to_string();
    for (re, rep) in INLINE.iter() {
        t = re.replace_all(&t, *rep).into_owned();
    }
    t
}

/// Горизонтальные линии «---», «***», «___», «===».
fn is_rule(trimmed: &str) -> bool {
    let compact: Vec<char> = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    compact.len() >= 3 && ["-", "*", "_", "="].iter().any(|m| compact.iter().all(|c| c.to_string() == *m))
}

/// Описание релиза (Markdown с GitHub) в обычный читаемый текст: без «**», «##», обратных кавычек и ссылок,
/// списки — с точками «•», переносы строк сохраняются, лишние пустые строки схлопываются.
/// `limit` — максимум символов; текст обрезается по границе строки с многоточием.
pub fn plain_notes(markdown: &str, limit: Option<usize>) -> String {
    let text = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let text = RE_COMMENT.replace_all(&text, "").into_owned();
    let mut out: Vec<String> = vec![];
    let mut in_fence = false;
    for raw in text.split('\n') {
        let trimmed = raw.trim_matches(|c| c == ' ' || c == '\t');
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            out.push(raw.replace('\t', "  "));
            continue;
        }
        if trimmed.is_empty() {
            out.push(String::new());
            continue;
        }
        if is_rule(trimmed) {
            continue;
        }
        let mut line = trimmed.to_string();
        let mut indent = String::new();
        // Уровень вложенности списка — по отступу в исходной строке.
        let lead: usize = raw.chars().take_while(|c| *c == ' ' || *c == '\t').map(|c| if c == '\t' { 4 } else { 1 }).sum();
        if lead >= 2 {
            indent = "  ".repeat((lead / 2).min(4));
        }
        while let Some(rest) = line.strip_prefix('>') {
            line = rest.trim_matches(|c| c == ' ' || c == '\t').to_string();
        }
        if line.starts_with('#') {
            line = RE_HEADING.replace(&line, "").into_owned();
            line = RE_HEADING_END.replace(&line, "").into_owned();
            indent.clear();
        } else if let Some(m) = RE_LIST.captures(&line) {
            let boxed = m.get(1).map(|b| b.as_str().trim().to_string()).unwrap_or_default();
            let mark = if boxed.is_empty() {
                "•"
            } else if boxed == "[ ]" {
                "☐"
            } else {
                "☑"
            };
            line = format!("{indent}{mark} {}", &m[2]);
            indent.clear();
        } else if RE_ORDERED.is_match(&line) {
            line = format!("{indent}{line}");
            indent.clear();
        }
        out.push(format!("{indent}{}", inline(&line)));
    }
    // Схлопываем пустые строки и обрезаем края.
    let mut lines: Vec<String> = vec![];
    for l in out {
        if l.trim().is_empty() {
            if lines.last().map(|x| !x.is_empty()).unwrap_or(false) {
                lines.push(String::new());
            }
        } else {
            lines.push(RE_TRAIL.replace(&l, "").into_owned());
        }
    }
    while lines.last().map(String::is_empty).unwrap_or(false) {
        lines.pop();
    }
    while lines.first().map(String::is_empty).unwrap_or(false) {
        lines.remove(0);
    }
    let mut result = lines.join("\n");
    if let Some(limit) = limit {
        if result.chars().count() > limit {
            let mut cut: String = result.chars().take(limit).collect();
            if let Some(nl) = cut.rfind('\n') {
                if cut[..nl].chars().count() > limit / 2 {
                    cut.truncate(nl);
                }
            }
            result = format!("{}…", cut.trim());
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::http::{no_sleep, testing::FakeTransport, HttpResponse};

    fn v(s: &str) -> AppVersion {
        AppVersion::parse(s).unwrap()
    }

    fn release_json(tag: &str, assets: &str) -> String {
        format!(
            r#"{{"tag_name":"{tag}","name":"Customers {tag}","body":"Что нового","html_url":"https://github.com/xop1tt/Customers-App/releases/tag/{tag}","draft":false,"prerelease":false,"published_at":"2026-11-05T09:42:00Z","assets":[{assets}]}}"#
        )
    }

    fn asset(name: &str, digest: Option<&str>) -> String {
        let d = digest.map(|d| format!(r#","digest":"{d}""#)).unwrap_or_default();
        format!(r#"{{"name":"{name}","browser_download_url":"https://github.com/dl/{name}","size":1000{d}}}"#)
    }

    fn full_release(tag: &str) -> ReleaseInfo {
        let assets = [
            asset(&format!("Customers-{tag}-macOS.dmg"), None),
            asset(&format!("Customers-{tag}-macOS.dmg.sha256"), None),
            asset(&format!("Customers-{tag}-Windows-x64-Setup.exe"), None),
            asset(&format!("Customers-{tag}-Windows-x64-Setup.exe.sha256"), None),
        ]
        .join(",");
        ReleaseInfo::parse(release_json(tag, &assets).as_bytes()).unwrap()
    }

    #[test]
    fn never_picks_old_beta_installers() {
        let assets = [asset("Customers-Beta-v1.3.0-beta.1-macOS.dmg", None), asset("Customers-Beta-v1.3.0-beta.1-Windows-x64-Setup.exe", None)].join(",");
        let r = ReleaseInfo::parse(release_json("v1.3.0", &assets).as_bytes()).unwrap();
        assert!(r.installer().is_none());
        assert!(update_from(&r, &v("1.2.0")).is_none());
    }

    #[test]
    fn picks_windows_installer_only() {
        // В прежних релизах рядом лежали образы macOS: приложение берёт только установщик Windows (ADR-115).
        let r = full_release("v1.2.0");
        assert_eq!(r.installer().unwrap().name, "Customers-v1.2.0-Windows-x64-Setup.exe");
        let only_mac = ReleaseInfo::parse(release_json("v1.2.0", &asset("Customers-v1.2.0-macOS.dmg", None)).as_bytes()).unwrap();
        assert!(only_mac.installer().is_none());
        let odd = ReleaseInfo::parse(release_json("v1.2.0", &asset("Other.exe", None)).as_bytes()).unwrap();
        assert!(odd.installer().is_none());
    }

    #[test]
    fn update_only_for_newer_published_release() {
        let r = full_release("v1.2.0");
        let u = update_from(&r, &v("1.1.0")).unwrap();
        assert_eq!(u.version, v("1.2.0"));
        assert_eq!(u.checksum_file.as_ref().unwrap().name, "Customers-v1.2.0-Windows-x64-Setup.exe.sha256");
        assert_eq!(u.page.as_deref(), Some("https://github.com/xop1tt/Customers-App/releases/tag/v1.2.0"));
        assert!(update_from(&r, &v("1.2.0")).is_none());
        assert!(update_from(&r, &v("2.0")).is_none());
        let mut draft = r.clone();
        draft.draft = true;
        assert!(update_from(&draft, &v("1.0")).is_none());
        let mut pre = r;
        pre.prerelease = true;
        assert!(update_from(&pre, &v("1.0")).is_none());
    }

    #[test]
    fn digest_and_checksum_file_parsing() {
        let hex = "ab".repeat(32);
        let rel = ReleaseInfo::parse(
            release_json("v1.2.0", &asset("Customers-v1.2.0-Windows-x64-Setup.exe", Some(&format!("sha256:{}", hex.to_uppercase())))).as_bytes(),
        )
        .unwrap();
        assert_eq!(update_from(&rel, &v("1.0")).unwrap().expected_digest(), Some(hex.clone()));
        let bad = ReleaseInfo::parse(release_json("v1.2.0", &asset("Customers-v1.2.0-Windows-x64-Setup.exe", Some("sha256:123"))).as_bytes()).unwrap();
        assert_eq!(update_from(&bad, &v("1.0")).unwrap().expected_digest(), None);
        assert_eq!(parse_checksum_file(&format!("{}  Customers.exe\n", hex.to_uppercase())), Some(hex));
        assert_eq!(parse_checksum_file("не сумма"), None);
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn recent_skips_drafts_and_prereleases() {
        let mut d = full_release("v1.3.0");
        d.draft = true;
        let mut p = full_release("v1.2.5");
        p.prerelease = true;
        let list = recent(vec![d, p, full_release("v1.2.0"), full_release("v1.1.0"), full_release("v1.0.0")], 2);
        assert_eq!(list.iter().map(|r| r.tag_name.as_str()).collect::<Vec<_>>(), ["v1.2.0", "v1.1.0"]);
        assert_eq!(full_release("v1.0.0").published_date().unwrap().as_second(), 1_793_871_720);
    }

    #[tokio::test]
    async fn check_uses_github_api_and_reports_errors() {
        let t =
            FakeTransport::new(vec![Ok(HttpResponse::new(200, release_json("v1.2.0", &[asset("Customers-v1.2.0-Windows-x64-Setup.exe", None)].join(","))))]);
        assert!(check(t.as_ref(), &v("1.1.0")).await.unwrap().is_some());
        let sent = &t.requests.lock().unwrap()[0];
        assert_eq!(sent.url, "https://api.github.com/repos/xop1tt/Customers-App/releases/latest");
        assert!(sent.headers.iter().any(|h| h.0 == "User-Agent" && h.1.starts_with("Customers/1.1.0")));
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(403, ""))]);
        assert_eq!(check(t.as_ref(), &v("1.1.0")).await.unwrap_err(), UpdateError::BadResponse(403));
        let t = FakeTransport::new(vec![Err(SearchError::http("dns error", None, true))]);
        assert!(check(t.as_ref(), &v("1.1.0")).await.unwrap_err().to_string().starts_with("Нет подключения"));
    }

    #[tokio::test]
    async fn fetch_release_tries_both_tag_spellings() {
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(404, "")), Ok(HttpResponse::new(200, release_json("1.2.0", "")))]);
        let r = fetch_release(t.as_ref(), &v("1.2.0"), "1.2.0").await.unwrap().unwrap();
        assert_eq!(r.tag_name, "1.2.0");
        assert!(t.urls()[0].ends_with("/tags/v1.2.0") && t.urls()[1].ends_with("/tags/1.2.0"));
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(404, "")), Ok(HttpResponse::new(404, ""))]);
        assert!(fetch_release(t.as_ref(), &v("9.9"), "1.0").await.unwrap().is_none());
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(500, ""))]);
        assert_eq!(fetch_release(t.as_ref(), &v("1.2"), "1.0").await.unwrap_err(), UpdateError::BadResponse(500));
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(200, format!("[{},{}]", release_json("v1.2.0", ""), release_json("v1.1.0", ""))))]);
        assert_eq!(fetch_recent(t.as_ref(), "1.0", 1).await.unwrap().len(), 1);
    }

    fn update_with(data: &[u8], digest: bool) -> AvailableUpdate {
        let mut rel = full_release("v1.2.0");
        if digest {
            let exe = rel.assets.iter_mut().find(|a| a.name.ends_with("-Setup.exe")).unwrap();
            exe.digest = Some(format!("sha256:{}", sha256_hex(data)));
        }
        update_from(&rel, &v("1.0")).unwrap()
    }

    #[tokio::test]
    async fn download_verifies_checksum_and_stores_file() {
        let dir = tempfile::tempdir().unwrap();
        let data = b"INSTALLER-BYTES".to_vec();
        let u = update_with(&data, true);
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(200, data.clone()))]);
        let path = download(&u, dir.path(), t.as_ref(), &no_sleep()).await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), data);
        assert!(path.ends_with("1.2.0/Customers-v1.2.0-Windows-x64-Setup.exe"));
        assert_eq!(sha256_file(&path).unwrap(), sha256_hex(&data));

        // сумма из файла .sha256
        let u = update_with(&data, false);
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(200, format!("{}  x.exe", sha256_hex(&data)))), Ok(HttpResponse::new(200, data.clone()))]);
        download(&u, dir.path(), t.as_ref(), &no_sleep()).await.unwrap();
    }

    #[tokio::test]
    async fn download_refuses_bad_or_missing_checksum_and_keeps_old_files() {
        let dir = tempfile::tempdir().unwrap();
        let keep = dir.path().join("keep.txt");
        std::fs::write(&keep, "x").unwrap();
        let u = update_with(b"good", true);
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(200, "подмена"))]);
        assert_eq!(download(&u, dir.path(), t.as_ref(), &no_sleep()).await.unwrap_err(), UpdateError::ChecksumMismatch);
        assert!(keep.exists(), "при ошибке прежние файлы не трогаются");
        let mut none = update_with(b"good", false);
        none.checksum_file = None;
        assert_eq!(download(&none, dir.path(), FakeTransport::new(vec![]).as_ref(), &no_sleep()).await.unwrap_err(), UpdateError::NoChecksum);
        let t = FakeTransport::new(vec![Ok(HttpResponse::new(404, ""))]);
        assert_eq!(download(&u, dir.path(), t.as_ref(), &no_sleep()).await.unwrap_err(), UpdateError::BadResponse(404));
    }

    fn signer(seed: u8) -> (ring::signature::Ed25519KeyPair, [u8; 32]) {
        use ring::signature::KeyPair;
        let pair = ring::signature::Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap();
        let public = pair.public_key().as_ref().try_into().unwrap();
        (pair, public)
    }

    fn signed(pair: &ring::signature::Ed25519KeyPair, text: &str) -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(pair.sign(text.as_bytes()))
    }

    #[tokio::test]
    async fn with_a_key_only_signed_updates_are_accepted() {
        let dir = tempfile::tempdir().unwrap();
        let data = b"INSTALLER-BYTES".to_vec();
        let (pair, key) = signer(7);
        let mut u = update_with(&data, true);
        let name = u.installer.name.clone();
        let reply = |s: &str| Ok(HttpResponse::new(200, s.to_string()));
        let sums = format!("{}  {name}\r\n", sha256_hex(&data));

        // Подписи в релизе нет: верная сумма от GitHub не спасает, установщик даже не скачивается.
        let t = FakeTransport::new(vec![]);
        assert_eq!(download_with_keys(&u, dir.path(), t.as_ref(), &no_sleep(), &[key]).await.unwrap_err(), UpdateError::BadSignature);
        assert!(t.urls().is_empty());

        u.signature_file =
            Some(ReleaseAsset { name: format!("{name}.sha256.sig"), download_url: "https://github.com/dl/sig".into(), size: None, digest: None });
        let t = FakeTransport::new(vec![reply(&sums), reply(&format!("{}\n", signed(&pair, &sums))), Ok(HttpResponse::new(200, data.clone()))]);
        let path = download_with_keys(&u, dir.path(), t.as_ref(), &no_sleep(), &[key]).await.unwrap();
        assert_eq!(std::fs::read(path).unwrap(), data);

        let old = format!("{}  Customers-v1.1.0-Windows-x64-Setup.exe\n", sha256_hex(&data));
        for (sums, sig, why) in [
            (sums.clone(), signed(&signer(8).0, &sums), "чужой ключ"),
            (sums.replace("  ", " "), signed(&pair, &sums), "подписан другой текст"),
            (old.clone(), signed(&pair, &old), "подпись от прежней версии"),
            (sums.clone(), "мусор".into(), "не подпись"),
        ] {
            let t = FakeTransport::new(vec![reply(&sums), reply(&sig)]);
            assert_eq!(download_with_keys(&u, dir.path(), t.as_ref(), &no_sleep(), &[key]).await.unwrap_err(), UpdateError::BadSignature, "{why}");
        }

        // Замена ключа: программа знает старый и новый, подходит подпись любым из них.
        let (new_pair, new_key) = signer(9);
        for pair in [&pair, &new_pair] {
            let t = FakeTransport::new(vec![reply(&sums), reply(&signed(pair, &sums)), Ok(HttpResponse::new(200, data.clone()))]);
            assert!(download_with_keys(&u, dir.path(), t.as_ref(), &no_sleep(), &[key, new_key]).await.is_ok());
        }

        // Подпись верная, но сам файл подменён.
        let t = FakeTransport::new(vec![reply(&sums), reply(&signed(&pair, &sums)), reply("подмена")]);
        assert_eq!(download_with_keys(&u, dir.path(), t.as_ref(), &no_sleep(), &[key]).await.unwrap_err(), UpdateError::ChecksumMismatch);
    }

    #[test]
    fn update_key_file_is_valid() {
        use base64::Engine;
        assert!(parse_update_keys(UPDATE_KEY_FILE).is_ok(), "в update-key.pub записан не ключ");
        assert!(parse_update_keys("# только пояснение\n\n").unwrap().is_empty());
        let line = base64::engine::general_purpose::STANDARD.encode([5u8; 32]);
        assert_eq!(parse_update_keys(&format!("# ключ\r\n{line}\r\n")).unwrap(), [[5u8; 32]]);
        assert!(parse_update_keys(&format!("{line}\nкоротко")).is_err(), "ошибка во втором ключе тоже видна");
        assert!(parse_update_keys("коротко").is_err(), "ошибка в ключе не должна отключать проверку");
        assert!(parse_update_keys("AAAA").is_err());
    }

    #[test]
    fn staged_file_is_checked_again_before_launch() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Setup.exe");
        std::fs::write(&file, b"good").unwrap();
        let rec = StagedRecord { version: "1.2.0".into(), path: file.display().to_string(), title: "t".into(), notes: "n".into(), sha256: sha256_hex(b"good") };
        assert_eq!(rec.verify_file(), Ok(()));
        std::fs::write(&file, b"evil").unwrap();
        assert_eq!(rec.verify_file(), Err(UpdateError::ChecksumMismatch));
        let old: StagedRecord = serde_json::from_str(r#"{"version":"1.2.0","path":"x","title":"t","notes":"n"}"#).unwrap();
        assert!(old.verify_file().is_err(), "запись прежней версии без суммы не запускается");
    }

    #[tokio::test]
    async fn download_retries_dropped_connections_up_to_three_times() {
        let dir = tempfile::tempdir().unwrap();
        let u = update_with(b"ok", true);
        let drop = || Err(SearchError::http("connection reset", None, true));
        let t = FakeTransport::new(vec![drop(), drop(), Ok(HttpResponse::new(200, "ok"))]);
        assert!(download(&u, dir.path(), t.as_ref(), &no_sleep()).await.is_ok());
        let t = FakeTransport::new(vec![drop(), drop(), drop()]);
        let e = download(&u, dir.path(), t.as_ref(), &no_sleep()).await.unwrap_err();
        assert!(e.to_string().starts_with("Соединение прервалось"), "{e}");
        assert_eq!(t.requests.lock().unwrap().len(), 3);
    }

    #[test]
    fn install_constants_keep_previous_behavior() {
        assert!(WINDOWS_INSTALLER_ARGS.contains(&"/RELAUNCH=1") && WINDOWS_INSTALLER_ARGS.contains(&"/CLOSEAPPLICATIONS"));
    }

    #[test]
    fn check_schedule() {
        let now = crate::time::now();
        assert!(!should_check(false, 24, None, None, now));
        assert!(should_check(true, 24, None, None, now));
        assert!(!should_check(true, 24, Some(now - crate::time::hours(23)), None, now));
        assert!(should_check(true, 24, Some(now - crate::time::hours(25)), None, now));
        assert!(should_check(true, 1, Some(now - crate::time::minutes(56)), None, now), "запас на тик таймера");
        assert!(!should_check(true, 1, Some(now - crate::time::hours(3)), Some(now - crate::time::minutes(10)), now), "после неудачи — не чаще раза в час");
        assert_eq!(normalized_interval(Some(6)), 6);
        assert_eq!(normalized_interval(Some(5)), 24);
        assert_eq!(normalized_interval(None), 24);
    }

    #[test]
    fn launch_check_only_for_visible_updatable_launch() {
        assert!(launch_check_wanted(true, true, true, false));
        assert!(!launch_check_wanted(false, true, true, false), "копия без автообновления");
        assert!(!launch_check_wanted(true, false, true, false), "проверки выключены");
        assert!(!launch_check_wanted(true, true, false, false), "проверка при запуске выключена");
        assert!(!launch_check_wanted(true, true, true, true), "запуск свёрнутым");
    }

    #[test]
    fn launch_install_is_not_retried_in_a_loop() {
        let now = crate::time::now();
        let ver = v("1.2.0");
        assert!(may_install_at_launch(&ver, None, None, now));
        assert!(!may_install_at_launch(&ver, Some("1.2.0"), Some(now - crate::time::minutes(5)), now));
        assert!(may_install_at_launch(&ver, Some("1.2.0"), Some(now - crate::time::minutes(61)), now));
        assert!(may_install_at_launch(&ver, Some("1.1.0"), Some(now - crate::time::minutes(5)), now), "другая версия");
    }

    #[test]
    fn idle_install_needs_long_idle_and_free_app() {
        let long = Some(IDLE_INSTALL_MINUTES * 60);
        assert!(should_install_when_idle(true, true, long, false));
        assert!(!should_install_when_idle(true, true, Some(IDLE_INSTALL_MINUTES * 60 - 1), false));
        assert!(!should_install_when_idle(true, true, None, false), "система не сообщает время простоя");
        assert!(!should_install_when_idle(true, true, long, true), "приложение занято");
        assert!(!should_install_when_idle(true, false, long, false), "обновление не скачано");
        assert!(!should_install_when_idle(false, true, long, false), "выключено");
    }

    #[test]
    fn notes_become_plain_text() {
        let md = "<!-- скрыто -->\n## What's Changed\n* Новая **кнопка** обновления с [прогрессом](https://x.y/z) by @xop1tt in https://github.com/xop1tt/Customers-App/pull/63\n  * вложенный `пункт`\n- [x] сделано\n- [ ] нет\n1. первый\n\n\n---\n> цитата *курсив* и _тоже_ ~~старое~~\n```\nкод  **как есть**\n```\n**Full Changelog**: https://github.com/a/b/compare/v1...v2\n";
        let t = plain_notes(md, None);
        let lines: Vec<&str> = t.lines().collect();
        assert_eq!(lines[0], "What's Changed");
        assert_eq!(lines[1], "• Новая кнопка обновления с прогрессом by @xop1tt in https://github.com/xop1tt/Customers-App/pull/63");
        assert_eq!(lines[2], "  • вложенный пункт");
        assert_eq!(&lines[3..6], ["☑ сделано", "☐ нет", "1. первый"]);
        assert_eq!(lines[6], "");
        assert_eq!(lines[7], "цитата курсив и тоже старое");
        assert_eq!(lines[8], "код  **как есть**");
        assert_eq!(lines[9], "Full Changelog: https://github.com/a/b/compare/v1...v2");
        assert!(!t.contains("<!--") && !t.contains("---"));
    }

    #[test]
    fn notes_are_cut_on_line_boundary() {
        let md = "строка один\nстрока два\nстрока три\nстрока четыре";
        let cut = plain_notes(md, Some(30));
        assert!(cut.ends_with('…') && cut.chars().count() <= 31, "{cut}");
        assert_eq!(cut, "строка один\nстрока два…");
        assert_eq!(plain_notes("коротко", Some(30)), "коротко");
        assert_eq!(plain_notes("", None), "");
        assert_eq!(plain_notes("snake_case_name и 2*3*4", None), "snake_case_name и 2*3*4");
    }
}
