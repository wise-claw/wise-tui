//! Agent 工具通道：本机 127.0.0.1 HTTP 桥 + `~/.wise/collab/bin/wise-collab` CLI。
//!
//! Agent 在会话里执行 `wise-collab --attempt <id> <命令> '<JSON>'`，CLI 读取
//! `~/.wise/collab/bridge.json`（端口）与 `attempts/<id>.json`（尝试密钥，0600），
//! 以 `X-Wise-Attempt` / `X-Wise-Secret` 调用桥；桥按尝试身份 + fencing 写入协作状态。

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::{DefaultBodyLimit, Path as AxumPath, State as AxumState};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::Connection;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use super::error::{codes, CResult, CollabError};
use super::model::{self, AttemptRow};
use super::runtime::EffectiveConfigManifest;
use super::verification::{self, PreparedRun};
use super::RepoDirectory;

pub const CHANGED_EVENT: &str = "wise-collab-changed";
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

static PORT: Mutex<Option<u16>> = Mutex::new(None);
static MANAGEMENT_SECRET: Mutex<Option<String>> = Mutex::new(None);
static STARTUP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn collab_dir() -> Option<PathBuf> {
    crate::wise_dir().ok().map(|d| d.join("collab"))
}

pub fn cli_path() -> Option<PathBuf> {
    collab_dir().map(|d| d.join("bin").join("wise-collab"))
}

fn attempt_file(attempt_id: &str) -> Option<PathBuf> {
    let safe: String = attempt_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
    if safe.is_empty() {
        return None;
    }
    collab_dir().map(|d| d.join("attempts").join(format!("{safe}.json")))
}

#[cfg(unix)]
fn restrict(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn restrict(_path: &std::path::Path, _mode: u32) {}

pub fn write_attempt_credentials(attempt_id: &str, secret: &str, fencing_token: i64) -> Result<(), String> {
    let path = attempt_file(attempt_id).ok_or("无法定位协作目录")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        restrict(dir, 0o700);
    }
    let body = json!({ "attemptId": attempt_id, "secret": secret, "fencingToken": fencing_token }).to_string();
    crate::wise_paths::write_file_atomic(&path, &body)?;
    restrict(&path, 0o600);
    Ok(())
}

pub fn remove_attempt_credentials(attempt_id: &str) {
    if let Some(p) = attempt_file(attempt_id) {
        let _ = std::fs::remove_file(p);
    }
}

/// Removes orphaned `~/.wise/collab/attempts/*.json` credential files whose attempts are no longer active.
pub fn prune_stale_attempt_credentials(active_attempt_ids: &std::collections::HashSet<String>) {
    let Some(dir) = collab_dir().map(|d| d.join("attempts")) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !active_attempt_ids.contains(stem) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Computes the unified ancestor hop depth for a requirement across all bot-to-bot channels:
/// `wise-peer` (`agent-send`), `bot_background_tasks` (`bg-dispatch`), and inbound `a2a_tasks`
/// (`wiseHopDepth`), so mixing channels cannot reset or bypass recursion/loop budgets.
pub(crate) fn cross_channel_hop_depth(
    conn: &Connection,
    requirement_id: &str,
    max_cap: i64,
) -> CResult<i64> {
    let cap = max_cap.clamp(1, 32);
    let mut stmt = conn.prepare(
        "WITH RECURSIVE ancestors(requirement_id, depth) AS (
            SELECT ?1, 0
            UNION ALL
            SELECT edges.parent_req, a.depth + 1
            FROM ancestors a
            JOIN (
                SELECT i.requirement_id AS child_req, t.requirement_id AS parent_req
                FROM agent_dispatch_intents i
                JOIN collab_tasks t ON t.id = i.origin_message_id
                WHERE i.origin_session_id = 'wise-peer'
                UNION
                SELECT b.child_requirement_id AS child_req, COALESCE(b.parent_requirement_id, '__bg_root__') AS parent_req
                FROM bot_background_tasks b
                WHERE b.child_requirement_id IS NOT NULL
            ) edges ON edges.child_req = a.requirement_id
            WHERE a.depth < ?2
        )
        SELECT a.requirement_id, MAX(a.depth) AS max_depth
        FROM ancestors a
        GROUP BY a.requirement_id",
    )?;
    let rows: Vec<(String, i64)> = stmt
        .query_map(rusqlite::params![requirement_id, cap], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut best = 0i64;
    for (anc_req, local_depth) in rows {
        let a2a_hop = if anc_req == "__bg_root__" {
            0
        } else {
            conn.query_row(
                "SELECT metadata_json FROM a2a_tasks WHERE direction = 'inbound' AND requirement_id = ?1 ORDER BY updated_at DESC LIMIT 1",
                rusqlite::params![anc_req],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|m| m.get("wiseHopDepth").and_then(Value::as_i64))
            .unwrap_or(0)
        };
        best = best.max(local_depth.saturating_add(a2a_hop));
    }
    Ok(best)
}

pub(super) fn cli_script(dir: &std::path::Path) -> String {
    let dir = dir.to_string_lossy().replace('\'', "'\\''");
    include_str!("collab_cli.sh").replace("@HELP@", &super::management::help().to_string()).replace("@DIR@", &dir)
}

pub fn install_cli() -> Result<PathBuf, String> {
    let dir = collab_dir().ok_or("无法定位协作目录")?;
    let bin = dir.join("bin");
    std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
    let path = bin.join("wise-collab");
    // A failed optional stdio helper install must not break the shell CLI.
    if let Err(error) = crate::wise_paths::write_file_atomic(
        &bin.join("wise-web.mjs"), include_str!("wise-web.mjs"),
    ) {
        eprintln!("[collab_bridge] write wise-web.mjs failed: {error}");
    }
    crate::wise_paths::write_file_atomic(&path, &cli_script(&dir))?;
    restrict(&path, 0o755);
    // App 每次启动都会走到这里：顺带自愈 ~/.wise/bin/wise 顶层分发脚本，
    // 保证升级后 `wise open` 不会因旧 shim 残留而失效。
    crate::wise_cli_dispatch::ensure_wise_dispatch_script();
    Ok(path)
}

pub fn port() -> Option<u16> {
    PORT.lock().ok().and_then(|g| *g)
}

/// 当本机管理桥已启动且已写出 `wise-web-mcp.json` 时返回其路径，
/// 供 Claude 等支持 Streamable-HTTP MCP 的会话自动挂载内置浏览器原生 MCP 工具。
pub fn active_wise_web_mcp_config_path() -> Option<PathBuf> {
    if port().is_none() {
        return None;
    }
    let path = collab_dir()?.join("wise-web-mcp.json");
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

/// 当本机管理桥已启动时返回内置浏览器 Streamable-HTTP MCP 端点与密钥，
/// 供 Codex 等通过配置覆写挂载原生 MCP 的会话使用。
pub fn active_wise_web_mcp_endpoint() -> Option<(String, String)> {
    let p = port()?;
    let secret = MANAGEMENT_SECRET.lock().ok().and_then(|g| g.clone())?;
    Some((format!("http://127.0.0.1:{p}/v1/mcp/web"), secret))
}

// ── Agent command dispatch (sync part, shared with tests) ──

pub enum Step {
    Done(Value),
    Verify(PreparedRun),
    Validate { version_id: String, health_url: Option<String>, requirement_id: String },
    A2aDiscover { url: String, auth: crate::a2a::client::A2aAuthConfig },
    A2aSend {
        remote_agent_id: String,
        message: String,
        data: Option<Value>,
        files: Option<Vec<crate::a2a::client::A2aOutboundFileSpec>>,
        context_id: Option<String>,
        task_id: Option<String>,
        blocking: bool,
        local_agent_id: Option<String>,
        metadata: Option<Value>,
    },
    A2aTask { task_id: String, refresh: bool },
    A2aCancel { task_id: String },
}

fn parse<T: serde::de::DeserializeOwned>(body: &Value) -> CResult<T> {
    serde_json::from_value(body.clone()).map_err(|e| CollabError::new(codes::INVALID_PAYLOAD, format!("参数无效：{e}")))
}

fn str_arg<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

pub fn agent_command(
    conn: &Connection,
    repos: &RepoDirectory,
    att: &AttemptRow,
    cmd: &str,
    body: &Value,
) -> CResult<Step> {
    let fencing = att.fencing_token;
    let authenticated_task = model::load_task(conn, &att.task_id)?;
    if authenticated_task.spec["groupId"].is_string() {
        super::scheduler::live_attempt(conn,&att.id,fencing,cmd=="checkpoint")?;
        super::groups::authorize_attempt(conn,&authenticated_task,att,cmd=="checkpoint")?;
        if authenticated_task.spec["groupMode"]=="discuss" && matches!(cmd,"artifact"|"change"|"retest"|"change-rejection"|"runtime-resource") {
            return Err(CollabError::state("本轮是讨论模式；需要变更或启动服务时，请通过 group-send 指定 mode=execute 交给执行成员"));
        }
        if cmd=="plan" {return Err(CollabError::state("群组按消息协作，请使用 group-send 分工；不能用计划替换群内待办"));}
    }
    let v = |x: CResult<Value>| x.map(Step::Done);
    match cmd {
        "group-context" | "group-messages" | "group-send" => {
            let live = super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let task = model::load_task(conn, &live.task_id)?;
            let group = task.spec["groupId"].as_str().ok_or_else(|| CollabError::state("该会话不属于智能体群组"))?;
            let agent = task.executor_agent_id.as_deref().ok_or_else(|| CollabError::state("缺少群成员身份"))?;
            super::groups::binding(conn, group, agent)?;
            let data = match cmd {
                "group-context" => super::groups::for_task(conn, &task)?.unwrap_or(Value::Null),
                "group-messages" => json!(super::groups::history(conn, group, body["after"].as_i64().unwrap_or(0), 100)?),
                _ => {
                    let mut input: super::groups::SendGroupMessage = parse(body)?;
                    input.group_id = group.into();
                    super::groups::send_from_task(conn, input, &task)?
                }
            };
            v(Ok(data))
        }
        "agent-incoming" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let mut query = conn.prepare(
                "SELECT i.request_id,CASE WHEN i.origin_session_id='wise-discussion' THEN i.origin_message_id ELSE t.executor_agent_id END,i.body FROM agent_dispatch_intents i
                 LEFT JOIN collab_tasks t ON t.id=i.origin_message_id
                 WHERE i.requirement_id=?1 AND i.origin_session_id IN ('wise-peer','wise-discussion') ORDER BY i.created_at"
            )?;
            let messages = query.query_map(rusqlite::params![att.requirement_id], |row| {
                Ok(json!({"id":row.get::<_,String>(0)?,"senderAgentId":row.get::<_,Option<String>>(1)?,"content":row.get::<_,String>(2)?}))
            })?.collect::<Result<Vec<_>, _>>()?;
            v(Ok(json!({"messages":messages})))
        }
        "agent-replies" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let sender = authenticated_task.executor_agent_id.as_deref()
                .ok_or_else(|| CollabError::state("本任务缺少智能体身份"))?;
            let Some(request) = str_arg(body, "requestId") else {
                let mut query = conn.prepare(
                    "SELECT i.request_id,i.agent_id,i.requirement_id,i.body,i.created_at FROM agent_dispatch_intents i
                     JOIN collab_tasks t ON t.id=i.origin_message_id
                     WHERE i.origin_session_id='wise-peer' AND t.executor_agent_id=?1
                     ORDER BY i.created_at DESC LIMIT 100"
                )?;
                let messages = query.query_map(rusqlite::params![sender], |row| Ok(json!({
                    "messageId":row.get::<_,String>(0)?,"agentId":row.get::<_,String>(1)?,
                    "requirementId":row.get::<_,Option<String>>(2)?,"content":row.get::<_,String>(3)?,
                    "createdAt":row.get::<_,i64>(4)?
                })))?.collect::<Result<Vec<_>,_>>()?;
                return v(Ok(json!({"messages":messages})));
            };
            let key = format!("peer:{}:{}", att.task_id, request);
            let raw: String = conn.query_row(
                "SELECT i.result_json FROM agent_dispatch_intents i JOIN collab_tasks t ON t.id=i.origin_message_id
                 WHERE i.origin_session_id='wise-peer' AND t.executor_agent_id=?1 AND (i.request_id=?2 OR i.request_id=?3)
                 ORDER BY i.created_at DESC LIMIT 1",
                rusqlite::params![sender,key,request], |row| row.get(0),
            ).map_err(|_| CollabError::invalid("本智能体没有这条发出的消息"))?;
            let dispatch: super::requirements::DispatchResult = serde_json::from_str(&raw)?;
            let requirement_id = dispatch.requirement_id.as_deref()
                .ok_or_else(|| CollabError::state("消息没有关联执行记录"))?;
            let requirement = model::load_requirement(conn, requirement_id)?;
            let tasks = model::list_tasks(conn, requirement_id, true)?;
            let replies = model::list_attempts_for_requirement(conn, requirement_id)?
                .into_iter().map(|attempt| json!({"attemptId":attempt.id,"state":attempt.state,
                    "result":attempt.result_json,"reported":attempt.reported})).collect::<Vec<_>>();
            v(Ok(json!({"requestId":request,"agentId":dispatch.agent_id,
                "requirementId":requirement_id,"status":requirement.business_status,
                "tasks":tasks,"replies":replies})))
        }
        "agent-send" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let sender = authenticated_task.executor_agent_id.as_deref()
                .ok_or_else(|| CollabError::state("本任务缺少智能体身份"))?;
            let target = str_arg(body, "agentId").ok_or_else(|| CollabError::invalid("需要 agentId"))?;
            if target == sender { return Err(CollabError::invalid("请指定其他智能体")); }
            let request = str_arg(body, "requestId").ok_or_else(|| CollabError::invalid("需要 requestId"))?;
            let content = str_arg(body, "content").ok_or_else(|| CollabError::invalid("消息不能为空"))?;
            // Persist lineage separately from the message text and trace across peer + background-task + A2A chains
            // so mixing channels cannot reset the 8-hop budget.
            let depth = cross_channel_hop_depth(conn, &att.requirement_id, 8)?;
            if depth >= 8 { return Err(CollabError::new(codes::BUDGET_EXHAUSTED, "智能体通信已达到 8 跳上限，请结束当前通信链")); }
            let input = super::requirements::DispatchIntentInput {
                origin_session_id: Some("wise-peer".into()),
                origin_message_id: Some(att.task_id.clone()),
                request_id: format!("peer:{}:{}", att.task_id, request),
                agent_id: target.into(), mode: "execute".into(),
                body: content.into(),
                ..Default::default()
            };
            let matrix = super::runtime::load_matrix(conn)?;
            v(Ok(serde_json::to_value(super::requirements::dispatch_to_agent(conn, &input, repos, &matrix)?)?))
        }
        "directory" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let agents = super::agents::list_agents(conn, false)?
                .iter()
                .map(|agent| {
                    let mut summary = super::agents::agent_summary_json(agent);
                    summary["bindings"] = json!(super::agents::list_bindings(conn, &agent.id, false)?);
                    Ok(summary)
                })
                .collect::<CResult<Vec<_>>>()?;
            let mut repositories = repos.values().collect::<Vec<_>>();
            repositories.sort_by_key(|repository| repository.id);
            let actual_port = crate::a2a::server::running_bind_info().map(|(_, p, _)| p);
            let self_id = authenticated_task.executor_agent_id.as_deref();
            let a2a_peers: Vec<_> = crate::a2a::storage::list_global_a2a_peers(conn, actual_port, true)
                .unwrap_or_default()
                .into_iter()
                .filter(|p| p.local_agent_id.as_deref() != self_id)
                .collect();
            let remote_a2a_agents: Vec<Value> = crate::a2a::storage::list_remote_agents(conn, true)
                .unwrap_or_default()
                .into_iter()
                .map(|a| {
                    json!({
                        "id": a.id,
                        "name": a.name,
                        "description": a.description,
                        "endpointUrl": a.endpoint_url,
                        "protocolVersion": a.protocol_version,
                        "streaming": a.agent_card.capabilities.streaming,
                        "skills": a.agent_card.skills,
                    })
                })
                .collect();
            v(Ok(json!({
                "agents": agents,
                "repositories": repositories,
                "a2aPeers": a2a_peers,
                "remoteA2aAgents": remote_a2a_agents,
            })))
        }
        "a2a-agents" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let actual_port = crate::a2a::server::running_bind_info().map(|(_, p, _)| p);
            let self_id = authenticated_task.executor_agent_id.as_deref();
            let peers: Vec<Value> = crate::a2a::storage::list_global_a2a_peers(conn, actual_port, true)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?
                .into_iter()
                .filter(|p| p.local_agent_id.as_deref() != self_id)
                .map(|a| {
                    json!({
                        "id": a.id,
                        "localAgentId": a.local_agent_id,
                        "source": a.source,
                        "scope": a.scope,
                        "engineId": a.engine_id,
                        "name": a.name,
                        "description": a.description,
                        "endpointUrl": a.endpoint_url,
                        "cardUrl": a.card_url,
                        "protocolVersion": a.protocol_version,
                        "streaming": a.streaming,
                        "skills": a.skills,
                        "lastStatus": a.status,
                    })
                })
                .collect();
            v(Ok(json!({ "agents": peers })))
        }
        "a2a-discover" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let url = str_arg(body, "url")
                .ok_or_else(|| CollabError::invalid("缺少 url"))?
                .to_string();
            let auth = body
                .get("auth")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            Ok(Step::A2aDiscover { url, auth })
        }
        "a2a-send" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let target_ref = str_arg(body, "agentId")
                .or_else(|| str_arg(body, "remoteAgentId"))
                .or_else(|| str_arg(body, "agentName"))
                .or_else(|| str_arg(body, "url"))
                .ok_or_else(|| CollabError::invalid("需要 agentId、agentName 或 url"))?;
            let actual_port = crate::a2a::server::running_bind_info().map(|(_, p, _)| p);
            let resolved = crate::a2a::storage::resolve_a2a_target(conn, actual_port, target_ref)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?
                .ok_or_else(|| {
                    CollabError::new(codes::NOT_FOUND, format!("未找到目标 A2A 智能体：{target_ref}"))
                })?;
            if let (Some(sender), Some(target_local)) = (
                authenticated_task.executor_agent_id.as_deref(),
                resolved.target_local_agent_id.as_deref(),
            ) {
                if sender == target_local {
                    return Err(CollabError::invalid("不能通过 A2A 调用当前智能体自身，请指定其他目标智能体"));
                }
            }
            if !resolved.enabled {
                return Err(CollabError::state(format!(
                    "A2A 智能体「{}」未启用或未开放 A2A 访问",
                    resolved.name
                )));
            }
            let message = str_arg(body, "message")
                .or_else(|| str_arg(body, "content"))
                .unwrap_or("")
                .to_string();
            let data = body.get("data").cloned().filter(|v| !v.is_null());
            let files: Option<Vec<crate::a2a::client::A2aOutboundFileSpec>> = body
                .get("files")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok());
            if message.is_empty() && data.is_none() && files.as_ref().map_or(true, Vec::is_empty) {
                return Err(CollabError::invalid("消息内容（message / data / files）不能为空"));
            }
            // Enforce hop-budget across peer + bg-dispatch + A2A chains to prevent cross-channel/cross-instance loops.
            let parent_hop: u32 = cross_channel_hop_depth(
                conn,
                &att.requirement_id,
                crate::a2a::protocol::MAX_A2A_HOP_DEPTH as i64,
            )?
            .max(0) as u32;
            let next_hop = parent_hop.saturating_add(1);
            if next_hop > crate::a2a::protocol::MAX_A2A_HOP_DEPTH {
                return Err(CollabError::new(
                    codes::BUDGET_EXHAUSTED,
                    format!(
                        "A2A 跨实例通信已达到 {} 跳上限，请结束当前通信链",
                        crate::a2a::protocol::MAX_A2A_HOP_DEPTH
                    ),
                ));
            }
            let context_id = str_arg(body, "contextId").map(str::to_string);
            let task_id = str_arg(body, "taskId").map(str::to_string);
            let blocking = body.get("blocking").and_then(Value::as_bool).unwrap_or(true);
            let local_agent_id = authenticated_task.executor_agent_id.clone();
            let mut metadata = body.get("metadata").cloned().unwrap_or_else(|| json!({}));
            if metadata.is_object() {
                // Pass parent_hop so `a2a_send_message` increments it exactly once to `parent_hop + 1`.
                metadata["wiseHopDepth"] = json!(parent_hop);
            }
            Ok(Step::A2aSend {
                remote_agent_id: resolved.peer_id,
                message,
                data,
                files,
                context_id,
                task_id,
                blocking,
                local_agent_id,
                metadata: Some(metadata),
            })
        }
        "a2a-task" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let task_id = str_arg(body, "taskId")
                .or_else(|| str_arg(body, "id"))
                .ok_or_else(|| CollabError::invalid("缺少 taskId"))?
                .to_string();
            let refresh = body.get("refresh").and_then(Value::as_bool).unwrap_or(true);
            Ok(Step::A2aTask { task_id, refresh })
        }
        "a2a-cancel" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let task_id = str_arg(body, "taskId")
                .or_else(|| str_arg(body, "id"))
                .ok_or_else(|| CollabError::invalid("缺少 taskId"))?
                .to_string();
            Ok(Step::A2aCancel { task_id })
        }
        "context" => {
            let live = super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let task = model::load_task(conn, &live.task_id)?;
            let req = model::load_requirement(conn, &task.requirement_id)?;
            let manifest: EffectiveConfigManifest = serde_json::from_value(live.effective_config_manifest.clone()).unwrap_or_default();
            let repo = task.repository_id.and_then(|id| repos.get(&id));
            let pkg = super::context::build_package(conn, &req, &task, &live.id, &manifest, repo, repos)?;
            v(Ok(json!({ "prompt": super::context::build_prompt(&pkg), "package": pkg })))
        }
        "messages" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            v(Ok(json!(super::events::task_inbox(conn, &att.task_id)?)))
        }
        "plan" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let input: super::plans::PlanInput = parse(body)?;
            let source = super::plans::PlanSource { attempt_id: Some(att.id.clone()), task_id: Some(att.task_id.clone()), by_user: false };
            let out = super::plans::publish_plan(conn, &att.requirement_id, &input, &source, repos)?;
            v(Ok(serde_json::to_value(out)?))
        }
        "checkpoint" => {
            let input: super::scheduler::CheckpointInput = parse(body)?;
            let id = super::scheduler::save_checkpoint(conn, &att.id, fencing, &input)?;
            v(Ok(json!({ "checkpointId": id })))
        }
        "verify" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let run = verification::prepare_run(conn, &att.task_id, Some(&att.id), str_arg(body, "command"), repos, false)?;
            Ok(Step::Verify(run))
        }
        "artifact" => {
            let input: super::artifacts::PublishArtifactInput = parse(body)?;
            let version = super::artifacts::publish_candidate(conn, &att.id, fencing, &input)?;
            if version.is_draft {
                return v(Ok(serde_json::to_value(version)?));
            }
            Ok(Step::Validate { version_id: version.id.clone(), health_url: version.health_url.clone(), requirement_id: version.requirement_id })
        }
        "change" => {
            let payload: super::changes::ChangePayload = parse(body)?;
            v(Ok(serde_json::to_value(super::changes::submit_change(conn, &att.id, fencing, &payload)?)?))
        }
        "retest" => {
            let ack: super::changes::RetestAck = parse(body)?;
            v(Ok(serde_json::to_value(super::changes::acknowledge_retest(conn, &att.id, fencing, &ack)?)?))
        }
        "change-rejection" => {
            let input: super::changes::RejectionProposal = parse(body)?;
            v(Ok(serde_json::to_value(super::changes::propose_rejection(conn, &att.id, fencing, &input)?)?))
        }
        "result" => v(Ok(serde_json::to_value(super::scheduler::record_result(conn, &att.id, fencing, body)?)?)),
        "memory" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let task = model::load_task(conn, &att.task_id)?;
            let agent = task.executor_agent_id.clone().ok_or_else(|| CollabError::state("该任务没有执行智能体，无法记录记忆"))?;
            let default_scope = if task.spec["globalAgent"] == true || task.repository_id.is_none() {
                "agent"
            } else {
                "repository"
            };
            let scope = str_arg(body, "scope").unwrap_or(default_scope).to_string();
            let item = super::memory::add_memory(
                conn,
                super::memory::AddMemoryInput {
                    agent_id: agent,
                    scope: scope.clone(),
                    project_id: task.project_id.clone(),
                    repository_id: task.repository_id,
                    requirement_id: if scope == "requirement" { Some(task.requirement_id.clone()) } else { None },
                    content: str_arg(body, "content").unwrap_or("").to_string(),
                    trust: Some("candidate".into()),
                    source_attempt_id: Some(att.id.clone()),
                    evidence: body.get("evidence").cloned(),
                    expires_at: None,
                },
            )?;
            v(Ok(serde_json::to_value(item)?))
        }
        "resources" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let who = super::resources::principal_for_attempt(conn, &att.task_id)?;
            let limit = body.get("limit").and_then(Value::as_u64).unwrap_or(10).clamp(1, 30) as usize;
            let hits = super::resources::search(conn, &who, str_arg(body, "query").unwrap_or(""), limit)?;
            v(Ok(serde_json::to_value(hits)?))
        }
        "resource" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let who = super::resources::principal_for_attempt(conn, &att.task_id)?;
            let id = str_arg(body, "id").ok_or_else(|| CollabError::invalid("缺少资源 id"))?;
            // A running attempt keeps reading the version pinned in its input manifest.
            let pinned = att.input_manifest["resources"]
                .as_array()
                .and_then(|refs| refs.iter().find(|r| r["id"] == id))
                .and_then(|r| r["version"].as_i64());
            let (res, ver) = super::resources::read(conn, &who, id, body.get("version").and_then(Value::as_i64).or(pinned))?;
            v(Ok(json!({ "resource": res, "version": ver })))
        }
        "runtime-resource" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, false)?;
            let input: super::runtime_resources::RegisterRuntimeInput = parse(body)?;
            let r = super::runtime_resources::register(conn, &att.requirement_id, &att.task_id, &att.id, &input)?;
            v(Ok(serde_json::to_value(r)?))
        }
        "approval-request" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let task = model::load_task(conn, &att.task_id)?;
            let agent = task
                .executor_agent_id
                .clone()
                .ok_or_else(|| CollabError::state("该任务没有执行智能体，无法发起审批"))?;
            let approval = super::bot_workbench::create_approval(
                conn,
                &super::bot_workbench::CreateApprovalInput {
                    agent_id: agent,
                    thread_id: task
                        .spec
                        .get("threadId")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    requirement_id: Some(att.requirement_id.clone()),
                    attempt_id: Some(att.id.clone()),
                    category: str_arg(body, "category").map(str::to_string),
                    risk_level: str_arg(body, "riskLevel").map(str::to_string),
                    title: str_arg(body, "title").unwrap_or("").to_string(),
                    action_summary: str_arg(body, "actionSummary")
                        .or_else(|| str_arg(body, "summary"))
                        .unwrap_or("")
                        .to_string(),
                    payload: body.get("payload").cloned(),
                },
            )?;
            v(Ok(serde_json::to_value(approval)?))
        }
        "approval-status" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            if let Some(id) = str_arg(body, "approvalId") {
                v(Ok(serde_json::to_value(super::bot_workbench::get_approval(conn, id)?)?))
            } else {
                let task = model::load_task(conn, &att.task_id)?;
                let agent = task.executor_agent_id.as_deref();
                let list = super::bot_workbench::list_approvals(conn, agent, None, None)?;
                v(Ok(serde_json::to_value(list)?))
            }
        }
        "bg-dispatch" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let task = model::load_task(conn, &att.task_id)?;
            let parent_agent = task
                .executor_agent_id
                .clone()
                .ok_or_else(|| CollabError::state("该任务没有执行智能体，无法派发后台任务"))?;
            let thread_id = task
                .spec
                .get("threadId")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| {
                    super::bot_workbench::thread_id_for_requirement(conn, &att.requirement_id)
                        .ok()
                        .flatten()
                });
            let bg_task = super::bot_workbench::dispatch_background_task(
                conn,
                &super::bot_workbench::DispatchBackgroundTaskInput {
                    parent_agent_id: parent_agent,
                    parent_thread_id: thread_id,
                    parent_requirement_id: Some(att.requirement_id.clone()),
                    title: str_arg(body, "title").unwrap_or("").to_string(),
                    prompt: str_arg(body, "prompt")
                        .or_else(|| str_arg(body, "content"))
                        .unwrap_or("")
                        .to_string(),
                    worker_agent_id: str_arg(body, "workerAgentId")
                        .or_else(|| str_arg(body, "agentId"))
                        .map(str::to_string),
                    engine_id: str_arg(body, "engineId").map(str::to_string),
                    model: str_arg(body, "model").map(str::to_string),
                    repository_id: body.get("repositoryId").and_then(Value::as_i64),
                    request_id: str_arg(body, "requestId").map(str::to_string),
                },
                repos,
            )?;
            v(Ok(serde_json::to_value(bg_task)?))
        }
        "bg-list" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let task = model::load_task(conn, &att.task_id)?;
            let parent_agent = task
                .executor_agent_id
                .as_deref()
                .ok_or_else(|| CollabError::state("该任务没有执行智能体"))?;
            let thread_id = str_arg(body, "threadId")
                .map(str::to_string)
                .or_else(|| {
                    task.spec
                        .get("threadId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
            let limit = body.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
            let list = super::bot_workbench::list_background_tasks(
                conn,
                parent_agent,
                thread_id.as_deref(),
                limit,
            )?;
            v(Ok(serde_json::to_value(list)?))
        }
        "runtime-use" | "runtime-release" => {
            super::scheduler::live_attempt(conn, &att.id, fencing, true)?;
            let id = str_arg(body, "resourceId").ok_or_else(|| CollabError::invalid("缺少 resourceId"))?;
            if cmd == "runtime-use" {
                super::runtime_resources::add_consumer(conn, id, &att.requirement_id, &att.task_id)?;
            } else {
                super::runtime_resources::release_consumer(conn, id, &att.requirement_id, &att.task_id)?;
            }
            v(Ok(serde_json::to_value(super::runtime_resources::load(conn, id)?)?))
        }
        other => Err(CollabError::invalid(format!("未知协作命令：{other}"))),
    }
}

// ── HTTP server ──

#[derive(Clone)]
struct Inner {
    app: AppHandle,
    management_secret: String,
}

pub(super) fn reply(result: CResult<Value>) -> Response {
    match result {
        Ok(data) => (StatusCode::OK, Json(json!({ "ok": true, "data": data }))).into_response(),
        Err(e) => {
            let status = match e.code.as_str() {
                codes::FORBIDDEN => StatusCode::FORBIDDEN,
                codes::NOT_FOUND => StatusCode::NOT_FOUND,
                codes::STALE_ATTEMPT | codes::STALE_ROUND | codes::REVISION_CONFLICT => StatusCode::CONFLICT,
                codes::STORAGE_ERROR | codes::IO_ERROR => StatusCode::INTERNAL_SERVER_ERROR,
                _ => StatusCode::BAD_REQUEST,
            };
            (status, Json(json!({ "ok": false, "error": e }))).into_response()
        }
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> CResult<T> + Send + 'static) -> CResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| CollabError::new(codes::STORAGE_ERROR, format!("协作任务异常：{e}")))?
}

pub(crate) fn notify(app: &AppHandle, requirement_id: Option<&str>) {
    let _ = app.emit(CHANGED_EVENT, json!({ "requirementId": requirement_id }));
}

async fn run_agent_command(app: AppHandle, attempt_id: String, secret: String, cmd: String, body: Value) -> CResult<Value> {
    let a = app.clone();
    let (step, requirement_id) = blocking(move || {
        let repos = super::commands::repos_of(&a);
        let db = a.state::<crate::wise_db::WiseDb>();
        let conn = db.conn();
        let att = super::scheduler::authenticate(&conn, &attempt_id, &secret)?;
        let rid = att.requirement_id.clone();
        agent_command(&conn, &repos, &att, &cmd, &body).map(|s| (s, rid))
    })
    .await?;
    let out = match step {
        Step::Done(v) => v,
        Step::Verify(run) => {
            let r = run.clone();
            let outcome = blocking(move || verification::execute_blocking(&r).map_err(|e| CollabError::new(codes::IO_ERROR, e))).await?;
            let a = app.clone();
            let recorded = blocking(move || {
                let db = a.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                verification::record_run(&conn, &run, &outcome)
            })
            .await?;
            serde_json::to_value(recorded)?
        }
        Step::Validate { version_id, health_url, requirement_id } => {
            let health = match health_url.as_deref().filter(|u| verification::is_http_url(u)) {
                Some(u) => Some(verification::http_health(u, Duration::from_secs(10)).await),
                None => None,
            };
            let a = app.clone();
            let version = blocking(move || {
                let db = a.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                let producer = model::load_artifact_version(&conn, &version_id)?.producer_task_id;
                if let Some(h) = health.as_ref() {
                    verification::record_health(&conn, &requirement_id, &producer, h)?;
                }
                super::artifacts::apply_validation(&conn, &version_id, health.as_ref())
            })
            .await?;
            let checks = serde_json::to_value(&version)?;
            json!({ "version": checks })
        }
        Step::A2aDiscover { url, auth } => {
            let discovered = crate::a2a::client::discover_agent_card(&url, &auth)
                .await
                .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
            serde_json::to_value(discovered)?
        }
        Step::A2aSend {
            remote_agent_id,
            message,
            data,
            files,
            context_id,
            task_id,
            blocking,
            local_agent_id,
            metadata,
        } => {
            let rec = crate::a2a::commands::a2a_send_message(
                app.clone(),
                crate::a2a::commands::A2aSendMessageInput {
                    remote_agent_id,
                    message,
                    data,
                    files,
                    context_id,
                    task_id,
                    stream: Some(false),
                    blocking: Some(blocking),
                    local_agent_id,
                    push_notification_config: None,
                    metadata,
                },
            )
            .await
            .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
            serde_json::to_value(rec)?
        }
        Step::A2aTask { task_id, refresh } => {
            let rec = crate::a2a::commands::a2a_get_task(app.clone(), task_id, Some(refresh))
                .await
                .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
            serde_json::to_value(rec)?
        }
        Step::A2aCancel { task_id } => {
            let rec = crate::a2a::commands::a2a_cancel_task(app.clone(), task_id)
                .await
                .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
            serde_json::to_value(rec)?
        }
    };
    notify(&app, Some(&requirement_id));
    Ok(out)
}

pub fn remove_discussion_credentials(id: &str) {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') { return; }
    if let Some(dir) = collab_dir() {
        let _ = std::fs::remove_file(dir.join("discussions").join(format!("{id}.json")));
    }
}

pub fn write_discussion_credentials(id: &str, secret: &str) -> CResult<()> {
    let dir = collab_dir().ok_or_else(|| CollabError::state("无法定位讨论目录"))?.join("discussions");
    std::fs::create_dir_all(&dir).map_err(|e| CollabError::state(e.to_string()))?;
    restrict(&dir, 0o700);
    let path = dir.join(format!("{id}.json"));
    crate::wise_paths::write_file_atomic(&path, &json!({"secret":secret}).to_string())
        .map_err(CollabError::state)?;
    restrict(&path, 0o600);
    Ok(())
}

async fn handle_discussion(AxumState(inner): AxumState<Inner>, AxumPath(cmd): AxumPath<String>, headers: HeaderMap, body: Option<Json<Value>>) -> Response {
    let body = body.map(|Json(v)|v).unwrap_or(json!({}));
    let id = headers.get("x-wise-discussion").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let secret = headers.get("x-wise-secret").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if matches!(cmd.as_str(), "a2a-send" | "a2a-task" | "a2a-cancel" | "a2a-discover") {
        let app_auth = inner.app.clone();
        let auth_res = blocking(move || {
            let db = app_auth.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            super::discussion_identity::authorize(&conn, &id, &secret)
        }).await;
        let agent = match auth_res {
            Ok(a) => a,
            Err(e) => return reply(Err(e)),
        };
        let async_res: CResult<Value> = match cmd.as_str() {
            "a2a-discover" => {
                let Some(url) = str_arg(&body, "url").map(str::to_string) else {
                    return reply(Err(CollabError::invalid("缺少 url")));
                };
                let auth = body.get("auth").cloned().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default();
                crate::a2a::client::discover_agent_card(&url, &auth)
                    .await
                    .map_err(|e| CollabError::new(codes::IO_ERROR, e))
                    .and_then(|d| Ok(serde_json::to_value(d)?))
            }
            "a2a-task" => {
                let Some(task_id) = str_arg(&body, "taskId").or_else(|| str_arg(&body, "id")).map(str::to_string) else {
                    return reply(Err(CollabError::invalid("缺少 taskId")));
                };
                let refresh = body.get("refresh").and_then(Value::as_bool).unwrap_or(true);
                crate::a2a::commands::a2a_get_task(inner.app.clone(), task_id, Some(refresh))
                    .await
                    .map_err(|e| CollabError::new(codes::IO_ERROR, e))
                    .and_then(|r| Ok(serde_json::to_value(r)?))
            }
            "a2a-cancel" => {
                let Some(task_id) = str_arg(&body, "taskId").or_else(|| str_arg(&body, "id")).map(str::to_string) else {
                    return reply(Err(CollabError::invalid("缺少 taskId")));
                };
                crate::a2a::commands::a2a_cancel_task(inner.app.clone(), task_id)
                    .await
                    .map_err(|e| CollabError::new(codes::IO_ERROR, e))
                    .and_then(|r| Ok(serde_json::to_value(r)?))
            }
            _ => {
                let Some(target_ref) = str_arg(&body, "agentId")
                    .or_else(|| str_arg(&body, "remoteAgentId"))
                    .or_else(|| str_arg(&body, "agentName"))
                    .or_else(|| str_arg(&body, "url"))
                    .map(str::to_string)
                else {
                    return reply(Err(CollabError::invalid("需要 agentId、agentName 或 url")));
                };
                let message = str_arg(&body, "message").or_else(|| str_arg(&body, "content")).unwrap_or("").to_string();
                let data = body.get("data").cloned().filter(|v| !v.is_null());
                let files: Option<Vec<crate::a2a::client::A2aOutboundFileSpec>> = body
                    .get("files")
                    .cloned()
                    .and_then(|v| serde_json::from_value(v).ok());
                let context_id = str_arg(&body, "contextId").map(str::to_string);
                let task_id = str_arg(&body, "taskId").map(str::to_string);
                let blocking_flag = body.get("blocking").and_then(Value::as_bool).unwrap_or(true);
                let metadata = body.get("metadata").cloned();
                crate::a2a::commands::a2a_send_message(
                    inner.app.clone(),
                    crate::a2a::commands::A2aSendMessageInput {
                        remote_agent_id: target_ref,
                        message,
                        data,
                        files,
                        context_id,
                        task_id,
                        stream: Some(false),
                        blocking: Some(blocking_flag),
                        local_agent_id: Some(agent),
                        metadata,
                        ..Default::default()
                    },
                )
                .await
                .map_err(|e| CollabError::new(codes::IO_ERROR, e))
                .and_then(|r| Ok(serde_json::to_value(r)?))
            }
        };
        return reply(async_res);
    }
    reply(blocking(move || {
        // 先在锁外读取仓库目录，避免持有 WiseDb Mutex 期间执行磁盘 I/O。
        let repos = super::commands::repos_of(&inner.app);
        let db = inner.app.state::<crate::wise_db::WiseDb>();
        let conn = db.conn();
        let agent = super::discussion_identity::authorize(&conn, &id, &secret)?;
        let result = super::discussion_identity::command(&conn, &repos, &agent, &cmd, &body)?;
        drop(conn);
        if cmd == "agent-send" { notify(&inner.app, None); }
        Ok(result)
    }).await)
}

async fn handle(AxumState(inner): AxumState<Inner>, AxumPath(cmd): AxumPath<String>, headers: HeaderMap, body: Option<Json<Value>>) -> Response {
    let header = |k: &str| headers.get(k).and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_string();
    let attempt = header("x-wise-attempt");
    let secret = header("x-wise-secret");
    if attempt.is_empty() || secret.is_empty() {
        return reply(Err(CollabError::new(codes::FORBIDDEN, "缺少尝试身份")));
    }
    let body = body.map(|Json(v)| v).unwrap_or(Value::Null);
    reply(run_agent_command(inner.app, attempt, secret, cmd, body).await)
}

/// Management credentials are distinct from per-attempt credentials.
pub(super) fn authorize_management(expected: &str, headers: &HeaderMap) -> CResult<()> {
    let supplied = headers.get("x-wise-management-secret").and_then(|v|v.to_str().ok()).unwrap_or("");
    if expected.is_empty() || supplied != expected {
        return Err(CollabError::new(codes::FORBIDDEN,"缺少有效的本机管理身份"));
    }
    Ok(())
}

async fn run_management(app: AppHandle, cmd: String, body: Value) -> CResult<Value> {
    use super::management::{parse, required, storage};
    use crate::skills::commands as skills;
    // UI 动作不写协作数据：直接派发到主窗口后返回，避免末尾无意义的
    // `wise-collab-changed` 刷新广播。
    if cmd == "ui.open-web" {
        return super::open_web::dispatch(&app, &body);
    }
    if cmd == "ui.reload-web" {
        return super::open_web::dispatch_reload(&app, &body);
    }
    if cmd.starts_with("web.") {
        return crate::web_automation::dispatch_management(&app, &cmd, body).await;
    }
    let out = match cmd.as_str() {
        "capabilities.probe" => serde_json::to_value(super::commands::collab_probe_engine(app.clone()).await?)?,
        "catalog.skills.list" => {
            let roots=skills::skills_detect_external_paths(app.clone()).await.map_err(storage)?;
            let mut all=Vec::new(); let mut seen=std::collections::HashSet::new();
            for root in roots.iter().filter(|root|root.exists) {
                let rows=skills::skills_scan_path(skills::PathArg{path:root.path.clone()}).await.map_err(storage)?;
                for row in rows { if row.has_skill_md && seen.insert(row.location.clone()) { all.push(row); } }
            }
            json!({"roots":roots,"skills":all})
        }
        "repository.add" => {
            let a = app.clone();
            blocking(move || {
                let path = str_arg(&body, "path")
                    .or_else(|| str_arg(&body, "repositoryPath"))
                    .or_else(|| str_arg(&body, "folderPath"))
                    .ok_or_else(|| CollabError::invalid("缺少 path（本地仓库目录绝对路径）"))?
                    .to_string();
                let repo_type = str_arg(&body, "repositoryType")
                    .or_else(|| str_arg(&body, "type"))
                    .unwrap_or("backend")
                    .to_string();
                let icon_name = str_arg(&body, "iconDisplayName").map(str::to_string);
                let icon_color = str_arg(&body, "iconColor").map(str::to_string);
                let repo = crate::app_state_commands::create_repository_from_path(
                    a,
                    path,
                    repo_type,
                    icon_name,
                    icon_color,
                )
                .map_err(storage)?;
                Ok(serde_json::to_value(repo)?)
            })
            .await?
        }
        "agent.provision-repo" => {
            let a = app.clone();
            blocking(move || {
                // If caller passed a local repositoryPath not yet registered in Wise, auto-register it first.
                if let Some(raw_path) = str_arg(&body, "repositoryPath").or_else(|| str_arg(&body, "path")) {
                    let repos_now = super::commands::repos_of(&a);
                    let already = repos_now.values().any(|r| {
                        r.path.trim_end_matches('/') == raw_path.trim_end_matches('/')
                            || std::fs::canonicalize(&r.path).ok() == std::fs::canonicalize(raw_path).ok()
                    });
                    if !already && std::path::Path::new(raw_path).is_dir() {
                        let repo_type = str_arg(&body, "repositoryType").unwrap_or("backend").to_string();
                        let _ = crate::app_state_commands::create_repository_from_path(
                            a.clone(),
                            raw_path.to_string(),
                            repo_type,
                            None,
                            None,
                        );
                    }
                }
                let repos = super::commands::repos_of(&a);
                let db = a.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                super::management::command(&conn, &repos, &cmd, &body)
            })
            .await?
        }
        "project.create" | "project.attach" => {
            let a=app.clone();
            blocking(move || {
                let db=a.state::<crate::wise_db::WiseDb>();
                let row=if cmd=="project.create" {
                    crate::app_state_commands::create_project(db,required(&body,"name")?.into(),None,None,body["rootPath"].as_str().map(str::to_owned)).map_err(storage)?
                } else {
                    crate::app_state_commands::add_repository_to_project(db,required(&body,"projectId")?.into(),body["repositoryId"].as_i64().ok_or_else(|| CollabError::invalid("缺少 repositoryId"))?).map_err(storage)?
                };
                Ok(serde_json::to_value(row)?)
            }).await?
        }
        "catalog.skills.scan" => serde_json::to_value(skills::skills_scan_path(parse(&body)?).await.map_err(storage)?)?,
        "catalog.skills.import" => serde_json::to_value(skills::skills_import_copy(parse(&body)?).await.map_err(storage)?)?,
        "catalog.skills.delete" => { skills::skills_delete_imported(parse(&body)?).await.map_err(storage)?; json!({"deleted":true}) }
        "catalog.skills.read" | "catalog.skills.link" | "catalog.skills.export" => {
            let a = app.clone();
            blocking(move || Ok(match cmd.as_str() {
                "catalog.skills.read" => serde_json::to_value(skills::skills_read_instruction(a,parse(&body)?).map_err(storage)?)?,
                "catalog.skills.link" => serde_json::to_value(skills::skills_import_symlink(parse(&body)?).map_err(storage)?)?,
                _ => { skills::skills_export_symlink(parse(&body)?).map_err(storage)?; json!({"exported":true}) }
            })).await?
        }
        "catalog.mcp.test" => {
            let a = app.clone();
            let server = blocking(move || {
                let db = a.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                crate::mcp::storage::get_by_id(&conn,required(&body,"serverId")?).map_err(storage)?
                    .ok_or_else(|| CollabError::new(codes::NOT_FOUND,"MCP 服务不存在"))
            }).await?;
            serde_json::to_value(crate::mcp::transport::test_transport(&server).await)?
        }
        "a2a.peers" => {
            let enabled_only = body.get("enabledOnly").and_then(Value::as_bool).unwrap_or(true);
            let peers = crate::a2a::commands::a2a_list_global_peers(app.clone(), Some(enabled_only))
                .await
                .map_err(storage)?;
            let status = crate::a2a::server::server_status(&app).await.map_err(storage)?;
            json!({ "serverStatus": status, "peers": peers })
        }
        "a2a.send" => {
            let target_ref = str_arg(&body, "agentId")
                .or_else(|| str_arg(&body, "remoteAgentId"))
                .or_else(|| str_arg(&body, "agentName"))
                .or_else(|| str_arg(&body, "url"))
                .ok_or_else(|| CollabError::invalid("需要 agentId、agentName 或 url"))?
                .to_string();
            let message = str_arg(&body, "message")
                .or_else(|| str_arg(&body, "content"))
                .unwrap_or("")
                .to_string();
            let data = body.get("data").cloned().filter(|v| !v.is_null());
            let files: Option<Vec<crate::a2a::client::A2aOutboundFileSpec>> = body
                .get("files")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok());
            let context_id = str_arg(&body, "contextId").map(str::to_string);
            let task_id = str_arg(&body, "taskId").map(str::to_string);
            let blocking_flag = body.get("blocking").and_then(Value::as_bool).unwrap_or(true);
            let local_agent_id = str_arg(&body, "localAgentId").map(str::to_string);
            let metadata = body.get("metadata").cloned();
            let rec = crate::a2a::commands::a2a_send_message(
                app.clone(),
                crate::a2a::commands::A2aSendMessageInput {
                    remote_agent_id: target_ref,
                    message,
                    data,
                    files,
                    context_id,
                    task_id,
                    stream: Some(false),
                    blocking: Some(blocking_flag),
                    local_agent_id,
                    push_notification_config: None,
                    metadata,
                },
            )
            .await
            .map_err(storage)?;
            serde_json::to_value(rec)?
        }
        "a2a.task" => {
            let task_id = str_arg(&body, "taskId")
                .or_else(|| str_arg(&body, "id"))
                .ok_or_else(|| CollabError::invalid("缺少 taskId"))?
                .to_string();
            let refresh = body.get("refresh").and_then(Value::as_bool).unwrap_or(true);
            let rec = crate::a2a::commands::a2a_get_task(app.clone(), task_id, Some(refresh))
                .await
                .map_err(storage)?;
            serde_json::to_value(rec)?
        }
        "a2a.cancel" => {
            let task_id = str_arg(&body, "taskId")
                .or_else(|| str_arg(&body, "id"))
                .ok_or_else(|| CollabError::invalid("缺少 taskId"))?
                .to_string();
            let rec = crate::a2a::commands::a2a_cancel_task(app.clone(), task_id)
                .await
                .map_err(storage)?;
            serde_json::to_value(rec)?
        }
        "a2a.cards" => {
            let cards = crate::a2a::commands::a2a_get_local_agent_cards(app.clone())
                .await
                .map_err(storage)?;
            serde_json::to_value(cards)?
        }
        "a2a.agents.list" => {
            let enabled_only = body.get("enabledOnly").and_then(Value::as_bool).unwrap_or(false);
            let peers = crate::a2a::commands::a2a_list_global_peers(app.clone(), Some(enabled_only))
                .await
                .map_err(storage)?;
            serde_json::to_value(peers)?
        }
        "a2a.agents.discover" => {
            let url = required(&body, "url")?.to_string();
            let auth = body
                .get("auth")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            let discovered = crate::a2a::client::discover_agent_card(&url, &auth)
                .await
                .map_err(storage)?;
            serde_json::to_value(discovered)?
        }
        "a2a.agents.add" => {
            let url = required(&body, "url")?.to_string();
            let auth_type = body.get("authType").and_then(Value::as_str).unwrap_or("none").to_string();
            let auth_header = body.get("authHeader").and_then(Value::as_str).unwrap_or("Authorization").to_string();
            let auth_token = body.get("authToken").and_then(Value::as_str).unwrap_or("").to_string();
            let auth = crate::a2a::client::A2aAuthConfig {
                auth_type: auth_type.clone(),
                auth_header: auth_header.clone(),
                auth_token: auth_token.clone(),
            };
            let discovered = crate::a2a::client::discover_agent_card(&url, &auth)
                .await
                .map_err(storage)?;
            let custom_name = body.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            let a = app.clone();
            let saved = blocking(move || {
                let db = a.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                crate::a2a::storage::upsert_remote_agent(
                    &conn,
                    &crate::a2a::storage::SaveA2aRemoteAgentInput {
                        id: None,
                        name: custom_name.unwrap_or_else(|| discovered.card.name.clone()),
                        description: discovered.card.description.clone(),
                        endpoint_url: discovered.endpoint_url,
                        card_url: discovered.card_url,
                        protocol_version: Some(discovered.card.protocol_version.clone()),
                        agent_card: Some(discovered.card),
                        auth_type: Some(auth_type),
                        auth_header: Some(auth_header),
                        auth_token: Some(auth_token),
                        enabled: Some(true),
                        last_synced_at: Some(super::util::now_ms()),
                        last_status: Some("online".into()),
                        last_error: None,
                    },
                )
                .map_err(storage)
            })
            .await?;
            serde_json::to_value(saved)?
        }
        "a2a.agents.remove" => {
            let agent_id = required(&body, "agentId")?.to_string();
            let a = app.clone();
            blocking(move || {
                let db = a.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                crate::a2a::storage::delete_remote_agent(&conn, &agent_id).map_err(storage)?;
                Ok(json!({ "deleted": true }))
            })
            .await?
        }
        "a2a.tasks.list" => {
            let direction = body.get("direction").and_then(Value::as_str).map(str::to_string);
            let remote_agent_id = body.get("remoteAgentId").and_then(Value::as_str).map(str::to_string);
            let limit = body.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
            let list = crate::a2a::commands::a2a_list_tasks(app.clone(), direction, remote_agent_id, Some(limit))
                .await
                .map_err(storage)?;
            serde_json::to_value(list)?
        }
        "a2a.server.status" => {
            let status = crate::a2a::server::server_status(&app).await.map_err(storage)?;
            serde_json::to_value(status)?
        }
        "a2a.server.start" => {
            let status = crate::a2a::commands::a2a_server_start(app.clone()).await.map_err(storage)?;
            serde_json::to_value(status)?
        }
        "a2a.server.stop" => {
            let status = crate::a2a::commands::a2a_server_stop(app.clone()).await.map_err(storage)?;
            serde_json::to_value(status)?
        }
        _ => {
            let a = app.clone();
            blocking(move || {
                let repos = super::commands::repos_of(&a);
                let db = a.state::<crate::wise_db::WiseDb>();
                let conn = db.conn();
                super::management::command(&conn,&repos,&cmd,&body)
            }).await?
        }
    };
    notify(&app,None);
    Ok(out)
}

async fn handle_management(AxumState(inner): AxumState<Inner>, AxumPath(cmd): AxumPath<String>, headers: HeaderMap, body: Result<Json<Value>,axum::extract::rejection::JsonRejection>) -> Response {
    if let Err(error) = authorize_management(&inner.management_secret,&headers) { return reply(Err(error)); }
    let body=match body { Ok(Json(value))=>value, Err(error)=>return reply(Err(CollabError::invalid(format!("JSON 参数无效：{error}")))) };
    let want_compact_text = cmd.starts_with("web.")
        && headers
            .get(axum::http::header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.contains("text/plain"))
            .unwrap_or(false);
    let res = run_management(inner.app, cmd.clone(), body).await;
    if want_compact_text {
        return crate::web_automation::format_compact_text_response(&cmd, res);
    }
    reply(res)
}

async fn handle_web_mcp(
    AxumState(inner): AxumState<Inner>,
    headers: HeaderMap,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    if let Err(error) = authorize_management(&inner.management_secret, &headers) {
        return reply(Err(error));
    }
    let req = match body {
        Ok(Json(value)) => value,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("Invalid JSON: {error}") }
                })),
            )
                .into_response();
        }
    };
    let resp = crate::web_automation::handle_mcp_jsonrpc(&inner.app, req).await;
    (StatusCode::OK, Json(resp)).into_response()
}

async fn handle_webhook(
    AxumState(inner): AxumState<Inner>,
    AxumPath(token): AxumPath<String>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Response {
    let payload = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let event_id = headers
        .get("x-webhook-event-id")
        .or_else(|| headers.get("idempotency-key"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let app = inner.app.clone();
    reply(
        blocking(move || {
            let repos = super::commands::repos_of(&app);
            let db = app.state::<crate::wise_db::WiseDb>();
            let conn = db.conn();
            let outcome = super::automations::trigger_webhook(
                &conn,
                &token,
                event_id.as_deref(),
                &payload,
                &repos,
            )?;
            notify(&app, outcome.requirement_id.as_deref());
            Ok(serde_json::to_value(outcome)?)
        })
        .await,
    )
}

async fn serve_local_preview_raw(path: PathBuf) -> Response {
    let read_res = tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, &'static str), StatusCode> {
        let meta = std::fs::metadata(&path).map_err(|_| StatusCode::NOT_FOUND)?;
        if !meta.is_file() {
            return Err(StatusCode::NOT_FOUND);
        }
        if meta.len() > super::open_web::MAX_LOCAL_PREVIEW_BYTES {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        let bytes = std::fs::read(&path).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let content_type = super::open_web::local_preview_content_type(&path);
        Ok((bytes, content_type))
    })
    .await;

    match read_res {
        Ok(Ok((bytes, content_type))) => (
            StatusCode::OK,
            [
                (axum::http::header::CONTENT_TYPE, content_type),
                (axum::http::header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        Ok(Err(status)) => (status, "Preview unavailable").into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Preview read error").into_response(),
    }
}

async fn handle_local_preview(AxumPath(token): AxumPath<String>) -> Response {
    let Some(path) = super::open_web::lookup_local_preview_file(&token) else {
        return (StatusCode::NOT_FOUND, "Preview not found").into_response();
    };
    if super::open_web::is_local_preview_html(&path) {
        return serve_local_preview_raw(path).await;
    }
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image");
    let html = super::open_web::render_local_image_viewer_html(&token, filename);
    (
        StatusCode::OK,
        [
            (axum::http::header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (axum::http::header::CACHE_CONTROL, "no-store"),
        ],
        html,
    )
        .into_response()
}

async fn handle_local_preview_raw(AxumPath(token): AxumPath<String>) -> Response {
    let Some(path) = super::open_web::lookup_local_preview_file(&token) else {
        return (StatusCode::NOT_FOUND, "Preview not found").into_response();
    };
    serve_local_preview_raw(path).await
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "service": "wise-collab" }))
}

pub async fn ensure_started(app: AppHandle) -> Result<u16, String> {
    let _startup = STARTUP.lock().await;
    if let Some(p) = port() {
        return Ok(p);
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|e| format!("协作桥监听失败：{e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let listener = {
        use axum::serve::ListenerExt;
        listener.tap_io(|stream| {
            let _ = stream.set_nodelay(true);
        })
    };
    let dir = collab_dir().ok_or("无法定位协作目录")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    restrict(&dir,0o700);
    let management_secret = uuid::Uuid::new_v4().to_string();
    let secret_for_cache = management_secret.clone();
    let credentials = dir.join("management.json");
    crate::wise_paths::write_file_atomic(&credentials,&json!({"secret":management_secret}).to_string())?;
    restrict(&credentials,0o600);
    // 写出内置浏览器原生 Streamable-HTTP MCP 配置，供支持 --mcp-config 的会话零冷启动挂载
    let mcp_cfg_path = dir.join("wise-web-mcp.json");
    let mcp_cfg = json!({
        "mcpServers": {
            "wise-web": {
                "type": "http",
                "url": format!("http://127.0.0.1:{port}/v1/mcp/web"),
                "headers": {
                    "X-Wise-Management-Secret": management_secret
                }
            }
        }
    });
    if let Err(e) = crate::wise_paths::write_file_atomic(&mcp_cfg_path, &mcp_cfg.to_string()) {
        eprintln!("[collab_bridge] write wise-web-mcp.json failed: {e}");
    } else {
        restrict(&mcp_cfg_path, 0o600);
    }
    let router = Router::new()
        .route("/health", get(health))
        .route("/v1/collab/{cmd}", post(handle))
        .route("/v1/discussion/{cmd}", post(handle_discussion))
        .route("/v1/manage/{cmd}", post(handle_management))
        .route("/v1/mcp/web", post(handle_web_mcp))
        .route("/v1/webhooks/{token}", post(handle_webhook))
        .route("/v1/local-preview/{token}", get(handle_local_preview))
        .route("/v1/local-preview/{token}/raw", get(handle_local_preview_raw))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(Inner { app: app.clone(), management_secret });
    tauri::async_runtime::spawn(async move {
        if let Err(e) = axum::serve(listener, router).await {
            eprintln!("[collab_bridge] server error: {e}");
        }
        if let Ok(mut g) = PORT.lock() {
            *g = None;
        }
        if let Ok(mut g) = MANAGEMENT_SECRET.lock() {
            *g = None;
        }
    });
    if let Ok(mut g) = PORT.lock() {
        *g = Some(port);
    }
    if let Ok(mut g) = MANAGEMENT_SECRET.lock() {
        *g = Some(secret_for_cache);
    }
    let dir = collab_dir().ok_or("无法定位协作目录")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    crate::wise_paths::write_file_atomic(
        &dir.join("bridge.json"),
        &json!({ "port": port, "pid": std::process::id(), "startedAt": super::util::now_ms() }).to_string(),
    )?;
    // Sweep orphaned discussion credential files from prior process runs (in-memory IDENTITIES starts empty).
    let discussions_dir = dir.join("discussions");
    if let Ok(entries) = std::fs::read_dir(&discussions_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    install_cli()?;
    Ok(port)
}

/// Background maintenance: bridge self-healing, lease expiry, health TTL rechecks, requirement evaluation.
pub fn spawn_maintenance(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        if let Err(e) = ensure_started(app.clone()).await {
            eprintln!("[collab_bridge] {e}");
        }
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            if port().is_none() {
                if let Err(e) = ensure_started(app.clone()).await {
                    eprintln!("[collab_bridge] self-heal restart failed: {e}");
                }
            }
            if let Err(e) = super::commands::maintenance_tick(app.clone()).await {
                eprintln!("[collab_maintenance] {e}");
            }
        }
    });
}
