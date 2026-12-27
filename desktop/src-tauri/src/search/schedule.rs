//! Расписание проверок внутри источника. У ленты, канала или сообщества может быть своя частота: тогда запись
//! проверяется только по ней, а остальные («По умолчанию») — вместе, по интервалу источника (ADR-117).
//!
//! Время проверок хранится только на этом компьютере (ключ `CHECKS_KEY` в базе): курсоры чтения тоже местные.

use crate::search::settings::{SearchSettings, MIN_ITEM_HOURS};
use crate::time::Timestamp;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

pub const CHECKS_KEY: &str = "search.checks";
/// Запись об общей проверке всех «По умолчанию». Ни лента, ни канал, ни сообщество так называться не могут.
const GROUP: &str = "*";

/// Последняя проверка: когда и удалась ли.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Check {
    #[serde(with = "crate::time::serde_auto")]
    pub at: Timestamp,
    pub ok: bool,
}

/// Проверки записей одного источника.
pub type Checks = BTreeMap<String, Check>;

fn after(at: Timestamp, hours: f64) -> Timestamp {
    at + crate::time::secs((hours * 3600.0) as i64)
}

/// Когда проверять запись со своей частотой. Удачная проверка — через интервал, неудачная — раньше, но не чаще
/// раза в 2 часа. `None` — ещё не проверялась, пора сразу.
fn own_due_at(settings: &SearchSettings, key: &str, value: &str, hours: f64, checks: &Checks, last_success: Option<Timestamp>) -> Option<Timestamp> {
    match checks.get(value) {
        Some(c) => Some(after(c.at, if c.ok { hours } else { hours.min(MIN_ITEM_HOURS) })),
        // Запись была до появления своих расписаний: её проверяли вместе с остальными.
        None if settings.added_at(key, value).is_none() => group_last(checks, last_success).map(|at| after(at, hours)),
        None => None,
    }
}

/// Последняя удачная общая проверка. Время успеха источника сдвигают и отдельные проверки, поэтому оно годится,
/// только пока общей записи нет.
fn group_last(checks: &Checks, last_success: Option<Timestamp>) -> Option<Timestamp> {
    match checks.get(GROUP) {
        Some(c) => c.ok.then_some(c.at),
        None => last_success,
    }
}

/// После сброса истории источника: всё, включая записи со своей частотой, пора проверить заново.
pub fn forgotten(now: Timestamp) -> Checks {
    Checks::from([(GROUP.to_string(), Check { at: now, ok: false })])
}

fn group_due(settings: &SearchSettings, key: &str, checks: &Checks, last_success: Option<Timestamp>, now: Timestamp) -> bool {
    group_last(checks, last_success).map(|at| now >= after(at, settings.interval_hours(key))).unwrap_or(true)
}

/// Что запускает проверку.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    /// «Проверить сейчас» у источника: все его записи.
    SourceNow,
    /// «Найти лиды»: записи «По умолчанию», а записи со своей частотой — только если подошёл их срок.
    AllNow,
    /// Автопоиск: всё, у чего подошёл срок.
    Auto,
    /// Между автопоисками: только записи со своей частотой, у которых подошёл срок.
    OwnOnly,
}

/// Какие записи источника проверить в этот раз.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Plan {
    pub items: Vec<String>,
    /// Проверяются записи «По умолчанию».
    pub group: bool,
    /// Проверяются все записи источника.
    pub whole: bool,
}

pub fn plan(settings: &SearchSettings, key: &str, trigger: Trigger, checks: &Checks, last_success: Option<Timestamp>, now: Timestamp) -> Plan {
    let all = settings.item_values(key);
    let group_now = match trigger {
        Trigger::SourceNow | Trigger::AllNow => true,
        Trigger::Auto => group_due(settings, key, checks, last_success, now),
        Trigger::OwnOnly => false,
    };
    let mut group = false;
    let mut items = Vec::new();
    for value in all {
        let take = match settings.own_interval(key, value) {
            Some(hours) => trigger == Trigger::SourceNow || own_due_at(settings, key, value, hours, checks, last_success).map(|at| now >= at).unwrap_or(true),
            None => {
                group |= group_now;
                group_now
            }
        };
        if take {
            items.push(value.clone());
        }
    }
    Plan { whole: items.len() == all.len(), items, group }
}

/// Записать итог проверки. `failed` — записи, которые проверить не удалось; `last_success` — время до этого поиска.
pub fn record(
    settings: &SearchSettings,
    key: &str,
    plan: &Plan,
    failed: &HashSet<String>,
    checks: &mut Checks,
    last_success: Option<Timestamp>,
    now: Timestamp,
) {
    let known: HashSet<&String> = settings.item_values(key).iter().collect();
    checks.retain(|k, _| k == GROUP || known.contains(k));
    let mut group_ok = false;
    for value in &plan.items {
        let ok = !failed.contains(value);
        group_ok |= ok && settings.own_interval(key, value).is_none();
        checks.insert(value.clone(), Check { at: now, ok });
    }
    if group_ok {
        checks.insert(GROUP.into(), Check { at: now, ok: true });
    } else if !checks.contains_key(GROUP) {
        // Время успеха источника сейчас сдвинут записи со своей частотой: запоминаем, когда проверялись остальные.
        checks.insert(GROUP.into(), last_success.map(|at| Check { at, ok: true }).unwrap_or(Check { at: now, ok: false }));
    }
}

/// Ближайший срок среди записей источника со своей частотой. `None` — таких записей нет.
pub fn next_own_due(settings: &SearchSettings, key: &str, checks: &Checks, last_success: Option<Timestamp>, now: Timestamp) -> Option<Timestamp> {
    settings
        .item_values(key)
        .iter()
        .filter_map(|v| settings.own_interval(key, v).map(|h| own_due_at(settings, key, v, h, checks, last_success).unwrap_or(now)))
        .min()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::settings::{SourceItem, TELEGRAM};
    use crate::time::{hours, now};

    fn settings(own: &[(&str, f64)]) -> SearchSettings {
        let mut s = SearchSettings::blank_start();
        s.telegram.interval_hours = 3.0;
        s.telegram.channels = vec!["alpha".into(), "beta".into(), "gamma".into()];
        for (name, h) in own {
            s.telegram.items.insert(name.to_string(), SourceItem { interval_hours: Some(*h), ..Default::default() });
        }
        s
    }
    fn names(p: &Plan) -> Vec<&str> {
        p.items.iter().map(String::as_str).collect()
    }
    fn none() -> HashSet<String> {
        HashSet::new()
    }

    #[test]
    fn own_frequency_is_checked_only_on_its_own_schedule() {
        let s = settings(&[("beta", 24.0)]);
        let t0 = now();
        let mut c = Checks::new();
        // первый поиск: не проверялось ничего
        let p = plan(&s, TELEGRAM, Trigger::Auto, &c, None, t0);
        assert_eq!(names(&p), ["alpha", "beta", "gamma"]);
        record(&s, TELEGRAM, &p, &none(), &mut c, None, t0);
        // через 4 часа подошёл срок «По умолчанию», но не beta — ни автопоиск, ни «Найти лиды» её не трогают
        let t1 = t0 + hours(4);
        for trigger in [Trigger::Auto, Trigger::AllNow] {
            let p = plan(&s, TELEGRAM, trigger, &c, Some(t0), t1);
            assert_eq!(names(&p), ["alpha", "gamma"], "{trigger:?}");
        }
        assert_eq!(names(&plan(&s, TELEGRAM, Trigger::SourceNow, &c, Some(t0), t1)), ["alpha", "beta", "gamma"]);
        // через сутки — срок beta, остальные отдельно от неё не проверяются
        assert_eq!(next_own_due(&s, TELEGRAM, &c, Some(t0), t1), Some(t0 + hours(24)));
        let p = plan(&s, TELEGRAM, Trigger::OwnOnly, &c, Some(t0), t0 + hours(24));
        assert_eq!((names(&p), p.group, p.whole), (vec!["beta"], false, false));
    }

    #[test]
    fn frequent_own_checks_do_not_postpone_the_rest() {
        let s = settings(&[("beta", 2.0)]);
        let t0 = now();
        // обновление со старой версии: известно только время проверки всего источника
        let mut c = Checks::new();
        let before = Some(t0 - hours(2));
        let p = plan(&s, TELEGRAM, Trigger::Auto, &c, before, t0);
        assert_eq!(names(&p), ["beta"], "остальным рано");
        record(&s, TELEGRAM, &p, &none(), &mut c, before, t0);
        // время успеха источника сдвинулось на t0, но срок остальных прежний
        let p = plan(&s, TELEGRAM, Trigger::Auto, &c, Some(t0), t0 + hours(1));
        assert_eq!(names(&p), ["alpha", "gamma"]);
        // alpha назначают неделю: отсчёт от общей проверки, а не от отдельной проверки beta
        let s2 = settings(&[("beta", 2.0), ("alpha", 168.0)]);
        c.insert("beta".into(), Check { at: t0 + hours(500), ok: true });
        assert_eq!(next_own_due(&s2, TELEGRAM, &c, Some(t0), t0), before.map(|at| at + hours(168)));
        // источник ни разу не проверялся целиком: остальные тоже не ждут
        let mut c = Checks::new();
        let own = Plan { items: vec!["beta".into()], ..Default::default() };
        record(&s, TELEGRAM, &own, &none(), &mut c, None, t0);
        assert_eq!(names(&plan(&s, TELEGRAM, Trigger::Auto, &c, Some(t0), t0)), ["alpha", "gamma"]);
    }

    #[test]
    fn new_item_is_checked_at_once_and_failure_is_retried_in_two_hours() {
        let mut s = settings(&[("beta", 168.0)]);
        s.telegram.items.get_mut("beta").unwrap().added_at = Some("2026-12-27T10:00:00+00:00".into());
        let t0 = now();
        let mut c = Checks::new();
        let last = Some(t0 - hours(1));
        assert_eq!(next_own_due(&s, TELEGRAM, &c, last, t0), Some(t0), "новый канал не ждёт неделю");
        let p = plan(&s, TELEGRAM, Trigger::OwnOnly, &c, last, t0);
        record(&s, TELEGRAM, &p, &HashSet::from(["beta".to_string()]), &mut c, last, t0);
        assert_eq!(next_own_due(&s, TELEGRAM, &c, last, t0), Some(t0 + hours(2)));
        record(&s, TELEGRAM, &p, &none(), &mut c, last, t0);
        assert_eq!(next_own_due(&s, TELEGRAM, &c, last, t0), Some(t0 + hours(168)));
    }

    #[test]
    fn failed_group_is_tried_again_and_removed_items_are_forgotten() {
        let mut s = settings(&[]);
        let t0 = now();
        let mut c = Checks::new();
        let p = plan(&s, TELEGRAM, Trigger::Auto, &c, None, t0);
        assert!(p.group && p.whole);
        assert_eq!(next_own_due(&s, TELEGRAM, &c, None, t0), None);
        record(&s, TELEGRAM, &p, &p.items.iter().cloned().collect(), &mut c, None, t0);
        assert!(plan(&s, TELEGRAM, Trigger::Auto, &c, None, t0).group, "после полного сбоя срок не сдвигается");
        s.telegram.channels.retain(|x| x != "gamma");
        record(&s, TELEGRAM, &p_without(&p, "gamma"), &none(), &mut c, None, t0);
        assert!(!c.contains_key("gamma"));
        assert!(!plan(&s, TELEGRAM, Trigger::Auto, &c, Some(t0), t0 + hours(1)).group);
    }

    fn p_without(p: &Plan, name: &str) -> Plan {
        Plan { items: p.items.iter().filter(|x| *x != name).cloned().collect(), ..p.clone() }
    }
}
