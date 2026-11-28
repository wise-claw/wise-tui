//! A2A SQLite 持久化层：外部 A2A 智能体目录、双向任务台账、推送通知配置、本地 A2A 服务配置。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::protocol::{
    extract_text_from_parts, AgentCard, AgentSkill, Artifact, Message, Part,
    PushNotificationAuthenticationInfo, PushNotificationConfig, Role, Task, TaskListParams,
    TaskListResult, TaskPushNotificationConfig, TaskState, TaskStatus, A2A_PROTOCOL_VERSION,
};

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4().simple())
}

// ── Remote Agents ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aRemoteAgent {
    pub id: String,
    pub name: String,
    pub description: String,
    pub endpoint_url: String,
    pub card_url: String,
    pub protocol_version: String,
    pub agent_card: AgentCard,
    pub auth_type: String,
    pub auth_header: String,
    pub auth_token: String,
    pub enabled: bool,
    pub last_synced_at: Option<i64>,
    pub last_status: String,
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SaveA2aRemoteAgentInput {
    pub id: Option<String>,
    pub name: String,
    pub description: String,
    pub endpoint_url: String,
    pub card_url: String,
    pub protocol_version: Option<String>,
    pub agent_card: Option<AgentCard>,
    pub auth_type: Option<String>,
    pub auth_header: Option<String>,
    pub auth_token: Option<String>,
    pub enabled: Option<bool>,
    pub last_synced_at: Option<i64>,
    pub last_status: Option<String>,
    pub last_error: Option<String>,
}

fn normalize_auth_type(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "bearer" => "bearer".into(),
        "api_key" | "apikey" => "api_key".into(),
        "custom_header" | "custom" => "custom_header".into(),
        _ => "none".into(),
    }
}

fn row_to_remote_agent(row: &rusqlite::Row<'_>) -> rusqlite::Result<A2aRemoteAgent> {
    let card_json: String = row.get(6)?;
    let agent_card = serde_json::from_str::<AgentCard>(&card_json).unwrap_or_default();
    Ok(A2aRemoteAgent {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        endpoint_url: row.get(3)?,
        card_url: row.get(4)?,
        protocol_version: row.get(5)?,
        agent_card,
        auth_type: row.get(7)?,
        auth_header: row.get(8)?,
        auth_token: row.get(9)?,
        enabled: row.get::<_, i64>(10)? != 0,
        last_synced_at: row.get(11)?,
        last_status: row.get(12)?,
        last_error: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

const REMOTE_AGENT_COLS: &str = "id, name, description, endpoint_url, card_url, protocol_version, \
    agent_card_json, auth_type, auth_header, auth_token, enabled, last_synced_at, last_status, \
    last_error, created_at, updated_at";

pub fn list_remote_agents(
    conn: &Connection,
    enabled_only: bool,
) -> Result<Vec<A2aRemoteAgent>, String> {
    let sql = if enabled_only {
        format!(
            "SELECT {REMOTE_AGENT_COLS} FROM a2a_remote_agents WHERE enabled = 1 ORDER BY updated_at DESC"
        )
    } else {
        format!("SELECT {REMOTE_AGENT_COLS} FROM a2a_remote_agents ORDER BY updated_at DESC")
    };
    let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_remote_agent)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

pub fn get_remote_agent(conn: &Connection, id: &str) -> Result<Option<A2aRemoteAgent>, String> {
    conn.query_row(
        &format!("SELECT {REMOTE_AGENT_COLS} FROM a2a_remote_agents WHERE id = ?1"),
        params![id],
        row_to_remote_agent,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn find_remote_agent_by_id_or_name(
    conn: &Connection,
    id_or_name: &str,
) -> Result<Option<A2aRemoteAgent>, String> {
    let needle = id_or_name.trim();
    if needle.is_empty() {
        return Ok(None);
    }
    if let Some(found) = get_remote_agent(conn, needle)? {
        return Ok(Some(found));
    }
    conn.query_row(
        &format!(
            "SELECT {REMOTE_AGENT_COLS} FROM a2a_remote_agents WHERE lower(name) = lower(?1) LIMIT 1"
        ),
        params![needle],
        row_to_remote_agent,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn upsert_remote_agent(
    conn: &Connection,
    input: &SaveA2aRemoteAgentInput,
) -> Result<A2aRemoteAgent, String> {
    let name = input.name.trim();
    if name.is_empty() {
        return Err("外部智能体名称不能为空".into());
    }
    let endpoint_url = input.endpoint_url.trim();
    if endpoint_url.is_empty() {
        return Err("A2A 端点地址不能为空".into());
    }
    let card_url = if input.card_url.trim().is_empty() {
        endpoint_url.to_string()
    } else {
        input.card_url.trim().to_string()
    };

    let now = now_ms();
    let existing = match input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => get_remote_agent(conn, id)?,
        None => None,
    };
    let id = existing
        .as_ref()
        .map(|a| a.id.clone())
        .or_else(|| {
            input
                .id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| new_id("a2a-agent"));
    let created_at = existing.as_ref().map(|a| a.created_at).unwrap_or(now);

    let mut card = input
        .agent_card
        .clone()
        .or_else(|| existing.as_ref().map(|a| a.agent_card.clone()))
        .unwrap_or_default();
    if card.name.trim().is_empty() {
        card.name = name.to_string();
    }
    if card.url.trim().is_empty() {
        card.url = endpoint_url.to_string();
    }
    let protocol_version = input
        .protocol_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let v = card.protocol_version.trim();
            (!v.is_empty()).then(|| v.to_string())
        })
        .unwrap_or_else(|| A2A_PROTOCOL_VERSION.to_string());
    card.protocol_version = protocol_version.clone();

    let auth_type = normalize_auth_type(
        input
            .auth_type
            .as_deref()
            .or_else(|| existing.as_ref().map(|a| a.auth_type.as_str()))
            .unwrap_or("none"),
    );
    let auth_header = input
        .auth_header
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| existing.as_ref().map(|a| a.auth_header.clone()))
        .unwrap_or_else(|| {
            if auth_type == "api_key" {
                "X-API-Key".into()
            } else {
                "Authorization".into()
            }
        });
    let auth_token = input
        .auth_token
        .clone()
        .or_else(|| existing.as_ref().map(|a| a.auth_token.clone()))
        .unwrap_or_default();
    let enabled = input
        .enabled
        .or_else(|| existing.as_ref().map(|a| a.enabled))
        .unwrap_or(true);
    let last_synced_at = input
        .last_synced_at
        .or_else(|| existing.as_ref().and_then(|a| a.last_synced_at));
    let last_status = input
        .last_status
        .clone()
        .or_else(|| existing.as_ref().map(|a| a.last_status.clone()))
        .unwrap_or_else(|| "unknown".into());
    let last_error = if input.last_status.as_deref() == Some("online") {
        None
    } else {
        input
            .last_error
            .clone()
            .or_else(|| existing.as_ref().and_then(|a| a.last_error.clone()))
    };

    let card_json = serde_json::to_string(&card).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO a2a_remote_agents (
            id, name, description, endpoint_url, card_url, protocol_version,
            agent_card_json, auth_type, auth_header, auth_token, enabled,
            last_synced_at, last_status, last_error, created_at, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            endpoint_url = excluded.endpoint_url,
            card_url = excluded.card_url,
            protocol_version = excluded.protocol_version,
            agent_card_json = excluded.agent_card_json,
            auth_type = excluded.auth_type,
            auth_header = excluded.auth_header,
            auth_token = excluded.auth_token,
            enabled = excluded.enabled,
            last_synced_at = excluded.last_synced_at,
            last_status = excluded.last_status,
            last_error = excluded.last_error,
            updated_at = excluded.updated_at",
        params![
            id,
            name,
            input.description.trim(),
            endpoint_url,
            card_url,
            protocol_version,
            card_json,
            auth_type,
            auth_header,
            auth_token,
            if enabled { 1 } else { 0 },
            last_synced_at,
            last_status,
            last_error,
            created_at,
            now,
        ],
    )
    .map_err(|e| e.to_string())?;

    get_remote_agent(conn, &id)?.ok_or_else(|| "保存外部 A2A 智能体后未找到记录".into())
}

pub fn update_remote_agent_sync_status(
    conn: &Connection,
    id: &str,
    card: Option<&AgentCard>,
    endpoint_url: Option<&str>,
    card_url: Option<&str>,
    status: &str,
    error: Option<&str>,
) -> Result<A2aRemoteAgent, String> {
    let existing = get_remote_agent(conn, id)?
        .ok_or_else(|| format!("外部 A2A 智能体不存在：{id}"))?;
    let now = now_ms();
    let new_card = card.cloned().unwrap_or(existing.agent_card);
    let new_name = if !new_card.name.trim().is_empty() && card.is_some() {
        new_card.name.clone()
    } else {
        existing.name
    };
    let new_desc = if !new_card.description.trim().is_empty() && card.is_some() {
        new_card.description.clone()
    } else {
        existing.description
    };
    let new_endpoint = endpoint_url.unwrap_or(&existing.endpoint_url).to_string();
    let new_card_url = card_url.unwrap_or(&existing.card_url).to_string();
    let new_proto = if !new_card.protocol_version.trim().is_empty() {
        new_card.protocol_version.clone()
    } else {
        existing.protocol_version
    };
    let card_json = serde_json::to_string(&new_card).map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE a2a_remote_agents SET
            name = ?2, description = ?3, endpoint_url = ?4, card_url = ?5,
            protocol_version = ?6, agent_card_json = ?7, last_synced_at = ?8,
            last_status = ?9, last_error = ?10, updated_at = ?8
         WHERE id = ?1",
        params![
            id,
            new_name,
            new_desc,
            new_endpoint,
            new_card_url,
            new_proto,
            card_json,
            now,
            status,
            error,
        ],
    )
    .map_err(|e| e.to_string())?;
    get_remote_agent(conn, id)?.ok_or_else(|| "更新外部 A2A 智能体失败".into())
}

pub fn delete_remote_agent(conn: &Connection, id: &str) -> Result<(), String> {
    let n = conn
        .execute("DELETE FROM a2a_remote_agents WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err(format!("外部 A2A 智能体不存在：{id}"));
    }
    Ok(())
}

// ── A2A Tasks Ledger ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aTaskRecord {
    pub id: String,
    /// `outbound` (Wise -> remote A2A agent) or `inbound` (external client -> Wise agent).
    pub direction: String,
    pub remote_agent_id: Option<String>,
    pub remote_agent_name: Option<String>,
    pub local_agent_id: Option<String>,
    pub context_id: String,
    pub remote_task_id: Option<String>,
    pub requirement_id: Option<String>,
    pub state: TaskState,
    pub request_text: String,
    pub response_text: String,
    pub messages: Vec<Message>,
    pub artifacts: Vec<Artifact>,
    pub error_message: Option<String>,
    pub metadata: Value,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl A2aTaskRecord {
    pub fn to_protocol_task(&self, history_length: Option<u32>) -> Task {
        self.to_protocol_task_opts(history_length, true)
    }

    pub fn into_protocol_task_opts(
        self,
        history_length: Option<u32>,
        include_artifacts: bool,
    ) -> Task {
        let mut history = self.messages;
        if let Some(limit) = history_length {
            let limit = limit as usize;
            if history.len() > limit {
                history = history.split_off(history.len() - limit);
            }
        }
        let status_msg = if !self.response_text.trim().is_empty() {
            Some(Message::agent_text(
                self.response_text,
                Some(self.context_id.clone()),
                Some(self.id.clone()),
            ))
        } else if let Some(err) = self.error_message.filter(|s| !s.trim().is_empty()) {
            Some(Message::agent_text(
                err,
                Some(self.context_id.clone()),
                Some(self.id.clone()),
            ))
        } else {
            None
        };
        let ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(self.updated_at)
            .map(|dt| dt.to_rfc3339());
        Task {
            kind: "task".into(),
            id: self.id,
            context_id: self.context_id,
            status: TaskStatus {
                state: self.state,
                message: status_msg,
                timestamp: ts,
            },
            artifacts: if include_artifacts {
                self.artifacts
            } else {
                Vec::new()
            },
            history,
            metadata: if self.metadata.is_null() {
                None
            } else {
                Some(self.metadata)
            },
        }
    }

    pub fn to_protocol_task_opts(
        &self,
        history_length: Option<u32>,
        include_artifacts: bool,
    ) -> Task {
        self.clone()
            .into_protocol_task_opts(history_length, include_artifacts)
    }
}

const TASK_COLS: &str = "id, direction, remote_agent_id, remote_agent_name, local_agent_id, \
    context_id, remote_task_id, requirement_id, state, request_text, response_text, \
    messages_json, artifacts_json, error_message, metadata_json, duration_ms, created_at, updated_at";

fn row_to_task(row: &rusqlite::Row<'_>) -> rusqlite::Result<A2aTaskRecord> {
    let state_str: String = row.get(8)?;
    let messages_json: String = row.get(11)?;
    let artifacts_json: String = row.get(12)?;
    let metadata_json: String = row.get(14)?;
    Ok(A2aTaskRecord {
        id: row.get(0)?,
        direction: row.get(1)?,
        remote_agent_id: row.get(2)?,
        remote_agent_name: row.get(3)?,
        local_agent_id: row.get(4)?,
        context_id: row.get(5)?,
        remote_task_id: row.get(6)?,
        requirement_id: row.get(7)?,
        state: TaskState::parse(&state_str),
        request_text: row.get(9)?,
        response_text: row.get(10)?,
        messages: serde_json::from_str(&messages_json).unwrap_or_default(),
        artifacts: serde_json::from_str(&artifacts_json).unwrap_or_default(),
        error_message: row.get(13)?,
        metadata: serde_json::from_str(&metadata_json).unwrap_or_else(|_| json!({})),
        duration_ms: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
    })
}

pub fn save_task_record(conn: &Connection, task: &A2aTaskRecord) -> Result<A2aTaskRecord, String> {
    let messages_json = serde_json::to_string(&task.messages).map_err(|e| e.to_string())?;
    let artifacts_json = serde_json::to_string(&task.artifacts).map_err(|e| e.to_string())?;
    let metadata_json = serde_json::to_string(&task.metadata).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO a2a_tasks (
            id, direction, remote_agent_id, remote_agent_name, local_agent_id,
            context_id, remote_task_id, requirement_id, state, request_text, response_text,
            messages_json, artifacts_json, error_message, metadata_json, duration_ms, created_at, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)
         ON CONFLICT(id) DO UPDATE SET
            remote_task_id = COALESCE(excluded.remote_task_id, a2a_tasks.remote_task_id),
            requirement_id = COALESCE(excluded.requirement_id, a2a_tasks.requirement_id),
            state = excluded.state,
            request_text = excluded.request_text,
            response_text = excluded.response_text,
            messages_json = excluded.messages_json,
            artifacts_json = excluded.artifacts_json,
            error_message = excluded.error_message,
            metadata_json = excluded.metadata_json,
            duration_ms = COALESCE(excluded.duration_ms, a2a_tasks.duration_ms),
            updated_at = excluded.updated_at",
        params![
            task.id,
            task.direction,
            task.remote_agent_id,
            task.remote_agent_name,
            task.local_agent_id,
            task.context_id,
            task.remote_task_id,
            task.requirement_id,
            task.state.as_str(),
            task.request_text,
            task.response_text,
            messages_json,
            artifacts_json,
            task.error_message,
            metadata_json,
            task.duration_ms,
            task.created_at,
            task.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    get_task_record(conn, &task.id)?.ok_or_else(|| "保存 A2A 任务后未找到记录".into())
}

pub fn get_task_record(conn: &Connection, id: &str) -> Result<Option<A2aTaskRecord>, String> {
    conn.query_row(
        &format!("SELECT {TASK_COLS} FROM a2a_tasks WHERE id = ?1"),
        params![id],
        row_to_task,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn list_task_records(
    conn: &Connection,
    direction: Option<&str>,
    remote_agent_id: Option<&str>,
    limit: usize,
) -> Result<Vec<A2aTaskRecord>, String> {
    let limit = limit.clamp(1, 200) as i64;
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {TASK_COLS} FROM a2a_tasks
             WHERE (?1 IS NULL OR direction = ?1)
               AND (?2 IS NULL OR remote_agent_id = ?2)
             ORDER BY updated_at DESC LIMIT ?3"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![direction, remote_agent_id, limit], row_to_task)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// Lists non-terminal A2A tasks ordered oldest-first so maintenance reconciliation never starves older pending tasks.
pub fn list_non_terminal_task_records(
    conn: &Connection,
    direction: Option<&str>,
    limit: usize,
) -> Result<Vec<A2aTaskRecord>, String> {
    let limit = limit.clamp(1, 500) as i64;
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {TASK_COLS} FROM a2a_tasks
             WHERE state NOT IN ('completed', 'canceled', 'failed', 'rejected')
               AND (?1 IS NULL OR direction = ?1)
             ORDER BY updated_at ASC LIMIT ?2"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![direction, limit], row_to_task)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

/// Fails orphaned outbound A2A tasks that never received a remote task ID (e.g. app crash or kill mid-request).
pub fn reconcile_orphaned_outbound_tasks(
    conn: &Connection,
    max_age_ms: i64,
) -> Result<usize, String> {
    let now = now_ms();
    let cutoff = now.saturating_sub(max_age_ms.max(0));
    let updated = conn
        .execute(
            "UPDATE a2a_tasks
             SET state = 'failed',
                 error_message = COALESCE(error_message, '出站 A2A 请求中断或应用重启，未收到远端任务确认'),
                 duration_ms = COALESCE(duration_ms, MAX(0, ?1 - created_at)),
                 updated_at = ?1
             WHERE direction = 'outbound'
               AND state IN ('submitted', 'working')
               AND (remote_task_id IS NULL OR trim(remote_task_id) = '')
               AND updated_at <= ?2",
            params![now, cutoff],
        )
        .map_err(|e| e.to_string())?;
    Ok(updated)
}

/// Paginated `tasks/list` query for inbound A2A server requests.
pub fn list_inbound_protocol_tasks(
    conn: &Connection,
    local_agent_id: Option<&str>,
    params: &TaskListParams,
) -> Result<TaskListResult, String> {
    let page_size = params.page_size.unwrap_or(20).clamp(1, 100);
    let offset: usize = params
        .page_token
        .as_deref()
        .and_then(|t| t.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let status_filter = params
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(TaskState::parse);
    let ctx_filter = params
        .context_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {TASK_COLS} FROM a2a_tasks
             WHERE direction = 'inbound'
               AND (?1 IS NULL OR local_agent_id = ?1)
               AND (?2 IS NULL OR context_id = ?2)
             ORDER BY updated_at DESC"
        ))
        .map_err(|e| e.to_string())?;
    let all_rows = stmt
        .query_map(params![local_agent_id, ctx_filter], row_to_task)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut filtered = Vec::new();
    for mut item in all_rows {
        if !item.state.is_terminal() {
            if let Ok(Some(synced)) = sync_inbound_task_from_collab(conn, &item.id) {
                item = synced;
            }
        }
        if let Some(sf) = status_filter {
            if item.state != sf {
                continue;
            }
        }
        filtered.push(item);
    }

    let total_size = filtered.len() as u32;
    let include_artifacts = params.include_artifacts.unwrap_or(true);
    let page_items: Vec<Task> = filtered
        .into_iter()
        .skip(offset)
        .take(page_size as usize)
        .map(|r| r.into_protocol_task_opts(params.history_length, include_artifacts))
        .collect();
    let next_offset = offset + page_items.len();
    let next_page_token = if (next_offset as u32) < total_size {
        next_offset.to_string()
    } else {
        String::new()
    };

    Ok(TaskListResult {
        tasks: page_items,
        next_page_token,
        page_size,
        total_size,
    })
}

/// Deletes completed / canceled / failed / rejected tasks from `a2a_tasks`.
pub fn clear_finished_tasks(
    conn: &Connection,
    direction: Option<&str>,
) -> Result<usize, String> {
    let deleted = conn
        .execute(
            "DELETE FROM a2a_tasks
             WHERE state IN ('completed', 'canceled', 'failed', 'rejected')
               AND (?1 IS NULL OR direction = ?1)",
            params![direction],
        )
        .map_err(|e| e.to_string())?;
    let _ = conn.execute(
        "DELETE FROM a2a_push_notification_configs
         WHERE task_id NOT IN (SELECT id FROM a2a_tasks)",
        [],
    );
    Ok(deleted)
}

pub fn find_inbound_task_ids_for_requirement(
    conn: &Connection,
    requirement_id: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare_cached("SELECT id FROM a2a_tasks WHERE direction = 'inbound' AND requirement_id = ?1")
        .map_err(|e| e.to_string())?;
    let ids = stmt
        .query_map(params![requirement_id], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(ids)
}

/// Deterministically maps `(agent_id, context_id)` to a persistent `agent_threads` row (`kind = 'handoff'`)
/// so multi-turn inbound A2A conversations automatically share conversation history on global agents.
pub fn ensure_a2a_global_thread(
    conn: &Connection,
    agent_id: &str,
    context_id: &str,
    preview_text: &str,
) -> Result<Option<String>, String> {
    // Only create if `agent_threads` table exists (always true in Wise production DB).
    let has_table: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'agent_threads'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_table {
        return Ok(None);
    }

    let mut hasher = Sha256::new();
    hasher.update(agent_id.as_bytes());
    hasher.update(b":");
    hasher.update(context_id.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    let thread_id = format!("a2a-thr-{}", &digest[..20]);
    let now = now_ms();
    let title = format!("A2A 会话 · {}", context_id.chars().take(24).collect::<String>());
    let preview: String = preview_text.chars().take(120).collect();

    conn.execute(
        "INSERT INTO agent_threads (
            id, agent_id, title, kind, pinned, archived, last_message_preview, run_count, created_at, updated_at
         ) VALUES (?1, ?2, ?3, 'handoff', 0, 0, ?4, 0, ?5, ?5)
         ON CONFLICT(id) DO UPDATE SET
            last_message_preview = excluded.last_message_preview,
            updated_at = excluded.updated_at",
        params![thread_id, agent_id, title, preview, now],
    )
    .map_err(|e| e.to_string())?;

    Ok(Some(thread_id))
}

/// Synchronizes an inbound A2A task's state/response/artifacts from its linked Wise `collab_requirement`.
pub fn sync_inbound_task_from_collab(
    conn: &Connection,
    task_id: &str,
) -> Result<Option<A2aTaskRecord>, String> {
    let Some(mut rec) = get_task_record(conn, task_id)? else {
        return Ok(None);
    };
    if rec.direction != "inbound" {
        return Ok(Some(rec));
    }
    let Some(req_id) = rec.requirement_id.clone() else {
        return Ok(Some(rec));
    };

    let req_row: Option<(String, String)> = conn
        .query_row(
            "SELECT business_status, control_status FROM collab_requirements WHERE id = ?1",
            params![req_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let Some((business_status, control_status)) = req_row else {
        if !rec.state.is_terminal() {
            let now = now_ms();
            rec.state = TaskState::Failed;
            rec.error_message = Some("关联的协作需求不存在或已被清理".into());
            rec.updated_at = now;
            if rec.duration_ms.is_none() {
                rec.duration_ms = Some((now - rec.created_at).max(0));
            }
            rec = save_task_record(conn, &rec)?;
        }
        return Ok(Some(rec));
    };

    let latest_task_state: Option<String> = conn
        .query_row(
            "SELECT state FROM collab_tasks WHERE requirement_id = ?1 ORDER BY updated_at DESC LIMIT 1",
            params![req_id],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);

    let open_decision: Option<(String, String)> = conn
        .query_row(
            "SELECT kind, title FROM collab_decisions WHERE requirement_id = ?1 AND state = 'open' ORDER BY created_at DESC LIMIT 1",
            params![req_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .unwrap_or(None);

    let pending_approval_title: Option<String> = conn
        .query_row(
            "SELECT title FROM agent_approvals WHERE requirement_id = ?1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
            params![req_id],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);

    // Inspect latest attempt output for reply text / summary / failure / duration.
    let attempt_row: Option<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<i64>,
    )> = conn
        .query_row(
            "SELECT a.state, a.result, a.result_json, a.reported_json, a.started_at, a.finished_at
             FROM collab_attempts a
             WHERE a.requirement_id = ?1
             ORDER BY a.created_at DESC LIMIT 1",
            params![req_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let mut extracted_reply: Option<String> = None;
    let mut extracted_error: Option<String> = None;
    let mut attempt_state: Option<String> = None;
    let mut attempt_result: Option<String> = None;
    let mut computed_duration: Option<i64> = rec.duration_ms;
    if let Some((astate, aresult, result_json, reported_json, started_at, finished_at)) = attempt_row
    {
        attempt_state = Some(astate);
        attempt_result = aresult;
        if let (Some(s), Some(f)) = (started_at, finished_at) {
            computed_duration = Some((f - s).max(0));
        }
        if let Some(raw) = result_json.as_deref() {
            if let Ok(v) = serde_json::from_str::<Value>(raw) {
                extracted_reply = v
                    .get("reply")
                    .or_else(|| v.get("summary"))
                    .or_else(|| v.get("output"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                extracted_error = v
                    .get("failureReason")
                    .or_else(|| v.get("message"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
            }
        }
        if extracted_reply.is_none() {
            if let Some(raw) = reported_json.as_deref() {
                if let Ok(v) = serde_json::from_str::<Value>(raw) {
                    let status_val = v.get("status").and_then(Value::as_str);
                    let summary_val = v
                        .get("summary")
                        .or_else(|| v.get("reply"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    if status_val == Some("failed") {
                        if extracted_error.is_none() {
                            extracted_error = summary_val;
                        }
                    } else {
                        extracted_reply = summary_val;
                    }
                }
            }
        }
    }

    let is_budget_exhausted = open_decision
        .as_ref()
        .is_some_and(|(kind, _)| kind == "attempt_budget");

    let next_state = if matches!(control_status.as_str(), "cancelled" | "cancelling") {
        TaskState::Canceled
    } else if matches!(business_status.as_str(), "done" | "verifying") {
        TaskState::Completed
    } else if pending_approval_title.is_some()
        || matches!(business_status.as_str(), "blocked" | "needs_decision")
        || attempt_result.as_deref() == Some("blocked")
        || (open_decision.is_some() && !is_budget_exhausted)
    {
        TaskState::InputRequired
    } else if business_status == "failed"
        || latest_task_state.as_deref() == Some("failed")
        || is_budget_exhausted
    {
        TaskState::Failed
    } else if matches!(attempt_state.as_deref(), Some("running") | Some("claimed"))
        || latest_task_state.as_deref() == Some("running")
    {
        TaskState::Working
    } else if attempt_state.as_deref() == Some("finished")
        && (attempt_result.as_deref() == Some("succeeded") || extracted_reply.is_some())
    {
        TaskState::Completed
    } else if attempt_state.as_deref() == Some("failed") {
        TaskState::Failed
    } else {
        rec.state
    };

    let mut changed = next_state != rec.state || computed_duration != rec.duration_ms;
    rec.state = next_state;
    rec.duration_ms = computed_duration;

    if next_state == TaskState::Failed {
        let err_msg = extracted_error
            .or_else(|| open_decision.map(|(_, title)| title))
            .unwrap_or_else(|| "Wise 智能体执行任务失败".into());
        if rec.error_message.as_deref() != Some(err_msg.as_str()) {
            rec.error_message = Some(err_msg);
            changed = true;
        }
    } else if next_state == TaskState::InputRequired && extracted_reply.is_none() {
        if let Some(title) = pending_approval_title.or_else(|| open_decision.map(|(_, t)| t)) {
            extracted_reply = Some(format!("等待人工确认：{title}"));
        }
    }

    if let Some(reply) = extracted_reply {
        if reply != rec.response_text {
            rec.response_text = reply.clone();
            changed = true;
            if let Some(art) = rec
                .artifacts
                .iter_mut()
                .find(|a| a.name.as_deref() == Some("response"))
            {
                art.parts = vec![Part::text(reply.clone())];
            } else {
                rec.artifacts.push(Artifact {
                    artifact_id: new_id("art"),
                    name: Some("response".into()),
                    description: Some("Wise Agent Response".into()),
                    parts: vec![Part::text(reply.clone())],
                    metadata: None,
                });
            }
            let last_is_same = rec
                .messages
                .last()
                .map(|m| m.role == Role::Agent && extract_text_from_parts(&m.parts) == reply)
                .unwrap_or(false);
            if !last_is_same {
                rec.messages.push(Message::agent_text(
                    reply,
                    Some(rec.context_id.clone()),
                    Some(rec.id.clone()),
                ));
            }
        }
    }

    // Sync any published Wise collaboration artifacts (`collab_artifact_versions`) as structured A2A DataParts.
    if let Ok(mut stmt) = conn.prepare_cached(
        "SELECT v.id, a.name, a.kind, v.version, v.commit_sha, v.endpoint, v.contract_json
         FROM collab_artifact_versions v
         JOIN collab_artifacts a ON a.id = v.artifact_id
         WHERE v.requirement_id = ?1 AND v.is_draft = 0
         ORDER BY v.version ASC",
    ) {
        if let Ok(rows) = stmt.query_map(params![req_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, String>(6)?,
            ))
        }) {
            for item in rows.flatten() {
                let (vid, name, kind, ver, sha, endpoint, contract_raw) = item;
                let art_id = format!("collab-art-{vid}");
                if !rec.artifacts.iter().any(|a| a.artifact_id == art_id) {
                    let contract: Value = serde_json::from_str(&contract_raw).unwrap_or(Value::Null);
                    rec.artifacts.push(Artifact {
                        artifact_id: art_id,
                        name: Some(name),
                        description: Some(format!("Wise 交付包 ({kind} v{ver})")),
                        parts: vec![Part::data(json!({
                            "kind": kind,
                            "version": ver,
                            "commitSha": sha,
                            "endpoint": endpoint,
                            "contract": contract,
                        }))],
                        metadata: None,
                    });
                    changed = true;
                }
            }
        }
    }

    if changed {
        rec.updated_at = now_ms();
        if rec.duration_ms.is_none() && rec.state.is_terminal() {
            rec.duration_ms = Some((rec.updated_at - rec.created_at).max(0));
        }
        rec = save_task_record(conn, &rec)?;
    }
    Ok(Some(rec))
}

// ── Push Notification Config Storage ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aPushNotificationRecord {
    pub id: String,
    pub task_id: String,
    pub url: String,
    pub token: String,
    pub auth_schemes: Vec<String>,
    pub auth_credentials: String,
    pub last_delivery_status: Option<String>,
    pub last_delivery_error: Option<String>,
    pub last_delivered_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl A2aPushNotificationRecord {
    pub fn to_protocol(&self) -> TaskPushNotificationConfig {
        let authentication = if self.auth_schemes.is_empty() && self.auth_credentials.is_empty() {
            None
        } else {
            Some(PushNotificationAuthenticationInfo {
                schemes: self.auth_schemes.clone(),
                credentials: (!self.auth_credentials.is_empty())
                    .then(|| self.auth_credentials.clone()),
            })
        };
        TaskPushNotificationConfig {
            task_id: self.task_id.clone(),
            push_notification_config: PushNotificationConfig {
                id: Some(self.id.clone()),
                url: self.url.clone(),
                token: (!self.token.is_empty()).then(|| self.token.clone()),
                authentication,
            },
        }
    }
}

fn row_to_push_config(row: &rusqlite::Row<'_>) -> rusqlite::Result<A2aPushNotificationRecord> {
    let schemes_json: String = row.get(4)?;
    Ok(A2aPushNotificationRecord {
        id: row.get(0)?,
        task_id: row.get(1)?,
        url: row.get(2)?,
        token: row.get(3)?,
        auth_schemes: serde_json::from_str(&schemes_json).unwrap_or_default(),
        auth_credentials: row.get(5)?,
        last_delivery_status: row.get(6)?,
        last_delivery_error: row.get(7)?,
        last_delivered_at: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

const PUSH_COLS: &str = "id, task_id, url, token, auth_schemes_json, auth_credentials, \
    last_delivery_status, last_delivery_error, last_delivered_at, created_at, updated_at";

pub fn save_push_notification_config(
    conn: &Connection,
    task_id: &str,
    cfg: &PushNotificationConfig,
) -> Result<A2aPushNotificationRecord, String> {
    let url = cfg.url.trim();
    if url.is_empty() {
        return Err("pushNotificationConfig.url 不能为空".into());
    }
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("无效的推送回调 URL：{e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("推送回调 URL 仅支持 http/https".into());
    }
    let id = cfg
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("pnc-{task_id}"));
    let token = cfg.token.as_deref().unwrap_or("").trim().to_string();
    let schemes = cfg
        .authentication
        .as_ref()
        .map(|a| a.schemes.clone())
        .unwrap_or_default();
    let credentials = cfg
        .authentication
        .as_ref()
        .and_then(|a| a.credentials.as_deref())
        .unwrap_or("")
        .to_string();
    let schemes_json = serde_json::to_string(&schemes).map_err(|e| e.to_string())?;
    let now = now_ms();

    conn.execute(
        "INSERT INTO a2a_push_notification_configs (
            id, task_id, url, token, auth_schemes_json, auth_credentials, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
         ON CONFLICT(id) DO UPDATE SET
            task_id = excluded.task_id,
            url = excluded.url,
            token = excluded.token,
            auth_schemes_json = excluded.auth_schemes_json,
            auth_credentials = excluded.auth_credentials,
            updated_at = excluded.updated_at",
        params![id, task_id, url, token, schemes_json, credentials, now],
    )
    .map_err(|e| e.to_string())?;

    get_push_notification_config(conn, task_id, Some(&id))?
        .ok_or_else(|| "保存推送通知配置后未找到记录".into())
}

pub fn get_push_notification_config(
    conn: &Connection,
    task_id: &str,
    config_id: Option<&str>,
) -> Result<Option<A2aPushNotificationRecord>, String> {
    if let Some(cid) = config_id.map(str::trim).filter(|s| !s.is_empty()) {
        conn.query_row(
            &format!("SELECT {PUSH_COLS} FROM a2a_push_notification_configs WHERE task_id = ?1 AND id = ?2"),
            params![task_id, cid],
            row_to_push_config,
        )
        .optional()
        .map_err(|e| e.to_string())
    } else {
        conn.query_row(
            &format!(
                "SELECT {PUSH_COLS} FROM a2a_push_notification_configs WHERE task_id = ?1 ORDER BY updated_at DESC LIMIT 1"
            ),
            params![task_id],
            row_to_push_config,
        )
        .optional()
        .map_err(|e| e.to_string())
    }
}

pub fn list_push_notification_configs(
    conn: &Connection,
    task_id: &str,
) -> Result<Vec<A2aPushNotificationRecord>, String> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT {PUSH_COLS} FROM a2a_push_notification_configs WHERE task_id = ?1 ORDER BY created_at ASC"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![task_id], row_to_push_config)
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

pub fn delete_push_notification_config(
    conn: &Connection,
    task_id: &str,
    config_id: &str,
) -> Result<bool, String> {
    let n = conn
        .execute(
            "DELETE FROM a2a_push_notification_configs WHERE task_id = ?1 AND id = ?2",
            params![task_id, config_id],
        )
        .map_err(|e| e.to_string())?;
    Ok(n > 0)
}

pub fn record_push_delivery_result(
    conn: &Connection,
    config_id: &str,
    status: &str,
    error: Option<&str>,
) -> Result<(), String> {
    let now = now_ms();
    conn.execute(
        "UPDATE a2a_push_notification_configs
         SET last_delivery_status = ?2, last_delivery_error = ?3, last_delivered_at = ?4, updated_at = ?4
         WHERE id = ?1",
        params![config_id, status, error, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

// ── Local A2A Server Config ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aServerConfig {
    pub enabled: bool,
    pub auto_start: bool,
    pub host: String,
    pub port: u16,
    /// `none` | `bearer` | `api_key`
    pub auth_mode: String,
    pub auth_token: String,
    pub expose_all_enabled: bool,
    pub exposed_agent_ids: Vec<String>,
    pub default_agent_id: Option<String>,
    pub public_base_url: Option<String>,
    pub updated_at: i64,
}

impl Default for A2aServerConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_start: true,
            host: "127.0.0.1".into(),
            port: 9321,
            auth_mode: "none".into(),
            auth_token: String::new(),
            expose_all_enabled: true,
            exposed_agent_ids: Vec::new(),
            default_agent_id: None,
            public_base_url: None,
            updated_at: 0,
        }
    }
}

impl A2aServerConfig {
    pub fn effective_base_url(&self, actual_port: Option<u16>) -> String {
        if let Some(public) = self
            .public_base_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return public.trim_end_matches('/').to_string();
        }
        self.loopback_base_url(actual_port)
    }

    /// Direct loopback base URL used when Wise sessions or agents interconnect locally via A2A.
    pub fn loopback_base_url(&self, actual_port: Option<u16>) -> String {
        let host = if self.host.trim().is_empty()
            || self.host == "0.0.0.0"
            || self.host == "::"
            || self.host == "[::]"
        {
            "127.0.0.1"
        } else {
            self.host.trim()
        };
        let port = actual_port.unwrap_or(self.port);
        format!("http://{host}:{port}")
    }
}

pub fn load_server_config(conn: &Connection) -> Result<A2aServerConfig, String> {
    let row = conn
        .query_row(
            "SELECT enabled, auto_start, host, port, auth_mode, auth_token,
                    expose_all_enabled, exposed_agent_ids_json, default_agent_id,
                    public_base_url, updated_at
             FROM a2a_server_config WHERE id = 1",
            [],
            |r| {
                let ids_json: String = r.get(7)?;
                Ok(A2aServerConfig {
                    enabled: r.get::<_, i64>(0)? != 0,
                    auto_start: r.get::<_, i64>(1)? != 0,
                    host: r.get(2)?,
                    port: r.get::<_, i64>(3)?.clamp(1, 65535) as u16,
                    auth_mode: r.get(4)?,
                    auth_token: r.get(5)?,
                    expose_all_enabled: r.get::<_, i64>(6)? != 0,
                    exposed_agent_ids: serde_json::from_str(&ids_json).unwrap_or_default(),
                    default_agent_id: r.get(8)?,
                    public_base_url: r.get(9)?,
                    updated_at: r.get(10)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(row.unwrap_or_default())
}

pub fn save_server_config(
    conn: &Connection,
    mut cfg: A2aServerConfig,
) -> Result<A2aServerConfig, String> {
    cfg.host = cfg.host.trim().to_string();
    if cfg.host.is_empty() {
        cfg.host = "127.0.0.1".into();
    }
    if cfg.port == 0 {
        cfg.port = 9321;
    }
    cfg.auth_mode = match cfg.auth_mode.trim().to_ascii_lowercase().as_str() {
        "bearer" => "bearer".into(),
        "api_key" | "apikey" => "api_key".into(),
        _ => "none".into(),
    };
    cfg.auth_token = cfg.auth_token.trim().to_string();
    cfg.public_base_url = cfg
        .public_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/').to_string());
    cfg.default_agent_id = cfg
        .default_agent_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    cfg.updated_at = now_ms();
    let ids_json = serde_json::to_string(&cfg.exposed_agent_ids).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO a2a_server_config (
            id, enabled, auto_start, host, port, auth_mode, auth_token,
            expose_all_enabled, exposed_agent_ids_json, default_agent_id,
            public_base_url, updated_at
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET
            enabled = excluded.enabled,
            auto_start = excluded.auto_start,
            host = excluded.host,
            port = excluded.port,
            auth_mode = excluded.auth_mode,
            auth_token = excluded.auth_token,
            expose_all_enabled = excluded.expose_all_enabled,
            exposed_agent_ids_json = excluded.exposed_agent_ids_json,
            default_agent_id = excluded.default_agent_id,
            public_base_url = excluded.public_base_url,
            updated_at = excluded.updated_at",
        params![
            if cfg.enabled { 1 } else { 0 },
            if cfg.auto_start { 1 } else { 0 },
            cfg.host,
            cfg.port as i64,
            cfg.auth_mode,
            cfg.auth_token,
            if cfg.expose_all_enabled { 1 } else { 0 },
            ids_json,
            cfg.default_agent_id,
            cfg.public_base_url,
            cfg.updated_at,
        ],
    )
    .map_err(|e| e.to_string())?;
    load_server_config(conn)
}

/// Builds the effective A2A skills list for a Wise local agent profile (active revision + bot-local skills).
fn collect_local_agent_skills(
    conn: &Connection,
    profile: &crate::collaboration::agents::AgentProfile,
) -> (String, String, Vec<AgentSkill>) {
    let active_cfg = if profile.active_revision > 0 {
        crate::collaboration::agents::get_revision(conn, &profile.id, profile.active_revision)
            .map(|r| r.config)
            .unwrap_or_else(|_| profile.draft.clone())
    } else {
        profile.draft.clone()
    };
    let scope = if active_cfg.scope == "global" {
        "global".to_string()
    } else {
        "repository".to_string()
    };
    let engine_id = active_cfg.engine_id.clone();
    let mut skills = Vec::new();
    for sb in &active_cfg.skill_bindings {
        if sb.id.trim().is_empty() {
            continue;
        }
        skills.push(AgentSkill {
            id: sb.id.clone(),
            name: if sb.label.trim().is_empty() {
                sb.id.clone()
            } else {
                sb.label.clone()
            },
            description: format!("Wise 智能体「{}」绑定的技能：{}", profile.name, sb.label),
            tags: vec!["skill".into(), scope.clone()],
            examples: vec![],
            input_modes: vec!["text/plain".into(), "application/json".into()],
            output_modes: vec!["text/plain".into(), "application/json".into()],
        });
    }
    if scope == "global" {
        if let Ok(local_skills) = crate::collaboration::bot_workbench::list_bot_local_skills(&profile.id)
        {
            for ls in local_skills {
                if skills.iter().any(|s| s.id == ls.slug) {
                    continue;
                }
                skills.push(AgentSkill {
                    id: ls.slug.clone(),
                    name: if ls.name.trim().is_empty() {
                        ls.slug
                    } else {
                        ls.name
                    },
                    description: ls.description,
                    tags: vec!["bot-skill".into(), "global".into()],
                    examples: vec![],
                    input_modes: vec!["text/plain".into(), "application/json".into()],
                    output_modes: vec!["text/plain".into(), "application/json".into()],
                });
            }
        }
    }
    (scope, engine_id, skills)
}

/// Lists exposed local Wise agents (from `repository_agent_profiles`) along with derived A2A skills.
pub fn list_exposed_local_agents(
    conn: &Connection,
    cfg: &A2aServerConfig,
) -> Result<Vec<(String, String, String, String, Vec<AgentSkill>)>, String> {
    let has_profiles: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'repository_agent_profiles'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if !has_profiles {
        return Ok(Vec::new());
    }
    let profiles =
        crate::collaboration::agents::list_agents(conn, false).map_err(|e| e.message)?;
    let mut out = Vec::new();
    for p in profiles {
        if p.status != "enabled" {
            continue;
        }
        if !cfg.expose_all_enabled && !cfg.exposed_agent_ids.iter().any(|id| id == &p.id) {
            continue;
        }
        let (scope, _engine_id, skills) = collect_local_agent_skills(conn, &p);
        out.push((p.id, p.name, p.description, scope, skills));
    }
    Ok(out)
}

// ── Global A2A Peer Network (Wise Local Agents + External A2A Agents) ──

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aPeerAgent {
    /// Unified peer ID: `local:<agent_id>` for Wise-created agents, `<id>` for external A2A agents.
    pub id: String,
    /// `"local"` (created in Wise) or `"remote"` (external A2A agent).
    pub source: String,
    pub local_agent_id: Option<String>,
    pub name: String,
    pub description: String,
    /// `"global"` | `"repository"` | `"external"`
    pub scope: String,
    pub engine_id: Option<String>,
    pub endpoint_url: String,
    pub card_url: String,
    pub protocol_version: String,
    pub streaming: bool,
    pub exposed: bool,
    pub enabled: bool,
    pub status: String,
    pub skills: Vec<AgentSkill>,
    pub agent_card: AgentCard,
}

#[derive(Debug, Clone)]
pub struct ResolvedA2aTarget {
    /// Stored in `a2a_tasks.remote_agent_id` (`local:<id>` or external `a2a-agent-...` or `url:<url>`).
    pub peer_id: String,
    pub name: String,
    pub source: String,
    pub target_local_agent_id: Option<String>,
    pub endpoint_url: String,
    pub auth_type: String,
    pub auth_header: String,
    pub auth_token: String,
    pub streaming: bool,
    pub enabled: bool,
}

/// Lists all A2A peers across Wise: Wise-created agents (`source = "local"`) + external A2A agents (`source = "remote"`).
pub fn list_global_a2a_peers(
    conn: &Connection,
    actual_port: Option<u16>,
    enabled_only: bool,
) -> Result<Vec<A2aPeerAgent>, String> {
    let cfg = load_server_config(conn)?;
    let base_url = cfg.effective_base_url(actual_port);
    let mut peers = Vec::new();

    let has_profiles: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'repository_agent_profiles'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);

    if has_profiles {
        let profiles =
            crate::collaboration::agents::list_agents(conn, false).map_err(|e| e.message)?;
        for p in profiles {
            if p.status == "archived" {
                continue;
            }
            let is_enabled = p.status == "enabled";
            let is_exposed = is_enabled
                && (cfg.expose_all_enabled || cfg.exposed_agent_ids.iter().any(|id| id == &p.id));
            if enabled_only && !is_exposed {
                continue;
            }
            let (scope, engine_id, skills) = collect_local_agent_skills(conn, &p);
            let card = super::protocol::build_local_agent_card(
                &base_url,
                &cfg.auth_mode,
                &p.id,
                &p.name,
                &p.description,
                &scope,
                skills,
            );
            let card_skills = card.skills.clone();
            peers.push(A2aPeerAgent {
                id: format!("local:{}", p.id),
                source: "local".into(),
                local_agent_id: Some(p.id.clone()),
                name: p.name,
                description: p.description,
                scope,
                engine_id: Some(engine_id),
                endpoint_url: format!("{base_url}/a2a/agents/{}", p.id),
                card_url: format!("{base_url}/a2a/agents/{}/.well-known/agent-card.json", p.id),
                protocol_version: card.protocol_version.clone(),
                streaming: card.capabilities.streaming,
                exposed: is_exposed,
                enabled: is_enabled,
                status: if is_exposed {
                    "online".into()
                } else {
                    p.status.clone()
                },
                skills: card_skills,
                agent_card: card,
            });
        }
    }

    let remotes = list_remote_agents(conn, enabled_only)?;
    for r in remotes {
        let skills = r.agent_card.skills.clone();
        peers.push(A2aPeerAgent {
            id: r.id,
            source: "remote".into(),
            local_agent_id: None,
            name: r.name,
            description: r.description,
            scope: "external".into(),
            engine_id: None,
            endpoint_url: r.endpoint_url,
            card_url: r.card_url,
            protocol_version: r.protocol_version,
            streaming: r.agent_card.capabilities.streaming,
            exposed: r.enabled,
            enabled: r.enabled,
            status: r.last_status,
            skills,
            agent_card: r.agent_card,
        });
    }

    Ok(peers)
}

/// Resolves a target A2A reference (`local:<id>`, Wise `agent_id`, external `remote_agent_id`, direct URL, or agent `name`)
/// so any Wise-created agent or external A2A agent can be invoked uniformly over A2A.
pub fn resolve_a2a_target(
    conn: &Connection,
    actual_port: Option<u16>,
    target_ref: &str,
) -> Result<Option<ResolvedA2aTarget>, String> {
    let needle = target_ref.trim();
    if needle.is_empty() {
        return Ok(None);
    }

    let cfg = load_server_config(conn)?;
    let loopback_base = cfg.loopback_base_url(actual_port);
    let local_auth_header = if cfg.auth_mode == "api_key" {
        "X-API-Key".to_string()
    } else {
        "Authorization".to_string()
    };

    let build_local_target = |p: &crate::collaboration::agents::AgentProfile| -> ResolvedA2aTarget {
        let is_exposed = p.status == "enabled"
            && (cfg.expose_all_enabled || cfg.exposed_agent_ids.iter().any(|id| id == &p.id));
        ResolvedA2aTarget {
            peer_id: format!("local:{}", p.id),
            name: p.name.clone(),
            source: "local".into(),
            target_local_agent_id: Some(p.id.clone()),
            endpoint_url: format!("{loopback_base}/a2a/agents/{}", p.id),
            auth_type: cfg.auth_mode.clone(),
            auth_header: local_auth_header.clone(),
            auth_token: cfg.auth_token.clone(),
            streaming: true,
            enabled: is_exposed,
        }
    };

    // 1. Explicit `local:<agent_id>` prefix
    if let Some(local_id) = needle.strip_prefix("local:").map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(profile) = crate::collaboration::agents::get_agent(conn, local_id) {
            if profile.status != "archived" {
                return Ok(Some(build_local_target(&profile)));
            }
        }
        return Ok(None);
    }

    // 2. Exact external remote agent ID
    if let Some(remote) = get_remote_agent(conn, needle)? {
        return Ok(Some(ResolvedA2aTarget {
            peer_id: remote.id,
            name: remote.name,
            source: "remote".into(),
            target_local_agent_id: None,
            endpoint_url: remote.endpoint_url,
            auth_type: remote.auth_type,
            auth_header: remote.auth_header,
            auth_token: remote.auth_token,
            streaming: remote.agent_card.capabilities.streaming,
            enabled: remote.enabled,
        }));
    }

    // 3. Exact Wise local agent ID (`repository_agent_profiles.id`)
    let has_profiles: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'repository_agent_profiles'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(false);
    if has_profiles {
        if let Ok(profile) = crate::collaboration::agents::get_agent(conn, needle) {
            if profile.status != "archived" {
                return Ok(Some(build_local_target(&profile)));
            }
        }
    }

    // 4. Direct HTTP(S) endpoint URL
    if needle.starts_with("http://") || needle.starts_with("https://") {
        if reqwest::Url::parse(needle).is_ok() {
            return Ok(Some(ResolvedA2aTarget {
                peer_id: format!("url:{needle}"),
                name: needle.to_string(),
                source: "url".into(),
                target_local_agent_id: None,
                endpoint_url: needle.to_string(),
                auth_type: "none".into(),
                auth_header: "Authorization".into(),
                auth_token: String::new(),
                streaming: false,
                enabled: true,
            }));
        }
    }

    // 5. Case-insensitive name match: prefer enabled Wise local agents first, then external remote agents
    if has_profiles {
        if let Ok(profiles) = crate::collaboration::agents::list_agents(conn, false) {
            if let Some(found) = profiles
                .iter()
                .find(|p| p.status == "enabled" && p.name.eq_ignore_ascii_case(needle) || (p.status == "enabled" && p.name.trim().to_lowercase() == needle.to_lowercase()))
                .or_else(|| {
                    profiles.iter().find(|p| {
                        p.status != "archived"
                            && p.name.trim().to_lowercase() == needle.to_lowercase()
                    })
                })
            {
                return Ok(Some(build_local_target(found)));
            }
        }
    }

    if let Some(remote) = find_remote_agent_by_id_or_name(conn, needle)? {
        return Ok(Some(ResolvedA2aTarget {
            peer_id: remote.id,
            name: remote.name,
            source: "remote".into(),
            target_local_agent_id: None,
            endpoint_url: remote.endpoint_url,
            auth_type: remote.auth_type,
            auth_header: remote.auth_header,
            auth_token: remote.auth_token,
            streaming: remote.agent_card.capabilities.streaming,
            enabled: remote.enabled,
        }));
    }

    Ok(None)
}
