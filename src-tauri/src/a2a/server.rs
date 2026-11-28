//! 标准 A2A (Agent2Agent) HTTP / JSON-RPC 2.0 / HTTP+JSON REST / SSE 服务端（Axum）。
//!
//! 暴露路由：
//! - 发现：`GET /.well-known/agent-card.json`、`GET /.well-known/agent.json`、`GET /v1/card`
//! - 目录：`GET /a2a/agents`、`GET /a2a/agents/{agent_id}/.well-known/agent-card.json`、`GET /a2a/agents/{agent_id}/v1/card`
//! - JSON-RPC 2.0：`POST /`、`POST /a2a`、`POST /a2a/agents/{agent_id}`
//! - HTTP+JSON REST：
//!   - `POST /v1/message:send`、`POST /v1/message:stream`
//!   - `GET /v1/tasks`、`GET /v1/tasks/{task_id}`、`POST /v1/tasks/{task_id}:cancel`、`POST /v1/tasks/{task_id}:subscribe`
//!   - `POST/GET /v1/tasks/{task_id}/pushNotificationConfigs`、`GET/DELETE /v1/tasks/{task_id}/pushNotificationConfigs/{config_id}`
//!   - 以及按本地智能体的 `/a2a/agents/{agent_id}/v1/...` 对等路由
//! - CORS 预检（`OPTIONS`）与 `A2A-Version` 标准响应头

use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use axum::extract::{
    DefaultBodyLimit, Path as AxumPath, Query as AxumQuery, Request as AxumRequest,
    State as AxumState,
};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{broadcast, oneshot, OwnedSemaphorePermit, Semaphore};

use super::protocol::{
    build_hub_agent_card, build_local_agent_card, AgentCard,
    DeletePushNotificationConfigParams, GetPushNotificationConfigParams, JsonRpcRequest,
    JsonRpcResponse, Message, MessageSendParams, Part, PushNotificationConfig, Task,
    TaskArtifactUpdateEvent, TaskListParams, TaskListResult, TaskPushNotificationConfig,
    TaskQueryParams, TaskState, TaskStatus, TaskStatusUpdateEvent, A2A_CARD_WELL_KNOWN_PATH,
    A2A_HOP_HEADER, A2A_PROTOCOL_VERSION, A2A_VERSION_HEADER, ERR_HOP_LIMIT_EXCEEDED,
    ERR_INTERNAL_ERROR, ERR_INVALID_PARAMS, ERR_INVALID_REQUEST, ERR_METHOD_NOT_FOUND,
    ERR_PARSE_ERROR, ERR_TASK_NOT_CANCELABLE, ERR_TASK_NOT_FOUND, MAX_A2A_HOP_DEPTH,
};
use super::storage::{self, A2aPushNotificationRecord, A2aServerConfig, A2aTaskRecord};

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_INBOUND_FILE_BYTES: usize = 10 * 1024 * 1024;
const BLOCKING_WAIT_CAP: Duration = Duration::from_secs(180);
const STREAM_WAIT_CAP: Duration = Duration::from_secs(180);
/// Fallback poll interval when waiting on an inbound A2A task; normal updates wake immediately via broadcast.
const FALLBACK_POLL_INTERVAL: Duration = Duration::from_secs(2);
const MAX_CONCURRENT_WAITERS: usize = 64;
const MAX_CONCURRENT_WEBHOOKS: usize = 16;
const MAX_CONSECUTIVE_SSE_DB_ERRORS: u8 = 5;
const SERVER_STOP_WAIT_CAP: Duration = Duration::from_secs(2);
const ORPHANED_OUTBOUND_MAX_AGE_MS: i64 = 10 * 60 * 1000;
const ERR_SERVER_OVERLOADED: i64 = -32000;

static ACTIVE_WAITER_SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();
static WEBHOOK_SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();

fn waiter_semaphore() -> Arc<Semaphore> {
    ACTIVE_WAITER_SEMAPHORE
        .get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_WAITERS)))
        .clone()
}

fn webhook_semaphore() -> Arc<Semaphore> {
    WEBHOOK_SEMAPHORE
        .get_or_init(|| Arc::new(Semaphore::new(MAX_CONCURRENT_WEBHOOKS)))
        .clone()
}

static INBOUND_TASK_NOTIFY: OnceLock<broadcast::Sender<String>> = OnceLock::new();

fn inbound_notify_tx() -> &'static broadcast::Sender<String> {
    INBOUND_TASK_NOTIFY.get_or_init(|| broadcast::channel(256).0)
}

pub(crate) fn notify_inbound_task_updated(task_id: &str) {
    let _ = inbound_notify_tx().send(task_id.to_string());
}

async fn wait_for_task_update(
    rx: &mut broadcast::Receiver<String>,
    task_id: &str,
    deadline: Instant,
) {
    let now = Instant::now();
    if now >= deadline {
        return;
    }
    let wait_for = FALLBACK_POLL_INTERVAL.min(deadline.saturating_duration_since(now));
    let _ = tokio::time::timeout(wait_for, async {
        loop {
            match rx.recv().await {
                Ok(updated_id) if updated_id == task_id => break,
                Ok(_) => continue,
                Err(broadcast::error::RecvError::Lagged(_)) => break,
                Err(broadcast::error::RecvError::Closed) => {
                    tokio::time::sleep(wait_for).await;
                    break;
                }
            }
        }
    })
    .await;
}

pub const A2A_TASK_EVENT: &str = "wise-a2a-task-event";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aServerStatus {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub base_url: String,
    pub card_url: String,
    pub rpc_url: String,
    pub rest_url: String,
    pub auth_mode: String,
    pub exposed_agent_count: usize,
    pub started_at: Option<i64>,
    pub last_error: Option<String>,
}

/// Abstract backend so the exact same Axum A2A router runs both in Tauri production and in tests.
#[async_trait]
pub trait A2aBackend: Send + Sync + 'static {
    async fn server_config(&self) -> Result<A2aServerConfig, String>;
    async fn base_url(&self) -> String;
    async fn hub_agent_card(&self) -> Result<AgentCard, String>;
    async fn list_local_agent_cards(&self) -> Result<Vec<(String, AgentCard)>, String>;
    async fn local_agent_card(&self, agent_id: &str) -> Result<Option<AgentCard>, String>;
    async fn dispatch_inbound_message(
        &self,
        target_agent_id: Option<String>,
        params: MessageSendParams,
        hop_depth: u32,
    ) -> Result<A2aTaskRecord, (i64, String)>;
    async fn get_task_record(&self, task_id: &str) -> Result<Option<A2aTaskRecord>, String>;
    async fn list_tasks(
        &self,
        target_agent_id: Option<String>,
        params: TaskListParams,
    ) -> Result<TaskListResult, String>;
    async fn cancel_task_record(&self, task_id: &str) -> Result<A2aTaskRecord, (i64, String)>;
    async fn set_push_config(
        &self,
        task_id: &str,
        cfg: PushNotificationConfig,
    ) -> Result<TaskPushNotificationConfig, (i64, String)>;
    async fn get_push_config(
        &self,
        task_id: &str,
        config_id: Option<String>,
    ) -> Result<TaskPushNotificationConfig, (i64, String)>;
    async fn list_push_configs(
        &self,
        task_id: &str,
    ) -> Result<Vec<TaskPushNotificationConfig>, (i64, String)>;
    async fn delete_push_config(
        &self,
        task_id: &str,
        config_id: &str,
    ) -> Result<(), (i64, String)>;
}

// ── Inbound File & Data Materialization Helper ──

fn sanitize_path_segment(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_').trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn sanitize_filename(raw: &str, idx: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('.').trim();
    if trimmed.is_empty() {
        format!("attachment_{idx}.bin")
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn materialize_inbound_parts(
    task_id: &str,
    parts: &[Part],
) -> Result<(String, Vec<String>), String> {
    let mut text_blocks = Vec::new();
    let mut saved_attachments = Vec::new();
    let safe_task_dir = sanitize_path_segment(task_id, "task");
    let base_dir: Option<PathBuf> = crate::wise_paths::wise_dir()
        .ok()
        .map(|d| d.join("a2a").join("inbound-files").join(safe_task_dir));

    for (idx, part) in parts.iter().enumerate() {
        match part {
            Part::Text { text, .. } => {
                if !text.trim().is_empty() {
                    text_blocks.push(text.clone());
                }
            }
            Part::Data { data, .. } => {
                if !data.is_null() {
                    if let Ok(pretty) = serde_json::to_string_pretty(data) {
                        text_blocks.push(format!("### 附加结构化数据 (JSON)\n```json\n{pretty}\n```"));
                    }
                }
            }
            Part::File { file, .. } => {
                if let Some(b64) = file.bytes.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let decoded = base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|e| format!("解码入站附件 base64 失败：{e}"))?;
                    if decoded.len() > MAX_INBOUND_FILE_BYTES {
                        return Err(format!(
                            "入站文件超过 10MB 限制（{} bytes）",
                            decoded.len()
                        ));
                    }
                    if let Some(ref dir) = base_dir {
                        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                        let fname = sanitize_filename(
                            file.name.as_deref().unwrap_or("attachment.bin"),
                            idx + 1,
                        );
                        let full_path = dir.join(fname);
                        std::fs::write(&full_path, &decoded).map_err(|e| e.to_string())?;
                        let path_str = full_path.to_string_lossy().into_owned();
                        text_blocks.push(format!("（入站附件已保存至本地路径：`{path_str}`）"));
                        saved_attachments.push(path_str);
                    }
                } else if let Some(uri) =
                    file.uri.as_deref().map(str::trim).filter(|s| !s.is_empty())
                {
                    let label = file.name.as_deref().unwrap_or(uri);
                    text_blocks.push(format!("（关联外部文件 {label}：{uri}）"));
                }
            }
        }
    }

    Ok((text_blocks.join("\n\n"), saved_attachments))
}

// ── Tauri Production Backend ──

pub struct TauriA2aBackend {
    app: AppHandle,
    bound_port: u16,
}

impl TauriA2aBackend {
    pub fn new(app: AppHandle, bound_port: u16) -> Self {
        Self { app, bound_port }
    }
}

#[async_trait]
impl A2aBackend for TauriA2aBackend {
    async fn server_config(&self) -> Result<A2aServerConfig, String> {
        let app = self.app.clone();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            storage::load_server_config(&conn)
        })
        .await
        .map_err(|e| format!("读取 A2A 配置失败：{e}"))?
    }

    async fn base_url(&self) -> String {
        let port = self.bound_port;
        match self.server_config().await {
            Ok(cfg) => cfg.effective_base_url(Some(port)),
            Err(_) => format!("http://127.0.0.1:{port}"),
        }
    }

    async fn hub_agent_card(&self) -> Result<AgentCard, String> {
        let app = self.app.clone();
        let port = self.bound_port;
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let cfg = storage::load_server_config(&conn)?;
            let base = cfg.effective_base_url(Some(port));
            let agents = storage::list_exposed_local_agents(&conn, &cfg)?;
            let summary: Vec<(String, String, String, String)> = agents
                .into_iter()
                .map(|(id, name, desc, scope, _)| (id, name, desc, scope))
                .collect();
            Ok(build_hub_agent_card(&base, &cfg.auth_mode, &summary))
        })
        .await
        .map_err(|e| format!("构建 Hub Agent Card 失败：{e}"))?
    }

    async fn list_local_agent_cards(&self) -> Result<Vec<(String, AgentCard)>, String> {
        let app = self.app.clone();
        let port = self.bound_port;
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let cfg = storage::load_server_config(&conn)?;
            let base = cfg.effective_base_url(Some(port));
            let agents = storage::list_exposed_local_agents(&conn, &cfg)?;
            Ok(agents
                .into_iter()
                .map(|(id, name, desc, scope, skills)| {
                    let card = build_local_agent_card(
                        &base,
                        &cfg.auth_mode,
                        &id,
                        &name,
                        &desc,
                        &scope,
                        skills,
                    );
                    (id, card)
                })
                .collect())
        })
        .await
        .map_err(|e| format!("列举本地 Agent Card 失败：{e}"))?
    }

    async fn local_agent_card(&self, agent_id: &str) -> Result<Option<AgentCard>, String> {
        let cards = self.list_local_agent_cards().await?;
        Ok(cards
            .into_iter()
            .find(|(id, _)| id == agent_id)
            .map(|(_, c)| c))
    }

    async fn dispatch_inbound_message(
        &self,
        target_agent_id: Option<String>,
        params: MessageSendParams,
        hop_depth: u32,
    ) -> Result<A2aTaskRecord, (i64, String)> {
        if hop_depth > MAX_A2A_HOP_DEPTH {
            return Err((
                ERR_HOP_LIMIT_EXCEEDED,
                format!("A2A 调用链超过最大跳数限制（{MAX_A2A_HOP_DEPTH} 跳），已拒绝防环"),
            ));
        }
        let app = self.app.clone();
        tokio::task::spawn_blocking(move || {
            let task_id = params
                .message
                .task_id
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("a2a-in-{}", uuid::Uuid::new_v4().simple()));

            let (body_text, attachments) =
                materialize_inbound_parts(&task_id, &params.message.parts)
                    .map_err(|e| (ERR_INVALID_PARAMS, e))?;
            if body_text.trim().is_empty() {
                return Err((ERR_INVALID_PARAMS, "消息内容不能为空".into()));
            }

            let repos = crate::collaboration::commands::repos_of(&app);
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let cfg = storage::load_server_config(&conn).map_err(|e| (ERR_INTERNAL_ERROR, e))?;
            let exposed = storage::list_exposed_local_agents(&conn, &cfg)
                .map_err(|e| (ERR_INTERNAL_ERROR, e))?;

            let existing_task =
                storage::get_task_record(&conn, &task_id).map_err(|e| (ERR_INTERNAL_ERROR, e))?;

            let meta_agent_id = params
                .metadata
                .as_ref()
                .and_then(|m| m.get("agentId").or_else(|| m.get("agent_id")))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let resolved_agent_id = target_agent_id
                .or(meta_agent_id)
                .or_else(|| existing_task.as_ref().and_then(|t| t.local_agent_id.clone()))
                .or_else(|| cfg.default_agent_id.clone())
                .or_else(|| exposed.first().map(|(id, _, _, _, _)| id.clone()))
                .ok_or_else(|| {
                    (
                        ERR_INTERNAL_ERROR,
                        "当前没有已启用且暴露给 A2A 的 Wise 本地智能体".to_string(),
                    )
                })?;

            let Some((_, agent_name, _, agent_scope, _)) =
                exposed.iter().find(|(id, _, _, _, _)| id == &resolved_agent_id)
            else {
                return Err((
                    ERR_INVALID_PARAMS,
                    format!("智能体「{resolved_agent_id}」未启用或未开放 A2A 访问"),
                ));
            };

            let now = chrono::Utc::now().timestamp_millis();
            let context_id = params
                .message
                .context_id
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| existing_task.as_ref().map(|t| t.context_id.clone()))
                .unwrap_or_else(|| format!("ctx-{}", uuid::Uuid::new_v4().simple()));

            // Bind multi-turn `contextId` to a persistent handoff thread on global agents.
            let thread_id = if agent_scope == "global" {
                storage::ensure_a2a_global_thread(&conn, &resolved_agent_id, &context_id, &body_text)
                    .ok()
                    .flatten()
            } else {
                None
            };

            let clean_msg_id = params.message.message_id.trim();
            let request_id = if !clean_msg_id.is_empty() {
                format!("a2a:msg:{resolved_agent_id}:{clean_msg_id}")
            } else {
                let req_nonce = uuid::Uuid::new_v4().simple().to_string();
                format!("a2a:{task_id}:{req_nonce}")
            };
            let dispatch_input = crate::collaboration::requirements::DispatchIntentInput {
                request_id,
                origin_session_id: Some("wise-a2a".into()),
                origin_message_id: Some(params.message.message_id.clone()),
                agent_id: resolved_agent_id.clone(),
                mode: "execute".into(),
                requirement_id: existing_task
                    .as_ref()
                    .filter(|_| agent_scope != "global")
                    .and_then(|t| t.requirement_id.clone()),
                body: body_text.clone(),
                attachments,
                thread_id,
                ..Default::default()
            };
            let matrix = crate::collaboration::runtime::load_matrix(&conn)
                .map_err(|e| (ERR_INTERNAL_ERROR, e.message))?;
            let dispatched = crate::collaboration::requirements::dispatch_to_agent(
                &conn,
                &dispatch_input,
                &repos,
                &matrix,
            )
            .map_err(|e| (ERR_INTERNAL_ERROR, e.message))?;

            // Idempotent replay by messageId: return the existing inbound A2A task record instead of duplicating work.
            if dispatched.replayed {
                if let Some(req_id) = dispatched.requirement_id.as_deref() {
                    if let Ok(ids) = storage::find_inbound_task_ids_for_requirement(&conn, req_id) {
                        if let Some(existing_id) = ids.first() {
                            if let Ok(Some(synced)) = storage::sync_inbound_task_from_collab(&conn, existing_id) {
                                return Ok(synced);
                            }
                        }
                    }
                }
            }

            let mut msg = params.message.clone();
            msg.context_id = Some(context_id.clone());
            msg.task_id = Some(task_id.clone());

            let mut messages = existing_task
                .as_ref()
                .map(|t| t.messages.clone())
                .unwrap_or_default();
            messages.push(msg);

            let mut meta = params
                .metadata
                .or_else(|| existing_task.as_ref().map(|t| t.metadata.clone()))
                .unwrap_or_else(|| json!({}));
            if meta.is_object() {
                meta["wiseHopDepth"] = json!(hop_depth);
            }

            let rec = A2aTaskRecord {
                id: task_id.clone(),
                direction: "inbound".into(),
                remote_agent_id: None,
                remote_agent_name: Some(agent_name.clone()),
                local_agent_id: Some(resolved_agent_id),
                context_id,
                remote_task_id: None,
                requirement_id: dispatched.requirement_id.clone(),
                state: TaskState::Submitted,
                request_text: body_text,
                response_text: String::new(),
                messages,
                artifacts: existing_task
                    .as_ref()
                    .map(|t| t.artifacts.clone())
                    .unwrap_or_default(),
                error_message: None,
                metadata: meta,
                duration_ms: None,
                created_at: existing_task.as_ref().map(|t| t.created_at).unwrap_or(now),
                updated_at: now,
            };
            let saved =
                storage::save_task_record(&conn, &rec).map_err(|e| (ERR_INTERNAL_ERROR, e))?;

            // Save inline pushNotificationConfig if supplied in `configuration`.
            if let Some(pnc) = params
                .configuration
                .as_ref()
                .and_then(|c| c.push_notification_config.as_ref())
            {
                let _ = storage::save_push_notification_config(&conn, &task_id, pnc);
            }

            drop(conn);
            crate::collaboration::bridge::notify(&app, dispatched.requirement_id.as_deref());
            let _ = app.emit(
                A2A_TASK_EVENT,
                json!({ "kind": "inbound-created", "taskId": saved.id, "state": saved.state }),
            );
            Ok(saved)
        })
        .await
        .map_err(|e| (ERR_INTERNAL_ERROR, format!("派发 A2A 入站任务异常：{e}")))?
    }

    async fn get_task_record(&self, task_id: &str) -> Result<Option<A2aTaskRecord>, String> {
        let app = self.app.clone();
        let tid = task_id.to_string();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            storage::sync_inbound_task_from_collab(&conn, &tid)
        })
        .await
        .map_err(|e| format!("查询 A2A 任务异常：{e}"))?
    }

    async fn list_tasks(
        &self,
        target_agent_id: Option<String>,
        params: TaskListParams,
    ) -> Result<TaskListResult, String> {
        let app = self.app.clone();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            storage::list_inbound_protocol_tasks(&conn, target_agent_id.as_deref(), &params)
        })
        .await
        .map_err(|e| format!("查询 A2A 任务列表异常：{e}"))?
    }

    async fn cancel_task_record(&self, task_id: &str) -> Result<A2aTaskRecord, (i64, String)> {
        let app = self.app.clone();
        let tid = task_id.to_string();
        let saved = tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let Some(mut rec) = storage::sync_inbound_task_from_collab(&conn, &tid)
                .map_err(|e| (ERR_INTERNAL_ERROR, e))?
            else {
                return Err((ERR_TASK_NOT_FOUND, format!("任务不存在：{tid}")));
            };
            if rec.state.is_terminal() {
                return Err((
                    ERR_TASK_NOT_CANCELABLE,
                    format!("任务已处于终态（{}），无法取消", rec.state.as_str()),
                ));
            }
            if let Some(req_id) = rec.requirement_id.as_deref() {
                // Signal running attempts to stop cleanly via collaboration scheduler!
                let _ = crate::collaboration::scheduler::request_stop_for_requirement(
                    &conn,
                    req_id,
                    "A2A client cancelled task",
                );
                let now_ts = chrono::Utc::now().timestamp_millis();
                let _ = conn.execute(
                    "UPDATE collab_requirements SET control_status = 'cancelled', updated_at = ?2 WHERE id = ?1",
                    rusqlite::params![req_id, now_ts],
                );
                let _ = conn.execute(
                    "UPDATE collab_tasks SET state = 'cancelled', updated_at = ?2 WHERE requirement_id = ?1 AND state NOT IN ('succeeded', 'cancelled')",
                    rusqlite::params![req_id, now_ts],
                );
            }
            rec.state = TaskState::Canceled;
            rec.updated_at = chrono::Utc::now().timestamp_millis();
            rec.duration_ms = Some((rec.updated_at - rec.created_at).max(0));
            let saved =
                storage::save_task_record(&conn, &rec).map_err(|e| (ERR_INTERNAL_ERROR, e))?;
            drop(conn);
            crate::collaboration::bridge::notify(&app, saved.requirement_id.as_deref());
            let _ = app.emit(
                A2A_TASK_EVENT,
                json!({ "kind": "inbound-canceled", "taskId": saved.id, "state": saved.state }),
            );
            Ok(saved)
        })
        .await
        .map_err(|e| (ERR_INTERNAL_ERROR, format!("取消 A2A 任务异常：{e}")))??;

        notify_inbound_task_updated(&saved.id);
        // Fire push notifications for canceled task asynchronously.
        spawn_push_notifications_for_task(self.app.clone(), saved.id.clone());
        Ok(saved)
    }

    async fn set_push_config(
        &self,
        task_id: &str,
        cfg: PushNotificationConfig,
    ) -> Result<TaskPushNotificationConfig, (i64, String)> {
        let app = self.app.clone();
        let tid = task_id.to_string();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            if storage::get_task_record(&conn, &tid)
                .map_err(|e| (ERR_INTERNAL_ERROR, e))?
                .is_none()
            {
                return Err((ERR_TASK_NOT_FOUND, format!("Task not found: {tid}")));
            }
            let saved = storage::save_push_notification_config(&conn, &tid, &cfg)
                .map_err(|e| (ERR_INVALID_PARAMS, e))?;
            Ok(saved.to_protocol())
        })
        .await
        .map_err(|e| (ERR_INTERNAL_ERROR, e.to_string()))?
    }

    async fn get_push_config(
        &self,
        task_id: &str,
        config_id: Option<String>,
    ) -> Result<TaskPushNotificationConfig, (i64, String)> {
        let app = self.app.clone();
        let tid = task_id.to_string();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let rec = storage::get_push_notification_config(&conn, &tid, config_id.as_deref())
                .map_err(|e| (ERR_INTERNAL_ERROR, e))?
                .ok_or_else(|| {
                    (
                        ERR_TASK_NOT_FOUND,
                        format!("Push notification config not found for task: {tid}"),
                    )
                })?;
            Ok(rec.to_protocol())
        })
        .await
        .map_err(|e| (ERR_INTERNAL_ERROR, e.to_string()))?
    }

    async fn list_push_configs(
        &self,
        task_id: &str,
    ) -> Result<Vec<TaskPushNotificationConfig>, (i64, String)> {
        let app = self.app.clone();
        let tid = task_id.to_string();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let list = storage::list_push_notification_configs(&conn, &tid)
                .map_err(|e| (ERR_INTERNAL_ERROR, e))?;
            Ok(list.into_iter().map(|r| r.to_protocol()).collect())
        })
        .await
        .map_err(|e| (ERR_INTERNAL_ERROR, e.to_string()))?
    }

    async fn delete_push_config(
        &self,
        task_id: &str,
        config_id: &str,
    ) -> Result<(), (i64, String)> {
        let app = self.app.clone();
        let tid = task_id.to_string();
        let cid = config_id.to_string();
        tokio::task::spawn_blocking(move || {
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let deleted = storage::delete_push_notification_config(&conn, &tid, &cid)
                .map_err(|e| (ERR_INTERNAL_ERROR, e))?;
            if !deleted {
                return Err((
                    ERR_TASK_NOT_FOUND,
                    format!("Push notification config {cid} not found"),
                ));
            }
            Ok(())
        })
        .await
        .map_err(|e| (ERR_INTERNAL_ERROR, e.to_string()))?
    }
}

fn task_snapshot_changed(prev: &A2aTaskRecord, next: &A2aTaskRecord) -> bool {
    prev.state != next.state
        || prev.response_text != next.response_text
        || prev.artifacts.len() != next.artifacts.len()
        || prev.error_message != next.error_message
}

/// Called from `collaboration/commands.rs` whenever an attempt binds or finishes:
/// immediately updates any linked inbound A2A task, wakes blocking/SSE waiters, emits UI events,
/// and fires Push Notification webhooks when the task state or output actually changed.
pub fn spawn_settle_inbound_requirement(app: AppHandle, requirement_id: String) {
    tauri::async_runtime::spawn(async move {
        let app_db = app.clone();
        let req_id = requirement_id.clone();
        let settled_tasks: Vec<A2aTaskRecord> = tokio::task::spawn_blocking(move || {
            let db = app_db.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let ids = storage::find_inbound_task_ids_for_requirement(&conn, &req_id)
                .unwrap_or_default();
            let mut out = Vec::new();
            for tid in ids {
                let prev = storage::get_task_record(&conn, &tid).ok().flatten();
                if let Ok(Some(rec)) = storage::sync_inbound_task_from_collab(&conn, &tid) {
                    let changed = prev
                        .as_ref()
                        .map(|p| task_snapshot_changed(p, &rec))
                        .unwrap_or(true);
                    if changed {
                        out.push(rec);
                    }
                }
            }
            out
        })
        .await
        .unwrap_or_default();

        for rec in settled_tasks {
            notify_inbound_task_updated(&rec.id);
            let _ = app.emit(
                A2A_TASK_EVENT,
                json!({
                    "kind": "inbound-updated",
                    "taskId": rec.id,
                    "state": rec.state,
                }),
            );
            spawn_push_notifications_for_task(app.clone(), rec.id);
        }
    });
}

/// Periodic reconciliation sweep called from `maintenance_tick`: settles any non-terminal inbound
/// A2A tasks (without starvation from recent completed tasks) and fails stale orphaned outbound tasks.
pub fn spawn_settle_pending_inbound_tasks(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let app_db = app.clone();
        let changed_tasks: Vec<A2aTaskRecord> = tokio::task::spawn_blocking(move || {
            let db = app_db.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let _ = storage::reconcile_orphaned_outbound_tasks(&conn, ORPHANED_OUTBOUND_MAX_AGE_MS);
            let pending = storage::list_non_terminal_task_records(&conn, Some("inbound"), 200)
                .unwrap_or_default();
            let mut out = Vec::new();
            for prev in pending {
                if let Ok(Some(synced)) = storage::sync_inbound_task_from_collab(&conn, &prev.id) {
                    if task_snapshot_changed(&prev, &synced) {
                        out.push(synced);
                    }
                }
            }
            out
        })
        .await
        .unwrap_or_default();

        for rec in changed_tasks {
            notify_inbound_task_updated(&rec.id);
            let _ = app.emit(
                A2A_TASK_EVENT,
                json!({
                    "kind": "inbound-updated",
                    "taskId": rec.id,
                    "state": rec.state,
                }),
            );
            spawn_push_notifications_for_task(app.clone(), rec.id);
        }
    });
}

/// Startup reconciliation sweep: fails any orphaned outbound tasks left without a remote task ID
/// by a previous crashed/killed process and reconciles pending inbound tasks.
pub fn spawn_reconcile_orphaned_tasks_on_startup(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let app_db = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let db = app_db.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let _ = storage::reconcile_orphaned_outbound_tasks(&conn, 0);
        })
        .await;
        spawn_settle_pending_inbound_tasks(app);
    });
}

pub fn spawn_push_notifications_for_task(app: AppHandle, task_id: String) {
    tauri::async_runtime::spawn(async move {
        let app_load = app.clone();
        let tid = task_id.clone();
        let loaded: Option<(Task, Vec<A2aPushNotificationRecord>)> =
            tokio::task::spawn_blocking(move || {
                let db = app_load.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                let rec = storage::get_task_record(&conn, &tid).ok().flatten()?;
                let cfgs = storage::list_push_notification_configs(&conn, &tid).ok()?;
                if cfgs.is_empty() {
                    return None;
                }
                Some((rec.to_protocol_task(Some(20)), cfgs))
            })
            .await
            .ok()
            .flatten();

        let Some((proto_task, cfgs)) = loaded else {
            return;
        };

        for cfg in cfgs {
            let _permit = webhook_semaphore().acquire_owned().await.ok();
            let res = super::client::deliver_push_notification_webhook(&cfg, &proto_task).await;
            let app_rec = app.clone();
            let cid = cfg.id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let db = app_rec.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                match res {
                    Ok(()) => {
                        let _ = storage::record_push_delivery_result(&conn, &cid, "delivered", None);
                    }
                    Err(err) => {
                        let _ = storage::record_push_delivery_result(
                            &conn,
                            &cid,
                            "error",
                            Some(&err),
                        );
                    }
                }
            })
            .await;
        }
    });
}

// ── CORS + Standard A2A Headers Middleware ──

async fn cors_and_a2a_headers(req: AxumRequest, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        let mut res = StatusCode::NO_CONTENT.into_response();
        apply_standard_headers(res.headers_mut());
        return res;
    }
    let mut res = next.run(req).await;
    apply_standard_headers(res.headers_mut());
    res
}

fn apply_standard_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(
            "Content-Type, Authorization, X-API-Key, A2A-Version, A2A-Extensions, X-Wise-A2A-Hop",
        ),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("A2A-Version, Content-Type"),
    );
    headers.insert(
        HeaderName::from_static(A2A_VERSION_HEADER),
        HeaderValue::from_static(A2A_PROTOCOL_VERSION),
    );
}

fn parse_inbound_hop(headers: &HeaderMap, metadata: Option<&Value>) -> u32 {
    if let Some(h) = headers
        .get(A2A_HOP_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok())
    {
        return h;
    }
    metadata
        .and_then(|m| m.get("wiseHopDepth"))
        .and_then(Value::as_u64)
        .unwrap_or(1) as u32
}

// ── Axum Router & Handlers ──

#[derive(Clone)]
struct ServerState {
    backend: Arc<dyn A2aBackend>,
}

fn a2a_json_response(card: &AgentCard) -> Response {
    let mut res = (StatusCode::OK, Json(card)).into_response();
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    res
}

async fn check_auth(backend: &dyn A2aBackend, headers: &HeaderMap) -> Result<(), Response> {
    let cfg = match backend.server_config().await {
        Ok(c) => c,
        Err(_) => {
            let body = JsonRpcResponse::err(
                Value::Null,
                ERR_INTERNAL_ERROR,
                "A2A server configuration temporarily unavailable",
                None,
            );
            return Err((StatusCode::SERVICE_UNAVAILABLE, Json(body)).into_response());
        }
    };
    let expected = cfg.auth_token.trim();
    if cfg.auth_mode == "none" || expected.is_empty() {
        return Ok(());
    }
    let authorized = match cfg.auth_mode.as_str() {
        "bearer" => {
            headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
                .map(str::trim)
                == Some(expected)
        }
        "api_key" => {
            let by_api_key = headers
                .get("x-api-key")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                == Some(expected);
            let by_bearer = headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
                .map(str::trim)
                == Some(expected);
            by_api_key || by_bearer
        }
        _ => true,
    };
    if !authorized {
        let body = JsonRpcResponse::err(
            Value::Null,
            -32000,
            "Unauthorized: missing or invalid A2A credentials",
            None,
        );
        return Err((StatusCode::UNAUTHORIZED, Json(body)).into_response());
    }
    Ok(())
}

async fn handle_health(AxumState(state): AxumState<ServerState>) -> Response {
    let active_waiters = MAX_CONCURRENT_WAITERS.saturating_sub(waiter_semaphore().available_permits());
    let uptime_ms = running_bind_info()
        .map(|(_, _, started_at)| (chrono::Utc::now().timestamp_millis() - started_at).max(0));
    match state.backend.server_config().await {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "service": "wise-a2a",
                "protocolVersion": A2A_PROTOCOL_VERSION,
                "uptimeMs": uptime_ms,
                "activeWaiters": active_waiters,
            })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "ok": false,
                "service": "wise-a2a",
                "protocolVersion": A2A_PROTOCOL_VERSION,
                "error": e,
            })),
        )
            .into_response(),
    }
}

async fn handle_hub_agent_card(AxumState(state): AxumState<ServerState>) -> Response {
    match state.backend.hub_agent_card().await {
        Ok(card) => a2a_json_response(&card),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn handle_list_agents(AxumState(state): AxumState<ServerState>) -> Response {
    match state.backend.list_local_agent_cards().await {
        Ok(cards) => {
            let items: Vec<Value> = cards
                .into_iter()
                .map(|(id, card)| json!({ "agentId": id, "card": card }))
                .collect();
            (StatusCode::OK, Json(json!({ "agents": items }))).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

async fn handle_single_agent_card(
    AxumState(state): AxumState<ServerState>,
    AxumPath(agent_id): AxumPath<String>,
) -> Response {
    match state.backend.local_agent_card(&agent_id).await {
        Ok(Some(card)) => a2a_json_response(&card),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("A2A agent not found: {agent_id}") })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e })),
        )
            .into_response(),
    }
}

// ── JSON-RPC 2.0 Handlers ──

async fn handle_rpc_root(
    AxumState(state): AxumState<ServerState>,
    headers: HeaderMap,
    body: Result<Json<JsonRpcRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    handle_rpc_inner(state, None, headers, body).await
}

async fn handle_rpc_agent(
    AxumState(state): AxumState<ServerState>,
    AxumPath(agent_id): AxumPath<String>,
    headers: HeaderMap,
    body: Result<Json<JsonRpcRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    handle_rpc_inner(state, Some(agent_id), headers, body).await
}

fn is_stream_stop_state(state: TaskState) -> bool {
    state.is_terminal() || matches!(state, TaskState::InputRequired | TaskState::AuthRequired)
}

fn sse_status_message(rec: &A2aTaskRecord) -> Option<Message> {
    if !rec.response_text.trim().is_empty() {
        Some(Message::agent_text(
            rec.response_text.clone(),
            Some(rec.context_id.clone()),
            Some(rec.id.clone()),
        ))
    } else if let Some(err) = rec
        .error_message
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        Some(Message::agent_text(
            err.to_string(),
            Some(rec.context_id.clone()),
            Some(rec.id.clone()),
        ))
    } else {
        None
    }
}

async fn execute_send_and_maybe_wait(
    backend: &Arc<dyn A2aBackend>,
    target_agent_id: Option<String>,
    params: MessageSendParams,
    hop_depth: u32,
) -> Result<Task, (i64, String)> {
    let blocking = params
        .configuration
        .as_ref()
        .and_then(|c| c.blocking)
        .unwrap_or(false);
    let history_len = params.configuration.as_ref().and_then(|c| c.history_length);

    let _waiter_permit = if blocking {
        match waiter_semaphore().try_acquire_owned() {
            Ok(p) => Some(p),
            Err(_) => {
                return Err((
                    ERR_SERVER_OVERLOADED,
                    "A2A 服务当前并发等待连接已满，请稍后重试或改用异步查询".into(),
                ));
            }
        }
    } else {
        None
    };

    let mut notify_rx = inbound_notify_tx().subscribe();
    let mut rec = backend
        .dispatch_inbound_message(target_agent_id, params, hop_depth)
        .await?;

    if blocking && !is_stream_stop_state(rec.state) {
        let deadline = Instant::now() + BLOCKING_WAIT_CAP;
        while Instant::now() < deadline {
            wait_for_task_update(&mut notify_rx, &rec.id, deadline).await;
            if let Ok(Some(updated)) = backend.get_task_record(&rec.id).await {
                rec = updated;
                if is_stream_stop_state(rec.state) {
                    break;
                }
            }
        }
    }

    Ok(rec.to_protocol_task(history_len))
}

async fn handle_rpc_inner(
    state: ServerState,
    target_agent_id: Option<String>,
    headers: HeaderMap,
    body: Result<Json<JsonRpcRequest>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    let req = match body {
        Ok(Json(r)) => r,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(JsonRpcResponse::err(
                    Value::Null,
                    ERR_PARSE_ERROR,
                    format!("Invalid JSON-RPC payload: {e}"),
                    None,
                )),
            )
                .into_response();
        }
    };
    let req_id = req.id.clone().unwrap_or(Value::Null);
    if req.jsonrpc != "2.0" {
        return (
            StatusCode::OK,
            Json(JsonRpcResponse::err(
                req_id,
                ERR_INVALID_REQUEST,
                "jsonrpc must be '2.0'",
                None,
            )),
        )
            .into_response();
    }

    match req.method.as_str() {
        "message/send" | "tasks/send" | "SendMessage" => {
            let params: MessageSendParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return (
                        StatusCode::OK,
                        Json(JsonRpcResponse::err(
                            req_id,
                            ERR_INVALID_PARAMS,
                            format!("Invalid message/send params: {e}"),
                            None,
                        )),
                    )
                        .into_response();
                }
            };
            let hop = parse_inbound_hop(&headers, params.metadata.as_ref());
            match execute_send_and_maybe_wait(&state.backend, target_agent_id, params, hop).await {
                Ok(task) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::ok(
                        req_id,
                        serde_json::to_value(task).unwrap_or(Value::Null),
                    )),
                )
                    .into_response(),
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, code, msg, None)),
                )
                    .into_response(),
            }
        }

        "message/stream" | "tasks/sendSubscribe" | "SendStreamingMessage" => {
            let params: MessageSendParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return (
                        StatusCode::OK,
                        Json(JsonRpcResponse::err(
                            req_id,
                            ERR_INVALID_PARAMS,
                            format!("Invalid message/stream params: {e}"),
                            None,
                        )),
                    )
                        .into_response();
                }
            };
            let hop = parse_inbound_hop(&headers, params.metadata.as_ref());
            let notify_rx = inbound_notify_tx().subscribe();
            match state
                .backend
                .dispatch_inbound_message(target_agent_id, params, hop)
                .await
            {
                Ok(rec) => build_task_sse_response(state.backend, Some(req_id), rec, notify_rx),
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, code, msg, None)),
                )
                    .into_response(),
            }
        }

        "tasks/get" | "GetTask" => {
            let params: TaskQueryParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return (
                        StatusCode::OK,
                        Json(JsonRpcResponse::err(
                            req_id,
                            ERR_INVALID_PARAMS,
                            format!("Invalid tasks/get params: {e}"),
                            None,
                        )),
                    )
                        .into_response();
                }
            };
            match state.backend.get_task_record(&params.id).await {
                Ok(Some(rec)) => {
                    let task = rec.to_protocol_task(params.history_length);
                    (
                        StatusCode::OK,
                        Json(JsonRpcResponse::ok(
                            req_id,
                            serde_json::to_value(task).unwrap_or(Value::Null),
                        )),
                    )
                        .into_response()
                }
                Ok(None) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(
                        req_id,
                        ERR_TASK_NOT_FOUND,
                        format!("Task not found: {}", params.id),
                        None,
                    )),
                )
                    .into_response(),
                Err(e) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, ERR_INTERNAL_ERROR, e, None)),
                )
                    .into_response(),
            }
        }

        "tasks/list" | "ListTasks" => {
            let params: TaskListParams = serde_json::from_value(req.params).unwrap_or_default();
            match state.backend.list_tasks(target_agent_id, params).await {
                Ok(res) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::ok(
                        req_id,
                        serde_json::to_value(res).unwrap_or(Value::Null),
                    )),
                )
                    .into_response(),
                Err(e) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, ERR_INTERNAL_ERROR, e, None)),
                )
                    .into_response(),
            }
        }

        "tasks/cancel" | "CancelTask" => {
            let task_id = req
                .params
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(task_id) = task_id else {
                return (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(
                        req_id,
                        ERR_INVALID_PARAMS,
                        "Missing task id",
                        None,
                    )),
                )
                    .into_response();
            };
            match state.backend.cancel_task_record(task_id).await {
                Ok(rec) => {
                    let task = rec.to_protocol_task(None);
                    (
                        StatusCode::OK,
                        Json(JsonRpcResponse::ok(
                            req_id,
                            serde_json::to_value(task).unwrap_or(Value::Null),
                        )),
                    )
                        .into_response()
                }
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, code, msg, None)),
                )
                    .into_response(),
            }
        }

        "tasks/resubscribe" | "SubscribeToTask" => {
            let task_id = req
                .params
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(task_id) = task_id else {
                return (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(
                        req_id,
                        ERR_INVALID_PARAMS,
                        "Missing task id",
                        None,
                    )),
                )
                    .into_response();
            };
            let notify_rx = inbound_notify_tx().subscribe();
            match state.backend.get_task_record(task_id).await {
                Ok(Some(rec)) => build_task_sse_response(state.backend, Some(req_id), rec, notify_rx),
                Ok(None) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(
                        req_id,
                        ERR_TASK_NOT_FOUND,
                        format!("Task not found: {task_id}"),
                        None,
                    )),
                )
                    .into_response(),
                Err(e) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, ERR_INTERNAL_ERROR, e, None)),
                )
                    .into_response(),
            }
        }

        "tasks/pushNotificationConfig/set" | "CreateTaskPushNotificationConfig" => {
            let cfg_req: TaskPushNotificationConfig = match serde_json::from_value(req.params) {
                Ok(c) => c,
                Err(e) => {
                    return (
                        StatusCode::OK,
                        Json(JsonRpcResponse::err(
                            req_id,
                            ERR_INVALID_PARAMS,
                            format!("Invalid pushNotificationConfig/set params: {e}"),
                            None,
                        )),
                    )
                        .into_response();
                }
            };
            match state
                .backend
                .set_push_config(&cfg_req.task_id, cfg_req.push_notification_config)
                .await
            {
                Ok(saved) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::ok(
                        req_id,
                        serde_json::to_value(saved).unwrap_or(Value::Null),
                    )),
                )
                    .into_response(),
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, code, msg, None)),
                )
                    .into_response(),
            }
        }

        "tasks/pushNotificationConfig/get" | "GetTaskPushNotificationConfig" => {
            let params: GetPushNotificationConfigParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return (
                        StatusCode::OK,
                        Json(JsonRpcResponse::err(
                            req_id,
                            ERR_INVALID_PARAMS,
                            format!("Invalid pushNotificationConfig/get params: {e}"),
                            None,
                        )),
                    )
                        .into_response();
                }
            };
            match state
                .backend
                .get_push_config(&params.id, params.push_notification_config_id)
                .await
            {
                Ok(found) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::ok(
                        req_id,
                        serde_json::to_value(found).unwrap_or(Value::Null),
                    )),
                )
                    .into_response(),
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, code, msg, None)),
                )
                    .into_response(),
            }
        }

        "tasks/pushNotificationConfig/list" | "ListTaskPushNotificationConfig" => {
            let task_id = req
                .params
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(task_id) = task_id else {
                return (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(
                        req_id,
                        ERR_INVALID_PARAMS,
                        "Missing task id",
                        None,
                    )),
                )
                    .into_response();
            };
            match state.backend.list_push_configs(task_id).await {
                Ok(list) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::ok(
                        req_id,
                        serde_json::to_value(list).unwrap_or(Value::Null),
                    )),
                )
                    .into_response(),
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, code, msg, None)),
                )
                    .into_response(),
            }
        }

        "tasks/pushNotificationConfig/delete" | "DeleteTaskPushNotificationConfig" => {
            let params: DeletePushNotificationConfigParams =
                match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(e) => {
                        return (
                            StatusCode::OK,
                            Json(JsonRpcResponse::err(
                                req_id,
                                ERR_INVALID_PARAMS,
                                format!("Invalid pushNotificationConfig/delete params: {e}"),
                                None,
                            )),
                        )
                            .into_response();
                    }
                };
            match state
                .backend
                .delete_push_config(&params.id, &params.push_notification_config_id)
                .await
            {
                Ok(()) => (StatusCode::OK, Json(JsonRpcResponse::ok(req_id, Value::Null)))
                    .into_response(),
                Err((code, msg)) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, code, msg, None)),
                )
                    .into_response(),
            }
        }

        "agent/getAuthenticatedExtendedCard" | "GetExtendedAgentCard" => {
            let card_res = match target_agent_id.as_deref() {
                Some(aid) => state
                    .backend
                    .local_agent_card(aid)
                    .await
                    .and_then(|opt| opt.ok_or_else(|| format!("Agent not found: {aid}"))),
                None => state.backend.hub_agent_card().await,
            };
            match card_res {
                Ok(card) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::ok(
                        req_id,
                        serde_json::to_value(card).unwrap_or(Value::Null),
                    )),
                )
                    .into_response(),
                Err(e) => (
                    StatusCode::OK,
                    Json(JsonRpcResponse::err(req_id, ERR_INTERNAL_ERROR, e, None)),
                )
                    .into_response(),
            }
        }

        other => (
            StatusCode::OK,
            Json(JsonRpcResponse::err(
                req_id,
                ERR_METHOD_NOT_FOUND,
                format!("Unsupported A2A method: {other}"),
                None,
            )),
        )
            .into_response(),
    }
}

// ── HTTP+JSON REST Binding Handlers (`/v1/...`) ──

fn rest_error(code: i64, msg: String) -> Response {
    let status = match code {
        ERR_TASK_NOT_FOUND => StatusCode::NOT_FOUND,
        ERR_TASK_NOT_CANCELABLE => StatusCode::CONFLICT,
        ERR_INVALID_PARAMS | ERR_INVALID_REQUEST | ERR_PARSE_ERROR => StatusCode::BAD_REQUEST,
        ERR_HOP_LIMIT_EXCEEDED => StatusCode::LOOP_DETECTED,
        ERR_SERVER_OVERLOADED => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, Json(json!({ "error": { "code": code, "message": msg } }))).into_response()
}

async fn handle_rest_send(
    AxumState(state): AxumState<ServerState>,
    headers: HeaderMap,
    body: Json<MessageSendParams>,
) -> Response {
    handle_rest_send_inner(state, None, headers, body.0, false).await
}

async fn handle_rest_agent_send(
    AxumState(state): AxumState<ServerState>,
    AxumPath(agent_id): AxumPath<String>,
    headers: HeaderMap,
    body: Json<MessageSendParams>,
) -> Response {
    handle_rest_send_inner(state, Some(agent_id), headers, body.0, false).await
}

async fn handle_rest_stream(
    AxumState(state): AxumState<ServerState>,
    headers: HeaderMap,
    body: Json<MessageSendParams>,
) -> Response {
    handle_rest_send_inner(state, None, headers, body.0, true).await
}

async fn handle_rest_agent_stream(
    AxumState(state): AxumState<ServerState>,
    AxumPath(agent_id): AxumPath<String>,
    headers: HeaderMap,
    body: Json<MessageSendParams>,
) -> Response {
    handle_rest_send_inner(state, Some(agent_id), headers, body.0, true).await
}

async fn handle_rest_send_inner(
    state: ServerState,
    target_agent_id: Option<String>,
    headers: HeaderMap,
    params: MessageSendParams,
    stream: bool,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    let hop = parse_inbound_hop(&headers, params.metadata.as_ref());
    if stream {
        let notify_rx = inbound_notify_tx().subscribe();
        match state
            .backend
            .dispatch_inbound_message(target_agent_id, params, hop)
            .await
        {
            Ok(rec) => build_task_sse_response(state.backend, None, rec, notify_rx),
            Err((code, msg)) => rest_error(code, msg),
        }
    } else {
        match execute_send_and_maybe_wait(&state.backend, target_agent_id, params, hop).await {
            Ok(task) => (StatusCode::OK, Json(task)).into_response(),
            Err((code, msg)) => rest_error(code, msg),
        }
    }
}

async fn handle_rest_list_tasks(
    AxumState(state): AxumState<ServerState>,
    headers: HeaderMap,
    AxumQuery(query): AxumQuery<TaskListParams>,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    match state.backend.list_tasks(None, query).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(e) => rest_error(ERR_INTERNAL_ERROR, e),
    }
}

async fn handle_rest_agent_list_tasks(
    AxumState(state): AxumState<ServerState>,
    AxumPath(agent_id): AxumPath<String>,
    headers: HeaderMap,
    AxumQuery(query): AxumQuery<TaskListParams>,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    match state.backend.list_tasks(Some(agent_id), query).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(e) => rest_error(ERR_INTERNAL_ERROR, e),
    }
}

async fn handle_rest_get_task(
    AxumState(state): AxumState<ServerState>,
    AxumPath(task_id): AxumPath<String>,
    headers: HeaderMap,
    AxumQuery(q): AxumQuery<HashMap<String, String>>,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    let history_len = q.get("historyLength").and_then(|v| v.parse::<u32>().ok());
    match state.backend.get_task_record(&task_id).await {
        Ok(Some(rec)) => (StatusCode::OK, Json(rec.to_protocol_task(history_len))).into_response(),
        Ok(None) => rest_error(ERR_TASK_NOT_FOUND, format!("Task not found: {task_id}")),
        Err(e) => rest_error(ERR_INTERNAL_ERROR, e),
    }
}

async fn handle_rest_task_action(
    AxumState(state): AxumState<ServerState>,
    AxumPath(task_and_action): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    if let Some(task_id) = task_and_action.strip_suffix(":cancel") {
        return match state.backend.cancel_task_record(task_id).await {
            Ok(rec) => (StatusCode::OK, Json(rec.to_protocol_task(None))).into_response(),
            Err((code, msg)) => rest_error(code, msg),
        };
    }
    if let Some(task_id) = task_and_action.strip_suffix(":subscribe") {
        let notify_rx = inbound_notify_tx().subscribe();
        return match state.backend.get_task_record(task_id).await {
            Ok(Some(rec)) => build_task_sse_response(state.backend, None, rec, notify_rx),
            Ok(None) => rest_error(ERR_TASK_NOT_FOUND, format!("Task not found: {task_id}")),
            Err(e) => rest_error(ERR_INTERNAL_ERROR, e),
        };
    }
    rest_error(
        ERR_METHOD_NOT_FOUND,
        format!("Unsupported task action: {task_and_action}"),
    )
}

async fn handle_rest_create_push_config(
    AxumState(state): AxumState<ServerState>,
    AxumPath(task_id): AxumPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    let cfg: PushNotificationConfig = if let Some(inner) = body.get("pushNotificationConfig") {
        match serde_json::from_value(inner.clone()) {
            Ok(c) => c,
            Err(e) => return rest_error(ERR_INVALID_PARAMS, e.to_string()),
        }
    } else {
        match serde_json::from_value(body) {
            Ok(c) => c,
            Err(e) => return rest_error(ERR_INVALID_PARAMS, e.to_string()),
        }
    };
    match state.backend.set_push_config(&task_id, cfg).await {
        Ok(saved) => (StatusCode::OK, Json(saved)).into_response(),
        Err((code, msg)) => rest_error(code, msg),
    }
}

async fn handle_rest_list_push_configs(
    AxumState(state): AxumState<ServerState>,
    AxumPath(task_id): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    match state.backend.list_push_configs(&task_id).await {
        Ok(list) => (StatusCode::OK, Json(list)).into_response(),
        Err((code, msg)) => rest_error(code, msg),
    }
}

async fn handle_rest_get_push_config(
    AxumState(state): AxumState<ServerState>,
    AxumPath((task_id, config_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    match state
        .backend
        .get_push_config(&task_id, Some(config_id))
        .await
    {
        Ok(found) => (StatusCode::OK, Json(found)).into_response(),
        Err((code, msg)) => rest_error(code, msg),
    }
}

async fn handle_rest_delete_push_config(
    AxumState(state): AxumState<ServerState>,
    AxumPath((task_id, config_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if let Err(unauth) = check_auth(state.backend.as_ref(), &headers).await {
        return unauth;
    }
    match state.backend.delete_push_config(&task_id, &config_id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err((code, msg)) => rest_error(code, msg),
    }
}

async fn handle_rest_agent_get_task(
    state: AxumState<ServerState>,
    AxumPath((_agent_id, task_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    query: AxumQuery<HashMap<String, String>>,
) -> Response {
    handle_rest_get_task(state, AxumPath(task_id), headers, query).await
}

async fn handle_rest_agent_task_action(
    state: AxumState<ServerState>,
    AxumPath((_agent_id, task_and_action)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    handle_rest_task_action(state, AxumPath(task_and_action), headers).await
}

async fn handle_rest_agent_create_push_config(
    state: AxumState<ServerState>,
    AxumPath((_agent_id, task_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Json<Value>,
) -> Response {
    handle_rest_create_push_config(state, AxumPath(task_id), headers, body).await
}

async fn handle_rest_agent_list_push_configs(
    state: AxumState<ServerState>,
    AxumPath((_agent_id, task_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    handle_rest_list_push_configs(state, AxumPath(task_id), headers).await
}

async fn handle_rest_agent_get_push_config(
    state: AxumState<ServerState>,
    AxumPath((_agent_id, task_id, config_id)): AxumPath<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    handle_rest_get_push_config(state, AxumPath((task_id, config_id)), headers).await
}

async fn handle_rest_agent_delete_push_config(
    state: AxumState<ServerState>,
    AxumPath((_agent_id, task_id, config_id)): AxumPath<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    handle_rest_delete_push_config(state, AxumPath((task_id, config_id)), headers).await
}

// ── SSE Event Builder ──

fn wrap_sse_payload(rpc_id: Option<&Value>, event_val: Value) -> Option<String> {
    let wrapped = match rpc_id {
        Some(id) => serde_json::to_value(JsonRpcResponse::ok(id.clone(), event_val)).ok()?,
        None => Some(event_val)?,
    };
    serde_json::to_string(&wrapped).ok()
}

fn build_task_sse_response(
    backend: Arc<dyn A2aBackend>,
    rpc_id: Option<Value>,
    initial: A2aTaskRecord,
    notify_rx: broadcast::Receiver<String>,
) -> Response {
    let Ok(permit) = waiter_semaphore().try_acquire_owned() else {
        let mut res = (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "error": {
                    "code": ERR_SERVER_OVERLOADED,
                    "message": "A2A 流式订阅连接数已达上限，请稍后重试",
                }
            })),
        )
            .into_response();
        res.headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
        return res;
    };

    struct StreamLoop {
        backend: Arc<dyn A2aBackend>,
        rpc_id: Option<Value>,
        task_id: String,
        context_id: String,
        last_state: Option<TaskState>,
        emitted_artifacts: usize,
        done: bool,
        deadline: Instant,
        notify_rx: broadcast::Receiver<String>,
        consecutive_db_errors: u8,
        pending_events: VecDeque<Result<SseEvent, Infallible>>,
        _permit: OwnedSemaphorePermit,
    }

    let mut initial_events = VecDeque::new();
    let initial_stop = is_stream_stop_state(initial.state);
    let first_status = TaskStatusUpdateEvent {
        kind: "status-update".into(),
        task_id: initial.id.clone(),
        context_id: initial.context_id.clone(),
        status: TaskStatus::now(initial.state, sse_status_message(&initial)),
        is_final: initial_stop,
        metadata: None,
    };
    let mut emitted_artifacts = 0usize;
    for art in &initial.artifacts {
        let ev = TaskArtifactUpdateEvent {
            kind: "artifact-update".into(),
            task_id: initial.id.clone(),
            context_id: initial.context_id.clone(),
            artifact: art.clone(),
            append: Some(false),
            last_chunk: Some(true),
            metadata: None,
        };
        if let Some(json_str) = wrap_sse_payload(
            rpc_id.as_ref(),
            serde_json::to_value(ev).unwrap_or(Value::Null),
        ) {
            initial_events.push_back(Ok(SseEvent::default().data(json_str)));
            emitted_artifacts += 1;
        }
    }
    if let Some(json_str) = wrap_sse_payload(
        rpc_id.as_ref(),
        serde_json::to_value(first_status).unwrap_or(Value::Null),
    ) {
        initial_events.push_back(Ok(SseEvent::default().data(json_str)));
    }

    let loop_state = StreamLoop {
        backend,
        rpc_id,
        task_id: initial.id,
        context_id: initial.context_id,
        last_state: Some(initial.state),
        emitted_artifacts,
        done: initial_stop,
        deadline: Instant::now() + STREAM_WAIT_CAP,
        notify_rx,
        consecutive_db_errors: 0,
        pending_events: initial_events,
        _permit: permit,
    };

    let stream = futures_util::stream::unfold(loop_state, |mut st| async move {
        if let Some(ev) = st.pending_events.pop_front() {
            return Some((ev, st));
        }
        if st.done {
            return None;
        }
        loop {
            wait_for_task_update(&mut st.notify_rx, &st.task_id, st.deadline).await;
            if Instant::now() >= st.deadline {
                st.done = true;
                let timeout_ev = TaskStatusUpdateEvent {
                    kind: "status-update".into(),
                    task_id: st.task_id.clone(),
                    context_id: st.context_id.clone(),
                    status: TaskStatus::now(st.last_state.unwrap_or(TaskState::Working), None),
                    is_final: false,
                    metadata: Some(json!({ "streamTimeout": true, "resumable": true })),
                };
                if let Some(json_str) = wrap_sse_payload(
                    st.rpc_id.as_ref(),
                    serde_json::to_value(timeout_ev).unwrap_or(Value::Null),
                ) {
                    return Some((Ok(SseEvent::default().data(json_str)), st));
                }
                return None;
            }
            let rec = match st.backend.get_task_record(&st.task_id).await {
                Ok(Some(rec)) => {
                    st.consecutive_db_errors = 0;
                    rec
                }
                Ok(None) => return None,
                Err(_) => {
                    st.consecutive_db_errors = st.consecutive_db_errors.saturating_add(1);
                    if st.consecutive_db_errors >= MAX_CONSECUTIVE_SSE_DB_ERRORS {
                        st.done = true;
                        let err_ev = TaskStatusUpdateEvent {
                            kind: "status-update".into(),
                            task_id: st.task_id.clone(),
                            context_id: st.context_id.clone(),
                            status: TaskStatus::now(
                                st.last_state.unwrap_or(TaskState::Working),
                                None,
                            ),
                            is_final: false,
                            metadata: Some(json!({ "transientError": true, "resumable": true })),
                        };
                        if let Some(json_str) = wrap_sse_payload(
                            st.rpc_id.as_ref(),
                            serde_json::to_value(err_ev).unwrap_or(Value::Null),
                        ) {
                            return Some((Ok(SseEvent::default().data(json_str)), st));
                        }
                        return None;
                    }
                    continue;
                }
            };
            if rec.artifacts.len() > st.emitted_artifacts {
                for art in rec.artifacts.iter().skip(st.emitted_artifacts) {
                    let ev = TaskArtifactUpdateEvent {
                        kind: "artifact-update".into(),
                        task_id: st.task_id.clone(),
                        context_id: st.context_id.clone(),
                        artifact: art.clone(),
                        append: Some(false),
                        last_chunk: Some(true),
                        metadata: None,
                    };
                    if let Some(json_str) = wrap_sse_payload(
                        st.rpc_id.as_ref(),
                        serde_json::to_value(ev).unwrap_or(Value::Null),
                    ) {
                        st.pending_events.push_back(Ok(SseEvent::default().data(json_str)));
                    }
                }
                st.emitted_artifacts = rec.artifacts.len();
            }
            let state_changed = st.last_state != Some(rec.state);
            let should_stop = is_stream_stop_state(rec.state);
            if state_changed || should_stop {
                st.last_state = Some(rec.state);
                if should_stop {
                    st.done = true;
                }
                let ev = TaskStatusUpdateEvent {
                    kind: "status-update".into(),
                    task_id: st.task_id.clone(),
                    context_id: st.context_id.clone(),
                    status: TaskStatus::now(rec.state, sse_status_message(&rec)),
                    is_final: should_stop,
                    metadata: None,
                };
                if let Some(json_str) = wrap_sse_payload(
                    st.rpc_id.as_ref(),
                    serde_json::to_value(ev).unwrap_or(Value::Null),
                ) {
                    st.pending_events.push_back(Ok(SseEvent::default().data(json_str)));
                }
            }
            if let Some(ev) = st.pending_events.pop_front() {
                return Some((ev, st));
            }
        }
    });

    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response()
}

/// Builds the Axum Router for the standard A2A HTTP Server (JSON-RPC 2.0 + HTTP+JSON REST + SSE + CORS).
pub fn build_router(backend: Arc<dyn A2aBackend>) -> Router {
    let state = ServerState { backend };
    Router::new()
        .route("/health", get(handle_health))
        // Well-known & REST Card Discovery
        .route("/.well-known/agent-card.json", get(handle_hub_agent_card))
        .route("/.well-known/agent.json", get(handle_hub_agent_card))
        .route("/v1/card", get(handle_hub_agent_card))
        .route("/a2a/agents", get(handle_list_agents))
        .route(
            "/a2a/agents/{agent_id}/.well-known/agent-card.json",
            get(handle_single_agent_card),
        )
        .route(
            "/a2a/agents/{agent_id}/.well-known/agent.json",
            get(handle_single_agent_card),
        )
        .route(
            "/a2a/agents/{agent_id}/v1/card",
            get(handle_single_agent_card),
        )
        // JSON-RPC 2.0 Endpoints
        .route("/", post(handle_rpc_root))
        .route("/a2a", post(handle_rpc_root))
        .route("/a2a/agents/{agent_id}", post(handle_rpc_agent))
        // HTTP+JSON REST Endpoints (Root)
        .route("/v1/message:send", post(handle_rest_send))
        .route("/v1/message:stream", post(handle_rest_stream))
        .route("/v1/tasks", get(handle_rest_list_tasks))
        .route(
            "/v1/tasks/{task_id}",
            get(handle_rest_get_task).post(handle_rest_task_action),
        )
        .route(
            "/v1/tasks/{task_id}/pushNotificationConfigs",
            post(handle_rest_create_push_config).get(handle_rest_list_push_configs),
        )
        .route(
            "/v1/tasks/{task_id}/pushNotificationConfigs/{config_id}",
            get(handle_rest_get_push_config).delete(handle_rest_delete_push_config),
        )
        // HTTP+JSON REST Endpoints (Per-Agent)
        .route(
            "/a2a/agents/{agent_id}/v1/message:send",
            post(handle_rest_agent_send),
        )
        .route(
            "/a2a/agents/{agent_id}/v1/message:stream",
            post(handle_rest_agent_stream),
        )
        .route(
            "/a2a/agents/{agent_id}/v1/tasks",
            get(handle_rest_agent_list_tasks),
        )
        .route(
            "/a2a/agents/{agent_id}/v1/tasks/{task_id}",
            get(handle_rest_agent_get_task).post(handle_rest_agent_task_action),
        )
        .route(
            "/a2a/agents/{agent_id}/v1/tasks/{task_id}/pushNotificationConfigs",
            post(handle_rest_agent_create_push_config).get(handle_rest_agent_list_push_configs),
        )
        .route(
            "/a2a/agents/{agent_id}/v1/tasks/{task_id}/pushNotificationConfigs/{config_id}",
            get(handle_rest_agent_get_push_config).delete(handle_rest_agent_delete_push_config),
        )
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn(cors_and_a2a_headers))
        .with_state(state)
}

// ── Managed Server Lifecycle ──

struct RunningServer {
    host: String,
    port: u16,
    started_at: i64,
    shutdown_tx: Option<oneshot::Sender<()>>,
    done_rx: Option<oneshot::Receiver<()>>,
}

static SERVER_HANDLE: Mutex<Option<RunningServer>> = Mutex::new(None);
static SERVER_LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static SERVER_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn set_last_error(err: Option<String>) {
    if let Ok(mut g) = SERVER_LAST_ERROR.lock() {
        *g = err;
    }
}

pub fn running_bind_info() -> Option<(String, u16, i64)> {
    SERVER_HANDLE
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|r| (r.host.clone(), r.port, r.started_at)))
}

async fn stop_server_inner_async() -> usize {
    let taken = SERVER_HANDLE.lock().ok().and_then(|mut g| g.take());
    let Some(mut running) = taken else {
        return 0;
    };
    if let Some(tx) = running.shutdown_tx.take() {
        let _ = tx.send(());
    }
    if let Some(done_rx) = running.done_rx.take() {
        let _ = tokio::time::timeout(SERVER_STOP_WAIT_CAP, done_rx).await;
    }
    1
}

async fn start_server_internal(
    app: AppHandle,
    allow_port_fallback: bool,
    force_restart: bool,
) -> Result<A2aServerStatus, String> {
    let _guard = SERVER_LOCK.lock().await;
    if !force_restart && running_bind_info().is_some() {
        return server_status(&app).await;
    }
    stop_server_inner_async().await;

    let app_for_cfg = app.clone();
    let cfg = tokio::task::spawn_blocking(move || {
        let db = app_for_cfg.state::<crate::wise_db::WiseDb>();
        let conn = db.conn();
        storage::load_server_config(&conn)
    })
    .await
    .map_err(|e| format!("读取 A2A 服务配置失败：{e}"))??;

    let bind_addr = format!("{}:{}", cfg.host, cfg.port);
    let listener = match tokio::net::TcpListener::bind(&bind_addr).await {
        Ok(l) => l,
        Err(e)
            if allow_port_fallback
                && e.kind() == std::io::ErrorKind::AddrInUse
                && cfg.port != 0 =>
        {
            let fallback_addr = format!("{}:0", cfg.host);
            match tokio::net::TcpListener::bind(&fallback_addr).await {
                Ok(l) => l,
                Err(fe) => {
                    let msg = format!("A2A 服务监听 {bind_addr}（及回退动态端口）失败：{fe}");
                    set_last_error(Some(msg.clone()));
                    return Err(msg);
                }
            }
        }
        Err(e) => {
            let msg = format!("A2A 服务监听 {bind_addr} 失败：{e}");
            set_last_error(Some(msg.clone()));
            return Err(msg);
        }
    };
    let actual_port = listener
        .local_addr()
        .map_err(|e| format!("读取监听端口失败：{e}"))?
        .port();
    let started_at = chrono::Utc::now().timestamp_millis();

    let backend: Arc<dyn A2aBackend> = Arc::new(TauriA2aBackend::new(app.clone(), actual_port));
    let router = build_router(backend);
    let (tx, rx) = oneshot::channel::<()>();
    let (done_tx, done_rx) = oneshot::channel::<()>();

    if let Ok(mut g) = SERVER_HANDLE.lock() {
        *g = Some(RunningServer {
            host: cfg.host.clone(),
            port: actual_port,
            started_at,
            shutdown_tx: Some(tx),
            done_rx: Some(done_rx),
        });
    }
    set_last_error(None);

    let host_clone = cfg.host.clone();
    tauri::async_runtime::spawn(async move {
        let serve = axum::serve(listener, router).with_graceful_shutdown(async move {
            let _ = rx.await;
        });
        if let Err(e) = serve.await {
            eprintln!("[wise-a2a] server error on {host_clone}:{actual_port}: {e}");
            set_last_error(Some(format!("A2A 服务异常退出：{e}")));
        }
        if let Ok(mut g) = SERVER_HANDLE.lock() {
            if g.as_ref().is_some_and(|r| r.started_at == started_at) {
                *g = None;
            }
        }
        let _ = done_tx.send(());
    });

    server_status(&app).await
}

pub async fn start_server(app: AppHandle) -> Result<A2aServerStatus, String> {
    start_server_internal(app, false, true).await
}

/// Ensures the local A2A server is running (starting it with port fallback if needed) and returns its bound port.
pub async fn ensure_running(app: &AppHandle) -> Result<u16, String> {
    if let Some((_, port, _)) = running_bind_info() {
        return Ok(port);
    }
    let status = start_server_internal(app.clone(), true, false).await?;
    Ok(status.port)
}

pub async fn stop_server(app: AppHandle) -> Result<A2aServerStatus, String> {
    let _guard = SERVER_LOCK.lock().await;
    stop_server_inner_async().await;
    server_status(&app).await
}

pub async fn shutdown_managed_server() -> usize {
    let _guard = SERVER_LOCK.lock().await;
    stop_server_inner_async().await
}

pub async fn server_status(app: &AppHandle) -> Result<A2aServerStatus, String> {
    let app_clone = app.clone();
    let (cfg, exposed_count) = tokio::task::spawn_blocking(move || {
        let db = app_clone.state::<crate::wise_db::WiseDb>();
        let conn = db.conn();
        let cfg = storage::load_server_config(&conn)?;
        let count = storage::list_exposed_local_agents(&conn, &cfg)?.len();
        Ok::<_, String>((cfg, count))
    })
    .await
    .map_err(|e| format!("读取 A2A 服务状态失败：{e}"))??;

    let running = running_bind_info();
    let (is_running, host, port, started_at) = match running {
        Some((h, p, ts)) => (true, h, p, Some(ts)),
        None => (false, cfg.host.clone(), cfg.port, None),
    };
    let base_url = cfg.effective_base_url(Some(port));
    let last_error = SERVER_LAST_ERROR.lock().ok().and_then(|g| g.clone());

    Ok(A2aServerStatus {
        running: is_running,
        host,
        port,
        card_url: format!("{base_url}{A2A_CARD_WELL_KNOWN_PATH}"),
        rpc_url: format!("{base_url}/a2a"),
        rest_url: format!("{base_url}/v1"),
        base_url,
        auth_mode: cfg.auth_mode,
        exposed_agent_count: exposed_count,
        started_at,
        last_error,
    })
}

/// Auto-starts the local A2A server on app launch if configured (`auto_start == true`) and reconciles orphaned tasks.
pub fn spawn_auto_start(app: AppHandle) {
    spawn_reconcile_orphaned_tasks_on_startup(app.clone());
    tauri::async_runtime::spawn(async move {
        let app_for_cfg = app.clone();
        let should_start = tokio::task::spawn_blocking(move || {
            let db = app_for_cfg.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            storage::load_server_config(&conn)
                .map(|c| c.auto_start || c.enabled)
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false);

        if should_start {
            if let Err(e) = start_server_internal(app, true, false).await {
                eprintln!("[wise-a2a] auto-start failed: {e}");
            }
        }
    });
}
