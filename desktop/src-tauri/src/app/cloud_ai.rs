//! Облачные модели Ai: подключение провайдера по ключу пользователя, список моделей и разговор.
//!
//! Ключи лежат отдельной записью защищённого хранилища и в окно не возвращаются (интерфейс видит только последние
//! знаки). Адреса провайдеров заданы здесь: интерфейс называет провайдера, а не адрес, поэтому ключ одного сервиса
//! не может уйти на чужой сервер. Интерфейс всегда говорит на «языке» Chat Completions; перевод в Messages API
//! (Anthropic) и Responses API (OpenAI, xAI) и обратно делают чистые функции этого модуля.

use super::hub::{caps_from_meta, caps_from_name, cut, json_post};
use super::session::{Core, Session};
use super::{CmdError, CmdResult};
use crate::search::http::{HttpRequest, HttpResponse};
use crate::search::sources::is_public_http_url;
use crate::secrets;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Ответ облачной модели с размышлением может идти минуты.
const CHAT_TIMEOUT: f64 = 300.0;
/// Предел ответа там, где его нужно указывать явно (Anthropic, Kimi): с запасом на размышление.
const MAX_OUTPUT: u32 = 16_000;
const ANTHROPIC_VERSION: &str = "2026-10-21";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Protocol {
    /// `POST /chat/completions` — почти все.
    Chat,
    /// `POST /messages` Anthropic.
    Messages,
    /// `POST /responses`: у новых моделей OpenAI инструменты вместе с размышлением работают только здесь, у xAI это основной API.
    Responses,
}

struct Provider {
    id: &'static str,
    base: &'static str,
    protocol: Protocol,
    /// Список моделей, если он не по адресу `{base}/models`.
    models: Option<&'static str>,
    /// Проверка ключа, если список моделей открыт всем и ключ не проверяет.
    check: Option<&'static str>,
    /// Возвращать модели её `reasoning_content` из прошлых ответов: без него DeepSeek отвечает ошибкой, Kimi, GLM и
    /// MiniMax теряют нить. Остальным поле не отправляется.
    echo_reasoning: bool,
}

const fn chat(id: &'static str, base: &'static str) -> Provider {
    Provider { id, base, protocol: Protocol::Chat, models: None, check: None, echo_reasoning: false }
}

const PROVIDERS: &[Provider] = &[
    Provider { protocol: Protocol::Responses, ..chat("openai", "https://api.openai.com/v1") },
    Provider {
        protocol: Protocol::Messages,
        models: Some("https://api.anthropic.com/v1/models?limit=1000"),
        ..chat("anthropic", "https://api.anthropic.com/v1")
    },
    chat("gemini", "https://generativelanguage.googleapis.com/v1beta/openai"),
    Provider { protocol: Protocol::Responses, ..chat("xai", "https://api.grok.com/v1") },
    Provider { echo_reasoning: true, ..chat("deepseek", "https://api.deepseek.com") },
    chat("mistral", "https://api.mistral.ai/v1"),
    chat("qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
    Provider { echo_reasoning: true, ..chat("moonshot", "https://api.moonshot.ai/v1") },
    Provider { echo_reasoning: true, ..chat("zai", "https://api.z.ai/api/paas/v4") },
    Provider { echo_reasoning: true, ..chat("minimax", "https://api.minimax.io/v1") },
    chat("yandex", "https://ai.api.cloud.yandex.net/v1"),
    Provider { models: Some("https://api.cohere.com/v1/models?endpoint=chat&page_size=1000"), ..chat("cohere", "https://api.cohere.ai/compatibility/v1") },
    Provider { models: Some("https://api.perplexity.ai/orchestrator/v1beta/models"), ..chat("perplexity", "https://api.perplexity.ai/orchestrator/v1") },
    Provider { check: Some("https://openrouter.ai/api/v1/key"), ..chat("openrouter", "https://openrouter.ai/api/v1") },
    chat("groq", "https://api.groq.com/openai/v1"),
    chat("together", "https://api.together.ai/v1"),
    chat("fireworks", "https://api.fireworks.ai/inference/v1"),
    chat("cerebras", "https://api.cerebras.ai/v1"),
    Provider { check: Some("https://huggingface.co/api/whoami-v2"), ..chat("huggingface", "https://router.huggingface.co/v1") },
    // Любой другой сервис с OpenAI-совместимым API: адрес вводит пользователь.
    chat("custom", ""),
];

fn provider(id: &str) -> CmdResult<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id).ok_or_else(|| CmdError::msg("Неизвестный провайдер моделей."))
}

/// Сохранённое подключение. Никогда не отдаётся в окно целиком.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Connection {
    key: String,
    /// Адрес — только у «своего» провайдера.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    base: String,
    /// Каталог Yandex Cloud.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    folder: String,
}

/// Что о подключении знает интерфейс.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAiConnection {
    pub provider: String,
    /// Последние знаки ключа, чтобы отличить один от другого.
    pub key_tail: String,
    pub base_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CloudAiModel {
    pub id: String,
    pub vision: Option<bool>,
    pub audio: Option<bool>,
}

fn secret_name(s: &Session) -> String {
    format!("cloudai.{}", s.key())
}

/// Адрес своего провайдера: только https и только публичный. Серверы на этом компьютере и в локальной сети
/// подключаются во вкладке «Локально».
fn custom_base(raw: &str) -> CmdResult<String> {
    let bad = || {
        CmdError::msg(
            "Адрес провайдера: например, https://api.example.com/v1. Нужен https; сервер на своём компьютере подключается в разделе «Локальная модель».",
        )
    };
    let u = url::Url::parse(raw.trim()).map_err(|_| bad())?;
    let ok = u.scheme() == "https"
        && u.username().is_empty()
        && u.password().is_none()
        && u.query().is_none()
        && u.fragment().is_none()
        && is_public_http_url(u.as_str());
    ok.then(|| u.to_string().trim_end_matches('/').to_string()).ok_or_else(bad)
}

fn connection(p: &Provider, key: &str, base_url: &str, folder: &str) -> CmdResult<Connection> {
    let key = key.trim();
    if key.is_empty() || key.len() > 4096 || !key.chars().all(|c| c.is_ascii_graphic()) {
        return Err(CmdError::msg("Вставьте ключ API целиком, без пробелов."));
    }
    let base = if p.base.is_empty() { custom_base(base_url)? } else { String::new() };
    let folder = if p.id == "yandex" {
        let f = folder.trim();
        if f.is_empty() || f.len() > 64 || !f.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err(CmdError::msg("Укажите идентификатор каталога Yandex Cloud: он виден в консоли рядом с названием каталога."));
        }
        f.to_string()
    } else {
        String::new()
    };
    Ok(Connection { key: key.to_string(), base, folder })
}

fn key_tail(key: &str) -> String {
    // Короткий ключ не показываем совсем: четыре знака были бы заметной его частью.
    if key.len() < 12 {
        String::new()
    } else {
        key[key.len() - 4..].to_string()
    }
}

fn headers(p: &Provider, c: &Connection) -> Vec<(String, String)> {
    let mut h = match p.protocol {
        Protocol::Messages => vec![("x-api-key".to_string(), c.key.clone()), ("anthropic-version".to_string(), ANTHROPIC_VERSION.to_string())],
        // Документация Yandex AI Studio: ключ API — схема Api-Key, Bearer — для IAM-токена.
        _ => vec![("Authorization".to_string(), format!("{} {}", if p.id == "yandex" { "Api-Key" } else { "Bearer" }, c.key))],
    };
    if !c.folder.is_empty() {
        h.push(("OpenAI-Project".to_string(), c.folder.clone()));
    }
    h
}

fn base_of<'a>(p: &'a Provider, c: &'a Connection) -> &'a str {
    if p.base.is_empty() {
        &c.base
    } else {
        p.base
    }
}

/// Ошибка провайдера понятными словами. Ключ из текста ошибки вырезается: некоторые сервисы повторяют его в ответе.
fn cloud_error(status: u16, body: &[u8], key: &str) -> CmdError {
    let v: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    // Gemini в режиме совместимости отдаёт ошибку массивом из одного элемента.
    let v = v.as_array().and_then(|a| a.first()).cloned().unwrap_or(v);
    let detail = ["/error/message", "/message", "/detail", "/error"].iter().find_map(|p| v.pointer(p).and_then(Value::as_str)).unwrap_or("");
    let detail = if key.is_empty() { detail.to_string() } else { detail.replace(key, "…") };
    let base = match status {
        401 => "Провайдер не принял ключ API",
        402 => "На счёте у провайдера закончились средства",
        403 => "Провайдер отказал в доступе: проверьте права ключа и доступность сервиса в вашей стране",
        404 => "Провайдер ответил «не найдено»: проверьте выбранную модель",
        413 => "Сообщение слишком большое для провайдера",
        429 => "Провайдер ограничил запросы: исчерпан лимит или средства на счёте",
        500..=599 => "Сервис провайдера сейчас не отвечает, повторите позже",
        _ => "Провайдер вернул ошибку",
    };
    if detail.is_empty() {
        CmdError::msg(format!("{base} (код {status})."))
    } else {
        CmdError::msg(format!("{base} (код {status}): {}", cut(&detail, 300)))
    }
}

// ------------------------------------------------------------------ список моделей

/// Модели не для разговора: картинки, речь, эмбеддинги, модерация. По описанию сервера, а если его нет — по названию.
fn is_chat_model(id: &str, m: &Value) -> bool {
    if m.pointer("/capabilities/completion_chat").and_then(Value::as_bool) == Some(false) {
        return false;
    }
    if let Some(out) = m.pointer("/architecture/output_modalities").and_then(Value::as_array) {
        if !out.iter().any(|x| x.as_str() == Some("text")) {
            return false;
        }
    }
    if matches!(m.get("type").and_then(Value::as_str), Some("image" | "embedding" | "audio" | "video" | "rerank" | "moderation" | "transcribe")) {
        return false;
    }
    let n = id.to_ascii_lowercase();
    const OTHER: &[&str] = &[
        "embed",
        "whisper",
        "tts",
        "dall-e",
        "moderation",
        "realtime",
        "transcribe",
        "sora",
        "imagen",
        "veo-",
        "-image",
        "rerank",
        "-live",
        "babbage",
        "davinci",
        "speech-",
        "emb://",
        "art://",
    ];
    !OTHER.iter().any(|w| n.contains(w))
}

/// Разбирает список моделей в любом из встречающихся видов: `{data: […]}`, `{models: […]}` или просто массив.
fn parse_models(p: &Provider, v: &Value) -> Option<Vec<CloudAiModel>> {
    let list = v.get("data").or_else(|| v.get("models")).unwrap_or(v).as_array()?;
    let mut out: Vec<(i64, CloudAiModel)> = Vec::new();
    for m in list {
        let Some(id) = m.get("id").or_else(|| m.get("name")).and_then(Value::as_str) else { continue };
        // Gemini называет модели «models/gemini-…», а в запросе ждёт короткое имя.
        let id = id.strip_prefix("models/").unwrap_or(id);
        if !is_chat_model(id, m) || out.iter().any(|(_, x)| x.id == id) {
            continue;
        }
        let mut caps = caps_from_meta(m);
        if let Some(v) = m.pointer("/capabilities/image_input/supported").and_then(Value::as_bool) {
            caps.vision = Some(v);
        }
        caps.fill(caps_from_name(id));
        if p.protocol != Protocol::Chat {
            // В Messages и Responses звук сообщением не передаётся.
            caps.audio = Some(false);
        }
        let created = m.get("created").and_then(Value::as_i64).unwrap_or(0);
        out.push((created, CloudAiModel { id: id.to_string(), vision: caps.vision, audio: caps.audio }));
    }
    // Новые сверху; без дат — по алфавиту.
    out.sort_by(|(a, x), (b, y)| b.cmp(a).then_with(|| x.id.cmp(&y.id)));
    Some(out.into_iter().map(|(_, m)| m).collect())
}

// ------------------------------------------------------------------ перевод запросов и ответов

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Текст сообщения: строка или части `{type: "text"}`.
fn text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

fn messages_of(body: &Value) -> &[Value] {
    body.get("messages").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn calls_of(m: &Value) -> &[Value] {
    m.get("tool_calls").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// Аргументы вызова объектом: в Chat Completions это строка JSON.
fn call_args(call: &Value) -> Value {
    match call.pointer("/function/arguments") {
        Some(Value::String(s)) => serde_json::from_str::<Value>(s).ok().filter(Value::is_object).unwrap_or_else(|| json!({})),
        Some(v) if v.is_object() => v.clone(),
        _ => json!({}),
    }
}

fn data_url(url: &str) -> Option<(&str, &str)> {
    let (mime, data) = url.strip_prefix("data:")?.split_once(',')?;
    Some((mime.strip_suffix(";base64")?, data))
}

fn unsupported_part() -> CmdError {
    CmdError::msg("Эта модель не принимает такие вложения.")
}

/// Chat Completions → Messages API.
fn to_messages(body: &Value) -> CmdResult<Value> {
    let mut system: Vec<String> = Vec::new();
    let mut out: Vec<Value> = Vec::new();
    for m in messages_of(body) {
        match str_of(m, "role") {
            "system" => system.push(text_of(m.get("content"))),
            "assistant" => {
                let blocks = match m.get("native").and_then(Value::as_array) {
                    // Блоки размышления возвращаются как пришли: без них ход с инструментами теряет рассуждение.
                    Some(native) => native.clone(),
                    None => {
                        let mut b = Vec::new();
                        let text = text_of(m.get("content"));
                        if !text.trim().is_empty() {
                            b.push(json!({"type": "text", "text": text}));
                        }
                        for c in calls_of(m) {
                            b.push(json!({"type": "tool_use", "id": str_of(c, "id"), "name": c.pointer("/function/name"), "input": call_args(c)}));
                        }
                        b
                    }
                };
                if !blocks.is_empty() {
                    out.push(json!({"role": "assistant", "content": blocks}));
                }
            }
            "tool" => {
                let block = json!({"type": "tool_result", "tool_use_id": str_of(m, "tool_call_id"), "content": text_of(m.get("content"))});
                // Все результаты одного хода — одним сообщением.
                match out.last_mut().filter(|l| l["role"] == "user" && l["content"][0]["type"] == "tool_result").and_then(|l| l["content"].as_array_mut()) {
                    Some(list) => list.push(block),
                    None => out.push(json!({"role": "user", "content": [block]})),
                }
            }
            _ => {
                let mut blocks = Vec::new();
                match m.get("content") {
                    Some(Value::Array(parts)) => {
                        for p in parts {
                            match str_of(p, "type") {
                                "text" => blocks.push(json!({"type": "text", "text": str_of(p, "text")})),
                                "image_url" => {
                                    let (mime, data) = p.pointer("/image_url/url").and_then(Value::as_str).and_then(data_url).ok_or_else(unsupported_part)?;
                                    blocks.push(json!({"type": "image", "source": {"type": "base64", "media_type": mime, "data": data}}));
                                }
                                _ => return Err(unsupported_part()),
                            }
                        }
                    }
                    c => blocks.push(json!({"type": "text", "text": text_of(c)})),
                }
                out.push(json!({"role": "user", "content": blocks}));
            }
        }
    }
    let mut req = json!({
        "model": str_of(body, "model"),
        "max_tokens": MAX_OUTPUT,
        "system": system.join("\n"),
        "messages": out,
        // Повторная отправка разговора на каждом шаге обходится дешевле.
        "cache_control": {"type": "ephemeral"},
    });
    let tools: Vec<Value> = body
        .get("tools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|t| t.get("function"))
        .map(|f| json!({"name": f["name"], "description": f["description"], "input_schema": f["parameters"]}))
        .collect();
    if !tools.is_empty() {
        req["tools"] = json!(tools);
        req["tool_choice"] = json!({"type": if body["tool_choice"] == "none" { "none" } else { "auto" }});
    }
    Ok(req)
}

/// Ответ в виде Chat Completions. `native` — исходные части ответа: интерфейс возвращает их на следующем шаге без изменений.
fn reply(text: String, mut calls: Vec<Value>, native: Value, cut_off: bool) -> Value {
    if cut_off {
        // Ответ оборван на полуслове: аргументы действия могли не дойти целиком, выполнять его нельзя.
        calls.clear();
    }
    let finish = if cut_off {
        "length"
    } else if calls.is_empty() {
        "stop"
    } else {
        "tool_calls"
    };
    let mut message = json!({"role": "assistant", "content": text, "native": native});
    if !calls.is_empty() {
        message["tool_calls"] = json!(calls);
    }
    json!({"choices": [{"message": message, "finish_reason": finish}]})
}

fn refused(detail: &str) -> CmdError {
    if detail.is_empty() {
        CmdError::msg("Модель отказалась отвечать на этот запрос по правилам провайдера.")
    } else {
        CmdError::msg(format!("Модель отказалась отвечать на этот запрос по правилам провайдера: {}", cut(detail, 300)))
    }
}

fn unexpected() -> CmdError {
    CmdError::msg("Провайдер ответил не так, как ожидалось.")
}

/// Messages API → Chat Completions.
fn from_messages(v: &Value) -> CmdResult<Value> {
    let stop = str_of(v, "stop_reason");
    if stop == "refusal" {
        return Err(refused(v.pointer("/stop_details/explanation").and_then(Value::as_str).unwrap_or("")));
    }
    let content = v.get("content").and_then(Value::as_array).ok_or_else(unexpected)?;
    let text: Vec<&str> = content.iter().filter(|b| b["type"] == "text").map(|b| str_of(b, "text")).collect();
    let calls = content
        .iter()
        .filter(|b| b["type"] == "tool_use")
        .map(|b| json!({"id": b["id"], "type": "function", "function": {"name": b["name"], "arguments": b["input"].to_string()}}))
        .collect();
    Ok(reply(text.join("\n"), calls, json!(content), !matches!(stop, "end_turn" | "tool_use" | "stop_sequence")))
}

/// Chat Completions → Responses API. Разговор на стороне провайдера не хранится (`store: false`).
fn to_responses(p: &Provider, body: &Value) -> CmdResult<Value> {
    let mut input: Vec<Value> = Vec::new();
    for m in messages_of(body) {
        match str_of(m, "role") {
            "system" => input.push(json!({"role": "system", "content": text_of(m.get("content"))})),
            "assistant" => match m.get("native").and_then(Value::as_array) {
                Some(native) => input.extend(native.iter().cloned()),
                None => {
                    let text = text_of(m.get("content"));
                    if !text.trim().is_empty() {
                        input.push(json!({"role": "assistant", "content": text}));
                    }
                    for c in calls_of(m) {
                        input.push(json!({"type": "function_call", "call_id": str_of(c, "id"), "name": c.pointer("/function/name"), "arguments": call_args(c).to_string()}));
                    }
                }
            },
            "tool" => input.push(json!({"type": "function_call_output", "call_id": str_of(m, "tool_call_id"), "output": text_of(m.get("content"))})),
            _ => {
                let mut parts = Vec::new();
                match m.get("content") {
                    Some(Value::Array(list)) => {
                        for x in list {
                            match str_of(x, "type") {
                                "text" => parts.push(json!({"type": "input_text", "text": str_of(x, "text")})),
                                "image_url" => parts.push(json!({"type": "input_image", "image_url": x.pointer("/image_url/url")})),
                                _ => return Err(unsupported_part()),
                            }
                        }
                    }
                    c => parts.push(json!({"type": "input_text", "text": text_of(c)})),
                }
                input.push(json!({"role": "user", "content": parts}));
            }
        }
    }
    let mut req = json!({"model": str_of(body, "model"), "input": input, "store": false});
    if p.id == "xai" {
        // OpenAI отдаёт зашифрованное размышление сам, xAI — только по просьбе.
        req["include"] = json!(["reasoning.encrypted_content"]);
    }
    let tools: Vec<Value> = body
        .get("tools")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|t| t.get("function"))
        .map(|f| json!({"type": "function", "name": f["name"], "description": f["description"], "parameters": f["parameters"], "strict": false}))
        .collect();
    if !tools.is_empty() {
        req["tools"] = json!(tools);
        req["tool_choice"] = json!(if body["tool_choice"] == "none" { "none" } else { "auto" });
    }
    Ok(req)
}

/// Responses API → Chat Completions.
fn from_responses(v: &Value) -> CmdResult<Value> {
    let status = str_of(v, "status");
    if status == "failed" {
        return Err(CmdError::msg(format!(
            "Провайдер вернул ошибку: {}",
            cut(v.pointer("/error/message").and_then(Value::as_str).unwrap_or("без объяснения"), 300)
        )));
    }
    if v.pointer("/incomplete_details/reason").and_then(Value::as_str) == Some("content_filter") {
        return Err(refused(""));
    }
    let output = v.get("output").and_then(Value::as_array).ok_or_else(unexpected)?;
    let parts: Vec<&Value> = output.iter().filter(|o| o["type"] == "message").filter_map(|o| o["content"].as_array()).flatten().collect();
    let text: Vec<&str> = parts.iter().filter(|c| c["type"] == "output_text").map(|c| str_of(c, "text")).collect();
    if text.is_empty() {
        if let Some(r) = parts.iter().find(|c| c["type"] == "refusal") {
            return Err(refused(str_of(r, "refusal")));
        }
    }
    let calls = output
        .iter()
        .filter(|o| o["type"] == "function_call")
        .map(|o| json!({"id": o["call_id"], "type": "function", "function": {"name": o["name"], "arguments": o["arguments"]}}))
        .collect();
    Ok(reply(text.join("\n"), calls, json!(output), status == "incomplete"))
}

/// Chat Completions: убирает служебные поля, которых сервис не ждёт.
fn to_chat(p: &Provider, body: &Value) -> Value {
    let mut b = body.clone();
    for m in b.get_mut("messages").and_then(Value::as_array_mut).into_iter().flatten().filter_map(Value::as_object_mut) {
        m.remove("native");
        if !p.echo_reasoning {
            m.remove("reasoning_content");
        }
    }
    b["stream"] = json!(false);
    if p.id == "moonshot" {
        b["max_tokens"] = json!(MAX_OUTPUT);
    }
    b
}

fn from_chat(mut v: Value) -> CmdResult<Value> {
    let choice = v.pointer_mut("/choices/0").filter(|c| c["message"].is_object()).ok_or_else(unexpected)?;
    if choice["finish_reason"] == "content_filter" {
        return Err(refused(""));
    }
    // Модели Mistral с размышлением отдают содержимое частями.
    if choice["message"]["content"].is_array() {
        choice["message"]["content"] = json!(text_of(choice["message"].get("content")));
    }
    if choice["finish_reason"] == "length" {
        if let Some(m) = choice["message"].as_object_mut() {
            m.remove("tool_calls");
        }
    }
    Ok(v)
}

impl Core {
    fn cloud_ai_all(&self, s: &Session) -> BTreeMap<String, Connection> {
        serde_json::from_str(&secrets::get_or_empty(self.env.secrets.as_ref(), &secret_name(s))).unwrap_or_default()
    }

    fn cloud_ai_store(&self, s: &Session, all: &BTreeMap<String, Connection>) -> CmdResult<()> {
        let text = if all.is_empty() { String::new() } else { serde_json::to_string(all).map_err(|_| unexpected())? };
        secrets::put(self.env.secrets.as_ref(), &secret_name(s), &text)?;
        Ok(())
    }

    fn cloud_ai_connection(&self, id: &str) -> CmdResult<(&'static Provider, Connection)> {
        let s = self.require()?;
        let p = provider(id)?;
        let c = self.cloud_ai_all(&s).remove(id).ok_or_else(|| CmdError::msg("Провайдер не подключён: откройте «Настройки → Облачные модели»."))?;
        Ok((p, c))
    }

    /// Подключённые провайдеры, без ключей.
    pub fn cloud_ai_state(&self) -> CmdResult<Vec<CloudAiConnection>> {
        let s = self.require()?;
        let all = self.cloud_ai_all(&s);
        Ok(all.into_iter().map(|(provider, c)| CloudAiConnection { provider, key_tail: key_tail(&c.key), base_url: c.base }).collect())
    }

    /// Проверяет ключ у провайдера и сохраняет его. Не прошёл проверку — ничего не меняется. Возвращает список моделей.
    pub async fn cloud_ai_connect(&self, id: &str, key: &str, base_url: &str, folder: &str) -> CmdResult<Vec<CloudAiModel>> {
        let s = self.require()?;
        let p = provider(id)?;
        let c = connection(p, key, base_url, folder)?;
        if let Some(url) = p.check {
            self.cloud_ai_get(p, &c, url).await.and_then(|r| ok_or_error(r, &c.key))?;
        }
        let models = self.cloud_ai_list(p, &c).await?;
        // Пока шла проверка, учётная запись могла смениться: ключ не должен попасть в чужую.
        if self.require()?.key() != s.key() {
            return Err(CmdError::msg("Учётная запись сменилась, подключите провайдера ещё раз."));
        }
        let mut all = self.cloud_ai_all(&s);
        all.insert(p.id.to_string(), c);
        self.cloud_ai_store(&s, &all)?;
        Ok(models)
    }

    /// Удаляет ключ провайдера с этого компьютера.
    pub fn cloud_ai_disconnect(&self, id: &str) -> CmdResult<()> {
        let s = self.require()?;
        let mut all = self.cloud_ai_all(&s);
        all.remove(id);
        self.cloud_ai_store(&s, &all)
    }

    pub async fn cloud_ai_models(&self, id: &str) -> CmdResult<Vec<CloudAiModel>> {
        let (p, c) = self.cloud_ai_connection(id)?;
        self.cloud_ai_list(p, &c).await
    }

    async fn cloud_ai_get(&self, p: &Provider, c: &Connection, url: &str) -> CmdResult<HttpResponse> {
        let req = HttpRequest { method: "GET".into(), url: url.to_string(), headers: headers(p, c), body: None, timeout: 20.0 };
        self.env.transport.send(req).await.map_err(|e| CmdError::msg(format!("Провайдер недоступен: {}.", e.message())))
    }

    async fn cloud_ai_list(&self, p: &Provider, c: &Connection) -> CmdResult<Vec<CloudAiModel>> {
        let default = format!("{}/models", base_of(p, c));
        let r = self.cloud_ai_get(p, c, p.models.unwrap_or(&default)).await?;
        if matches!(r.status, 404 | 405) {
            // Список моделей есть не у всех: название тогда вводят вручную.
            return Ok(vec![]);
        }
        let r = ok_or_error(r, &c.key)?;
        let v: Value = serde_json::from_slice(&r.data).map_err(|_| unexpected())?;
        parse_models(p, &v).ok_or_else(unexpected)
    }

    /// Один ответ модели. Тело — в виде Chat Completions, ответ — тоже, каким бы ни был API провайдера.
    pub async fn cloud_ai_chat(&self, id: &str, body: Value) -> CmdResult<Value> {
        let (p, c) = self.cloud_ai_connection(id)?;
        if !body.is_object() || str_of(&body, "model").is_empty() {
            return Err(CmdError::msg("Запрос к модели повреждён."));
        }
        let (path, req) = match p.protocol {
            Protocol::Chat => ("chat/completions", to_chat(p, &body)),
            Protocol::Messages => ("messages", to_messages(&body)?),
            Protocol::Responses => ("responses", to_responses(p, &body)?),
        };
        let req = json_post(format!("{}/{path}", base_of(p, &c)), &req, headers(p, &c), CHAT_TIMEOUT);
        let r = self.env.transport.send(req).await.map_err(|e| CmdError::msg(format!("Провайдер недоступен: {}.", e.message())))?;
        let r = ok_or_error(r, &c.key)?;
        let v: Value = serde_json::from_slice(&r.data).map_err(|_| unexpected())?;
        match p.protocol {
            Protocol::Chat => from_chat(v),
            Protocol::Messages => from_messages(&v),
            Protocol::Responses => from_responses(&v),
        }
    }
}

fn ok_or_error(r: HttpResponse, key: &str) -> CmdResult<HttpResponse> {
    if (200..300).contains(&r.status) {
        Ok(r)
    } else {
        Err(cloud_error(r.status, &r.data, key))
    }
}

#[cfg(test)]
mod tests {
    use super::super::testing::{fixture, Fixture};
    use super::*;
    use std::sync::Arc;

    /// Ключ собирается во время выполнения: сканеры секретов не должны принимать тест за утечку.
    fn test_key() -> String {
        ["test", "-", "cloud", "-", "0123456789", "wxyz"].concat()
    }

    fn setup(replies: Vec<(u16, Value)>) -> (Fixture, Arc<Core>) {
        let f = fixture(false, replies.into_iter().map(|(s, v)| Ok(HttpResponse::new(s, v.to_string()))).collect());
        let core = Core::new(f.env.clone());
        core.sign_in_test_user("anna");
        (f, core)
    }

    fn sent(f: &Fixture) -> Vec<HttpRequest> {
        f.transport.requests.lock().unwrap().clone()
    }

    fn body_of(r: &HttpRequest) -> Value {
        serde_json::from_slice(r.body.as_ref().unwrap()).unwrap()
    }

    fn header<'a>(r: &'a HttpRequest, name: &str) -> Option<&'a str> {
        r.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    /// Разговор с вызовом инструмента и картинкой, как его присылает интерфейс.
    fn conversation() -> Value {
        json!({
            "model": "m",
            "messages": [
                {"role": "system", "content": "Правила"},
                {"role": "user", "content": [{"type": "text", "text": "Что тут?"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}}]},
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "search_leads", "arguments": "{\"query\":\"кафе\"}"}},
                    {"id": "c2", "type": "function", "function": {"name": "get_overview", "arguments": ""}}
                ]},
                {"role": "tool", "tool_call_id": "c1", "content": "[]"},
                {"role": "tool", "tool_call_id": "c2", "content": "{}"}
            ],
            "tools": [{"type": "function", "function": {"name": "search_leads", "description": "Найти", "parameters": {"type": "object"}}}],
            "tool_choice": "auto"
        })
    }

    #[test]
    fn interface_catalog_lists_the_same_providers() {
        let ts = include_str!("../../../src/lib/cloudAi.ts");
        for p in PROVIDERS {
            assert!(ts.contains(&format!("id: \"{}\"", p.id)), "{} нет в cloudAi.ts", p.id);
            assert!(p.base.is_empty() || p.base.starts_with("https://"), "{}", p.id);
        }
        assert_eq!(ts.matches("{ id: \"").count(), PROVIDERS.len(), "в интерфейсе есть провайдер, которого не знает ядро");
    }

    #[test]
    fn own_provider_address_must_be_public_https() {
        assert_eq!(custom_base(" https://api.example.com/v1/ ").unwrap(), "https://api.example.com/v1");
        for bad in [
            "",
            "http://api.example.com/v1",
            "https://localhost/v1",
            "https://192.168.1.5/v1",
            "https://u:p@api.example.com/v1",
            "https://api.example.com/v1?key=1",
            "ftp://api.example.com",
        ] {
            assert!(custom_base(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn key_is_checked_then_stored_and_never_returned_to_the_window() {
        let (f, core) = setup(vec![
            (401, json!({"error": {"message": format!("Incorrect API key provided: {}", test_key())}})),
            (200, json!({"data": [{"id": "gpt-old", "created": 1}, {"id": "gpt-new", "created": 2}, {"id": "text-embedding-3", "created": 3}]})),
        ]);
        let e = core.cloud_ai_connect("openai", &test_key(), "", "").await.unwrap_err();
        assert!(e.message.contains("401") && !e.message.contains(&test_key()), "{}", e.message);
        assert!(core.cloud_ai_state().unwrap().is_empty(), "неверный ключ не сохраняется");

        let models = core.cloud_ai_connect("openai", &format!(" {} ", test_key()), "https://evil.example/v1", "").await.unwrap();
        assert_eq!(models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["gpt-new", "gpt-old"], "новые сверху, эмбеддинги скрыты");
        let state = core.cloud_ai_state().unwrap();
        assert_eq!(state, vec![CloudAiConnection { provider: "openai".into(), key_tail: "wxyz".into(), base_url: String::new() }]);
        assert!(!serde_json::to_string(&state).unwrap().contains(&test_key()));
        assert!(!core.hub_load().unwrap().to_string().contains(&test_key()), "в настройках Ai ключа нет");
        let reqs = sent(&f);
        assert_eq!(reqs[1].url, "https://api.openai.com/v1/models", "адрес известного провайдера подменить нельзя");
        assert_eq!(header(&reqs[1], "Authorization"), Some(format!("Bearer {}", test_key()).as_str()));

        // У другого пользователя этого компьютера подключения нет.
        core.sign_in_test_user("boris");
        assert!(core.cloud_ai_state().unwrap().is_empty());
        assert!(core.cloud_ai_chat("openai", json!({"model": "m", "messages": []})).await.is_err());
        core.sign_in_test_user("anna");
        core.cloud_ai_disconnect("openai").unwrap();
        assert!(core.cloud_ai_state().unwrap().is_empty());
        assert!(core.cloud_ai_models("openai").await.unwrap_err().message.contains("не подключён"));
        assert_eq!(sent(&f).len(), 2, "без подключения запросов нет");
    }

    #[tokio::test]
    async fn bad_input_is_refused_before_any_request() {
        let (f, core) = setup(vec![]);
        for (id, key, base, folder) in [
            ("nope", "k".repeat(20), "", ""),
            ("openai", String::new(), "", ""),
            ("openai", "ключ с пробелом".to_string(), "", ""),
            ("openai", "a\r\nX-Evil: 1".to_string(), "", ""),
            ("custom", test_key(), "http://localhost:1234/v1", ""),
            ("yandex", test_key(), "", ""),
            ("yandex", test_key(), "", "b1g/../x"),
        ] {
            assert!(core.cloud_ai_connect(id, &key, base, folder).await.is_err(), "{id}");
        }
        assert!(sent(&f).is_empty());
    }

    #[tokio::test]
    async fn providers_with_public_model_lists_check_the_key_separately() {
        let (f, core) = setup(vec![(401, json!({"error": {"message": "No auth"}}))]);
        assert!(core.cloud_ai_connect("openrouter", &test_key(), "", "").await.is_err());
        assert_eq!(sent(&f)[0].url, "https://openrouter.ai/api/v1/key");
        assert!(core.cloud_ai_state().unwrap().is_empty());
    }

    #[tokio::test]
    async fn yandex_sends_the_folder_and_missing_model_list_is_not_an_error() {
        let (f, core) = setup(vec![(200, json!({"data": [{"id": "gpt://b1g/yandexgpt/latest"}, {"id": "emb://b1g/text/latest"}]})), (404, json!({}))]);
        let m = core.cloud_ai_connect("yandex", &test_key(), "", "b1gtest").await.unwrap();
        assert_eq!(m.len(), 1);
        assert_eq!(header(&sent(&f)[0], "OpenAI-Project"), Some("b1gtest"));
        assert_eq!(header(&sent(&f)[0], "Authorization"), Some(format!("Api-Key {}", test_key()).as_str()));
        assert!(core.cloud_ai_connect("custom", &test_key(), "https://api.example.com/v1", "").await.unwrap().is_empty());
        assert_eq!(sent(&f)[1].url, "https://api.example.com/v1/models");
        assert_eq!(core.cloud_ai_state().unwrap()[0].base_url, "https://api.example.com/v1");
    }

    #[test]
    fn model_lists_of_different_shapes_are_understood() {
        let get = |id: &str, v: Value| parse_models(provider(id).unwrap(), &v).unwrap();
        let g =
            get("gemini", json!({"data": [{"id": "models/gemini-3.8-flash"}, {"id": "models/gemini-embedding-001"}, {"id": "models/gemini-2.5-flash-image"}]}));
        assert_eq!(g, vec![CloudAiModel { id: "gemini-3.8-flash".into(), vision: Some(true), audio: None }]);
        let a = get("anthropic", json!({"data": [{"id": "claude-x", "capabilities": {"image_input": {"supported": true}}}]}));
        assert_eq!(a[0], CloudAiModel { id: "claude-x".into(), vision: Some(true), audio: Some(false) });
        assert_eq!(get("cohere", json!({"models": [{"name": "command-a"}]}))[0].id, "command-a");
        let t = get("together", json!([{"id": "b", "type": "chat"}, {"id": "a", "type": "chat"}, {"id": "flux", "type": "image"}]));
        assert_eq!(t.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        let m = get(
            "mistral",
            json!({"data": [{"id": "ocr", "capabilities": {"completion_chat": false}}, {"id": "large", "capabilities": {"completion_chat": true, "vision": true}}]}),
        );
        assert_eq!((m.len(), m[0].vision), (1, Some(true)));
        assert!(parse_models(provider("openai").unwrap(), &json!({"x": 1})).is_none());
    }

    #[tokio::test]
    async fn anthropic_conversation_is_translated_both_ways() {
        let content = json!([{"type": "thinking", "thinking": "", "signature": "s"}, {"type": "text", "text": "Ищу"}, {"type": "tool_use", "id": "t1", "name": "search_leads", "input": {"query": "бар"}}]);
        let (f, core) = setup(vec![(200, json!({"data": []})), (200, json!({"stop_reason": "tool_use", "content": content}))]);
        core.cloud_ai_connect("anthropic", &test_key(), "", "").await.unwrap();
        let r = core.cloud_ai_chat("anthropic", conversation()).await.unwrap();
        let req = sent(&f).last().cloned().unwrap();
        assert_eq!(req.url, "https://api.anthropic.com/v1/messages");
        assert_eq!(header(&req, "x-api-key"), Some(test_key().as_str()));
        assert_eq!(header(&req, "anthropic-version"), Some(ANTHROPIC_VERSION));
        assert!(header(&req, "Authorization").is_none());
        let b = body_of(&req);
        assert_eq!(b["system"], "Правила");
        assert!(b.get("temperature").is_none());
        assert_eq!(b["messages"][0]["content"][1], json!({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "QUJD"}}));
        assert_eq!(b["messages"][1]["content"][0], json!({"type": "tool_use", "id": "c1", "name": "search_leads", "input": {"query": "кафе"}}));
        assert_eq!(b["messages"][2]["content"].as_array().unwrap().len(), 2, "результаты одного хода — одним сообщением");
        assert_eq!(b["messages"].as_array().unwrap().len(), 3);
        assert_eq!(b["tools"][0]["input_schema"], json!({"type": "object"}));

        let m = &r["choices"][0]["message"];
        assert_eq!(m["content"], "Ищу");
        assert_eq!(m["tool_calls"][0]["function"], json!({"name": "search_leads", "arguments": "{\"query\":\"бар\"}"}));
        // Следующий шаг: части ответа возвращаются без изменений, вместе с подписью размышления.
        let next = to_messages(&json!({"model": "m", "messages": [{"role": "user", "content": "x"}, m]})).unwrap();
        assert_eq!(next["messages"][1]["content"], content);
    }

    #[test]
    fn cut_off_and_refused_answers_do_not_run_actions() {
        let call = json!({"type": "tool_use", "id": "t", "name": "delete_leads", "input": {}});
        let r = from_messages(&json!({"stop_reason": "max_tokens", "content": [call]})).unwrap();
        assert_eq!(r["choices"][0]["finish_reason"], "length");
        assert!(r["choices"][0]["message"].get("tool_calls").is_none());
        assert!(from_messages(&json!({"stop_reason": "refusal", "content": []})).is_err());
        let r =
            from_responses(&json!({"status": "incomplete", "output": [{"type": "function_call", "call_id": "c", "name": "delete_leads", "arguments": "{"}]}))
                .unwrap();
        assert!(r["choices"][0]["message"].get("tool_calls").is_none());
        let r = from_chat(json!({"choices": [{"finish_reason": "length", "message": {"content": "", "tool_calls": [{"id": "x"}]}}]})).unwrap();
        assert!(r["choices"][0]["message"].get("tool_calls").is_none());
        assert!(from_chat(json!({"choices": []})).is_err());
    }

    #[tokio::test]
    async fn openai_conversation_goes_through_responses_and_is_not_stored() {
        let output = json!([{"type": "reasoning", "id": "r", "encrypted_content": "e"}, {"type": "function_call", "call_id": "k", "name": "get_overview", "arguments": "{}"}]);
        let (f, core) = setup(vec![(200, json!({"data": []})), (200, json!({"status": "completed", "output": output}))]);
        core.cloud_ai_connect("openai", &test_key(), "", "").await.unwrap();
        let r = core.cloud_ai_chat("openai", conversation()).await.unwrap();
        let req = sent(&f).last().cloned().unwrap();
        assert_eq!(req.url, "https://api.openai.com/v1/responses");
        let b = body_of(&req);
        assert_eq!(b["store"], false);
        assert_eq!(b["input"][0], json!({"role": "system", "content": "Правила"}));
        assert_eq!(b["input"][1]["content"][1], json!({"type": "input_image", "image_url": "data:image/png;base64,QUJD"}));
        assert_eq!(b["input"][2]["type"], "function_call");
        assert_eq!(b["input"][5], json!({"type": "function_call_output", "call_id": "c2", "output": "{}"}));
        assert_eq!(b["tools"][0]["name"], "search_leads");
        let m = &r["choices"][0]["message"];
        assert_eq!(m["tool_calls"][0]["id"], "k");
        let next = to_responses(provider("openai").unwrap(), &json!({"model": "m", "messages": [m]})).unwrap();
        assert_eq!(next["input"], output);
        let text =
            from_responses(&json!({"status": "completed", "output": [{"type": "message", "content": [{"type": "output_text", "text": "Да"}]}]})).unwrap();
        assert_eq!(text["choices"][0]["message"]["content"], "Да");
    }

    #[test]
    fn reasoning_is_returned_only_to_those_who_need_it() {
        let body = json!({"model": "m", "messages": [{"role": "assistant", "content": "a", "reasoning_content": "думаю", "native": []}], "stream": true});
        let d = to_chat(provider("deepseek").unwrap(), &body);
        assert_eq!(d["messages"][0]["reasoning_content"], "думаю");
        assert_eq!(d["stream"], false);
        let g = to_chat(provider("groq").unwrap(), &body);
        assert_eq!(g["messages"][0], json!({"role": "assistant", "content": "a"}));
        let m = from_chat(json!({"choices": [{"message": {"content": [{"type": "thinking", "thinking": []}, {"type": "text", "text": "Ок"}]}}]})).unwrap();
        assert_eq!(m["choices"][0]["message"]["content"], "Ок");
    }

    #[test]
    fn provider_errors_are_explained() {
        assert!(cloud_error(429, b"{}", "").message.contains("лимит"));
        assert!(cloud_error(400, br#"[{"error":{"message":"API key not valid"}}]"#, "").message.contains("API key not valid"));
        assert!(cloud_error(503, b"<html>", "").message.contains("повторите позже"));
    }
}
