//! Short-lived authenticated identities for read-only agent discussions.
//! Session secrets remain local and never form part of the model's conversation.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use rusqlite::Connection;
use super::error::{codes, CResult, CollabError};

#[derive(Clone)]
struct Identity { agent_id: String, secret: String, auth_version: i64, expires_at: i64 }
static IDENTITIES: OnceLock<Mutex<HashMap<String, Identity>>> = OnceLock::new();
fn identities() -> &'static Mutex<HashMap<String, Identity>> { IDENTITIES.get_or_init(Default::default) }

pub fn issue(conn: &Connection, agent_id: &str) -> CResult<(String, String)> {
    let agent = super::agents::get_agent(conn, agent_id)?;
    if agent.status == "archived" || agent.active_revision == 0 {
        return Err(CollabError::new(codes::FORBIDDEN, "智能体尚未发布或已归档"));
    }
    let id = super::util::new_id("discussion");
    let secret = format!("{}{}", super::util::new_id("key"), super::util::new_id("key"));
    let now = super::util::now_ms();
    let mut sessions = identities().lock().map_err(|_| CollabError::state("讨论身份服务不可用"))?;
    sessions.retain(|id, session| {
        if session.expires_at <= now { super::bridge::remove_discussion_credentials(id); return false; }
        true
    });
    sessions.insert(id.clone(), Identity { agent_id: agent_id.into(), secret: secret.clone(),
        auth_version: agent.auth_version, expires_at: now + 24 * 60 * 60 * 1000 });
    Ok((id, secret))
}

pub fn authorize(conn: &Connection, id: &str, secret: &str) -> CResult<String> {
    let identity = identities().lock().map_err(|_| CollabError::state("讨论身份服务不可用"))?
        .get(id).filter(|s| s.secret == secret).cloned()
        .ok_or_else(|| CollabError::new(codes::FORBIDDEN, "讨论身份无效"))?;
    if identity.expires_at <= super::util::now_ms() {
        revoke(id);
        return Err(CollabError::new(codes::FORBIDDEN, "讨论身份已过期"));
    }
    let agent = super::agents::get_agent(conn, &identity.agent_id)?;
    if agent.status == "archived" || agent.auth_version != identity.auth_version {
        revoke(id);
        return Err(CollabError::new(codes::FORBIDDEN, "智能体授权已变更，请重新开始讨论"));
    }
    Ok(identity.agent_id.clone())
}

pub fn revoke(id: &str) {
    if let Ok(mut sessions) = identities().lock() { sessions.remove(id); }
    super::bridge::remove_discussion_credentials(id);
}

/// Authenticated discussion operations; callers never supply the sender identity.
pub fn command(conn: &Connection, repos: &super::RepoDirectory, agent: &str, cmd: &str, body: &serde_json::Value) -> CResult<serde_json::Value> {
    use serde_json::json;
    let required = |key: &str| body[key].as_str().map(str::trim).filter(|s| !s.is_empty())
        .ok_or_else(|| CollabError::invalid(format!("需要 {key}")));
    match cmd {
        "directory" => {
            let agents = super::agents::list_agents(conn,false)?.iter().map(|agent| {
                let mut summary=super::agents::agent_summary_json(agent);
                summary["bindings"]=json!(super::agents::list_bindings(conn,&agent.id,false)?);
                Ok(summary)
            }).collect::<CResult<Vec<_>>>()?;
            let mut repositories=repos.values().collect::<Vec<_>>();
            repositories.sort_by_key(|r|r.id);
            let actual_port = crate::a2a::server::running_bind_info().map(|(_, p, _)| p);
            let a2a_peers: Vec<_> = crate::a2a::storage::list_global_a2a_peers(conn, actual_port, true)
                .unwrap_or_default()
                .into_iter()
                .filter(|p| p.local_agent_id.as_deref() != Some(agent))
                .collect();
            Ok(json!({"selfAgentId":agent,"agents":agents,"repositories":repositories,"a2aPeers":a2a_peers}))
        }
        "a2a-agents" => {
            let actual_port = crate::a2a::server::running_bind_info().map(|(_, p, _)| p);
            let a2a_peers: Vec<_> = crate::a2a::storage::list_global_a2a_peers(conn, actual_port, true)
                .map_err(|e| CollabError::new(codes::STORAGE_ERROR, e))?
                .into_iter()
                .filter(|p| p.local_agent_id.as_deref() != Some(agent))
                .collect();
            Ok(json!({"selfAgentId":agent,"agents":a2a_peers}))
        }
        "agent-send" => {
            let target = required("agentId")?;
            if target == agent { return Err(CollabError::invalid("请指定其他智能体")); }
            let input = super::requirements::DispatchIntentInput {
                request_id: format!("discussion-peer:{agent}:{}", required("requestId")?),
                origin_session_id: Some("wise-discussion".into()), origin_message_id: Some(agent.into()),
                agent_id: target.into(), mode: "execute".into(), body: required("content")?.into(),
                ..Default::default()
            };
            let matrix = super::runtime::load_matrix(conn)?;
            Ok(serde_json::to_value(super::requirements::dispatch_to_agent(conn, &input, repos, &matrix)?)?)
        }
        "agent-replies" => {
            let key = format!("discussion-peer:{agent}:{}", required("requestId")?);
            let raw: String = conn.query_row("SELECT result_json FROM agent_dispatch_intents WHERE request_id=?1 AND origin_session_id='wise-discussion' AND origin_message_id=?2",
                rusqlite::params![key,agent], |r| r.get(0)).map_err(|_| CollabError::invalid("本智能体没有这条消息"))?;
            let sent: super::requirements::DispatchResult = serde_json::from_str(&raw)?;
            let id = sent.requirement_id.ok_or_else(|| CollabError::state("消息没有执行记录"))?;
            let replies = super::model::list_attempts_for_requirement(conn, &id)?.into_iter()
                .map(|a| json!({"attemptId":a.id,"state":a.state,"result":a.result_json,"reported":a.reported})).collect::<Vec<_>>();
            Ok(json!({"requirementId":id,"tasks":super::model::list_tasks(conn,&id,true)?,"replies":replies}))
        }
        _ => Err(CollabError::new(codes::FORBIDDEN,"讨论通道不支持此命令")),
    }
}
