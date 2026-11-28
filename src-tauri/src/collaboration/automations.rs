//! Global agent routines: interval, fixed-time cron, event, and local webhook triggers.
//! Dispatch receipts, isolated routine threads, and queued tasks commit atomically.
use chrono::{Local, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    agents, bot_workbench, cron,
    error::{codes, CResult, CollabError},
    requirements::{self, DispatchIntentInput},
    runtime,
    util::{new_id, now_ms, tx},
    RepoDirectory,
};

fn default_true() -> bool {
    true
}

fn default_interval() -> i64 {
    60
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Automation {
    pub id: String,
    pub name: String,
    pub agent_id: String,
    pub prompt: String,
    pub trigger_kind: String,
    #[serde(default = "default_interval")]
    pub interval_minutes: i64,
    pub schedule_expr: String,
    pub event_name: String,
    pub webhook_token: Option<String>,
    pub skill_id: Option<String>,
    #[serde(default = "default_true")]
    pub isolate_thread: bool,
    pub enabled: bool,
    pub next_run_at: i64,
    pub revision: i64,
    pub last_run: Option<Value>,
}

impl Default for Automation {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            agent_id: String::new(),
            prompt: String::new(),
            trigger_kind: "interval".into(),
            interval_minutes: 60,
            schedule_expr: String::new(),
            event_name: String::new(),
            webhook_token: None,
            skill_id: None,
            isolate_thread: true,
            enabled: true,
            next_run_at: 0,
            revision: 0,
            last_run: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunRecord {
    pub id: String,
    pub automation_id: String,
    pub trigger_key: String,
    pub requirement_id: Option<String>,
    pub thread_id: Option<String>,
    pub error: Option<String>,
    pub created_at: i64,
}

fn generate_webhook_token() -> String {
    format!("whk_{}", uuid::Uuid::new_v4().simple())
}

fn get(c: &Connection, id: &str) -> CResult<Automation> {
    let mut rule = c
        .query_row(
            "SELECT id,name,agent_id,prompt,trigger_kind,interval_minutes,schedule_expr,event_name,webhook_token,skill_id,isolate_thread,enabled,next_run_at,revision
             FROM agent_automations WHERE id=?1",
            params![id],
            |r| {
                Ok(Automation {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    agent_id: r.get(2)?,
                    prompt: r.get(3)?,
                    trigger_kind: r.get(4)?,
                    interval_minutes: r.get(5)?,
                    schedule_expr: r.get(6)?,
                    event_name: r.get(7)?,
                    webhook_token: r.get(8)?,
                    skill_id: r.get(9)?,
                    isolate_thread: r.get::<_, i64>(10)? != 0,
                    enabled: r.get::<_, i64>(11)? != 0,
                    next_run_at: r.get(12)?,
                    revision: r.get(13)?,
                    last_run: None,
                })
            },
        )
        .optional()?
        .ok_or_else(|| CollabError::not_found("智能体自动化", id))?;
    rule.last_run = c
        .query_row(
            "SELECT requirement_id,thread_id,error,created_at FROM agent_automation_runs WHERE automation_id=?1 ORDER BY rowid DESC LIMIT 1",
            params![id],
            |r| {
                Ok(json!({
                    "requirementId": r.get::<_, Option<String>>(0)?,
                    "threadId": r.get::<_, Option<String>>(1)?,
                    "error": r.get::<_, Option<String>>(2)?,
                    "createdAt": r.get::<_, i64>(3)?,
                }))
            },
        )
        .optional()?;
    Ok(rule)
}

pub fn list(c: &Connection) -> CResult<Vec<Automation>> {
    let ids = c
        .prepare("SELECT id FROM agent_automations ORDER BY created_at,id")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    ids.iter().map(|id| get(c, id)).collect()
}

pub fn list_runs(c: &Connection, automation_id: &str, limit: usize) -> CResult<Vec<AutomationRunRecord>> {
    let lim = limit.clamp(1, 100) as i64;
    let mut stmt = c.prepare(
        "SELECT id, automation_id, trigger_key, requirement_id, thread_id, error, created_at
         FROM agent_automation_runs
         WHERE automation_id = ?1
         ORDER BY rowid DESC
         LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![automation_id, lim], |r| {
            Ok(AutomationRunRecord {
                id: r.get(0)?,
                automation_id: r.get(1)?,
                trigger_key: r.get(2)?,
                requirement_id: r.get(3)?,
                thread_id: r.get(4)?,
                error: r.get(5)?,
                created_at: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn save(c: &Connection, rule: &Automation) -> CResult<Automation> {
    tx(c, |c| {
        if rule.name.trim().is_empty() || rule.prompt.trim().is_empty() {
            return Err(CollabError::invalid("请填写名称和执行内容"));
        }
        if !matches!(rule.trigger_kind.as_str(), "interval" | "cron" | "event" | "webhook") {
            return Err(CollabError::invalid("触发方式无效"));
        }
        let interval_minutes = if rule.trigger_kind == "interval" {
            if !(1..=525600).contains(&rule.interval_minutes) {
                return Err(CollabError::invalid("触发方式或执行间隔无效"));
            }
            rule.interval_minutes
        } else {
            rule.interval_minutes.clamp(1, 525600)
        };
        let schedule_expr = rule.schedule_expr.trim().to_string();
        if rule.trigger_kind == "cron" {
            if schedule_expr.is_empty() {
                return Err(CollabError::invalid("请填写 Cron 定时表达式"));
            }
            cron::validate_cron(&schedule_expr)?;
        }
        if rule.trigger_kind == "event" && rule.event_name.trim().is_empty() {
            return Err(CollabError::invalid("请填写事件名称"));
        }
        let agent = agents::get_agent(c, &rule.agent_id)?;
        if agent.active_revision == 0 {
            return Err(CollabError::invalid("请选择已发布的智能体"));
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
        if previous.as_ref().is_some_and(|r| r.revision != rule.revision) {
            return Err(CollabError::revision_conflict(previous.unwrap().revision));
        }
        let webhook_token = if rule.trigger_kind == "webhook" {
            previous
                .as_ref()
                .and_then(|r| r.webhook_token.clone())
                .filter(|t| !t.trim().is_empty())
                .or_else(|| rule.webhook_token.clone().filter(|t| !t.trim().is_empty()))
                .or_else(|| Some(generate_webhook_token()))
        } else {
            None
        };
        let reset = previous.as_ref().map_or(true, |r| {
            r.trigger_kind != rule.trigger_kind
                || r.event_name != rule.event_name
                || r.interval_minutes != interval_minutes
                || r.schedule_expr != schedule_expr
                || (!r.enabled && rule.enabled)
        });
        let next_run_at = match rule.trigger_kind.as_str() {
            "cron" => cron::next_run_after_ms(&schedule_expr, now)?,
            "interval" => now + interval_minutes * 60_000,
            _ => now,
        };
        let cursor: i64 = c.query_row(
            "SELECT COALESCE(MAX(rowid),0) FROM agent_automation_events",
            [],
            |r| r.get(0),
        )?;
        let skill_id = rule
            .skill_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        c.execute(
            "INSERT INTO agent_automations(
                id,name,agent_id,prompt,trigger_kind,interval_minutes,schedule_expr,event_name,
                webhook_token,skill_id,isolate_thread,enabled,next_run_at,event_cursor,created_at,updated_at
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)
             ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                agent_id=excluded.agent_id,
                prompt=excluded.prompt,
                trigger_kind=excluded.trigger_kind,
                interval_minutes=excluded.interval_minutes,
                schedule_expr=excluded.schedule_expr,
                event_name=excluded.event_name,
                webhook_token=excluded.webhook_token,
                skill_id=excluded.skill_id,
                isolate_thread=excluded.isolate_thread,
                enabled=excluded.enabled,
                next_run_at=CASE WHEN ?16 THEN excluded.next_run_at ELSE next_run_at END,
                event_cursor=CASE WHEN ?16 THEN excluded.event_cursor ELSE event_cursor END,
                revision=revision+1,
                updated_at=excluded.updated_at",
            params![
                id,
                rule.name.trim(),
                rule.agent_id,
                rule.prompt.trim(),
                rule.trigger_kind,
                interval_minutes,
                schedule_expr,
                rule.event_name.trim(),
                webhook_token,
                skill_id,
                rule.isolate_thread as i64,
                rule.enabled as i64,
                next_run_at,
                cursor,
                now,
                reset
            ],
        )?;
        get(c, &id)
    })
}

pub fn rotate_webhook_token(c: &Connection, id: &str) -> CResult<Automation> {
    tx(c, |c| {
        let rule = get(c, id)?;
        if rule.trigger_kind != "webhook" {
            return Err(CollabError::invalid("仅 Webhook 类型的自动化规则支持重置密钥"));
        }
        let next_token = generate_webhook_token();
        c.execute(
            "UPDATE agent_automations SET webhook_token=?2, revision=revision+1, updated_at=?3 WHERE id=?1",
            params![id, next_token, now_ms()],
        )?;
        get(c, id)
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
    c.execute(
        "INSERT INTO agent_automation_events(id,name,payload_json,requirement_id,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![id, name.trim(), body, requirement, now_ms()],
    )?;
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

fn format_thread_stamp(ts_ms: i64) -> String {
    Local
        .timestamp_millis_opt(ts_ms)
        .single()
        .map(|dt| dt.format("%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

fn fire(
    c: &Connection,
    rule: &Automation,
    key: &str,
    payload: Option<&Value>,
    repos: &RepoDirectory,
) -> CResult<(Option<String>, Option<String>, bool)> {
    let existing: Option<(Option<String>, Option<String>)> = c
        .query_row(
            "SELECT requirement_id, thread_id FROM agent_automation_runs WHERE automation_id=?1 AND trigger_key=?2",
            params![rule.id, key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((req, thread_id)) = existing {
        return Ok((req, thread_id, true));
    }
    c.execute_batch("SAVEPOINT agent_automation_dispatch")?;
    let mut prompt = rule.prompt.clone();
    if let Some(skill) = rule.skill_id.as_deref().filter(|s| !s.trim().is_empty()) {
        prompt = format!("请优先遵循技能「{skill}」的流程执行以下任务：\n\n{prompt}");
    }
    if let Some(payload) = payload {
        let label = if rule.trigger_kind == "webhook" {
            format!("Webhook 触发：{}", rule.name)
        } else {
            format!("触发事件：{}", rule.event_name)
        };
        prompt = format!("{prompt}\n\n{label}\n输入载荷（JSON）：\n{payload}");
    }
    let out = (|| {
        let profile = agents::get_agent(c, &rule.agent_id)?;
        if profile.active_revision == 0 {
            return Err(CollabError::state("目标智能体尚未发布"));
        }
        let thread_id = if rule.isolate_thread {
            let kind = match rule.trigger_kind.as_str() {
                "event" => "event",
                "webhook" => "webhook",
                _ => "routine",
            };
            let title = format!("{} · {}", rule.name, format_thread_stamp(now_ms()));
            Some(bot_workbench::create_thread(c, &rule.agent_id, &title, kind, Some(&rule.id))?.id)
        } else {
            None
        };
        let matrix = runtime::load_matrix(c)?;
        let res = requirements::dispatch_to_agent(
            c,
            &DispatchIntentInput {
                request_id: new_id("auto-dispatch"),
                agent_id: rule.agent_id.clone(),
                mode: "execute".into(),
                title: Some(rule.name.clone()),
                body: prompt,
                thread_id: thread_id.clone(),
                automation_id: Some(rule.id.clone()),
                automation_name: Some(rule.name.clone()),
                trigger_kind: Some(rule.trigger_kind.clone()),
                ..Default::default()
            },
            repos,
            &matrix,
        )?;
        Ok((res.requirement_id, thread_id))
    })();
    let (req, thread_id, error) = match out {
        Ok((req, tid)) => {
            c.execute_batch("RELEASE agent_automation_dispatch")?;
            (req, tid, None)
        }
        Err(e) => {
            c.execute_batch(
                "ROLLBACK TO agent_automation_dispatch; RELEASE agent_automation_dispatch",
            )?;
            (None, None, Some(e.message))
        }
    };
    c.execute(
        "INSERT INTO agent_automation_runs(id,automation_id,trigger_key,requirement_id,thread_id,error,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![new_id("auto-run"), rule.id, key, req, thread_id, error, now_ms()],
    )?;
    Ok((req, thread_id, false))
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
        let (req, _, _) = fire(
            c,
            &get(c, id)?,
            &format!("manual:{request_id}"),
            None,
            repos,
        )?;
        Ok(req)
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTriggerOutcome {
    pub automation_id: String,
    pub requirement_id: Option<String>,
    pub thread_id: Option<String>,
    pub replayed: bool,
}

pub fn trigger_webhook(
    c: &Connection,
    token: &str,
    event_id: Option<&str>,
    payload: &Value,
    repos: &RepoDirectory,
) -> CResult<WebhookTriggerOutcome> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(CollabError::new(codes::FORBIDDEN, "Webhook 密钥无效"));
    }
    tx(c, |c| {
        if paused(c)? {
            return Err(CollabError::state("全局自动化已暂停"));
        }
        let id: String = c
            .query_row(
                "SELECT id FROM agent_automations WHERE webhook_token = ?1 AND trigger_kind = 'webhook'",
                params![trimmed],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| CollabError::new(codes::NOT_FOUND, "未找到匹配的 Webhook 自动化规则"))?;
        let rule = get(c, &id)?;
        if !rule.enabled {
            return Err(CollabError::state("该 Webhook 自动化规则已暂停"));
        }
        let trigger_key = match event_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(eid) => format!("webhook:{eid}"),
            None => format!("webhook:{}", new_id("wh")),
        };
        let (requirement_id, thread_id, replayed) = fire(c, &rule, &trigger_key, Some(payload), repos)?;
        Ok(WebhookTriggerOutcome {
            automation_id: rule.id,
            requirement_id,
            thread_id,
            replayed,
        })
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
            match rule.trigger_kind.as_str() {
                "interval" => {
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
                }
                "cron" => {
                    if rule.next_run_at <= now {
                        fire(
                            c,
                            &rule,
                            &format!("cron:{}:{}", rule.revision, rule.next_run_at),
                            None,
                            repos,
                        )?;
                        let next = cron::next_run_after_ms(&rule.schedule_expr, now)
                            .unwrap_or(now + 60_000);
                        c.execute(
                            "UPDATE agent_automations SET next_run_at=?2 WHERE id=?1",
                            params![rule.id, next],
                        )?;
                        fired += 1;
                    }
                }
                "event" => {
                    let events = c
                        .prepare(
                            "SELECT e.rowid,e.id,e.name,e.payload_json,EXISTS(SELECT 1 FROM agent_automation_runs r WHERE r.requirement_id=e.requirement_id)
                             FROM agent_automation_events e
                             WHERE e.rowid>(SELECT event_cursor FROM agent_automations WHERE id=?1)
                             ORDER BY e.rowid LIMIT 100",
                        )?
                        .query_map(params![rule.id], |r| {
                            Ok((
                                r.get::<_, i64>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, bool>(4)?,
                            ))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    let mut last_cursor: Option<i64> = None;
                    for (cursor, id, name, body, automated) in events {
                        if !automated && name == rule.event_name {
                            let payload = serde_json::from_str(&body)
                                .unwrap_or_else(|_| json!({ "raw": body }));
                            fire(c, &rule, &format!("event:{id}"), Some(&payload), repos)?;
                            fired += 1;
                        }
                        last_cursor = Some(cursor);
                    }
                    if let Some(cursor) = last_cursor {
                        c.execute(
                            "UPDATE agent_automations SET event_cursor=?2 WHERE id=?1",
                            params![rule.id, cursor],
                        )?;
                    }
                }
                _ => {
                    // Webhooks are triggered on-demand via HTTP POST /v1/webhooks/{token}.
                }
            }
        }
        Ok(fired)
    })
}
