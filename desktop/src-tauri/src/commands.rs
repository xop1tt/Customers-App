//! Команды, которые вызывает интерфейс. Здесь нет логики: каждая команда вызывает метод `Core`.

use crate::app::session::{Core, SessionInfo};
use crate::app::{system, CmdError, CmdResult};
use crate::mail::{MailAccount, OutgoingMail};
use crate::{reports, updates};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;

type C<'a> = State<'a, Arc<Core>>;

fn to_value<T: serde::Serialize>(v: T) -> CmdResult<Value> {
    serde_json::to_value(v).map_err(|e| CmdError::msg(e.to_string()))
}

macro_rules! sync_cmds {
    ($($name:ident($($arg:ident: $ty:ty),*) -> $ret:ty = $body:expr;)*) => {$(
        #[tauri::command]
        pub fn $name(core: C<'_>, $($arg: $ty),*) -> CmdResult<$ret> {
            let core: &Arc<Core> = core.inner();
            ($body)(core, $($arg),*)
        }
    )*};
}

// ---------------------------------------------------------------- запуск и сессия

sync_cmds! {
    boot_info() -> Value = |c: &Arc<Core>| to_value(c.boot_info());
    logout() -> () = |c: &Arc<Core>| { c.logout(); Ok(()) };
}

#[tauri::command]
pub async fn cloud_sign_in(core: C<'_>, email: String, password: String) -> CmdResult<()> {
    core.inner().cloud_sign_in(&email, &password).await
}
#[tauri::command]
pub async fn cloud_sign_up(core: C<'_>, email: String, password: String, confirm: String, username: String) -> CmdResult<Option<String>> {
    core.inner().cloud_sign_up(&email, &password, &confirm, &username).await
}
#[tauri::command]
pub fn set_profile(core: C<'_>, name: Option<String>, avatar: Option<String>) -> CmdResult<SessionInfo> {
    core.inner().set_profile(name.as_deref(), avatar.as_deref())
}
#[tauri::command]
pub async fn cloud_confirm(core: C<'_>, email: String, code: String) -> CmdResult<()> {
    core.inner().cloud_confirm(&email, &code).await
}
#[tauri::command]
pub async fn cloud_resend_confirmation(core: C<'_>, email: String) -> CmdResult<()> {
    core.cloud_resend_confirmation(&email).await
}
#[tauri::command]
pub async fn cloud_request_reset(core: C<'_>, email: String) -> CmdResult<String> {
    core.cloud_request_reset(&email).await
}
#[tauri::command]
pub async fn cloud_finish_reset(core: C<'_>, email: String, code: String, password: String, confirm: String) -> CmdResult<()> {
    core.inner().cloud_finish_reset(&email, &code, &password, &confirm).await
}
#[tauri::command]
pub async fn cloud_set_password_after_recovery(core: C<'_>, password: String, confirm: String) -> CmdResult<()> {
    core.inner().cloud_set_password_after_recovery(&password, &confirm).await
}
#[tauri::command]
pub async fn change_cloud_password(core: C<'_>, current: String, new: String, confirm: String) -> CmdResult<()> {
    core.change_cloud_password(&current, &new, &confirm).await
}
#[tauri::command]
pub async fn change_cloud_email(core: C<'_>, email: String, password: String) -> CmdResult<()> {
    core.change_cloud_email(&email, &password).await
}
#[tauri::command]
pub async fn confirm_cloud_email(core: C<'_>, email: String, code: String) -> CmdResult<()> {
    core.confirm_cloud_email(&email, &code).await
}
#[tauri::command]
pub async fn resend_cloud_email_change(core: C<'_>) -> CmdResult<()> {
    core.resend_cloud_email_change().await
}
#[tauri::command]
pub async fn delete_cloud_account(core: C<'_>, password: String) -> CmdResult<String> {
    core.inner().delete_cloud_account(&password).await
}
#[tauri::command]
pub async fn cloud_stats(core: C<'_>) -> CmdResult<BTreeMap<String, i64>> {
    core.cloud_stats().await
}
#[tauri::command]
pub async fn handle_auth_url(core: C<'_>, url: String) -> CmdResult<Value> {
    use crate::app::session::CallbackOutcome::*;
    Ok(match core.inner().handle_auth_url(&url).await? {
        NewPassword => json!({"kind": "newPassword"}),
        SignedIn => json!({"kind": "signedIn"}),
        Message(m) => json!({"kind": "message", "message": m}),
    })
}

// ---------------------------------------------------------------- данные

sync_cmds! {
    snapshot() -> Value = |c: &Arc<Core>| to_value(c.snapshot()?);
    lead_events(id: String) -> Value = |c: &Arc<Core>, id: String| c.events(&id);
    set_favorite(ids: Vec<String>, on: bool) -> () = |c: &Arc<Core>, ids: Vec<String>, on: bool| c.set_favorite(&ids, on);
    set_archived(ids: Vec<String>, on: bool) -> () = |c: &Arc<Core>, ids: Vec<String>, on: bool| c.set_archived(&ids, on);
    delete_leads(ids: Vec<String>) -> () = |c: &Arc<Core>, ids: Vec<String>| c.delete_leads(&ids);
    mark_seen(ids: Vec<String>) -> () = |c: &Arc<Core>, ids: Vec<String>| c.mark_seen(&ids);
    mark_all_seen() -> () = |c: &Arc<Core>| c.mark_all_seen();
    set_note(id: String, note: String) -> () = |c: &Arc<Core>, id: String, note: String| c.set_note(&id, &note);
    log_event(id: String, action: String) -> () = |c: &Arc<Core>, id: String, a: String| c.log_event(&id, &a);
    exclude(value: String, kind: Option<String>) -> String = |c: &Arc<Core>, v: String, k: Option<String>| c.exclude(&v, k.as_deref());
    remove_exclusion(id: i64) -> () = |c: &Arc<Core>, id: i64| c.remove_exclusion(id);
    import_exclusions(path: String) -> String = |c: &Arc<Core>, p: String| c.import_exclusions(&PathBuf::from(p));
    export_to_file(ids: Vec<String>, format: String, fields: Vec<String>, path: String) -> String = |c: &Arc<Core>, ids: Vec<String>, f: String, fields: Vec<String>, p: String| c.export_to_file(&ids, &f, &fields, &PathBuf::from(p));
    list_backups() -> Vec<Value> = |c: &Arc<Core>| c.list_backups();
    backup_now() -> String = |c: &Arc<Core>| c.backup_now_command();
    restore_backup(path: String) -> String = |c: &Arc<Core>, p: String| c.restore(&PathBuf::from(p));
    portable_state() -> Value = |c: &Arc<Core>| c.portable_state();
    create_portable_key(replace: bool) -> String = |c: &Arc<Core>, r: bool| c.create_portable_key(r);
    export_portable(path: String) -> String = |c: &Arc<Core>, p: String| c.export_portable(&PathBuf::from(p));
    import_portable(path: String, key: String) -> String = |c: &Arc<Core>, p: String, k: String| c.import_portable(&PathBuf::from(p), &k);
    move_database(dir: String) -> String = |c: &Arc<Core>, d: String| c.move_database(&PathBuf::from(d));
    account_prefs() -> Value = |c: &Arc<Core>| c.account_prefs();
    patch_account_prefs(changes: Value) -> Value = |c: &Arc<Core>, ch: Value| c.patch_account_prefs(&ch);
    export_fields() -> Value = |_c: &Arc<Core>| Ok(crate::export::fields_for_ui());
}

// ---------------------------------------------------------------- устройство

#[tauri::command]
pub fn device_prefs(core: C<'_>) -> Value {
    core.env.device.lock().unwrap().to_json()
}

#[tauri::command]
pub fn patch_device_prefs(core: C<'_>, app: tauri::AppHandle, changes: Value) -> Value {
    core.env.patch_device(&changes);
    core.push_interface_prefs(&changes);
    crate::shell::apply_device_changes(&app, &core, &changes);
    core.env.device.lock().unwrap().to_json()
}

/// Язык интерфейса (после выбора пользователя или по языку системы): меню значка в трее подстраивается.
#[tauri::command]
pub fn set_ui_language(app: tauri::AppHandle, language: String) {
    crate::shell::set_ui_language(&app, &language);
}

// ---------------------------------------------------------------- поиск и синхронизация

sync_cmds! {
    search_overview() -> Value = |c: &Arc<Core>| c.search_overview();
    set_search_settings(settings: Value) -> () = |c: &Arc<Core>, s: Value| c.set_search_settings(&s);
    set_vk_token(token: String) -> () = |c: &Arc<Core>, t: String| c.set_vk_token(&t);
    reset_source_memory(source: String) -> () = |c: &Arc<Core>, s: String| c.reset_source_memory(&s);
    run_search(only: Option<Vec<String>>) -> () = |c: &Arc<Core>, only: Option<Vec<String>>| c.run_search(true, only.map(|v| v.into_iter().collect::<HashSet<_>>()), false);
    stop_search() -> () = |c: &Arc<Core>| c.stop_search();
    search_status() -> Value = |c: &Arc<Core>| to_value(c.search_status()?);
    sync_status() -> Value = |c: &Arc<Core>| to_value(c.sync_status()?);
}

#[tauri::command]
pub async fn sync_now(core: C<'_>) -> CmdResult<()> {
    core.inner().sync_everything_command().await
}

// ---------------------------------------------------------------- интеграции

#[tauri::command]
pub fn drives_state(core: C<'_>) -> CmdResult<Value> {
    to_value(core.drives_state()?)
}
#[tauri::command]
pub fn save_oauth_key(core: C<'_>, provider: String, client_id: String, client_secret: Option<String>) -> CmdResult<()> {
    core.save_oauth_key(&provider, &client_id, client_secret.as_deref())
}
#[tauri::command]
pub fn remove_oauth_key(core: C<'_>, provider: String) -> CmdResult<()> {
    core.remove_oauth_key(&provider)
}
#[tauri::command]
pub fn disconnect_drive(core: C<'_>, service: String) -> CmdResult<()> {
    core.disconnect_drive(&service)
}
#[tauri::command]
pub fn cancel_integration(core: C<'_>) {
    core.cancel_integration();
}
#[tauri::command]
pub async fn connect_oauth(core: C<'_>, service: String) -> CmdResult<String> {
    core.inner().connect_oauth(&service).await
}
#[tauri::command]
pub async fn connect_webdav(core: C<'_>, service: String, url: String, login: String, password: String) -> CmdResult<String> {
    core.connect_webdav(&service, &url, &login, &password).await
}
/// Выгружает свежую копию базы на выбранный диск.
#[tauri::command]
pub async fn upload_backup_to_drive(core: C<'_>, service: String) -> CmdResult<String> {
    let c = core.inner().clone();
    let s = c.require()?;
    let file = c.backup_now(&s)?;
    c.upload_to_drive(&service, &file).await
}
/// Выгружает на диск переносимую копию под ключом восстановления: лиды и CRM одним файлом (пакет G8).
#[tauri::command]
pub async fn upload_portable_to_drive(core: C<'_>, service: String) -> CmdResult<String> {
    let c = core.inner().clone();
    let (data, _) = c.portable_bytes()?;
    let name = format!("customers-{}.customers", crate::time::local_format(crate::time::now(), "%Y-%m-%d_%H-%M"));
    c.upload_data_to_drive(&service, &name, &data).await
}

#[tauri::command]
pub fn mail_providers(core: C<'_>) -> Value {
    core.mail_providers()
}
#[tauri::command]
pub fn mail_preset(core: C<'_>, email: String, name: String) -> Value {
    core.mail_preset(&email, &name)
}
#[tauri::command]
pub fn mail_state(core: C<'_>) -> CmdResult<Value> {
    core.mail_state()
}
#[tauri::command]
pub fn mail_save(core: C<'_>, account: Option<MailAccount>, delivery: String, password: Option<String>) -> CmdResult<()> {
    core.inner().mail_save(account, &delivery, password.as_deref())
}
#[tauri::command]
pub fn mail_forget(core: C<'_>) -> CmdResult<()> {
    core.inner().mail_forget()
}
#[tauri::command]
pub async fn mail_send(core: C<'_>, to: String, subject: String, body: String, lead_id: Option<String>) -> CmdResult<String> {
    core.inner().mail_send(OutgoingMail { to, subject, body }, lead_id.as_deref()).await
}
#[tauri::command]
pub async fn mail_test(core: C<'_>) -> CmdResult<String> {
    core.inner().mail_test().await
}
#[tauri::command]
pub fn open_in_mail_app(core: C<'_>, to: String, subject: String, body: String, lead_id: Option<String>) -> CmdResult<()> {
    core.inner().open_in_mail_app(&OutgoingMail { to, subject, body }, lead_id.as_deref())
}
#[tauri::command]
pub fn call_phone(core: C<'_>, phone: String, lead_id: Option<String>) -> CmdResult<()> {
    core.inner().call(&phone, lead_id.as_deref())
}

#[tauri::command]
pub fn call_apps() -> Vec<Value> {
    crate::contact::CALL_APPS
        .iter()
        .map(|a| json!({"id": a.id, "title": a.title, "installed": crate::contact::call_app_installed(a), "opensChat": a.opens_chat}))
        .collect()
}

#[tauri::command]
pub fn crm_state(core: C<'_>) -> CmdResult<Value> {
    core.crm_state()
}
#[tauri::command]
pub fn crm_sent_count(core: C<'_>, kind: String, ids: Vec<String>) -> CmdResult<usize> {
    core.crm_sent_count(&kind, &ids)
}
#[tauri::command]
pub async fn connect_bitrix(core: C<'_>, webhook: String) -> CmdResult<()> {
    core.connect_bitrix(&webhook).await
}
#[tauri::command]
pub fn connect_webhook(core: C<'_>, url: String) -> CmdResult<()> {
    core.connect_webhook(&url)
}
#[tauri::command]
pub async fn connect_notion(core: C<'_>, token: String, database: String, keep_mapping: bool) -> CmdResult<()> {
    core.connect_notion(&token, &database, keep_mapping).await
}
#[tauri::command]
pub async fn refresh_notion(core: C<'_>) -> CmdResult<()> {
    core.refresh_notion().await
}
#[tauri::command]
pub fn set_notion_mapping(core: C<'_>, mapping: BTreeMap<String, String>) -> CmdResult<()> {
    core.set_notion_mapping(mapping)
}
#[tauri::command]
pub fn disconnect_crm(core: C<'_>, kind: String) -> CmdResult<()> {
    core.disconnect_crm(&kind)
}
#[tauri::command]
pub fn cancel_crm(core: C<'_>) {
    core.cancel_crm();
}
#[tauri::command]
pub async fn export_to_crm(core: C<'_>, kind: String, ids: Vec<String>, resend: bool) -> CmdResult<Value> {
    core.inner().export_to_crm(&kind, &ids, resend).await
}

// ---------------------------------------------------------------- обновления

#[tauri::command]
pub fn update_info(core: C<'_>) -> Value {
    serde_json::to_value(core.update_info()).unwrap_or(Value::Null)
}
#[tauri::command]
pub async fn check_updates(core: C<'_>) -> CmdResult<Value> {
    to_value(core.inner().check_updates(true).await?)
}
#[tauri::command]
pub async fn prepare_update(core: C<'_>) -> CmdResult<Value> {
    to_value(core.inner().prepare_update().await?)
}
#[tauri::command]
pub fn install_update(core: C<'_>) -> CmdResult<()> {
    core.inner().install_update()
}
/// Что сейчас показывает заставка при запуске (окно могло открыться позже первого события).
#[tauri::command]
pub fn launch_state(core: C<'_>) -> Value {
    serde_json::to_value(core.launch_state()).unwrap_or(Value::Null)
}
/// «Запустить без обновления» на заставке.
#[tauri::command]
pub fn launch_skip(core: C<'_>) {
    core.skip_launch_update();
}
/// Открыто окно или идёт ввод: установка в простое ждёт.
#[tauri::command]
pub fn set_ui_busy(core: C<'_>, busy: bool) {
    core.set_ui_busy(busy);
}
#[tauri::command]
pub async fn recent_releases(core: C<'_>) -> CmdResult<Value> {
    core.inner().recent_releases().await
}
#[tauri::command]
pub async fn whats_new(core: C<'_>) -> CmdResult<Value> {
    core.inner().whats_new().await
}
#[tauri::command]
pub fn mark_whats_new_seen(core: C<'_>) {
    core.mark_whats_new_seen();
}
#[tauri::command]
pub fn update_intervals() -> Value {
    Value::Array(updates::INTERVALS.iter().map(|(h, t)| json!({"hours": h, "title": t})).collect())
}

// ---------------------------------------------------------------- система, журнал, отчёты

/// Включён ли в Windows режим «Не беспокоить»; null — система не сообщает.
#[tauri::command]
pub fn do_not_disturb() -> Option<bool> {
    system::do_not_disturb()
}
#[tauri::command]
pub fn power_state() -> Value {
    serde_json::to_value(system::power_state()).unwrap_or(Value::Null)
}

#[tauri::command]
pub fn open_url(core: C<'_>, url: String) -> CmdResult<()> {
    if !(url.starts_with("https://") || url.starts_with("http://") || url.starts_with("mailto:") || url.starts_with("tel:")) {
        return Err(CmdError::msg("Эту ссылку открыть нельзя."));
    }
    core.env.opener.open_url(&url).map_err(CmdError::msg)
}

#[tauri::command]
pub fn reveal_path(core: C<'_>, path: String) -> CmdResult<()> {
    core.env.opener.reveal(&PathBuf::from(path)).map_err(CmdError::msg)
}

#[tauri::command]
pub fn paths_info(core: C<'_>) -> Value {
    let p = &core.env.paths;
    json!({"root": p.root, "logs": p.logs, "documents": p.documents, "errorLog": core.env.errors.path()})
}

#[tauri::command]
pub fn error_log(core: C<'_>, count: usize) -> Vec<String> {
    core.env.errors.recent(count.clamp(1, 500))
}

#[tauri::command]
pub fn clear_error_log(core: C<'_>) {
    core.env.errors.clear();
}

/// Свежие отчёты о сбоях (паника), новее, чем уже предлагалось.
#[tauri::command]
pub fn crash_reports(core: C<'_>) -> Value {
    let newer = core.env.device_prefs().reports_last_seen.as_deref().and_then(crate::util::parse_date);
    let found = reports::find(&core.env.paths.crashes(), newer);
    Value::Array(found.iter().map(|f| json!({"path": f.path, "date": crate::util::format_date(&f.date), "kind": f.kind})).collect())
}

/// Текст обращения: версия, система, главное из отчёта и (по настройке) журнал. Личные пути убираются.
#[tauri::command]
pub fn crash_report_text(core: C<'_>, path: Option<String>) -> String {
    let mut text = format!("Customers {}, {} {}\n", core.env.version, std::env::consts::OS, std::env::consts::ARCH);
    // Читаются только отчёты о сбоях из той же папки, что показывает crash_reports, а не любой файл.
    let allowed = reports::find(&core.env.paths.crashes(), None);
    if let Some(file) = path.and_then(|p| allowed.into_iter().find(|f| f.path == std::path::Path::new(&p))) {
        if let Ok(raw) = std::fs::read_to_string(&file.path) {
            if let Some(fp) = reports::fingerprint(&file.kind, &raw) {
                text.push_str(&format!("Отпечаток сбоя: {fp} ({})\n\n", file.kind));
            }
            // Сначала очистка, потом обрезка: половину телефона или ключа на границе правила бы не узнали.
            text.push_str(&reports::summary(&redact_report(&raw), 4000));
            text.push('\n');
        }
    }
    if core.env.device_prefs().reports_include_log {
        let log = core.env.errors.recent(30);
        if !log.is_empty() {
            text.push_str("\nЖурнал ошибок:\n");
            text.push_str(&log.join("\n"));
        }
    }
    redact_report(&text)
}

/// Очистка перед показом и отправкой: домашняя папка, имя пользователя, секреты и контакты.
fn redact_report(text: &str) -> String {
    let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default();
    let user = std::env::var("USER").or_else(|_| std::env::var("USERNAME")).unwrap_or_default();
    reports::redact_secrets(&reports::redact(text, &home, &user))
}

#[tauri::command]
pub fn issue_url(title: String, body: String) -> String {
    // Журнал в ручном обращении приходит из интерфейса неочищенным.
    reports::default_issue_url(&redact_report(&title), &redact_report(&body))
}

#[tauri::command]
pub fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// Масштаб интерфейса: как масштаб страницы в браузере, поэтому вёрстка перестраивается под меньшую ширину.
#[tauri::command]
pub fn set_zoom(app: tauri::AppHandle, scale: f64) -> CmdResult<()> {
    use tauri::Manager;
    let scale = if scale.is_finite() { scale.clamp(0.7, 2.0) } else { 1.0 };
    if let Some(w) = app.get_webview_window(crate::shell::MAIN) {
        w.set_zoom(scale).map_err(|e| CmdError::msg(e.to_string()))?;
    }
    Ok(())
}

// ---------------------------------------------------------------- Customers 2.0: Workspace и CRM

use crate::workspace::convert::ConvertOptions;
use crate::workspace::import::ImportOptions;
use crate::workspace::query::Query;

sync_cmds! {
    ws_state() -> Value = |c: &Arc<Core>| c.ws_state();
    ws_switch(id: String) -> Value = |c: &Arc<Core>, id: String| c.ws_switch(&id);
    ws_list(entity: String, query: Option<Query>) -> Value = |c: &Arc<Core>, e: String, q: Option<Query>| c.ws_list(&e, q.unwrap_or_default());
    ws_card(entity: String, id: String) -> Value = |c: &Arc<Core>, e: String, id: String| c.ws_card(&e, &id);
    ws_save(entity: String, id: Option<String>, fields: serde_json::Map<String, Value>) -> Value = |c: &Arc<Core>, e: String, id: Option<String>, f| c.ws_save(&e, id.as_deref(), f);
    ws_delete(entity: String, id: String) -> Value = |c: &Arc<Core>, e: String, id: String| c.ws_delete(&e, &id);
    ws_restore(entity: String, id: String) -> Value = |c: &Arc<Core>, e: String, id: String| c.ws_restore(&e, &id);
    ws_duplicates(entity: String, fields: serde_json::Map<String, Value>, except: Option<String>) -> Value = |c: &Arc<Core>, e: String, f, x: Option<String>| c.ws_duplicates(&e, f, x.as_deref());
    ws_merge(request: crate::workspace::merge::MergeRequest) -> Value = |c: &Arc<Core>, r| c.ws_merge(r);
    ws_merge_last() -> Value = |c: &Arc<Core>| c.ws_merge_last();
    ws_merge_undo() -> Value = |c: &Arc<Core>| c.ws_merge_undo();
    ws_convert_lead(lead_id: String, options: Option<ConvertOptions>) -> Value = |c: &Arc<Core>, id: String, o: Option<ConvertOptions>| c.ws_convert_lead(&id, o.unwrap_or_default());
    ws_import_read(name: String, data: String) -> Value = |c: &Arc<Core>, n: String, d: String| c.ws_import_read(&n, &d);
    ws_import_preview(name: String, data: String, options: ImportOptions) -> Value = |c: &Arc<Core>, n: String, d: String, o: ImportOptions| c.ws_import_preview(&n, &d, o);
    ws_import_run(name: String, data: String, options: ImportOptions) -> Value = |c: &Arc<Core>, n: String, d: String, o: ImportOptions| c.ws_import_run(&n, &d, o);
    ws_import_history() -> Value = |c: &Arc<Core>| c.ws_import_history();
    ws_stage_history() -> Value = |c: &Arc<Core>| c.ws_stage_history();
    ws_import_undo(batch: String) -> Value = |c: &Arc<Core>, b: String| c.ws_import_undo(&b);
    ws_collections() -> Value = |c: &Arc<Core>| c.ws_collections();
    ws_collection_items(id: String, query: Option<Query>) -> Value = |c: &Arc<Core>, id: String, q: Option<Query>| c.ws_collection_items(&id, q.unwrap_or_default());
    ws_export_fields(entity: String, lang: String) -> Value = |c: &Arc<Core>, e: String, l: String| c.ws_export_fields(&e, &l);
    ws_reorder_collections(ids: Vec<String>) -> () = |c: &Arc<Core>, ids: Vec<String>| c.ws_reorder_collections(ids);
    ws_hide_collection(id: String, hidden: bool) -> () = |c: &Arc<Core>, id: String, h: bool| c.ws_hide_collection(&id, h);
    ws_conflicts() -> Value = |c: &Arc<Core>| c.ws_conflicts();
    ws_resolve_conflict(id: String, take_lost: bool) -> () = |c: &Arc<Core>, id: String, t: bool| c.ws_resolve_conflict(&id, t);
    ws_dismiss_rejected() -> usize = |c: &Arc<Core>| c.ws_dismiss_rejected();
}

#[tauri::command]
pub async fn ws_upload_local(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_upload_local().await
}
#[tauri::command]
pub async fn ws_presence(core: C<'_>, entity_type: Option<String>, entity_id: Option<String>) -> CmdResult<Value> {
    core.inner().ws_presence(entity_type, entity_id).await
}
#[tauri::command]
pub async fn ws_attach_add(core: C<'_>, entity_type: String, entity_id: String, name: String, mime: String, data: String) -> CmdResult<Value> {
    core.inner().ws_attach_add_checked(&entity_type, &entity_id, &name, &mime, &data).await
}
#[tauri::command]
pub async fn ws_attach_save(core: C<'_>, id: String, path: String) -> CmdResult<String> {
    core.inner().ws_attach_save(&id, &path).await
}
#[tauri::command]
pub async fn ws_roles(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_roles().await
}
#[tauri::command]
pub async fn ws_save_role(core: C<'_>, key: String, name: String, rank: i64, permissions: Vec<String>) -> CmdResult<Value> {
    core.inner().ws_save_role(&key, &name, rank, permissions).await
}
#[tauri::command]
pub async fn ws_set_role_scope(core: C<'_>, key: String, scope: String) -> CmdResult<Value> {
    core.inner().ws_set_role_scope(&key, &scope).await
}
#[tauri::command]
pub async fn ws_departments(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_departments().await
}
#[tauri::command]
pub async fn ws_save_department(core: C<'_>, id: Option<String>, name: String, parent: Option<String>, head: Option<String>) -> CmdResult<Value> {
    core.inner().ws_save_department(id, &name, parent, head).await
}
#[tauri::command]
pub async fn ws_delete_department(core: C<'_>, id: String) -> CmdResult<()> {
    core.inner().ws_delete_department(&id).await
}
#[tauri::command]
pub async fn ws_set_member_department(core: C<'_>, user: String, department: Option<String>) -> CmdResult<()> {
    core.inner().ws_set_member_department(&user, department).await
}
#[tauri::command]
pub async fn ws_delete_role(core: C<'_>, key: String) -> CmdResult<Value> {
    core.inner().ws_delete_role(&key).await
}
#[tauri::command]
pub async fn ws_delete_stage(core: C<'_>, stage: String, move_to: String) -> CmdResult<Value> {
    core.inner().ws_delete_stage(&stage, &move_to).await
}
#[tauri::command]
pub async fn ws_create_workspace(core: C<'_>, name: String) -> CmdResult<Value> {
    core.inner().ws_create_workspace(&name).await
}
#[tauri::command]
pub async fn ws_refresh(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_refresh().await
}
#[tauri::command]
pub async fn ws_sync_now(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_sync_now().await
}
#[tauri::command]
pub async fn ws_export(core: C<'_>, request: crate::workspace::export::Request, path: String) -> CmdResult<Value> {
    core.inner().ws_export_checked(request, &PathBuf::from(path)).await
}

#[tauri::command]
pub async fn ws_invite(core: C<'_>, email: String, role: String) -> CmdResult<Value> {
    core.inner().ws_invite(&email, &role).await
}
#[tauri::command]
pub async fn ws_invitations(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_invitations().await
}
#[tauri::command]
pub async fn ws_revoke_invitation(core: C<'_>, id: String) -> CmdResult<Value> {
    core.inner().ws_revoke_invitation(&id).await
}
#[tauri::command]
pub async fn ws_resend_invitation(core: C<'_>, id: String) -> CmdResult<Value> {
    core.inner().ws_resend_invitation(&id).await
}
#[tauri::command]
pub async fn ws_audit(core: C<'_>, actor: Option<String>, action: Option<String>, entity_id: Option<String>, offset: Option<i64>) -> CmdResult<Value> {
    core.inner().ws_audit(actor, action, entity_id, offset).await
}
#[tauri::command]
pub async fn ws_transfer_ownership(core: C<'_>, user: String) -> CmdResult<Value> {
    core.inner().ws_transfer_ownership(&user).await
}
#[tauri::command]
pub async fn ws_delete_workspace(core: C<'_>, confirm_name: String) -> CmdResult<Value> {
    core.inner().ws_delete_workspace(&confirm_name).await
}
#[tauri::command]
pub async fn ws_accept_invitation(core: C<'_>, token: String) -> CmdResult<Value> {
    core.inner().ws_accept_invitation(&token).await
}
#[tauri::command]
pub async fn ws_incoming(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_incoming().await
}
#[tauri::command]
pub async fn ws_accept_incoming(core: C<'_>, id: String) -> CmdResult<Value> {
    core.inner().ws_accept_incoming(&id).await
}
#[tauri::command]
pub async fn ws_decline_incoming(core: C<'_>, id: String) -> CmdResult<Value> {
    core.inner().ws_decline_incoming(&id).await
}
#[tauri::command]
pub async fn ws_set_member_role(core: C<'_>, user: String, role: String) -> CmdResult<Value> {
    core.inner().ws_set_member_role(&user, &role).await
}
#[tauri::command]
pub async fn ws_remove_member(core: C<'_>, user: String) -> CmdResult<Value> {
    core.inner().ws_remove_member(&user).await
}
#[tauri::command]
pub async fn ws_leave(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_leave().await
}
#[tauri::command]
pub fn ws_set_local_details(core: C<'_>, name: String, currency: String) -> CmdResult<Value> {
    core.inner().ws_set_local_details(&name, &currency)
}
#[tauri::command]
pub async fn ws_rename_workspace(core: C<'_>, name: String) -> CmdResult<Value> {
    core.inner().ws_rename_workspace(&name).await
}

// ---------------------------------------------------------------- сотрудники, чат и уведомления

#[tauri::command]
pub async fn ws_team(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_team().await
}
#[tauri::command]
pub async fn ws_update_member(core: C<'_>, user: String, fields: serde_json::Map<String, Value>) -> CmdResult<Value> {
    core.inner().ws_update_member(&user, fields).await
}
#[tauri::command]
pub async fn ws_chat(core: C<'_>, action: String, args: Option<serde_json::Map<String, Value>>) -> CmdResult<Value> {
    core.inner().ws_chat(&action, args.unwrap_or_default()).await
}
#[tauri::command]
pub async fn ws_chat_poll(core: C<'_>) -> CmdResult<Value> {
    core.inner().ws_chat_poll().await
}
#[tauri::command]
pub async fn ws_market(core: C<'_>, action: String, args: Option<serde_json::Map<String, Value>>) -> CmdResult<Value> {
    core.inner().ws_market(&action, args.unwrap_or_default()).await
}

// ------------------------------------------------------------------ «Интеграции» и «Ai»

#[tauri::command]
pub fn hub_load(core: C<'_>) -> CmdResult<Value> {
    core.inner().hub_load()
}
#[tauri::command]
pub fn hub_save(core: C<'_>, value: Value) -> CmdResult<()> {
    core.inner().hub_save(value)
}
#[tauri::command]
pub async fn hub_send(core: C<'_>, service: String, text: String, config: Option<Value>) -> CmdResult<String> {
    core.inner().hub_send(&service, &text, config).await
}
#[tauri::command]
pub async fn ai_models(core: C<'_>, base_url: String, api_key: Option<String>) -> CmdResult<Vec<String>> {
    core.inner().ai_models(&base_url, api_key.as_deref().unwrap_or("")).await
}
#[tauri::command]
pub async fn ai_capabilities(core: C<'_>, base_url: String, api_key: Option<String>, model: String) -> CmdResult<Value> {
    to_value(core.inner().ai_capabilities(&base_url, api_key.as_deref().unwrap_or(""), &model).await?)
}
#[tauri::command]
pub fn cloud_ai_state(core: C<'_>) -> CmdResult<Value> {
    to_value(core.inner().cloud_ai_state()?)
}
#[tauri::command]
pub async fn cloud_ai_connect(core: C<'_>, provider: String, api_key: String, base_url: Option<String>, folder: Option<String>) -> CmdResult<Value> {
    to_value(core.inner().cloud_ai_connect(&provider, &api_key, base_url.as_deref().unwrap_or(""), folder.as_deref().unwrap_or("")).await?)
}
#[tauri::command]
pub fn cloud_ai_disconnect(core: C<'_>, provider: String) -> CmdResult<()> {
    core.inner().cloud_ai_disconnect(&provider)
}
#[tauri::command]
pub async fn cloud_ai_models(core: C<'_>, provider: String) -> CmdResult<Value> {
    to_value(core.inner().cloud_ai_models(&provider).await?)
}
#[tauri::command]
pub async fn cloud_ai_chat(core: C<'_>, provider: String, body: Value) -> CmdResult<Value> {
    core.inner().cloud_ai_chat(&provider, body).await
}
#[tauri::command]
pub fn ai_notify(core: C<'_>, title: String, body: String) -> CmdResult<()> {
    core.inner().ai_notify(&title, &body)
}
#[tauri::command]
pub async fn ai_chat(core: C<'_>, base_url: String, api_key: Option<String>, body: Value) -> CmdResult<Value> {
    core.inner().ai_chat(&base_url, api_key.as_deref().unwrap_or(""), body).await
}
