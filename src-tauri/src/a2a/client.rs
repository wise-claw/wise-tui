//! 标准 A2A (Agent2Agent) HTTP / JSON-RPC 2.0 / SSE 客户端与 Webhook 推送投递器。

use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::protocol::{
    candidate_card_urls, extract_text_from_parts, extract_text_from_task,
    resolve_rpc_endpoint_from_card, AgentCard, Artifact, DeletePushNotificationConfigParams,
    FileContent, GetPushNotificationConfigParams, JsonRpcRequest, JsonRpcResponse, Message,
    MessageSendConfiguration, MessageSendParams, Part, PushNotificationConfig, Role, Task,
    TaskArtifactUpdateEvent, TaskListParams, TaskListResult, TaskPushNotificationConfig,
    TaskQueryParams, TaskState, TaskStatus, TaskStatusUpdateEvent, A2A_HOP_HEADER,
    A2A_PROTOCOL_VERSION, A2A_VERSION_HEADER,
};
use super::storage::A2aPushNotificationRecord;

const DISCOVERY_TIMEOUT_SECS: u64 = 15;
const RPC_TIMEOUT_SECS: u64 = 210;
const STREAM_TIMEOUT_SECS: u64 = 300;
const STREAM_IDLE_TIMEOUT_SECS: u64 = 120;
const WEBHOOK_TIMEOUT_SECS: u64 = 15;
const MAX_SSE_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_OUTBOUND_FILE_BYTES: u64 = 10 * 1024 * 1024;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct A2aAuthConfig {
    /// `none` | `bearer` | `api_key` | `custom_header`
    pub auth_type: String,
    pub auth_header: String,
    pub auth_token: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct A2aOutboundFileSpec {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredAgentCard {
    pub card: AgentCard,
    pub card_url: String,
    pub endpoint_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aStreamChunk {
    pub event_type: String,
    pub task_id: String,
    pub context_id: String,
    pub state: Option<TaskState>,
    pub text_delta: Option<String>,
    pub is_final: bool,
    pub raw: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aSendOutcome {
    pub task: Task,
    pub response_text: String,
}

fn is_loopback_url(raw_url: &str) -> bool {
    reqwest::Url::parse(raw_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .is_some_and(|h| h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]")
}

fn shared_http_client(url_hint: Option<&str>) -> Result<&'static reqwest::Client, String> {
    static DEFAULT_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    static LOOPBACK_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let slot = if url_hint.is_some_and(is_loopback_url) {
        &LOOPBACK_CLIENT
    } else {
        &DEFAULT_CLIENT
    };
    slot.get_or_init(|| {
        let mut builder = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(45))
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(30))
            .user_agent(format!("Wise-A2A-Client/{}", env!("CARGO_PKG_VERSION")));
        if url_hint.is_some_and(is_loopback_url) {
            builder = builder.no_proxy();
        }
        builder
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败：{e}"))
    })
    .as_ref()
    .map_err(Clone::clone)
}

fn build_auth_headers(auth: &A2aAuthConfig, hop_depth: Option<u32>) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static(A2A_VERSION_HEADER),
        HeaderValue::from_static(A2A_PROTOCOL_VERSION),
    );
    if let Some(hop) = hop_depth {
        if let Ok(hv) = HeaderValue::from_str(&hop.to_string()) {
            headers.insert(HeaderName::from_static(A2A_HOP_HEADER), hv);
        }
    }
    let token = auth.auth_token.trim();
    if token.is_empty() {
        return Ok(headers);
    }
    match auth.auth_type.trim().to_ascii_lowercase().as_str() {
        "bearer" => {
            let val = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|e| format!("Bearer Token 包含无效字符：{e}"))?;
            headers.insert(AUTHORIZATION, val);
        }
        "api_key" | "apikey" => {
            let name_str = if auth.auth_header.trim().is_empty() {
                "X-API-Key"
            } else {
                auth.auth_header.trim()
            };
            let name = HeaderName::from_bytes(name_str.as_bytes())
                .map_err(|e| format!("无效的鉴权请求头名称：{e}"))?;
            let val = HeaderValue::from_str(token)
                .map_err(|e| format!("API Key 包含无效字符：{e}"))?;
            headers.insert(name, val);
        }
        "custom_header" | "custom" => {
            let name_str = auth.auth_header.trim();
            if !name_str.is_empty() {
                let name = HeaderName::from_bytes(name_str.as_bytes())
                    .map_err(|e| format!("无效的自定义请求头名称：{e}"))?;
                let val = HeaderValue::from_str(token)
                    .map_err(|e| format!("自定义请求头值包含无效字符：{e}"))?;
                headers.insert(name, val);
            }
        }
        _ => {}
    }
    Ok(headers)
}

fn guess_mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md") | Some("markdown") => "text/markdown",
        Some("txt") | Some("log") | Some("rs") | Some("ts") | Some("tsx") | Some("py") => {
            "text/plain"
        }
        Some("csv") => "text/csv",
        _ => "application/octet-stream",
    }
}

/// Converts an `A2aOutboundFileSpec` into a standard `Part::File` (reading & base64-encoding local files on disk if `path` is given).
pub fn resolve_outbound_file_part(spec: &A2aOutboundFileSpec) -> Result<Part, String> {
    if let Some(local_path) = spec.path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(local_path);
        let meta = std::fs::metadata(p)
            .map_err(|e| format!("读取本地附件失败 ({local_path})：{e}"))?;
        if !meta.is_file() {
            return Err(format!("路径不是普通文件：{local_path}"));
        }
        if meta.len() > MAX_OUTBOUND_FILE_BYTES {
            return Err(format!(
                "本地附件超过 10MB 上限 ({local_path}：{} bytes)",
                meta.len()
            ));
        }
        let raw_bytes =
            std::fs::read(p).map_err(|e| format!("读取文件内容失败 ({local_path})：{e}"))?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw_bytes);
        let name = spec
            .name
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| p.file_name().map(|n| n.to_string_lossy().into_owned()));
        let mime_type = spec
            .mime_type
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| Some(guess_mime_type(p).to_string()));
        return Ok(Part::file(FileContent {
            name,
            mime_type,
            bytes: Some(encoded),
            uri: None,
        }));
    }

    if spec.uri.as_deref().is_some_and(|s| !s.trim().is_empty())
        || spec.bytes.as_deref().is_some_and(|s| !s.trim().is_empty())
    {
        return Ok(Part::file(FileContent {
            name: spec.name.clone().filter(|s| !s.trim().is_empty()),
            mime_type: spec.mime_type.clone().filter(|s| !s.trim().is_empty()),
            bytes: spec.bytes.clone().filter(|s| !s.trim().is_empty()),
            uri: spec.uri.clone().filter(|s| !s.trim().is_empty()),
        }));
    }

    Err("文件附件需要提供 path、uri 或 base64 bytes".into())
}

/// Builds `Vec<Part>` from text, optional JSON `data`, and optional pre-resolved file parts.
pub fn assemble_message_parts(
    text: &str,
    data: Option<&Value>,
    file_parts: Vec<Part>,
) -> Result<Vec<Part>, String> {
    let mut parts = Vec::new();
    if !text.trim().is_empty() {
        parts.push(Part::text(text.to_string()));
    }
    if let Some(d) = data.filter(|v| !v.is_null()) {
        parts.push(Part::data(d.clone()));
    }
    parts.extend(file_parts);
    if parts.is_empty() {
        return Err("消息内容（文本、结构化数据或文件）不能为空".into());
    }
    Ok(parts)
}

/// Discovers a remote A2A Agent Card via standard well-known URIs (`/.well-known/agent-card.json`, `/.well-known/agent.json`, `/v1/card`, or direct URL).
pub async fn discover_agent_card(
    raw_url: &str,
    auth: &A2aAuthConfig,
) -> Result<DiscoveredAgentCard, String> {
    let candidates = candidate_card_urls(raw_url)?;
    let client = shared_http_client(candidates.first().map(String::as_str))?;
    let headers = build_auth_headers(auth, None)?;
    let mut errors = Vec::new();

    for url in candidates {
        let mut resp_opt = None;
        for attempt in 0..2 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            match client
                .get(&url)
                .timeout(Duration::from_secs(DISCOVERY_TIMEOUT_SECS))
                .headers(headers.clone())
                .header(ACCEPT, "application/a2a+json, application/json")
                .send()
                .await
            {
                Ok(r) => {
                    let status = r.status();
                    if status.is_success() {
                        resp_opt = Some(r);
                        break;
                    }
                    if is_retryable_http_status(status) && attempt == 0 {
                        continue;
                    }
                    errors.push(format!("{url}: HTTP {}", status.as_u16()));
                    break;
                }
                Err(e) => {
                    if (e.is_connect() || e.is_timeout()) && attempt == 0 {
                        continue;
                    }
                    errors.push(format!("{url}: {e}"));
                    break;
                }
            }
        }
        let Some(resp) = resp_opt else {
            continue;
        };
        let body = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                errors.push(format!("{url}: 读取响应失败 ({e})"));
                continue;
            }
        };
        let parsed: Value = match serde_json::from_str(&body) {
            Ok(v) => v,
            Err(e) => {
                errors.push(format!("{url}: JSON 解析失败 ({e})"));
                continue;
            }
        };
        if !parsed.is_object()
            || (parsed.get("name").is_none()
                && parsed.get("skills").is_none()
                && parsed.get("url").is_none()
                && parsed.get("supportedInterfaces").is_none())
        {
            errors.push(format!("{url}: 响应不是有效的 A2A Agent Card"));
            continue;
        }
        let mut card: AgentCard = match serde_json::from_value(parsed) {
            Ok(c) => c,
            Err(e) => {
                errors.push(format!("{url}: Agent Card 字段无效 ({e})"));
                continue;
            }
        };
        let endpoint_url = resolve_rpc_endpoint_from_card(&card, &url);
        if card.url.trim().is_empty() {
            card.url = endpoint_url.clone();
        }
        if card.name.trim().is_empty() {
            card.name = reqwest::Url::parse(&endpoint_url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
                .unwrap_or_else(|| "Remote A2A Agent".into());
        }
        return Ok(DiscoveredAgentCard {
            card,
            card_url: url,
            endpoint_url,
        });
    }

    Err(format!(
        "无法发现 A2A Agent Card（尝试路径均失败）：{}",
        errors.join(" | ")
    ))
}

/// Converts a JSON-RPC result value (either a `Task` or a direct `Message`) into a normalized `Task`.
pub fn normalize_rpc_result_to_task(
    result: Value,
    fallback_task_id: &str,
    fallback_context_id: &str,
    sent_message: Option<&Message>,
) -> Result<Task, String> {
    let unwrapped = if let Some(inner) = result.get("task").filter(|v| v.is_object()) {
        inner.clone()
    } else if let Some(inner) = result.get("message").filter(|v| v.is_object()) {
        inner.clone()
    } else {
        result
    };

    let kind = unwrapped.get("kind").and_then(Value::as_str).unwrap_or("");

    let is_direct_message = kind == "message"
        || (unwrapped.get("parts").is_some()
            && unwrapped.get("role").is_some()
            && unwrapped.get("status").is_none());

    if is_direct_message {
        let msg: Message = serde_json::from_value(unwrapped)
            .map_err(|e| format!("解析 A2A Message 响应失败：{e}"))?;
        let text = extract_text_from_parts(&msg.parts);
        let ctx_id = msg
            .context_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| fallback_context_id.to_string());
        let task_id = msg
            .task_id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| fallback_task_id.to_string());
        let mut history = Vec::new();
        if let Some(sent) = sent_message {
            history.push(sent.clone());
        }
        history.push(msg.clone());
        let artifacts = if !text.trim().is_empty() {
            vec![Artifact {
                artifact_id: format!("art-{}", uuid::Uuid::new_v4().simple()),
                name: Some("response".into()),
                description: None,
                parts: msg.parts.clone(),
                metadata: None,
            }]
        } else {
            Vec::new()
        };
        return Ok(Task {
            kind: "task".into(),
            id: task_id,
            context_id: ctx_id,
            status: TaskStatus::now(TaskState::Completed, Some(msg)),
            artifacts,
            history,
            metadata: None,
        });
    }

    let mut task: Task = serde_json::from_value(unwrapped.clone())
        .map_err(|e| format!("解析 A2A Task 响应失败：{e}"))?;
    if task.id.trim().is_empty() {
        task.id = fallback_task_id.to_string();
    }
    if task.context_id.trim().is_empty() {
        task.context_id = fallback_context_id.to_string();
    }
    if unwrapped.get("status").is_none() {
        if let Some(flat_state) = unwrapped.get("state").and_then(Value::as_str) {
            task.status.state = TaskState::parse(flat_state);
        }
    }
    Ok(task)
}

fn extract_hop_depth(metadata: Option<&Value>) -> u32 {
    metadata
        .and_then(|m| m.get("wiseHopDepth"))
        .and_then(Value::as_u64)
        .unwrap_or(1) as u32
}

fn is_retryable_http_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 408 | 429 | 502 | 503 | 504)
}

fn is_idempotent_rpc_method(method: &str) -> bool {
    matches!(
        method,
        "tasks/get"
            | "tasks/list"
            | "tasks/cancel"
            | "tasks/pushNotificationConfig/get"
            | "tasks/pushNotificationConfig/list"
            | "tasks/pushNotificationConfig/delete"
            | "agent/getAuthenticatedExtendedCard"
    )
}

async fn post_json_rpc(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    method: &str,
    params: Value,
    hop_depth: Option<u32>,
) -> Result<Value, String> {
    let client = shared_http_client(Some(endpoint_url))?;
    let headers = build_auth_headers(auth, hop_depth)?;
    let req_body = JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(uuid::Uuid::new_v4().to_string())),
        method: method.into(),
        params,
    };
    let retry_delays_ms: [u64; 3] = [0, 200, 600];
    let idempotent = is_idempotent_rpc_method(method);
    let mut last_err = String::new();

    for (attempt, delay_ms) in retry_delays_ms.iter().enumerate() {
        if *delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(*delay_ms)).await;
        }
        let resp = match client
            .post(endpoint_url)
            .timeout(Duration::from_secs(RPC_TIMEOUT_SECS))
            .headers(headers.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "application/json")
            .json(&req_body)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("A2A 请求失败 ({method}): {e}");
                let can_retry = e.is_connect() || (idempotent && (e.is_timeout() || e.is_request()));
                if can_retry && attempt + 1 < retry_delays_ms.len() {
                    continue;
                }
                return Err(last_err);
            }
        };

        let status = resp.status();
        let text = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                last_err = format!("读取 A2A 响应失败：{e}");
                if idempotent && attempt + 1 < retry_delays_ms.len() {
                    continue;
                }
                return Err(last_err);
            }
        };

        if !status.is_success() {
            if is_retryable_http_status(status) && idempotent && attempt + 1 < retry_delays_ms.len() {
                last_err = format!("A2A HTTP 错误 {}", status.as_u16());
                continue;
            }
            if let Ok(rpc_err) = serde_json::from_str::<JsonRpcResponse>(&text) {
                if let Some(err) = rpc_err.error {
                    return Err(format!("A2A 错误 [{}]: {}", err.code, err.message));
                }
            }
            return Err(format!(
                "A2A HTTP 错误 {}：{}",
                status.as_u16(),
                text.chars().take(400).collect::<String>()
            ));
        }

        let rpc: JsonRpcResponse = serde_json::from_str(&text)
            .map_err(|e| format!("解析 A2A JSON-RPC 响应失败：{e}"))?;
        if let Some(err) = rpc.error {
            return Err(format!("A2A 错误 [{}]: {}", err.code, err.message));
        }
        return rpc
            .result
            .ok_or_else(|| "A2A JSON-RPC 响应缺少 result 字段".into());
    }

    Err(last_err)
}

/// Sends a standard A2A `message/send` JSON-RPC 2.0 request with rich parts.
pub async fn send_parts(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    parts: Vec<Part>,
    context_id: Option<&str>,
    task_id: Option<&str>,
    blocking: bool,
    push_notification_config: Option<PushNotificationConfig>,
    metadata: Option<Value>,
) -> Result<A2aSendOutcome, String> {
    let ctx = context_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("ctx-{}", uuid::Uuid::new_v4().simple()));
    let tid = task_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let fallback_task_id = tid
        .clone()
        .unwrap_or_else(|| format!("task-{}", uuid::Uuid::new_v4().simple()));
    let hop = extract_hop_depth(metadata.as_ref());

    let msg = Message::user_parts(parts, Some(ctx.clone()), tid);
    let params = MessageSendParams {
        message: msg.clone(),
        configuration: Some(MessageSendConfiguration {
            accepted_output_modes: vec!["text/plain".into(), "application/json".into()],
            history_length: Some(20),
            blocking: Some(blocking),
            push_notification_config,
        }),
        metadata,
    };
    let result = post_json_rpc(
        endpoint_url,
        auth,
        "message/send",
        serde_json::to_value(&params).map_err(|e| e.to_string())?,
        Some(hop),
    )
    .await?;

    let task = normalize_rpc_result_to_task(result, &fallback_task_id, &ctx, Some(&msg))?;
    let response_text = extract_text_from_task(&task);
    Ok(A2aSendOutcome {
        task,
        response_text,
    })
}

/// Convenience wrapper for sending plain text via `message/send`.
pub async fn send_message(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    text: &str,
    context_id: Option<&str>,
    task_id: Option<&str>,
    blocking: bool,
    metadata: Option<Value>,
) -> Result<A2aSendOutcome, String> {
    send_parts(
        endpoint_url,
        auth,
        vec![Part::text(text.to_string())],
        context_id,
        task_id,
        blocking,
        None,
        metadata,
    )
    .await
}

/// Streams a standard A2A `message/stream` JSON-RPC 2.0 request over SSE with rich parts.
pub async fn stream_parts<F>(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    parts: Vec<Part>,
    context_id: Option<&str>,
    task_id: Option<&str>,
    push_notification_config: Option<PushNotificationConfig>,
    metadata: Option<Value>,
    mut on_chunk: F,
) -> Result<A2aSendOutcome, String>
where
    F: FnMut(A2aStreamChunk),
{
    let ctx = context_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("ctx-{}", uuid::Uuid::new_v4().simple()));
    let tid = task_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let fallback_task_id = tid
        .clone()
        .unwrap_or_else(|| format!("task-{}", uuid::Uuid::new_v4().simple()));
    let hop = extract_hop_depth(metadata.as_ref());

    let msg = Message::user_parts(parts, Some(ctx.clone()), tid);
    let params = MessageSendParams {
        message: msg.clone(),
        configuration: Some(MessageSendConfiguration {
            accepted_output_modes: vec!["text/plain".into(), "application/json".into()],
            history_length: Some(20),
            blocking: Some(false),
            push_notification_config,
        }),
        metadata,
    };

    let client = shared_http_client(Some(endpoint_url))?;
    let headers = build_auth_headers(auth, Some(hop))?;
    let req_body = JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: Some(json!(uuid::Uuid::new_v4().to_string())),
        method: "message/stream".into(),
        params: serde_json::to_value(&params).map_err(|e| e.to_string())?,
    };

    let connect_retry_delays_ms: [u64; 3] = [0, 200, 600];
    let mut resp_opt = None;
    let mut last_connect_err = String::new();
    for (attempt, delay_ms) in connect_retry_delays_ms.iter().enumerate() {
        if *delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(*delay_ms)).await;
        }
        match client
            .post(endpoint_url)
            .timeout(Duration::from_secs(STREAM_TIMEOUT_SECS))
            .headers(headers.clone())
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT, "text/event-stream, application/json")
            .json(&req_body)
            .send()
            .await
        {
            Ok(r) => {
                resp_opt = Some(r);
                break;
            }
            Err(e) => {
                last_connect_err = format!("A2A 流式请求失败：{e}");
                if e.is_connect() && attempt + 1 < connect_retry_delays_ms.len() {
                    continue;
                }
                return Err(last_connect_err);
            }
        }
    }
    let resp = resp_opt.ok_or(last_connect_err)?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "A2A 流式 HTTP 错误 {}：{}",
            status.as_u16(),
            body.chars().take(400).collect::<String>()
        ));
    }

    if !content_type.contains("text/event-stream") {
        let body = resp
            .text()
            .await
            .map_err(|e| format!("读取 A2A 响应失败：{e}"))?;
        let rpc: JsonRpcResponse = serde_json::from_str(&body)
            .map_err(|e| format!("解析 A2A JSON-RPC 响应失败：{e}"))?;
        if let Some(err) = rpc.error {
            return Err(format!("A2A 错误 [{}]: {}", err.code, err.message));
        }
        let result = rpc
            .result
            .ok_or_else(|| "A2A 响应缺少 result 字段".to_string())?;
        let task = normalize_rpc_result_to_task(result, &fallback_task_id, &ctx, Some(&msg))?;
        let response_text = extract_text_from_task(&task);
        on_chunk(A2aStreamChunk {
            event_type: "status-update".into(),
            task_id: task.id.clone(),
            context_id: task.context_id.clone(),
            state: Some(task.status.state),
            text_delta: (!response_text.is_empty()).then(|| response_text.clone()),
            is_final: task.status.state.is_terminal(),
            raw: serde_json::to_value(&task).unwrap_or(Value::Null),
        });
        return Ok(A2aSendOutcome {
            task,
            response_text,
        });
    }

    let initial_fallback_id = fallback_task_id.clone();
    let mut accumulated_task = Task {
        kind: "task".into(),
        id: fallback_task_id,
        context_id: ctx,
        status: TaskStatus::now(TaskState::Working, None),
        artifacts: Vec::new(),
        history: vec![msg],
        metadata: None,
    };
    let mut streamed_text = String::new();
    let mut raw_buffer: Vec<u8> = Vec::new();
    let mut byte_stream = resp.bytes_stream();

    loop {
        let next_chunk = tokio::time::timeout(
            Duration::from_secs(STREAM_IDLE_TIMEOUT_SECS),
            byte_stream.next(),
        )
        .await;
        let bytes = match next_chunk {
            Ok(Some(Ok(b))) => b,
            Ok(None) => break,
            Ok(Some(Err(e))) => {
                let stream_err = format!("读取 SSE 流失败：{e}");
                if accumulated_task.id != initial_fallback_id
                    && !accumulated_task.status.state.is_terminal()
                {
                    if let Ok(recovered) = get_task(endpoint_url, auth, &accumulated_task.id, Some(20)).await {
                        return Ok(recovered);
                    }
                }
                return Err(stream_err);
            }
            Err(_) => {
                let stream_err = format!("A2A SSE 流空闲超时（超过 {STREAM_IDLE_TIMEOUT_SECS}s 无数据）");
                if accumulated_task.id != initial_fallback_id
                    && !accumulated_task.status.state.is_terminal()
                {
                    if let Ok(recovered) = get_task(endpoint_url, auth, &accumulated_task.id, Some(20)).await {
                        return Ok(recovered);
                    }
                }
                return Err(stream_err);
            }
        };
        if raw_buffer.len().saturating_add(bytes.len()) > MAX_SSE_FRAME_BYTES {
            return Err("A2A SSE 单帧缓冲超过 16MB 安全上限，已中止连接".into());
        }
        raw_buffer.extend_from_slice(&bytes);
        let mut consumed = 0usize;
        while let Some((rel_pos, sep_len)) = find_sse_frame_boundary(&raw_buffer[consumed..]) {
            let frame_end = consumed + rel_pos;
            let data_payload = {
                let frame = String::from_utf8_lossy(&raw_buffer[consumed..frame_end]);
                parse_sse_frame_data(&frame)
            };
            consumed = frame_end + sep_len;
            if let Some(data_payload) = data_payload {
                apply_sse_payload(
                    &data_payload,
                    &mut accumulated_task,
                    &mut streamed_text,
                    &mut on_chunk,
                )?;
            }
        }
        if consumed > 0 {
            if consumed == raw_buffer.len() {
                raw_buffer.clear();
                if raw_buffer.capacity() > 64 * 1024 {
                    raw_buffer.shrink_to(16 * 1024);
                }
            } else {
                raw_buffer.drain(..consumed);
            }
        }
    }
    if !raw_buffer.is_empty() {
        let trailing = String::from_utf8_lossy(&raw_buffer);
        if !trailing.trim().is_empty() {
            if let Some(data_payload) = parse_sse_frame_data(&trailing) {
                apply_sse_payload(
                    &data_payload,
                    &mut accumulated_task,
                    &mut streamed_text,
                    &mut on_chunk,
                )?;
            }
        }
    }

    let extracted = extract_text_from_task(&accumulated_task);
    let response_text = if !extracted.trim().is_empty() {
        extracted
    } else {
        streamed_text.trim().to_string()
    };
    if !response_text.is_empty()
        && !accumulated_task
            .history
            .iter()
            .any(|m| m.role == Role::Agent)
    {
        accumulated_task.history.push(Message::agent_text(
            response_text.clone(),
            Some(accumulated_task.context_id.clone()),
            Some(accumulated_task.id.clone()),
        ));
    }

    Ok(A2aSendOutcome {
        task: accumulated_task,
        response_text,
    })
}

/// Convenience wrapper for streaming plain text via `message/stream`.
pub async fn stream_message<F>(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    text: &str,
    context_id: Option<&str>,
    task_id: Option<&str>,
    metadata: Option<Value>,
    on_chunk: F,
) -> Result<A2aSendOutcome, String>
where
    F: FnMut(A2aStreamChunk),
{
    stream_parts(
        endpoint_url,
        auth,
        vec![Part::text(text.to_string())],
        context_id,
        task_id,
        None,
        metadata,
        on_chunk,
    )
    .await
}

fn find_sse_frame_boundary(buf: &[u8]) -> Option<(usize, usize)> {
    let mut offset = 0usize;
    while let Some(rel) = memchr::memchr(b'\n', &buf[offset..]) {
        let pos = offset + rel;
        if pos + 1 < buf.len() && buf[pos + 1] == b'\n' {
            return Some((pos, 2));
        }
        if pos > 0
            && buf[pos - 1] == b'\r'
            && pos + 2 < buf.len()
            && buf[pos + 1] == b'\r'
            && buf[pos + 2] == b'\n'
        {
            return Some((pos - 1, 4));
        }
        offset = pos + 1;
    }
    None
}

fn parse_sse_frame_data(frame: &str) -> Option<String> {
    let mut data_lines = Vec::new();
    for line in frame.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }
    if data_lines.is_empty() {
        return None;
    }
    let joined = data_lines.join("\n");
    if joined.trim().is_empty() || joined.trim() == "[DONE]" {
        return None;
    }
    Some(joined)
}

fn apply_sse_payload<F>(
    raw_json: &str,
    task: &mut Task,
    streamed_text: &mut String,
    on_chunk: &mut F,
) -> Result<(), String>
where
    F: FnMut(A2aStreamChunk),
{
    let val: Value = match serde_json::from_str(raw_json) {
        Ok(v) => v,
        Err(_) => return Ok(()),
    };
    let event_val = if val.get("jsonrpc").is_some() {
        if let Some(err) = val.get("error") {
            let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("A2A stream error");
            return Err(format!("A2A 流式错误 [{code}]: {msg}"));
        }
        match val.get("result") {
            Some(r) => r.clone(),
            None => return Ok(()),
        }
    } else {
        val
    };

    let kind = event_val.get("kind").and_then(Value::as_str).unwrap_or("");

    if kind == "status-update"
        || (event_val.get("status").is_some() && event_val.get("taskId").is_some())
    {
        if let Ok(ev) = serde_json::from_value::<TaskStatusUpdateEvent>(event_val.clone()) {
            if !ev.task_id.trim().is_empty() {
                task.id = ev.task_id.clone();
            }
            if !ev.context_id.trim().is_empty() {
                task.context_id = ev.context_id.clone();
            }
            let delta = ev
                .status
                .message
                .as_ref()
                .map(|m| extract_text_from_parts(&m.parts))
                .filter(|s| !s.trim().is_empty());
            if let Some(ref d) = delta {
                if !streamed_text.is_empty() {
                    streamed_text.push('\n');
                }
                streamed_text.push_str(d);
            }
            task.status = ev.status.clone();
            on_chunk(A2aStreamChunk {
                event_type: "status-update".into(),
                task_id: task.id.clone(),
                context_id: task.context_id.clone(),
                state: Some(ev.status.state),
                text_delta: delta,
                is_final: ev.is_final || ev.status.state.is_terminal(),
                raw: event_val,
            });
            return Ok(());
        }
    }

    if kind == "artifact-update" || event_val.get("artifact").is_some() {
        if let Ok(ev) = serde_json::from_value::<TaskArtifactUpdateEvent>(event_val.clone()) {
            if !ev.task_id.trim().is_empty() {
                task.id = ev.task_id.clone();
            }
            if !ev.context_id.trim().is_empty() {
                task.context_id = ev.context_id.clone();
            }
            let delta = extract_text_from_parts(&ev.artifact.parts);
            if !delta.is_empty() {
                if ev.append.unwrap_or(false) {
                    streamed_text.push_str(&delta);
                } else {
                    if !streamed_text.is_empty() {
                        streamed_text.push('\n');
                    }
                    streamed_text.push_str(&delta);
                }
            }
            if let Some(existing) = task
                .artifacts
                .iter_mut()
                .find(|a| a.artifact_id == ev.artifact.artifact_id)
            {
                if ev.append.unwrap_or(false) {
                    existing.parts.extend(ev.artifact.parts.clone());
                } else {
                    *existing = ev.artifact.clone();
                }
            } else {
                task.artifacts.push(ev.artifact.clone());
            }
            on_chunk(A2aStreamChunk {
                event_type: "artifact-update".into(),
                task_id: task.id.clone(),
                context_id: task.context_id.clone(),
                state: Some(task.status.state),
                text_delta: (!delta.is_empty()).then_some(delta),
                is_final: false,
                raw: event_val,
            });
            return Ok(());
        }
    }

    if let Ok(snapshot) =
        normalize_rpc_result_to_task(event_val.clone(), &task.id, &task.context_id, None)
    {
        let delta = extract_text_from_task(&snapshot);
        *task = snapshot;
        on_chunk(A2aStreamChunk {
            event_type: if kind.is_empty() { "task" } else { kind }.into(),
            task_id: task.id.clone(),
            context_id: task.context_id.clone(),
            state: Some(task.status.state),
            text_delta: (!delta.is_empty()).then_some(delta),
            is_final: task.status.state.is_terminal(),
            raw: event_val,
        });
    }
    Ok(())
}

/// Calls standard A2A `tasks/get`.
pub async fn get_task(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    remote_task_id: &str,
    history_length: Option<u32>,
) -> Result<A2aSendOutcome, String> {
    let params = TaskQueryParams {
        id: remote_task_id.to_string(),
        history_length,
        metadata: None,
    };
    let result = post_json_rpc(
        endpoint_url,
        auth,
        "tasks/get",
        serde_json::to_value(&params).map_err(|e| e.to_string())?,
        None,
    )
    .await?;
    let task = normalize_rpc_result_to_task(result, remote_task_id, "", None)?;
    let response_text = extract_text_from_task(&task);
    Ok(A2aSendOutcome {
        task,
        response_text,
    })
}

/// Calls standard A2A `tasks/list`.
pub async fn list_remote_tasks(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    params: &TaskListParams,
) -> Result<TaskListResult, String> {
    let result = post_json_rpc(
        endpoint_url,
        auth,
        "tasks/list",
        serde_json::to_value(params).map_err(|e| e.to_string())?,
        None,
    )
    .await?;
    serde_json::from_value(result).map_err(|e| format!("解析 tasks/list 响应失败：{e}"))
}

/// Calls standard A2A `tasks/cancel`.
pub async fn cancel_task(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    remote_task_id: &str,
) -> Result<A2aSendOutcome, String> {
    let params = json!({ "id": remote_task_id });
    let result = post_json_rpc(endpoint_url, auth, "tasks/cancel", params, None).await?;
    let task = normalize_rpc_result_to_task(result, remote_task_id, "", None)?;
    let response_text = extract_text_from_task(&task);
    Ok(A2aSendOutcome {
        task,
        response_text,
    })
}

/// Calls standard A2A `tasks/pushNotificationConfig/set`.
pub async fn set_remote_push_notification_config(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    config: &TaskPushNotificationConfig,
) -> Result<TaskPushNotificationConfig, String> {
    let result = post_json_rpc(
        endpoint_url,
        auth,
        "tasks/pushNotificationConfig/set",
        serde_json::to_value(config).map_err(|e| e.to_string())?,
        None,
    )
    .await?;
    serde_json::from_value(result)
        .map_err(|e| format!("解析 pushNotificationConfig/set 响应失败：{e}"))
}

/// Calls standard A2A `tasks/pushNotificationConfig/get`.
pub async fn get_remote_push_notification_config(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    task_id: &str,
    config_id: Option<&str>,
) -> Result<TaskPushNotificationConfig, String> {
    let params = GetPushNotificationConfigParams {
        id: task_id.to_string(),
        push_notification_config_id: config_id.map(str::to_string),
    };
    let result = post_json_rpc(
        endpoint_url,
        auth,
        "tasks/pushNotificationConfig/get",
        serde_json::to_value(&params).map_err(|e| e.to_string())?,
        None,
    )
    .await?;
    serde_json::from_value(result)
        .map_err(|e| format!("解析 pushNotificationConfig/get 响应失败：{e}"))
}

/// Calls standard A2A `tasks/pushNotificationConfig/delete`.
pub async fn delete_remote_push_notification_config(
    endpoint_url: &str,
    auth: &A2aAuthConfig,
    task_id: &str,
    config_id: &str,
) -> Result<(), String> {
    let params = DeletePushNotificationConfigParams {
        id: task_id.to_string(),
        push_notification_config_id: config_id.to_string(),
    };
    let _ = post_json_rpc(
        endpoint_url,
        auth,
        "tasks/pushNotificationConfig/delete",
        serde_json::to_value(&params).map_err(|e| e.to_string())?,
        None,
    )
    .await?;
    Ok(())
}

/// Delivers a standard A2A Push Notification HTTP POST to a registered callback webhook URL
/// with bounded exponential-backoff retries on transient network or 5xx/429 failures.
pub async fn deliver_push_notification_webhook(
    cfg: &A2aPushNotificationRecord,
    task: &Task,
) -> Result<(), String> {
    let client = shared_http_client(Some(&cfg.url))?;
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        HeaderName::from_static(A2A_VERSION_HEADER),
        HeaderValue::from_static(A2A_PROTOCOL_VERSION),
    );
    if !cfg.token.trim().is_empty() {
        if let Ok(hv) = HeaderValue::from_str(cfg.token.trim()) {
            headers.insert(HeaderName::from_static("x-a2a-notification-token"), hv);
        }
    }
    if !cfg.auth_credentials.trim().is_empty() {
        let is_bearer = cfg.auth_schemes.is_empty()
            || cfg
                .auth_schemes
                .iter()
                .any(|s| s.eq_ignore_ascii_case("bearer"));
        let raw_cred = cfg.auth_credentials.trim();
        let auth_val = if is_bearer && !raw_cred.starts_with("Bearer ") {
            format!("Bearer {raw_cred}")
        } else {
            raw_cred.to_string()
        };
        if let Ok(hv) = HeaderValue::from_str(&auth_val) {
            headers.insert(AUTHORIZATION, hv);
        }
    }

    let retry_delays_ms: [u64; 3] = [0, 400, 1200];
    let mut last_err = String::new();
    for (attempt, delay_ms) in retry_delays_ms.iter().enumerate() {
        if *delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(*delay_ms)).await;
        }
        match client
            .post(&cfg.url)
            .timeout(Duration::from_secs(WEBHOOK_TIMEOUT_SECS))
            .headers(headers.clone())
            .json(task)
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status();
                if status.is_success() {
                    return Ok(());
                }
                last_err = format!("Webhook 返回 HTTP {}", status.as_u16());
                if (is_retryable_http_status(status) || status.is_server_error())
                    && attempt + 1 < retry_delays_ms.len()
                {
                    continue;
                }
                return Err(last_err);
            }
            Err(e) => {
                last_err = format!("Webhook 请求失败：{e}");
                if attempt + 1 < retry_delays_ms.len() {
                    continue;
                }
                return Err(last_err);
            }
        }
    }
    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_sse_frame_boundary_picks_earliest_delimiter() {
        let mixed = b"data: {\"a\":1}\r\n\r\ndata: {\"b\":2}\n\n";
        let (pos, sep_len) = find_sse_frame_boundary(mixed).expect("should find CRLF boundary first");
        assert_eq!(pos, "data: {\"a\":1}".len());
        assert_eq!(sep_len, 4);

        let lf_first = b"data: hello\n\ndata: world\r\n\r\n";
        let (pos2, sep_len2) = find_sse_frame_boundary(lf_first).expect("should find LF boundary first");
        assert_eq!(pos2, "data: hello".len());
        assert_eq!(sep_len2, 2);
    }

    #[test]
    fn sse_byte_buffer_preserves_split_multibyte_utf8() {
        let full = "data: {\"text\":\"中文流式回复测试\"}\n\n".as_bytes();
        // Split right in the middle of a 3-byte Chinese UTF-8 character.
        let split_at = 18;
        let mut raw_buf = Vec::new();
        raw_buf.extend_from_slice(&full[..split_at]);
        assert!(find_sse_frame_boundary(&raw_buf).is_none());

        raw_buf.extend_from_slice(&full[split_at..]);
        let (pos, sep_len) = find_sse_frame_boundary(&raw_buf).expect("complete frame");
        let frame_bytes: Vec<u8> = raw_buf.drain(..pos).collect();
        raw_buf.drain(..sep_len);
        let decoded = String::from_utf8(frame_bytes).expect("valid utf-8 without replacement chars");
        assert!(decoded.contains("中文流式回复测试"));
    }
}
