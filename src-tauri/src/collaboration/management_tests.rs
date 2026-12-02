//! Real storage and runtime resolution behind the same management dispatcher used by the CLI.
use super::super::management;
use super::*;

fn manage(env: &Env, name: &str, body: Value) -> Value {
    management::command(&env.conn, &env.repos, name, &body)
        .unwrap_or_else(|e| panic!("{name}: {e:?}"))
}

#[test]
fn management_skill_and_mcp_changes_merge_validate_and_preserve_unrelated_configuration() {
    let env = setup();
    let id = &env.owner;
    let before = manage(&env, "agent.config.get", json!({"agentId":id}));
    let changed = manage(
        &env,
        "agent.config.set",
        json!({"agentId":id,"patch":{"model":"chosen-model","memoryPolicy":{"maxItems":37}}}),
    );
    assert_eq!(changed["draft"]["model"], "chosen-model");
    assert_eq!(changed["draft"]["soulMd"], before["soulMd"]);
    assert_eq!(
        changed["draft"]["memoryPolicy"]["enabled"],
        before["memoryPolicy"]["enabled"]
    );
    let expected = changed["rowVersion"].as_i64().unwrap();
    let skill = json!({"id":"review","label":"代码审查","sourcePath":"/tmp/review/SKILL.md","required":true,"repositoryIds":[WEB],"params":{"strict":true}});
    manage(
        &env,
        "agent.skills.add",
        json!({"agentId":id,"binding":skill,"expectedRowVersion":expected}),
    );
    manage(
        &env,
        "agent.mcp.add",
        json!({"agentId":id,"binding":{"serverId":"docs","tools":["search"],"required":false}}),
    );
    let skills = manage(&env, "agent.skills.list", json!({"agentId":id}));
    assert!(skills
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["params"]["strict"] == true));
    let config = manage(&env, "agent.config.get", json!({"agentId":id}));
    assert_eq!(config["model"], "chosen-model");
    assert_eq!(config["mcpBindings"][0]["tools"], json!(["search"]));
    let conflict = management::command(
        &env.conn,
        &env.repos,
        "agent.skills.set",
        &json!({"agentId":id,"expectedRowVersion":expected,"bindings":[]}),
    )
    .unwrap_err();
    assert_eq!(conflict.code, codes::REVISION_CONFLICT);
    let bad = management::command(
        &env.conn,
        &env.repos,
        "agent.config.set",
        &json!({"agentId":id,"patch":{"skilBindings":[]}}),
    );
    assert!(bad.is_err());
    let duplicate = management::command(
        &env.conn,
        &env.repos,
        "agent.skills.set",
        &json!({"agentId":id,"bindings":[skill,skill]}),
    );
    assert!(duplicate.is_err());
    assert_eq!(
        manage(&env, "agent.config.get", json!({"agentId":id})),
        config,
        "rejected writes must be atomic"
    );
    manage(
        &env,
        "agent.skills.remove",
        json!({"agentId":id,"id":"review"}),
    );
    manage(
        &env,
        "agent.mcp.remove",
        json!({"agentId":id,"serverId":"docs"}),
    );
    assert!(manage(&env, "agent.skills.list", json!({"agentId":id}))
        .as_array()
        .unwrap()
        .is_empty());
    assert!(manage(&env, "agent.mcp.list", json!({"agentId":id}))
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn management_group_overrides_support_inherited_skill_and_mcp_disable_and_reenable() {
    let env = setup();
    let g = group(&env, vec![env.owner.clone()]);
    let id = g["id"].as_str().unwrap();
    let patched = manage(
        &env,
        "group.config.set",
        json!({"groupId":id,"patch":{"agentsMd":"群规则","skillsDisable":["review"],"mcpsDisable":["docs"]}}),
    );
    manage(
        &env,
        "group.skills.add",
        json!({"groupId":id,"binding":{"id":"review","sourcePath":"/tmp/review/SKILL.md"}}),
    );
    manage(
        &env,
        "group.mcp.add",
        json!({"groupId":id,"binding":{"serverId":"docs","tools":["search"]}}),
    );
    let config = manage(&env, "group.config.get", json!({"groupId":id}));
    assert!(config["skillsDisable"].as_array().unwrap().is_empty());
    assert!(config["mcpsDisable"].as_array().unwrap().is_empty());
    assert_eq!(config["agentsMd"], "群规则");
    manage(
        &env,
        "group.skills.remove",
        json!({"groupId":id,"id":"review"}),
    );
    manage(
        &env,
        "group.mcp.remove",
        json!({"groupId":id,"serverId":"docs"}),
    );
    let config = manage(&env, "group.config.get", json!({"groupId":id}));
    assert_eq!(config["skillsDisable"], json!(["review"]));
    assert_eq!(config["mcpsDisable"], json!(["docs"]));
    assert!(management::command(&env.conn,&env.repos,"group.config.set",&json!({"groupId":id,"expectedRowVersion":patched["rowVersion"],"patch":{"agentsMd":"过期"}})).is_err());
    assert!(
        manage(&env, "group.get", json!({"groupId":id}))["scopeVersion"]
            .as_i64()
            .unwrap()
            > g["scopeVersion"].as_i64().unwrap()
    );
}

#[test]
fn management_catalog_and_group_lifecycle_use_existing_backend_paths() {
    let env = setup();
    let server = manage(
        &env,
        "catalog.mcp.save",
        json!({"name":"CLI 文档服务","transport":{"type":"stdio","command":"node","args":["/tmp/docs.mjs"]}}),
    );
    let updated = manage(
        &env,
        "catalog.mcp.save",
        json!({"name":"CLI 文档服务","enabled":false,"transport":{"type":"stdio","command":"node","args":["/tmp/docs.mjs"]}}),
    );
    assert_eq!(updated["id"], server["id"]);
    assert_eq!(
        manage(&env, "catalog.mcp.get", json!({"serverId":server["id"]}))["enabled"],
        false
    );
    manage(&env, "catalog.mcp.delete", json!({"serverId":server["id"]}));
    let p = manage(
        &env,
        "catalog.skills.paths.add",
        json!({"path":"/tmp/CLI skills"}),
    );
    assert!(manage(&env, "catalog.skills.paths.list", json!({}))
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["id"] == p["id"]));
    manage(&env, "catalog.skills.paths.remove", json!({"id":p["id"]}));
    let agent = manage(
        &env,
        "agent.create",
        json!({"name":"CLI成员","config":{"engineId":"codex","model":"model-test"}}),
    );
    assert_eq!(
        manage(&env, "agent.get", json!({"agentId":agent["id"]}))["profile"]["draft"]["model"],
        "model-test"
    );
    let g = group(&env, vec![env.owner.clone()]);
    let id = g["id"].clone();
    assert_eq!(
        manage(&env, "group.pause", json!({"groupId":id}))["status"],
        "paused"
    );
    assert_eq!(
        manage(&env, "group.resume", json!({"groupId":id}))["status"],
        "active"
    );
    manage(
        &env,
        "group.members.add",
        json!({"groupId":id,"agentId":env.backend}),
    );
    assert_eq!(
        manage(&env, "group.members.list", json!({"groupId":id}))
            .as_array()
            .unwrap()
            .len(),
        2
    );
    manage(
        &env,
        "group.members.remove",
        json!({"groupId":id,"agentId":env.backend}),
    );
    manage(
        &env,
        "group.send",
        json!({"groupId":id,"requestId":"cli-raw","content":"原文\n```text\n消息\n```"}),
    );
    assert_eq!(
        manage(&env, "group.messages.list", json!({"groupId":id}))["messages"][0]["content"],
        "原文\n```text\n消息\n```"
    );
    manage(&env, "group.archive", json!({"groupId":id}));
    assert!(manage(&env, "group.list", json!({"includeArchived":true}))
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g["id"] == id));
}

#[test]
fn management_auth_cannot_be_replaced_by_attempt_headers() {
    use axum::http::{HeaderMap, HeaderValue};
    let mut headers = HeaderMap::new();
    headers.insert("x-wise-attempt", HeaderValue::from_static("attempt"));
    headers.insert("x-wise-secret", HeaderValue::from_static("attempt-secret"));
    assert!(super::super::bridge::authorize_management("management-secret", &headers).is_err());
    headers.insert(
        "x-wise-management-secret",
        HeaderValue::from_static("wrong-secret"),
    );
    assert!(super::super::bridge::authorize_management("management-secret", &headers).is_err());
    headers.insert(
        "x-wise-management-secret",
        HeaderValue::from_static("management-secret"),
    );
    assert!(super::super::bridge::authorize_management("management-secret", &headers).is_ok());
}

#[test]
fn management_published_skill_mcp_and_model_reach_the_effective_runtime_manifest() {
    let env = setup();
    let id = &env.owner;
    let skill = std::path::Path::new(&env.repos[&WEB].path).join("review/SKILL.md");
    std::fs::create_dir_all(skill.parent().unwrap()).unwrap();
    std::fs::write(&skill, "# Review\nVerify the changes.").unwrap();
    let server = manage(
        &env,
        "catalog.mcp.save",
        json!({"name":"effective-docs","transport":{"type":"stdio","command":"node","args":["/tmp/docs.mjs"]}}),
    );
    manage(
        &env,
        "agent.config.set",
        json!({"agentId":id,"patch":{"model":"selected-model","runPolicy":{"isolation":"best_effort"}}}),
    );
    manage(
        &env,
        "agent.skills.add",
        json!({"agentId":id,"binding":{"id":"review","sourcePath":skill,"required":true}}),
    );
    manage(
        &env,
        "agent.mcp.add",
        json!({"agentId":id,"binding":{"serverId":server["id"],"tools":["search"]}}),
    );
    let rev = manage(&env, "agent.publish", json!({"agentId":id}));
    assert_eq!(rev["config"]["model"], "selected-model");
    let unverified = manage(
        &env,
        "agent.effective",
        json!({"agentId":id,"projectId":"p1","repositoryId":WEB}),
    );
    assert!(unverified["skills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["id"] == "review" && v["status"] == "active"));
    // best_effort supports an existing SKILL.md through its explicit source path.
    // Strict isolation still requires verified native mounting.
    manage(&env, "agent.config.set", json!({"agentId":id,"patch":{"runPolicy":{"isolation":"strict"}}}));
    manage(&env, "agent.publish", json!({"agentId":id}));
    let strict = manage(&env, "agent.effective", json!({"agentId":id,"projectId":"p1","repositoryId":WEB}));
    assert!(strict["skills"].as_array().unwrap().iter().any(|v| v["id"] == "review" && v["status"] == "blocked"));
    // Simulate a verified native skill mount; CLI must honor the same probe evidence as the UI.
    let mut matrix = runtime::load_matrix(&env.conn).unwrap();
    matrix.get_mut("claude").unwrap().skill_mount = runtime::VERIFIED.into();
    runtime::save_matrix(&env.conn, &matrix).unwrap();
    let manifest = manage(
        &env,
        "agent.effective",
        json!({"agentId":id,"projectId":"p1","repositoryId":WEB}),
    );
    assert!(manifest["skills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["id"] == "review" && v["status"] == "active"));
    assert!(manifest["mcps"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["serverId"] == server["id"] && v["status"] == "active"));
    let g = group(&env, vec![id.clone()]);
    manage(
        &env,
        "group.skills.remove",
        json!({"groupId":g["id"],"id":"review"}),
    );
    manage(
        &env,
        "group.mcp.remove",
        json!({"groupId":g["id"],"serverId":server["id"]}),
    );
    let manifest = manage(
        &env,
        "agent.effective",
        json!({"agentId":id,"groupId":g["id"]}),
    );
    assert!(!manifest["skills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["id"] == "review" && v["status"] == "active"));
    assert!(!manifest["mcps"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["serverId"] == server["id"] && v["status"] == "active"));
    // Only this test-created immutable revision directory is removed.
    if let Some(dir) = runtime::revision_dir(id, rev["revision"].as_i64().unwrap()) {
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[test]
fn cli_creates_global_agents_with_explicit_scope_and_optional_activation() {
    let env = setup();
    let draft_only = manage(
        &env,
        "agent.create",
        json!({"name":"交付官","description":"负责交付验收","scope":"global"}),
    );
    assert_eq!(draft_only["draft"]["scope"], "global");
    assert!(draft_only.get("activation").is_none(), "默认只写配置，不额外发布检查");

    let activated = manage(
        &env,
        "agent.create",
        json!({
            "name":"交付官·一步到位",
            "description":"负责交付验收",
            "scope":"global",
            "activate": true,
            "config":{"runPolicy":{"isolation":"best_effort"}},
        }),
    );
    assert_eq!(activated["draft"]["scope"], "global");
    assert_eq!(activated["activation"]["passed"], true);
    assert_eq!(activated["status"].as_str(), Some("enabled"));
    assert_eq!(activated["activeRevision"], activated["activation"]["revision"]);
    assert!(
        activated["activeRevision"].as_i64().unwrap() > draft_only["activeRevision"].as_i64().unwrap(),
        "activate 会额外发布一个版本"
    );

    let bad_scope = management::command(
        &env.conn,
        &env.repos,
        "agent.create",
        &json!({"name":"越界范围","scope":"team"}),
    )
    .unwrap_err();
    assert_eq!(bad_scope.code, codes::INVALID_PAYLOAD);

    // 仓库协作智能体没有绑定工作范围时，检查不通过：创建保留、不启用，并回传报告。
    let blocked = management::command(
        &env.conn,
        &env.repos,
        "agent.create",
        &json!({"name":"未绑仓库","scope":"repository","activate":true}),
    )
    .unwrap_err();
    assert_eq!(blocked.code, codes::INVALID_STATE);
    let details = blocked.details.expect("details 必须带检查报告");
    let agent_id = details["agentId"].as_str().expect("details.agentId");
    assert_eq!(details["passed"].as_bool(), Some(false));
    assert!(details["report"]["items"].as_array().is_some(), "报告应包含检查项");
    let profile = manage(&env, "agent.get", json!({"agentId": agent_id}));
    assert_ne!(profile["profile"]["status"].as_str(), Some("enabled"));
}

#[test]
fn management_repository_inspect_and_provision_repo_end_to_end_into_global_team() {
    let mut env = setup();
    let album_id: i64 = 99;
    let album_dir = std::env::temp_dir().join(format!("wise-collab-album-{}", super::super::util::new_id("r")));
    std::fs::create_dir_all(album_dir.join("src")).unwrap();
    std::fs::write(
        album_dir.join("package.json"),
        json!({
            "name": "album",
            "description": "Smart Photo Album App",
            "scripts": { "dev": "vite", "build": "vite build", "test": "bun test" },
            "dependencies": { "react": "^19.0.0", "vite": "^6.0.0" },
            "devDependencies": { "typescript": "^5.7.0" }
        })
        .to_string(),
    )
    .unwrap();
    std::fs::write(album_dir.join("bun.lock"), "").unwrap();
    std::fs::write(album_dir.join("README.md"), "# Album\n智能相册应用仓库。").unwrap();
    std::fs::write(album_dir.join("CLAUDE.md"), "# Album Rules\n使用 Bun 运行测试。").unwrap();
    env.repos.insert(
        album_id,
        super::super::RepoInfo {
            id: album_id,
            name: "album".into(),
            path: album_dir.to_string_lossy().into_owned(),
            role_tags: vec!["frontend".into()],
        },
    );

    // Create a global Bot + global Team (全流程研发团队, 全局空间, no repositoryId).
    let lead = manage(
        &env,
        "agent.create",
        json!({
            "name": "需求与架构搭档",
            "scope": "global",
            "activate": true,
            "config": { "runPolicy": { "isolation": "best_effort" } }
        }),
    );
    let team = manage(
        &env,
        "group.create",
        json!({
            "name": "全流程研发团队",
            "description": "端到端研发闭环",
            "agentIds": [lead["id"].as_str().unwrap()],
            "orgMode": "lead"
        }),
    );
    let team_id = team["id"].as_str().unwrap();
    assert!(team["repositoryId"].is_null());

    // 1. Inspect `album` by repositoryName.
    let inspected = manage(&env, "repository.inspect", json!({ "repositoryName": "album" }));
    assert_eq!(inspected["repository"]["id"], album_id);
    let stack: Vec<&str> = inspected["techStack"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(stack.contains(&"Bun"));
    assert!(stack.contains(&"React"));
    assert!(stack.contains(&"Vite"));
    assert!(stack.contains(&"TypeScript"));
    let cmds: Vec<&str> = inspected["recommendedCommands"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(cmds.contains(&"bun test"));
    assert!(cmds.contains(&"bun run build"));
    assert!(inspected["nativeDocs"]["README.md"].as_str().unwrap().contains("智能相册"));
    assert!(inspected["nativeDocs"]["CLAUDE.md"].as_str().unwrap().contains("Bun"));
    assert!(inspected["projects"].as_array().unwrap().is_empty());

    // 2. Provision repository agent for `album` and add directly to the global team `全流程研发团队`.
    let provisioned = manage(
        &env,
        "agent.provision-repo",
        json!({
            "repositoryName": "album",
            "groupId": team_id,
            "runPolicy": { "isolation": "best_effort" }
        }),
    );
    assert_eq!(provisioned["action"], "created");
    assert_eq!(provisioned["passed"], true);
    assert_eq!(provisioned["agent"]["status"], "enabled");
    assert_eq!(provisioned["agent"]["name"], "album 仓库智能体");
    assert_eq!(provisioned["binding"]["repositoryId"], album_id);
    assert_eq!(provisioned["binding"]["isDefault"], true);
    assert!(provisioned["agent"]["draft"]["agentsMd"]
        .as_str()
        .unwrap()
        .contains("bun test"));
    let members = provisioned["group"]["members"].as_array().unwrap();
    assert_eq!(members.len(), 2);
    let album_member = members
        .iter()
        .find(|m| m["agentId"] == provisioned["agent"]["id"])
        .expect("album agent must be added to global team");
    assert_eq!(album_member["boundRepositoryId"], album_id);

    // 3. Re-running `agent.provision-repo` is idempotent and updates in-place without duplicating team members.
    let updated = manage(
        &env,
        "agent.provision-repo",
        json!({
            "repositoryName": "album",
            "groupName": "全流程研发团队",
            "soulMd": "# 定制灵魂\n专注 album 智能相册前后端体验优化。",
            "agentsMd": "# 定制规范\n修改前先跑 bun test。",
            "runPolicy": { "isolation": "best_effort" }
        }),
    );
    assert_eq!(updated["action"], "updated");
    assert_eq!(updated["agent"]["id"], provisioned["agent"]["id"]);
    assert!(updated["agent"]["draft"]["soulMd"]
        .as_str()
        .unwrap()
        .contains("定制灵魂"));
    assert_eq!(updated["group"]["members"].as_array().unwrap().len(), 2);

    // 4. `agent.bind` without explicit `projectId` auto-resolves project for the repository.
    let extra = manage(
        &env,
        "agent.create",
        json!({ "name": "album QA 专员", "scope": "repository" }),
    );
    let auto_bound = manage(
        &env,
        "agent.bind",
        json!({
            "agentId": extra["id"],
            "repositoryId": album_id,
            "responsibility": "负责 album 回归验证"
        }),
    );
    assert_eq!(auto_bound["repositoryId"], album_id);
    assert_eq!(auto_bound["projectId"], provisioned["projectId"]);

    let _ = std::fs::remove_dir_all(&album_dir);
}
