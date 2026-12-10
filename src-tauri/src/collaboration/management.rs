//! Local operator management API, separate from fenced attempt commands.
use super::error::{codes, CResult, CollabError};
use super::{agents, groups, memory, repo_provision, runtime, RepoDirectory};
use rusqlite::Connection;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

pub const COMMANDS: &[&str] = &[
    "help",
    "repository.list",
    "repository.inspect",
    "repository.add",
    "project.list",
    "project.create",
    "project.attach",
    "capabilities.get",
    "capabilities.probe",
    "agent.list",
    "agent.get",
    "agent.create",
    "agent.provision-repo",
    "agent.update",
    "agent.duplicate",
    "agent.check",
    "agent.publish",
    "agent.rollback",
    "agent.enable",
    "agent.disable",
    "agent.archive",
    "agent.revision.get",
    "agent.bind",
    "agent.unbind",
    "agent.bindings.list",
    "agent.effective",
    "agent.config.get",
    "agent.config.set",
    "agent.skills.list",
    "agent.skills.set",
    "agent.skills.add",
    "agent.skills.remove",
    "agent.mcp.list",
    "agent.mcp.set",
    "agent.mcp.add",
    "agent.mcp.remove",
    "agent.memory.list",
    "agent.memory.add",
    "agent.memory.update",
    "agent.memory.delete",
    "agent.memory.clear",
    "agent.memory.revisions",
    "group.list",
    "group.get",
    "group.create",
    "group.update",
    "group.archive",
    "group.pause",
    "group.resume",
    "group.members.list",
    "group.members.add",
    "group.members.remove",
    "group.messages.list",
    "group.send",
    "group.task.retry",
    "group.task.cancel",
    "group.config.get",
    "group.config.set",
    "group.skills.list",
    "group.skills.set",
    "group.skills.add",
    "group.skills.remove",
    "group.mcp.list",
    "group.mcp.set",
    "group.mcp.add",
    "group.mcp.remove",
    "catalog.mcp.list",
    "catalog.mcp.get",
    "catalog.mcp.save",
    "catalog.mcp.delete",
    "catalog.mcp.test",
    "catalog.skills.list",
    "catalog.skills.paths.list",
    "catalog.skills.paths.add",
    "catalog.skills.paths.remove",
    "catalog.skills.scan",
    "catalog.skills.read",
    "catalog.skills.import",
    "catalog.skills.link",
    "catalog.skills.delete",
    "catalog.skills.export",
    "a2a.peers",
    "a2a.send",
    "a2a.task",
    "a2a.cancel",
    "a2a.cards",
    "a2a.agents.list",
    "a2a.agents.discover",
    "a2a.agents.add",
    "a2a.agents.remove",
    "a2a.tasks.list",
    "a2a.server.status",
    "a2a.server.start",
    "a2a.server.stop",
];
pub fn help() -> Value {
    json!({"usage":"wise-collab <agent|group|catalog|a2a|repository|project|capabilities|ui> <操作> [子操作] '<JSON>'",
        "payload":"支持 JSON 参数、- 从 stdin 读取、@/path/config.json 从文件读取。输出 {ok,data} / {ok,error}。",
        "a2aUsage":"全局 A2A 联通：wise a2a peers 查看所有 Wise 本地智能体与外部 A2A 智能体；wise a2a send '{\"agentId\":\"<ID或名称或URL>\",\"message\":\"...\"}' 发起标准 A2A 调用；wise a2a task '{\"taskId\":\"...\"}' 查询任务。",
        "uiUsage":"在 Wise 内置浏览器打开网页：wise open <url> [--reload] [--interval <秒>]（或 wise web open <url>）；刷新或设置自动刷新：wise reload [url] [--all] [--interval <秒>|--off] [--focus]（别名 wise refresh / wise web reload）。内置浏览器高速自动操作：wise web snapshot|click|fill|type|select|press|hover|scroll|wait|get|eval|assert|screenshot|batch|tabs|back|forward|close。等价管理命令 wise-collab web <action> '<JSON>'。",
        "uiCommands":["ui.open-web","ui.reload-web","web.open","web.tabs","web.status","web.snapshot","web.find","web.click","web.fill","web.type","web.select","web.press","web.hover","web.scroll","web.drag","web.highlight","web.wait","web.get","web.eval","web.assert","web.screenshot","web.console","web.network","web.diagnostics","web.cookies","web.storage","web.dialog","web.cancel","web.batch","web.back","web.forward","web.reload","web.close"],
        "creation":"agent.create 支持顶层 scope（global / repository，覆盖 config.scope）、可选 repositoryId/repositoryName（自动建项目并绑定）与 activate（true 时发布、检查并启用；若带 groupId/teamId 则一并加入团队）。",
        "repoProvision":"推荐一步创建/配置仓库智能体：1) wise-collab repository inspect '{\"repositoryName\":\"album\"}' 读取仓库技术栈、原生规范、项目与推荐引擎；2) wise-collab agent provision-repo '{\"repositoryName\":\"album\",\"name\":\"album 仓库智能体\",\"soulMd\":\"...\",\"agentsMd\":\"...\",\"groupId\":\"<可选团队ID>\"}' 自动完成建项目、创建/更新仓库智能体、绑定仓库、发布、配置检查、启用并加入团队（幂等，支持全局团队与绑仓团队）。",
        "configuration":"config.set 使用 patch 对 draft 或群 scope 深度合并。skills/mcp set 使用 bindings 数组，add 使用 binding，remove 使用 id/serverId。可传 expectedRowVersion 防止覆盖旧版本。",
        "publication":"智能体配置先保存草稿，再 publish、check、enable。群共享配置直接更新 scopeVersion，既有运行按原有机制停止并重新调度。",
        "taskUsage":"wise-collab --attempt <尝试ID> <任务命令> '<JSON>'",
        "taskCommands":["agent-incoming","directory","agent-send","agent-replies","a2a-agents","a2a-discover","a2a-send","a2a-task","a2a-cancel","approval-request","approval-status","context","messages","plan","checkpoint","verify","artifact","change","retest","change-rejection","result","memory","resources","resource","runtime-resource","runtime-use","runtime-release","group-context","group-messages","group-send"],
        "commands": COMMANDS})
}
/// `agent.create`：显式 `scope` 覆盖配置范围，`activate` 一步发布、检查并启用。
fn create_agent_command(conn: &Connection, repos: &RepoDirectory, body: &Value) -> CResult<Value> {
    let mut input: agents::CreateAgentInput = parse(body)?;
    if let Some(raw) = body.get("scope") {
        let scope = raw
            .as_str()
            .ok_or_else(|| CollabError::invalid("scope 必须是字符串"))?
            .trim();
        if !matches!(scope, "global" | "repository") {
            return Err(CollabError::invalid(
                "scope 只能是 global（全局，无需仓库）或 repository（仓库协作）",
            ));
        }
        let mut config = input.config.take().unwrap_or_default();
        config.scope = scope.to_string();
        input.config = Some(config.normalized());
    }
    let profile = agents::create_agent(conn, input)?;
    let has_repo_ref = body.get("repositoryId").and_then(Value::as_i64).is_some()
        || body.get("repositoryName").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
        || body.get("repositoryPath").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
    let mut created_binding = Value::Null;
    if has_repo_ref {
        let repo = repo_provision::resolve_repository(repos, body)?;
        let project_id = repo_provision::ensure_repository_project(
            conn,
            repo,
            body.get("projectId").and_then(Value::as_str),
        )?;
        let binding = agents::bind_agent(
            conn,
            agents::BindAgentInput {
                agent_id: profile.id.clone(),
                project_id,
                repository_id: repo.id,
                responsibility: body["responsibility"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("负责「{}」仓库的开发与协作交付", repo.name)),
                role_tags: body
                    .get("roleTags")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_else(|| repo.role_tags.clone()),
                access_scope: body["accessScope"].as_str().map(str::to_string),
                override_cfg: None,
                is_default: body["isDefault"].as_bool().unwrap_or(true),
            },
        )?;
        created_binding = serde_json::to_value(binding)?;
    }
    let profile = agents::get_agent(conn, &profile.id)?;
    if !body["activate"].as_bool().unwrap_or(false) {
        let mut out = serde_json::to_value(profile)?;
        if !created_binding.is_null() {
            out["binding"] = created_binding;
        }
        return Ok(out);
    }
    let note = body["note"].as_str().unwrap_or("CLI 一步创建");
    let revision = agents::publish_agent(conn, &profile.id, profile.row_version, note)?;
    runtime::materialize_revision_files(&revision.agent_id, revision.revision, &revision.config)
        .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
    let matrix = runtime::load_matrix(conn)?;
    let mcps = known_mcps(conn)?;
    let (report, passed) = runtime::check_agent(conn, &profile.id, repos, Some(&mcps), &matrix)?;
    let checked = agents::record_check(conn, &profile.id, &report, passed)?;
    if !passed {
        // 保留智能体与检查报告便于修复，但置为停用，避免未通过检查的身份接收任务。
        let disabled = agents::set_agent_status(conn, &profile.id, "disable", checked.row_version)?;
        return Err(
            CollabError::new(codes::INVALID_STATE, "配置检查未通过，智能体已停用")
                .with_details(json!({
                    "agentId": profile.id,
                    "revision": revision.revision,
                    "status": disabled.status,
                    "passed": false,
                    "report": report,
                    "next": "修复后用 agent.check 复查，再执行 agent.enable",
                }))
                .suggest("fix_check_report"),
        );
    }
    let enabled = agents::set_agent_status(conn, &profile.id, "enable", checked.row_version)?;
    let joined_group = if let Some(gid) = body["groupId"]
        .as_str()
        .or_else(|| body["teamId"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(groups::set_member(conn, gid, &enabled.id, true)?)
    } else {
        None
    };
    let mut value = serde_json::to_value(enabled)?;
    if !created_binding.is_null() {
        value["binding"] = created_binding;
    }
    if let Some(g) = joined_group {
        value["group"] = g;
    }
    value["activation"] = json!({
        "revision": revision.revision,
        "passed": true,
        "report": report,
    });
    Ok(value)
}

pub(super) fn parse<T: DeserializeOwned>(body: &Value) -> CResult<T> {
    serde_json::from_value(body.clone()).map_err(|e| CollabError::invalid(format!("参数无效：{e}")))
}
fn output<T: serde::Serialize>(value: T) -> CResult<Value> {
    Ok(serde_json::to_value(value)?)
}
pub(super) fn required<'a>(body: &'a Value, key: &str) -> CResult<&'a str> {
    body[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| CollabError::invalid(format!("缺少 {key}")))
}
fn version(body: &Value, current: i64) -> CResult<i64> {
    match body.get("expectedRowVersion") {
        Some(value) => value
            .as_i64()
            .ok_or_else(|| CollabError::invalid("expectedRowVersion 必须为整数")),
        None => Ok(current),
    }
}
fn known_mcps(conn: &Connection) -> CResult<Vec<String>> {
    Ok(crate::mcp::storage::list(conn)
        .map_err(storage)?
        .iter()
        .filter(|s| s.enabled)
        .flat_map(|s| [s.id.clone(), s.name.clone()])
        .collect())
}
pub(super) fn storage(error: String) -> CollabError {
    CollabError::new(codes::STORAGE_ERROR, error)
}

/// Reject misspelled config keys rather than silently dropping them via serde defaults.
fn merge(target: &mut Value, patch: &Value) -> CResult<()> {
    let entries = patch
        .as_object()
        .ok_or_else(|| CollabError::invalid("patch 必须是 JSON 对象"))?;
    for (key, value) in entries {
        let current = target
            .get_mut(key)
            .ok_or_else(|| CollabError::invalid(format!("未知配置字段：{key}")))?;
        if current.is_object() && value.is_object() {
            merge(current, value)?;
        } else {
            *current = value.clone();
        }
    }
    Ok(())
}
fn patch_bindings(
    config: &mut Value,
    field: &str,
    kind: &str,
    op: &str,
    body: &Value,
) -> CResult<()> {
    let id_key = if kind == "skills" { "id" } else { "serverId" };
    if op == "set" {
        let rows = body["bindings"]
            .as_array()
            .ok_or_else(|| CollabError::invalid("bindings 必须为数组"))?;
        config[field] = json!(rows);
    } else {
        let rows = config[field]
            .as_array_mut()
            .ok_or_else(|| CollabError::invalid("配置列表格式无效"))?;
        let id = if op == "add" {
            required(&body["binding"], id_key)?
        } else {
            required(body, id_key)?
        };
        rows.retain(|row| row[id_key].as_str() != Some(id));
        if op == "add" {
            rows.push(body["binding"].clone());
        }
    }
    // A duplicate identifier would otherwise make removal and effective configuration ambiguous.
    let mut ids = std::collections::HashSet::new();
    for row in config[field].as_array().unwrap() {
        if !ids.insert(required(row, id_key)?) {
            return Err(CollabError::invalid("配置列表包含重复 ID"));
        }
    }
    Ok(())
}

fn configure(conn: &Connection, cmd: &str, body: &Value) -> CResult<Value> {
    let parts: Vec<_> = cmd.split('.').collect();
    let (entity, kind, op) = (parts[0], parts[1], parts[2]);
    let is_agent = entity == "agent";
    let id = required(body, if is_agent { "agentId" } else { "groupId" })?;
    let profile = if is_agent {
        Some(agents::get_agent(conn, id)?)
    } else {
        None
    };
    let group = if is_agent {
        Value::Null
    } else {
        groups::get(conn, id)?
    };
    let mut config = match &profile {
        Some(p) => serde_json::to_value(&p.draft)?,
        None => group["scope"].clone(),
    };
    let field = match (is_agent, kind) {
        (true, "skills") => "skillBindings",
        (true, "mcp") => "mcpBindings",
        (false, "skills") => "skillsEnable",
        (false, "mcp") => "mcpsEnable",
        _ => "",
    };
    if op == "get" {
        return Ok(config);
    }
    if op == "list" {
        return Ok(config[field].clone());
    }
    if kind == "config" {
        merge(&mut config, &body["patch"])?;
    } else {
        patch_bindings(&mut config, field, kind, op, body)?;
        if !is_agent {
            let key = if kind == "skills" { "id" } else { "serverId" };
            let disabled = if kind == "skills" {
                "skillsDisable"
            } else {
                "mcpsDisable"
            };
            let enabled_ids: Vec<String> = config[field]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|binding| binding[key].as_str().map(str::to_owned))
                .collect();
            let rows = config[disabled].as_array_mut().unwrap();
            rows.retain(|value| {
                !enabled_ids
                    .iter()
                    .any(|id| value.as_str() == Some(id.as_str()))
            });
            if op == "remove" {
                let id = required(body, key)?;
                if !rows.iter().any(|value| value.as_str() == Some(id)) {
                    rows.push(json!(id));
                }
            }
        }
    }
    if let Some(profile) = profile {
        output(agents::update_agent(
            conn,
            agents::UpdateAgentInput {
                agent_id: id.into(),
                expected_row_version: version(body, profile.row_version)?,
                draft: Some(parse(&config)?),
                ..Default::default()
            },
        )?)
    } else {
        groups::update(
            conn,
            groups::UpdateGroupInput {
                group_id: id.into(),
                expected_row_version: version(body, group["rowVersion"].as_i64().unwrap())?,
                name: group["name"].as_str().unwrap().into(),
                scope: parse(&config)?,
                max_auto_turns: group["maxAutoTurns"].as_i64().unwrap(),
                ..Default::default()
            },
        )
    }
}

pub fn command(
    conn: &Connection,
    repos: &RepoDirectory,
    cmd: &str,
    body: &Value,
) -> CResult<Value> {
    if !COMMANDS.contains(&cmd) {
        return Err(CollabError::invalid(format!(
            "未知管理命令：{cmd}；运行 wise-collab help 查看命令"
        )));
    }
    if !body.is_object() {
        return Err(CollabError::invalid("命令参数必须是 JSON 对象"));
    }
    // The complete read/merge/write operation shares the UI transaction and optimistic versions.
    if [
        "agent.config.",
        "agent.skills.",
        "agent.mcp.",
        "group.config.",
        "group.skills.",
        "group.mcp.",
    ]
    .iter()
    .any(|p| cmd.starts_with(p))
    {
        return super::util::tx(conn, |conn| configure(conn, cmd, body));
    }
    match cmd {
        "help" => Ok(help()),
        "repository.list" => {
            let mut rows: Vec<_> = repos.values().collect();
            rows.sort_by_key(|r| r.id);
            output(rows)
        }
        "repository.inspect" => repo_provision::inspect_repository(conn, repos, body),
        "project.list" => {
            let mut stmt =
                conn.prepare("SELECT id,name FROM projects ORDER BY updated_at DESC,id")?;
            let projects = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let mut out = Vec::new();
            for (id, name) in projects {
                let mut stmt=conn.prepare("SELECT repository_id FROM project_repositories WHERE project_id=?1 ORDER BY display_order,repository_id")?;
                let ids = stmt
                    .query_map([&id], |r| r.get::<_, i64>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                out.push(json!({"id":id,"name":name,"repositoryIds":ids}));
            }
            Ok(json!(out))
        }
        "capabilities.get" => output(runtime::load_matrix(conn)?),
        "agent.list" => output(
            agents::list_agents(conn, body["includeArchived"].as_bool().unwrap_or(false))?
                .iter()
                .map(agents::agent_summary_json)
                .collect::<Vec<_>>(),
        ),
        "agent.get" => {
            let id = required(body, "agentId")?;
            Ok(
                json!({"profile":agents::get_agent(conn,id)?, "bindings":agents::list_bindings(conn,id,true)?, "groupScopes":groups::scopes_for_agent(conn,id)?}),
            )
        }
        "agent.create" => create_agent_command(conn, repos, body),
        "agent.provision-repo" => repo_provision::provision_repo_agent(conn, repos, body),
        "agent.update" => output(agents::update_agent(conn, parse(body)?)?),
        "agent.duplicate" => output(agents::duplicate_agent(
            conn,
            required(body, "agentId")?,
            required(body, "name")?,
        )?),
        "agent.publish" | "agent.rollback" => {
            let id = required(body, "agentId")?;
            let expected = version(body, agents::get_agent(conn, id)?.row_version)?;
            let rev = if cmd == "agent.publish" {
                agents::publish_agent(
                    conn,
                    id,
                    expected,
                    body["note"].as_str().unwrap_or("CLI 发布"),
                )?
            } else {
                agents::rollback_agent(
                    conn,
                    id,
                    body["toRevision"]
                        .as_i64()
                        .ok_or_else(|| CollabError::invalid("缺少 toRevision"))?,
                    expected,
                )?
            };
            runtime::materialize_revision_files(&rev.agent_id, rev.revision, &rev.config)
                .map_err(|e| CollabError::new(codes::IO_ERROR, e))?;
            output(rev)
        }
        "agent.enable" | "agent.disable" | "agent.archive" => {
            let id = required(body, "agentId")?;
            output(agents::set_agent_status(
                conn,
                id,
                cmd.split('.').last().unwrap(),
                version(body, agents::get_agent(conn, id)?.row_version)?,
            )?)
        }
        "agent.check" => {
            let id = required(body, "agentId")?;
            let matrix = runtime::load_matrix(conn)?;
            let mcps = known_mcps(conn)?;
            let (report, passed) = runtime::check_agent(conn, id, repos, Some(&mcps), &matrix)?;
            Ok(
                json!({"profile":agents::record_check(conn,id,&report,passed)?,"report":report,"passed":passed}),
            )
        }
        "agent.revision.get" => output(agents::get_revision(
            conn,
            required(body, "agentId")?,
            body["revision"]
                .as_i64()
                .ok_or_else(|| CollabError::invalid("缺少 revision"))?,
        )?),
        "agent.bind" => {
            let mut input: agents::BindAgentInput = parse(body)?;
            if input.project_id.trim().is_empty() {
                let repo = repos
                    .get(&input.repository_id)
                    .ok_or_else(|| CollabError::not_found("仓库", &input.repository_id.to_string()))?;
                input.project_id = repo_provision::ensure_repository_project(conn, repo, None)?;
            }
            output(agents::bind_agent(conn, input)?)
        }
        "agent.unbind" => output(agents::unbind_agent(conn, required(body, "bindingId")?)?),
        "agent.bindings.list" => output(agents::list_bindings(
            conn,
            required(body, "agentId")?,
            body["includeUnbound"].as_bool().unwrap_or(false),
        )?),
        "agent.effective" => {
            let matrix = runtime::load_matrix(conn)?;
            let mcps = known_mcps(conn)?;
            let group = body["groupId"]
                .as_str()
                .map(|id| groups::get(conn, id))
                .transpose()?;
            let repository_id = body["repositoryId"]
                .as_i64()
                .or_else(|| group.as_ref().and_then(|g| g["repositoryId"].as_i64()));
            let project = body["projectId"]
                .as_str()
                .or_else(|| group.as_ref().and_then(|g| g["projectId"].as_str()));
            output(runtime::resolve(
                conn,
                &runtime::ResolveInput {
                    group_id: body["groupId"].as_str(),
                    agent_id: required(body, "agentId")?,
                    revision: body["revision"].as_i64(),
                    project_id: project,
                    repository_id,
                    repository_path: repository_id
                        .and_then(|id| repos.get(&id))
                        .map(|r| r.path.as_str()),
                    known_mcp_server_ids: Some(&mcps),
                    require_enabled: false,
                },
                &matrix,
            )?)
        }
        "agent.memory.list" => output(memory::list_memories(
            conn,
            required(body, "agentId")?,
            body["includeDeleted"].as_bool().unwrap_or(false),
        )?),
        "agent.memory.add" => output(memory::add_memory(conn, parse(body)?)?),
        "agent.memory.update" => output(memory::update_memory(conn, parse(body)?)?),
        "agent.memory.delete" => output(memory::delete_memory(conn, required(body, "memoryId")?)?),
        "agent.memory.clear" => output(memory::clear_memories(conn, required(body, "agentId")?)?),
        "agent.memory.revisions" => {
            output(memory::memory_revisions(conn, required(body, "memoryId")?)?)
        }
        "group.list" => output(groups::list_with_runtime(
            conn,
            repos,
            &runtime::load_matrix(conn)?,
            body["includeArchived"].as_bool().unwrap_or(false),
        )?),
        "group.get" => groups::get(conn, required(body, "groupId")?),
        "group.create" => groups::create(conn, parse(body)?),
        "group.update" => groups::update(conn, parse(body)?),
        "group.archive" => groups::archive(conn, required(body, "groupId")?),
        "group.pause" | "group.resume" => {
            groups::control(conn, required(body, "groupId")?, cmd == "group.pause")
        }
        "group.members.list" => {
            Ok(groups::get(conn, required(body, "groupId")?)?["members"].clone())
        }
        "group.members.add" | "group.members.remove" => groups::set_member(
            conn,
            required(body, "groupId")?,
            required(body, "agentId")?,
            cmd.ends_with("add"),
        ),
        "group.messages.list" => groups::history_page(
            conn,
            required(body, "groupId")?,
            body["after"].as_i64().unwrap_or(0),
            body["before"].as_i64(),
            body["limit"].as_i64().unwrap_or(50),
        ),
        "group.send" => groups::send(conn, parse(body)?, None, 0),
        "group.task.retry" | "group.task.cancel" => groups::retry_task(
            conn,
            required(body, "groupId")?,
            required(body, "taskId")?,
            cmd.ends_with("cancel"),
        ),
        "catalog.skills.paths.list" => {
            output(crate::skills::external_paths::list(conn).map_err(storage)?)
        }
        "catalog.skills.paths.add" => output(
            crate::skills::external_paths::insert(conn, required(body, "path")?)
                .map_err(storage)?,
        ),
        "catalog.skills.paths.remove" => {
            crate::skills::external_paths::delete(conn, required(body, "id")?).map_err(storage)?;
            Ok(json!({"removed":true}))
        }
        "catalog.mcp.list" => output(crate::mcp::storage::list(conn).map_err(storage)?),
        "catalog.mcp.get" => output(
            crate::mcp::storage::get_by_id(conn, required(body, "serverId")?).map_err(storage)?,
        ),
        "catalog.mcp.save" => {
            output(crate::mcp::storage::upsert(conn, &parse(body)?).map_err(storage)?)
        }
        "catalog.mcp.delete" => {
            crate::mcp::storage::delete(conn, required(body, "serverId")?).map_err(storage)?;
            Ok(json!({"deleted":true}))
        }
        _ => Err(CollabError::invalid("此命令需要管理服务的异步通道")),
    }
}
