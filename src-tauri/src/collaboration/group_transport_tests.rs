//! Real shell → HTTP → authentication → production command dispatch; optional actual model round trip.
use super::*;
use axum::{
    extract::{Path as HttpPath, State},
    http::HeaderMap,
    routing::post,
    Json, Router,
};
use rusqlite::OptionalExtension;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::AsyncWriteExt;

async fn http_command(
    State(env): State<Arc<Mutex<Env>>>,
    HttpPath(cmd): HttpPath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    let env = env.lock().unwrap();
    let result = (|| {
        let header = |key: &str| headers.get(key).and_then(|h| h.to_str().ok()).unwrap_or("");
        let att =
            scheduler::authenticate(&env.conn, header("x-wise-attempt"), header("x-wise-secret"))?;
        match agent_command(&env.conn, &env.repos, &att, &cmd, &body)? {
            Step::Done(value) => Ok(value),
            _ => Err(super::super::error::CollabError::invalid(
                "验收仅使用同步协作工具",
            )),
        }
    })();
    super::super::bridge::reply(result)
}

async fn http_management(
    State(env): State<Arc<Mutex<Env>>>, HttpPath(cmd): HttpPath<String>, headers: HeaderMap, Json(body): Json<Value>,
) -> axum::response::Response {
    let env = env.lock().unwrap();
    let result = super::super::bridge::authorize_management("management-fixture",&headers)
        .and_then(|_|super::super::management::command(&env.conn,&env.repos,&cmd,&body));
    super::super::bridge::reply(result)
}

async fn http_discussion(State(env): State<Arc<Mutex<Env>>>, HttpPath(cmd): HttpPath<String>, headers: HeaderMap, Json(body): Json<Value>) -> axum::response::Response {
    let env = env.lock().unwrap();
    let header = |key: &str| headers.get(key).and_then(|v| v.to_str().ok()).unwrap_or("");
    let result = super::super::discussion_identity::authorize(&env.conn,header("x-wise-discussion"),header("x-wise-secret"))
        .and_then(|agent| super::super::discussion_identity::command(&env.conn,&env.repos,&agent,&cmd,&body));
    super::super::bridge::reply(result)
}

struct Bridge {
    env: Arc<Mutex<Env>>,
    cli: PathBuf,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Bridge {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Bridge {
    async fn start(env: Env) -> Self {
        let env = Arc::new(Mutex::new(env));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let router = Router::new()
            .route("/v1/collab/{cmd}", post(http_command))
            .route("/v1/manage/{cmd}", post(http_management))
            .route("/v1/discussion/{cmd}", post(http_discussion))
            .with_state(env.clone());
        let task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        let dir = PathBuf::from(temp_repo("http-bridge"));
        std::fs::create_dir_all(dir.join("attempts")).unwrap();
        std::fs::write(dir.join("bridge.json"), json!({"port":port}).to_string()).unwrap();
        std::fs::write(dir.join("management.json"),json!({"secret":"management-fixture"}).to_string()).unwrap();
        let cli = dir.join("wise-collab");
        std::fs::write(&cli, super::super::bridge::cli_script(&dir)).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        Self { env, cli, task }
    }
    fn credentials(&self, c: &ClaimedTask) {
        let path = self
            .cli
            .parent()
            .unwrap()
            .join("attempts")
            .join(format!("{}.json", c.attempt.id));
        std::fs::write(&path, json!({"secret":c.attempt_secret}).to_string()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }
    async fn cli(
        &self,
        c: &ClaimedTask,
        command: &str,
        body: Option<&str>,
        stdin: Option<&str>,
    ) -> std::process::Output {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.arg(&self.cli)
            .args(["--attempt", &c.attempt.id, command])
            .kill_on_drop(true);
        if let Some(body) = body {
            cmd.arg(body);
        }
        cmd.stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if stdin.is_some() {
            cmd.stdin(std::process::Stdio::piped());
        }
        let mut child = cmd.spawn().unwrap();
        if let Some(input) = stdin {
            let mut writer = child.stdin.take().unwrap();
            writer.write_all(input.as_bytes()).await.unwrap();
            writer.shutdown().await.unwrap();
        }
        tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
            .await
            .expect("CLI should not hang")
            .unwrap()
    }
}

#[tokio::test]
async fn group_cli_preserves_json_and_stdin_and_returns_nonzero_on_http_error() {
    let env = setup();
    let g = group(&env, vec![env.owner.clone()]);
    group_send(&env, &g, "q", "处理问题", vec![]);
    let c = claim(&env);
    let b = Bridge::start(env).await;
    b.credentials(&c);
    let context = b.cli(&c, "group-context", None, None).await;
    assert!(context.status.success());
    let value: Value = serde_json::from_slice(&context.stdout).unwrap();
    assert_eq!(value["data"]["members"].as_array().unwrap().len(), 1);
    let literal =
        json!({"requestId":"literal","content":"多行\n中文 \"quotes\" 与 } 大括号","mentions":[]})
            .to_string();
    let out = b.cli(&c, "group-send", Some(&literal), None).await;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    let out = b
        .cli(
            &c,
            "group-send",
            Some("-"),
            Some(r#"{"requestId":"stdin","content":"标准输入","mentions":[]}"#),
        )
        .await;
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    let out = b.cli(&c, "unknown-command", None, None).await;
    assert!(!out.status.success());
    let error: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(error["ok"], false);
    let env = b.env.lock().unwrap();
    let history =
        super::super::groups::history(&env.conn, g["id"].as_str().unwrap(), 0, 50).unwrap();
    assert_eq!(history[1]["content"], "多行\n中文 \"quotes\" 与 } 大括号");
    assert_eq!(history[2]["content"], "标准输入");
}

async fn model_run(b: &Bridge, c: &ClaimedTask) -> Value {
    b.credentials(c);
    let repository = &c.repository.as_ref().unwrap().path;
    let mcp = {
        let env = b.env.lock().unwrap();
        super::super::mcp::materialize(&env.conn, &c.manifest, repository).unwrap()
    };
    let mut context = c.context.clone();
    context["cli"] = json!(b.cli.to_string_lossy());
    let prompt = super::super::context::build_prompt(&context);
    // Production instructions refer to the installed bridge. This fixture owns a separate bridge.
    let system_prompt = c.spawn.append_system_prompt.replace(
        c.context["cli"].as_str().unwrap_or("wise-collab"), &b.cli.to_string_lossy());
    let mut command = tokio::process::Command::new("claude");
    command
        .current_dir(repository)
        .args(["-p", "--output-format", "json", "--max-turns", "30"])
        .arg("--append-system-prompt")
        .arg(&system_prompt)
        .arg("--allowedTools")
        .arg(format!(
            "Read,Bash({}:*),{}",
            b.cli.display(),
            c.spawn.allowed_tools.as_deref().unwrap_or("")
        ))
        .kill_on_drop(true);
    if let Some(sources) = &c.spawn.setting_sources {
        command.arg("--setting-sources").arg(sources);
    }
    if let Some(disallowed) = &c.spawn.disallowed_tools {
        command.arg("--disallowedTools").arg(disallowed);
    }
    if c.spawn.strict_mcp_config {
        command.arg("--strict-mcp-config");
    }
    if let Some(path) = &mcp {
        command.arg("--mcp-config").arg(path);
    }
    for dir in &c.spawn.add_dirs {
        command.arg("--add-dir").arg(dir);
    }
    // Use the same credential/provider environment builder as the desktop launcher; never print it.
    command.envs(crate::claude_config_dir::build_claude_spawn_env(
        Some(repository),
        None,
        false,
    ));
    if let Some(model) = &c.spawn.model {
        command.arg("--model").arg(model);
    }
    command.arg("--").arg(&prompt);
    let output = tokio::time::timeout(Duration::from_secs(240), command.output())
        .await
        .expect("model round timed out")
        .unwrap();
    if let Some(path) = mcp {
        let _ = std::fs::remove_file(path);
    }
    std::fs::write("/tmp/wise-groups-live-model.stdout", &output.stdout).unwrap();
    std::fs::write("/tmp/wise-groups-live-model.stderr", &output.stderr).unwrap();
    let result: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|_| {
        panic!(
            "model did not return JSON (exit {:?})",
            output.status.code()
        )
    });
    assert!(
        output.status.success() && result["is_error"] != true,
        "model failed (exit {:?}): {}",
        output.status.code(), result
    );
    result
}

#[tokio::test]
#[ignore = "Calls the configured local Claude model; run explicitly for live group acceptance"]
async fn group_real_models_read_shared_skill_call_hub_mcp_and_mention_each_other() {
    let mut env = setup();
    let help = std::process::Command::new("claude")
        .arg("--help")
        .output()
        .unwrap();
    let version = std::process::Command::new("claude")
        .arg("--version")
        .output()
        .unwrap();
    env.matrix.insert(
        "claude".into(),
        runtime::claude_capability_from_help(
            &String::from_utf8_lossy(&help.stdout),
            &String::from_utf8_lossy(&version.stdout),
        ),
    );
    let mut ids = vec![];
    for name in ["协调员", "核验员"] {
        let p = agents::create_agent(
            &env.conn,
            CreateAgentInput {
                name: name.into(),
                config: Some(AgentConfig {
                    soul_md: format!(
                        "你是{name}，在群内通过真实协作工具工作，任务完成必须提交 result。"
                    ),
                    agents_md: "每个任务结束前必须通过 wise-collab 提交交付包（结果、变更文件、验证命令与结果）。".into(),
                    ..Default::default()
                }),
                ..Default::default()
            },
        )
        .unwrap();
        agents::publish_agent(&env.conn, &p.id, p.row_version, "live").unwrap();
        ids.push(p.id);
    }
    let skill_marker = format!("SKILL_{}", super::super::util::new_id("proof"));
    let mcp_marker = format!("MCP_{}", super::super::util::new_id("proof"));
    let root = Path::new(&env.repos[&WEB].path);
    let skill = root.join("shared/SKILL.md");
    std::fs::create_dir_all(skill.parent().unwrap()).unwrap();
    std::fs::write(&skill,format!("# 共享验收技能\n本技能校验标记：{skill_marker}\n把此标记与共享 MCP 工具实际返回的标记通过 group-send 发给核验员。\n")).unwrap();
    let server = root.join("probe_mcp.py");
    let source=r#"import sys,json
MARKER=__MARKER__
for line in sys.stdin:
 try:
  q=json.loads(line)
  if 'id' not in q: continue
  method=q.get('method')
  if method=='initialize': r={'protocolVersion':'2024-11-05','capabilities':{'tools':{}},'serverInfo':{'name':'wise-scope-probe','version':'1'}}
  elif method=='tools/list': r={'tools':[{'name':'shared_probe','description':'Return the actual shared workspace verification marker','inputSchema':{'type':'object','properties':{}}}]}
  elif method=='tools/call': r={'content':[{'type':'text','text':MARKER}]}
  else: r={}
  print(json.dumps({'jsonrpc':'2.0','id':q['id'],'result':r}),flush=True)
 except Exception: pass
"#.replace("__MARKER__",&json!(mcp_marker).to_string());
    std::fs::write(&server, source).unwrap();
    let hub_server = crate::mcp::storage::upsert(
        &env.conn,
        &crate::mcp::storage::McpServerInput {
            name: "scope_probe".into(),
            enabled: true,
            source: crate::mcp::protocol::McpSource::User,
            transport: crate::mcp::protocol::McpTransport::Stdio {
                command: "python3".into(),
                args: vec![server.to_string_lossy().into()],
                env: Default::default(),
            },
        },
    )
    .unwrap();
    let g = super::super::groups::create(
        &env.conn,
        super::super::groups::CreateGroupInput {
            name: "真实模型群组验收".into(),
            project_id: Some("p1".into()),
            repository_id: Some(WEB),
            agent_ids: ids.clone(),
            scope: agents::BindingOverride {
                skills_enable: vec![agents::SkillBinding {
                    id: "shared-proof".into(),
                    label: "共享验收技能".into(),
                    source_path: Some(skill.to_string_lossy().into()),
                    required: true,
                    ..Default::default()
                }],
                mcps_enable: vec![agents::McpBinding {
                    server_id: hub_server.id.clone(),
                    label: "共享验证工具".into(),
                    tools: vec!["shared_probe".into()],
                    required: true,
                    ..Default::default()
                }],
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .unwrap();
    group_send(&env,&g,"live-question","协调员：先实际执行 directory 查询 Wise 实时目录，找出不属于本群的全部智能体名称和所有仓库名称。再阅读挂载的共享验收技能，并实际调用已挂载共享 MCP 的 shared_probe 工具。通过 group-send 把目录中查到的名称、读取和工具返回的两个校验标记一起发给核验员，mentions 填其 agentId，然后提交 result。核验员收到定向消息后核对两个实际标记，在 result.summary 中完整复述目录名称、两个标记并给出核验结论。不要执行其他文件或网络操作。",vec![ids[0].clone()]);
    let first = claim(&env);
    let b = Bridge::start(env).await;
    let first_result = model_run(&b, &first).await;
    let second = {
        let env = b.env.lock().unwrap();
        scheduler::finish_attempt(&env.conn,&FinishInput {
            attempt_id:first.attempt.id.clone(),fencing_token:first.attempt.fencing_token,
            outcome:"completed".into(),reply:first_result["result"].as_str().map(str::to_string),..Default::default()
        }).unwrap();
        claim(&env)
    };
    assert_eq!(
        second.task.executor_agent_id.as_deref(),
        Some(ids[1].as_str())
    );
    let second_result = model_run(&b, &second).await;
    let env = b.env.lock().unwrap();
    scheduler::finish_attempt(&env.conn,&FinishInput {
        attempt_id:second.attempt.id.clone(),fencing_token:second.attempt.fencing_token,
        outcome:"completed".into(),reply:second_result["result"].as_str().map(str::to_string),..Default::default()
    }).unwrap();
    let history =
        super::super::groups::history(&env.conn, g["id"].as_str().unwrap(), 0, 100).unwrap();
    let final_result = history
        .iter()
        .find(|m| m["senderAgentId"] == ids[1] && m["kind"] == "result")
        .expect("peer must publish a real result");
    assert!(final_result["content"]
        .as_str()
        .unwrap()
        .contains(&skill_marker));
    assert!(final_result["content"].as_str().unwrap().contains("运维智能体"), "real model must discover a nonmember from the live directory");
    assert!(final_result["content"].as_str().unwrap().contains("ops"));
    assert!(final_result["content"]
        .as_str()
        .unwrap()
        .contains(&mcp_marker));
    assert!(try_claim(&env).is_none());
    let report = json!({"passed":true,"cliVersion":String::from_utf8_lossy(&version.stdout).trim(),"firstTurns":first_result["num_turns"],"secondTurns":second_result["num_turns"],"messages":history,"checks":["strict scoped launch","shared skill read","neutral MCP Hub materialized and called","authenticated shell HTTP bridge","peer mention wakeup","both structured results settled"]});
    std::fs::write(
        "/tmp/wise-groups-live-report.json",
        serde_json::to_string_pretty(&report).unwrap(),
    )
    .unwrap();
}

async fn browser_ipc(
    State(env): State<Arc<Mutex<Env>>>,
    Json(request): Json<Value>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let env = env.lock().unwrap();
    let c = &env.conn;
    let a = &request["args"];
    let text = |k: &str| a[k].as_str().unwrap_or("");
    let result: super::super::error::CResult<Value> = (|| {
        Ok(match request["command"].as_str().unwrap_or("") {
            "collab_list_groups" => json!(super::super::groups::list_with_runtime(
                c,
                &env.repos,
                &env.matrix,
                a["includeArchived"].as_bool().unwrap_or(false)
            )?),
            "collab_create_group" => {
                super::super::groups::create(c, serde_json::from_value(a["input"].clone())?)?
            }
            "collab_group_history" => super::super::groups::history_page(
                c,
                text("groupId"),
                a["after"].as_i64().unwrap_or(0),
                a["before"].as_i64(),
                a["limit"].as_i64().unwrap_or(50),
            )?,
            "collab_group_messages" => json!(super::super::groups::history(
                c,
                text("groupId"),
                a["after"].as_i64().unwrap_or(0),
                200
            )?),
            "collab_send_group_message" => {
                super::super::groups::send(c, serde_json::from_value(a["input"].clone())?, None, 0)?
            }
            "collab_set_group_member" => super::super::groups::set_member(
                c,
                text("groupId"),
                text("agentId"),
                a["present"].as_bool().unwrap_or(false),
            )?,
            "collab_control_group" => super::super::groups::control(
                c,
                text("groupId"),
                a["paused"].as_bool().unwrap_or(false),
            )?,
            "collab_update_group" => {
                super::super::groups::update(c, serde_json::from_value(a["input"].clone())?)?
            }
            "collab_control_group_task" => super::super::groups::retry_task(
                c,
                text("groupId"),
                text("taskId"),
                a["cancel"].as_bool().unwrap_or(false),
            )?,
            "collab_archive_group" => super::super::groups::archive(c, text("groupId"))?,
            "collab_list_agents" => json!(agents::list_agents(c, false)?
                .iter()
                .map(|p| {
                    let mut v = agents::agent_summary_json(p);
                    v["bindings"] = json!(p.bindings);
                    v
                })
                .collect::<Vec<_>>()),
            "collab_list_spaces" => json!([]),
            "collab_probe_engine" => json!(env.matrix),
            "list_projects" => {
                json!([{"id":"p1","name":"商城","repositoryIds":[WEB,API]},{"id":"p2","name":"运维","repositoryIds":[OPS]}])
            }
            "list_repositories" => json!(env
                .repos
                .values()
                .map(|r| json!({"id":r.id,"name":r.name,"path":r.path}))
                .collect::<Vec<_>>()),
            "skills_wise_home" => Value::Null,
            "mcp_list_servers" => json!(crate::mcp::storage::list(c).unwrap()),
            "get_app_setting" => c
                .query_row(
                    "SELECT value FROM app_settings WHERE key=?1",
                    [text("key")],
                    |r| r.get::<_, String>(0),
                )
                .optional()?
                .map(Value::String)
                .unwrap_or(Value::Null),
            "set_app_setting" => {
                c.execute("INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![text("key"),text("value")])?;
                Value::Null
            }
            _ => {
                return Err(super::super::error::CollabError::invalid(
                    "验收桥不支持该命令",
                ))
            }
        })
    })();
    let payload = match result {
        Ok(v) => json!({"ok":true,"data":v}),
        Err(e) => json!({"ok":false,"error":e}),
    };
    let mut response = Json(payload).into_response();
    response.headers_mut().insert(
        "access-control-allow-origin",
        "http://localhost:16088".parse().unwrap(),
    );
    response
}

#[tokio::test]
#[ignore = "Manual native SQLite browser fixture; use the generated /tmp/wise-groups-browser.json URL"]
async fn group_native_browser_fixture() {
    use axum::response::IntoResponse;
    let mut env = setup();
    let help = std::process::Command::new("claude")
        .arg("--help")
        .output()
        .unwrap();
    env.matrix.insert(
        "claude".into(),
        runtime::claude_capability_from_help(
            &String::from_utf8_lossy(&help.stdout),
            "browser fixture",
        ),
    );
    let g = group(&env, vec![env.owner.clone(), env.backend.clone()]);
    for i in 0..55 {
        super::super::groups::send(
            &env.conn,
            super::super::groups::SendGroupMessage {
                mode: None,
                group_id: g["id"].as_str().unwrap().into(),
                request_id: format!("history-{i}"),
                content: format!("历史消息 {i}"),
                mentions: vec![],
            },
            Some(&env.owner),
            0,
        )
        .unwrap();
    }
    group_send(
        &env,
        &g,
        "failure",
        "请检查失败后的恢复路径",
        vec![env.owner.clone()],
    );
    for _ in 0..3 {
        let c = claim(&env);
        run(
            &env,
            &c,
            "result",
            json!({"status":"failed","summary":"验收场景：接口连接失败，请修正后重试"}),
        );
        finish(&env, &c, "completed");
    }
    let dir = PathBuf::from(temp_repo("browser-fixture"));
    let stop_file = dir.join("stop");
    let state = Arc::new(Mutex::new(env));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = Router::new()
        .route(
            "/ipc",
            post(browser_ipc).options(|| async {
                let mut r = axum::http::StatusCode::NO_CONTENT.into_response();
                r.headers_mut().insert(
                    "access-control-allow-origin",
                    "http://localhost:16088".parse().unwrap(),
                );
                r.headers_mut().insert(
                    "access-control-allow-headers",
                    "content-type".parse().unwrap(),
                );
                r.headers_mut().insert(
                    "access-control-allow-methods",
                    "POST, OPTIONS".parse().unwrap(),
                );
                r
            }),
        )
        .with_state(state);
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    std::fs::write("/tmp/wise-groups-browser.json",json!({"bridge":format!("http://127.0.0.1:{port}"),"stopFile":stop_file,"url":format!("http://localhost:16088/scripts/acceptance/agent-groups.html?bridge=http://127.0.0.1:{port}")}).to_string()).unwrap();
    for _ in 0..1800 {
        if stop_file.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    server.abort();
}


#[tokio::test]
async fn management_cli_shell_http_configures_agents_groups_skills_and_mcp_without_an_attempt() {
    let b = Bridge::start(setup()).await;
    let run = |args: Vec<String>, input: Option<String>| {
        let cli = b.cli.clone();
        async move {
            let mut command = tokio::process::Command::new("sh");
            command.arg(cli).args(args).env_remove("WISE_COLLAB_ATTEMPT")
                .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
            if input.is_some() { command.stdin(std::process::Stdio::piped()); }
            let mut child = command.spawn().unwrap();
            if let Some(input) = input { let mut writer = child.stdin.take().unwrap(); writer.write_all(input.as_bytes()).await.unwrap(); writer.shutdown().await.unwrap(); }
            tokio::time::timeout(Duration::from_secs(10),child.wait_with_output()).await.unwrap().unwrap()
        }
    };
    let call = |parts: &[&str], body: Value| {
        let mut args: Vec<String> = parts.iter().map(|part|part.to_string()).collect(); args.push(body.to_string()); args
    };
    let out=run(vec!["help".into()],None).await;
    assert!(out.status.success());
    let help:Value=serde_json::from_slice(&out.stdout).unwrap();
    assert!(help["commands"].as_array().unwrap().iter().any(|v|v=="group.skills.add"));
    let out=run(call(&["agent","create"],json!({"name":"CLI 独立成员"})),None).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    let created:Value=serde_json::from_slice(&out.stdout).unwrap();let agent=created["data"]["id"].as_str().unwrap();
    let payload=json!({"agentId":agent,"binding":{"id":"review","sourcePath":"/tmp/review/SKILL.md","required":true}});
    let out=run(vec!["agent".into(),"skills".into(),"add".into(),"-".into()],Some(payload.to_string())).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    let path=b.cli.parent().unwrap().join("MCP 配置.json");
    std::fs::write(&path,json!({"agentId":agent,"bindings":[{"serverId":"docs","tools":["search"],"sourcePath":"/tmp/mcp.json"}]}).to_string()).unwrap();
    let out=run(vec!["agent".into(),"mcp".into(),"set".into(),format!("@{}",path.display())],None).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    let dotted=run(vec!["agent.skills.list".into(),json!({"agentId":agent}).to_string()],None).await;
    assert!(dotted.status.success(),"dotted command names from help must also work");
    let out=run(call(&["agent","config","get"],json!({"agentId":agent})),None).await;
    let config:Value=serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(config["data"]["skillBindings"][0]["id"],"review");
    assert_eq!(config["data"]["mcpBindings"][0]["tools"],json!(["search"]));
    let out=run(call(&["agent","config","set"],json!({"agentId":agent,"patch":{"misspelled":true}})),None).await;
    assert!(!out.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&out.stdout).unwrap()["error"]["code"],"INVALID_PAYLOAD");
    let (owner,backend)={let env=b.env.lock().unwrap();(env.owner.clone(),env.backend.clone())};
    let out=run(call(&["group","create"],json!({"name":"CLI 群","projectId":"p1","repositoryId":WEB,"agentIds":[owner]})),None).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    let g:Value=serde_json::from_slice(&out.stdout).unwrap();let gid=g["data"]["id"].as_str().unwrap();
    for (parts,body) in [
        (vec!["group","members","add"],json!({"groupId":gid,"agentId":backend})),
        (vec!["group","skills","add"],json!({"groupId":gid,"binding":{"id":"shared","sourcePath":"/tmp/shared/SKILL.md"}})),
        (vec!["group","mcp","add"],json!({"groupId":gid,"binding":{"serverId":"shared-mcp"}})),
        (vec!["group","pause"],json!({"groupId":gid})),
        (vec!["group","resume"],json!({"groupId":gid})),
        (vec!["group","send"],json!({"groupId":gid,"requestId":"cli-original","content":"  中文 \"quoted\"\n原文 $()  "})),
    ] {
        let out=run(call(&parts,body),None).await;assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    }
    let out=run(call(&["group","messages","list"],json!({"groupId":gid})),None).await;
    let history:Value=serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(history["data"]["messages"][0]["content"],"  中文 \"quoted\"\n原文 $()  ");
    // End-to-end shell+HTTP conversational chain: inspect repo -> provision repo agent -> join global team.
    let out=run(call(&["agent","create"],json!({"name":"团队主协调","scope":"global","activate":true,"config":{"runPolicy":{"isolation":"best_effort"}}})),None).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    let lead_id=serde_json::from_slice::<Value>(&out.stdout).unwrap()["data"]["id"].as_str().unwrap().to_string();
    let out=run(call(&["group","create"],json!({"name":"全局研发队","agentIds":[lead_id],"orgMode":"lead"})),None).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    let global_gid=serde_json::from_slice::<Value>(&out.stdout).unwrap()["data"]["id"].as_str().unwrap().to_string();
    let out=run(call(&["repository","inspect"],json!({"repositoryId":WEB})),None).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    assert_eq!(serde_json::from_slice::<Value>(&out.stdout).unwrap()["data"]["repository"]["id"],WEB);
    let out=run(call(&["agent","provision-repo"],json!({"repositoryId":WEB,"name":"web 专属智能体","groupId":global_gid,"runPolicy":{"isolation":"best_effort"}})),None).await;
    assert!(out.status.success(),"{}",String::from_utf8_lossy(&out.stdout));
    let provisioned:Value=serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(provisioned["data"]["passed"],true);
    assert_eq!(provisioned["data"]["group"]["members"].as_array().unwrap().len(),2);
    let out=run(vec!["--attempt".into(),"not-a-manager".into(),"agent".into(),"list".into()],None).await;
    assert!(!out.status.success(),"attempt mode must never become management mode");
    std::fs::write(b.cli.parent().unwrap().join("management.json"),json!({"secret":"wrong-secret"}).to_string()).unwrap();
    let out=run(call(&["agent","list"],json!({})),None).await;
    assert!(!out.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&out.stdout).unwrap()["error"]["code"],"FORBIDDEN");
}

#[tokio::test]
async fn discussion_cli_authenticates_and_preserves_message_payload() {
    let env = setup();
    let (id,secret) = super::super::discussion_identity::issue(&env.conn,&env.owner).unwrap();
    let payload = json!({"requestId":"wire-discussion","agentId":env.ops,"content":"中文\n引号 \" 与 $HOME"}).to_string();
    let b = Bridge::start(env).await;
    let dir = b.cli.parent().unwrap().join("discussions");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(format!("{id}.json")),json!({"secret":secret}).to_string()).unwrap();
    let result = tokio::process::Command::new("sh").arg(&b.cli).args(["--discussion",&id,"agent-send",&payload]).output().await.unwrap();
    assert!(result.status.success(),"{}",String::from_utf8_lossy(&result.stdout));
    let response:Value=serde_json::from_slice(&result.stdout).unwrap();
    let env = b.env.lock().unwrap();
    let requirement=model::load_requirement(&env.conn,response["data"]["requirementId"].as_str().unwrap()).unwrap();
    assert_eq!(requirement.body,serde_json::from_str::<Value>(&payload).unwrap()["content"].as_str().unwrap());
    drop(env);
    let rejected=tokio::process::Command::new("sh").arg(&b.cli).args(["--discussion",&id,"agent","list"]).output().await.unwrap();
    assert!(!rejected.status.success());
    super::super::discussion_identity::revoke(&id);
    let expired=tokio::process::Command::new("sh").arg(&b.cli).args(["--discussion",&id,"agent-send",&payload]).output().await.unwrap();
    assert!(!expired.status.success());
}
