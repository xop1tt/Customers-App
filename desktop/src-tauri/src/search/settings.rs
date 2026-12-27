//! Настройки поиска. Хранятся в базе пользователя как JSON и синхронизируются через облако, поэтому
//! имена полей совпадают с теми, что писали версии для macOS и Windows. Недостающие поля берутся по
//! умолчанию: новые настройки не сбрасывают сохранённые.

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const RSS: &str = "fl_ru";
pub const TELEGRAM: &str = "telegram_channels";
pub const VK: &str = "vk_communities";
pub const OSM: &str = "osm_organizations";
pub const ALL_SOURCES: [&str; 4] = [RSS, TELEGRAM, VK, OSM];

pub const ORDER_KEYWORDS: &[&str] = &[
    "сайт",
    "бот",
    "приложени",
    "разработ",
    "программист",
    "автоматизац",
    "crm",
    "срм",
    "парсер",
    "интеграц",
    "лендинг",
    "верстк",
    "доработ",
    "интернет-магазин",
    "telegram",
    "телеграм",
    "python",
    "api",
];

/// Своя частота ленты, канала или сообщества — не чаще раза в 2 часа, как и автопоиск (решение Maksim).
pub const MIN_ITEM_HOURS: f64 = 2.0;

/// Сведения об одной ленте, канале или сообществе. Списки остались списками строк: их читают прежние версии.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SourceItem {
    /// Когда добавлено. У добавленных до ADR-117 даты нет.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added_at: Option<String>,
    /// Своя частота проверки, часы; нет — «По умолчанию», вместе с источником.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interval_hours: Option<f64>,
}

pub type SourceItems = BTreeMap<String, SourceItem>;

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FeedSourceSettings {
    pub enabled: bool,
    pub interval_hours: f64,
    pub feeds: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub items: SourceItems,
    /// Пусто — в оценку идут все записи.
    pub keywords: Vec<String>,
}

impl Default for FeedSourceSettings {
    fn default() -> Self {
        Self { enabled: true, interval_hours: 2.0, feeds: strings(&["https://www.fl.ru/rss/all.xml"]), items: Default::default(), keywords: vec![] }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TelegramSourceSettings {
    pub enabled: bool,
    pub interval_hours: f64,
    pub channels: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub items: SourceItems,
    pub max_pages: u32,
    pub keywords: Vec<String>,
}

impl Default for TelegramSourceSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_hours: 3.0,
            channels: strings(&["teleworko", "vacanciesbest", "freetasks", "theyseeku"]),
            items: Default::default(),
            max_pages: 3,
            keywords: strings(ORDER_KEYWORDS),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct VkSourceSettings {
    pub enabled: bool,
    pub interval_hours: f64,
    pub communities: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub items: SourceItems,
    pub page_size: u32,
    pub max_pages: u32,
    pub keywords: Vec<String>,
}

impl Default for VkSourceSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_hours: 3.0,
            communities: vec![],
            items: Default::default(),
            page_size: 50,
            max_pages: 2,
            keywords: strings(&["сайт", "бот", "приложени", "разработ", "программист", "автоматизац", "crm", "парсер", "интеграц"]),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsmCategory {
    pub key: String,
    pub label: String,
    pub group: String,
    pub filters: Vec<String>,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default = "ten")]
    pub weight: f64,
}

fn yes() -> bool {
    true
}
fn ten() -> f64 {
    10.0
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogFile {
    categories: Vec<OsmCategory>,
    group_titles: BTreeMap<String, String>,
}

/// Единый каталог категорий OpenStreetMap (data/osm_catalog.json). Его читает и интерфейс.
static CATALOG: Lazy<CatalogFile> = Lazy::new(|| serde_json::from_str(include_str!("../../data/osm_catalog.json")).expect("osm_catalog.json"));

pub fn osm_categories() -> Vec<OsmCategory> {
    CATALOG.categories.clone()
}

pub fn osm_group_titles() -> BTreeMap<String, String> {
    CATALOG.group_titles.clone()
}

/// Сохранённые категории пользователя плюс новые из каталога (выключенные): выбор пользователя не меняется.
pub fn merge_categories(stored: Vec<OsmCategory>) -> Vec<OsmCategory> {
    let known: std::collections::HashSet<String> = stored.iter().map(|c| c.key.clone()).collect();
    let mut out = stored;
    out.extend(CATALOG.categories.iter().filter(|c| !known.contains(&c.key)).cloned());
    out
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OsmSourceSettings {
    pub enabled: bool,
    pub interval_hours: f64,
    pub regions: Vec<String>,
    pub categories: Vec<OsmCategory>,
    pub check_websites: bool,
    /// Одинаковый запрос регион × категория не чаще, чем раз в N дней.
    pub refresh_days: f64,
    /// Повторная проверка уже известной организации.
    pub recheck_days: f64,
    pub max_new_per_run: u32,
    pub endpoint: String,
}

impl Default for OsmSourceSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_hours: 120.0,
            regions: strings(&["Ереван"]),
            categories: osm_categories(),
            check_websites: true,
            refresh_days: 7.0,
            recheck_days: 60.0,
            max_new_per_run: 40,
            endpoint: "https://overpass-api.de/api/interpreter".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SearchSettings {
    pub rss: FeedSourceSettings,
    pub telegram: TelegramSourceSettings,
    pub vk: VkSourceSettings,
    pub osm: OsmSourceSettings,
}

impl SearchSettings {
    pub fn is_enabled(&self, key: &str) -> bool {
        match key {
            RSS => self.rss.enabled,
            TELEGRAM => self.telegram.enabled,
            VK => self.vk.enabled,
            OSM => self.osm.enabled,
            _ => false,
        }
    }

    pub fn interval_hours(&self, key: &str) -> f64 {
        match key {
            RSS => self.rss.interval_hours,
            TELEGRAM => self.telegram.interval_hours,
            VK => self.vk.interval_hours,
            OSM => self.osm.interval_hours,
            _ => 24.0,
        }
    }

    /// Ленты, каналы или сообщества источника. У OpenStreetMap своего расписания записей нет.
    pub fn item_values(&self, key: &str) -> &[String] {
        match key {
            RSS => &self.rss.feeds,
            TELEGRAM => &self.telegram.channels,
            VK => &self.vk.communities,
            _ => &[],
        }
    }

    fn items(&self, key: &str) -> Option<&SourceItems> {
        match key {
            RSS => Some(&self.rss.items),
            TELEGRAM => Some(&self.telegram.items),
            VK => Some(&self.vk.items),
            _ => None,
        }
    }

    pub fn own_interval(&self, key: &str, value: &str) -> Option<f64> {
        self.items(key)?.get(value)?.interval_hours.filter(|h| h.is_finite()).map(|h| h.max(MIN_ITEM_HOURS))
    }

    pub fn added_at(&self, key: &str, value: &str) -> Option<&str> {
        self.items(key)?.get(value)?.added_at.as_deref()
    }

    /// Перед сохранением: новым записям — дата добавления, у прежних дата не меняется, сведения об убранных удаляются.
    pub fn stamp_items(&mut self, before: &Self, now: &str) {
        for key in [RSS, TELEGRAM, VK] {
            let old: std::collections::HashSet<&String> = before.item_values(key).iter().collect();
            let mut items = SourceItems::new();
            for value in self.item_values(key) {
                let added_at = if old.contains(value) { before.added_at(key, value).map(str::to_string) } else { Some(now.to_string()) };
                let item = SourceItem { added_at, interval_hours: self.own_interval(key, value) };
                if item != SourceItem::default() {
                    items.insert(value.clone(), item);
                }
            }
            match key {
                RSS => self.rss.items = items,
                TELEGRAM => self.telegram.items = items,
                _ => self.vk.items = items,
            }
        }
    }

    /// Настройки нового пользователя: регионы, каналы и слова пустые, их выбирает сам человек.
    pub fn blank_start() -> Self {
        let mut s = Self::default();
        s.osm.regions.clear();
        s.telegram.channels.clear();
        s.telegram.keywords.clear();
        // Правила Telegram и VK ограничивают сбор чужих сообщений: эти источники человек включает сам,
        // прочитав предупреждение (ADR-119). У тех, кто уже ими пользуется, ничего не меняется.
        s.telegram.enabled = false;
        s.vk.enabled = false;
        s
    }

    /// Сохранённые настройки, а для нового пользователя (в базе ничего нет) пустой старт.
    pub fn stored(json: Option<&str>) -> Self {
        match json {
            Some(j) if !j.is_empty() => Self::decode(j),
            _ => Self::blank_start(),
        }
    }

    pub fn decode(json: &str) -> Self {
        let mut s: SearchSettings = serde_json::from_str(json).unwrap_or_default();
        s.osm.categories = merge_categories(std::mem::take(&mut s.osm.categories));
        s
    }

    pub fn encoded(&self) -> String {
        crate::cloud::types::canonical_json(&serde_json::to_value(self).unwrap_or_default())
    }
}

/// Секреты, которые нужны источникам. Хранит их приложение (защищённое хранилище), а не настройки.
#[derive(Debug, Clone, Default)]
pub struct SearchSecrets {
    pub vk_token: Option<String>,
}

pub fn source_problem(key: &str, s: &SearchSettings, secrets: &SearchSecrets) -> Option<String> {
    match key {
        RSS => s.rss.feeds.is_empty().then(|| "не добавлено ни одной ленты".to_string()),
        TELEGRAM => s.telegram.channels.is_empty().then(|| "не добавлено ни одного канала".to_string()),
        VK => {
            if secrets.vk_token.as_deref().unwrap_or("").is_empty() {
                Some("нет сервисного ключа VK".into())
            } else {
                s.vk.communities.is_empty().then(|| "не добавлено ни одного сообщества".to_string())
            }
        }
        OSM => {
            if s.osm.regions.is_empty() {
                Some("не добавлено ни одного региона".into())
            } else if s.osm.categories.iter().any(|c| c.enabled) {
                None
            } else {
                Some("не выбрано ни одной категории".into())
            }
        }
        _ => Some("неизвестный источник".into()),
    }
}

/// Приведение того, что вводит пользователь, к виду, который понимает источник.
pub mod input {
    use once_cell::sync::Lazy;
    use regex::Regex;

    static CHANNEL_RX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9_]{3,31}$").unwrap());
    static VK_RX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9_.]{2,64}$").unwrap());

    fn strip_prefixes(mut s: String, prefixes: &[&str]) -> String {
        for p in prefixes {
            if s.to_lowercase().starts_with(p) {
                s = s[p.len()..].to_string();
            }
        }
        s
    }

    fn head(s: String) -> String {
        let s = s.strip_prefix('@').map(str::to_string).unwrap_or(s);
        match s.find(['/', '?']) {
            Some(i) => s[..i].to_string(),
            None => s,
        }
    }

    /// «@name», «t.me/name», «https://t.me/s/name» → «name».
    pub fn telegram_channel(raw: &str) -> Option<String> {
        let s = strip_prefixes(raw.trim().to_string(), &["https://", "http://"]);
        let s = strip_prefixes(s, &["www.", "t.me/s/", "t.me/", "telegram.me/"]);
        let s = head(s);
        CHANNEL_RX.is_match(&s).then_some(s)
    }

    /// «https://vk.com/name» → «name».
    pub fn vk_community(raw: &str) -> Option<String> {
        let s = strip_prefixes(raw.trim().to_string(), &["https://", "http://"]);
        let s = strip_prefixes(s, &["www.", "m.vk.com/", "vk.com/", "vk.ru/"]);
        let s = head(s);
        VK_RX.is_match(&s).then_some(s)
    }

    /// Адрес ленты: только публичный http(s).
    pub fn feed_url(raw: &str) -> Option<String> {
        let mut s = raw.trim().to_string();
        let low = s.to_lowercase();
        if !low.starts_with("http://") && !low.starts_with("https://") {
            s = format!("https://{s}");
        }
        crate::search::sources::is_public_http_url(&s).then_some(s)
    }

    pub fn region(raw: &str) -> Option<String> {
        let s = raw.trim().replace('"', "");
        (!s.is_empty()).then_some(s)
    }

    /// Разбивает ввод на элементы: по запятым, точкам с запятой и строкам.
    pub fn split(text: &str) -> Vec<String> {
        text.split([',', ';', '\n', '\r', '\t']).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Каталог OpenStreetMap (data/osm_catalog.json; раньше проверялся тестом на Python, пакет D2). Его читают ядро
    // и интерфейс, настройки синхронизируются через облако: ключи, названия, группы и условия должны быть корректны.
    #[test]
    fn osm_catalog_is_large_enough_and_groups_are_titled() {
        let items = osm_categories();
        assert!(items.len() >= 40, "в каталоге {} категорий", items.len());
        let titles = osm_group_titles();
        for c in &items {
            assert!(titles.contains_key(&c.group), "у группы {} нет названия", c.group);
        }
    }

    #[test]
    fn osm_catalog_has_no_duplicates_and_valid_filters() {
        let items = osm_categories();
        let rx = regex::Regex::new(r#"^(\["[a-z_:]+"(=|!=)"[a-z_]+"\])+$"#).unwrap();
        let mut keys = std::collections::HashSet::new();
        let mut labels = std::collections::HashSet::new();
        let mut filters = std::collections::HashSet::new();
        for c in &items {
            assert!(keys.insert(c.key.clone()), "повтор ключа {}", c.key);
            assert!(labels.insert(c.label.clone()), "повтор названия {}", c.label);
            assert!(!c.filters.is_empty() && c.weight > 0.0, "{}: пустые условия или вес", c.key);
            for f in &c.filters {
                assert!(filters.insert(f.clone()), "повтор условия {f}");
                assert!(rx.is_match(f), "неверное условие {f}");
            }
        }
    }

    #[test]
    fn osm_catalog_original_eight_stay_first_and_enabled() {
        let items = osm_categories();
        let first: Vec<&str> = items.iter().take(8).map(|c| c.key.as_str()).collect();
        assert_eq!(first, ["beauty", "dance", "restaurant", "cafe", "education", "medical", "fitness", "shops"]);
        assert!(items.iter().take(8).all(|c| c.enabled));
        assert!(!items.iter().skip(8).any(|c| c.enabled), "новые категории выключены по умолчанию");
    }

    #[test]
    fn catalog_has_original_eight_first() {
        let cats = osm_categories();
        assert!(cats.len() >= 40);
        let keys: Vec<&str> = cats.iter().take(8).map(|c| c.key.as_str()).collect();
        assert_eq!(keys, ["beauty", "dance", "restaurant", "cafe", "education", "medical", "fitness", "shops"]);
        assert!(cats.iter().take(8).all(|c| c.enabled));
        assert!(!cats.iter().skip(8).any(|c| c.enabled));
    }

    #[test]
    fn decode_keeps_user_choice_and_adds_new_categories() {
        let json = r#"{"osm":{"regions":["Тбилиси"],"categories":[{"key":"beauty","label":"Салоны","group":"beauty","filters":["[\"shop\"=\"beauty\"]"],"enabled":false,"weight":5}]}}"#;
        let s = SearchSettings::decode(json);
        assert_eq!(s.osm.regions, ["Тбилиси"]);
        assert!(!s.osm.categories[0].enabled);
        assert_eq!(s.osm.categories[0].weight, 5.0);
        assert!(s.osm.categories.len() > 40);
        assert_eq!(s.rss.feeds, ["https://www.fl.ru/rss/all.xml"]);
    }

    #[test]
    fn stored_blank_start_for_new_user() {
        let s = SearchSettings::stored(None);
        assert!(s.osm.regions.is_empty() && s.telegram.channels.is_empty() && s.telegram.keywords.is_empty());
        assert!(!SearchSettings::stored(Some("{}")).osm.regions.is_empty());
        assert!(!s.telegram.enabled && !s.vk.enabled, "Telegram и VK включает сам человек (ADR-119)");
        assert!(s.rss.enabled && s.osm.enabled);
        // Сохранённые прежде настройки, где отметки ещё не было, остаются включёнными.
        assert!(SearchSettings::stored(Some(r#"{"telegram":{"channels":["alpha"]}}"#)).telegram.enabled);
    }

    #[test]
    fn encoded_roundtrip_and_integer_numbers() {
        let s = SearchSettings::default();
        let text = s.encoded();
        assert!(text.contains("\"intervalHours\":2,") || text.contains("\"intervalHours\":2}"), "{text}");
        assert_eq!(SearchSettings::decode(&text), s);
    }

    #[test]
    fn items_keep_dates_and_old_lists_still_decode() {
        // Настройки прежней версии: списки строк без сведений о записях.
        let old = SearchSettings::decode(r#"{"telegram":{"channels":["alpha","beta"]}}"#);
        assert_eq!((old.added_at(TELEGRAM, "alpha"), old.own_interval(TELEGRAM, "alpha")), (None, None));
        assert!(!old.encoded().contains("\"items\""), "без сведений запись прежняя");

        let mut new = old.clone();
        new.telegram.channels = vec!["alpha".into(), "gamma".into()];
        new.telegram.items.insert("alpha".into(), SourceItem { added_at: Some("подделка".into()), interval_hours: Some(0.5) });
        new.stamp_items(&old, "2026-12-27T10:00:00+00:00");
        assert_eq!(new.added_at(TELEGRAM, "alpha"), None, "дату прежней записи не выдумываем");
        assert_eq!(new.own_interval(TELEGRAM, "alpha"), Some(2.0), "не чаще раза в 2 часа");
        assert_eq!(new.added_at(TELEGRAM, "gamma"), Some("2026-12-27T10:00:00+00:00"));
        assert!(new.rss.items.is_empty());
        let text = new.encoded();
        assert!(text.contains(r#""channels":["alpha","gamma"]"#), "список остаётся списком строк: {text}");
        assert_eq!(SearchSettings::decode(&text), new);

        // Повторное сохранение дату не меняет, убранная запись забывается.
        let mut later = new.clone();
        later.telegram.channels = vec!["gamma".into()];
        later.stamp_items(&new, "2027-01-01T00:00:00+00:00");
        assert_eq!(later.added_at(TELEGRAM, "gamma"), Some("2026-12-27T10:00:00+00:00"));
        assert_eq!(later.telegram.items.len(), 1);
    }

    #[test]
    fn input_normalizers() {
        assert_eq!(input::telegram_channel("https://t.me/s/free_tasks?before=5").as_deref(), Some("free_tasks"));
        assert_eq!(input::telegram_channel("@teleworko").as_deref(), Some("teleworko"));
        assert_eq!(input::telegram_channel("ab"), None);
        assert_eq!(input::vk_community("https://vk.com/some.club/wall").as_deref(), Some("some.club"));
        assert_eq!(input::feed_url("example.com/rss").as_deref(), Some("https://example.com/rss"));
        assert_eq!(input::feed_url("http://192.168.1.1/rss"), None);
        assert_eq!(input::split("a, b;c\nd"), ["a", "b", "c", "d"]);
        assert_eq!(input::region(" \"Ереван\" ").as_deref(), Some("Ереван"));
    }

    #[test]
    fn problems() {
        let secrets = SearchSecrets::default();
        let mut s = SearchSettings::default();
        assert_eq!(source_problem(VK, &s, &secrets).as_deref(), Some("нет сервисного ключа VK"));
        s.osm.regions.clear();
        assert!(source_problem(OSM, &s, &secrets).is_some());
        assert!(source_problem(RSS, &s, &secrets).is_none());
    }
}
