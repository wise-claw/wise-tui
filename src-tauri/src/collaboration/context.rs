//! 上下文包：按任务身份汇总需求、任务规格、上游交付、待复验修正、收件箱、检查点、授权资源与已验证记忆，
//! 并保存 input_manifest（资源版本 / hash / 授权版本），用于事后解释 Agent 当时看到了什么。

use chrono::{Datelike, Local, TimeZone, Weekday};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::error::CResult;
use super::events::{advance_delivery, task_inbox};
use super::memory::{self, MemoryScope};
use super::model::{self, RequirementRow, TaskRow};
use super::resources::{self, Principal};
use super::runtime::EffectiveConfigManifest;
use super::util::{parse_json_or, truncate_chars};
use super::{RepoDirectory, RepoInfo};

const BODY_LIMIT: usize = 12_000;
const GLOBAL_HISTORY_LIMIT: usize = 10;
const GLOBAL_HISTORY_USER_LIMIT: usize = 1_200;
const GLOBAL_HISTORY_ASSISTANT_LIMIT: usize = 1_800;
const GLOBAL_HISTORY_TOTAL_LIMIT: usize = 8_000;

/// Loads recent non-automation interactive conversation turns for the same global agent.
/// Returns chronological turns and their requirement IDs for `inputManifest` traceability.
fn recent_global_conversation(
    conn: &Connection,
    req: &RequirementRow,
    task: &TaskRow,
) -> CResult<(Vec<Value>, Vec<String>)> {
    if task.spec["globalAgent"] != true {
        return Ok((Vec::new(), Vec::new()));
    }
    let Some(agent_id) = task.executor_agent_id.as_deref() else {
        return Ok((Vec::new(), Vec::new()));
    };
    let thread_id = task
        .spec
        .get("threadId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // Without a threadId, keep legacy behavior: automation runs stay isolated from interactive history.
    if thread_id.is_none() && !task.spec["automation"].is_null() {
        return Ok((Vec::new(), Vec::new()));
    }

    let rows: Vec<(String, String, i64, Option<String>, Option<String>)> = if let Some(tid) = thread_id {
        let mut stmt = conn.prepare(
            "SELECT r.id, r.body, r.created_at,
                    (SELECT a.result_json FROM collab_attempts a
                     WHERE a.task_id = t.id AND a.state = 'finished'
                     ORDER BY a.finished_at DESC, a.created_at DESC LIMIT 1) AS result_json,
                    (SELECT a.reported_json FROM collab_attempts a
                     WHERE a.task_id = t.id AND a.state = 'finished'
                     ORDER BY a.finished_at DESC, a.created_at DESC LIMIT 1) AS reported_json
             FROM agent_thread_runs tr
             JOIN collab_requirements r ON r.id = tr.requirement_id
             JOIN collab_tasks t ON t.requirement_id = r.id
             WHERE tr.thread_id = ?1
               AND r.owner_agent_id = ?2
               AND r.id <> ?3
               AND r.created_at <= ?4
               AND r.control_status <> 'cancelled'
               AND t.active = 1
             ORDER BY r.created_at DESC, r.rowid DESC
             LIMIT ?5",
        )?;
        let out = stmt
            .query_map(
                params![tid, agent_id, req.id, req.created_at, (GLOBAL_HISTORY_LIMIT * 2) as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        out
    } else {
        let since_ms = task.spec.get("conversationSinceMs").and_then(Value::as_i64);
        let mut stmt = conn.prepare(
            "SELECT r.id, r.body, r.created_at,
                    (SELECT a.result_json FROM collab_attempts a
                     WHERE a.task_id = t.id AND a.state = 'finished'
                     ORDER BY a.finished_at DESC, a.created_at DESC LIMIT 1) AS result_json,
                    (SELECT a.reported_json FROM collab_attempts a
                     WHERE a.task_id = t.id AND a.state = 'finished'
                     ORDER BY a.finished_at DESC, a.created_at DESC LIMIT 1) AS reported_json
             FROM collab_requirements r
             JOIN collab_tasks t ON t.requirement_id = r.id
             WHERE r.owner_agent_id = ?1
               AND r.id <> ?2
               AND r.created_at <= ?3
               AND (?4 IS NULL OR r.created_at >= ?4)
               AND r.control_status <> 'cancelled'
               AND t.active = 1
               AND json_extract(t.spec_json, '$.globalAgent') = 1
               AND json_extract(t.spec_json, '$.automation') IS NULL
             ORDER BY r.created_at DESC, r.rowid DESC
             LIMIT ?5",
        )?;
        let out = stmt
            .query_map(
                params![agent_id, req.id, req.created_at, since_ms, (GLOBAL_HISTORY_LIMIT * 2) as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        out
    };

    let mut selected = Vec::new();
    let mut total_chars = 0usize;
    for (rid, body, created_at, result_json, reported_json) in rows {
        let user_text = truncate_chars(body.trim(), GLOBAL_HISTORY_USER_LIMIT);
        if user_text.is_empty() {
            continue;
        }
        let reply = result_json
            .as_deref()
            .and_then(|s| parse_json_or::<Value>(s, Value::Null).get("reply").and_then(Value::as_str).map(str::to_string))
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                reported_json
                    .as_deref()
                    .and_then(|s| parse_json_or::<Value>(s, Value::Null).get("summary").and_then(Value::as_str).map(str::to_string))
                    .filter(|s| !s.trim().is_empty())
            });
        let Some(assistant_raw) = reply else {
            continue;
        };
        let assistant_text = truncate_chars(assistant_raw.trim(), GLOBAL_HISTORY_ASSISTANT_LIMIT);
        let turn_chars = user_text.chars().count() + assistant_text.chars().count();
        if !selected.is_empty() && (selected.len() >= GLOBAL_HISTORY_LIMIT || total_chars + turn_chars > GLOBAL_HISTORY_TOTAL_LIMIT) {
            break;
        }
        total_chars += turn_chars;
        selected.push((
            rid.clone(),
            json!({
                "requirementId": rid,
                "createdAt": created_at,
                "user": user_text,
                "assistant": assistant_text,
            }),
        ));
    }
    selected.reverse();
    let ids = selected.iter().map(|(id, _)| id.clone()).collect();
    let turns = selected.into_iter().map(|(_, v)| v).collect();
    Ok((turns, ids))
}

fn action_hint(action: &str) -> &'static str {
    match action {
        "resume" => "从检查点继续：先阅读检查点与收件箱，确认工作区状态后继续未完成事项。",
        "retry" => "上一尝试失败，先阅读失败原因，修正后重新完成任务。",
        "retest_then_continue" => "先用修正版本复验下方“待复验修正”，提交复验回执，再继续原任务。",
        "replan" => "需求有追加输入或计划被退回：基于当前计划生成新计划（沿用未受影响任务），重新发布。",
        "takeover" => "你刚接任主责：阅读当前计划与进度，必要时发布新计划版本，继续协调。",
        "rework" => "验收被驳回：按收件箱中的验收意见返工。",
        "redeliver" => "之前的交付版本已失效：重新部署 / 修复后发布新的交付版本。",
        _ => "开始执行该任务。",
    }
}

fn repo_json(r: &RepoInfo) -> Value {
    json!({ "id": r.id, "name": r.name, "path": r.path, "roleTags": r.role_tags })
}

fn planning_scope(conn: &Connection, req: &RequirementRow, repos: &RepoDirectory) -> CResult<Value> {
    let authorized = super::plans::authorized_repositories(conn, req)?;
    let mut ids: Vec<i64> = authorized.into_iter().collect();
    ids.sort();
    let mut out = Vec::new();
    for id in ids {
        let Some(repo) = repos.get(&id) else { continue };
        let agents: Vec<Value> = super::agents::list_bindings_for_repository(conn, id)?
            .into_iter()
            .filter(|b| b.status == "active")
            .filter_map(|b| {
                let p = super::agents::get_agent(conn, &b.agent_id).ok()?;
                Some(json!({
                    "agentId": p.id, "name": p.name, "status": p.status, "projectId": b.project_id,
                    "responsibility": b.responsibility, "roleTags": b.role_tags, "accessScope": b.access_scope,
                }))
            })
            .collect();
        let mut v = repo_json(repo);
        v["agents"] = json!(agents);
        out.push(v);
    }
    let current: Vec<Value> = model::list_tasks(conn, &req.id, true)?
        .into_iter()
        .filter(|t| t.kind != "plan")
        .map(|t| json!({ "key": t.task_key, "title": t.title, "state": t.state, "repositoryId": t.repository_id, "kind": t.kind, "specHash": t.spec_hash }))
        .collect();
    let delegation: Vec<String> = match req.owner_agent_id.as_deref() {
        Some(a) => {
            let p = super::agents::get_agent(conn, a)?;
            if p.active_revision > 0 {
                super::agents::get_revision(conn, a, p.active_revision)?.config.delegation_policy.allowed_executor_agent_ids
            } else {
                Vec::new()
            }
        }
        None => Vec::new(),
    };
    Ok(json!({
        "authorizedRepositories": out,
        "currentPlanTasks": current,
        "activePlanRevision": req.active_plan_revision,
        "collaborationMode": req.collaboration_mode,
        "delegationAllowedAgentIds": delegation,
        "planApprovalRequired": req.plan_approval_required,
    }))
}

fn upstream(conn: &Connection, req: &RequirementRow, task: &TaskRow) -> CResult<(Vec<Value>, Vec<Value>)> {
    let deps = model::list_dependencies(conn, &req.id, task.plan_revision)?
        .into_iter()
        .filter(|d| d.task_id == task.id)
        .collect::<Vec<_>>();
    let extra: Vec<model::DependencyRow> = {
        // Reverify / repair tasks carry dependencies outside the plan revision.
        let mut stmt = conn.prepare(
            "SELECT id, task_id, producer_task_id, gate_kind, artifact_selector, required_version, plan_revision
             FROM collab_dependencies WHERE task_id = ?1",
        )?;
        let rows = stmt
            .query_map(rusqlite::params![task.id], |r| {
                Ok(model::DependencyRow {
                    id: r.get(0)?,
                    task_id: r.get(1)?,
                    producer_task_id: r.get(2)?,
                    gate_kind: r.get(3)?,
                    artifact_selector: r.get(4)?,
                    required_version: r.get(5)?,
                    plan_revision: r.get(6)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        rows
    };
    let mut all = deps;
    for d in extra {
        if !all.iter().any(|x| x.id == d.id) {
            all.push(d);
        }
    }
    let mut items = Vec::new();
    let mut refs = Vec::new();
    for d in all {
        let producer = model::load_task(conn, &d.producer_task_id)?;
        let names = match d.artifact_selector.clone() {
            Some(s) => vec![s],
            None => producer.output_artifacts(),
        };
        for name in names {
            let version = model::latest_valid_version(conn, &req.id, &name)?.or(if d.gate_kind == "contract_available" {
                model::list_artifact_versions(conn, &req.id)?
                    .into_iter()
                    .rev()
                    .find(|v| v.name == name && v.validation_state == "pending")
            } else {
                None
            });
            if let Some(v) = version {
                let ops = task
                    .spec
                    .get("inputs")
                    .and_then(Value::as_array)
                    .and_then(|i| i.iter().find(|x| x.get("artifact").and_then(Value::as_str) == Some(name.as_str())))
                    .and_then(|x| x.get("operations").cloned())
                    .unwrap_or(json!([]));
                super::artifacts::record_consumption(conn, &task.id, &v, &ops)?;
                refs.push(json!({ "id": v.id, "name": v.name, "version": v.version, "contractHash": v.contract_hash, "state": v.validation_state }));
                items.push(json!({
                    "producer": producer.title, "producerTaskKey": producer.task_key, "gate": d.gate_kind,
                    "artifact": v.name, "version": v.version, "validation": v.validation_state, "draft": v.is_draft,
                    "commitSha": v.commit_sha, "endpoint": v.endpoint, "environmentId": v.environment_id,
                    "credentialRef": v.credential_ref, "setupGuideRef": v.setup_guide_ref, "fixtureRefs": v.fixture_refs,
                    "compatibility": v.compatibility, "changedFields": v.changed_fields, "contract": v.contract,
                }));
            }
        }
    }
    Ok((items, refs))
}

#[allow(clippy::too_many_arguments)]
pub fn build_package(
    conn: &Connection,
    req: &RequirementRow,
    task: &TaskRow,
    attempt_id: &str,
    manifest: &EffectiveConfigManifest,
    repo: Option<&RepoInfo>,
    repos: &RepoDirectory,
) -> CResult<Value> {
    let attempt = model::load_attempt(conn, attempt_id)?;
    let (upstream_items, artifact_refs) = upstream(conn, req, task)?;

    let inbox = task_inbox(conn, &task.id)?;
    for m in &inbox {
        advance_delivery(conn, &m.id, "task", &task.id, "delivered", None)?;
    }
    let inbox_json: Vec<Value> = inbox
        .iter()
        .map(|m| json!({ "id": m.id, "type": m.kind, "round": m.round, "action": m.action, "body": m.body, "createdAt": m.created_at }))
        .collect();

    let checkpoint = match task.checkpoint_id.as_deref() {
        Some(id) => model::load_checkpoint(conn, id)?,
        None => None,
    };
    let last_failure = task.result.as_ref().and_then(|r| r.get("failureReason")).cloned();

    let who = Principal {
        project_ids: task.project_id.iter().cloned().collect(),
        agent_id: task.executor_agent_id.clone(),
        task_id: Some(task.id.clone()),
        is_user: false,
    };
    let mut knowledge = Vec::new();
    let mut resource_refs = Vec::new();
    for k in &manifest.knowledge {
        match resources::read(conn, &who, &k.resource_id, k.pinned_version) {
            Ok((res, v)) => {
                resource_refs.push(json!({ "id": res.id, "version": v.version, "hash": v.content_hash, "authVersion": res.auth_version, "source": "knowledge_ref" }));
                knowledge.push(json!({ "id": res.id, "title": res.title, "version": v.version, "content": truncate_chars(&v.content, 4_000) }));
            }
            Err(e) => knowledge.push(json!({ "id": k.resource_id, "unavailable": e.message })),
        }
    }
    let query = format!("{} {} {}", req.title, task.title, task.spec.get("goal").and_then(Value::as_str).unwrap_or(""));
    for hit in resources::search(conn, &who, &query, 5)? {
        if resource_refs.iter().any(|r| r["id"] == json!(hit.resource_id)) {
            continue;
        }
        resource_refs.push(json!({ "id": hit.resource_id, "version": hit.version, "hash": hit.content_hash, "authVersion": hit.auth_version, "source": "search" }));
        knowledge.push(json!({ "id": hit.resource_id, "title": hit.title, "version": hit.version, "snippet": hit.snippet, "readWith": "wise-collab resource" }));
    }

    let mut memories = Vec::new();
    let memory_enabled = manifest.memory_policy.get("enabled").and_then(Value::as_bool).unwrap_or(false);
    if let (true, Some(agent)) = (memory_enabled, task.executor_agent_id.as_deref()) {
        let max = manifest.memory_policy.get("maxItems").and_then(Value::as_u64).unwrap_or(20) as usize;
        for m in memory::retrieve_for_task(
            conn,
            &MemoryScope {
                agent_id: agent,
                project_id: task.project_id.as_deref(),
                repository_id: task.repository_id,
                requirement_id: Some(&req.id),
            },
            &query,
            max.clamp(1, 50),
            false,
        )? {
            memories.push(json!({ "id": m.id, "revision": m.revision, "scope": m.scope, "trust": m.trust, "content": m.content }));
        }
    }

    let covered = attempt.covered_changes.clone();
    let mut retests = Vec::new();
    for c in covered.as_array().cloned().unwrap_or_default() {
        if let Some(id) = c.get("changeRequestId").and_then(Value::as_str) {
            let cr = model::load_change(conn, id)?;
            retests.push(json!({
                "changeRequestId": cr.id, "code": cr.code, "round": cr.round, "changeRevision": cr.revision,
                "category": cr.category, "payload": cr.payload, "artifact": c.get("artifact"),
            }));
        }
    }

    let (recent_conversation, recent_conversation_ids) = recent_global_conversation(conn, req, task)?;
    let (bound_repository, background_tasks, workspace_files, routines, pending_approvals, current_local_time) =
        if task.spec["globalAgent"] == true {
            let now_label = format_current_local_time();
            if let Some(agent_id) = task.executor_agent_id.as_deref() {
                let bound = super::bot_workbench::get_bound_repository_id(conn, agent_id)
                    .and_then(|rid| repos.get(&rid))
                    .map(repo_json);
                let tid = task
                    .spec
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let bg = super::bot_workbench::thread_background_tasks_for_context(conn, agent_id, tid)
                    .unwrap_or_default();
                let ws_files = super::bot_workbench::workspace_inventory_for_context(agent_id, 24);
                let agent_routines = super::bot_workbench::agent_routines_for_context(conn, agent_id, 12);
                let pending_appr = super::bot_workbench::pending_approvals_for_context(conn, agent_id, tid);
                (bound, bg, ws_files, agent_routines, pending_appr, Some(now_label))
            } else {
                (None, Vec::new(), Vec::new(), Vec::new(), Vec::new(), Some(now_label))
            }
        } else {
            (None, Vec::new(), Vec::new(), Vec::new(), Vec::new(), None)
        };
    let planning = if task.kind == "plan" { Some(planning_scope(conn, req, repos)?) } else { None };
    let actual_a2a_port = crate::a2a::server::running_bind_info().map(|(_, p, _)| p);
    let a2a_peers: Vec<Value> = crate::a2a::storage::list_global_a2a_peers(conn, actual_a2a_port, true)
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.local_agent_id.as_deref() != Some(manifest.agent_id.as_str()))
        .take(20)
        .map(|a| {
            let skill_names: Vec<String> = a
                .skills
                .iter()
                .map(|s| s.name.clone())
                .filter(|s| !s.trim().is_empty())
                .take(6)
                .collect();
            json!({
                "id": a.local_agent_id.as_deref().unwrap_or(&a.id),
                "peerId": a.id,
                "source": a.source,
                "scope": a.scope,
                "name": a.name,
                "description": a.description,
                "endpointUrl": a.endpoint_url,
                "skills": skill_names,
                "streaming": a.streaming,
            })
        })
        .collect();
    let remote_a2a_agents: Vec<Value> = crate::a2a::storage::list_remote_agents(conn, true)
        .unwrap_or_default()
        .into_iter()
        .take(16)
        .map(|a| {
            let skill_names: Vec<String> = a
                .agent_card
                .skills
                .iter()
                .map(|s| s.name.clone())
                .filter(|s| !s.trim().is_empty())
                .take(6)
                .collect();
            json!({
                "id": a.id,
                "name": a.name,
                "description": a.description,
                "endpointUrl": a.endpoint_url,
                "skills": skill_names,
                "streaming": a.agent_card.capabilities.streaming,
            })
        })
        .collect();
    let cli = super::bridge::cli_path().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| "wise-collab".into());

    Ok(json!({
        "requirement": {
            "id": req.id, "title": req.title, "body": truncate_chars(&req.body, BODY_LIMIT), "images": req.image_paths,
            "requirementRevision": req.requirement_revision, "planRevision": req.active_plan_revision,
            "acceptancePolicy": req.acceptance_policy, "collaborationMode": req.collaboration_mode,
        },
        "task": {
            "id": task.id, "key": task.task_key, "title": task.title, "kind": task.kind, "role": task.role,
            "spec": task.spec, "specRevision": task.spec_revision, "nextAction": task.next_action,
            "actionHint": action_hint(&task.next_action), "delegationDepth": task.delegation_depth,
            "repository": repo.map(repo_json), "failureCount": task.failure_count, "attemptBudget": task.attempt_budget,
            "lastFailure": last_failure,
            "declaredVerification": super::verification::declared_commands(task),
        },
        "agent": {
            "id": manifest.agent_id, "name": manifest.agent_name, "profileRevision": manifest.profile_revision,
            "degradations": manifest.degradations,
        },
        "attempt": { "id": attempt.id, "dispatchKey": attempt.dispatch_key, "generation": attempt.generation },
        "upstream": upstream_items,
        "retests": retests,
        "inbox": inbox_json,
        "checkpoint": checkpoint,
        "knowledge": knowledge,
        "memories": memories,
        "recentConversation": recent_conversation,
        "boundRepository": bound_repository,
        "backgroundTasks": background_tasks,
        "workspaceFiles": workspace_files,
        "routines": routines,
        "pendingApprovals": pending_approvals,
        "currentLocalTime": current_local_time,
        "planning": planning,
        "a2aPeers": a2a_peers,
        "remoteA2aAgents": remote_a2a_agents,
        "group": super::groups::for_task(conn, task)?,
        "cli": cli,
        "inputManifest": {
            "requirementRevision": req.requirement_revision,
            "planRevision": req.active_plan_revision,
            "taskSpecRevision": task.spec_revision,
            "taskSpecHash": task.spec_hash,
            "profileRevision": manifest.profile_revision,
            "configHash": manifest.config_hash,
            "artifacts": artifact_refs,
            "resources": resource_refs,
            "memories": memories.iter().map(|m| json!({ "id": m["id"], "revision": m["revision"] })).collect::<Vec<_>>(),
            "recentConversation": recent_conversation_ids,
            "messages": inbox.iter().map(|m| m.id.clone()).collect::<Vec<_>>(),
            "checkpointId": task.checkpoint_id,
            "coveredChanges": covered,
        },
    }))
}

fn format_current_local_time() -> String {
    let now = Local::now();
    let wd = match now.weekday() {
        Weekday::Mon => "周一",
        Weekday::Tue => "周二",
        Weekday::Wed => "周三",
        Weekday::Thu => "周四",
        Weekday::Fri => "周五",
        Weekday::Sat => "周六",
        Weekday::Sun => "周日",
    };
    format!("{}（{wd}）{} (UTC{})", now.format("%Y-%m-%d"), now.format("%H:%M"), now.format("%:z"))
}

fn format_local_stamp(ms: i64) -> String {
    if ms <= 0 {
        return String::new();
    }
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.format("%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

fn format_file_size_short(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn format_global_memories_md(items: &[Value]) -> String {
    let mut lines = Vec::with_capacity(items.len());
    for m in items {
        let content = m["content"].as_str().unwrap_or("").trim();
        if content.is_empty() {
            continue;
        }
        let tag = if m["trust"].as_str() == Some("user") {
            "用户明确偏好"
        } else {
            "已验证经验"
        };
        lines.push(format!("- [{tag}] {content}"));
    }
    lines.join("\n")
}

fn format_global_workspace_files_md(files: &[Value]) -> String {
    let mut lines = Vec::with_capacity(files.len());
    for f in files {
        let path = f["relativePath"].as_str().unwrap_or("");
        if path.is_empty() {
            continue;
        }
        let size = format_file_size_short(f["sizeBytes"].as_u64().unwrap_or(0));
        let stamp = format_local_stamp(f["modifiedAt"].as_i64().unwrap_or(0));
        if stamp.is_empty() {
            lines.push(format!("- `{path}`（{size}）"));
        } else {
            lines.push(format!("- `{path}`（{size}，更新于 {stamp}）"));
        }
    }
    lines.join("\n")
}

fn format_global_routines_md(routines: &[Value]) -> String {
    let mut lines = Vec::with_capacity(routines.len());
    for r in routines {
        let name = r["name"].as_str().unwrap_or("未命名");
        let enabled = if r["enabled"].as_bool().unwrap_or(false) { "已开启" } else { "已暂停" };
        let trigger = match r["triggerKind"].as_str().unwrap_or("interval") {
            "cron" => format!("Cron `{}`", r["scheduleExpr"].as_str().unwrap_or("")),
            "webhook" => "Webhook 触发".to_string(),
            "event" => format!("事件 `{}`", r["eventName"].as_str().unwrap_or("")),
            _ => format!("每 {} 分钟", r["intervalMinutes"].as_i64().unwrap_or(60)),
        };
        let last_note = r
            .get("lastRun")
            .filter(|v| v.is_object())
            .map(|lr| {
                let ts = format_local_stamp(lr["createdAt"].as_i64().unwrap_or(0));
                if let Some(err) = lr["error"].as_str().filter(|s| !s.trim().is_empty()) {
                    format!("，上次运行（{ts}）失败：{err}")
                } else if !ts.is_empty() {
                    format!("，上次运行：{ts}")
                } else {
                    String::new()
                }
            })
            .unwrap_or_default();
        lines.push(format!("- **{name}**（{enabled} · {trigger}{last_note}）"));
    }
    lines.join("\n")
}

fn format_global_bg_tasks_md(tasks: &[Value]) -> String {
    let mut blocks = Vec::with_capacity(tasks.len());
    for t in tasks {
        let title = t["title"].as_str().unwrap_or("后台任务");
        let worker = t["workerAgentName"].as_str().unwrap_or("");
        let engine = t["engineId"].as_str().unwrap_or("");
        let status = match t["status"].as_str().unwrap_or("") {
            "completed" => "已完成",
            "running" => "运行中",
            "queued" => "排队中",
            "failed" => "失败",
            "cancelled" => "已取消",
            other => other,
        };
        let mut block = format!("### {title}（{status} · {worker} / {engine}）");
        if let Some(summary) = t["summary"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            block.push_str(&format!("\n摘要：{summary}"));
        }
        if let Some(files) = t["deliverableFiles"].as_array().filter(|a| !a.is_empty()) {
            let names: Vec<String> = files
                .iter()
                .filter_map(Value::as_str)
                .map(|p| format!("`{p}`"))
                .collect();
            if !names.is_empty() {
                block.push_str(&format!("\n产物文件：{}", names.join("、")));
            }
        }
        if let Some(excerpt) = t["resultExcerpt"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            block.push_str(&format!("\n结果摘录：\n{excerpt}"));
        }
        blocks.push(block);
    }
    blocks.join("\n\n")
}

fn format_global_knowledge_md(items: &[Value]) -> String {
    let mut blocks = Vec::with_capacity(items.len());
    for k in items {
        let title = k["title"].as_str().or_else(|| k["id"].as_str()).unwrap_or("知识条目");
        if let Some(content) = k["content"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            blocks.push(format!("### {title}\n{content}"));
        } else if let Some(snippet) = k["snippet"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            let id = k["id"].as_str().unwrap_or("");
            blocks.push(format!("- **{title}**（id: `{id}`，可用 `resource` 读取全文）：{snippet}"));
        }
    }
    blocks.join("\n\n")
}

fn format_global_pending_approvals_md(items: &[Value]) -> String {
    items
        .iter()
        .map(|a| {
            format!(
                "- 审批单 `{}`（{} 风险 · {}）：**{}** — {}",
                a["id"].as_str().unwrap_or(""),
                a["riskLevel"].as_str().unwrap_or("medium"),
                a["category"].as_str().unwrap_or("general"),
                a["title"].as_str().unwrap_or(""),
                a["actionSummary"].as_str().unwrap_or(""),
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn format_a2a_peers_md(items: &[Value]) -> String {
    items
        .iter()
        .map(|a| {
            let id = a["id"].as_str().unwrap_or("");
            let name = a["name"].as_str().unwrap_or("");
            let source = a["source"].as_str().unwrap_or("remote");
            let scope = a["scope"].as_str().unwrap_or("");
            let badge = match (source, scope) {
                ("local", "global") => "Wise全局智能体",
                ("local", _) => "Wise仓库智能体",
                _ => "外部A2A智能体",
            };
            let desc = a["description"].as_str().unwrap_or("").trim();
            let skills = a["skills"]
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("、")
                })
                .unwrap_or_default();
            let skill_note = if skills.is_empty() {
                String::new()
            } else {
                format!("（技能：{skills}）")
            };
            if desc.is_empty() {
                format!("- **{name}** (`{id}` · {badge}){skill_note}")
            } else {
                format!("- **{name}** (`{id}` · {badge}){skill_note}：{desc}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn section(out: &mut String, title: &str, body: &str) {
    if body.trim().is_empty() {
        return;
    }
    out.push_str(&format!("## {title}\n\n{}\n\n", body.trim()));
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

pub fn build_prompt(pkg: &Value) -> String {
    let task = &pkg["task"];
    if task["spec"]["groupId"].is_string() {
        return task["spec"]["goal"].as_str().unwrap_or("").to_string();
    }
    let req = &pkg["requirement"];
    let kind = task["kind"].as_str().unwrap_or("implement");
    let attempt_id = pkg["attempt"]["id"].as_str().unwrap_or("");
    let cli = format!("{} --attempt {}", pkg["cli"].as_str().unwrap_or("wise-collab"), attempt_id);
    let is_global = task["spec"]["globalAgent"] == true;
    let mut out = String::new();
    let next_action = task["nextAction"].as_str().unwrap_or("start");
    if is_global {
        out.push_str(&format!(
            "# 全局智能体任务：{}\n\n在智能体独立工作目录中执行本任务，无需仓库或协作计划。使用已配置的技能、MCP、知识与记忆。产物保存到当前目录，并在回复中说明产物路径及验证结果。\n对于问候或简单问题，直接给出最终回答，无需先发送“会完成任务”之类的执行前提示，也无需调用额外工具。复杂任务可在有实际进展时简要更新，避免重复最终答复。\n\n",
            task["title"].as_str().unwrap_or("")
        ));
        if next_action != "start" {
            section(&mut out, &format!("当前动作：{next_action}"), task["actionHint"].as_str().unwrap_or(""));
        }
        if let Some(now_label) = pkg["currentLocalTime"].as_str().filter(|s| !s.is_empty()) {
            section(&mut out, "当前时间与运行环境", &format!("- 当前本地时间：{now_label}"));
        }
        if let Some(bound_repo) = pkg.get("boundRepository").filter(|v| v.is_object()) {
            section(
                &mut out,
                "当前关联本地项目工作区",
                &format!(
                    "项目「{}」（仓库 ID: {}），本地路径：`{}`。处理与该项目相关的任务时可直接读取和分析该路径文件。",
                    bound_repo["name"].as_str().unwrap_or(""),
                    bound_repo["id"].as_i64().unwrap_or(0),
                    bound_repo["path"].as_str().unwrap_or(""),
                ),
            );
        }
        if let Some(files) = pkg["workspaceFiles"].as_array().filter(|a| !a.is_empty()) {
            section(
                &mut out,
                "工作区已有文件（按最近修改排序，可直接读取复用或在其基础上增量更新）",
                &format_global_workspace_files_md(files),
            );
        }
        if let Some(routines) = pkg["routines"].as_array().filter(|a| !a.is_empty()) {
            section(
                &mut out,
                "已配置的自动化任务（Routines）",
                &format_global_routines_md(routines),
            );
        }
        if let Some(approvals) = pkg["pendingApprovals"].as_array().filter(|a| !a.is_empty()) {
            section(
                &mut out,
                "当前待人工审批事项（未经批准切勿自行执行）",
                &format_global_pending_approvals_md(approvals),
            );
        }
        if let Some(mems) = pkg["memories"].as_array().filter(|a| !a.is_empty()) {
            section(
                &mut out,
                "已验证记忆（长期偏好与沉淀经验，与用户当前明确要求冲突时以当前要求为准）",
                &format_global_memories_md(mems),
            );
        }
        if let Some(kn) = pkg["knowledge"].as_array().filter(|a| !a.is_empty()) {
            section(&mut out, "已授权共享知识", &format_global_knowledge_md(kn));
        }
        if let Some(a2a) = pkg["a2aPeers"].as_array().filter(|a| !a.is_empty()) {
            section(
                &mut out,
                "全局 A2A 互联智能体网络（Wise 本地智能体与外部 A2A 节点，可通过标准 A2A 协议跨工作区联通）",
                &format_a2a_peers_md(a2a),
            );
        }
        if let Some(bg) = pkg["backgroundTasks"].as_array().filter(|a| !a.is_empty()) {
            section(
                &mut out,
                "本线程后台任务与已回传成果（可继续引用或汇总给用户）",
                &format_global_bg_tasks_md(bg),
            );
        }
        if let Some(f) = task["lastFailure"].as_str() {
            section(&mut out, "上一次失败原因", f);
        }
        if !pkg["checkpoint"].is_null() {
            section(&mut out, "检查点", &pretty(&pkg["checkpoint"]));
        }
        if let Some(turns) = pkg["recentConversation"].as_array().filter(|a| !a.is_empty()) {
            let mut history = String::from("以下为当前会话中的近期历史对话，请衔接上下文自然回应：\n");
            for (idx, turn) in turns.iter().enumerate() {
                let user_msg = turn["user"].as_str().unwrap_or("");
                let assistant_msg = turn["assistant"].as_str().unwrap_or("");
                history.push_str(&format!("\n### 第 {} 轮\n用户：{}\n助手：{}\n", idx + 1, user_msg, assistant_msg));
            }
            section(&mut out, "近期对话上下文", &history);
        }
        section(
            &mut out,
            &format!("需求：{}", req["title"].as_str().unwrap_or("")),
            req["body"].as_str().unwrap_or(""),
        );
        let tools = format!(
            "需要协作、后台并行委派或记录长期状态时，可通过 `{cli} <命令> '<JSON>'` 调用 Wise 服务（输出为 JSON）：\n\
- `{cli} context`：重新获取本任务上下文\n\
- `{cli} directory`：实时查询 Wise 智能体与仓库目录\n\
- `{cli} bg-dispatch '{{\"title\":\"任务标题\",\"prompt\":\"详细任务要求\",\"engineId\":\"claude|codex-rpc|gemini|antigravity\",\"workerAgentId\":\"可选搭档ID\"}}'`：在后台异步派发子任务（可连续派发多个并行任务）；完成后成果将自动以成果卡片回传至当前对话，用户无需等待即可继续交谈\n\
- `{cli} bg-list '{{}}'`：查看本线程当前运行中及已回传的后台任务成果\n\
- `{cli} agent-send '{{\"requestId\":\"唯一ID\",\"agentId\":\"目标ID\",\"content\":\"消息\"}}'`：联系目录中的其他智能体\n\
- `{cli} agent-replies '{{\"requestId\":\"原消息ID\"}}'`：查询所发消息的处理状态与结果\n\
- `{cli} agent-incoming`：读取当前消息及经服务认证的发送者身份\n\
- `{cli} a2a-agents`：查看全局 A2A 网络中的所有可用智能体（含 Wise 创建的本地全局/仓库智能体与外部 A2A 智能体）\n\
- `{cli} a2a-send '{{\"agentId\":\"目标智能体ID或名称\",\"message\":\"任务内容\",\"contextId\":\"可选会话ID\",\"blocking\":true}}'`：通过标准 A2A 协议向任意 Wise 智能体或外部智能体发起跨工作区协作调用\n\
- `{cli} a2a-task '{{\"taskId\":\"任务ID\",\"refresh\":true}}'` / `{cli} a2a-cancel '{{\"taskId\":\"任务ID\"}}'`：查询或取消 A2A 任务\n\
- `{cli} resources '{{\"query\":\"…\"}}'` / `{cli} resource '{{\"id\":\"…\"}}'`：检索 / 读取已授权共享知识\n\
- `{cli} memory '{{\"content\":\"…\",\"scope\":\"agent\"}}'`：保存长期记忆（如用户偏好、常用规范、关键事实；任务成功后自动转为已验证并在后续会话中生效）\n\
- `{cli} approval-request '{{\"category\":\"external_message\",\"riskLevel\":\"high\",\"title\":\"操作标题\",\"actionSummary\":\"具体影响与内容\",\"payload\":{{}}}}'`：遇到需人工确认的高风险动作时发起审批单，随后停止执行该敏感动作并在回复中告知用户等待审批\n\
- `{cli} approval-status '{{\"approvalId\":\"appr-...\"}}'`：查询审批单的最新状态与人工备注\n\
- `{cli} checkpoint '{{\"completed\":[…],\"todo\":[…],\"resumeNotes\":\"…\"}}'`：长任务中途保存检查点\n"
        );
        section(&mut out, "协作工具", &tools);
        section(
            &mut out,
            "结束要求",
            &format!(
                "直接输出完整清晰的最终回答即可，系统会自动记录并完成本次任务。\n\
如任务失败（failed）、等待外部条件（blocked），或需要附带结构化产出摘要，可调用 `{cli} result '{{\"status\":\"succeeded\",\"summary\":\"…\"}}'`。"
            ),
        );
        return out;
    }
    out.push_str(&format!(
        "# 协作任务：{}\n\n你正在 Wise 多仓库需求协作中执行任务 `{}`（类型 {kind}），工作目录是仓库「{}」（{}）。\n只修改该仓库；跨仓库问题通过协作工具提交，不要直接改其他仓库。\n\n",
        task["title"].as_str().unwrap_or(""),
        task["key"].as_str().unwrap_or(""),
        task["repository"]["name"].as_str().unwrap_or(""),
        task["repository"]["path"].as_str().unwrap_or(""),
    ));
    section(&mut out, &format!("当前动作：{next_action}"), task["actionHint"].as_str().unwrap_or(""));
    if let Some(turns) = pkg["recentConversation"].as_array().filter(|a| !a.is_empty()) {
        let mut history = String::from("以下为当前会话中的近期历史对话，请衔接上下文自然回应：\n");
        for (idx, turn) in turns.iter().enumerate() {
            let user_msg = turn["user"].as_str().unwrap_or("");
            let assistant_msg = turn["assistant"].as_str().unwrap_or("");
            history.push_str(&format!("\n### 第 {} 轮\n用户：{}\n助手：{}\n", idx + 1, user_msg, assistant_msg));
        }
        section(&mut out, "近期对话上下文", &history);
    }
    section(
        &mut out,
        &format!("需求：{}", req["title"].as_str().unwrap_or("")),
        req["body"].as_str().unwrap_or(""),
    );
    section(&mut out, "任务规格", &pretty(&task["spec"]));
    if let Some(f) = task["lastFailure"].as_str() {
        section(&mut out, "上一次失败原因", f);
    }
    if pkg["upstream"].as_array().is_some_and(|a| !a.is_empty()) {
        section(&mut out, "上游交付（按此版本消费）", &pretty(&pkg["upstream"]));
    }
    if pkg["retests"].as_array().is_some_and(|a| !a.is_empty()) {
        section(
            &mut out,
            "待复验修正（先复验再继续）",
            &format!(
                "{}\n\n复验步骤：运行声明的验证命令 `{cli} verify`，然后 `{cli} retest '{{\"changeRequestId\":\"…\",\"round\":N,\"version\":V,\"passed\":true,\"verificationRunIds\":[\"…\"],\"summary\":\"…\"}}'`。",
                pretty(&pkg["retests"])
            ),
        );
    }
    if pkg["inbox"].as_array().is_some_and(|a| !a.is_empty()) {
        section(&mut out, "收件箱", &pretty(&pkg["inbox"]));
    }
    if !pkg["checkpoint"].is_null() {
        section(&mut out, "检查点", &pretty(&pkg["checkpoint"]));
    }
    if pkg["knowledge"].as_array().is_some_and(|a| !a.is_empty()) {
        section(&mut out, "已授权共享知识", &pretty(&pkg["knowledge"]));
    }
    if pkg["memories"].as_array().is_some_and(|a| !a.is_empty()) {
        section(&mut out, "已验证记忆（仅供参考，与仓库现状冲突时以仓库为准）", &pretty(&pkg["memories"]));
    }
    if let Some(a2a) = pkg["a2aPeers"].as_array().filter(|a| !a.is_empty()) {
        section(
            &mut out,
            "全局 A2A 互联智能体网络（可通过 a2a-send 跨仓库/跨工作区调用其他 Wise 智能体或外部 A2A 节点）",
            &format_a2a_peers_md(a2a),
        );
    }
    if let Some(planning) = pkg.get("planning").filter(|p| !p.is_null()) {
        section(
            &mut out,
            "规划范围",
            &format!(
                "{}\n\n只在上述授权仓库中安排任务；确需其他仓库时在 scopeRequests 中说明理由（需用户确认）。\n委派给其他智能体只能单层，且必须在 delegationAllowedAgentIds 内。\n发布计划：`{cli} plan '<JSON>'`，JSON 形如：\n```json\n{{\n  \"requestId\": \"plan-<唯一值>\",\n  \"summary\": \"…\",\n  \"collaborationMode\": \"serial\",\n  \"tasks\": [\n    {{ \"key\": \"BE-1\", \"title\": \"…\", \"repositoryId\": 1, \"role\": \"backend\", \"kind\": \"implement\",\n      \"goal\": \"…\", \"acceptance\": [\"…\"],\n      \"outputs\": [{{ \"artifact\": \"orders-api\", \"kind\": \"api_contract\" }}],\n      \"verification\": {{ \"commands\": [\"bun test\"] }} }},\n    {{ \"key\": \"FE-1\", \"title\": \"…\", \"repositoryId\": 2, \"kind\": \"implement\",\n      \"inputs\": [{{ \"artifact\": \"orders-api\", \"operations\": [\"getOrder\"] }}],\n      \"verification\": {{ \"commands\": [\"bun test\"] }} }}\n  ],\n  \"dependencies\": [{{ \"task\": \"FE-1\", \"producer\": \"BE-1\", \"gate\": \"artifact_ready\", \"artifact\": \"orders-api\" }}],\n  \"scopeRequests\": []\n}}\n```\n只需改一个仓库时计划只含一个任务。重规划时保持未受影响任务的 key 与规格不变，系统会沿用其结果。",
                pretty(planning)
            ),
        );
    }
    if let Some(group) = pkg.get("group").filter(|g| !g.is_null()) {
        section(&mut out, "群组：共享工作范围与群员", &pretty(group));
        section(&mut out, "群组沟通", &format!(
            "你是群组中的独立保活成员。阅读共享消息和群员列表，结合本轮任务处理问题。\n\
             使用 `{cli} group-context` 刷新群员和共享消息；`{cli} group-messages` 读取群消息。\n\
             发言或 @协作：`{cli} group-send '{{\"requestId\":\"唯一消息ID\",\"content\":\"消息内容\",\"mentions\":[\"目标群员agentId\"],\"mode\":\"discuss\"}}'`。\n\
             mentions 必须使用群员 agentId，@会唤醒对方；无 @的成员发言仅共享，不自动触发回复。不要无意义互相唤醒。\n\
             默认 @成员发起并行讨论，讨论成员不能修改文件或启动服务。需要对方实际改代码时显式设置 mode=execute；写协作要先提交 result 并结束本轮释放写租约，不要占着写租约等待对方。\n\
             本轮任务的 groupMode=discuss 时，只分析与沟通，不修改文件、不启动服务。需要其他成员接着处理时，先 group-send @对方说明结果和下一步，再提交自己的 result。\n\
             本轮 outputs 为空时不需要发布交付包，把产物路径、变更和验证结果写入 result.summary；模板中的交付包要求仅适用于声明了输出的需求任务。\n\
             不需要发布协作计划；完成本轮后提交 result，summary 自动同步到群内；空闲后系统等待下一条消息并自动唤醒。"
        ));
    }
    let mut tools = format!(
        "所有协作状态都通过 `{cli} <命令> '<JSON>'` 写入（本机 Wise 协调服务，输出为 JSON）：\n\
- `{cli} context`：重新获取本任务上下文\n\
- `{cli} agent-incoming`：实时读取本次消息及经服务认证的发送者身份\n\
- `{cli} directory`：实时查询 Wise 智能体与仓库目录\n\
- `{cli} agent-send '{{\"requestId\":\"唯一ID\",\"agentId\":\"目标ID\",\"content\":\"消息\"}}'`：联系目录中的智能体，返回持久化执行记录；请在本轮结束后让对方执行写任务，避免占着工作区租约等待\n\
- `{cli} agent-replies '{{\"requestId\":\"原消息ID\"}}'`：查询该消息的处理状态与结果；不传 requestId 列出本智能体最近发出的消息，使用返回的 messageId 可跨任务查询\n\
- `{cli} a2a-agents` / `{cli} a2a-send '{{\"agentId\":\"目标Wise智能体或外部A2A智能体ID/名称\",\"message\":\"…\",\"blocking\":true}}'` / `{cli} a2a-task '{{\"taskId\":\"…\"}}'`：通过标准 A2A 协议跨仓库/跨实例调用任意已启用的 Wise 智能体或外部智能体\n\
- `{cli} checkpoint '{{\"completed\":[…],\"todo\":[…],\"codeLocation\":{{…}},\"resumeNotes\":\"…\"}}'`：保存检查点（停止或等待前必须保存）\n\
- `{cli} verify '{{\"command\":\"<声明的验证命令>\"}}'`：由 Wise 执行验证并记录证据（只有它产生的 runId 被交付校验采信）\n\
- `{cli} resources '{{\"query\":\"…\"}}'` / `{cli} resource '{{\"id\":\"…\"}}'`：检索 / 读取已授权共享知识\n\
- `{cli} memory '{{\"content\":\"…\",\"scope\":\"repository\",\"evidence\":[…]}}'`：提交记忆候选（验收后才转为已验证）\n\
- `{cli} runtime-use '{{\"resourceId\":\"…\"}}'` / `{cli} runtime-release '{{\"resourceId\":\"…\"}}'`：复用 / 释放已登记的本地服务（最后一个使用者释放后才会停止）\n"
    );
    if matches!(kind, "implement" | "repair" | "env") {
        tools.push_str(&format!(
            "- `{cli} artifact '{{\"name\":\"<声明的输出>\",\"commitSha\":\"…\",\"contract\":{{\"operations\":[…]}},\"endpoint\":\"…\",\"healthUrl\":\"…\",\"deployedCommit\":\"…\",\"testEvidenceRunIds\":[\"…\"]}}'`：发布交付包（先提交代码、部署并 verify；commit 与部署指纹必须一致）\n\
- `{cli} runtime-resource '{{\"name\":\"…\",\"stopMethod\":\"…\",\"endpoint\":\"…\",\"port\":0}}'`：登记你启动的本地服务，便于共享与清理\n"
        ));
    }
    if matches!(kind, "implement" | "qa" | "repair" | "env") {
        tools.push_str(&format!(
            "- `{cli} change '<问题载荷>'`：上游交付不符合契约时提交修正单（category: contract_violation / consumer_bug / environment / scope / unknown；需 artifact、consumedVersion、operation、field 或 assertion、expected、actual、reproduction、impact、acceptance），提交后保存检查点并结束会话，修正就绪后会自动唤醒你\n"
        ));
    }
    if kind == "repair" {
        tools.push_str(&format!(
            "- `{cli} change-rejection '{{\"changeRequestId\":\"…\",\"reason\":\"…\",\"evidence\":{{…}}}}'`：认为不应修复时提交拒绝建议（由主责 / 用户复核，不会直接解除阻塞）\n"
        ));
    }
    if kind == "plan" {
        tools.push_str(&format!("- `{cli} plan '<计划 JSON>'`：发布或修订协作计划\n"));
    }
    section(&mut out, "协作工具", &tools);
    if task["spec"]["a2aTask"] == true {
        section(
            &mut out,
            "结束要求（A2A 互联任务）",
            &format!(
                "本任务通过标准 A2A 协议委派至本仓库智能体。直接输出完整清晰的最终回答即可自动作为 A2A Artifact 返回给调用方；若需显式标记阻塞或失败，也可调用 `{cli} result '{{\"status\":\"succeeded|failed|blocked\",\"summary\":\"…\"}}'`。"
            ),
        );
    } else {
        section(
            &mut out,
            "结束要求",
            &format!(
                "完成前必须提交结构化结果：`{cli} result '{{\"status\":\"succeeded\",\"summary\":\"…\"}}'`（失败用 failed，等待外部条件用 blocked）。\n\
Wise 以交付校验、受控验证和结构化结果判断任务状态，不依据聊天文字。会话结束即视为本次尝试结束。"
            ),
        );
    }
    out
}

/// 群聊的运行规则与共享历史属于上下文，不能替换用户消息。
pub fn build_group_instructions(pkg: &Value) -> String {
    let cli = format!("{} --attempt {}", pkg["cli"].as_str().unwrap_or("wise-collab"), pkg["attempt"]["id"].as_str().unwrap_or(""));
    format!(
        "# 群聊运行上下文\n你是群中的独立智能体。当前用户消息按原文发送，请直接回应消息内容，像正常对话一样回答。不要把消息改写成任务摘要，不要机械复述‘收到群消息’、outputs 或连通性检查。\n\
         你的最终回答原文会自动显示到群里；result.summary 仅用于内部任务状态，不能替代回答。完成前使用 `{cli} result '{{\"status\":\"succeeded\",\"summary\":\"内部状态\"}}'` 提交状态（失败 failed，等待外部条件 blocked），随后正常输出完整回答。\n\
         需要其他成员处理时使用 `{cli} group-send '{{\"requestId\":\"唯一ID\",\"content\":\"消息原文\",\"mentions\":[\"agentId\"],\"mode\":\"discuss\"}}'`；不要无意义互相唤醒。执行写协作前先结束本轮释放写租约，不能占着写租约等待。\n\
         跨群组或跨项目联系其他智能体可使用 `{cli} a2a-agents` / `{cli} a2a-send`（标准 A2A 全局互联，支持所有已启用 Wise 智能体与外部 A2A 节点），或 `{cli} agent-send`（参数 requestId、agentId、content）配合 `{cli} agent-replies` 查询状态和结果。通信最多 8 跳，不要无意义互相唤醒。\n\
         `{cli} directory` 可实时查询 Wise 智能体与仓库；`{cli} group-context` / `group-messages` 可刷新群员和共享消息；`{cli} context` 可查看完整授权、资源与任务状态；协作工具、检查点、受控验证、资源与记忆能力继续可用。\n\
         仅在群共享工作范围内按授权执行，跨仓库问题通过协作工具沟通。\n本轮模式：{}。discuss 只分析沟通，不修改文件、不启动服务。没有声明交付包时不要求发布交付包。\n\n共享工作范围、成员与消息：\n{}",
        pkg["task"]["spec"]["groupMode"].as_str().unwrap_or("execute"), pretty(&pkg["group"]),
    )
}
