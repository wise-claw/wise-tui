//! Tauri IPC 命令：全局 A2A 智能体网络（Wise 本地智能体 + 外部 A2A 智能体）、发现、调用、任务追踪与本地 A2A 服务端控制。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use super::client::{
    self, assemble_message_parts, resolve_outbound_file_part, A2aAuthConfig, A2aOutboundFileSpec,
    DiscoveredAgentCard,
};
use super::protocol::{
    build_hub_agent_card, build_local_agent_card, extract_text_from_parts, AgentCard, Message,
    PushNotificationConfig, TaskState, MAX_A2A_HOP_DEPTH,
};
use super::server::{self, A2aServerStatus, A2A_TASK_EVENT};
use super::storage::{
    self, A2aPeerAgent, A2aRemoteAgent, A2aServerConfig, A2aTaskRecord, ResolvedA2aTarget,
    SaveA2aRemoteAgentInput,
};

async fn with_db<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&rusqlite::Connection) -> Result<T, String> + Send + 'static,
{
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let db = app.state::<crate::wise_db::WiseDb>();
        let conn = db.conn();
        f(&conn)
    })
    .await
    .map_err(|e| format!("数据库任务执行失败：{e}"))?
}

fn auth_from_agent(agent: &A2aRemoteAgent) -> A2aAuthConfig {
    A2aAuthConfig {
        auth_type: agent.auth_type.clone(),
        auth_header: agent.auth_header.clone(),
        auth_token: agent.auth_token.clone(),
    }
}

fn auth_from_target(target: &ResolvedA2aTarget) -> A2aAuthConfig {
    A2aAuthConfig {
        auth_type: target.auth_type.clone(),
        auth_header: target.auth_header.clone(),
        auth_token: target.auth_token.clone(),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct A2aDiscoverInput {
    pub url: String,
    #[serde(default)]
    pub auth: Option<A2aAuthConfig>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct A2aSendMessageInput {
    /// Target Wise local agent (`<id>`, `local:<id>`, `<name>`) or external A2A agent (`<id>`, `<name>`, or URL).
    pub remote_agent_id: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub files: Option<Vec<A2aOutboundFileSpec>>,
    #[serde(default)]
    pub context_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub stream: Option<bool>,
    #[serde(default)]
    pub blocking: Option<bool>,
    #[serde(default)]
    pub local_agent_id: Option<String>,
    #[serde(default)]
    pub push_notification_config: Option<PushNotificationConfig>,
    #[serde(default)]
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentCardPreview {
    pub agent_id: String,
    pub name: String,
    pub card_url: String,
    pub rpc_url: String,
    pub rest_url: String,
    pub card: AgentCard,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalA2aCardsPayload {
    pub base_url: String,
    pub hub_card_url: String,
    pub hub_rpc_url: String,
    pub hub_rest_url: String,
    pub auth_mode: String,
    pub hub_card: AgentCard,
    pub agents: Vec<LocalAgentCardPreview>,
}

#[tauri::command]
pub(crate) async fn a2a_list_remote_agents(
    app: AppHandle,
    enabled_only: Option<bool>,
) -> Result<Vec<A2aRemoteAgent>, String> {
    let only = enabled_only.unwrap_or(false);
    with_db(&app, move |conn| storage::list_remote_agents(conn, only)).await
}

#[tauri::command]
pub(crate) async fn a2a_list_global_peers(
    app: AppHandle,
    enabled_only: Option<bool>,
) -> Result<Vec<A2aPeerAgent>, String> {
    let only = enabled_only.unwrap_or(false);
    let actual_port = server::running_bind_info().map(|(_, p, _)| p);
    with_db(&app, move |conn| {
        storage::list_global_a2a_peers(conn, actual_port, only)
    })
    .await
}

#[tauri::command]
pub(crate) async fn a2a_discover_remote_agent(
    input: A2aDiscoverInput,
) -> Result<DiscoveredAgentCard, String> {
    let auth = input.auth.unwrap_or_default();
    client::discover_agent_card(&input.url, &auth).await
}

#[tauri::command]
pub(crate) async fn a2a_save_remote_agent(
    app: AppHandle,
    input: SaveA2aRemoteAgentInput,
) -> Result<A2aRemoteAgent, String> {
    with_db(&app, move |conn| storage::upsert_remote_agent(conn, &input)).await
}

#[tauri::command]
pub(crate) async fn a2a_delete_remote_agent(
    app: AppHandle,
    agent_id: String,
) -> Result<(), String> {
    with_db(&app, move |conn| storage::delete_remote_agent(conn, &agent_id)).await
}

#[tauri::command]
pub(crate) async fn a2a_refresh_remote_agent(
    app: AppHandle,
    agent_id: String,
) -> Result<A2aRemoteAgent, String> {
    let aid = agent_id.clone();
    let agent = with_db(&app, move |conn| storage::get_remote_agent(conn, &aid))
        .await?
        .ok_or_else(|| format!("外部 A2A 智能体不存在：{agent_id}"))?;

    let probe_url = if !agent.card_url.trim().is_empty() {
        agent.card_url.clone()
    } else {
        agent.endpoint_url.clone()
    };
    let auth = auth_from_agent(&agent);

    match client::discover_agent_card(&probe_url, &auth).await {
        Ok(discovered) => {
            let aid = agent_id.clone();
            with_db(&app, move |conn| {
                storage::update_remote_agent_sync_status(
                    conn,
                    &aid,
                    Some(&discovered.card),
                    Some(&discovered.endpoint_url),
                    Some(&discovered.card_url),
                    "online",
                    None,
                )
            })
            .await
        }
        Err(err) => {
            let aid = agent_id.clone();
            let err_clone = err.clone();
            let _ = with_db(&app, move |conn| {
                storage::update_remote_agent_sync_status(
                    conn,
                    &aid,
                    None,
                    None,
                    None,
                    "error",
                    Some(&err_clone),
                )
            })
            .await;
            Err(err)
        }
    }
}

#[tauri::command]
pub(crate) async fn a2a_send_message(
    app: AppHandle,
    input: A2aSendMessageInput,
) -> Result<A2aTaskRecord, String> {
    let file_specs = input.files.clone().unwrap_or_default();
    let file_parts = if file_specs.is_empty() {
        Vec::new()
    } else {
        tokio::task::spawn_blocking(move || {
            file_specs
                .iter()
                .map(resolve_outbound_file_part)
                .collect::<Result<Vec<_>, String>>()
        })
        .await
        .map_err(|e| format!("读取出站附件任务异常：{e}"))??
    };
    let parts = assemble_message_parts(&input.message, input.data.as_ref(), file_parts)?;
    let request_summary = extract_text_from_parts(&parts);

    let initial_port = server::running_bind_info().map(|(_, p, _)| p);
    let target_ref = input.remote_agent_id.clone();
    let mut target = with_db(&app, move |conn| {
        storage::resolve_a2a_target(conn, initial_port, &target_ref)
    })
    .await?
    .ok_or_else(|| format!("未找到目标 A2A 智能体：{}", input.remote_agent_id))?;

    if !target.enabled {
        return Err(format!(
            "目标智能体「{}」当前未启用或未开放 A2A 访问，请先启用后再调用",
            target.name
        ));
    }

    if let (Some(sender_id), Some(receiver_id)) = (
        input.local_agent_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        target.target_local_agent_id.as_deref(),
    ) {
        if sender_id == receiver_id {
            return Err("不能通过 A2A 调用当前智能体自身，请指定其他目标智能体".into());
        }
    }

    // If routing to a Wise-created local agent, ensure the local A2A HTTP bus is live and bind exact loopback port.
    if target.source == "local" {
        let actual_port = server::ensure_running(&app).await?;
        let target_ref_re = target.peer_id.clone();
        if let Some(refreshed) = with_db(&app, move |conn| {
            storage::resolve_a2a_target(conn, Some(actual_port), &target_ref_re)
        })
        .await?
        {
            target = refreshed;
        }
    }

    let prev_hop = input
        .metadata
        .as_ref()
        .and_then(|m| m.get("wiseHopDepth"))
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    let next_hop = prev_hop.saturating_add(1);
    if next_hop > MAX_A2A_HOP_DEPTH {
        return Err(format!(
            "A2A 智能体互联调用已超过最大跳数上限（{MAX_A2A_HOP_DEPTH} 跳），请终止循环委派"
        ));
    }

    let mut effective_meta = input.metadata.clone().unwrap_or_else(|| json!({}));
    if effective_meta.is_object() {
        effective_meta["wiseHopDepth"] = json!(next_hop);
        effective_meta["peerSource"] = json!(target.source);
        if let Some(ref sender) = input.local_agent_id {
            effective_meta["senderAgentId"] = json!(sender);
        }
    }

    let auth = auth_from_target(&target);
    let now = chrono::Utc::now().timestamp_millis();
    let local_record_id = format!("a2a-out-{}", uuid::Uuid::new_v4().simple());
    let ctx_id = input
        .context_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("ctx-{}", uuid::Uuid::new_v4().simple()));

    let use_stream = input.stream.unwrap_or(target.streaming);
    let blocking = input.blocking.unwrap_or(true);

    let user_msg = Message::user_parts(
        parts.clone(),
        Some(ctx_id.clone()),
        input.task_id.clone(),
    );

    let initial_rec = A2aTaskRecord {
        id: local_record_id.clone(),
        direction: "outbound".into(),
        remote_agent_id: Some(target.peer_id.clone()),
        remote_agent_name: Some(target.name.clone()),
        local_agent_id: input.local_agent_id.clone(),
        context_id: ctx_id.clone(),
        remote_task_id: input.task_id.clone(),
        requirement_id: None,
        state: TaskState::Working,
        request_text: request_summary,
        response_text: String::new(),
        messages: vec![user_msg],
        artifacts: Vec::new(),
        error_message: None,
        metadata: effective_meta.clone(),
        duration_ms: None,
        created_at: now,
        updated_at: now,
    };

    let init_to_save = initial_rec.clone();
    with_db(&app, move |conn| storage::save_task_record(conn, &init_to_save)).await?;

    let _ = app.emit(
        A2A_TASK_EVENT,
        json!({
            "kind": "outbound-started",
            "localTaskId": local_record_id,
            "remoteAgentId": target.peer_id,
            "contextId": ctx_id,
            "state": TaskState::Working,
        }),
    );

    let mut outcome_res = if use_stream {
        let app_emit = app.clone();
        let rec_id_emit = local_record_id.clone();
        let remote_id_emit = target.peer_id.clone();
        client::stream_parts(
            &target.endpoint_url,
            &auth,
            parts.clone(),
            Some(&ctx_id),
            input.task_id.as_deref(),
            input.push_notification_config.clone(),
            Some(effective_meta.clone()),
            move |chunk| {
                let _ = app_emit.emit(
                    A2A_TASK_EVENT,
                    json!({
                        "kind": "stream-chunk",
                        "localTaskId": rec_id_emit,
                        "remoteAgentId": remote_id_emit,
                        "chunk": chunk,
                    }),
                );
            },
        )
        .await
    } else {
        client::send_parts(
            &target.endpoint_url,
            &auth,
            parts.clone(),
            Some(&ctx_id),
            input.task_id.as_deref(),
            blocking,
            input.push_notification_config.clone(),
            Some(effective_meta.clone()),
        )
        .await
    };

    // If a local A2A bus call failed at TCP connect (e.g. local server restarted on a new port), re-ensure and retry once.
    if let Err(ref first_err) = outcome_res {
        if target.source == "local"
            && (first_err.contains("error sending request")
                || first_err.contains("tcp connect error")
                || first_err.contains("Connection refused")
                || first_err.contains("connection refused")
                || first_err.contains("connection closed before message completed"))
        {
            if let Ok(rebound_port) = server::ensure_running(&app).await {
                let target_ref_re = target.peer_id.clone();
                if let Ok(Some(refreshed)) = with_db(&app, move |conn| {
                    storage::resolve_a2a_target(conn, Some(rebound_port), &target_ref_re)
                })
                .await
                {
                    let retry_auth = auth_from_target(&refreshed);
                    outcome_res = if use_stream {
                        let app_emit = app.clone();
                        let rec_id_emit = local_record_id.clone();
                        let remote_id_emit = refreshed.peer_id.clone();
                        client::stream_parts(
                            &refreshed.endpoint_url,
                            &retry_auth,
                            parts,
                            Some(&ctx_id),
                            input.task_id.as_deref(),
                            input.push_notification_config.clone(),
                            Some(effective_meta),
                            move |chunk| {
                                let _ = app_emit.emit(
                                    A2A_TASK_EVENT,
                                    json!({
                                        "kind": "stream-chunk",
                                        "localTaskId": rec_id_emit,
                                        "remoteAgentId": remote_id_emit,
                                        "chunk": chunk,
                                    }),
                                );
                            },
                        )
                        .await
                    } else {
                        client::send_parts(
                            &refreshed.endpoint_url,
                            &retry_auth,
                            parts,
                            Some(&ctx_id),
                            input.task_id.as_deref(),
                            blocking,
                            input.push_notification_config.clone(),
                            Some(effective_meta),
                        )
                        .await
                    };
                }
            }
        }
    }

    let finished_at = chrono::Utc::now().timestamp_millis();
    let elapsed_ms = (finished_at - now).max(0);
    let is_external_remote = target.source == "remote";
    let peer_id_clone = target.peer_id.clone();

    match outcome_res {
        Ok(outcome) => {
            let mut updated = initial_rec;
            updated.remote_task_id = Some(outcome.task.id.clone());
            if !outcome.task.context_id.trim().is_empty() {
                updated.context_id = outcome.task.context_id.clone();
            }
            updated.state = outcome.task.status.state;
            updated.response_text = outcome.response_text.clone();
            if !outcome.task.history.is_empty() {
                updated.messages = outcome.task.history.clone();
            } else if !outcome.response_text.is_empty() {
                updated.messages.push(Message::agent_text(
                    outcome.response_text.clone(),
                    Some(updated.context_id.clone()),
                    Some(outcome.task.id.clone()),
                ));
            }
            updated.artifacts = outcome.task.artifacts.clone();
            updated.error_message = if matches!(updated.state, TaskState::Failed | TaskState::Rejected) {
                outcome
                    .task
                    .status
                    .message
                    .as_ref()
                    .map(|m| extract_text_from_parts(&m.parts))
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        (!outcome.response_text.trim().is_empty())
                            .then(|| outcome.response_text.clone())
                    })
                    .or_else(|| Some(format!("远端 A2A 任务状态： {}", updated.state.as_str())))
            } else {
                None
            };
            updated.duration_ms = Some(elapsed_ms);
            updated.updated_at = finished_at;

            let saved = with_db(&app, move |conn| {
                if is_external_remote {
                    let _ = storage::update_remote_agent_sync_status(
                        conn,
                        &peer_id_clone,
                        None,
                        None,
                        None,
                        "online",
                        None,
                    );
                }
                storage::save_task_record(conn, &updated)
            })
            .await?;

            let _ = app.emit(
                A2A_TASK_EVENT,
                json!({
                    "kind": "outbound-finished",
                    "localTaskId": saved.id,
                    "remoteAgentId": saved.remote_agent_id,
                    "state": saved.state,
                }),
            );
            Ok(saved)
        }
        Err(err) => {
            let mut failed = initial_rec;
            failed.state = TaskState::Failed;
            failed.error_message = Some(err.clone());
            failed.duration_ms = Some(elapsed_ms);
            failed.updated_at = finished_at;
            let err_for_agent = err.clone();
            let _ = with_db(&app, move |conn| {
                if is_external_remote {
                    let _ = storage::update_remote_agent_sync_status(
                        conn,
                        &peer_id_clone,
                        None,
                        None,
                        None,
                        "error",
                        Some(&err_for_agent),
                    );
                }
                storage::save_task_record(conn, &failed)
            })
            .await;

            let _ = app.emit(
                A2A_TASK_EVENT,
                json!({
                    "kind": "outbound-failed",
                    "localTaskId": local_record_id,
                    "remoteAgentId": target.peer_id,
                    "error": err,
                }),
            );
            Err(err)
        }
    }
}

#[tauri::command]
pub(crate) async fn a2a_list_tasks(
    app: AppHandle,
    direction: Option<String>,
    remote_agent_id: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<A2aTaskRecord>, String> {
    let lim = limit.unwrap_or(50);
    with_db(&app, move |conn| {
        let mut items = storage::list_task_records(
            conn,
            direction.as_deref(),
            remote_agent_id.as_deref(),
            lim,
        )?;
        for item in &mut items {
            if item.direction == "inbound" && !item.state.is_terminal() {
                if let Ok(Some(synced)) = storage::sync_inbound_task_from_collab(conn, &item.id) {
                    *item = synced;
                }
            }
        }
        Ok(items)
    })
    .await
}

#[tauri::command]
pub(crate) async fn a2a_get_task(
    app: AppHandle,
    task_id: String,
    refresh_remote: Option<bool>,
) -> Result<A2aTaskRecord, String> {
    let tid = task_id.clone();
    let rec = with_db(&app, move |conn| {
        let Some(existing) = storage::get_task_record(conn, &tid)? else {
            return Err(format!("A2A 任务不存在：{tid}"));
        };
        if existing.direction == "inbound" {
            storage::sync_inbound_task_from_collab(conn, &tid)?
                .ok_or_else(|| format!("A2A 任务不存在：{tid}"))
        } else {
            Ok(existing)
        }
    })
    .await?;

    if rec.direction == "outbound" && refresh_remote.unwrap_or(false) {
        if let (Some(peer_ref), Some(remote_task_id)) =
            (rec.remote_agent_id.clone(), rec.remote_task_id.clone())
        {
            let actual_port = if peer_ref.starts_with("local:") {
                server::ensure_running(&app).await.ok()
            } else {
                server::running_bind_info().map(|(_, p, _)| p)
            };
            if let Some(target) =
                with_db(&app, move |conn| storage::resolve_a2a_target(conn, actual_port, &peer_ref))
                    .await?
            {
                let auth = auth_from_target(&target);
                let outcome =
                    client::get_task(&target.endpoint_url, &auth, &remote_task_id, Some(20))
                        .await?;
                let mut updated = rec;
                updated.state = outcome.task.status.state;
                if !outcome.response_text.trim().is_empty() {
                    updated.response_text = outcome.response_text;
                }
                if !outcome.task.history.is_empty() {
                    updated.messages = outcome.task.history;
                }
                if !outcome.task.artifacts.is_empty() {
                    updated.artifacts = outcome.task.artifacts;
                }
                if matches!(updated.state, TaskState::Failed | TaskState::Rejected) {
                    updated.error_message = outcome
                        .task
                        .status
                        .message
                        .as_ref()
                        .map(|m| extract_text_from_parts(&m.parts))
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| {
                            (!updated.response_text.trim().is_empty())
                                .then(|| updated.response_text.clone())
                        })
                        .or(updated.error_message);
                } else if updated.state == TaskState::Completed {
                    updated.error_message = None;
                }
                updated.updated_at = chrono::Utc::now().timestamp_millis();
                if updated.state.is_terminal() && updated.duration_ms.is_none() {
                    updated.duration_ms = Some((updated.updated_at - updated.created_at).max(0));
                }
                return with_db(&app, move |conn| storage::save_task_record(conn, &updated)).await;
            }
        }
    }

    Ok(rec)
}

#[tauri::command]
pub(crate) async fn a2a_cancel_task(
    app: AppHandle,
    task_id: String,
) -> Result<A2aTaskRecord, String> {
    let tid = task_id.clone();
    let rec = with_db(&app, move |conn| storage::get_task_record(conn, &tid))
        .await?
        .ok_or_else(|| format!("A2A 任务不存在：{task_id}"))?;

    if rec.direction == "inbound" {
        let backend = server::TauriA2aBackend::new(app.clone(), 0);
        return super::server::A2aBackend::cancel_task_record(&backend, &task_id)
            .await
            .map_err(|(_, msg)| msg);
    }

    if let (Some(peer_ref), Some(remote_task_id)) =
        (rec.remote_agent_id.clone(), rec.remote_task_id.clone())
    {
        let actual_port = if peer_ref.starts_with("local:") {
            server::ensure_running(&app).await.ok()
        } else {
            server::running_bind_info().map(|(_, p, _)| p)
        };
        if let Some(target) =
            with_db(&app, move |conn| storage::resolve_a2a_target(conn, actual_port, &peer_ref))
                .await?
        {
            let auth = auth_from_target(&target);
            let outcome = client::cancel_task(&target.endpoint_url, &auth, &remote_task_id).await?;
            let mut updated = rec;
            updated.state = outcome.task.status.state;
            updated.updated_at = chrono::Utc::now().timestamp_millis();
            updated.duration_ms = Some((updated.updated_at - updated.created_at).max(0));
            return with_db(&app, move |conn| storage::save_task_record(conn, &updated)).await;
        }
    }

    let mut updated = rec;
    updated.state = TaskState::Canceled;
    updated.updated_at = chrono::Utc::now().timestamp_millis();
    updated.duration_ms = Some((updated.updated_at - updated.created_at).max(0));
    with_db(&app, move |conn| storage::save_task_record(conn, &updated)).await
}

#[tauri::command]
pub(crate) async fn a2a_clear_finished_tasks(
    app: AppHandle,
    direction: Option<String>,
) -> Result<usize, String> {
    with_db(&app, move |conn| {
        storage::clear_finished_tasks(conn, direction.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn a2a_list_push_configs(
    app: AppHandle,
    task_id: String,
) -> Result<Vec<storage::A2aPushNotificationRecord>, String> {
    with_db(&app, move |conn| {
        storage::list_push_notification_configs(conn, &task_id)
    })
    .await
}

#[tauri::command]
pub(crate) async fn a2a_get_server_config(app: AppHandle) -> Result<A2aServerConfig, String> {
    with_db(&app, storage::load_server_config).await
}

#[tauri::command]
pub(crate) async fn a2a_save_server_config(
    app: AppHandle,
    config: A2aServerConfig,
) -> Result<A2aServerConfig, String> {
    let running_info = server::running_bind_info();
    let (prev_host, prev_port, saved) = with_db(&app, move |conn| {
        let prev = storage::load_server_config(conn)?;
        let saved = storage::save_server_config(conn, config)?;
        Ok((prev.host, prev.port, saved))
    })
    .await?;
    match (running_info, saved.enabled) {
        (Some(_), true) => {
            // Auth, exposed agents, default agent, and public URL are loaded dynamically per request;
            // only restart the HTTP listener when host or port actually changed to avoid dropping live connections.
            if prev_host != saved.host || prev_port != saved.port {
                let _ = server::start_server(app.clone()).await?;
            }
        }
        (None, true) => {
            let _ = server::start_server(app.clone()).await?;
        }
        (Some(_), false) => {
            let _ = server::stop_server(app.clone()).await?;
        }
        (None, false) => {}
    }
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn a2a_server_status(app: AppHandle) -> Result<A2aServerStatus, String> {
    server::server_status(&app).await
}

#[tauri::command]
pub(crate) async fn a2a_server_start(app: AppHandle) -> Result<A2aServerStatus, String> {
    with_db(&app, |conn| {
        let mut cfg = storage::load_server_config(conn)?;
        cfg.enabled = true;
        storage::save_server_config(conn, cfg)?;
        Ok(())
    })
    .await?;
    server::start_server(app).await
}

#[tauri::command]
pub(crate) async fn a2a_server_stop(app: AppHandle) -> Result<A2aServerStatus, String> {
    with_db(&app, |conn| {
        let mut cfg = storage::load_server_config(conn)?;
        cfg.enabled = false;
        storage::save_server_config(conn, cfg)?;
        Ok(())
    })
    .await?;
    server::stop_server(app).await
}

#[tauri::command]
pub(crate) async fn a2a_get_local_agent_cards(
    app: AppHandle,
) -> Result<LocalA2aCardsPayload, String> {
    let actual_port = server::running_bind_info().map(|(_, p, _)| p);
    with_db(&app, move |conn| {
        let cfg = storage::load_server_config(conn)?;
        let base_url = cfg.effective_base_url(actual_port);
        let exposed = storage::list_exposed_local_agents(conn, &cfg)?;
        let summary: Vec<(String, String, String, String)> = exposed
            .iter()
            .map(|(id, name, desc, scope, _)| {
                (id.clone(), name.clone(), desc.clone(), scope.clone())
            })
            .collect();
        let hub_card = build_hub_agent_card(&base_url, &cfg.auth_mode, &summary);
        let agents = exposed
            .into_iter()
            .map(|(id, name, desc, scope, skills)| {
                let card = build_local_agent_card(
                    &base_url,
                    &cfg.auth_mode,
                    &id,
                    &name,
                    &desc,
                    &scope,
                    skills,
                );
                let rpc_url = format!("{base_url}/a2a/agents/{id}");
                let rest_url = format!("{base_url}/a2a/agents/{id}/v1");
                let card_url = format!("{base_url}/a2a/agents/{id}/.well-known/agent-card.json");
                LocalAgentCardPreview {
                    agent_id: id,
                    name,
                    card_url,
                    rpc_url,
                    rest_url,
                    card,
                }
            })
            .collect();
        Ok(LocalA2aCardsPayload {
            hub_card_url: format!("{base_url}/.well-known/agent-card.json"),
            hub_rpc_url: format!("{base_url}/a2a"),
            hub_rest_url: format!("{base_url}/v1"),
            auth_mode: cfg.auth_mode,
            base_url,
            hub_card,
            agents,
        })
    })
    .await
}
