//! 群组 = 共同工作范围 + 持久成员实例 + 共享消息。
//! 每次唤醒复用任务调度器的租约、fencing、会话与重试；空闲实例不占 CLI 进程。
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agents::{self, AgentBinding, BindingOverride};
use super::error::{codes, CResult, CollabError};
use super::model::{self, TaskRow};
use super::util::{hash_json, new_id, now_ms, parse_json_or, tx};
use super::{runtime, RepoDirectory};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateGroupInput {
    pub name: String,
    pub project_id: String,
    pub repository_id: i64,
    pub agent_ids: Vec<String>,
    pub scope: BindingOverride,
    pub request_id: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SendGroupMessage {
    pub group_id: String,
    pub request_id: String,
    pub content: String,
    pub mentions: Vec<String>,
    pub mode: Option<String>,
}

pub fn get(conn: &Connection, id: &str) -> CResult<Value> {
    let mut group = conn.query_row(
        "SELECT id,name,project_id,repository_id,requirement_id,scope_json,status,row_version,scope_version,updated_at,archived_at,max_auto_turns FROM agent_groups WHERE id=?1",
        [id], |r| Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,
            "projectId":r.get::<_,String>(2)?,"repositoryId":r.get::<_,i64>(3)?,
            "requirementId":r.get::<_,String>(4)?,"scope":parse_json_or::<Value>(&r.get::<_,String>(5)?,json!({})),
            "status":r.get::<_,String>(6)?,"rowVersion":r.get::<_,i64>(7)?,"scopeVersion":r.get::<_,i64>(8)?,
            "updatedAt":r.get::<_,i64>(9)?,"archivedAt":r.get::<_,Option<i64>>(10)?,"maxAutoTurns":r.get::<_,i64>(11)?})),
    ).optional()?.ok_or_else(|| CollabError::not_found("智能体群组", id))?;
    let mut stmt = conn.prepare(
        "SELECT p.id,p.name,p.status,p.active_revision,m.instance_id,
           (SELECT t.id FROM collab_tasks t WHERE t.requirement_id=g.requirement_id AND t.executor_agent_id=p.id AND t.active=1 ORDER BY CASE WHEN t.state='running' THEN 0 WHEN t.state IN ('ready','waiting_dependencies','waiting_change','checking') THEN 1 ELSE 2 END,t.created_at DESC,t.rowid DESC LIMIT 1)
         FROM agent_group_members m JOIN repository_agent_profiles p ON p.id=m.agent_id
         JOIN agent_groups g ON g.id=m.group_id WHERE m.group_id=?1 ORDER BY m.joined_at,m.instance_id")?;
    let mut members = stmt.query_map([id], |r| {
        let task_id: Option<String> = r.get(5)?;
        Ok(json!({"agentId":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"status":r.get::<_,String>(2)?,
            "revision":r.get::<_,i64>(3)?,"instanceId":r.get::<_,String>(4)?,"taskId":task_id}))
    })?.collect::<Result<Vec<_>,_>>()?;
    for member in &mut members {
        if let Some(task_id) = member["taskId"].as_str().map(str::to_string) {
            let task = model::load_task(conn, &task_id)?;
            member["taskState"] = json!(task.state);
            member["taskError"] = task
                .result
                .as_ref()
                .and_then(|r| r.get("failureReason"))
                .cloned()
                .unwrap_or(Value::Null);
            member["taskResult"] = task.result.clone().unwrap_or(Value::Null);
            member["sessionId"] = latest_session(conn, &task.id)?;
        } else {
            member["taskState"] = Value::Null;
        }
        let mut sessions = conn.prepare("SELECT DISTINCT a.session_id FROM agent_group_runs r JOIN collab_attempts a ON a.task_id=r.task_id WHERE r.group_id=?1 AND r.agent_id=?2 AND a.session_id IS NOT NULL ORDER BY a.created_at DESC,a.rowid DESC")?;
        let session_ids = sessions.query_map(params![id, member["agentId"].as_str()], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
        if member["sessionId"].is_null() { member["sessionId"] = json!(session_ids.first()); }
        member["executionSessionIds"] = json!(session_ids);
        let pending: i64 = conn.query_row("SELECT COUNT(*) FROM collab_tasks WHERE requirement_id=?1 AND executor_agent_id=?2 AND active=1 AND state IN ('ready','running','waiting_dependencies','waiting_change','checking')", params![group["requirementId"].as_str(),member["agentId"].as_str()], |r|r.get(0))?;
        member["pendingCount"] = json!(pending);
    }
    group["members"] = json!(members);
    Ok(group)
}

pub fn list(conn: &Connection) -> CResult<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT id FROM agent_groups WHERE archived_at IS NULL ORDER BY created_at DESC,id",
    )?;
    let ids = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    ids.iter().map(|id| get(conn, id)).collect()
}

pub fn create(conn: &Connection, input: CreateGroupInput) -> CResult<Value> {
    tx(conn, |c| {
        let payload_hash = hash_json(
            &json!({"name":input.name.trim(),"project":input.project_id,"repository":input.repository_id,"agents":input.agent_ids,"scope":input.scope}),
        );
        if !input.request_id.is_empty() {
            if let Some(prev) = super::util::request_replay(
                c,
                &input.request_id,
                "create_agent_group",
                &payload_hash,
            )? {
                return get(c, prev["id"].as_str().unwrap());
            }
        }
        if input.agent_ids.len() > 32 || input.name.chars().count() > 100 {
            return Err(CollabError::invalid("群组名称最多 100 字，成员最多 32 位"));
        }
        if input.name.trim().is_empty() || input.agent_ids.is_empty() {
            return Err(CollabError::invalid(
                "请输入群组名称并选择至少一位智能体；单成员工作范围也可独立保活",
            ));
        }
        if !agents::repository_in_project(c, &input.project_id, input.repository_id)? {
            return Err(CollabError::invalid("工作范围的仓库必须属于所选项目"));
        }
        let id = new_id("group");
        let req = new_id("req");
        let now = now_ms();
        c.execute("INSERT INTO collab_requirements(id,title,body,owner_project_id,stage,active_plan_revision,max_concurrent_attempts,created_at,updated_at)
            VALUES(?1,?2,'智能体群组共享工作范围',?3,'executing',1,8,?4,?4)",params![req,input.name.trim(),input.project_id,now])?;
        c.execute("INSERT INTO collab_requirement_projects(requirement_id,project_id,created_at) VALUES(?1,?2,?3)",params![req,input.project_id,now])?;
        c.execute("INSERT INTO agent_groups(id,name,project_id,repository_id,requirement_id,scope_json,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![id,input.name.trim(),input.project_id,input.repository_id,req,serde_json::to_string(&input.scope)?,now])?;
        for agent in &input.agent_ids {
            set_member_locked(c, &id, agent, true)?;
        }
        let group = get(c, &id)?;
        if !input.request_id.is_empty() {
            super::util::request_record(
                c,
                &input.request_id,
                "create_agent_group",
                &payload_hash,
                &json!({"id":id}),
            )?;
        }
        Ok(group)
    })
}

fn set_member_locked(c: &Connection, group_id: &str, agent_id: &str, present: bool) -> CResult<()> {
    let g = get(c, group_id)?;
    ensure_not_archived(&g)?;
    if present {
        if g["members"].as_array().unwrap().len() >= 32
            && !g["members"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["agentId"] == agent_id)
        {
            return Err(CollabError::invalid("群组最多 32 位成员"));
        }
        let p = agents::get_agent(c, agent_id)?;
        if p.active_revision == 0 || matches!(p.status.as_str(), "disabled" | "archived") {
            return Err(CollabError::state(format!(
                "请先发布「{}」的配置，并确保未停用或归档",
                p.name
            )));
        }
        if g["members"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["name"] == p.name && m["agentId"] != agent_id)
        {
            return Err(CollabError::invalid("群内名称必须唯一，便于准确 @成员"));
        }
        c.execute("INSERT OR IGNORE INTO agent_group_members(group_id,agent_id,instance_id,joined_at) VALUES(?1,?2,?3,?4)",params![group_id,agent_id,new_id("instance"),now_ms()])?;
    } else {
        let req = g["requirementId"].as_str().unwrap();
        let mut stmt=c.prepare("SELECT id FROM collab_tasks WHERE requirement_id=?1 AND executor_agent_id=?2 AND active=1")?;
        let ids = stmt
            .query_map(params![req, agent_id], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for id in ids {
            c.execute("UPDATE collab_tasks SET active=0,state=CASE WHEN state IN ('running','succeeded','failed','cancelled') THEN state ELSE 'cancelled' END WHERE id=?1",[&id])?;
            super::scheduler::request_stop_for_task(c, &id, "group_member_removed")?;
        }
        c.execute(
            "DELETE FROM agent_group_members WHERE group_id=?1 AND agent_id=?2",
            params![group_id, agent_id],
        )?;
    }
    Ok(())
}

pub fn set_member(c: &Connection, group: &str, agent: &str, present: bool) -> CResult<Value> {
    tx(c, |c| {
        set_member_locked(c, group, agent, present)?;
        bump(c, group)?;
        get(c, group)
    })
}

pub fn control(c: &Connection, group: &str, paused: bool) -> CResult<Value> {
    tx(c, |c| {
        let g = get(c, group)?;
        ensure_not_archived(&g)?;
        c.execute(
            "UPDATE agent_groups SET status=?2 WHERE id=?1",
            params![group, if paused { "paused" } else { "active" }],
        )?;
        if paused {
            super::scheduler::request_stop_for_requirement(
                c,
                g["requirementId"].as_str().unwrap(),
                "group_paused",
            )?;
        }
        bump(c, group)?;
        get(c, group)
    })
}

/// Synthetic binding authorizes only this group scope; it never broadens a profile's other bindings.
pub fn binding(c: &Connection, group: &str, agent: &str) -> CResult<AgentBinding> {
    binding_impl(c, group, agent, true)
}

pub fn inspection_binding(c: &Connection, group: &str, agent: &str) -> CResult<AgentBinding> {
    binding_impl(c, group, agent, false)
}

fn binding_impl(
    c: &Connection,
    group: &str,
    agent: &str,
    require_active: bool,
) -> CResult<AgentBinding> {
    let g = get(c, group)?;
    ensure_not_archived(&g)?;
    let member = g["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["agentId"] == agent)
        .ok_or_else(|| CollabError::state("该智能体已不在群内"))?;
    let project = g["projectId"].as_str().unwrap();
    let repo = g["repositoryId"].as_i64().unwrap();
    if require_active && !agents::repository_in_project(c, project, repo)? {
        return Err(CollabError::state("群组工作范围已撤销"));
    }
    let p = agents::get_agent(c, agent)?;
    if require_active && matches!(p.status.as_str(), "disabled" | "archived") {
        return Err(CollabError::state("群成员已停用"));
    }
    let mut ov: BindingOverride = serde_json::from_value(g["scope"].clone())?;
    let existing = agents::find_binding(c, agent, Some(project), repo)?;
    if let Some(b) = &existing {
        ov.skills_enable
            .extend(b.override_cfg.skills_enable.clone());
        ov.mcps_enable.extend(b.override_cfg.mcps_enable.clone());
        ov.skills_disable
            .extend(b.override_cfg.skills_disable.clone());
        ov.mcps_disable.extend(b.override_cfg.mcps_disable.clone());
        ov.knowledge_refs
            .extend(b.override_cfg.knowledge_refs.clone());
        if let Some(md) = &b.override_cfg.agents_md {
            ov.agents_md = Some(format!(
                "{}\n\n{}",
                ov.agents_md.as_deref().unwrap_or(""),
                md
            ));
        }
    }
    Ok(AgentBinding {
        id: member["instanceId"].as_str().unwrap().into(),
        agent_id: agent.into(),
        project_id: project.into(),
        repository_id: repo,
        responsibility: format!("群组「{}」成员", g["name"].as_str().unwrap()),
        role_tags: vec![],
        access_scope: existing
            .map(|b| b.access_scope)
            .unwrap_or_else(|| "read_write".into()),
        override_cfg: ov,
        is_default: false,
        status: "active".into(),
        auth_version: p.auth_version,
        created_at: 0,
        updated_at: 0,
    })
}

pub fn history(c: &Connection, group: &str, after: i64, limit: i64) -> CResult<Vec<Value>> {
    message_rows(c, group, after, None, limit)
}

fn message_rows(
    c: &Connection,
    group: &str,
    after: i64,
    before: Option<i64>,
    limit: i64,
) -> CResult<Vec<Value>> {
    get(c, group)?;
    if after < 0 || before.is_some_and(|b| b <= 0) {
        return Err(CollabError::invalid("消息游标无效"));
    }
    let ascending = after > 0 && before.is_none();
    let sql=format!("SELECT sequence,id,sender_agent_id,content,mentions_json,created_at,sender_name,kind,root_message_id,reply_to_id FROM agent_group_messages WHERE group_id=?1 AND sequence>?2 AND (?3 IS NULL OR sequence<?3) ORDER BY sequence {} LIMIT ?4",if ascending {"ASC"} else {"DESC"});
    let mut stmt = c.prepare(&sql)?;
    let mut rows=stmt.query_map(params![group,after,before,limit.clamp(1,200)],|r| Ok(json!({"sequence":r.get::<_,i64>(0)?,"id":r.get::<_,String>(1)?,
        "senderAgentId":r.get::<_,Option<String>>(2)?,"content":r.get::<_,String>(3)?,"mentions":parse_json_or::<Value>(&r.get::<_,String>(4)?,json!([])),"createdAt":r.get::<_,i64>(5)?,
        "senderName":r.get::<_,Option<String>>(6)?,"kind":r.get::<_,String>(7)?,"rootMessageId":r.get::<_,Option<String>>(8)?,"replyToId":r.get::<_,Option<String>>(9)?})))?.collect::<Result<Vec<_>,_>>()?;
    if !ascending {
        rows.reverse();
    }
    for row in &mut rows {
        row["runs"] = json!(message_runs(c, row["id"].as_str().unwrap())?);
    }
    Ok(rows)
}

pub fn history_page(
    c: &Connection,
    group: &str,
    after: i64,
    before: Option<i64>,
    limit: i64,
) -> CResult<Value> {
    let rows = message_rows(c, group, after, before, limit)?;
    let oldest = rows.first().and_then(|r| r["sequence"].as_i64());
    let newest = rows.last().and_then(|r| r["sequence"].as_i64());
    let has_older = match oldest {
        Some(seq) => c.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_group_messages WHERE group_id=?1 AND sequence<?2)",
            params![group, seq],
            |r| r.get::<_, bool>(0),
        )?,
        None => false,
    };
    let has_newer = match newest {
        Some(seq) => c.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_group_messages WHERE group_id=?1 AND sequence>?2)",
            params![group, seq],
            |r| r.get::<_, bool>(0),
        )?,
        None => false,
    };
    Ok(
        json!({"messages":rows,"hasOlder":has_older,"hasNewer":has_newer,"oldest":oldest,"newest":newest}),
    )
}

fn mention_text(content: &str) -> String {
    let mut text = String::new();
    let mut fenced = false;
    for line in content.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fenced = !fenced;
            text.push('\n');
            continue;
        }
        if fenced {
            text.push('\n');
            continue;
        }
        let mut inline = false;
        for ch in line.chars() {
            if ch == '`' {
                inline = !inline;
                text.push(' ');
            } else if !inline {
                text.push(ch);
            } else {
                text.push(' ');
            }
        }
        text.push('\n');
    }
    text
}

fn has_mention(content: &str, target: &str) -> bool {
    let token = format!("@{target}");
    content.match_indices(&token).any(|(start, _)| {
        let before = content[..start].chars().next_back();
        let after = content[start + token.len()..].chars().next();
        let boundary = |ch: char| {
            ch.is_whitespace()
                || matches!(
                    ch,
                    '，' | '。'
                        | ','
                        | ':'
                        | '：'
                        | '!'
                        | '！'
                        | '?'
                        | '？'
                        | ';'
                        | '；'
                        | '('
                        | ')'
                        | '（'
                        | '）'
                )
        };
        before.map_or(true, |c| boundary(c) || !c.is_ascii()) && after.map_or(true, boundary)
    })
}

/// Sender identity and causal depth come exclusively from the authenticated attempt.
pub fn send(
    c: &Connection,
    input: SendGroupMessage,
    sender: Option<&str>,
    depth: i64,
) -> CResult<Value> {
    send_inner(c, input, sender, depth, true, None)
}

pub fn send_from_task(c: &Connection, input: SendGroupMessage, task: &TaskRow) -> CResult<Value> {
    send_inner(
        c,
        input,
        task.executor_agent_id.as_deref(),
        task.spec["groupDepth"].as_i64().unwrap_or(0) + 1,
        true,
        Some(task),
    )
}

pub fn share_result(
    c: &Connection,
    task: &TaskRow,
    attempt_id: &str,
    reply: &str,
) -> CResult<Value> {
    send_inner(
        c,
        SendGroupMessage {
            group_id: task.spec["groupId"].as_str().unwrap().into(),
            request_id: format!("result-{attempt_id}"),
            content: reply.into(),
            mentions: vec![],
            mode: None,
        },
        task.executor_agent_id.as_deref(),
        task.spec["groupDepth"].as_i64().unwrap_or(0),
        false,
        Some(task),
    )
}

fn send_inner(
    c: &Connection,
    input: SendGroupMessage,
    sender: Option<&str>,
    depth: i64,
    wake: bool,
    origin: Option<&TaskRow>,
) -> CResult<Value> {
    tx(c, |c| {
        let g = get(c, &input.group_id)?;
        let content = input.content.as_str();
        if content.trim().is_empty() || content.len() > (if wake { 96_000 } else { 16 * 1024 * 1024 }) || input.request_id.trim().is_empty() {
            return Err(CollabError::invalid(
                "消息内容不能为空或过长，且必须提供 requestId",
            ));
        }
        let mode = match input.mode.as_deref() {
            None => {
                if sender.is_some() {
                    "discuss"
                } else {
                    "execute"
                }
            }
            Some("discuss") => "discuss",
            Some("execute") => "execute",
            _ => return Err(CollabError::invalid("群消息模式必须为 discuss 或 execute")),
        };
        let mut canonical_mentions = input.mentions.clone();
        canonical_mentions.sort();
        canonical_mentions.dedup();
        let hash = hash_json(
            &json!({"sender":sender,"content":content,"mentions":canonical_mentions,"depth":depth,"wake":wake,"mode":mode}),
        );
        let prev:Option<(String,String)>=c.query_row("SELECT id,payload_hash FROM agent_group_messages WHERE group_id=?1 AND request_id=?2",params![input.group_id,input.request_id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((id, h)) = prev {
            if h != hash {
                return Err(CollabError::new(
                    codes::REQUEST_ID_REUSED,
                    "requestId 已用于不同消息",
                ));
            }
            return Ok(json!({"id":id,"replayed":true}));
        }
        ensure_not_archived(&g)?;
        if depth > 12 {
            return Err(CollabError::state(
                "本轮自动互相唤醒已达 12 层，请等待用户继续",
            ));
        }
        let members = g["members"].as_array().unwrap();
        if sender.is_none() && members.is_empty() {
            return Err(CollabError::state("群中暂无成员，请先添加智能体"));
        }
        let sender_binding = sender.map(|s| binding(c, &input.group_id, s)).transpose()?;
        if let Some(task) = origin {
            authorize_task(c, task)?;
        }
        let mention_content = mention_text(content);
        let mut mentions = input.mentions.clone();
        for m in members.iter().filter(|_| wake) {
            let id = m["agentId"].as_str().unwrap();
            let name = m["name"].as_str().unwrap();
            let by_name = has_mention(&mention_content, name);
            if by_name && members.iter().filter(|other| other["name"] == name).count() > 1 {
                return Err(CollabError::invalid(
                    "群内存在同名成员，请使用成员选择器或 @agentId 明确指定",
                ));
            }
            let mentioned = has_mention(&mention_content, id) || by_name;
            if mentioned
                || has_mention(&mention_content, "all")
                || has_mention(&mention_content, "所有人")
            {
                mentions.push(id.into());
            }
        }
        mentions.sort();
        mentions.dedup();
        if mentions
            .iter()
            .any(|a| !members.iter().any(|m| m["agentId"] == *a))
        {
            return Err(CollabError::invalid("只能 @当前群成员"));
        }
        if wake && mentions.is_empty() && has_unresolved_mention(&mention_content) {
            return Err(CollabError::invalid(
                "未找到 @的群成员，请从成员列表选择；不会自动转为群发",
            ));
        }
        let id = new_id("gmsg");
        let now = now_ms();
        // User broadcasts wake every member; agent broadcasts remain shared context without creating reply storms.
        let targets: Vec<String> = if !wake {
            vec![]
        } else if mentions.is_empty() && sender.is_none() {
            members
                .iter()
                .map(|m| m["agentId"].as_str().unwrap().into())
                .collect()
        } else {
            mentions
        };
        let targets: Vec<String> = targets
            .into_iter()
            .filter(|t| Some(t.as_str()) != sender)
            .collect();
        let reply_to = origin.and_then(|t| t.spec["groupMessageId"].as_str());
        let root = origin
            .and_then(|t| t.spec["groupRootMessageId"].as_str())
            .or(reply_to)
            .unwrap_or(&id);
        if sender.is_some() && !targets.is_empty() {
            let used: i64 = c.query_row(
                "SELECT COUNT(*) FROM agent_group_runs WHERE group_id=?1 AND root_message_id=?2",
                params![input.group_id, root],
                |r| r.get(0),
            )?;
            if used + targets.len() as i64 > g["maxAutoTurns"].as_i64().unwrap_or(32) {
                return Err(CollabError::new(
                    codes::BUDGET_EXHAUSTED,
                    "本轮自动协作已达次数上限，请等待用户继续",
                ));
            }
        }
        let sender_name = sender
            .and_then(|a| members.iter().find(|m| m["agentId"] == a))
            .and_then(|m| m["name"].as_str())
            .unwrap_or("你");
        c.execute("INSERT INTO agent_group_messages(id,group_id,request_id,payload_hash,sender_agent_id,content,mentions_json,depth,created_at,sender_name,sender_instance_id,kind,root_message_id,reply_to_id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",params![id,input.group_id,input.request_id,hash,sender,content,serde_json::to_string(&input.mentions)?,depth,now,sender_name,sender_binding.as_ref().map(|b|b.id.as_str()),if wake {"message"} else {"result"},root,reply_to])?;
        // Store resolved recipients, including text mentions, for review in the UI.
        c.execute(
            "UPDATE agent_group_messages SET mentions_json=?2 WHERE id=?1",
            params![id, serde_json::to_string(&targets)?],
        )?;
        for target in &targets {
            let p = agents::get_agent(c, target)?;
            let config = agents::get_revision(c, target, p.active_revision)?.config;
            let instance = members.iter().find(|m| m["agentId"] == *target).unwrap()["instanceId"]
                .as_str()
                .unwrap();
            let spec = json!({"goal":content,"groupId":input.group_id,"groupMessageId":id,"groupRootMessageId":root,"groupInstanceId":instance,"groupDepth":depth,"groupMode":mode,"outputs":[]});
            let task = new_id("task");
            c.execute("INSERT INTO collab_tasks(id,requirement_id,plan_revision,task_key,title,project_id,repository_id,kind,state,spec_json,spec_hash,executor_agent_id,profile_revision,attempt_budget,queued_at,created_at,updated_at)
                VALUES(?1,?2,1,?1,?3,?4,?5,'implement','ready',?6,?7,?8,?9,?11,?10,?10,?10)",params![task,g["requirementId"].as_str(),format!("群消息 · {}",p.name),g["projectId"].as_str(),g["repositoryId"].as_i64(),spec.to_string(),hash_json(&spec),target,p.active_revision,now,config.run_policy.execution_attempt_budget])?;
            c.execute("INSERT INTO agent_group_runs(task_id,group_id,message_id,agent_id,instance_id,root_message_id) VALUES(?1,?2,?3,?4,?5,?6)",params![task,input.group_id,id,target,instance,root])?;
        }
        c.execute(
            "UPDATE agent_groups SET updated_at=?2 WHERE id=?1",
            params![input.group_id, now],
        )?;
        Ok(
            json!({"id":id,"replayed":false,"targets":targets,"mode":mode,"requiresYield":origin.is_some() && mode=="execute" && !targets.is_empty(),"nextAction":if origin.is_some() && mode=="execute" && !targets.is_empty() {"写入协作已排队。你持有工作区写租约时，请提交 result 并结束本轮，对方才能执行；不要占着写租约等待。"} else {"讨论成员可以并行分析；需要对方继续时 @它，否则提交 result 结束本轮。"}}),
        )
    })
}

pub fn for_task(c: &Connection, task: &super::model::TaskRow) -> CResult<Option<Value>> {
    let Some(id) = task.spec["groupId"].as_str() else {
        return Ok(None);
    };
    let mut g = get(c, id)?;
    g["messages"] = json!(history(c, id, 0, 100)?);
    Ok(Some(g))
}

#[cfg(test)]
mod tests {
    use super::{has_mention, has_unresolved_mention};

    #[test]
    fn file_references_are_not_group_recipients_but_unknown_members_are() {
        for content in ["查看 @/tmp/example.png", "参考 @./src/main.ts", "参考 @../README.md", "参考 @~/notes.md", r"查看 @C:\work\image.png"] {
            assert!(!has_unresolved_mention(content), "{content}");
        }
        assert!(has_unresolved_mention("@不存在的成员 请处理"));
        assert!(has_unresolved_mention("参考 @/tmp/image.png 然后 @不存在的成员"));
        assert!(!has_unresolved_mention("mail@example.com"));
    }

    #[test]
    fn mentions_handle_chinese_punctuation_and_names_with_spaces_without_prefix_matches() {
        assert!(has_mention("请 @研究员：检查接口", "研究员"));
        assert!(has_mention("@研发 助手，处理问题", "研发 助手"));
        assert!(has_mention("@agent-1 请处理", "agent-1"));
        assert!(!has_mention("@agent-1-extra 请处理", "agent-1"));
        assert!(!has_mention("mail@agent-1.example", "agent-1"));
    }
}

fn ensure_not_archived(group: &Value) -> CResult<()> {
    if !group["archivedAt"].is_null() {
        return Err(CollabError::state("群组已归档，历史仍可查看"));
    }
    Ok(())
}

fn bump(c: &Connection, group: &str) -> CResult<()> {
    c.execute(
        "UPDATE agent_groups SET row_version=row_version+1,updated_at=?2 WHERE id=?1",
        params![group, now_ms()],
    )?;
    Ok(())
}

fn latest_session(c: &Connection, task: &str) -> CResult<Value> {
    let session: Option<String>=c.query_row("SELECT session_id FROM collab_attempts WHERE task_id=?1 AND session_id IS NOT NULL ORDER BY generation DESC LIMIT 1",[task],|r|r.get(0)).optional()?;
    Ok(json!(session))
}

fn has_unresolved_mention(content: &str) -> bool {
    // An unknown @recipient must never silently turn a targeted request into a broadcast.
    content.match_indices('@').any(|(start, _)| {
        let before = content[..start].chars().next_back();
        let reference = &content[start + 1..];
        // Standard composer attachments and file mentions use rooted local paths.
        // They provide context; they must not be mistaken for a missing group member.
        let bytes = reference.as_bytes();
        let windows_path = bytes.len() >= 3 && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/');
        if reference.starts_with('/') || reference.starts_with("./")
            || reference.starts_with("../") || reference.starts_with("~/") || windows_path {
            return false;
        }
        let after = reference.chars().next();
        before.map_or(true, |c| {
            !c.is_ascii() || c.is_whitespace() || matches!(c, '，' | ',' | '(' | '（')
        }) && after.is_some_and(|c| !c.is_whitespace())
    })
}

pub fn authorize_task(c: &Connection, task: &TaskRow) -> CResult<()> {
    let group = task.spec["groupId"]
        .as_str()
        .ok_or_else(|| CollabError::state("任务不属于群组"))?;
    let agent = task
        .executor_agent_id
        .as_deref()
        .ok_or_else(|| CollabError::state("群组任务缺少身份"))?;
    let b = binding(c, group, agent)?;
    let instance: Option<String> = c
        .query_row(
            "SELECT instance_id FROM agent_group_runs WHERE task_id=?1",
            [&task.id],
            |r| r.get(0),
        )
        .optional()?;
    if !task.active || instance.as_deref() != Some(&b.id) {
        return Err(CollabError::new(
            codes::STALE_ATTEMPT,
            "成员实例已撤销，请使用当前实例",
        ));
    }
    Ok(())
}

pub fn authorize_attempt(
    c: &Connection,
    task: &TaskRow,
    attempt: &model::AttemptRow,
    allow_paused: bool,
) -> CResult<()> {
    authorize_task(c, task)?;
    let g = get(c, task.spec["groupId"].as_str().unwrap())?;
    if !allow_paused && g["status"] != "active" {
        return Err(CollabError::new(codes::STALE_ATTEMPT, "群组已暂停"));
    }
    let profile = agents::get_agent(c, task.executor_agent_id.as_deref().unwrap())?;
    if attempt.effective_config_manifest["authVersion"]
        .as_i64()
        .unwrap_or(profile.auth_version)
        != profile.auth_version
    {
        return Err(CollabError::new(
            codes::STALE_ATTEMPT,
            "智能体能力授权已更新，旧尝试已撤销",
        ));
    }
    if attempt.effective_config_manifest["groupScopeVersion"]
        .as_i64()
        .unwrap_or(1)
        != g["scopeVersion"].as_i64().unwrap_or(1)
    {
        return Err(CollabError::new(
            codes::STALE_ATTEMPT,
            "群组工作范围配置已更新，旧尝试不能继续写入",
        ));
    }
    Ok(())
}

fn message_runs(c: &Connection, message: &str) -> CResult<Vec<Value>> {
    let mut stmt=c.prepare("SELECT r.task_id,r.instance_id,r.agent_id,p.name FROM agent_group_runs r JOIN repository_agent_profiles p ON p.id=r.agent_id WHERE r.message_id=?1 ORDER BY r.rowid")?;
    let refs = stmt
        .query_map([message], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    refs.into_iter().map(|(task_id,instance,agent,name)| {
        let t=model::load_task(c,&task_id)?;
        Ok(json!({"taskId":t.id,"instanceId":instance,"agentId":agent,"agentName":name,"state":t.state,"active":t.active,
            "failureCount":t.failure_count,"attemptBudget":t.attempt_budget,"error":t.result.as_ref().and_then(|r|r.get("failureReason")),
            "sessionId":latest_session(c,&t.id)?,"updatedAt":t.updated_at}))
    }).collect()
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateGroupInput {
    pub group_id: String,
    pub expected_row_version: i64,
    pub name: String,
    pub scope: BindingOverride,
    pub max_auto_turns: i64,
}

pub fn update(c: &Connection, input: UpdateGroupInput) -> CResult<Value> {
    tx(c, |c| {
        let g = get(c, &input.group_id)?;
        ensure_not_archived(&g)?;
        let current = g["rowVersion"].as_i64().unwrap();
        if input.expected_row_version != current {
            return Err(CollabError::revision_conflict(current));
        }
        if input.name.trim().is_empty() || input.name.chars().count() > 100 {
            return Err(CollabError::invalid("请输入 1～100 字的群名称"));
        }
        let changed = serde_json::to_value(&input.scope)? != g["scope"];
        c.execute("UPDATE agent_groups SET name=?2,scope_json=?3,max_auto_turns=?4,scope_version=scope_version+?5 WHERE id=?1",params![input.group_id,input.name.trim(),serde_json::to_string(&input.scope)?,input.max_auto_turns.clamp(32,128),if changed {1} else {0}])?;
        c.execute(
            "UPDATE collab_requirements SET title=?2 WHERE id=?1",
            params![g["requirementId"].as_str(), input.name.trim()],
        )?;
        if changed {
            super::scheduler::request_stop_for_requirement(
                c,
                g["requirementId"].as_str().unwrap(),
                "group_scope_updated",
            )?;
        }
        bump(c, &input.group_id)?;
        get(c, &input.group_id)
    })
}

pub fn archive(c: &Connection, group: &str) -> CResult<Value> {
    tx(c, |c| {
        let g = get(c, group)?;
        if g["archivedAt"].is_null() {
            // Preserve messages, instances and all past attempts; stop and cancel only unfinished work.
            c.execute(
                "UPDATE agent_groups SET status='paused',archived_at=?2 WHERE id=?1",
                params![group, now_ms()],
            )?;
            c.execute("UPDATE collab_tasks SET active=0,state=CASE WHEN state='running' THEN state ELSE 'cancelled' END WHERE requirement_id=?1 AND state NOT IN ('succeeded','cancelled','failed')",[g["requirementId"].as_str().unwrap()])?;
            super::scheduler::request_stop_for_requirement(
                c,
                g["requirementId"].as_str().unwrap(),
                "group_archived",
            )?;
            bump(c, group)?;
        }
        get(c, group)
    })
}

pub fn retry_task(c: &Connection, group: &str, task_id: &str, cancel: bool) -> CResult<Value> {
    tx(c, |c| {
        let g = get(c, group)?;
        ensure_not_archived(&g)?;
        let t = model::load_task(c, task_id)?;
        if t.spec["groupId"] != group {
            return Err(CollabError::new(codes::FORBIDDEN, "任务不属于这个群组"));
        }
        authorize_task(c, &t)?;
        if cancel {
            c.execute("UPDATE collab_tasks SET active=0,state=CASE WHEN state='running' THEN state ELSE 'cancelled' END,revision=revision+1,updated_at=?2 WHERE id=?1",params![task_id,now_ms()])?;
            super::scheduler::request_stop_for_task(c, task_id, "group_task_cancelled")?;
        } else {
            if t.state != "failed" || model::active_attempt_for_task(c, task_id)?.is_some() {
                return Err(CollabError::state("仅已结束的失败任务可重试"));
            }
            let agent = agents::get_agent(c, t.executor_agent_id.as_deref().unwrap())?;
            c.execute("UPDATE collab_tasks SET state='ready',attempt_budget=failure_count+3,next_action='retry',profile_revision=?2,revision=revision+1,queued_at=?3,updated_at=?3 WHERE id=?1",params![task_id,agent.active_revision,now_ms()])?;
        }
        super::decisions::cancel_matching(
            c,
            g["requirementId"].as_str().unwrap(),
            &format!("attempt_budget:{task_id}"),
        )?;
        bump(c, group)?;
        get(c, group)
    })
}

pub fn list_with_runtime(
    c: &Connection,
    repos: &RepoDirectory,
    matrix: &runtime::CapabilityMatrix,
    include_archived: bool,
) -> CResult<Vec<Value>> {
    let mut groups = list(c)?;
    if include_archived {
        let mut stmt = c.prepare(
            "SELECT id FROM agent_groups WHERE archived_at IS NOT NULL ORDER BY updated_at DESC",
        )?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for id in ids {
            groups.push(get(c, &id)?);
        }
    }
    for group in &mut groups {
        let group_id = group["id"].as_str().unwrap().to_string();
        let project_id = group["projectId"].as_str().unwrap().to_string();
        let repository_id = group["repositoryId"].as_i64().unwrap();
        for member in group["members"].as_array_mut().unwrap() {
            let agent_id = member["agentId"].as_str().unwrap().to_string();
            let reasons = match repos.get(&repository_id) {
                None => vec!["工作范围仓库已从 Wise 移除".to_string()],
                Some(repo) if !std::path::Path::new(&repo.path).is_dir() => {
                    vec!["工作范围目录不可访问".to_string()]
                }
                Some(repo) => match runtime::resolve(
                    c,
                    &runtime::ResolveInput {
                        agent_id: &agent_id,
                        group_id: Some(&group_id),
                        project_id: Some(&project_id),
                        repository_id: Some(repository_id),
                        repository_path: Some(&repo.path),
                        ..Default::default()
                    },
                    matrix,
                ) {
                    Ok(manifest) => {
                        member["degradations"] = json!(manifest.degradations);
                        let mut reasons = manifest.block_reasons.clone();
                        if reasons.is_empty() {
                            if let Err(e) = super::mcp::resolve(c, &manifest, &repo.path) {
                                reasons.push(e.message);
                            }
                        }
                        reasons
                    }
                    Err(e) => vec![e.message],
                },
            };
            member["blockReasons"] = json!(reasons);
        }
    }
    Ok(groups)
}

pub fn scopes_for_agent(c: &Connection, agent: &str) -> CResult<Vec<Value>> {
    let mut stmt=c.prepare("SELECT g.id,g.name,g.status FROM agent_groups g JOIN agent_group_members m ON m.group_id=g.id WHERE m.agent_id=?1 AND g.archived_at IS NULL ORDER BY g.created_at")?;
    let refs = stmt
        .query_map([agent], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    refs.into_iter().map(|(id,name,status)|Ok(json!({"groupId":id,"name":name,"status":status,"binding":inspection_binding(c,&id,agent)?}))).collect()
}
