//! Agent2Agent (A2A) 协议核心数据结构与编解码（兼容 A2A v0.3.x 与 v1.0 约定）。
//!
//! 覆盖：
//! - Agent Card（`/.well-known/agent-card.json` 与 `/.well-known/agent.json`）与 `AgentExtension`
//! - JSON-RPC 2.0 与 HTTP+JSON REST 双传输绑定
//! - Task / TaskStatus / TaskState / Message / Part (`text`/`data`/`file`) / Artifact
//! - `tasks/list` 分页过滤与 `pushNotificationConfig` 异步推送配置
//! - SSE 流式事件（`TaskStatusUpdateEvent` / `TaskArtifactUpdateEvent`）

use std::collections::BTreeMap;

use chrono::Utc;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Value};

pub const A2A_PROTOCOL_VERSION: &str = "0.3.0";
pub const A2A_CARD_WELL_KNOWN_PATH: &str = "/.well-known/agent-card.json";
pub const A2A_CARD_LEGACY_PATH: &str = "/.well-known/agent.json";
pub const A2A_HOP_HEADER: &str = "x-wise-a2a-hop";
pub const A2A_VERSION_HEADER: &str = "a2a-version";
pub const MAX_A2A_HOP_DEPTH: u32 = 8;

// ── Standard JSON-RPC 2.0 & A2A error codes ──

pub const ERR_PARSE_ERROR: i64 = -32700;
pub const ERR_INVALID_REQUEST: i64 = -32600;
pub const ERR_METHOD_NOT_FOUND: i64 = -32601;
pub const ERR_INVALID_PARAMS: i64 = -32602;
pub const ERR_INTERNAL_ERROR: i64 = -32603;
pub const ERR_TASK_NOT_FOUND: i64 = -32001;
pub const ERR_TASK_NOT_CANCELABLE: i64 = -32002;
pub const ERR_PUSH_NOT_SUPPORTED: i64 = -32003;
pub const ERR_UNSUPPORTED_OPERATION: i64 = -32004;
pub const ERR_CONTENT_TYPE_NOT_SUPPORTED: i64 = -32005;
pub const ERR_HOP_LIMIT_EXCEEDED: i64 = -32010;

// ── Agent Card & Extensions ──

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentProvider {
    pub organization: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentExtension {
    pub uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentCapabilities {
    pub streaming: bool,
    pub push_notifications: bool,
    pub state_transition_history: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<AgentExtension>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentInterface {
    pub url: String,
    /// e.g. "JSONRPC" / "HTTP+JSON" / "GRPC"
    #[serde(alias = "protocolBinding")]
    pub transport: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentSkill {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub examples: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub input_modes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_modes: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentCard {
    #[serde(default = "default_protocol_version")]
    pub protocol_version: String,
    pub name: String,
    pub description: String,
    /// Primary JSON-RPC endpoint URL (A2A v0.3).
    #[serde(default)]
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_transport: Option<String>,
    /// Forward-compatible transport interfaces (A2A v0.3.x / v1.0).
    #[serde(
        default,
        alias = "additionalInterfaces",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub supported_interfaces: Vec<AgentInterface>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<AgentProvider>,
    #[serde(default = "default_agent_version")]
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub documentation_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
    #[serde(default)]
    pub capabilities: AgentCapabilities,
    #[serde(default = "default_modes")]
    pub default_input_modes: Vec<String>,
    #[serde(default = "default_modes")]
    pub default_output_modes: Vec<String>,
    #[serde(default)]
    pub skills: Vec<AgentSkill>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub security_schemes: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub security: Vec<BTreeMap<String, Vec<String>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_authenticated_extended_card: Option<bool>,
}

fn default_protocol_version() -> String {
    A2A_PROTOCOL_VERSION.to_string()
}

fn default_agent_version() -> String {
    "1.0.0".to_string()
}

fn default_modes() -> Vec<String> {
    vec![
        "text/plain".to_string(),
        "application/json".to_string(),
        "application/octet-stream".to_string(),
    ]
}

// ── Push Notification Configs ──

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PushNotificationAuthenticationInfo {
    #[serde(default)]
    pub schemes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credentials: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PushNotificationConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authentication: Option<PushNotificationAuthenticationInfo>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskPushNotificationConfig {
    pub task_id: String,
    pub push_notification_config: PushNotificationConfig,
}

// ── Task State & Role ──

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TaskState {
    #[default]
    Submitted,
    Working,
    InputRequired,
    Completed,
    Canceled,
    Failed,
    Rejected,
    AuthRequired,
    Unknown,
}

impl TaskState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Submitted => "submitted",
            Self::Working => "working",
            Self::InputRequired => "input-required",
            Self::Completed => "completed",
            Self::Canceled => "canceled",
            Self::Failed => "failed",
            Self::Rejected => "rejected",
            Self::AuthRequired => "auth-required",
            Self::Unknown => "unknown",
        }
    }

    pub fn parse(raw: &str) -> Self {
        let normalized = raw.trim().to_ascii_lowercase().replace('_', "-");
        let stripped = normalized
            .strip_prefix("task-state-")
            .unwrap_or(&normalized);
        match stripped {
            "submitted" | "queued" | "pending" => Self::Submitted,
            "working" | "running" | "in-progress" => Self::Working,
            "input-required" | "needs-input" | "blocked" => Self::InputRequired,
            "completed" | "succeeded" | "done" => Self::Completed,
            "canceled" | "cancelled" => Self::Canceled,
            "failed" | "error" => Self::Failed,
            "rejected" => Self::Rejected,
            "auth-required" => Self::AuthRequired,
            _ => Self::Unknown,
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Canceled | Self::Failed | Self::Rejected
        )
    }
}

impl Serialize for TaskState {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for TaskState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::parse(&raw))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Role {
    #[default]
    User,
    Agent,
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Agent => "agent",
        }
    }

    pub fn parse(raw: &str) -> Self {
        let normalized = raw.trim().to_ascii_lowercase();
        let stripped = normalized.strip_prefix("role_").unwrap_or(&normalized);
        match stripped {
            "agent" | "assistant" | "model" => Self::Agent,
            _ => Self::User,
        }
    }
}

impl Serialize for Role {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for Role {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::parse(&raw))
    }
}

// ── Parts, Messages, Artifacts, Tasks ──

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FileContent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
}

/// A2A Part supporting v0.3 (`kind: "text"`), v0.2 (`type: "text"`), and v1.0 untagged `{ text: "..." }`.
#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Text {
        text: String,
        metadata: Option<Value>,
    },
    Data {
        data: Value,
        metadata: Option<Value>,
    },
    File {
        file: FileContent,
        metadata: Option<Value>,
    },
}

impl Part {
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text {
            text: text.into(),
            metadata: None,
        }
    }

    pub fn data(data: Value) -> Self {
        Self::Data {
            data,
            metadata: None,
        }
    }

    pub fn file(file: FileContent) -> Self {
        Self::File {
            file,
            metadata: None,
        }
    }
}

impl Serialize for Part {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Text { text, metadata } => {
                let mut obj = serde_json::Map::new();
                obj.insert("kind".into(), json!("text"));
                obj.insert("text".into(), json!(text));
                if let Some(m) = metadata {
                    obj.insert("metadata".into(), m.clone());
                }
                Value::Object(obj).serialize(serializer)
            }
            Self::Data { data, metadata } => {
                let mut obj = serde_json::Map::new();
                obj.insert("kind".into(), json!("data"));
                obj.insert("data".into(), data.clone());
                if let Some(m) = metadata {
                    obj.insert("metadata".into(), m.clone());
                }
                Value::Object(obj).serialize(serializer)
            }
            Self::File { file, metadata } => {
                let mut obj = serde_json::Map::new();
                obj.insert("kind".into(), json!("file"));
                obj.insert(
                    "file".into(),
                    serde_json::to_value(file).unwrap_or(Value::Null),
                );
                if let Some(m) = metadata {
                    obj.insert("metadata".into(), m.clone());
                }
                Value::Object(obj).serialize(serializer)
            }
        }
    }
}

impl<'de> Deserialize<'de> for Part {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        let metadata = value.get("metadata").cloned();
        let tag = value
            .get("kind")
            .or_else(|| value.get("type"))
            .and_then(Value::as_str)
            .map(|s| s.to_ascii_lowercase());

        match tag.as_deref() {
            Some("text") => Ok(Self::Text {
                text: value
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                metadata,
            }),
            Some("data") => Ok(Self::Data {
                data: value.get("data").cloned().unwrap_or(Value::Null),
                metadata,
            }),
            Some("file") => {
                let file = value
                    .get("file")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok())
                    .unwrap_or_default();
                Ok(Self::File { file, metadata })
            }
            _ => {
                if let Some(text) = value.get("text").and_then(Value::as_str) {
                    Ok(Self::Text {
                        text: text.to_string(),
                        metadata,
                    })
                } else if let Some(data) = value.get("data") {
                    Ok(Self::Data {
                        data: data.clone(),
                        metadata,
                    })
                } else if let Some(file_val) = value.get("file") {
                    let file = serde_json::from_value(file_val.clone()).unwrap_or_default();
                    Ok(Self::File { file, metadata })
                } else {
                    Ok(Self::Data {
                        data: value,
                        metadata: None,
                    })
                }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    #[serde(default = "default_message_kind")]
    pub kind: String,
    #[serde(default = "new_message_id")]
    pub message_id: String,
    pub role: Role,
    #[serde(default)]
    pub parts: Vec<Part>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

fn default_message_kind() -> String {
    "message".to_string()
}

fn new_message_id() -> String {
    format!("msg-{}", uuid::Uuid::new_v4())
}

impl Message {
    pub fn user_parts(
        parts: Vec<Part>,
        context_id: Option<String>,
        task_id: Option<String>,
    ) -> Self {
        Self {
            kind: "message".into(),
            message_id: new_message_id(),
            role: Role::User,
            parts,
            context_id,
            task_id,
            metadata: None,
        }
    }

    pub fn user_text(
        text: impl Into<String>,
        context_id: Option<String>,
        task_id: Option<String>,
    ) -> Self {
        Self::user_parts(vec![Part::text(text)], context_id, task_id)
    }

    pub fn agent_text(
        text: impl Into<String>,
        context_id: Option<String>,
        task_id: Option<String>,
    ) -> Self {
        Self {
            kind: "message".into(),
            message_id: new_message_id(),
            role: Role::Agent,
            parts: vec![Part::text(text)],
            context_id,
            task_id,
            metadata: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Artifact {
    #[serde(default = "new_artifact_id")]
    pub artifact_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub parts: Vec<Part>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

fn new_artifact_id() -> String {
    format!("art-{}", uuid::Uuid::new_v4())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskStatus {
    pub state: TaskState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
}

impl TaskStatus {
    pub fn now(state: TaskState, message: Option<Message>) -> Self {
        Self {
            state,
            message,
            timestamp: Some(Utc::now().to_rfc3339()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    #[serde(default = "default_task_kind")]
    pub kind: String,
    pub id: String,
    #[serde(default)]
    pub context_id: String,
    #[serde(default)]
    pub status: TaskStatus,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<Artifact>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

fn default_task_kind() -> String {
    "task".to_string()
}

// ── Streaming Events ──

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskStatusUpdateEvent {
    #[serde(default = "default_status_update_kind")]
    pub kind: String,
    pub task_id: String,
    #[serde(default)]
    pub context_id: String,
    pub status: TaskStatus,
    #[serde(rename = "final", default)]
    pub is_final: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

fn default_status_update_kind() -> String {
    "status-update".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskArtifactUpdateEvent {
    #[serde(default = "default_artifact_update_kind")]
    pub kind: String,
    pub task_id: String,
    #[serde(default)]
    pub context_id: String,
    pub artifact: Artifact,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub append: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_chunk: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

fn default_artifact_update_kind() -> String {
    "artifact-update".to_string()
}

// ── JSON-RPC 2.0 Envelopes & Params ──

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

impl JsonRpcResponse {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, code: i64, message: impl Into<String>, data: Option<Value>) -> Self {
        Self {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data,
            }),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MessageSendConfiguration {
    #[serde(default)]
    pub accepted_output_modes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub push_notification_config: Option<PushNotificationConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSendParams {
    pub message: Message,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configuration: Option<MessageSendConfiguration>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskQueryParams {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_artifacts: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskListResult {
    pub tasks: Vec<Task>,
    #[serde(default)]
    pub next_page_token: String,
    pub page_size: u32,
    pub total_size: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GetPushNotificationConfigParams {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub push_notification_config_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeletePushNotificationConfigParams {
    pub id: String,
    pub push_notification_config_id: String,
}

// ── Helpers ──

pub fn extract_text_from_parts(parts: &[Part]) -> String {
    let mut chunks = Vec::new();
    for part in parts {
        match part {
            Part::Text { text, .. } => {
                if !text.trim().is_empty() {
                    chunks.push(text.clone());
                }
            }
            Part::Data { data, .. } => {
                if !data.is_null() {
                    if let Ok(s) = serde_json::to_string_pretty(data) {
                        chunks.push(s);
                    }
                }
            }
            Part::File { file, .. } => {
                let label = file
                    .name
                    .as_deref()
                    .or(file.uri.as_deref())
                    .unwrap_or("attachment");
                chunks.push(format!("[file: {label}]"));
            }
        }
    }
    chunks.join("\n")
}

pub fn extract_text_from_task(task: &Task) -> String {
    let mut artifact_texts = Vec::new();
    for artifact in &task.artifacts {
        let t = extract_text_from_parts(&artifact.parts);
        if !t.trim().is_empty() {
            artifact_texts.push(t);
        }
    }
    if !artifact_texts.is_empty() {
        return artifact_texts.join("\n\n");
    }
    if let Some(msg) = &task.status.message {
        let t = extract_text_from_parts(&msg.parts);
        if !t.trim().is_empty() {
            return t;
        }
    }
    for msg in task.history.iter().rev() {
        if msg.role == Role::Agent {
            let t = extract_text_from_parts(&msg.parts);
            if !t.trim().is_empty() {
                return t;
            }
        }
    }
    String::new()
}

/// Normalizes a user-supplied URL and generates candidate well-known Agent Card discovery URLs.
pub fn candidate_card_urls(raw_url: &str) -> Result<Vec<String>, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("URL 不能为空".into());
    }
    let with_scheme = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = reqwest::Url::parse(&with_scheme).map_err(|e| format!("URL 格式无效：{e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 http:// 或 https:// 协议".into());
    }
    let clean = with_scheme.trim_end_matches('/').to_string();
    let lower = clean.to_ascii_lowercase();
    if lower.ends_with(".json") || lower.ends_with("/v1/card") {
        return Ok(vec![clean]);
    }
    let mut urls = vec![
        format!("{clean}{A2A_CARD_WELL_KNOWN_PATH}"),
        format!("{clean}{A2A_CARD_LEGACY_PATH}"),
        format!("{clean}/v1/card"),
    ];
    if parsed.path() != "/" && !parsed.path().is_empty() {
        let origin = parsed.origin().ascii_serialization();
        for suffix in [A2A_CARD_WELL_KNOWN_PATH, A2A_CARD_LEGACY_PATH] {
            let candidate = format!("{origin}{suffix}");
            if !urls.contains(&candidate) {
                urls.push(candidate);
            }
        }
    }
    urls.push(clean);
    Ok(urls)
}

/// Resolves the JSON-RPC endpoint URL from an Agent Card, supporting both v0.3 `url` and v1.0 `supportedInterfaces`.
pub fn resolve_rpc_endpoint_from_card(card: &AgentCard, discovered_from_url: &str) -> String {
    if let Some(iface) = card.supported_interfaces.iter().find(|i| {
        let t = i.transport.to_ascii_uppercase();
        (t.contains("JSONRPC") || t == "JSON-RPC") && !i.url.trim().is_empty()
    }) {
        return iface.url.trim().to_string();
    }
    if !card.url.trim().is_empty() {
        return card.url.trim().to_string();
    }
    if let Some(first) = card
        .supported_interfaces
        .iter()
        .find(|i| !i.url.trim().is_empty())
    {
        return first.url.trim().to_string();
    }
    for suffix in [A2A_CARD_WELL_KNOWN_PATH, A2A_CARD_LEGACY_PATH, "/v1/card"] {
        if let Some(base) = discovered_from_url.strip_suffix(suffix) {
            return base.to_string();
        }
    }
    discovered_from_url.to_string()
}

pub fn build_security_for_auth_mode(
    auth_mode: &str,
) -> (BTreeMap<String, Value>, Vec<BTreeMap<String, Vec<String>>>) {
    let mut schemes = BTreeMap::new();
    let mut security = Vec::new();
    match auth_mode {
        "bearer" => {
            schemes.insert(
                "bearerAuth".into(),
                json!({
                    "type": "http",
                    "scheme": "bearer",
                    "description": "Wise A2A Bearer Token"
                }),
            );
            let mut req = BTreeMap::new();
            req.insert("bearerAuth".into(), Vec::new());
            security.push(req);
        }
        "api_key" => {
            schemes.insert(
                "apiKeyAuth".into(),
                json!({
                    "type": "apiKey",
                    "in": "header",
                    "name": "X-API-Key",
                    "description": "Wise A2A API Key"
                }),
            );
            let mut req = BTreeMap::new();
            req.insert("apiKeyAuth".into(), Vec::new());
            security.push(req);
        }
        _ => {}
    }
    (schemes, security)
}

fn default_wise_extensions() -> Vec<AgentExtension> {
    vec![AgentExtension {
        uri: "https://wise.ai/a2a/extensions/collaboration-v1".into(),
        description: Some(
            "Supports multi-turn contextId threads, file/data parts, and hop-budget loop protection."
                .into(),
        ),
        required: false,
        params: Some(json!({ "maxHopDepth": MAX_A2A_HOP_DEPTH })),
    }]
}

/// Builds a standard A2A Agent Card for a single local Wise agent profile.
pub fn build_local_agent_card(
    base_url: &str,
    auth_mode: &str,
    agent_id: &str,
    name: &str,
    description: &str,
    scope: &str,
    skills: Vec<AgentSkill>,
) -> AgentCard {
    let base = base_url.trim_end_matches('/');
    let rpc_url = format!("{base}/a2a/agents/{agent_id}");
    let rest_url = format!("{base}/a2a/agents/{agent_id}/v1");
    let (security_schemes, security) = build_security_for_auth_mode(auth_mode);
    let final_skills = if skills.is_empty() {
        vec![AgentSkill {
            id: format!("wise-{agent_id}-general"),
            name: name.to_string(),
            description: if description.trim().is_empty() {
                format!("向 Wise 智能体「{name}」委派任务（范围：{scope}）")
            } else {
                description.to_string()
            },
            tags: vec!["wise".into(), scope.to_string()],
            examples: vec![],
            input_modes: default_modes(),
            output_modes: default_modes(),
        }]
    } else {
        skills
    };

    AgentCard {
        protocol_version: A2A_PROTOCOL_VERSION.into(),
        name: name.to_string(),
        description: if description.trim().is_empty() {
            format!("Wise 本地智能体「{name}」")
        } else {
            description.to_string()
        },
        url: rpc_url.clone(),
        preferred_transport: Some("JSONRPC".into()),
        supported_interfaces: vec![
            AgentInterface {
                url: rpc_url,
                transport: "JSONRPC".into(),
            },
            AgentInterface {
                url: rest_url,
                transport: "HTTP+JSON".into(),
            },
        ],
        provider: Some(AgentProvider {
            organization: "Wise Workbench".into(),
            url: Some(base.to_string()),
        }),
        version: env!("CARGO_PKG_VERSION").to_string(),
        documentation_url: None,
        icon_url: None,
        capabilities: AgentCapabilities {
            streaming: true,
            push_notifications: true,
            state_transition_history: true,
            extensions: default_wise_extensions(),
        },
        default_input_modes: default_modes(),
        default_output_modes: default_modes(),
        skills: final_skills,
        security_schemes,
        security,
        supports_authenticated_extended_card: Some(true),
    }
}

/// Builds the root Wise Workbench hub Agent Card summarizing all exposed local agents.
pub fn build_hub_agent_card(
    base_url: &str,
    auth_mode: &str,
    exposed_agents: &[(String, String, String, String)], // (id, name, description, scope)
) -> AgentCard {
    let base = base_url.trim_end_matches('/');
    let rpc_url = format!("{base}/a2a");
    let rest_url = format!("{base}/v1");
    let (security_schemes, security) = build_security_for_auth_mode(auth_mode);
    let skills = exposed_agents
        .iter()
        .map(|(id, name, desc, scope)| AgentSkill {
            id: id.clone(),
            name: name.clone(),
            description: if desc.trim().is_empty() {
                format!("通过 Wise 委派给智能体「{name}」（scope: {scope}）")
            } else {
                desc.clone()
            },
            tags: vec!["wise-agent".into(), scope.clone()],
            examples: vec![],
            input_modes: default_modes(),
            output_modes: default_modes(),
        })
        .collect();

    AgentCard {
        protocol_version: A2A_PROTOCOL_VERSION.into(),
        name: "Wise AI Workbench".into(),
        description: format!(
            "Wise 本地多智能体工作台 A2A 网关，当前暴露 {} 个可用智能体。",
            exposed_agents.len()
        ),
        url: rpc_url.clone(),
        preferred_transport: Some("JSONRPC".into()),
        supported_interfaces: vec![
            AgentInterface {
                url: rpc_url,
                transport: "JSONRPC".into(),
            },
            AgentInterface {
                url: rest_url,
                transport: "HTTP+JSON".into(),
            },
        ],
        provider: Some(AgentProvider {
            organization: "Wise".into(),
            url: Some(base.to_string()),
        }),
        version: env!("CARGO_PKG_VERSION").to_string(),
        documentation_url: None,
        icon_url: None,
        capabilities: AgentCapabilities {
            streaming: true,
            push_notifications: true,
            state_transition_history: true,
            extensions: default_wise_extensions(),
        },
        default_input_modes: default_modes(),
        default_output_modes: default_modes(),
        skills,
        security_schemes,
        security,
        supports_authenticated_extended_card: Some(true),
    }
}
