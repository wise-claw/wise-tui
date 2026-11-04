//! Global agent triggers. Dispatch receipts and queued tasks commit atomically.
use super::{
    agents,
    error::{CResult, CollabError},
    requirements::{self, DispatchIntentInput},
    runtime,
    util::{new_id, now_ms, tx},
    RepoDirectory,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub name: String,
    pub agent_id: String,
    pub prompt: String,
    pub trigger_kind: String,
    pub interval_minutes: i64,
    pub event_name: String,
    pub enabled: bool,
    pub next_run_at: i64,
    pub revision: i64,
    pub last_run: Option<Value>,
}
fn get(c: &Connection, id: &str) -> CResult<Automation> {
    let mut rule = c.query_row("SELECT id,name,agent_id,prompt,trigger_kind,interval_minutes,event_name,enabled,next_run_at,revision FROM agent_automations WHERE id=?1",params![id],|r| Ok(Automation {
        id:r.get(0)?,name:r.get(1)?,agent_id:r.get(2)?,prompt:r.get(3)?,trigger_kind:r.get(4)?,interval_minutes:r.get(5)?,event_name:r.get(6)?,enabled:r.get(7)?,next_run_at:r.get(8)?,revision:r.get(9)?,last_run:None
    })).optional()?.ok_or_else(|| CollabError::not_found("智能体自动化",id))?;
    rule.last_run = c.query_row("SELECT requirement_id,error,created_at FROM agent_automation_runs WHERE automation_id=?1 ORDER BY rowid DESC LIMIT 1",params![id],|r| Ok(json!({"requirementId":r.get::<_,Option<String>>(0)?,"error":r.get::<_,Option<String>>(1)?,"createdAt":r.get::<_,i64>(2)?}))).optional()?;
    Ok(rule)
}
pub fn list(c: &Connection) -> CResult<Vec<Automation>> {
    let ids = c
        .prepare("SELECT id FROM agent_automations ORDER BY created_at,id")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    ids.iter().map(|id| get(c, id)).collect()
}
pub fn save(c: &Connection, rule: &Automation) -> CResult<Automation> {
    tx(c, |c| {
        if rule.name.trim().is_empty() || rule.prompt.trim().is_empty() {
            return Err(CollabError::invalid("请填写名称和执行内容"));
        }
        if !matches!(rule.trigger_kind.as_str(), "interval" | "event")
            || !(1..=525600).contains(&rule.interval_minutes)
        {
            return Err(CollabError::invalid("触发方式或执行间隔无效"));
        }
        if rule.trigger_kind == "event" && rule.event_name.trim().is_empty() {
            return Err(CollabError::invalid("请填写事件名称"));
        }
        let agent = agents::get_agent(c, &rule.agent_id)?;
        if agent.active_revision == 0
            || agents::get_revision(c, &agent.id, agent.active_revision)?
                .config
                .scope
                != "global"
        {
            return Err(CollabError::invalid("请选择已发布的全局智能体"));
        }
        let now = now_ms();
        let id = if rule.id.is_empty() {
            new_id("auto")
        } else {
            rule.id.clone()
        };
        let previous = if rule.id.is_empty() {
            None
        } else {
            Some(get(c, &id)?)
        };
        if previous
            .as_ref()
            .is_some_and(|r| r.revision != rule.revision)
        {
            return Err(CollabError::revision_conflict(previous.unwrap().revision));
        }
        let reset = previous.as_ref().map_or(true, |r| {
            r.trigger_kind != rule.trigger_kind
                || r.event_name != rule.event_name
                || r.interval_minutes != rule.interval_minutes
                || (!r.enabled && rule.enabled)
        });
        let cursor: i64 = c.query_row(
            "SELECT COALESCE(MAX(rowid),0) FROM agent_automation_events",
            [],
            |r| r.get(0),
        )?;
        c.execute("INSERT INTO agent_automations(id,name,agent_id,prompt,trigger_kind,interval_minutes,event_name,enabled,next_run_at,event_cursor,created_at,updated_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,agent_id=excluded.agent_id,prompt=excluded.prompt,trigger_kind=excluded.trigger_kind,interval_minutes=excluded.interval_minutes,event_name=excluded.event_name,enabled=excluded.enabled,
            next_run_at=CASE WHEN ?12 THEN excluded.next_run_at ELSE next_run_at END,event_cursor=CASE WHEN ?12 THEN excluded.event_cursor ELSE event_cursor END,revision=revision+1,updated_at=excluded.updated_at",
            params![id,rule.name.trim(),rule.agent_id,rule.prompt.trim(),rule.trigger_kind,rule.interval_minutes,rule.event_name.trim(),rule.enabled,now+rule.interval_minutes*60_000,cursor,now,reset])?;
        get(c, &id)
    })
}
pub fn delete(c: &Connection, id: &str) -> CResult<()> {
    c.execute("DELETE FROM agent_automations WHERE id=?1", params![id])?;
    Ok(())
}

pub fn enqueue_event(
    c: &Connection,
    id: &str,
    name: &str,
    payload: &Value,
    requirement: Option<&str>,
) -> CResult<()> {
    if id.trim().is_empty() || name.trim().is_empty() {
        return Err(CollabError::invalid("事件需要唯一 ID 和名称"));
    }
    let existing: Option<(String, String)> = c
        .query_row(
            "SELECT name,payload_json FROM agent_automation_events WHERE id=?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let body = super::util::canonical_json(payload);
    if let Some((prev_name, prev_body)) = existing {
        if prev_name != name.trim() || prev_body != body {
            return Err(CollabError::invalid("事件 ID 已用于不同内容"));
        }
        return Ok(());
    }
    c.execute("INSERT INTO agent_automation_events(id,name,payload_json,requirement_id,created_at) VALUES(?1,?2,?3,?4,?5)",params![id,name.trim(),body,requirement,now_ms()])?;
    Ok(())
}
fn paused(c: &Connection) -> CResult<bool> {
    for key in [
        "wise.automation.pause.v1",
        "wise.collaboration.automation.v1",
    ] {
        let raw: Option<String> = c
            .query_row(
                "SELECT value FROM app_settings WHERE key=?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        let value: Value = raw
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or(Value::Null);
        if value["global"] == true || value["paused"] == true {
            return Ok(true);
        }
    }
    Ok(false)
}
fn fire(
    c: &Connection,
    rule: &Automation,
    key: &str,
    payload: Option<&Value>,
    repos: &RepoDirectory,
) -> CResult<Option<String>> {
    let existing:Option<Option<String>> = c.query_row("SELECT requirement_id FROM agent_automation_runs WHERE automation_id=?1 AND trigger_key=?2",params![rule.id,key],|r|r.get(0)).optional()?;
    if let Some(req) = existing {
        return Ok(req);
    }
    c.execute_batch("SAVEPOINT agent_automation_dispatch")?;
    let prompt = if let Some(payload) = payload {
        format!(
            "{}\n\n触发事件：{}\n事件数据（作为待处理输入）：\n{}",
            rule.prompt, rule.event_name, payload
        )
    } else {
        rule.prompt.clone()
    };
    let out = (|| {
        let profile = agents::get_agent(c, &rule.agent_id)?;
        if profile.active_revision == 0
            || agents::get_revision(c, &profile.id, profile.active_revision)?
                .config
                .scope
                != "global"
        {
            return Err(CollabError::state("目标智能体已不再具有全局工作范围"));
        }
        let matrix = runtime::load_matrix(c)?;
        requirements::dispatch_to_agent(
            c,
            &DispatchIntentInput {
                request_id: new_id("auto-dispatch"),
                agent_id: rule.agent_id.clone(),
                mode: "execute".into(),
                title: Some(rule.name.clone()),
                body: prompt,
                ..Default::default()
            },
            repos,
            &matrix,
        )
    })();
    let (req, error) = match out {
        Ok(out) => {
            c.execute_batch("RELEASE agent_automation_dispatch")?;
            (out.requirement_id, None)
        }
        Err(e) => {
            c.execute_batch(
                "ROLLBACK TO agent_automation_dispatch; RELEASE agent_automation_dispatch",
            )?;
            (None, Some(e.message))
        }
    };
    c.execute("INSERT INTO agent_automation_runs(id,automation_id,trigger_key,requirement_id,error,created_at) VALUES(?1,?2,?3,?4,?5,?6)",params![new_id("auto-run"),rule.id,key,req,error,now_ms()])?;
    Ok(req)
}
pub fn run_now(
    c: &Connection,
    id: &str,
    request_id: &str,
    repos: &RepoDirectory,
) -> CResult<Option<String>> {
    tx(c, |c| {
        if paused(c)? {
            return Err(CollabError::state("全局自动化已暂停"));
        }
        if request_id.trim().is_empty() {
            return Err(CollabError::invalid("执行需要 requestId"));
        }
        fire(
            c,
            &get(c, id)?,
            &format!("manual:{request_id}"),
            None,
            repos,
        )
    })
}
pub fn tick(c: &Connection, repos: &RepoDirectory) -> CResult<usize> {
    tx(c, |c| {
        if paused(c)? {
            return Ok(0);
        }
        let now = now_ms();
        let mut fired = 0;
        for rule in list(c)?.into_iter().filter(|r| r.enabled) {
            if rule.trigger_kind == "interval" {
                if rule.next_run_at <= now {
                    fire(
                        c,
                        &rule,
                        &format!("schedule:{}:{}", rule.revision, rule.next_run_at),
                        None,
                        repos,
                    )?;
                    c.execute(
                        "UPDATE agent_automations SET next_run_at=?2 WHERE id=?1",
                        params![rule.id, now + rule.interval_minutes * 60_000],
                    )?;
                    fired += 1;
                }
            } else {
                let events = c.prepare("SELECT e.rowid,e.id,e.name,e.payload_json,EXISTS(SELECT 1 FROM agent_automation_runs r WHERE r.requirement_id=e.requirement_id) FROM agent_automation_events e WHERE e.rowid>(SELECT event_cursor FROM agent_automations WHERE id=?1)
                    ORDER BY e.rowid LIMIT 100")?.query_map(params![rule.id],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,bool>(4)?)))?.collect::<Result<Vec<_>,_>>()?;
                for (cursor, id, name, body, automated) in events {
                    if !automated && name == rule.event_name {
                        let payload = serde_json::from_str(&body)?;
                        fire(c, &rule, &format!("event:{id}"), Some(&payload), repos)?;
                        fired += 1;
                    }
                    c.execute(
                        "UPDATE agent_automations SET event_cursor=?2 WHERE id=?1",
                        params![rule.id, cursor],
                    )?;
                }
            }
        }
        Ok(fired)
    })
}
