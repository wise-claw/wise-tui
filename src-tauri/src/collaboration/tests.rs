//! 协作层 SQLite 集成测试：按设计文档 AC 走通派发、计划、调度、交付、修正、验收与迁移。

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::agents::{self, AgentConfig, BindAgentInput, CreateAgentInput};
use super::bridge::{agent_command, Step};
use super::error::codes;
use super::model;
use super::requirements::{self, ControlInput, DispatchIntentInput};
use super::runtime::{self, CapabilityMatrix};
use super::scheduler::{self, ClaimInput, ClaimedTask, FinishInput};
use super::verification::{self, HealthOutcome, PreparedRun, RunOutcome};
use super::{repo_directory, RepoDirectory, RepoInfo};

const WEB: i64 = 1;
const API: i64 = 2;
const OPS: i64 = 3;

struct Env {
    conn: Connection,
    repos: RepoDirectory,
    matrix: CapabilityMatrix,
    owner: String,
    backend: String,
    ops: String,
}

fn temp_repo(name: &str) -> String {
    let dir = std::env::temp_dir().join(format!("wise-collab-test-{}-{name}", super::util::new_id("r")));
    std::fs::create_dir_all(&dir).unwrap();
    dir.to_string_lossy().into_owned()
}

fn enabled_agent(conn: &Connection, name: &str, bindings: &[(&str, i64)], delegates: Vec<String>) -> String {
    let mut cfg = AgentConfig::default();
    cfg.run_policy.isolation = "best_effort".into();
    cfg.delegation_policy.allowed_executor_agent_ids = delegates;
    cfg.agents_md = format!("{name} 的工作规则");
    enabled_agent_with(conn, name, bindings, cfg)
}

fn enabled_agent_with(conn: &Connection, name: &str, bindings: &[(&str, i64)], cfg: AgentConfig) -> String {
    let p = agents::create_agent(
        conn,
        CreateAgentInput { name: name.into(), description: String::new(), avatar_color: None, assistant_id: None, default_owner_project_id: None, config: Some(cfg) },
    )
    .unwrap();
    for (project, repo) in bindings {
        agents::bind_agent(
            conn,
            BindAgentInput {
                agent_id: p.id.clone(),
                project_id: (*project).into(),
                repository_id: *repo,
                responsibility: format!("{name} 负责仓库 #{repo}"),
                role_tags: vec![],
                access_scope: Some("read_write".into()),
                override_cfg: None,
                is_default: true,
            },
        )
        .unwrap();
    }
    let p = agents::get_agent(conn, &p.id).unwrap();
    let rev = agents::publish_agent(conn, &p.id, p.row_version, "v1").unwrap();
    agents::record_check(conn, &p.id, &json!({ "passed": true, "revision": rev.revision }), true).unwrap();
    let p = agents::get_agent(conn, &p.id).unwrap();
    agents::set_agent_status(conn, &p.id, "enable", p.row_version).unwrap();
    p.id
}

fn setup() -> Env {
    let conn = crate::wise_db::open_migrated_test_connection();
    for (id, name) in [("p1", "商城"), ("p2", "运维")] {
        conn.execute("INSERT INTO projects (id, name, created_at, updated_at) VALUES (?1, ?2, 0, 0)", params![id, name]).unwrap();
    }
    for (project, repo, order) in [("p1", WEB, 0), ("p1", API, 1), ("p2", OPS, 0)] {
        conn.execute(
            "INSERT INTO project_repositories (project_id, repository_id, created_at, display_order) VALUES (?1, ?2, 0, ?3)",
            params![project, repo, order],
        )
        .unwrap();
    }
    let repos = repo_directory([
        RepoInfo { id: WEB, name: "web".into(), path: temp_repo("web"), role_tags: vec!["frontend".into()] },
        RepoInfo { id: API, name: "api".into(), path: temp_repo("api"), role_tags: vec!["backend".into()] },
        RepoInfo { id: OPS, name: "ops".into(), path: temp_repo("ops"), role_tags: vec!["ops".into()] },
    ]);
    let backend = enabled_agent(&conn, "后端智能体", &[("p1", API)], vec![]);
    let ops = enabled_agent(&conn, "运维智能体", &[("p2", OPS)], vec![]);
    let owner = enabled_agent(&conn, "商城主责", &[("p1", WEB)], vec![backend.clone(), ops.clone()]);
    let matrix = runtime::load_matrix(&conn).unwrap();
    Env { conn, repos, matrix, owner, backend, ops }
}

fn dispatch(env: &Env, request_id: &str, mode: &str, body: &str) -> requirements::DispatchResult {
    requirements::dispatch_to_agent(
        &env.conn,
        &DispatchIntentInput {
            request_id: request_id.into(),
            origin_session_id: Some("session-origin".into()),
            agent_id: env.owner.clone(),
            mode: mode.into(),
            project_context: Some("p1".into()),
            body: body.into(),
            ..Default::default()
        },
        &env.repos,
        &env.matrix,
    )
    .unwrap()
}

fn try_claim(env: &Env) -> Option<ClaimedTask> {
    scheduler::claim_next(
        &env.conn,
        &ClaimInput { lease_owner: "test".into(), global_limit: Some(4), requirement_id: None, task_id: None, known_mcp_server_ids: None },
        &env.repos,
        &env.matrix,
    )
    .unwrap()
    .claimed
}

fn claim(env: &Env) -> ClaimedTask {
    let c = try_claim(env).expect("a ready task should be claimed");
    let check = scheduler::confirm_launch(&env.conn, &c.attempt.id, c.attempt.fencing_token).unwrap();
    assert!(check.proceed, "launch should proceed: {:?}", check.reason);
    scheduler::bind_session(&env.conn, &c.attempt.id, c.attempt.fencing_token, &format!("session-{}", c.attempt.id)).unwrap();
    c
}

fn run(env: &Env, c: &ClaimedTask, name: &str, body: Value) -> Value {
    let att = model::load_attempt(&env.conn, &c.attempt.id).unwrap();
    match agent_command(&env.conn, &env.repos, &att, name, &body).unwrap() {
        Step::Done(v) => v,
        _ => panic!("{name} should complete synchronously"),
    }
}

fn run_err(env: &Env, c: &ClaimedTask, name: &str, body: Value) -> super::error::CollabError {
    let att = model::load_attempt(&env.conn, &c.attempt.id).unwrap();
    match agent_command(&env.conn, &env.repos, &att, name, &body) {
        Err(e) => e,
        Ok(_) => panic!("{name} should fail"),
    }
}

fn finish(env: &Env, c: &ClaimedTask, outcome: &str) -> model::AttemptRow {
    scheduler::finish_attempt(
        &env.conn,
        &FinishInput {
            attempt_id: c.attempt.id.clone(),
            fencing_token: c.attempt.fencing_token,
            outcome: outcome.into(),
            message: None,
            reply: None,
            duration_ms: Some(1_000),
            tokens: None,
        },
    )
    .unwrap()
}

fn succeed(env: &Env, c: &ClaimedTask) {
    run(env, c, "result", json!({ "status": "succeeded", "summary": "完成" }));
    finish(env, c, "completed");
}

fn record_evidence(env: &Env, c: &ClaimedTask, commit: &str, passed: bool) -> String {
    let now = super::util::now_ms();
    verification::record_run(
        &env.conn,
        &PreparedRun {
            requirement_id: c.requirement_id.clone(),
            task_id: c.task.id.clone(),
            attempt_id: Some(c.attempt.id.clone()),
            repository_id: c.task.repository_id,
            command: "bun test".into(),
            cwd: String::new(),
            timeout_ms: 1_000,
        },
        &RunOutcome {
            exit_code: Some(if passed { 0 } else { 1 }),
            output_tail: "ok".into(),
            head_commit: Some(commit.into()),
            dirty: false,
            timed_out: false,
            started_at: now,
            finished_at: now,
        },
    )
    .unwrap()
    .id
}

fn publish_api(env: &Env, c: &ClaimedTask, commit: &str, response_fields: Value) -> model::ArtifactVersionRow {
    let run_id = record_evidence(env, c, commit, true);
    let att = model::load_attempt(&env.conn, &c.attempt.id).unwrap();
    let body = json!({
        "name": "orders-api",
        "commitSha": commit,
        "contract": { "operations": [{ "id": "getOrder", "method": "GET", "path": "/orders/{id}", "response": response_fields }] },
        "endpoint": "http://127.0.0.1:18080",
        "healthUrl": "http://127.0.0.1:18080/health",
        "deployedCommit": commit,
        "testEvidenceRunIds": [run_id],
    });
    let Step::Validate { version_id, .. } = agent_command(&env.conn, &env.repos, &att, "artifact", &body).unwrap() else {
        panic!("formal artifact must go through validation");
    };
    let health = HealthOutcome {
        url: "http://127.0.0.1:18080/health".into(),
        ok: true,
        status: Some(200),
        reported_commit: Some(commit.into()),
        error: None,
        checked_at: super::util::now_ms(),
    };
    super::artifacts::apply_validation(&env.conn, &version_id, Some(&health)).unwrap()
}

fn task_by_key(env: &Env, requirement_id: &str, key: &str) -> model::TaskRow {
    model::active_task_by_key(&env.conn, requirement_id, key).unwrap().unwrap_or_else(|| panic!("task {key} missing"))
}

fn cross_repo_plan() -> Value {
    json!({
        "requestId": "plan-1",
        "summary": "订单详情：后端接口 + 前端页面",
        "tasks": [
            { "key": "BE-1", "title": "订单详情接口", "repositoryId": API, "kind": "implement", "role": "backend",
              "goal": "提供 GET /orders/{id}", "acceptance": ["返回订单状态"],
              "outputs": [{ "artifact": "orders-api", "kind": "api_contract" }],
              "verification": { "commands": ["bun test"] } },
            { "key": "FE-1", "title": "订单详情页", "repositoryId": WEB, "kind": "implement", "role": "frontend",
              "goal": "展示订单状态", "inputs": [{ "artifact": "orders-api", "operations": ["getOrder"] }],
              "verification": { "commands": ["bun test"] } }
        ],
        "dependencies": [{ "task": "FE-1", "producer": "BE-1", "gate": "artifact_ready", "artifact": "orders-api" }]
    })
}

fn plan_requirement(env: &Env, plan: Value) -> (String, ClaimedTask) {
    let d = dispatch(env, "req-1", "execute", "做订单详情页，前端展示后端返回的订单状态");
    let rid = d.requirement_id.clone().unwrap();
    let planner = claim(env);
    assert_eq!(planner.task.kind, "plan");
    assert_eq!(planner.spawn.disallowed_tools.as_deref(), Some(runtime::READ_ONLY_DISALLOWED_TOOLS));
    let out = run(env, &planner, "plan", plan);
    assert_eq!(out["state"], "active", "plan should activate: {out}");
    (rid, planner)
}

// AC-23 / AC-25 / AC-34：单仓库需求也走同一模型；执行模式创建需求 + 主责规划 → 仓库任务 → 验收完成。
#[test]
fn single_repository_requirement_runs_to_acceptance() {
    let env = setup();
    let plan = json!({
        "requestId": "plan-single",
        "summary": "只改前端",
        "tasks": [{ "key": "FE-1", "title": "按钮文案", "repositoryId": WEB, "kind": "implement", "goal": "改文案" }],
        "dependencies": []
    });
    let (rid, planner) = plan_requirement(&env, plan);
    succeed(&env, &planner);
    assert_eq!(model::load_task(&env.conn, &planner.task.id).unwrap().state, "succeeded");

    let fe = claim(&env);
    assert_eq!(fe.task.task_key, "FE-1");
    assert_eq!(fe.task.executor_agent_id.as_deref(), Some(env.owner.as_str()));
    assert!(fe.prompt.contains("wise-collab"));
    assert!(fe.spawn.append_system_prompt.contains("商城主责 的工作规则"));
    succeed(&env, &fe);

    let req = model::load_requirement(&env.conn, &rid).unwrap();
    assert_eq!(req.business_status, "verifying");
    let manifest = super::acceptance::current_manifest(&env.conn, &rid).unwrap().expect("acceptance manifest");
    let done = super::acceptance::accept(
        &env.conn,
        &super::acceptance::AcceptInput {
            request_id: "acc-1".into(),
            requirement_id: rid.clone(),
            manifest_revision: manifest.revision,
            manifest_hash: manifest.content_hash.clone(),
            expected_revision: None,
            note: "通过".into(),
            reject: false,
            reopen_task_ids: vec![],
        },
    )
    .unwrap();
    assert_eq!(done.state, "accepted");
    let done_req = model::load_requirement(&env.conn, &rid).unwrap();
    assert_eq!(done_req.business_status, "done");
    let sessions = model::requirement_sessions(&env.conn, &rid).unwrap();
    assert!(sessions.len() >= 3, "origin + execution sessions linked: {sessions:?}");

    // 继续已完成需求：重开为新 generation，保留已通过的验收清单作为历史，重新规划后产生新验收轮次。
    let reopened = requirements::revise_requirement(
        &env.conn,
        &requirements::ReviseInput {
            request_id: "revise-after-done".into(),
            requirement_id: rid.clone(),
            input: "按钮再加一个图标".into(),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(reopened.business_status, "open");
    assert_eq!(reopened.generation, done_req.generation + 1);
    assert_eq!(reopened.requirement_revision, done_req.requirement_revision + 1);
    let old = super::acceptance::current_manifest(&env.conn, &rid).unwrap().unwrap();
    assert_eq!(old.id, done.id);
    assert_eq!(old.state, "accepted", "previous acceptance evidence is preserved");
    let replanner = claim(&env);
    assert_eq!(replanner.task.kind, "plan", "reopened requirement is re-planned first");
}

// AC-04 / AC-05 / AC-06：串行依赖、交付校验、修正单、修复轮次、消费者复验、验收。
#[test]
fn cross_repository_delivery_change_and_retest() {
    let env = setup();
    let (rid, planner) = plan_requirement(&env, cross_repo_plan());
    succeed(&env, &planner);

    let fe_task = task_by_key(&env, &rid, "FE-1");
    assert_eq!(fe_task.state, "waiting_dependencies");
    let be_task = task_by_key(&env, &rid, "BE-1");
    assert_eq!(be_task.executor_agent_id.as_deref(), Some(env.backend.as_str()), "delegated to backend agent");
    assert_eq!(be_task.delegation_depth, 1);

    let be = claim(&env);
    assert_eq!(be.task.task_key, "BE-1");
    assert!(try_claim(&env).is_none(), "FE must wait for a valid delivery");

    // Evidence whose HEAD differs from the delivered commit is rejected.
    let stale_run = record_evidence(&env, &be, "0000000", true);
    let att = model::load_attempt(&env.conn, &be.attempt.id).unwrap();
    let Step::Validate { version_id, .. } = agent_command(
        &env.conn,
        &env.repos,
        &att,
        "artifact",
        &json!({ "name": "orders-api", "commitSha": "abc1234",
                 "contract": { "operations": [{ "id": "getOrder", "response": { "status": "string" } }] },
                 "endpoint": "http://127.0.0.1:18080", "healthUrl": "http://127.0.0.1:18080/health",
                 "deployedCommit": "abc1234", "testEvidenceRunIds": [stale_run] }),
    )
    .unwrap() else {
        panic!()
    };
    let invalid = super::artifacts::apply_validation(&env.conn, &version_id, None).unwrap();
    assert_eq!(invalid.validation_state, "invalid");
    assert_eq!(model::load_task(&env.conn, &fe_task.id).unwrap().state, "waiting_dependencies");

    let v1 = publish_api(&env, &be, "abc1234", json!({ "status": "string" }));
    assert_eq!(v1.validation_state, "valid");
    succeed(&env, &be);
    assert_eq!(model::load_task(&env.conn, &be_task.id).unwrap().state, "succeeded");
    assert_eq!(model::load_task(&env.conn, &fe_task.id).unwrap().state, "ready");

    let fe = claim(&env);
    assert!(fe.prompt.contains("orders-api"), "upstream delivery is in the context");
    let missing = run_err(&env, &fe, "change", json!({ "requestId": "chg-0", "category": "contract_violation", "artifact": "orders-api" }));
    assert_eq!(missing.code, codes::INVALID_CHANGE_PAYLOAD);
    let change = run(
        &env,
        &fe,
        "change",
        json!({
            "requestId": "chg-1", "category": "contract_violation", "summary": "缺少 statusText",
            "artifact": "orders-api", "consumedVersion": v1.version, "operation": "getOrder", "field": "statusText",
            "expected": { "statusText": "string" }, "actual": { "status": "PAID" },
            "reproduction": ["GET /orders/1"], "impact": "页面无法展示中文状态", "acceptance": ["返回 statusText"],
            "checkpoint": { "completed": ["页面骨架"], "todo": ["状态文案"], "resumeNotes": "等待接口补字段" }
        }),
    );
    assert_eq!(change["consumerParked"], true);
    let change_id = change["change"]["id"].as_str().unwrap().to_string();
    // Same problem again merges instead of creating a second repair.
    let dup = run(
        &env,
        &fe,
        "change",
        json!({
            "requestId": "chg-2", "category": "contract_violation", "summary": "缺少 statusText",
            "artifact": "orders-api", "consumedVersion": v1.version, "operation": "getOrder", "field": "statusText",
            "expected": { "statusText": "string" }, "actual": { "status": "PAID" },
            "reproduction": ["GET /orders/1"], "impact": "页面无法展示中文状态", "acceptance": ["返回 statusText"]
        }),
    );
    assert_eq!(dup["merged"], true);
    finish(&env, &fe, "stopped");
    assert_eq!(model::load_task(&env.conn, &fe_task.id).unwrap().state, "waiting_change");

    let repair = claim(&env);
    assert_eq!(repair.task.kind, "repair");
    assert_eq!(repair.task.repository_id, Some(API));
    let v2 = publish_api(&env, &repair, "def5678", json!({ "status": "string", "statusText": "string" }));
    assert_eq!(v2.validation_state, "valid");
    succeed(&env, &repair);
    let cr = model::load_change(&env.conn, &change_id).unwrap();
    assert_eq!(cr.state, "ready_for_retest");

    let retest = claim(&env);
    assert_eq!(retest.task.id, fe_task.id);
    assert_eq!(retest.task.next_action, "retest_then_continue");
    assert!(retest.prompt.contains(&cr.code));
    // A pass without Wise-run evidence is refused.
    let no_evidence = run_err(
        &env,
        &retest,
        "retest",
        json!({ "requestId": "rt-0", "changeRequestId": change_id, "round": cr.round, "version": v2.version, "passed": true }),
    );
    assert_ne!(no_evidence.code, "");
    let evidence = record_evidence(&env, &retest, "fe00001", true);
    let closed = run(
        &env,
        &retest,
        "retest",
        json!({ "requestId": "rt-1", "changeRequestId": change_id, "round": cr.round, "version": v2.version,
                "passed": true, "verificationRunIds": [evidence], "summary": "复验通过" }),
    );
    assert!(matches!(closed["state"].as_str(), Some("verified") | Some("closed")), "{closed}");
    succeed(&env, &retest);
    assert_eq!(model::load_task(&env.conn, &fe_task.id).unwrap().state, "succeeded");
    assert_eq!(model::load_requirement(&env.conn, &rid).unwrap().business_status, "verifying");

    let manifest = super::acceptance::current_manifest(&env.conn, &rid).unwrap().unwrap();
    let stale = super::acceptance::accept(
        &env.conn,
        &super::acceptance::AcceptInput {
            request_id: "acc-stale".into(),
            requirement_id: rid.clone(),
            manifest_revision: manifest.revision,
            manifest_hash: "not-the-hash".into(),
            ..Default::default()
        },
    )
    .unwrap_err();
    assert_eq!(stale.code, codes::STALE_ACCEPTANCE);
    let snapshot = requirements::snapshot(&env.conn, &rid).unwrap();
    assert!(snapshot["artifacts"].as_array().is_some_and(|a| a.len() >= 3));
    assert!(snapshot["changes"].as_array().is_some_and(|a| !a.is_empty()));

    let recent = model::list_recent_artifact_versions(&env.conn, None, 50).unwrap();
    let api_latest = recent.iter().find(|v| v.name == v2.name).expect("latest api artifact");
    assert_eq!(api_latest.version, v2.version, "only the newest version of each artifact");
    assert_eq!(recent.iter().filter(|v| v.artifact_id == api_latest.artifact_id).count(), 1);
    assert!(!model::list_recent_artifact_versions(&env.conn, Some(WEB), 50).unwrap().is_empty(), "consumer repo sees it");
    assert!(model::list_recent_artifact_versions(&env.conn, Some(999), 50).unwrap().is_empty());
    let changes = model::list_recent_changes(&env.conn, Some(WEB), 50).unwrap();
    assert!(changes.iter().any(|c| c.id == change_id));
    assert!(model::list_recent_changes(&env.conn, Some(999), 50).unwrap().is_empty());
}

// AC-10 / AC-28 / AC-32 / AC-34：同一 requestId 重放不重复创建；不同载荷复用 requestId 报错。
#[test]
fn dispatch_is_idempotent_by_request_id() {
    let env = setup();
    let a = dispatch(&env, "req-idem", "execute", "需求 A");
    let b = dispatch(&env, "req-idem", "execute", "需求 A");
    assert_eq!(a.requirement_id, b.requirement_id);
    assert!(b.replayed);
    let err = requirements::dispatch_to_agent(
        &env.conn,
        &DispatchIntentInput { request_id: "req-idem".into(), agent_id: env.owner.clone(), mode: "execute".into(), body: "需求 B".into(), ..Default::default() },
        &env.repos,
        &env.matrix,
    )
    .unwrap_err();
    assert_eq!(err.code, codes::REQUEST_ID_REUSED);
    let n: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_requirements", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);

    let discuss = dispatch(&env, "req-discuss", "discuss", "先聊聊方案");
    assert!(discuss.requirement_id.is_none(), "discuss mode never creates a requirement");
    assert!(discuss.discussion.is_some());
    let instructions = discuss.discussion.as_ref().unwrap()["spawn"]["appendSystemPrompt"].as_str().unwrap();
    assert!(instructions.contains("--discussion discussion"));
    assert!(instructions.contains(" directory"));
    let plan = dispatch(&env, "req-plan", "plan", "只出方案");
    let req = model::load_requirement(&env.conn, plan.requirement_id.as_deref().unwrap()).unwrap();
    assert!(req.plan_approval_required);
}

// AC-10：旧 fencing token 的写入被拒绝；租约过期标记失联且不重复派发。
#[test]
fn stale_fencing_and_lease_expiry() {
    let env = setup();
    dispatch(&env, "req-f", "execute", "需求");
    let planner = claim(&env);
    let err = scheduler::heartbeat(&env.conn, &planner.attempt.id, planner.attempt.fencing_token + 100).unwrap_err();
    assert_eq!(err.code, codes::STALE_ATTEMPT);
    env.conn.execute("UPDATE collab_attempts SET lease_expiry = 0 WHERE id = ?1", params![planner.attempt.id]).unwrap();
    let expired = scheduler::expire_leases(&env.conn).unwrap();
    assert_eq!(expired, vec![planner.attempt.id.clone()]);
    assert_eq!(model::load_attempt(&env.conn, &planner.attempt.id).unwrap().state, "lost");
    assert!(try_claim(&env).is_none(), "a lost attempt is reconciled, never re-dispatched blindly");
    let reconciled = scheduler::reconcile(
        &env.conn,
        &scheduler::ReconcileInput { dispatch_key: planner.attempt.dispatch_key.clone(), observed: "missing".into(), session_id: None },
    )
    .unwrap()
    .unwrap();
    assert_eq!(reconciled.state, "finished");
    let again = try_claim(&env).expect("task is ready again after reconciliation");
    assert_eq!(again.task.id, planner.task.id);
    assert!(again.attempt.fencing_token > planner.attempt.fencing_token);
}

// AC-14 / AC-36：暂停 / 继续 / 取消：停止在途尝试，取消释放任务。
#[test]
fn pause_resume_cancel() {
    let env = setup();
    let d = dispatch(&env, "req-c", "execute", "需求");
    let rid = d.requirement_id.unwrap();
    let planner = claim(&env);
    let ctl = |action: &str, rq: &str| requirements::control(&env.conn, &ControlInput { request_id: rq.into(), requirement_id: rid.clone(), action: action.into(), expected_revision: None });
    assert_eq!(ctl("pause", "c1").unwrap().control_status, "pausing");
    let ack = scheduler::heartbeat(&env.conn, &planner.attempt.id, planner.attempt.fencing_token).unwrap();
    assert!(ack.stop_requested);
    assert_eq!(ctl("resume", "c2").unwrap_err().code, codes::STOP_PENDING);
    finish(&env, &planner, "stopped");
    assert_eq!(model::load_requirement(&env.conn, &rid).unwrap().control_status, "paused");
    assert!(try_claim(&env).is_none());
    assert_eq!(ctl("resume", "c3").unwrap().control_status, "active");
    let resumed = claim(&env);
    assert_eq!(resumed.task.id, planner.task.id);
    ctl("cancel", "c4").unwrap();
    finish(&env, &resumed, "stopped");
    let req = model::load_requirement(&env.conn, &rid).unwrap();
    assert_eq!(req.control_status, "cancelled");
    assert!(model::list_tasks(&env.conn, &rid, true).unwrap().iter().all(|t| t.is_terminal()));
}

// AC-38：执行预算耗尽进入决策；追加预算后恢复。
#[test]
fn attempt_budget_opens_decision() {
    let env = setup();
    let plan = json!({ "requestId": "plan-b", "tasks": [{ "key": "FE-1", "title": "改页面", "repositoryId": WEB, "kind": "implement" }] });
    let (rid, planner) = plan_requirement(&env, plan);
    succeed(&env, &planner);
    for _ in 0..3 {
        let fe = claim(&env);
        run(&env, &fe, "result", json!({ "status": "failed", "summary": "编译失败", "failureReason": "tsc" }));
        finish(&env, &fe, "completed");
    }
    let task = task_by_key(&env, &rid, "FE-1");
    assert_eq!(task.state, "failed");
    let decision = model::list_decisions(&env.conn, &rid, true).unwrap().into_iter().find(|d| d.kind == "attempt_budget").expect("budget decision");
    super::decisions::resolve(
        &env.conn,
        &super::decisions::ResolveDecisionInput {
            decision_id: decision.id.clone(),
            expected_revision: decision.revision,
            option_id: "add_budget".into(),
            values: json!({ "extraBudget": 1 }),
            request_id: "dec-1".into(),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(task_by_key(&env, &rid, "FE-1").state, "ready");
}

// AC-17 / AC-29：计划只能落在授权仓库；扩展范围需确认；委派仅单层；DAG 不能成环。
#[test]
fn plan_scope_delegation_and_cycles() {
    let env = setup();
    let d = dispatch(&env, "req-s", "execute", "需求");
    let rid = d.requirement_id.unwrap();
    let planner = claim(&env);
    let unauthorized = run_err(
        &env,
        &planner,
        "plan",
        json!({ "requestId": "p-x", "tasks": [{ "key": "OPS-1", "title": "部署", "repositoryId": OPS, "kind": "env" }] }),
    );
    assert_eq!(unauthorized.code, codes::SCOPE_NOT_AUTHORIZED);
    let cycle = run_err(
        &env,
        &planner,
        "plan",
        json!({ "requestId": "p-cycle",
                "tasks": [{ "key": "A", "title": "A", "repositoryId": WEB }, { "key": "B", "title": "B", "repositoryId": API }],
                "dependencies": [{ "task": "A", "producer": "B", "gate": "task_succeeded" }, { "task": "B", "producer": "A", "gate": "task_succeeded" }] }),
    );
    assert_eq!(cycle.code, codes::INVALID_PLAN);
    let proposed = run(
        &env,
        &planner,
        "plan",
        json!({ "requestId": "p-scope", "tasks": [{ "key": "OPS-1", "title": "部署", "repositoryId": OPS, "kind": "env", "executorAgentId": env.ops }],
                "scopeRequests": [{ "repositoryId": OPS, "reason": "需要部署测试环境" }] }),
    );
    assert_eq!(proposed["state"], "proposed");
    let decision = model::load_decision(&env.conn, proposed["decisionId"].as_str().unwrap()).unwrap();
    assert_eq!(decision.kind, "scope_expansion");
    super::decisions::resolve(
        &env.conn,
        &super::decisions::ResolveDecisionInput {
            decision_id: decision.id.clone(),
            expected_revision: decision.revision,
            option_id: "approve".into(),
            request_id: "dec-s".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let req = model::load_requirement(&env.conn, &rid).unwrap();
    assert!(req.extra_scope.contains(&OPS));
    assert_eq!(task_by_key(&env, &rid, "OPS-1").executor_agent_id.as_deref(), Some(env.ops.as_str()));

    // A delegated executor cannot publish plans (single-level delegation).
    let delegated = requirements::create_requirement(
        &env.conn,
        &requirements::CreateRequirementInput { title: Some("x".into()), body: "x".into(), owner_agent_id: Some(env.backend.clone()), owner_project_id: Some("p1".into()), ..Default::default() },
    );
    assert!(delegated.is_ok());
}

// AC-16：V1 需求迁移：备份、保留 ID/状态/会话、open 暂停导入、可重入、标记旧项。
#[test]
fn legacy_v1_import_is_transactional_and_idempotent() {
    let env = setup();
    let v1 = json!({ "version": 1, "items": [
        { "id": "old-open", "title": "旧需求", "bodyMarkdown": "旧需求正文", "status": "open", "repositoryId": WEB.to_string(),
          "executionSessionIds": ["tab-1"], "createdAt": 10, "updatedAt": 20, "sortOrder": 5 },
        { "id": "old-verify", "title": "待验收", "bodyMarkdown": "x", "status": "verifying", "repositoryId": API.to_string() },
        { "id": "old-done", "title": "已完成", "bodyMarkdown": "y", "status": "done", "repositoryId": null }
    ]});
    env.conn.execute("INSERT INTO app_settings (key, value) VALUES (?1, ?2)", params![super::legacy::V1_KEY, v1.to_string()]).unwrap();
    let report = super::legacy::import_v1(&env.conn, &super::legacy::ImportInput::default(), &env.repos).unwrap();
    assert_eq!(report.imported.len(), 3);
    let open = model::load_requirement(&env.conn, "old-open").unwrap();
    assert_eq!(open.control_status, "paused");
    assert_eq!(open.legacy_id.as_deref(), Some("old-open"));
    assert_eq!(model::load_requirement(&env.conn, "old-verify").unwrap().business_status, "verifying");
    assert_eq!(model::load_requirement(&env.conn, "old-done").unwrap().business_status, "done");
    assert!(try_claim(&env).is_none(), "imported open items are paused and never auto-dispatched");
    let again = super::legacy::import_v1(&env.conn, &super::legacy::ImportInput::default(), &env.repos).unwrap();
    assert_eq!(again.imported.len(), 0);
    assert_eq!(again.skipped.len(), 3);
    let stored: String = env.conn.query_row("SELECT value FROM app_settings WHERE key = ?1", params![super::legacy::V1_KEY], |r| r.get(0)).unwrap();
    let stored: Value = serde_json::from_str(&stored).unwrap();
    assert!(stored["items"].as_array().unwrap().iter().all(|i| i.get("collaborationRequirementId").is_some()));
    let backup: i64 = env.conn.query_row("SELECT COUNT(*) FROM app_settings WHERE key = ?1", params![super::legacy::V1_BACKUP_KEY], |r| r.get(0)).unwrap();
    assert_eq!(backup, 1);
    assert!(model::requirement_sessions(&env.conn, "old-open").unwrap().iter().any(|s| s["sessionId"] == "tab-1"));
}

// AC-12：共享资源按授权读取；撤销后立即不可读；不能存凭据明文。
#[test]
fn resource_authorization_and_revocation() {
    let env = setup();
    use super::resources::{self, CreateResourceInput, Principal};
    let secret = resources::create_resource(
        &env.conn,
        &CreateResourceInput {
            owner_project_id: Some("p1".into()), owner_agent_id: None, kind: "doc".into(), title: "密钥".into(), maintainer: String::new(),
            visibility: "source".into(), space_id: None, repository_id: None, location: String::new(),
            content: "password=hunter2".into(), note: String::new(), source_ref: Value::Null, publisher: "user".into(),
        },
    );
    assert_eq!(secret.unwrap_err().code, codes::INVALID_PAYLOAD);
    let res = resources::create_resource(
        &env.conn,
        &CreateResourceInput {
            owner_project_id: Some("p1".into()), owner_agent_id: None, kind: "doc".into(), title: "订单状态字典".into(), maintainer: String::new(),
            visibility: "source".into(), space_id: None, repository_id: None, location: String::new(),
            content: "PAID=已支付 SHIPPED=已发货".into(), note: String::new(), source_ref: Value::Null, publisher: "user".into(),
        },
    )
    .unwrap();
    let outsider = Principal { project_ids: vec!["p2".into()], agent_id: None, task_id: None, is_user: false };
    assert_eq!(resources::read(&env.conn, &outsider, &res.id, None).unwrap_err().code, codes::FORBIDDEN);
    assert!(resources::search(&env.conn, &outsider, "订单状态", 10).unwrap().is_empty());
    let granted = resources::grant(&env.conn, &res.id, "project", "p2").unwrap();
    assert!(resources::read(&env.conn, &outsider, &res.id, None).is_ok());
    assert!(!resources::search(&env.conn, &outsider, "订单状态", 10).unwrap().is_empty());
    let grant_id: String = env.conn.query_row("SELECT id FROM collab_resource_grants WHERE resource_id = ?1", params![res.id], |r| r.get(0)).unwrap();
    let revoked = resources::revoke(&env.conn, &grant_id).unwrap();
    assert!(revoked.auth_version > granted.auth_version - 1);
    assert_eq!(resources::read(&env.conn, &outsider, &res.id, None).unwrap_err().code, codes::FORBIDDEN);
}

// AC-31 / AC-32：停用智能体停止新执行；严格隔离下引擎能力未验证则阻止执行。
#[test]
fn disabled_agent_and_strict_isolation_block_claims() {
    let env = setup();
    dispatch(&env, "req-d", "execute", "需求");
    let p = agents::get_agent(&env.conn, &env.owner).unwrap();
    agents::set_agent_status(&env.conn, &env.owner, "disable", p.row_version).unwrap();
    assert!(try_claim(&env).is_none());
    let rid: String = env.conn.query_row("SELECT id FROM collab_requirements LIMIT 1", [], |r| r.get(0)).unwrap();
    let explain = scheduler::explain_requirement(&env.conn, &rid).unwrap();
    assert!(serde_json::to_string(&explain).unwrap().contains("AGENT_DISABLED"));

    let mut cfg = AgentConfig::default();
    cfg.run_policy.isolation = "strict".into();
    let strict = agents::create_agent(&env.conn, CreateAgentInput { name: "严格".into(), description: String::new(), avatar_color: None, assistant_id: None, default_owner_project_id: None, config: Some(cfg) }).unwrap();
    let manifest = runtime::resolve(
        &env.conn,
        &runtime::ResolveInput { group_id: None, agent_id: &strict.id, revision: None, project_id: Some("p1"), repository_id: Some(WEB), repository_path: None, known_mcp_server_ids: None, require_enabled: false },
        &env.matrix,
    )
    .unwrap();
    assert!(manifest.blocked, "unverified isolation blocks strict agents");
}

// AC-18：需要用户处理的协作消息进入收件箱；渠道投递可 ack/失败重试，已读推进 UI 投递；outbox 定期压缩。
#[test]
fn channel_inbox_delivery_and_outbox_compaction() {
    let env = setup();
    let plan = json!({ "requestId": "plan-i", "tasks": [{ "key": "FE-1", "title": "改页面", "repositoryId": WEB, "kind": "implement" }] });
    let (rid, planner) = plan_requirement(&env, plan);
    succeed(&env, &planner);
    for _ in 0..3 {
        let fe = claim(&env);
        run(&env, &fe, "result", json!({ "status": "failed", "summary": "编译失败", "failureReason": "tsc" }));
        finish(&env, &fe, "completed");
    }
    let inbox = super::events::channel_inbox(&env.conn, None, 50, false).unwrap();
    assert!(!inbox.is_empty(), "budget exhaustion should notify the user");
    assert!(inbox.iter().all(|e| e.requirement_id == rid && !e.read));
    assert!(inbox.iter().any(|e| e.message.kind == "decision.required"));

    let due = super::events::due_outbox(&env.conn, "channel", 50).unwrap();
    assert_eq!(due.len(), inbox.len());
    super::events::ack_outbox(&env.conn, due[0].id, true, None).unwrap();
    super::events::ack_outbox(&env.conn, due[1].id, false, Some("webhook 502")).unwrap();
    let after = super::events::channel_inbox(&env.conn, None, 50, false).unwrap();
    let delivered_mid = due[0].message.as_ref().unwrap().id.clone();
    let failed_mid = due[1].message.as_ref().unwrap().id.clone();
    let channel_state = |mid: &str| {
        after
            .iter()
            .find(|e| e.message.id == mid)
            .unwrap()
            .message
            .deliveries
            .iter()
            .find(|d| d.target_kind == "channel")
            .unwrap()
            .state
            .clone()
    };
    assert_eq!(channel_state(&delivered_mid), "delivered");
    assert_eq!(channel_state(&failed_mid), "failed");
    let failed = after.iter().find(|e| e.message.id == failed_mid).unwrap();
    assert_eq!(failed.outbox_attempts, 1);
    assert_eq!(failed.outbox_error.as_deref(), Some("webhook 502"));
    assert!(super::events::due_outbox(&env.conn, "channel", 50).unwrap().iter().all(|d| d.id != due[1].id), "failed item backs off");

    assert_eq!(super::events::mark_inbox_read(&env.conn, &[delivered_mid.clone()]).unwrap(), 1);
    assert_eq!(super::events::mark_inbox_read(&env.conn, &[delivered_mid.clone()]).unwrap(), 0, "idempotent");
    let unread = super::events::channel_inbox(&env.conn, None, 50, true).unwrap();
    assert!(unread.iter().all(|e| e.message.id != delivered_mid));
    assert_eq!(unread.len(), inbox.len() - 1);

    let pending_ui: i64 = env
        .conn
        .query_row("SELECT COUNT(*) FROM collab_outbox WHERE channel = 'ui' AND state = 'pending'", [], |r| r.get(0))
        .unwrap();
    assert!(pending_ui > 0);
    env.conn.execute("UPDATE collab_outbox SET created_at = created_at - 3600000 WHERE channel IN ('ui', 'channel')", []).unwrap();
    super::events::compact_outbox(&env.conn).unwrap();
    let (ui_left, channel_left): (i64, i64) = env
        .conn
        .query_row(
            "SELECT SUM(channel = 'ui' AND state = 'pending'), SUM(channel = 'channel' AND state = 'pending') FROM collab_outbox",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(ui_left, 0);
    assert!(channel_left > 0, "channel rows are only finished by the pump");
}

fn try_claim_limit(env: &Env, limit: i64) -> Option<ClaimedTask> {
    scheduler::claim_next(
        &env.conn,
        &ClaimInput { lease_owner: "test".into(), global_limit: Some(limit), requirement_id: None, task_id: None, known_mcp_server_ids: None },
        &env.repos,
        &env.matrix,
    )
    .unwrap()
    .claimed
}

fn ctl(env: &Env, rid: &str, action: &str, rq: &str) -> super::error::CResult<model::RequirementRow> {
    requirements::control(&env.conn, &ControlInput { request_id: rq.into(), requirement_id: rid.into(), action: action.into(), expected_revision: None })
}

// AC-01 / AC-02：一条需求覆盖多个仓库任务，每个执行会话使用各自仓库目录；参与项目可见同一需求。
#[test]
fn multi_repository_tasks_use_their_own_directories() {
    let env = setup();
    let (rid, planner) = plan_requirement(&env, cross_repo_plan());
    assert_eq!(planner.repository.as_ref().unwrap().path, env.repos.get(&WEB).unwrap().path, "owner plans inside its bound repository");
    succeed(&env, &planner);
    let be = claim(&env);
    assert_eq!(be.repository.as_ref().unwrap().path, env.repos.get(&API).unwrap().path);
    assert!(be.spawn.append_system_prompt.contains("后端智能体 的工作规则"), "delegated executor runs with its own config");
    assert!(!be.spawn.append_system_prompt.contains("商城主责 的工作规则"));
    assert_eq!(model::load_requirement(&env.conn, &be.requirement_id).unwrap().owner_agent_id.as_deref(), Some(env.owner.as_str()), "ownership is kept");
    let v1 = publish_api(&env, &be, "abc1234", json!({ "status": "string" }));
    succeed(&env, &be);
    let fe = claim(&env);
    assert_eq!(fe.repository.as_ref().unwrap().path, env.repos.get(&WEB).unwrap().path);
    assert!(fe.prompt.contains(&format!("orders-api")) && fe.prompt.contains(&v1.version.to_string()), "consumer gets the pinned version");
    let n: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_requirements", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1, "one requirement, no per-repository copies");

    let other = requirements::create_requirement(
        &env.conn,
        &requirements::CreateRequirementInput {
            request_id: "two-projects".into(),
            body: "商城与运维共同完成".into(),
            owner_agent_id: Some(env.owner.clone()),
            owner_project_id: Some("p1".into()),
            participant_project_ids: vec!["p2".into()],
            ..Default::default()
        },
    )
    .unwrap();
    let visible_p2 = requirements::list_summaries(&env.conn, Some("p2"), true).unwrap();
    assert!(visible_p2.iter().any(|r| r["id"] == other.id.as_str()), "participant project sees the same requirement");
    let _ = rid;
}

// AC-35：运行中补充要求 → 影响清单；无关任务继续；受影响任务重做，旧结果不满足新版本。
#[test]
fn revision_during_execution_lists_impact_and_keeps_unrelated_tasks() {
    let env = setup();
    let (rid, planner) = plan_requirement(&env, cross_repo_plan());
    succeed(&env, &planner);
    let be = claim(&env);
    let old_fe = task_by_key(&env, &rid, "FE-1");

    let revised = requirements::revise_requirement(
        &env.conn,
        &requirements::ReviseInput { request_id: "rv-1".into(), requirement_id: rid.clone(), input: "页面还要展示下单时间".into(), ..Default::default() },
    )
    .unwrap();
    assert_eq!(revised.requirement_revision, 2);
    let ack = scheduler::heartbeat(&env.conn, &be.attempt.id, be.attempt.fencing_token).unwrap();
    assert!(!ack.stop_requested, "unrelated running work continues");

    let replanner = claim(&env);
    assert_eq!(replanner.task.kind, "plan");
    assert_eq!(replanner.task.next_action, "replan");
    let mut plan = cross_repo_plan();
    plan["requestId"] = json!("plan-2");
    plan["tasks"][1]["goal"] = json!("展示订单状态与下单时间");
    let out = run(&env, &replanner, "plan", plan);
    assert_eq!(out["state"], "active");
    let impacts = out["impacts"].as_array().unwrap();
    let action = |key: &str| impacts.iter().find(|i| i["taskKey"] == key).unwrap()["action"].as_str().unwrap().to_string();
    assert_eq!(action("BE-1"), "keep");
    assert_eq!(action("FE-1"), "redo");
    let new_fe = task_by_key(&env, &rid, "FE-1");
    assert_ne!(new_fe.id, old_fe.id, "the old FE task no longer satisfies the new revision");
    assert!(!model::load_task(&env.conn, &old_fe.id).unwrap().active);
    assert_eq!(task_by_key(&env, &rid, "BE-1").id, be.task.id, "BE keeps its task and progress");
    assert!(!super::plans::list_impacts(&env.conn, &rid).unwrap().is_empty(), "impact list is persisted for the UI");
}

// AC-36 / AC-14：取消与完成回调竞争；未停稳显示中间态并保留写锁；取消后不复活。
#[test]
fn cancel_races_with_completion_and_never_revives() {
    let env = setup();
    let plan = json!({ "requestId": "plan-c", "tasks": [{ "key": "FE-1", "title": "改页面", "repositoryId": WEB, "kind": "implement" }] });
    let (rid, planner) = plan_requirement(&env, plan);
    succeed(&env, &planner);
    let fe = claim(&env);
    assert_eq!(ctl(&env, &rid, "cancel", "x1").unwrap().control_status, "cancelling");
    let locks: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_workspace_locks WHERE attempt_id = ?1", params![fe.attempt.id], |r| r.get(0)).unwrap();
    assert_eq!(locks, 1, "write lock is held until the attempt actually stops");
    // The completion callback lands after the cancel request.
    run(&env, &fe, "result", json!({ "status": "succeeded", "summary": "已完成" }));
    finish(&env, &fe, "completed");
    let req = model::load_requirement(&env.conn, &rid).unwrap();
    assert_eq!(req.control_status, "cancelled");
    assert_ne!(req.business_status, "done", "a cancelled requirement is not completed by a late callback");
    assert!(try_claim(&env).is_none(), "nothing is dispatched after cancel");
    let locks: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_workspace_locks WHERE attempt_id = ?1", params![fe.attempt.id], |r| r.get(0)).unwrap();
    assert_eq!(locks, 0);
    assert!(requirements::revise_requirement(
        &env.conn,
        &requirements::ReviseInput { request_id: "rv-c".into(), requirement_id: rid.clone(), input: "再改".into(), ..Default::default() },
    )
    .is_err());
}

// AC-38：全局并发为 1 时排队等待槽位且无死锁；其他需求仍可执行；执行预算不因换会话重置。
#[test]
fn global_limit_queues_without_deadlock_and_budget_survives_sessions() {
    let env = setup();
    let a = dispatch(&env, "req-a", "execute", "需求 A");
    let b = dispatch(&env, "req-b", "execute", "需求 B");
    let first = try_claim_limit(&env, 1).expect("one slot");
    assert!(try_claim_limit(&env, 1).is_none(), "second requirement waits for the slot");
    let check = scheduler::confirm_launch(&env.conn, &first.attempt.id, first.attempt.fencing_token).unwrap();
    assert!(check.proceed);
    finish(&env, &first, "stopped");
    let second = try_claim_limit(&env, 1).expect("slot released");
    let rids = [a.requirement_id.clone().unwrap(), b.requirement_id.clone().unwrap()];
    assert!(rids.contains(&first.requirement_id) && rids.contains(&second.requirement_id));
    scheduler::confirm_launch(&env.conn, &second.attempt.id, second.attempt.fencing_token).unwrap();
    finish(&env, &second, "stopped");
    for (i, r) in rids.iter().enumerate() {
        ctl(&env, r, "cancel", &format!("cancel-{i}")).unwrap();
    }

    let plan = json!({ "requestId": "plan-g", "tasks": [{ "key": "FE-1", "title": "改页面", "repositoryId": WEB, "kind": "implement" }] });
    let d = dispatch(&env, "req-g", "execute", "预算需求");
    let rid = d.requirement_id.unwrap();
    let planner = claim(&env);
    assert_eq!(planner.requirement_id, rid);
    run(&env, &planner, "plan", plan);
    succeed(&env, &planner);
    let mut sessions = Vec::new();
    while let Some(c) = try_claim(&env) {
        assert!(sessions.len() < 5, "budget must stop retries");
        assert_eq!(c.requirement_id, rid);
        scheduler::confirm_launch(&env.conn, &c.attempt.id, c.attempt.fencing_token).unwrap();
        let session = format!("fresh-session-{}", sessions.len());
        scheduler::bind_session(&env.conn, &c.attempt.id, c.attempt.fencing_token, &session).unwrap();
        sessions.push(session);
        finish(&env, &c, "error");
    }
    assert_eq!(sessions.len(), 3, "attempt budget counts across different sessions");
    assert_eq!(task_by_key(&env, &rid, "FE-1").state, "failed");
}

// AC-39：更换主责保留历史身份与检查点，新主责使用自己的配置，私有配置不串用。
#[test]
fn owner_transfer_keeps_history_and_uses_new_config() {
    let env = setup();
    let (rid, planner) = plan_requirement(&env, cross_repo_plan());
    succeed(&env, &planner);
    let new_owner = enabled_agent(&env.conn, "新主责", &[("p1", WEB)], vec![env.backend.clone()]);
    let moved = requirements::transfer_owner(
        &env.conn,
        &requirements::TransferOwnerInput { request_id: "tr-1".into(), requirement_id: rid.clone(), target_agent_id: new_owner.clone(), ..Default::default() },
    )
    .unwrap();
    assert_eq!(moved.owner_agent_id.as_deref(), Some(new_owner.as_str()));
    let old_planner = model::load_task(&env.conn, &planner.task.id).unwrap();
    assert_eq!(old_planner.executor_agent_id.as_deref(), Some(env.owner.as_str()), "history keeps the previous owner identity");
    assert_eq!(old_planner.state, "succeeded");
    let takeover = loop {
        let c = claim(&env);
        if c.task.kind == "plan" {
            break c;
        }
        finish(&env, &c, "stopped");
    };
    assert_eq!(takeover.task.executor_agent_id.as_deref(), Some(new_owner.as_str()));
    assert!(takeover.spawn.append_system_prompt.contains("新主责 的工作规则"));
    assert!(!takeover.spawn.append_system_prompt.contains("商城主责 的工作规则"), "private config is not carried over");
    let events = super::events::events_since(&env.conn, &rid, 0).unwrap();
    assert!(events.iter().any(|e| e["type"] == "requirement.owner_transferred"));
}

fn claim_task(env: &Env, task_id: &str) -> ClaimedTask {
    let c = scheduler::claim_next(
        &env.conn,
        &ClaimInput { lease_owner: "test".into(), global_limit: Some(8), requirement_id: None, task_id: Some(task_id.into()), known_mcp_server_ids: None },
        &env.repos,
        &env.matrix,
    )
    .unwrap()
    .claimed
    .unwrap_or_else(|| panic!("task {task_id} should be claimable"));
    assert!(scheduler::confirm_launch(&env.conn, &c.attempt.id, c.attempt.fencing_token).unwrap().proceed);
    scheduler::bind_session(&env.conn, &c.attempt.id, c.attempt.fencing_token, &format!("session-{}", c.attempt.id)).unwrap();
    c
}

fn two_consumer_plan() -> Value {
    let mut plan = cross_repo_plan();
    plan["requestId"] = json!("plan-2c");
    plan["tasks"].as_array_mut().unwrap().push(json!({
        "key": "FE-2", "title": "订单列表页", "repositoryId": WEB, "kind": "implement", "role": "frontend",
        "goal": "列表展示订单状态", "inputs": [{ "artifact": "orders-api", "operations": ["getOrder"] }],
        "verification": { "commands": ["bun test"] }
    }));
    plan["dependencies"].as_array_mut().unwrap().push(json!({ "task": "FE-2", "producer": "BE-1", "gate": "artifact_ready", "artifact": "orders-api" }));
    plan
}

fn missing_field_change(rq: &str, version: i64, field: &str) -> Value {
    json!({
        "requestId": rq, "category": "contract_violation", "summary": format!("缺少 {field}"),
        "artifact": "orders-api", "consumedVersion": version, "operation": "getOrder", "field": field,
        "expected": { field: "string" }, "actual": { "status": "PAID" },
        "reproduction": ["GET /orders/1"], "impact": "页面无法展示", "acceptance": [format!("返回 {field}")],
        "checkpoint": { "completed": ["页面骨架"], "todo": [field], "resumeNotes": "等待接口补字段" }
    })
}

/// Backend delivered v1; returns (rid, v1, FE-1 id, FE-2 id).
fn delivered_two_consumers(env: &Env) -> (String, model::ArtifactVersionRow, String, String) {
    let (rid, planner) = plan_requirement(env, two_consumer_plan());
    env.conn.execute("UPDATE collab_requirements SET repair_round_budget = 2 WHERE id = ?1", params![rid]).unwrap();
    succeed(env, &planner);
    let be = claim_task(env, &task_by_key(env, &rid, "BE-1").id);
    let v1 = publish_api(env, &be, "abc1234", json!({ "status": "string" }));
    succeed(env, &be);
    let fe1 = task_by_key(env, &rid, "FE-1").id;
    let fe2 = task_by_key(env, &rid, "FE-2").id;
    (rid, v1, fe1, fe2)
}

fn repair_round(env: &Env, change_id: &str, commit: &str, fields: Value) -> model::ArtifactVersionRow {
    let cr = model::load_change(&env.conn, change_id).unwrap();
    let repair = claim_task(env, cr.current_repair_task_id.as_deref().unwrap());
    assert_eq!(repair.task.kind, "repair");
    assert_eq!(repair.task.repair_round, Some(cr.round));
    let v = publish_api(env, &repair, commit, fields);
    succeed(env, &repair);
    assert_eq!(model::load_change(&env.conn, change_id).unwrap().state, "ready_for_retest");
    v
}

fn retest(env: &Env, c: &ClaimedTask, change_id: &str, version: i64, passed: bool, rq: &str) -> Value {
    let cr = model::load_change(&env.conn, change_id).unwrap();
    let run_id = record_evidence(env, c, "fe00001", passed);
    run(
        env,
        c,
        "retest",
        json!({ "requestId": rq, "changeRequestId": change_id, "round": cr.round, "version": version,
                "passed": passed, "verificationRunIds": [run_id], "summary": if passed { "通过" } else { "仍失败" } }),
    )
}

// AC-07 / AC-08：两个前端报告同一缺陷 → 合并且保留两个消费回执；复验失败增加轮次，到上限请求决策；全部通过才关闭。
#[test]
fn merged_consumers_rounds_and_repair_budget() {
    let env = setup();
    let (rid, v1, fe1, fe2) = delivered_two_consumers(&env);
    let a = claim_task(&env, &fe1);
    let first = run(&env, &a, "change", missing_field_change("c-a", v1.version, "statusText"));
    let change_id = first["change"]["id"].as_str().unwrap().to_string();
    finish(&env, &a, "stopped");
    let b = claim_task(&env, &fe2);
    let second = run(&env, &b, "change", missing_field_change("c-b", v1.version, "statusText"));
    assert_eq!(second["merged"], true);
    assert_eq!(second["change"]["id"], change_id.as_str());
    finish(&env, &b, "stopped");
    let cr = model::load_change(&env.conn, &change_id).unwrap();
    assert_eq!(cr.consumers.iter().filter(|c| c.round == 1).count(), 2, "both consumer receipts are kept");
    let repairs: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_tasks WHERE change_request_id = ?1 AND kind = 'repair'", params![change_id], |r| r.get(0)).unwrap();
    assert_eq!(repairs, 1, "one repair task for the merged problem");

    // Round 1: FE-1 passes, FE-2 fails → round 2 for everyone still involved.
    let v2 = repair_round(&env, &change_id, "def0002", json!({ "status": "string", "statusText": "number" }));
    let a = claim_task(&env, &fe1);
    let after_a = retest(&env, &a, &change_id, v2.version, true, "rt-a1");
    assert_eq!(after_a["state"], "ready_for_retest", "not closed until every consumer passes");
    succeed(&env, &a);
    let b = claim_task(&env, &fe2);
    let after_b = retest(&env, &b, &change_id, v2.version, false, "rt-b1");
    assert_eq!(after_b["round"], 2, "same change request, next round");
    assert_eq!(after_b["state"], "fixing");
    finish(&env, &b, "stopped");
    let t1 = model::load_task(&env.conn, &fe1).unwrap();
    assert_eq!(t1.state, "waiting_change", "a consumer that passed round 1 re-verifies the next candidate");

    // Round 2 fails again → budget (2) exhausted → decision instead of another automatic round.
    let v3 = repair_round(&env, &change_id, "def0003", json!({ "status": "string", "statusText": "number" }));
    let b = claim_task(&env, &fe2);
    let stale = run_err(
        &env,
        &b,
        "retest",
        json!({ "requestId": "rt-old", "changeRequestId": change_id, "round": 1, "version": v2.version, "passed": false }),
    );
    assert_eq!(stale.code, codes::STALE_ROUND, "an old round receipt cannot change the new round");
    let exhausted = retest(&env, &b, &change_id, v3.version, false, "rt-b2");
    assert_eq!(exhausted["state"], "needs_decision");
    assert_eq!(exhausted["round"], 2);
    finish(&env, &b, "stopped");
    let repairs: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_tasks WHERE change_request_id = ?1 AND kind = 'repair'", params![change_id], |r| r.get(0)).unwrap();
    assert_eq!(repairs, 2, "no third automatic round");
    let decision = model::list_decisions(&env.conn, &rid, true).unwrap().into_iter().find(|d| d.kind == "repair_budget").expect("repair budget decision");
    assert!(decision.task_ids.contains(&fe2));
    super::decisions::resolve(
        &env.conn,
        &super::decisions::ResolveDecisionInput {
            decision_id: decision.id.clone(),
            expected_revision: decision.revision,
            option_id: "add_budget".into(),
            values: json!({ "extraRounds": 1 }),
            request_id: "dec-rb".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let cr = model::load_change(&env.conn, &change_id).unwrap();
    assert_eq!((cr.round, cr.state.as_str()), (3, "fixing"));
    let v4 = repair_round(&env, &change_id, "def0004", json!({ "status": "string", "statusText": "string" }));
    let b = claim_task(&env, &fe2);
    let half = retest(&env, &b, &change_id, v4.version, true, "rt-b3");
    assert_eq!(half["state"], "ready_for_retest");
    succeed(&env, &b);
    let a = claim_task(&env, &fe1);
    let closed = retest(&env, &a, &change_id, v4.version, true, "rt-a3");
    assert!(matches!(closed["state"].as_str(), Some("closed") | Some("verified")), "{closed}");
    succeed(&env, &a);
    assert_eq!(model::load_requirement(&env.conn, &rid).unwrap().business_status, "verifying");
}

// AC-09：一个前端被两个问题阻塞，只解决一个时不恢复；另一无关任务可继续。
#[test]
fn consumer_blocked_by_two_changes_waits_for_both() {
    let env = setup();
    let (_rid, v1, fe1, fe2) = delivered_two_consumers(&env);
    let a = claim_task(&env, &fe1);
    let c1 = run(&env, &a, "change", missing_field_change("c-1", v1.version, "statusText"));
    let c2 = run(&env, &a, "change", missing_field_change("c-2", v1.version, "paidAt"));
    let (id1, id2) = (c1["change"]["id"].as_str().unwrap().to_string(), c2["change"]["id"].as_str().unwrap().to_string());
    assert_ne!(id1, id2, "different problems are different change requests");
    finish(&env, &a, "stopped");
    assert_eq!(model::load_task(&env.conn, &fe2).unwrap().state, "ready", "unrelated consumer keeps going");

    let _ = repair_round(&env, &id1, "def0101", json!({ "status": "string", "statusText": "string" }));
    assert_eq!(model::load_task(&env.conn, &fe1).unwrap().state, "waiting_change", "one fix is not enough");
    let _ = repair_round(&env, &id2, "def0102", json!({ "status": "string", "statusText": "string", "paidAt": "string" }));
    let t = model::load_task(&env.conn, &fe1).unwrap();
    assert_eq!((t.state.as_str(), t.next_action.as_str()), ("ready", "retest_then_continue"));
}

// AC-37：修复方拒绝需证据复核且不能单方面解锁消费者；环境故障不消耗修正轮次。
#[test]
fn rejection_needs_review_and_environment_keeps_rounds() {
    let env = setup();
    let (rid, v1, fe1, fe2) = delivered_two_consumers(&env);
    let a = claim_task(&env, &fe1);
    let c = run(&env, &a, "change", missing_field_change("c-r", v1.version, "statusText"));
    let change_id = c["change"]["id"].as_str().unwrap().to_string();
    finish(&env, &a, "stopped");
    let cr = model::load_change(&env.conn, &change_id).unwrap();
    let repair = claim_task(&env, cr.current_repair_task_id.as_deref().unwrap());
    let empty = super::changes::propose_rejection(
        &env.conn,
        &repair.attempt.id,
        repair.attempt.fencing_token,
        &super::changes::RejectionProposal { change_request_id: change_id.clone(), reason: " ".into(), evidence: json!({}) },
    );
    assert!(empty.is_err(), "rejection requires a reason and evidence");
    let d = super::changes::propose_rejection(
        &env.conn,
        &repair.attempt.id,
        repair.attempt.fencing_token,
        &super::changes::RejectionProposal { change_request_id: change_id.clone(), reason: "statusText 不在契约内".into(), evidence: json!({ "contract": "v1" }) },
    )
    .unwrap();
    assert_eq!(model::load_task(&env.conn, &fe1).unwrap().state, "waiting_change", "consumer stays blocked until reviewed");
    super::decisions::resolve(
        &env.conn,
        &super::decisions::ResolveDecisionInput { decision_id: d.id.clone(), expected_revision: d.revision, option_id: "confirm_reject".into(), request_id: "dec-rj".into(), ..Default::default() },
    )
    .unwrap();
    finish(&env, &repair, "stopped");
    assert_eq!(model::load_change(&env.conn, &change_id).unwrap().state, "rejected");
    assert_ne!(model::load_task(&env.conn, &fe1).unwrap().state, "waiting_change", "released only after the decision");
    let _ = rid;

    // Environment fault: a failing retest re-runs the env fix in the same round.
    let b = claim_task(&env, &fe2);
    let env_change = run(
        &env,
        &b,
        "change",
        json!({ "requestId": "c-env", "category": "environment", "summary": "测试环境数据库未启动",
                "environment": { "service": "postgres", "error": "ECONNREFUSED" },
                "reproduction": ["bun test"], "impact": "无法联调", "acceptance": ["数据库可连接"] }),
    );
    assert_eq!(env_change["consumerParked"], true);
    let env_id = env_change["change"]["id"].as_str().unwrap().to_string();
    finish(&env, &b, "stopped");
    for i in 0..3 {
        let cr = model::load_change(&env.conn, &env_id).unwrap();
        assert_eq!(cr.round, 1, "environment fixes never consume business repair rounds");
        let fix = claim_task(&env, cr.current_repair_task_id.as_deref().unwrap());
        assert_eq!(fix.task.kind, "env");
        succeed(&env, &fix);
        let b = claim_task(&env, &fe2);
        let rq = format!("rt-env-{i}");
        let run_id = record_evidence(&env, &b, "fe00002", false);
        let out = run(&env, &b, "retest", json!({ "requestId": rq, "changeRequestId": env_id, "round": 1, "passed": false, "verificationRunIds": [run_id] }));
        assert_eq!(out["round"], 1);
        assert_eq!(out["state"], "fixing");
        finish(&env, &b, "stopped");
    }
    assert!(model::list_decisions(&env.conn, &model::load_change(&env.conn, &env_id).unwrap().requirement_id, true)
        .unwrap()
        .iter()
        .all(|d| d.kind != "repair_budget"));
}

fn accept_current(env: &Env, rid: &str, rq: &str) -> super::error::CResult<super::acceptance::AcceptanceManifest> {
    let m = super::acceptance::refresh_manifest(&env.conn, rid).unwrap();
    super::acceptance::accept(
        &env.conn,
        &super::acceptance::AcceptInput { request_id: rq.into(), requirement_id: rid.into(), manifest_revision: m.revision, manifest_hash: m.content_hash, ..Default::default() },
    )
}

// AC-03：后端会话结束但未提供契约 → 前端不启动，展示缺失交付条件。
#[test]
fn producer_without_delivery_keeps_consumer_blocked() {
    let env = setup();
    let (rid, planner) = plan_requirement(&env, cross_repo_plan());
    succeed(&env, &planner);
    let be = claim(&env);
    run(&env, &be, "result", json!({ "status": "succeeded", "summary": "改完了" }));
    finish(&env, &be, "completed");
    let be_task = model::load_task(&env.conn, &be.task.id).unwrap();
    assert_ne!(be_task.state, "succeeded", "declared delivery missing ⇒ not a success");
    let fe = task_by_key(&env, &rid, "FE-1");
    assert_eq!(fe.state, "waiting_dependencies");
    let why = scheduler::explain_requirement(&env.conn, &rid).unwrap();
    let fe_why = why.iter().find(|t| t.task_key == "FE-1").unwrap();
    assert!(!fe_why.blockers.is_empty(), "UI can show the missing delivery condition");
    assert!(serde_json::to_string(&fe_why.blockers).unwrap().contains("orders-api"));
    while let Some(c) = try_claim(&env) {
        assert_ne!(c.task.task_key, "FE-1", "consumer never starts without a valid delivery");
        finish(&env, &c, "stopped");
        break;
    }
}

// AC-19：环境报告的 commit 与交付 commit 不一致 → 校验失败，不用过时环境伪造通过。
#[test]
fn deployed_commit_mismatch_fails_validation() {
    let env = setup();
    let (rid, planner) = plan_requirement(&env, cross_repo_plan());
    succeed(&env, &planner);
    let be = claim(&env);
    let run_id = record_evidence(&env, &be, "abc1234", true);
    let att = model::load_attempt(&env.conn, &be.attempt.id).unwrap();
    let body = |deployed: &str| {
        json!({ "name": "orders-api", "commitSha": "abc1234",
                "contract": { "operations": [{ "id": "getOrder", "method": "GET", "path": "/orders/{id}", "response": { "status": "string" } }] },
                "endpoint": "http://127.0.0.1:18080", "healthUrl": "http://127.0.0.1:18080/health",
                "deployedCommit": deployed, "testEvidenceRunIds": [run_id] })
    };
    let health = |reported: &str| HealthOutcome {
        url: "http://127.0.0.1:18080/health".into(),
        ok: true,
        status: Some(200),
        reported_commit: Some(reported.into()),
        error: None,
        checked_at: super::util::now_ms(),
    };
    let Step::Validate { version_id, .. } = agent_command(&env.conn, &env.repos, &att, "artifact", &body("abc1234")).unwrap() else { panic!() };
    let stale_env = super::artifacts::apply_validation(&env.conn, &version_id, Some(&health("9999999"))).unwrap();
    assert_eq!(stale_env.validation_state, "invalid");
    assert!(stale_env.invalid_reason.unwrap_or_default().contains("commit"));
    let Step::Validate { version_id, .. } = agent_command(&env.conn, &env.repos, &att, "artifact", &body("fffffff")).unwrap() else { panic!() };
    let wrong_deploy = super::artifacts::apply_validation(&env.conn, &version_id, Some(&health("fffffff"))).unwrap();
    assert_eq!(wrong_deploy.validation_state, "invalid", "declared deployment must match the delivered commit");
    assert_eq!(task_by_key(&env, &rid, "FE-1").state, "waiting_dependencies");

    // A valid version that later drifts is invalidated by the recheck.
    let ok = publish_api(&env, &be, "abc1234", json!({ "status": "string" }));
    assert_eq!(ok.validation_state, "valid");
    let drifted = super::artifacts::apply_recheck(&env.conn, &ok.id, &health("1234567")).unwrap();
    assert_eq!(drifted.validation_state, "invalidated");
}

// AC-20：新契约为破坏性变更 → 标记全部受影响消费者并创建复验；复验通过前不能验收。
#[test]
fn breaking_contract_marks_every_consumer_for_reverification() {
    let env = setup();
    let (rid, v1, fe1, fe2) = delivered_two_consumers(&env);
    let a = claim_task(&env, &fe1);
    record_evidence(&env, &a, "fe00001", true);
    succeed(&env, &a);
    let b = claim_task(&env, &fe2);
    let c = run(&env, &b, "change", missing_field_change("c-br", v1.version, "statusText"));
    let change_id = c["change"]["id"].as_str().unwrap().to_string();
    finish(&env, &b, "stopped");
    // The repair renames `status` → breaking for FE-1, which consumed v1.
    let v2 = repair_round(&env, &change_id, "def0201", json!({ "state": "string", "statusText": "string" }));
    assert_eq!(v2.compatibility, "breaking");
    assert!(!v2.changed_fields.as_array().map(Vec::is_empty).unwrap_or(true), "consumer impact lists changed fields");
    let reverify = model::list_tasks(&env.conn, &rid, true)
        .unwrap()
        .into_iter()
        .find(|t| t.task_key.starts_with("REVERIFY-FE-1"))
        .expect("FE-1 must re-verify the breaking version");
    assert_eq!(reverify.spec["reverifyOf"], fe1.as_str());
    let impact: String = env
        .conn
        .query_row(
            "SELECT impact FROM collab_artifact_consumers WHERE task_id = ?1 AND artifact_version_id = ?2",
            params![fe1, v1.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(impact, "reverify");
    let err = accept_current(&env, &rid, "acc-br").unwrap_err();
    assert!(err.message.contains("REVERIFY") || err.message.contains("未完成"), "{}", err.message);
}

// AC-15 / AC-40：各仓库完成但联合测试失败不能完成；无证据不能完成；陈旧验收被拒绝；验收口径变化有修订记录。
#[test]
fn acceptance_requires_current_manifest_and_passing_evidence() {
    let env = setup();
    let (rid, planner) = plan_requirement(&env, cross_repo_plan());
    succeed(&env, &planner);
    let be = claim(&env);
    publish_api(&env, &be, "abc1234", json!({ "status": "string" }));
    succeed(&env, &be);
    let fe = claim(&env);
    succeed(&env, &fe);
    assert_eq!(model::load_requirement(&env.conn, &rid).unwrap().business_status, "verifying");
    let no_evidence = accept_current(&env, &rid, "acc-0").unwrap_err();
    assert!(no_evidence.message.contains("FE-1 缺少 Wise 验证证据"), "{}", no_evidence.message);
    assert!(!super::acceptance::try_machine_accept(&env.conn, &rid).unwrap());

    // The cross-repository test is re-run and fails even though every repository said "done".
    let fe_task = task_by_key(&env, &rid, "FE-1");
    let now = super::util::now_ms();
    verification::record_run(
        &env.conn,
        &PreparedRun { requirement_id: rid.clone(), task_id: fe_task.id.clone(), attempt_id: None, repository_id: Some(WEB), command: "bun test e2e".into(), cwd: String::new(), timeout_ms: 1_000 },
        &RunOutcome { exit_code: Some(1), output_tail: "order page e2e failed".into(), head_commit: Some("fe00001".into()), dirty: false, timed_out: false, started_at: now, finished_at: now },
    )
    .unwrap();
    let failing = accept_current(&env, &rid, "acc-1").unwrap_err();
    assert!(failing.message.contains("最新验证运行未通过"), "{}", failing.message);
    assert_ne!(model::load_requirement(&env.conn, &rid).unwrap().business_status, "done");

    verification::record_run(
        &env.conn,
        &PreparedRun { requirement_id: rid.clone(), task_id: fe_task.id.clone(), attempt_id: None, repository_id: Some(WEB), command: "bun test e2e".into(), cwd: String::new(), timeout_ms: 1_000 },
        &RunOutcome { exit_code: Some(0), output_tail: "ok".into(), head_commit: Some("fe00002".into()), dirty: false, timed_out: false, started_at: now + 1, finished_at: now + 1 },
    )
    .unwrap();
    let page = super::acceptance::refresh_manifest(&env.conn, &rid).unwrap();
    // The acceptance criteria change while the page is open: an explicit revision, and the old page is stale.
    requirements::revise_requirement(
        &env.conn,
        &requirements::ReviseInput { request_id: "rv-acc".into(), requirement_id: rid.clone(), input: "验收口径：状态文案需中文".into(), ..Default::default() },
    )
    .unwrap();
    let revisions: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_requirement_revisions WHERE requirement_id = ?1", params![rid], |r| r.get(0)).unwrap();
    assert!(revisions >= 1, "acceptance changes are recorded as revisions");
    let stale = super::acceptance::accept(
        &env.conn,
        &super::acceptance::AcceptInput { request_id: "acc-2".into(), requirement_id: rid.clone(), manifest_revision: page.revision, manifest_hash: page.content_hash.clone(), ..Default::default() },
    )
    .unwrap_err();
    assert_eq!(stale.code, codes::STALE_ACCEPTANCE);
    assert_ne!(model::load_requirement(&env.conn, &rid).unwrap().business_status, "done");
}

// AC-17：责任不明或属于新增范围 → 进入决策，不自动派修复、不重复广播。
#[test]
fn unclear_ownership_goes_to_decision_without_broadcast() {
    let env = setup();
    let (rid, v1, fe1, fe2) = delivered_two_consumers(&env);
    let unclear = |rq: &str| {
        json!({ "requestId": rq, "category": "scope", "summary": "需要新增优惠券字段", "artifact": "orders-api",
                "consumedVersion": v1.version, "operation": "getOrder", "field": "coupon",
                "expected": { "coupon": "object" }, "actual": {}, "reproduction": ["GET /orders/1"],
                "impact": "无法展示优惠", "acceptance": ["展示优惠券"] })
    };
    let a = claim_task(&env, &fe1);
    let first = run(&env, &a, "change", unclear("s-1"));
    finish(&env, &a, "stopped");
    let b = claim_task(&env, &fe2);
    let second = run(&env, &b, "change", unclear("s-2"));
    finish(&env, &b, "stopped");
    assert_eq!(second["merged"], true, "same unclear problem is merged, not broadcast twice");
    let change_id = first["change"]["id"].as_str().unwrap();
    assert_eq!(model::load_change(&env.conn, change_id).unwrap().state, "needs_decision");
    let repairs: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_tasks WHERE requirement_id = ?1 AND kind IN ('repair', 'env')", params![rid], |r| r.get(0)).unwrap();
    assert_eq!(repairs, 0, "no automatic repair or scope expansion");
    let triage: Vec<_> = model::list_decisions(&env.conn, &rid, true).unwrap().into_iter().filter(|d| d.kind == "change_triage").collect();
    assert_eq!(triage.len(), 1);
}

// AC-18：修正任务已创建但通知失败 → 任务不丢失不重建；通知独立重试，状态可查询。
#[test]
fn notification_failure_does_not_lose_or_duplicate_tasks() {
    let env = setup();
    let (rid, v1, fe1, _fe2) = delivered_two_consumers(&env);
    let a = claim_task(&env, &fe1);
    let body = missing_field_change("n-1", v1.version, "statusText");
    let first = run(&env, &a, "change", body.clone());
    let change_id = first["change"]["id"].as_str().unwrap().to_string();
    let repair_id = model::load_change(&env.conn, &change_id).unwrap().current_repair_task_id.unwrap();
    let inbox = super::events::task_inbox(&env.conn, &repair_id).unwrap();
    let msg = inbox.iter().find(|m| m.kind == "change.requested").expect("repair task has a message");
    assert!(super::events::advance_delivery(&env.conn, &msg.id, "task", &repair_id, "failed", Some("session unreachable")).unwrap());
    let replay = run(&env, &a, "change", body);
    assert_eq!(replay["change"]["id"], change_id.as_str(), "replay returns the same change");
    let repairs: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_tasks WHERE requirement_id = ?1 AND kind = 'repair'", params![rid], |r| r.get(0)).unwrap();
    assert_eq!(repairs, 1, "task is neither lost nor re-created");
    assert_eq!(model::load_task(&env.conn, &repair_id).unwrap().state, "ready");
    let status = super::events::load_message(&env.conn, &msg.id).unwrap();
    assert!(serde_json::to_string(&status).unwrap().contains("failed"), "delivery status is queryable");
    // Channel notifications retry independently of the task.
    let due = super::events::due_outbox(&env.conn, "channel", 50).unwrap();
    let item = due.iter().find(|o| o.message.as_ref().is_some_and(|m| m.kind == "change.requested")).expect("channel notification queued");
    super::events::ack_outbox(&env.conn, item.id, false, Some("webhook 502")).unwrap();
    let (attempts, state): (i64, String) = env.conn.query_row("SELECT attempts, state FROM collab_outbox WHERE id = ?1", params![item.id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((attempts, state.as_str()), (1, "pending"));
    let repair = claim_task(&env, &repair_id);
    assert_eq!(repair.task.kind, "repair", "execution proceeds despite the failed notification");
}

fn best_effort(name: &str) -> AgentConfig {
    let mut cfg = AgentConfig::default();
    cfg.run_policy.isolation = "best_effort".into();
    cfg.agents_md = format!("{name} 的工作规则");
    cfg
}

fn dispatch_as(env: &Env, agent: &str, rq: &str, mode: &str, body: &str) -> requirements::DispatchResult {
    requirements::dispatch_to_agent(
        &env.conn,
        &DispatchIntentInput { request_id: rq.into(), agent_id: agent.into(), mode: mode.into(), project_context: Some("p1".into()), body: body.into(), ..Default::default() },
        &env.repos,
        &env.matrix,
    )
    .unwrap()
}

fn resolve_for(env: &Env, agent: &str, revision: Option<i64>, repo: i64) -> runtime::EffectiveConfigManifest {
    let path = env.repos.get(&repo).unwrap().path.clone();
    runtime::resolve(
        &env.conn,
        &runtime::ResolveInput { group_id: None, agent_id: agent, revision, project_id: Some("p1"), repository_id: Some(repo), repository_path: Some(&path), known_mcp_server_ids: None, require_enabled: false },
        &env.matrix,
    )
    .unwrap()
}

fn republish(env: &Env, agent: &str, edit: impl FnOnce(&mut AgentConfig)) -> agents::AgentRevision {
    let p = agents::get_agent(&env.conn, agent).unwrap();
    let mut draft = p.draft.clone();
    edit(&mut draft);
    let p = agents::update_agent(&env.conn, agents::UpdateAgentInput { agent_id: agent.into(), expected_row_version: p.row_version, draft: Some(draft), ..Default::default() }).unwrap();
    agents::publish_agent(&env.conn, agent, p.row_version, "update").unwrap()
}

// AC-11 / AC-12：B 引用 A 授权知识 V1，上下文可追溯来源；A 发布 V2 后运行中任务仍读 V1；撤销即时阻断。
#[test]
fn authorized_knowledge_is_pinned_for_running_tasks() {
    let env = setup();
    use super::resources::{self, CreateResourceInput};
    let res = resources::create_resource(
        &env.conn,
        &CreateResourceInput {
            owner_project_id: Some("p2".into()), owner_agent_id: None, kind: "knowledge".into(), title: "订单状态字典".into(), maintainer: String::new(),
            visibility: "source".into(), space_id: None, repository_id: None, location: String::new(),
            content: "V1：PAID=已支付".into(), note: String::new(), source_ref: Value::Null, publisher: "user".into(),
        },
    )
    .unwrap();
    resources::grant(&env.conn, &res.id, "project", "p1").unwrap();
    let mut cfg = best_effort("知识智能体");
    cfg.knowledge_refs = vec![agents::KnowledgeRef { resource_id: res.id.clone(), pinned_version: None, label: "字典".into() }];
    let agent = enabled_agent_with(&env.conn, "知识智能体", &[("p1", WEB)], cfg);
    dispatch_as(&env, &agent, "k-1", "execute", "按字典展示订单状态");
    let planner = claim(&env);
    let refs = planner.context["inputManifest"]["resources"].as_array().unwrap().clone();
    let pinned = refs.iter().find(|r| r["id"] == res.id.as_str()).expect("resource is traceable in the context manifest");
    assert_eq!((pinned["version"].as_i64(), pinned["source"].as_str()), (Some(1), Some("knowledge_ref")));
    assert!(planner.prompt.contains("V1：PAID=已支付"));

    resources::publish_version(&env.conn, &res.id, "V2：PAID=已付款", "改文案", "user", &Value::Null).unwrap();
    let read = run(&env, &planner, "resource", json!({ "id": res.id }));
    assert_eq!(read["version"]["version"], 1, "running attempt keeps V1");
    assert_eq!(run(&env, &planner, "resource", json!({ "id": res.id, "version": 2 }))["version"]["version"], 2, "explicit upgrade only");

    let grant_id: String = env.conn.query_row("SELECT id FROM collab_resource_grants WHERE resource_id = ?1", params![res.id], |r| r.get(0)).unwrap();
    resources::revoke(&env.conn, &grant_id).unwrap();
    assert_eq!(run_err(&env, &planner, "resource", json!({ "id": res.id })).code, codes::FORBIDDEN, "revocation blocks immediately");
}

// AC-13：原会话被关闭 → 新会话带需求、版本、检查点和失败用例继续。
#[test]
fn new_session_resumes_from_checkpoint_with_versions() {
    let env = setup();
    let (_rid, v1, fe1, _fe2) = delivered_two_consumers(&env);
    let a = claim_task(&env, &fe1);
    let c = run(&env, &a, "change", missing_field_change("cp-1", v1.version, "statusText"));
    let change_id = c["change"]["id"].as_str().unwrap().to_string();
    finish(&env, &a, "stopped");
    let v2 = repair_round(&env, &change_id, "def0301", json!({ "status": "string", "statusText": "string" }));
    let b = claim_task(&env, &fe1);
    assert_ne!(b.attempt.dispatch_key, a.attempt.dispatch_key, "a fresh attempt/session");
    assert!(b.attempt.fencing_token > a.attempt.fencing_token);
    assert_eq!(b.task.next_action, "retest_then_continue");
    assert!(b.context["checkpoint"].is_object(), "checkpoint travels with the task");
    assert!(b.prompt.contains("等待接口补字段"), "resume notes are in the prompt");
    let code = model::load_change(&env.conn, &change_id).unwrap().code;
    assert!(b.prompt.contains(&code), "failing case (change request) is in the prompt");
    assert!(b.context["upstream"].as_array().unwrap().iter().any(|u| u["version"] == v2.version), "new pinned version");
    assert!(b.context["requirement"]["id"].is_string());
}

// AC-24 / AC-25：只说目标时，主责基于绑定仓库与委派对象自主规划；已有接口满足时只建必要任务。
#[test]
fn planner_gets_repository_evidence_and_may_skip_backend() {
    let env = setup();
    dispatch(&env, "p-24", "execute", "实现订单优惠展示");
    let planner = claim(&env);
    let planning = &planner.context["planning"];
    let text = planning.to_string();
    assert!(text.contains("web") && text.contains("api"), "bound repositories are listed: {text}");
    assert!(text.contains("后端智能体"), "delegable specialists are listed");
    let out = run(&env, &planner, "plan", json!({ "requestId": "p-24-plan", "summary": "接口已有 coupon 字段，只改前端",
        "tasks": [{ "key": "FE-1", "title": "优惠展示", "repositoryId": WEB, "kind": "implement", "goal": "展示优惠" }] }));
    assert_eq!(out["state"], "active");
    let rid = planner.requirement_id.clone();
    let tasks: Vec<_> = model::list_tasks(&env.conn, &rid, true).unwrap().into_iter().filter(|t| t.kind != "plan").collect();
    assert_eq!(tasks.len(), 1, "binding a backend repository does not force a backend task");
}

// AC-28 / AC-34：同名对象按稳定 ID 路由；续办追加到指定需求；先规划模式等待开始执行。
#[test]
fn routing_by_stable_id_and_plan_mode_waits() {
    let env = setup();
    let twin_a = enabled_agent_with(&env.conn, "同名智能体", &[("p1", WEB)], best_effort("同名A"));
    let twin_b = enabled_agent_with(&env.conn, "同名智能体", &[("p1", WEB)], best_effort("同名B"));
    let a = dispatch_as(&env, &twin_a, "r-a", "execute", "需求一");
    let b = dispatch_as(&env, &twin_b, "r-b", "execute", "需求二");
    let (ra, rb) = (a.requirement_id.unwrap(), b.requirement_id.unwrap());
    assert_eq!(model::load_requirement(&env.conn, &ra).unwrap().owner_agent_id.as_deref(), Some(twin_a.as_str()));
    assert_eq!(model::load_requirement(&env.conn, &rb).unwrap().owner_agent_id.as_deref(), Some(twin_b.as_str()));
    let before_b = model::load_requirement(&env.conn, &rb).unwrap();
    let cont = requirements::dispatch_to_agent(
        &env.conn,
        &DispatchIntentInput { request_id: "r-a-2".into(), agent_id: twin_a.clone(), mode: "execute".into(), requirement_id: Some(ra.clone()), body: "补充：加排序".into(), ..Default::default() },
        &env.repos,
        &env.matrix,
    )
    .unwrap();
    assert_eq!(cont.requirement_id.as_deref(), Some(ra.as_str()), "continuing appends to the chosen requirement");
    assert_eq!(model::load_requirement(&env.conn, &ra).unwrap().requirement_revision, 2);
    assert_eq!(model::load_requirement(&env.conn, &rb).unwrap().revision, before_b.revision, "the other requirement is untouched");
    let n: i64 = env.conn.query_row("SELECT COUNT(*) FROM collab_requirements", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 2);

    for r in [&ra, &rb] {
        ctl(&env, r, "cancel", &format!("x-{r}")).unwrap();
    }
    while let Some(c) = try_claim(&env) {
        finish(&env, &c, "stopped");
    }
    let p = dispatch(&env, "r-plan", "plan", "先出方案");
    let rid = p.requirement_id.unwrap();
    let planner = claim(&env);
    assert_eq!(planner.requirement_id, rid);
    assert!(planner.spawn.read_only, "plan-first never edits business files");
    let out = run(&env, &planner, "plan", json!({ "requestId": "r-plan-1", "tasks": [{ "key": "FE-1", "title": "改页面", "repositoryId": WEB, "kind": "implement" }] }));
    assert_eq!(out["state"], "proposed", "waits for the user to start execution");
    succeed(&env, &planner);
    assert!(try_claim(&env).is_none(), "nothing executes before approval");
}

// AC-21 / AC-22 / AC-26：同引擎同仓库的两个智能体配置互不串用；多仓库绑定分仓库应用规则并保留仓库 AGENTS.md。
#[test]
fn agent_configs_are_isolated_and_repository_scoped() {
    let env = setup();
    let skill = |id: &str, repos: Vec<i64>| agents::SkillBinding { id: id.into(), label: id.into(), repository_ids: repos, ..Default::default() };
    let mut cx = best_effort("甲");
    cx.soul_md = "甲的人格".into();
    cx.skill_bindings = vec![skill("x-skill", vec![])];
    let mut cy = best_effort("乙");
    cy.soul_md = "乙的人格".into();
    cy.skill_bindings = vec![skill("y-skill", vec![])];
    let x = enabled_agent_with(&env.conn, "甲", &[("p1", WEB)], cx);
    let y = enabled_agent_with(&env.conn, "乙", &[("p1", WEB)], cy);
    let (mx, my) = (resolve_for(&env, &x, None, WEB), resolve_for(&env, &y, None, WEB));
    assert_eq!(mx.engine_id, my.engine_id);
    assert_ne!(mx.soul_hash, my.soul_hash);
    assert!(mx.skills.iter().any(|s| s.id == "x-skill") && !mx.skills.iter().any(|s| s.id == "y-skill"));
    assert!(my.skills.iter().any(|s| s.id == "y-skill") && !my.skills.iter().any(|s| s.id == "x-skill"));
    super::memory::add_memory(&env.conn, super::memory::AddMemoryInput { agent_id: x.clone(), scope: "agent".into(), content: "甲的私有经验".into(), trust: Some("user".into()), ..Default::default() }).unwrap();
    let ys = super::memory::retrieve_for_task(&env.conn, &super::memory::MemoryScope { agent_id: &y, ..Default::default() }, "经验", 10, true).unwrap();
    assert!(ys.is_empty(), "memories never cross agents");
    let hash_y = my.config_hash.clone();
    republish(&env, &x, |c| c.agents_md = "甲的新规则".into());
    assert_eq!(resolve_for(&env, &y, None, WEB).config_hash, hash_y, "editing one agent never changes the other");

    // One identity bound to two repositories with different rules.
    std::fs::write(std::path::Path::new(&env.repos.get(&WEB).unwrap().path).join("AGENTS.md"), "# web 仓库自带规则").unwrap();
    let mut cz = best_effort("全栈");
    cz.skill_bindings = vec![skill("lint", vec![]), skill("api-only", vec![API])];
    let z = enabled_agent_with(&env.conn, "全栈", &[("p1", WEB), ("p1", API)], cz);
    let web_binding = agents::list_bindings(&env.conn, &z, false).unwrap().into_iter().find(|b| b.repository_id == WEB).unwrap();
    env.conn
        .execute(
            "UPDATE repository_agent_bindings SET override_json = ?2 WHERE id = ?1",
            params![web_binding.id, json!({ "agentsMd": "web 专用：使用 pnpm", "skillsDisable": ["lint"] }).to_string()],
        )
        .unwrap();
    assert_eq!(agents::get_agent(&env.conn, &z).unwrap().bindings.len(), 2, "stable identity with two bindings");
    let (on_web, on_api) = (resolve_for(&env, &z, None, WEB), resolve_for(&env, &z, None, API));
    assert!(on_web.repository_override_applied && !on_api.repository_override_applied);
    let status = |m: &runtime::EffectiveConfigManifest, id: &str| m.skills.iter().find(|s| s.id == id).map(|s| (s.status.clone(), s.source.clone()));
    assert_eq!(status(&on_web, "lint"), Some(("disabled".into(), "repository".into())));
    assert_eq!(status(&on_api, "lint").map(|s| s.1), Some("base".into()));
    assert!(status(&on_web, "api-only").is_none() && status(&on_api, "api-only").is_some());
    assert!(on_web.repo_rules.iter().any(|r| r.path.ends_with("AGENTS.md")), "repository's own AGENTS.md is kept and shown as a source");
    assert!(on_api.repo_rules.is_empty());
}

// 保存立即生效；运行中的任务保留快照；兼容回退与能力撤销。
#[test]
fn agent_lifecycle_drafts_rollback_and_required_capabilities() {
    let env = setup();
    let d = dispatch(&env, "lc-1", "execute", "需求");
    let rid = d.requirement_id.unwrap();
    let p = agents::get_agent(&env.conn, &env.owner).unwrap();
    let original_revision = p.active_revision;
    let mut draft = p.draft.clone();
    draft.agents_md = "草稿规则".into();
    let updated = agents::update_agent(&env.conn, agents::UpdateAgentInput { agent_id: env.owner.clone(), expected_row_version: p.row_version, draft: Some(draft), ..Default::default() }).unwrap();
    assert!(updated.active_revision > original_revision);
    let planner = claim(&env);
    assert!(planner.spawn.append_system_prompt.contains("商城主责 的工作规则") && !planner.spawn.append_system_prompt.contains("草稿规则"), "drafts never affect runs");
    finish(&env, &planner, "stopped");
    let again = claim(&env);
    assert_eq!(again.requirement_id, rid);
    assert!(again.spawn.append_system_prompt.contains("商城主责 的工作规则"), "an in-flight requirement keeps its locked revision");
    finish(&env, &again, "stopped");
    let new_req = dispatch(&env, "lc-2", "execute", "新需求");
    assert_eq!(model::load_requirement(&env.conn, new_req.requirement_id.as_deref().unwrap()).unwrap().profile_revision, Some(updated.active_revision), "new work uses the saved configuration");
    let p = agents::get_agent(&env.conn, &env.owner).unwrap();
    let r3 = agents::rollback_agent(&env.conn, &env.owner, original_revision, p.row_version).unwrap();
    assert_eq!((r3.revision, r3.rollback_of), (updated.active_revision + 1, Some(original_revision)));
    assert_eq!(agents::get_agent(&env.conn, &env.owner).unwrap().revisions.len() as i64, r3.revision, "history is never rewritten");

    let missing = std::env::temp_dir().join("wise-collab-missing-skill").join("SKILL.md").to_string_lossy().into_owned();
    let optional = republish(&env, &env.owner, |c| {
        c.skill_bindings = vec![agents::SkillBinding { id: "opt".into(), label: "可选技能".into(), source_path: Some(missing.clone()), required: false, ..Default::default() }];
    });
    let m = resolve_for(&env, &env.owner, Some(optional.revision), WEB);
    assert!(!m.blocked && m.degradations.iter().any(|d| d.contains("可选技能")), "optional capability degrades explicitly");
    let required = republish(&env, &env.owner, |c| {
        c.skill_bindings = vec![agents::SkillBinding { id: "req".into(), label: "必需技能".into(), source_path: Some(missing.clone()), required: true, ..Default::default() }];
    });
    let m = resolve_for(&env, &env.owner, Some(required.revision), WEB);
    assert!(m.blocked && m.block_reasons.iter().any(|r| r.contains("必需技能")), "required capability blocks");

    let with_mcp = republish(&env, &env.owner, |c| {
        c.skill_bindings.clear();
        c.mcp_bindings = vec![agents::McpBinding { server_id: "db".into(), label: "数据库".into(), ..Default::default() }];
    });
    republish(&env, &env.owner, |c| c.mcp_bindings.clear());
    let locked = resolve_for(&env, &env.owner, Some(with_mcp.revision), WEB);
    assert_eq!(locked.mcps.iter().find(|m| m.server_id == "db").map(|m| m.status.as_str()), Some("revoked"), "revocation beats the locked snapshot");
}

// AC-27 / AC-30：独立记忆可检索且版本可追溯；删除后检索排除，历史快照可查询。
#[test]
fn memory_revisions_and_deletion() {
    let env = setup();
    use super::memory::{self, AddMemoryInput, MemoryScope, UpdateMemoryInput};
    let m = memory::add_memory(&env.conn, AddMemoryInput { agent_id: env.owner.clone(), scope: "repository".into(), project_id: Some("p1".into()), repository_id: Some(WEB), content: "web 仓库用 bun test".into(), trust: Some("user".into()), ..Default::default() }).unwrap();
    let m = memory::update_memory(&env.conn, UpdateMemoryInput { memory_id: m.id.clone(), expected_revision: m.revision, content: Some("web 仓库用 bun test --bail".into()), ..Default::default() }).unwrap();
    assert_eq!(m.revision, 2);
    let scope = MemoryScope { agent_id: &env.owner, project_id: Some("p1"), repository_id: Some(WEB), requirement_id: None };
    assert_eq!(memory::retrieve_for_task(&env.conn, &scope, "bun test", 10, false).unwrap().len(), 1);
    let other_repo = MemoryScope { repository_id: Some(API), ..scope.clone() };
    assert!(memory::retrieve_for_task(&env.conn, &other_repo, "bun test", 10, false).unwrap().is_empty(), "repository scope");

    dispatch(&env, "mem-1", "execute", "跑测试");
    let planner = claim(&env);
    let used = planner.context["inputManifest"]["memories"].as_array().unwrap().clone();
    assert!(used.iter().any(|u| u["id"] == m.id.as_str() && u["revision"] == 2), "context snapshot pins memory revision");

    let deleted = memory::delete_memory(&env.conn, &m.id).unwrap();
    assert!(deleted.deleted_at.is_some());
    assert!(memory::retrieve_for_task(&env.conn, &scope, "bun test", 10, true).unwrap().is_empty(), "deleted memories are excluded");
    let history = memory::memory_revisions(&env.conn, &m.id).unwrap();
    assert_eq!(history.iter().map(|h| h["changeKind"].as_str().unwrap()).collect::<Vec<_>>(), vec!["delete", "update", "create"]);
    assert_eq!(memory::list_memories(&env.conn, &env.owner, true).unwrap().len(), 1, "history remains queryable");
    memory::add_memory(&env.conn, AddMemoryInput { agent_id: env.owner.clone(), scope: "agent".into(), content: "另一条".into(), ..Default::default() }).unwrap();
    assert_eq!(memory::clear_memories(&env.conn, &env.owner).unwrap(), 1);
    assert!(memory::list_memories(&env.conn, &env.owner, false).unwrap().is_empty());
}

// AC-39：多个需求共享环境时，释放一个需求不停止其他需求仍在使用的服务。
#[test]
fn shared_runtime_resource_survives_one_requirement_release() {
    let env = setup();
    let a = dispatch(&env, "rt-a", "execute", "需求 A").requirement_id.unwrap();
    let b = dispatch(&env, "rt-b", "execute", "需求 B").requirement_id.unwrap();
    let ca = claim(&env);
    let cb = claim(&env);
    let (ca, cb) = if ca.requirement_id == a { (ca, cb) } else { (cb, ca) };
    assert_eq!(cb.requirement_id, b);
    let r = run(&env, &ca, "runtime-resource", json!({ "kind": "service", "name": "mock-api", "stopMethod": "kill", "port": 18080, "pid": 4242 }));
    let rid = r["id"].as_str().unwrap().to_string();
    run(&env, &cb, "runtime-use", json!({ "resourceId": rid }));
    ctl(&env, &a, "cancel", "rt-cancel-a").unwrap();
    finish(&env, &ca, "stopped");
    assert_eq!(model::load_requirement(&env.conn, &a).unwrap().control_status, "cancelled");
    let res = super::runtime_resources::load(&env.conn, &rid).unwrap();
    assert!(!super::runtime_resources::pending_stops(&env.conn).unwrap().iter().any(|p| p.id == rid), "B still uses it: {res:?}");
    run(&env, &cb, "runtime-release", json!({ "resourceId": rid }));
    assert!(super::runtime_resources::pending_stops(&env.conn).unwrap().iter().any(|p| p.id == rid), "last consumer released ⇒ stop requested");
}

// AC-14：暂停期间修正结果抵达 → 记录交付与消息，暂停时不派发，继续后恢复复验。
#[test]
fn repair_result_during_pause_is_recorded_and_waits() {
    let env = setup();
    let (rid, v1, fe1, _fe2) = delivered_two_consumers(&env);
    let a = claim_task(&env, &fe1);
    let c = run(&env, &a, "change", missing_field_change("pz-1", v1.version, "statusText"));
    let change_id = c["change"]["id"].as_str().unwrap().to_string();
    finish(&env, &a, "stopped");
    let cr = model::load_change(&env.conn, &change_id).unwrap();
    let repair = claim_task(&env, cr.current_repair_task_id.as_deref().unwrap());
    assert_eq!(ctl(&env, &rid, "pause", "pz-pause").unwrap().control_status, "pausing");
    let v2 = publish_api(&env, &repair, "def0401", json!({ "status": "string", "statusText": "string" }));
    succeed(&env, &repair);
    assert_eq!(model::load_requirement(&env.conn, &rid).unwrap().control_status, "paused");
    assert_eq!(v2.validation_state, "valid", "the delivery is recorded");
    assert_eq!(model::load_change(&env.conn, &change_id).unwrap().state, "ready_for_retest");
    assert!(super::events::task_inbox(&env.conn, &fe1).unwrap().iter().any(|m| m.kind == "change.ready_for_retest"), "the message is recorded");
    assert!(try_claim(&env).is_none(), "paused ⇒ nothing is dispatched");
    ctl(&env, &rid, "resume", "pz-resume").unwrap();
    let b = claim_task(&env, &fe1);
    assert_eq!((b.task.id.as_str(), b.task.next_action.as_str()), (fe1.as_str(), "retest_then_continue"));
}

// ── 群组：共享范围 → 持久实例 → 消息唤醒真实调度 ──
fn group(env: &Env, agents: Vec<String>) -> Value {
    super::groups::create(&env.conn, super::groups::CreateGroupInput {
        name: "研发协作群".into(), project_id: Some("p1".into()), repository_id: Some(WEB),
        agent_ids: agents, ..Default::default()
    }).unwrap()
}
fn group_send(env: &Env, g: &Value, request: &str, content: &str, mentions: Vec<String>) -> Value {
    super::groups::send(&env.conn, super::groups::SendGroupMessage {
        mode:None,group_id:g["id"].as_str().unwrap().into(),request_id:request.into(),content:content.into(),mentions,
    },None,0).unwrap()
}

#[test]
fn group_scope_instantiates_published_unbound_agent_and_materializes_shared_capabilities() {
    let env=setup();
    let mut cfg=AgentConfig::default(); cfg.run_policy.isolation="best_effort".into(); cfg.soul_md="独立身份".into();
    let p=agents::create_agent(&env.conn,CreateAgentInput{name:"独立模板成员".into(),config:Some(cfg),..Default::default()}).unwrap();
    agents::publish_agent(&env.conn,&p.id,p.row_version,"").unwrap();
    let skill_path=std::path::Path::new(&env.repos[&WEB].path).join("SKILL.md");std::fs::write(&skill_path,"# Shared skill").unwrap();
    let g=super::groups::create(&env.conn,super::groups::CreateGroupInput{
        name:"单成员保活".into(),project_id:Some("p1".into()),repository_id:Some(WEB),agent_ids:vec![p.id.clone()],
        request_id:String::new(),scope:agents::BindingOverride{agents_md:Some("共享工作规则".into()),
            skills_enable:vec![agents::SkillBinding{id:"shared".into(),source_path:Some(skill_path.to_string_lossy().into()),..Default::default()}],
            mcps_enable:vec![agents::McpBinding{server_id:"shared-mcp".into(),..Default::default()}],..Default::default()},
        ..Default::default()
    }).unwrap();
    assert!(agents::list_bindings(&env.conn,&p.id,false).unwrap().is_empty());
    assert!(model::list_requirements(&env.conn,None,true).unwrap().is_empty());
    // Verified adapter capabilities ensure real launch config contains scope + template capabilities.
    let mut matrix=env.matrix.clone(); let cap=matrix.get_mut("claude").unwrap();
    cap.skill_mount=runtime::VERIFIED.into();cap.mcp_restriction=runtime::VERIFIED.into();
    crate::mcp::storage::upsert(&env.conn,&crate::mcp::storage::McpServerInput {
        name:"shared-mcp".into(),enabled:true,source:crate::mcp::protocol::McpSource::User,
        transport:crate::mcp::protocol::McpTransport::Stdio{command:"echo".into(),args:vec![],env:std::collections::BTreeMap::new()},
    }).unwrap();
    group_send(&env,&g,"first","处理问题",vec![]);
    let outcome=scheduler::claim_next(&env.conn,&ClaimInput::default(),&env.repos,&matrix).unwrap();
    let c=outcome.claimed.expect("scope-bound published agent is executable without legacy bindings");
    assert!(c.spawn.append_system_prompt.contains("独立身份"));
    assert!(c.spawn.append_system_prompt.contains("共享工作规则"));
    assert!(c.spawn.append_system_prompt.contains("shared"));
    assert_eq!(c.spawn.mcp_server_keys,vec!["shared-mcp"]);
    assert!(c.spawn.append_system_prompt.contains("群聊运行上下文")); assert!(c.spawn.append_system_prompt.contains("group-send"));
    assert!(c.spawn.append_system_prompt.contains("独立模板成员"));
}

#[test]
fn group_broadcast_context_mentions_and_result_share_run_end_to_end() {
    let env=setup();let g=group(&env,vec![env.owner.clone(),env.backend.clone()]);
    group_send(&env,&g,"q","一起分析问题",vec![env.owner.clone()]);
    let c=claim(&env);
    let directory=run(&env,&c,"directory",json!({}));
    assert!(directory["agents"].as_array().unwrap().iter().any(|a| a["id"] == env.backend));
    assert!(directory["repositories"].as_array().unwrap().iter().any(|r| r["id"] == WEB));
    let context=run(&env,&c,"group-context",json!({}));
    assert_eq!(context["members"].as_array().unwrap().len(),2);
    assert_eq!(context["messages"][0]["content"],"一起分析问题");
    run(&env,&c,"group-send",json!({"requestId":"handoff","content":"请检查接口","mentions":[env.backend]}));
    let messages=run(&env,&c,"group-messages",json!({}));
    assert_eq!(messages[1]["senderAgentId"],env.owner);
    // Completed summaries mentioning a peer are context only and must not create extra tasks.
    run(&env,&c,"result",json!({"status":"succeeded","summary":format!("分析完成 @{}",env.backend)}));
    finish(&env,&c,"completed");
    let peer=claim(&env);
    assert_eq!(peer.task.executor_agent_id.as_deref(),Some(env.backend.as_str()));
    assert_eq!(peer.prompt, "请检查接口");
    run(&env,&peer,"result",json!({"status":"succeeded","summary":"接口正常"}));finish(&env,&peer,"completed");
    assert!(try_claim(&env).is_none());
    assert_eq!(model::load_requirement(&env.conn,g["requirementId"].as_str().unwrap()).unwrap().business_status,"open");
    // Idle identity remains present and can receive work again.
    group_send(&env,&g,"next","继续处理",vec![env.owner.clone()]);
    assert_eq!(claim(&env).task.executor_agent_id.as_deref(),Some(env.owner.as_str()));
}

#[test]
fn group_composer_file_references_reach_member_context_without_becoming_recipients() {
    let env = setup();
    let g = group(&env, vec![env.owner.clone()]);
    let content = "请检查 @/tmp/group-image.png 和 @./src/main.ts";
    group_send(&env, &g, "composer-files", content, vec![]);
    let attempt = claim(&env);
    let context = run(&env, &attempt, "group-context", json!({}));
    assert_eq!(context["messages"][0]["content"], content);
    assert_eq!(attempt.task.executor_agent_id.as_deref(), Some(env.owner.as_str()));
    assert!(super::groups::send(&env.conn, super::groups::SendGroupMessage {
        group_id: g["id"].as_str().unwrap().into(), request_id: "bad-recipient".into(),
        content: "请检查 @/tmp/group-image.png 并询问 @不存在的成员".into(),
        ..Default::default()
    }, None, 0).is_err());
}

#[test]
fn group_messages_are_idempotent_and_member_work_is_fifo() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);
    group_send(&env,&g,"q1","第一条",vec![]);
    assert_eq!(group_send(&env,&g,"q1","第一条",vec![])["replayed"],true);
    group_send(&env,&g,"q2","第二条",vec![]);
    let c=claim(&env);assert_eq!(c.task.spec["goal"],"第一条");
    assert!(try_claim(&env).is_none());
    run(&env,&c,"result",json!({"status":"succeeded","summary":"完成"}));finish(&env,&c,"completed");
    assert_eq!(claim(&env).task.spec["goal"],"第二条");
}

#[test]
fn group_pause_resume_and_member_removal_revoke_running_work() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);let gid=g["id"].as_str().unwrap();
    group_send(&env,&g,"q","处理",vec![]);let c=claim(&env);
    super::groups::control(&env.conn,gid,true).unwrap();
    assert!(!scheduler::confirm_launch(&env.conn,&c.attempt.id,c.attempt.fencing_token).unwrap().proceed);
    assert!(try_claim(&env).is_none());
    super::groups::control(&env.conn,gid,false).unwrap();let c=claim(&env);
    super::groups::set_member(&env.conn,gid,&env.owner,false).unwrap();
    assert_eq!(run_err(&env,&c,"group-send",json!({"requestId":"late","content":"已退出仍发言"})).code,codes::STALE_ATTEMPT);
    finish(&env,&c,"stopped");assert!(try_claim(&env).is_none());
    assert_eq!(super::groups::history(&env.conn,gid,0,200).unwrap().len(),1);
}

#[test]
fn group_authenticated_sender_cannot_target_nonmembers_or_spoof_group() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);let other=group(&env,vec![env.backend.clone()]);
    group_send(&env,&g,"q","处理",vec![]);let c=claim(&env);
    run_err(&env,&c,"group-send",json!({"requestId":"bad","content":"越界","mentions":[env.ops]}));
    run(&env,&c,"group-send",json!({"requestId":"safe","groupId":other["id"],"senderAgentId":env.backend,"content":"群内共享"}));
    assert!(super::groups::history(&env.conn,other["id"].as_str().unwrap(),0,200).unwrap().is_empty());
    let history=run(&env,&c,"group-messages",json!({}));assert_eq!(history[1]["senderAgentId"],env.owner);
    assert_eq!(model::list_tasks(&env.conn,g["requirementId"].as_str().unwrap(),true).unwrap().len(),1);
}

#[test]
fn group_text_mentions_wake_member_and_depth_budget_stops_ping_pong() {
    let env=setup();let g=group(&env,vec![env.owner.clone(),env.backend.clone()]);
    group_send(&env,&g,"q",&format!("@{} 请检查",env.backend),vec![]);
    assert_eq!(claim(&env).task.executor_agent_id.as_deref(),Some(env.backend.as_str()));
    assert!(super::groups::send(&env.conn,super::groups::SendGroupMessage{mode:None,group_id:g["id"].as_str().unwrap().into(),request_id:"loop".into(),content:"继续".into(),mentions:vec![env.owner.clone()]},Some(&env.backend),13).is_err());
    assert_eq!(super::groups::history(&env.conn,g["id"].as_str().unwrap(),0,200).unwrap().len(),1);
}

#[test]
fn group_creation_is_atomic_and_does_not_change_existing_bindings() {
    let env=setup();let before=agents::list_bindings(&env.conn,&env.owner,true).unwrap().len();
    assert!(super::groups::create(&env.conn,super::groups::CreateGroupInput{name:"错误群".into(),project_id:Some("p1".into()),repository_id:Some(WEB),agent_ids:vec![env.owner.clone(),"missing".into()],..Default::default()}).is_err());
    assert!(super::groups::list(&env.conn).unwrap().is_empty());
    assert_eq!(agents::list_bindings(&env.conn,&env.owner,true).unwrap().len(),before);
}

#[test]
fn group_pending_messages_and_instance_identity_survive_database_reopen() {
    let mut env=setup();let g=group(&env,vec![env.owner.clone()]);
    group_send(&env,&g,"before-restart","重启后继续",vec![]);
    let path=std::path::Path::new(&env.repos[&WEB].path).join("restart.sqlite");
    env.conn.execute("VACUUM INTO ?1",[path.to_string_lossy().as_ref()]).unwrap();
    env.conn=Connection::open(&path).unwrap();env.conn.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    let restored=super::groups::get(&env.conn,g["id"].as_str().unwrap()).unwrap();
    assert_eq!(restored["members"][0]["instanceId"],g["members"][0]["instanceId"]);
    let c=claim(&env);assert_eq!(c.task.spec["goal"],"重启后继续");
    assert!(c.prompt.contains("重启后继续"));
}

#[test]
fn group_scope_does_not_leak_into_another_group_or_regular_agent_run() {
    let env=setup();
    let g=super::groups::create(&env.conn,super::groups::CreateGroupInput{name:"仅此群".into(),project_id:Some("p1".into()),repository_id:Some(WEB),agent_ids:vec![env.owner.clone()],request_id:String::new(),scope:agents::BindingOverride{agents_md:Some("仅此群规则".into()),mcps_enable:vec![agents::McpBinding{server_id:"private-scope".into(),..Default::default()}],..Default::default()},..Default::default()}).unwrap();
    let other=group(&env,vec![env.owner.clone()]);
    let resolve = |group_id| runtime::resolve(&env.conn,&runtime::ResolveInput{agent_id:&env.owner,group_id,project_id:Some("p1"),repository_id:Some(WEB),..Default::default()},&env.matrix).unwrap();
    assert_eq!(resolve(g["id"].as_str()).mcps.len(),1);
    assert!(resolve(other["id"].as_str()).mcps.is_empty());assert!(resolve(None).mcps.is_empty());
    assert!(!runtime::spawn_config(&env.conn,&resolve(None),false,vec![]).unwrap().append_system_prompt.contains("仅此群规则"));
}

#[path = "group_transport_tests.rs"]
mod transport_tests;

#[test]
fn group_failure_is_visible_and_manual_retry_clears_only_its_budget_decision() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);let gid=g["id"].as_str().unwrap();
    group_send(&env,&g,"q","处理问题",vec![]);
    let mut last=None;
    for _ in 0..3 {let c=claim(&env);run(&env,&c,"result",json!({"status":"failed","summary":"可复现错误"}));finish(&env,&c,"completed");last=Some(c);}
    let c=last.unwrap();assert!(try_claim(&env).is_none());
    let page=super::groups::history_page(&env.conn,gid,0,None,50).unwrap();
    assert_eq!(page["messages"][0]["runs"][0]["state"],"failed");
    assert!(page["messages"][0]["runs"][0]["error"].as_str().unwrap().contains("可复现错误"));
    super::groups::retry_task(&env.conn,gid,&c.task.id,false).unwrap();
    assert!(model::list_decisions(&env.conn,g["requirementId"].as_str().unwrap(),true).unwrap().is_empty());
    let retry=claim(&env);assert_eq!(retry.task.id,c.task.id);assert!(retry.attempt.generation>c.attempt.generation);
}

#[test]
fn group_blocked_result_parks_without_an_endless_automatic_resume_loop() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);group_send(&env,&g,"q","处理",vec![]);
    let c=claim(&env);run(&env,&c,"result",json!({"status":"blocked","summary":"请提供接口地址"}));finish(&env,&c,"completed");
    assert!(try_claim(&env).is_none());
    group_send(&env,&g,"answer","接口地址已补充",vec![]);assert_ne!(claim(&env).task.id,c.task.id);
}

#[test]
fn group_scope_update_stops_old_attempt_and_does_not_overwrite_concurrent_changes() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);group_send(&env,&g,"q","处理",vec![]);let c=claim(&env);
    let update=||super::groups::UpdateGroupInput{group_id:g["id"].as_str().unwrap().into(),expected_row_version:g["rowVersion"].as_i64().unwrap(),name:"新名称".into(),scope:agents::BindingOverride{agents_md:Some("更新规则".into()),..Default::default()},max_auto_turns:40,..Default::default()};
    let updated=super::groups::update(&env.conn,update()).unwrap();assert_eq!(updated["scopeVersion"],2);
    assert_eq!(super::groups::update(&env.conn,update()).unwrap_err().code,codes::REVISION_CONFLICT);
    assert_eq!(run_err(&env,&c,"group-send",json!({"requestId":"stale","content":"旧配置"})).code,codes::STALE_ATTEMPT);
    finish(&env,&c,"stopped");let resumed=claim(&env);assert!(resumed.spawn.append_system_prompt.contains("更新规则"));
}

#[test]
fn group_rejoining_creates_a_new_instance_and_never_reauthorizes_the_removed_attempt() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);let gid=g["id"].as_str().unwrap();group_send(&env,&g,"q","处理",vec![]);let c=claim(&env);
    super::groups::set_member(&env.conn,gid,&env.owner,false).unwrap();let next=super::groups::set_member(&env.conn,gid,&env.owner,true).unwrap();
    assert_ne!(next["members"][0]["instanceId"],g["members"][0]["instanceId"]);
    assert!(super::groups::authorize_task(&env.conn,&model::load_task(&env.conn,&c.task.id).unwrap()).is_err());
    assert!(super::groups::retry_task(&env.conn,gid,&c.task.id,false).is_err());
    finish(&env,&c,"stopped");group_send(&env,&g,"new","重新工作",vec![]);assert_eq!(claim(&env).task.spec["groupInstanceId"],next["members"][0]["instanceId"]);
}

#[test]
fn group_history_pages_have_no_gaps_and_keep_departed_senders_names() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);let gid=g["id"].as_str().unwrap();
    for i in 0..205 {super::groups::send(&env.conn,super::groups::SendGroupMessage{mode:None,group_id:gid.into(),request_id:format!("m{i}"),content:format!("消息{i}"),mentions:vec![]},Some(&env.owner),0).unwrap();}
    let latest=super::groups::history_page(&env.conn,gid,0,None,50).unwrap();assert_eq!(latest["messages"].as_array().unwrap().len(),50);assert_eq!(latest["hasOlder"],true);
    let older=super::groups::history_page(&env.conn,gid,0,latest["oldest"].as_i64(),200).unwrap();assert_eq!(older["messages"].as_array().unwrap().len(),155);assert_eq!(older["hasOlder"],false);
    let first=super::groups::history(&env.conn,gid,1,50).unwrap();assert_eq!(first[0]["content"],"消息1");assert_eq!(first.last().unwrap()["content"],"消息50");
    super::groups::set_member(&env.conn,gid,&env.owner,false).unwrap();
    assert_eq!(super::groups::history(&env.conn,gid,0,50).unwrap()[0]["senderName"],"商城主责");
}

#[test]
fn group_unknown_mention_never_broadcasts_and_create_and_send_replays_are_stable_after_rename() {
    let env=setup();let input=||super::groups::CreateGroupInput{name:"幂等群".into(),project_id:Some("p1".into()),repository_id:Some(WEB),agent_ids:vec![env.owner.clone()],request_id:"create-stable".into(),..Default::default()};
    let g=super::groups::create(&env.conn,input()).unwrap();assert_eq!(g["id"],super::groups::create(&env.conn,input()).unwrap()["id"]);
    let gid=g["id"].as_str().unwrap();
    assert!(super::groups::send(&env.conn,super::groups::SendGroupMessage{mode:None,group_id:gid.into(),request_id:"unknown".into(),content:"@不存在的人 请处理".into(),mentions:vec![]},None,0).is_err());
    assert!(super::groups::history(&env.conn,gid,0,50).unwrap().is_empty());
    group_send(&env,&g,"stable","@商城主责 请处理",vec![]);
    let profile=agents::get_agent(&env.conn,&env.owner).unwrap();agents::update_agent(&env.conn,agents::UpdateAgentInput{agent_id:env.owner.clone(),expected_row_version:profile.row_version,name:Some("新名字".into()),..Default::default()}).unwrap();
    assert_eq!(group_send(&env,&g,"stable","@商城主责 请处理",vec![])["replayed"],true);
}

#[test]
fn global_bot_team_supports_reusable_bots_parallel_execution_and_workspace_switching() {
    let env = setup();
    let mut cfg1 = AgentConfig::default();
    cfg1.scope = "global".into();
    cfg1.soul_md = "我是需求架构搭档".into();
    cfg1.run_policy.isolation = "best_effort".into();
    let bot1 = agents::create_agent(&env.conn, CreateAgentInput {
        name: "需求架构搭档".into(),
        description: "收敛需求".into(),
        avatar_color: Some("#4f46e5".into()),
        config: Some(cfg1),
        ..Default::default()
    }).unwrap();
    let mut cfg2 = AgentConfig::default();
    cfg2.scope = "global".into();
    cfg2.soul_md = "我是开发实现搭档".into();
    cfg2.run_policy.isolation = "best_effort".into();
    let bot2 = agents::create_agent(&env.conn, CreateAgentInput {
        name: "开发实现搭档".into(),
        description: "编码实现".into(),
        avatar_color: Some("#0284c7".into()),
        config: Some(cfg2),
        ..Default::default()
    }).unwrap();

    // Global team rejects an UNBOUND repository-scoped agent (no workspace to execute in).
    let unbound_repo_agent = agents::create_agent(&env.conn, CreateAgentInput {
        name: "未绑仓智能体".into(),
        config: Some(AgentConfig::default()),
        ..Default::default()
    }).unwrap();
    let err = super::groups::create(&env.conn, super::groups::CreateGroupInput {
        name: "非法全局团队".into(),
        agent_ids: vec![unbound_repo_agent.id.clone()],
        ..Default::default()
    }).unwrap_err();
    assert!(err.message.contains("尚未绑定可用仓库"));

    // Bound repository-scoped agent CAN join a global team alongside global Bots and executes in its own bound repo.
    let hybrid_team = super::groups::create(&env.conn, super::groups::CreateGroupInput {
        name: "全流程研发团队·混合空间".into(),
        agent_ids: vec![bot1.id.clone(), env.owner.clone()],
        ..Default::default()
    }).unwrap();
    assert!(hybrid_team["repositoryId"].is_null());
    assert_eq!(hybrid_team["members"].as_array().unwrap().len(), 2);
    let hybrid_listed = super::groups::list_with_runtime(&env.conn, &env.repos, &env.matrix, false).unwrap();
    let hybrid_found = hybrid_listed.iter().find(|g| g["id"] == hybrid_team["id"]).unwrap();
    let owner_member = hybrid_found["members"].as_array().unwrap().iter().find(|m| m["agentId"] == env.owner).unwrap();
    assert_eq!(owner_member["blockReasons"].as_array().unwrap().len(), 0);
    assert_eq!(owner_member["boundRepositoryId"], WEB);
    assert_eq!(owner_member["boundRepositoryName"], env.repos[&WEB].name);
    let (_, bot1_ok) = runtime::check_agent(&env.conn, &bot1.id, &env.repos, None, &env.matrix).unwrap();
    assert!(bot1_ok, "global bot in global team must pass check_agent");
    let (_, owner_ok) = runtime::check_agent(&env.conn, &env.owner, &env.repos, None, &env.matrix).unwrap();
    assert!(owner_ok, "bound repo agent in global team must pass check_agent");
    group_send(&env, &hybrid_team, "hybrid-msg", "请同步仓库状态", vec![]);
    let hc1 = claim(&env);
    let hc2 = claim(&env);
    let (global_claim, repo_claim) = if hc1.task.executor_agent_id.as_deref() == Some(bot1.id.as_str()) {
        (hc1, hc2)
    } else {
        (hc2, hc1)
    };
    assert_eq!(repo_claim.task.executor_agent_id.as_deref(), Some(env.owner.as_str()));
    assert_eq!(repo_claim.working_directory, env.repos[&WEB].path);
    assert!(repo_claim.spawn.append_system_prompt.contains("专属仓库智能体"));
    assert!(repo_claim.spawn.append_system_prompt.contains("agent provision-repo"));
    assert_ne!(global_claim.working_directory, repo_claim.working_directory);
    // Repository agent in team chat settles cleanly on a genuine reply without explicit wise-collab result.
    let settled_repo = scheduler::finish_attempt(&env.conn, &FinishInput {
        attempt_id: repo_claim.attempt.id.clone(),
        fencing_token: repo_claim.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("已检查 web 仓库状态，一切正常。".into()),
        ..Default::default()
    }).unwrap();
    assert_eq!(settled_repo.result.as_deref(), Some("succeeded"));
    scheduler::finish_attempt(&env.conn, &FinishInput {
        attempt_id: global_claim.attempt.id.clone(),
        fencing_token: global_claim.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("收到，已记录进度。".into()),
        ..Default::default()
    }).unwrap();
    super::groups::archive(&env.conn, hybrid_team["id"].as_str().unwrap()).unwrap();

    // Create a global Bot team without repository binding.
    let team = super::groups::create(&env.conn, super::groups::CreateGroupInput {
        name: "研发协作团队".into(),
        description: "需求到实现端到端协作".into(),
        avatar_color: Some("#6366f1".into()),
        org_mode: Some("group".into()),
        template_preset_id: Some("dev-full-lifecycle".into()),
        pinned: Some(true),
        pin_order: Some(1),
        agent_ids: vec![bot1.id.clone(), bot2.id.clone()],
        scope: agents::BindingOverride {
            agents_md: Some("团队统一先输出方案再并行执行".into()),
            ..Default::default()
        },
        ..Default::default()
    }).unwrap();
    assert!(team["repositoryId"].is_null());
    assert!(team["projectId"].is_null());
    assert_eq!(team["description"], "需求到实现端到端协作");
    assert_eq!(team["orgMode"], "group");
    assert_eq!(team["pinned"], true);
    assert_eq!(team["members"].as_array().unwrap().len(), 2);

    // Same Bot can belong to multiple teams while staying usable standalone.
    let team2 = super::groups::create(&env.conn, super::groups::CreateGroupInput {
        name: "第二团队".into(),
        agent_ids: vec![bot1.id.clone()],
        ..Default::default()
    }).unwrap();
    assert_eq!(super::groups::scopes_for_agent(&env.conn, &bot1.id).unwrap().len(), 2);
    assert_eq!(team2["members"][0]["agentId"], bot1.id);

    // list_with_runtime resolves global teams without panic and with empty blockReasons.
    let listed = super::groups::list_with_runtime(&env.conn, &env.repos, &env.matrix, false).unwrap();
    let found = listed.iter().find(|g| g["id"] == team["id"]).unwrap();
    assert_eq!(found["members"][0]["blockReasons"].as_array().unwrap().len(), 0);
    assert_eq!(found["members"][0]["scope"], "global");

    // Broadcasting in a global Bot team wakes both members; each runs in its own global workspace in parallel.
    group_send(&env, &team, "g-hello", "请各位先对齐目标", vec![]);
    let c1 = claim(&env);
    let c2 = claim(&env);
    assert_ne!(c1.task.executor_agent_id, c2.task.executor_agent_id);
    assert!(c1.spawn.append_system_prompt.contains("团队共享规则"));
    assert!(c1.spawn.append_system_prompt.contains("团队统一先输出方案再并行执行"));
    assert!(c1.spawn.append_system_prompt.contains("当前为全局 Bot 团队协作空间"));
    assert_ne!(c1.working_directory, c2.working_directory);
    finish(&env, &c1, "completed");
    finish(&env, &c2, "completed");

    // Can bind a global Bot team to a repository workspace and switch back to global.
    let latest = super::groups::get(&env.conn, team["id"].as_str().unwrap()).unwrap();
    let bound = super::groups::update(&env.conn, super::groups::UpdateGroupInput {
        group_id: team["id"].as_str().unwrap().into(),
        expected_row_version: latest["rowVersion"].as_i64().unwrap(),
        name: "研发协作团队（已绑仓）".into(),
        scope: serde_json::from_value(latest["scope"].clone()).unwrap(),
        max_auto_turns: 32,
        update_workspace: true,
        project_id: Some("p1".into()),
        repository_id: Some(WEB),
        ..Default::default()
    }).unwrap();
    assert_eq!(bound["repositoryId"], WEB);
    assert_eq!(bound["projectId"], "p1");
    let unbound = super::groups::update(&env.conn, super::groups::UpdateGroupInput {
        group_id: team["id"].as_str().unwrap().into(),
        expected_row_version: bound["rowVersion"].as_i64().unwrap(),
        name: "研发协作团队".into(),
        scope: serde_json::from_value(bound["scope"].clone()).unwrap(),
        max_auto_turns: 32,
        update_workspace: true,
        project_id: None,
        repository_id: None,
        ..Default::default()
    }).unwrap();
    assert!(unbound["repositoryId"].is_null());
}

#[test]
fn bot_team_lead_mode_routes_to_host_first_and_flags_cli_auth_errors() {
    let env = setup();
    let mut lead_cfg = AgentConfig::default();
    lead_cfg.scope = "global".into();
    lead_cfg.soul_md = "我是总管协调员".into();
    lead_cfg.run_policy.isolation = "best_effort".into();
    let lead = agents::create_agent(&env.conn, CreateAgentInput {
        name: "总管协调员".into(),
        description: "统筹团队分工与汇总".into(),
        avatar_color: Some("#1677ff".into()),
        config: Some(lead_cfg),
        ..Default::default()
    }).unwrap();

    let mut dev_cfg = AgentConfig::default();
    dev_cfg.scope = "global".into();
    dev_cfg.soul_md = "我是开发实现搭档".into();
    dev_cfg.run_policy.isolation = "best_effort".into();
    let dev = agents::create_agent(&env.conn, CreateAgentInput {
        name: "开发实现搭档".into(),
        description: "负责编码实现".into(),
        avatar_color: Some("#0284c7".into()),
        config: Some(dev_cfg),
        ..Default::default()
    }).unwrap();

    let team = super::groups::create(&env.conn, super::groups::CreateGroupInput {
        name: "统领研发团队".into(),
        description: "由总管统筹分工".into(),
        org_mode: Some("lead".into()),
        lead_agent_id: Some(lead.id.clone()),
        agent_ids: vec![lead.id.clone(), dev.id.clone()],
        ..Default::default()
    }).unwrap();
    assert_eq!(team["orgMode"], "lead");
    assert_eq!(team["leadAgentId"], lead.id);

    // Unmentioned user message wakes ONLY the team leader, never flooding all members.
    let send_res = group_send(&env, &team, "lead-req-1", "请为 album 仓库规划并配置智能体", vec![]);
    assert_eq!(send_res["targets"], json!([lead.id]));

    let c_lead = claim(&env);
    assert_eq!(c_lead.task.executor_agent_id.as_deref(), Some(lead.id.as_str()));
    assert!(c_lead.spawn.append_system_prompt.contains("团队统领与主持"));
    assert!(c_lead.spawn.append_system_prompt.contains("开发实现搭档"));
    // No second task should be claimable yet.
    assert!(try_claim(&env).is_none());

    // Leader @-delegates to dev specialist.
    run(&env, &c_lead, "group-send", json!({
        "requestId": "lead-delegate-1",
        "content": "请先调研 album 仓库结构",
        "mentions": [dev.id],
        "mode": "discuss"
    }));
    scheduler::finish_attempt(
        &env.conn,
        &FinishInput {
            attempt_id: c_lead.attempt.id.clone(),
            fencing_token: c_lead.attempt.fencing_token,
            outcome: "completed".into(),
            message: None,
            reply: Some("已拆解并分派给开发实现搭档".into()),
            duration_ms: Some(1_000),
            tokens: None,
        },
    )
    .unwrap();

    let c_dev = claim(&env);
    assert_eq!(c_dev.task.executor_agent_id.as_deref(), Some(dev.id.as_str()));
    assert!(c_dev.spawn.append_system_prompt.contains("统领主持模式"));
    assert!(c_dev.spawn.append_system_prompt.contains("总管协调员"));

    // Simulate unauthenticated CLI banner reply: must be marked failed and NOT posted as a team reply.
    let hist_before = super::groups::history(&env.conn, team["id"].as_str().unwrap(), 0, 50).unwrap().len();
    scheduler::finish_attempt(
        &env.conn,
        &FinishInput {
            attempt_id: c_dev.attempt.id.clone(),
            fencing_token: c_dev.attempt.fencing_token,
            outcome: "completed".into(),
            message: None,
            reply: Some("Not logged in · Please run /login".into()),
            duration_ms: Some(1_000),
            tokens: None,
        },
    )
    .unwrap();
    let dev_task = model::load_task(&env.conn, &c_dev.task.id).unwrap();
    assert_eq!(dev_task.state, "failed");
    assert!(
        dev_task
            .result
            .as_ref()
            .and_then(|r| r["failureReason"].as_str())
            .unwrap_or("")
            .contains("尚未登录")
    );
    let hist_after = super::groups::history(&env.conn, team["id"].as_str().unwrap(), 0, 50).unwrap().len();
    assert_eq!(hist_before, hist_after);

    // Explicit @所有人 still wakes everyone even in lead mode.
    let broadcast = group_send(&env, &team, "lead-req-all", "@所有人 同步检查状态", vec![]);
    assert_eq!(broadcast["targets"].as_array().unwrap().len(), 2);

    // Removing the current leader reassigns lead_agent_id to the remaining member.
    let after_remove = super::groups::set_member(
        &env.conn,
        team["id"].as_str().unwrap(),
        &lead.id,
        false,
    ).unwrap();
    assert_eq!(after_remove["leadAgentId"], dev.id);
}

#[test]
fn group_archive_and_departure_preserve_success_history_and_session_migration_is_durable() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);let gid=g["id"].as_str().unwrap();group_send(&env,&g,"q","处理",vec![]);let c=claim(&env);
    scheduler::migrate_session(&env.conn,c.attempt.session_id.as_deref().unwrap_or(&format!("session-{}",c.attempt.id)),"native-session-id").unwrap();
    assert_eq!(model::load_attempt(&env.conn,&c.attempt.id).unwrap().session_id.as_deref(),Some("native-session-id"));
    run(&env,&c,"result",json!({"status":"succeeded","summary":"完成"}));finish(&env,&c,"completed");
    super::groups::set_member(&env.conn,gid,&env.owner,false).unwrap();assert_eq!(model::load_task(&env.conn,&c.task.id).unwrap().state,"succeeded");
    super::groups::archive(&env.conn,gid).unwrap();assert!(super::groups::list(&env.conn).unwrap().is_empty());
    assert!(!super::groups::history(&env.conn,gid,0,50).unwrap().is_empty());
    assert!(super::groups::control(&env.conn,gid,false).is_err());
}

#[test]
fn group_only_scope_satisfies_agent_check_without_legacy_repository_binding() {
    let env=setup();let mut cfg=AgentConfig::default();cfg.run_policy.isolation="best_effort".into();cfg.run_policy.execution_attempt_budget=1;
    let p=agents::create_agent(&env.conn,CreateAgentInput{name:"群组独立身份".into(),config:Some(cfg),..Default::default()}).unwrap();
    agents::publish_agent(&env.conn,&p.id,p.row_version,"").unwrap();let g=group(&env,vec![p.id.clone()]);
    let (report,passed)=runtime::check_agent(&env.conn,&p.id,&env.repos,None,&env.matrix).unwrap();
    assert!(passed,"{}",report);assert!(agents::list_bindings(&env.conn,&p.id,false).unwrap().is_empty());
    assert_eq!(super::groups::scopes_for_agent(&env.conn,&p.id).unwrap().len(),1);
    group_send(&env,&g,"q","单次尝试预算",vec![]);let c=claim(&env);assert_eq!(c.task.attempt_budget,1);
}

#[test]
fn group_causal_budget_limits_fanout_even_without_reaching_depth_limit() {
    let env=setup();let g=group(&env,vec![env.owner.clone(),env.backend.clone()]);let gid=g["id"].as_str().unwrap();
    group_send(&env,&g,"root","协作",vec![env.owner.clone()]);let c=claim(&env);
    for i in 0..31 {run(&env,&c,"group-send",json!({"requestId":format!("fanout-{i}"),"content":"协作分工","mentions":[env.backend]}));}
    let e=run_err(&env,&c,"group-send",json!({"requestId":"overflow","content":"超预算","mentions":[env.backend]}));assert_eq!(e.code,codes::BUDGET_EXHAUSTED);
    assert_eq!(super::groups::history(&env.conn,gid,0,100).unwrap().len(),32);
}

#[test]
fn group_mcp_resolution_uses_hub_transport_and_does_not_inherit_unselected_file_servers() {
    let env=setup();let g=group(&env,vec![env.owner.clone()]);
    let hub=crate::mcp::storage::upsert(&env.conn,&crate::mcp::storage::McpServerInput{name:"neutral".into(),enabled:true,source:crate::mcp::protocol::McpSource::User,
        transport:crate::mcp::protocol::McpTransport::Http{url:"http://127.0.0.1:9000/mcp".into(),headers:Default::default()}}).unwrap();
    let mut manifest=runtime::resolve(&env.conn,&runtime::ResolveInput{agent_id:&env.owner,group_id:g["id"].as_str(),project_id:Some("p1"),repository_id:Some(WEB),..Default::default()},&env.matrix).unwrap();
    manifest.mcps=vec![runtime::ManifestMcp{server_id:hub.id.clone(),label:"neutral".into(),status:"active".into(),..Default::default()}];
    let config=super::mcp::resolve(&env.conn,&manifest,&env.repos[&WEB].path).unwrap();assert_eq!(config[&hub.id]["type"],"http");
    env.conn.execute("UPDATE mcp_server SET enabled=0 WHERE id=?1",[&hub.id]).unwrap();assert!(super::mcp::resolve(&env.conn,&manifest,&env.repos[&WEB].path).is_err());
    let value=json!({"mcpServers":{"selected":{"command":"echo"},"unrelated":{"command":"do-not-inherit"}}});
    assert_eq!(super::mcp::select_from_file(&value,"selected").unwrap(),json!({"command":"echo"}));
    assert!(super::mcp::select_from_file(&value,"missing").is_err());
}

#[test]
fn group_peer_discussion_runs_while_the_sender_holds_the_write_lease() {
    let env=setup();let g=group(&env,vec![env.owner.clone(),env.backend.clone()]);
    // An earlier broadcast leaves a writable job queued for the peer behind the coordinator's lease.
    group_send(&env,&g,"root","一起处理问题",vec![]);let owner=claim(&env);
    let sender=owner.task.executor_agent_id.as_deref().unwrap();
    let peer=if sender==env.owner {&env.backend} else {&env.owner};
    let sent=run(&env,&owner,"group-send",json!({"requestId":"ask-review","content":"请并行分析并回复，不改代码","mentions":[peer]}));
    assert_eq!(sent["mode"],"discuss");
    let discussion=claim(&env);assert_eq!(discussion.task.executor_agent_id.as_deref(),Some(peer.as_str()));
    assert_eq!(discussion.task.spec["groupMode"],"discuss");assert!(discussion.spawn.read_only);
    assert!(discussion.attempt.workspace_key.is_none());
    assert!(discussion.spawn.disallowed_tools.as_deref().unwrap().contains("Write"));
    assert!(run_err(&env,&discussion,"runtime-resource",json!({"name":"cannot-start"})).message.contains("讨论模式"));
    // Neither the original write lock nor the peer's older writable job was lost.
    assert_eq!(model::load_attempt(&env.conn,&owner.attempt.id).unwrap().state,"running");
    assert!(try_claim(&env).is_none());
}

#[test]
fn group_writable_handoff_explicitly_tells_sender_to_yield_before_waiting() {
    let env=setup();let g=group(&env,vec![env.owner.clone(),env.backend.clone()]);
    group_send(&env,&g,"root","处理",vec![env.owner.clone()]);let c=claim(&env);
    let result=run(&env,&c,"group-send",json!({"requestId":"implement","content":"请实际实现接口","mentions":[env.backend],"mode":"execute"}));
    assert_eq!(result["requiresYield"],true);assert!(result["nextAction"].as_str().unwrap().contains("结束本轮"));
    assert!(try_claim(&env).is_none());run(&env,&c,"result",json!({"status":"succeeded","summary":"已交接，等待后端处理"}));finish(&env,&c,"completed");
    assert_eq!(claim(&env).task.executor_agent_id.as_deref(),Some(env.backend.as_str()));
}

#[test]
fn group_mentions_handle_chinese_prose_without_interpreting_code_examples_as_recipients() {
    let env=setup();let g=group(&env,vec![env.owner.clone(),env.backend.clone()]);
    group_send(&env,&g,"code","请检查下面代码：\n```python\n@dataclass\nclass Demo: pass\n```\n这里的 `@装饰器` 不用于点名。",vec![]);
    group_send(&env,&g,"mention","请@后端智能体：分析这个问题",vec![]);
    let tasks=model::list_tasks(&env.conn,g["requirementId"].as_str().unwrap(),true).unwrap();
    assert_eq!(tasks.len(),3);
    assert_eq!(tasks.iter().filter(|t|t.spec["goal"]=="请@后端智能体：分析这个问题" && t.executor_agent_id.as_deref()==Some(env.backend.as_str())).count(),1);
}

#[test]
fn group_runtime_migration_backfills_existing_instance_deliveries_and_sender_identity() {
    let c=Connection::open_in_memory().unwrap();
    c.execute_batch(include_str!("../../migrations/054_collaboration.sql")).unwrap();
    c.execute_batch(include_str!("../../migrations/055_agent_groups.sql")).unwrap();
    c.execute("INSERT INTO repository_agent_profiles(id,name,created_at,updated_at) VALUES('a','旧群员',0,0)",[]).unwrap();
    c.execute("INSERT INTO collab_requirements(id,title,body,created_at,updated_at) VALUES('r','旧群','',0,0)",[]).unwrap();
    c.execute("INSERT INTO agent_groups(id,name,project_id,repository_id,requirement_id,created_at) VALUES('g','旧群','p',1,'r',0)",[]).unwrap();
    c.execute("INSERT INTO agent_group_members(group_id,agent_id,instance_id,joined_at) VALUES('g','a','instance-old',0)",[]).unwrap();
    c.execute("INSERT INTO agent_group_messages(id,group_id,request_id,payload_hash,sender_agent_id,content,created_at) VALUES('m','g','request','hash','a','旧消息',0)",[]).unwrap();
    c.execute("INSERT INTO collab_tasks(id,requirement_id,task_key,title,kind,state,executor_agent_id,spec_json,queued_at,created_at,updated_at) VALUES('t','r','t','旧任务','implement','ready','a','{\"groupId\":\"g\",\"groupMessageId\":\"m\"}',0,0,0)",[]).unwrap();
    c.execute_batch(include_str!("../../migrations/056_agent_groups_runtime.sql")).unwrap();
    let instance:String=c.query_row("SELECT instance_id FROM agent_group_runs WHERE task_id='t'",[],|r|r.get(0)).unwrap();assert_eq!(instance,"instance-old");
    let name:String=c.query_row("SELECT sender_name FROM agent_group_messages WHERE id='m'",[],|r|r.get(0)).unwrap();assert_eq!(name,"旧群员");
}

#[test]
fn group_best_effort_does_not_silently_discard_mcp_on_an_adapter_without_bundle_support() {
    let env=setup();let mut cfg=AgentConfig::default();cfg.engine_id="qoder".into();cfg.run_policy.isolation="best_effort".into();
    cfg.mcp_bindings=vec![agents::McpBinding{server_id:"selected-tool".into(),..Default::default()}];
    let p=agents::create_agent(&env.conn,CreateAgentInput{name:"其他引擎成员".into(),config:Some(cfg),..Default::default()}).unwrap();agents::publish_agent(&env.conn,&p.id,p.row_version,"").unwrap();
    let g=group(&env,vec![p.id.clone()]);
    let manifest=runtime::resolve(&env.conn,&runtime::ResolveInput{agent_id:&p.id,group_id:g["id"].as_str(),project_id:Some("p1"),repository_id:Some(WEB),..Default::default()},&env.matrix).unwrap();
    assert!(manifest.blocked);assert!(manifest.block_reasons.iter().any(|r|r.contains("不能") && r.contains("挂载所选 MCP")));
    group_send(&env,&g,"q","需要所选工具",vec![]);assert!(try_claim(&env).is_none());
}

#[test]
fn group_messages_and_final_replies_keep_original_text_separate_from_internal_summaries() {
    let env = setup();
    let g = group(&env, vec![env.owner.clone()]);
    let gid = g["id"].as_str().unwrap();
    let original = "  你好\n\n```text\n  保留缩进与换行\n```\n  ";
    group_send(&env, &g, "original-message", original, vec![]);
    let c = claim(&env);
    assert_eq!(c.prompt, original);
    assert!(c.spawn.append_system_prompt.contains("群聊运行上下文"));
    assert!(!c.prompt.contains("# 协作任务"));
    run(&env, &c, "result", json!({"status":"succeeded", "summary":"仅供调度的内部摘要"}));
    let before = super::groups::history_page(&env.conn, gid, 0, None, 50).unwrap();
    assert_eq!(before["messages"].as_array().unwrap().len(), 1);
    assert_eq!(before["messages"][0]["content"], original);
    let reply = format!("  原始回答\n\n```rust\nprintln!(\"hello\");\n```\n{}\n  ", "完整内容".repeat(25_000));
    let input = FinishInput {
        attempt_id: c.attempt.id.clone(), fencing_token: c.attempt.fencing_token,
        outcome: "completed".into(), reply: Some(reply.clone()), ..Default::default()
    };
    scheduler::finish_attempt(&env.conn, &input).unwrap();
    scheduler::finish_attempt(&env.conn, &input).unwrap();
    let after = super::groups::history_page(&env.conn, gid, 0, None, 50).unwrap();
    let rows = after["messages"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "finish retries must not duplicate replies");
    assert_eq!(rows[1]["content"], reply, "no summarizing, trimming, or truncating");
    assert_eq!(rows[1]["senderAgentId"], env.owner);
    assert!(try_claim(&env).is_none(), "sharing a reply cannot wake another task");
}

#[path = "management_tests.rs"]
mod management_tests;

#[test]
fn codex_legacy_profiles_and_manifests_use_rpc_without_rewriting_revisions() {
    let env = setup();
    let mut cfg = AgentConfig::default();
    cfg.engine_id = "codex".into();
    cfg.run_policy.isolation = "best_effort".into();
    let id = enabled_agent_with(&env.conn, "兼容 Codex", &[("p1", WEB)], cfg);
    assert_eq!(agents::get_agent(&env.conn, &id).unwrap().draft.engine_id, "codex-rpc");
    let revision = agents::get_revision(&env.conn, &id, 1).unwrap();
    let mut legacy = serde_json::to_value(&revision.config).unwrap();
    legacy["engineId"] = json!("codex");
    let legacy_hash = super::util::hash_json(&legacy);
    env.conn.execute("UPDATE repository_agent_revisions SET config_json=?2,config_hash=?3 WHERE agent_id=?1 AND revision=1", params![id, legacy.to_string(), legacy_hash]).unwrap();
    let mut manifest = runtime::resolve(&env.conn, &runtime::ResolveInput { agent_id: &id, project_id: Some("p1"), repository_id: Some(WEB), ..Default::default() }, &env.matrix).unwrap();
    assert_eq!(manifest.engine_id, "codex-rpc");
    assert_eq!(agents::get_revision(&env.conn, &id, 1).unwrap().config.engine_id, "codex");
    manifest.engine_id = "codex".into(); // Already queued manifests also migrate at launch.
    assert_eq!(runtime::spawn_config(&env.conn, &manifest, false, vec![]).unwrap().engine_id, "codex-rpc");
    let mut stored = runtime::default_matrix();
    let mut cli = runtime::EngineCapability::default();
    cli.engine_id = "codex".into();
    cli.memory_isolation = runtime::VERIFIED.into();
    stored.insert("codex".into(), cli);
    runtime::save_matrix(&env.conn, &stored).unwrap();
    let loaded = runtime::load_matrix(&env.conn).unwrap();
    assert!(!loaded.contains_key("codex"));
    assert_eq!(loaded["codex-rpc"].memory_isolation, runtime::VERIFIED);
    assert!(loaded["codex-rpc"].evidence.iter().any(|e|e==runtime::CODEX_RPC_ISOLATION_EVIDENCE));
}

#[test]
fn codex_rpc_strict_group_uses_native_isolation_and_replaces_obsolete_capability_cache() {
    let env=setup();
    let mut old=runtime::default_matrix();
    let rpc=old.get_mut("codex-rpc").unwrap();
    rpc.independent_instructions=runtime::UNVERIFIED.into();rpc.memory_isolation=runtime::UNSUPPORTED.into();rpc.mcp_restriction=runtime::UNSUPPORTED.into();rpc.evidence=vec!["旧适配器未实现隔离".into()];
    runtime::save_matrix(&env.conn,&old).unwrap();
    let matrix=runtime::load_matrix(&env.conn).unwrap();
    assert_eq!(matrix["codex-rpc"].independent_instructions,runtime::VERIFIED);
    assert_eq!(matrix["codex-rpc"].memory_isolation,runtime::VERIFIED);
    assert_eq!(matrix["codex-rpc"].mcp_restriction,runtime::VERIFIED);
    let source=std::path::Path::new(&env.repos[&WEB].path).join("docs-mcp.json");
    std::fs::write(&source,json!({"mcpServers":{"docs":{"command":"node","args":["docs.mjs"]}}}).to_string()).unwrap();
    let mut config=AgentConfig::default();
    config.engine_id="codex-rpc".into();config.soul_md="独立 SOUL".into();config.agents_md="独立 AGENTS".into();
    config.mcp_bindings=vec![agents::McpBinding{server_id:"docs".into(),source_path:Some(source.to_string_lossy().into()),required:true,..Default::default()}];
    let agent=agents::create_agent(&env.conn,CreateAgentInput{name:"严格 Codex 成员".into(),config:Some(config),..Default::default()}).unwrap();
    agents::publish_agent(&env.conn,&agent.id,agent.row_version,"strict").unwrap();
    let g=group(&env,vec![agent.id.clone()]);
    let manifest=runtime::resolve(&env.conn,&runtime::ResolveInput{agent_id:&agent.id,group_id:g["id"].as_str(),project_id:Some("p1"),repository_id:Some(WEB),..Default::default()},&matrix).unwrap();
    assert!(!manifest.blocked,"{:?}",manifest.block_reasons);
    assert!(manifest.mcps.iter().any(|m|m.server_id=="docs"&&m.status=="active"));
    let spawn=runtime::spawn_config(&env.conn,&manifest,false,vec![]).unwrap();
    assert!(spawn.append_system_prompt.contains("独立 SOUL")&&spawn.append_system_prompt.contains("独立 AGENTS"));
    assert!(spawn.strict_mcp_config);
    let (report,passed)=runtime::check_agent(&env.conn,&agent.id,&env.repos,None,&matrix).unwrap();
    assert!(passed,"{report}");
    if let Ok(path)=std::env::var("WISE_CODEX_MANIFEST_FIXTURE") {
        std::fs::write(path,json!({"manifest":manifest,"binding":super::groups::inspection_binding(&env.conn,g["id"].as_str().unwrap(),&agent.id).unwrap(),"repositories":env.repos.values().collect::<Vec<_>>(),"group":g}).to_string()).unwrap();
    }
}

#[test]
fn group_execution_session_history_remains_available_while_next_task_is_pending() {
    let env = setup(); let g = group(&env, vec![env.owner.clone()]);
    group_send(&env, &g, "first-execution", "处理第一条", vec![]);
    let c = claim(&env);
    run(&env, &c, "result", json!({"status":"succeeded","summary":"已完成"}));
    finish(&env, &c, "completed");
    let first = super::groups::get(&env.conn, g["id"].as_str().unwrap()).unwrap();
    let session = first["members"][0]["sessionId"].as_str().unwrap().to_string();
    group_send(&env, &g, "pending-execution", "处理第二条", vec![]);
    let next = super::groups::get(&env.conn, g["id"].as_str().unwrap()).unwrap();
    assert_eq!(next["members"][0]["taskState"], "ready");
    assert_eq!(next["members"][0]["sessionId"], session);
    assert!(next["members"][0]["executionSessionIds"].as_array().unwrap().iter().any(|id| id == &json!(session)));
}

fn global_env() -> (Connection, RepoDirectory, CapabilityMatrix, String) {
    let conn = crate::wise_db::open_migrated_test_connection();
    let mut cfg = AgentConfig::default();
    cfg.scope = "global".into();
    cfg.run_policy.isolation = "best_effort".into();
    let id = enabled_agent_with(&conn, "全局研究员", &[], cfg);
    let matrix = runtime::load_matrix(&conn).unwrap();
    (conn, RepoDirectory::new(), matrix, id)
}
fn dispatch_global(c: &Connection, repos: &RepoDirectory, matrix: &CapabilityMatrix, id: &str, key: &str) -> requirements::DispatchResult {
    requirements::dispatch_to_agent(c, &DispatchIntentInput {
        request_id:key.into(), agent_id:id.into(),mode:"execute".into(),body:"生成资料报告并记录产物".into(),..Default::default()
    },repos,matrix).unwrap()
}
#[test]
fn global_agent_runs_and_settles_without_a_repository_or_project() {
    let (c,repos,matrix,id)=global_env();
    let directory = std::path::PathBuf::from(runtime::global_workspace(&id).unwrap());
    let saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(directory.join("agent.json")).unwrap()).unwrap();
    assert_eq!(saved["id"], id);
    assert!(directory.join("SOUL.md").is_file());
    assert!(directory.join("AGENTS.md").is_file());
    let (report,passed)=runtime::check_agent(&c,&id,&repos,None,&matrix).unwrap();
    assert!(passed,"{report}");
    let out=dispatch_global(&c,&repos,&matrix,&id,"global-once");
    let replay=dispatch_global(&c,&repos,&matrix,&id,"global-once");
    assert!(replay.replayed);
    assert_eq!(out.requirement_id,replay.requirement_id);
    let req=model::load_requirement(&c,out.requirement_id.as_deref().unwrap()).unwrap();
    assert!(req.owner_project_id.is_none());
    let claim=scheduler::claim_next(&c,&ClaimInput::default(),&repos,&matrix).unwrap().claimed.unwrap();
    assert!(claim.repository.is_none());
    assert!(claim.task.repository_id.is_none());
    assert!(std::path::Path::new(&claim.working_directory).is_dir());
    assert!(claim.prompt.contains("全局智能体任务"));
    assert!(claim.prompt.contains("对于问候或简单问题，直接给出最终回答"));
    assert!(claim.prompt.contains("直接输出完整清晰的最终回答即可"));
    assert!(claim.prompt.contains("\"scope\":\"agent\""));
    assert!(!claim.prompt.contains("发布计划："));
    assert!(!claim.prompt.contains("wise-collab change"));
    assert!(!claim.prompt.contains("## 任务规格"));
    scheduler::record_result(&c,&claim.attempt.id,claim.attempt.fencing_token,&json!({"status":"succeeded","summary":"已生成 report.md"})).unwrap();
    let finished = scheduler::finish_attempt(&c,&FinishInput {attempt_id:claim.attempt.id,fencing_token:claim.attempt.fencing_token,outcome:"completed".into(),reply:Some("报告已完成".into()),..Default::default()}).unwrap();
    assert_eq!(finished.result_json.unwrap()["reply"], "报告已完成");
    assert_eq!(model::load_task(&c,&claim.task.id).unwrap().state,"succeeded");
    assert_eq!(model::load_requirement(&c,&req.id).unwrap().stage,"done");
    assert_eq!(model::load_requirement(&c,&req.id).unwrap().business_status,"done");
    c.execute("UPDATE collab_requirements SET stage='verifying', business_status='verifying' WHERE id=?1", params![req.id]).unwrap();
    scheduler::evaluate_all(&c).unwrap();
    assert_eq!(model::load_requirement(&c,&req.id).unwrap().business_status,"done");
}
#[test]
fn global_workspace_lock_serializes_same_agent_and_isolates_other_agents() {
    let (c,repos,matrix,id)=global_env();
    dispatch_global(&c,&repos,&matrix,&id,"global-a");
    dispatch_global(&c,&repos,&matrix,&id,"global-b");
    let one=scheduler::claim_next(&c,&ClaimInput::default(),&repos,&matrix).unwrap().claimed.unwrap();
    let two=scheduler::claim_next(&c,&ClaimInput::default(),&repos,&matrix).unwrap();
    assert!(two.claimed.is_none());
    assert!(!two.skipped.is_empty());
    assert_ne!(runtime::global_workspace("other-agent").unwrap(),one.working_directory);
}
fn global_rule(id:&str,kind:&str) -> super::automations::Automation {
    super::automations::Automation {id:String::new(),name:"自动报告".into(),agent_id:id.into(),prompt:"整理报告".into(),trigger_kind:kind.into(),interval_minutes:1,event_name:"report.ready".into(),enabled:true,next_run_at:0,revision:0,last_run:None,..Default::default()}
}
#[test]
fn global_automation_schedule_is_durable_coalesced_and_obeys_pause() {
    let (c,repos,_matrix,id)=global_env();
    let rule=super::automations::save(&c,&global_rule(&id,"interval")).unwrap();
    c.execute("UPDATE agent_automations SET next_run_at=1 WHERE id=?1",params![rule.id]).unwrap();
    c.execute("INSERT INTO app_settings(key,value) VALUES('wise.automation.pause.v1','{\"global\":true}')",[]).unwrap();
    assert_eq!(super::automations::tick(&c,&repos).unwrap(),0);
    c.execute("DELETE FROM app_settings",[]).unwrap();
    assert_eq!(super::automations::tick(&c,&repos).unwrap(),1);
    assert_eq!(super::automations::tick(&c,&repos).unwrap(),0);
    let updated=super::automations::list(&c).unwrap().pop().unwrap();
    assert!(updated.next_run_at>super::util::now_ms());
    assert!(updated.last_run.unwrap()["requirementId"].is_string());
    let first=super::automations::run_now(&c,&rule.id,"run-once",&repos).unwrap();
    assert_eq!(first,super::automations::run_now(&c,&rule.id,"run-once",&repos).unwrap());
}
#[test]
fn global_automation_events_are_deduplicated_and_do_not_feed_back() {
    let (c,repos,_matrix,id)=global_env();
    let rule=super::automations::save(&c,&global_rule(&id,"event")).unwrap();
    let payload=json!({"url":"https://example.com"});
    super::automations::enqueue_event(&c,"event-1","report.ready",&payload,None).unwrap();
    super::automations::enqueue_event(&c,"event-1","report.ready",&payload,None).unwrap();
    super::automations::enqueue_event(&c,"other","unrelated",&payload,None).unwrap();
    assert_eq!(super::automations::tick(&c,&repos).unwrap(),1);
    assert_eq!(super::automations::tick(&c,&repos).unwrap(),0);
    assert!(super::automations::enqueue_event(&c,"event-1","report.ready",&json!({}),None).is_err());
    let latest=super::automations::list(&c).unwrap().pop().unwrap();
    let req=latest.last_run.unwrap()["requirementId"].as_str().unwrap().to_string();
    super::events::append_event(&c,&req,"report.ready",payload,None,None).unwrap();
    assert_eq!(super::automations::tick(&c,&repos).unwrap(),0);
    super::automations::delete(&c,&rule.id).unwrap();
    assert!(model::load_requirement(&c,&req).is_ok());
}
#[test]
fn global_automation_records_dispatch_failure_without_partial_tasks() {
    let (c,repos,_matrix,id)=global_env();
    let rule=super::automations::save(&c,&global_rule(&id,"interval")).unwrap();
    let profile=agents::get_agent(&c,&id).unwrap();
    agents::set_agent_status(&c,&id,"disable",profile.row_version).unwrap();
    assert!(super::automations::run_now(&c,&rule.id,"disabled",&repos).unwrap().is_none());
    let rule=super::automations::list(&c).unwrap().pop().unwrap();
    assert!(rule.last_run.unwrap()["error"].is_string());
    let tasks:i64=c.query_row("SELECT COUNT(*) FROM collab_tasks",[],|r|r.get(0)).unwrap();
    assert_eq!(tasks,0);
}

#[test]
fn global_dispatch_model_override_reaches_claimed_manifest() {
    let (c, repos, matrix, id) = global_env();
    let input = DispatchIntentInput { request_id: "global-model".into(), agent_id: id, mode: "execute".into(), body: "生成日报".into(), model_override: Some("test-model".into()), ..Default::default() };
    requirements::dispatch_to_agent(&c, &input, &repos, &matrix).unwrap();
    let claimed = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    assert_eq!(claimed.manifest.model.as_deref(), Some("test-model"));
    let mut changed = input.clone();
    changed.model_override = Some("other-model".into());
    assert_eq!(requirements::dispatch_to_agent(&c, &changed, &repos, &matrix).unwrap_err().code, codes::REQUEST_ID_REUSED);
}

#[test]
fn global_dispatch_engine_override_reaches_claimed_manifest() {
    let (c, repos, matrix, id) = global_env();
    let input = DispatchIntentInput { request_id: "global-engine".into(), agent_id: id, mode: "execute".into(), body: "生成日报".into(), engine_override: Some("codex-rpc".into()), model_override: Some("test-model".into()), ..Default::default() };
    requirements::dispatch_to_agent(&c, &input, &repos, &matrix).unwrap();
    let claimed = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    assert_eq!(claimed.manifest.engine_id, "codex-rpc");
    assert_eq!(claimed.manifest.model.as_deref(), Some("test-model"));
    let mut changed = input.clone();
    changed.engine_override = Some("claude".into());
    assert_eq!(requirements::dispatch_to_agent(&c, &changed, &repos, &matrix).unwrap_err().code, codes::REQUEST_ID_REUSED);
    changed.request_id = "invalid-engine".into();
    changed.engine_override = Some("invalid".into());
    assert!(requirements::dispatch_to_agent(&c, &changed, &repos, &matrix).is_err());
}

#[test]
fn global_revision_requeues_the_same_task_without_creating_a_repository_plan() {
    let (c,repos,matrix,id)=global_env();
    let req=dispatch_global(&c,&repos,&matrix,&id,"global-revise").requirement_id.unwrap();
    let task=model::list_tasks(&c,&req,true).unwrap().pop().unwrap();
    c.execute("UPDATE collab_tasks SET state='succeeded' WHERE id=?1",params![task.id]).unwrap();
    requirements::dispatch_to_agent(&c,&DispatchIntentInput {
        request_id:"global-revise-more".into(), agent_id:id,mode:"execute".into(),body:"再增加英文摘要".into(),requirement_id:Some(req.clone()),..Default::default()
    },&repos,&matrix).unwrap();
    let tasks=model::list_tasks(&c,&req,true).unwrap();
    assert_eq!(tasks.len(),1);
    assert_eq!(tasks[0].state,"ready");
    assert!(tasks[0].spec["goal"].as_str().unwrap().contains("再增加英文摘要"));
    assert_eq!(tasks[0].spec_revision,task.spec_revision+1);
    assert!(scheduler::claim_next(&c,&ClaimInput::default(),&repos,&matrix).unwrap().claimed.is_some());
}
#[test]
fn legacy_unbound_agents_do_not_silently_gain_global_execution() {
    let c=crate::wise_db::open_migrated_test_connection();
    let id=enabled_agent(&c,"旧仓库身份",&[],vec![]);
    let repos=RepoDirectory::new();
    let matrix=runtime::load_matrix(&c).unwrap();
    let out=requirements::dispatch_to_agent(&c,&DispatchIntentInput { request_id:"legacy-unbound".into(),agent_id:id,mode:"execute".into(),body:"执行".into(),..Default::default() },&repos,&matrix);
    assert_eq!(out.unwrap_err().code,codes::AMBIGUOUS_TARGET);
}

#[test]
fn global_agent_uses_saved_rules_skills_and_mcp_on_next_execution() {
    let (c, repos, matrix, id) = global_env();
    let profile = agents::get_agent(&c, &id).unwrap();
    let directory = std::path::PathBuf::from(runtime::global_workspace(&id).unwrap());
    let skill_dir = directory.join("test-skill");
    std::fs::create_dir_all(&skill_dir).unwrap();
    let skill_path = skill_dir.join("SKILL.md");
    std::fs::write(&skill_path, "# Report skill\nProduce a report.").unwrap();
    let mut config = profile.draft.clone();
    config.engine_id = "claude".into();
    config.soul_md = "GLOBAL_SOUL_TEST".into();
    config.agents_md = "GLOBAL_RULES_TEST".into();
    config.skill_bindings = vec![agents::SkillBinding {
        id: "report-test".into(), label: "报告技能".into(), required: true,
        source_path: Some(skill_path.to_string_lossy().into_owned()), ..Default::default()
    }];
    let mcp_path = directory.join("test-mcp.json");
    std::fs::write(&mcp_path, r#"{"mcpServers":{"report-mcp-test":{"command":"echo","args":[]}}}"#).unwrap();
    config.mcp_bindings = vec![agents::McpBinding {
        server_id: "report-mcp-test".into(), label: "报告工具".into(), source_path: Some(mcp_path.to_string_lossy().into_owned()), ..Default::default()
    }];
    agents::update_agent(&c, agents::UpdateAgentInput {
        agent_id: id.clone(), expected_row_version: profile.row_version,
        draft: Some(config), ..Default::default()
    }).unwrap();
    let local_skill = directory.join("skills/conversation-created/SKILL.md");
    std::fs::create_dir_all(local_skill.parent().unwrap()).unwrap();
    std::fs::write(&local_skill, "# Created via conversation").unwrap();
    std::fs::write(directory.join("AGENTS.md"), "CONVERSATION_RULES_TEST").unwrap();
    dispatch_global(&c, &repos, &matrix, &id, "saved-config-execution");
    let result = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap();
    assert!(result.claimed.is_some(), "{}", serde_json::to_string(&result).unwrap());
    let claim = result.claimed.unwrap();
    assert!(claim.spawn.append_system_prompt.contains("GLOBAL_SOUL_TEST"));
    assert!(claim.spawn.append_system_prompt.contains("CONVERSATION_RULES_TEST"));
    assert!(claim.spawn.append_system_prompt.contains(local_skill.to_str().unwrap()));
    assert!(claim.spawn.append_system_prompt.contains(skill_path.to_str().unwrap()));
    assert!(claim.spawn.add_dirs.contains(&skill_dir.to_string_lossy().into_owned()));
    assert!(claim.spawn.mcp_extra_config_paths.contains(&mcp_path.to_string_lossy().into_owned()));
    assert_eq!(std::fs::read_to_string(directory.join("AGENTS.md")).unwrap(), "CONVERSATION_RULES_TEST");
}

#[test]
fn peer_send_crosses_group_and_project_boundaries_with_authenticated_identity_and_replay() {
    let env = setup();
    let g = group(&env, vec![env.owner.clone()]);
    group_send(&env, &g, "start-peer", "联系其他项目", vec![env.owner.clone()]);
    let c = claim(&env);
    let payload = json!({"requestId":"cross-project", "agentId":env.ops, "senderAgentId":"forged", "content":"请检查部署状态"});
    let first = run(&env, &c, "agent-send", payload.clone());
    assert_eq!(first["agentId"], env.ops);
    let reply = run(&env, &c, "agent-replies", json!({"requestId":"cross-project"}));
    assert_eq!(reply["requirementId"], first["requirementId"]);
    assert!(run_err(&env, &c, "agent-replies", json!({"requestId":"unknown"})).message.contains("没有"));
    let requirement = model::load_requirement(&env.conn, first["requirementId"].as_str().unwrap()).unwrap();
    assert_eq!(requirement.body, "请检查部署状态");
    assert!(!requirement.body.contains("forged"));
    assert_eq!(run(&env, &c, "agent-send", payload)["replayed"], true);
    assert_eq!(run_err(&env, &c, "agent-send", json!({"requestId":"cross-project", "agentId":env.ops,"content":"different"})).code, codes::REQUEST_ID_REUSED);
    assert_eq!(run_err(&env, &c, "agent-send", json!({"requestId":"self", "agentId":env.owner,"content":"loop"})).code, codes::INVALID_PAYLOAD);
    let receiver = claim(&env);
    let p = agents::get_agent(&env.conn, &env.ops).unwrap();
    agents::update_agent(&env.conn, agents::UpdateAgentInput {
        agent_id: env.ops.clone(), expected_row_version: p.row_version,
        name: Some("更新后的运维".into()), ..Default::default()
    }).unwrap();
    let directory = run(&env, &c, "directory", json!({}));
    assert!(directory["agents"].as_array().unwrap().iter().any(|a| a["name"] == "更新后的运维"));
    let sent = run(&env, &c, "agent-replies", json!({}));
    let message_id = sent["messages"][0]["messageId"].as_str().unwrap();
    assert_eq!(run(&env, &c, "agent-replies", json!({"requestId":message_id}))["requirementId"], first["requirementId"]);
    assert!(run_err(&env, &receiver, "agent-replies", json!({"requestId":message_id})).message.contains("没有"));
    let incoming = run(&env, &receiver, "agent-incoming", json!({}));
    assert_eq!(incoming["messages"][0]["senderAgentId"], env.owner);
    assert_eq!(incoming["messages"][0]["content"], "请检查部署状态");
    scheduler::finish_attempt(&env.conn, &FinishInput {
        attempt_id: receiver.attempt.id.clone(), fencing_token: receiver.attempt.fencing_token,
        outcome: "error".into(), reply: Some("部署检查需要凭据".into()), ..Default::default()
    }).unwrap();
    let response = run(&env, &c, "agent-replies", json!({"requestId":"cross-project"}));
    assert!(response["replies"].as_array().unwrap().iter().any(|r| r["result"]["reply"] == "部署检查需要凭据"));
    let lineage: (String, String) = env.conn.query_row(
        "SELECT origin_session_id,origin_message_id FROM agent_dispatch_intents WHERE request_id=?1",
        params![format!("peer:{}:cross-project", c.task.id)], |r| Ok((r.get(0)?,r.get(1)?)),
    ).unwrap();
    assert_eq!(lineage, ("wise-peer".into(), c.task.id.clone()));
    // Even corrupt/cyclic lineage terminates at the server-side hop budget.
    env.conn.execute("UPDATE agent_dispatch_intents SET requirement_id=?1 WHERE request_id=?2",
        params![c.attempt.requirement_id, format!("peer:{}:cross-project", c.task.id)]).unwrap();
    assert_eq!(run_err(&env, &c, "agent-send", json!({"requestId":"too-deep","agentId":env.ops,"content":"stop"})).code, codes::BUDGET_EXHAUSTED);
    run(&env, &c, "result", json!({"status":"succeeded","summary":"已联系"}));
    finish(&env, &c, "completed");
    assert_eq!(run_err(&env, &c, "directory", json!({})).code, codes::STALE_ATTEMPT);
}

#[test]
fn global_and_repository_agents_discover_and_message_each_other() {
    let env = setup();
    let global = enabled_agent_with(&env.conn, "全局通讯员", &[], AgentConfig {
        scope: "global".into(),
        run_policy: agents::RunPolicy { isolation: "best_effort".into(), ..Default::default() },
        ..Default::default()
    });
    requirements::dispatch_to_agent(&env.conn, &DispatchIntentInput {
        request_id: "global-directory-start".into(), agent_id: global.clone(),
        mode: "execute".into(), body: "查询目录并联系仓库".into(), ..Default::default()
    }, &env.repos, &env.matrix).unwrap();
    let caller = claim(&env);
    let directory = run(&env, &caller, "directory", json!({}));
    assert_eq!(directory["repositories"].as_array().unwrap().len(), env.repos.len());
    for id in [&global, &env.owner, &env.backend, &env.ops] {
        assert!(directory["agents"].as_array().unwrap().iter().any(|a| a["id"] == *id));
    }
    run(&env, &caller, "agent-send", json!({"requestId":"to-repo","agentId":env.ops,"content":"请回复全局通讯员"}));
    let receiver = claim(&env);
    assert_eq!(run(&env, &receiver, "agent-incoming", json!({}))["messages"][0]["senderAgentId"], global);
    run(&env, &receiver, "agent-send", json!({"requestId":"to-global","agentId":global,"content":"仓库收到消息"}));
    let return_dispatch = run(&env, &receiver, "agent-replies", json!({"requestId":"to-global"}));
    let returned = model::load_requirement(&env.conn, return_dispatch["requirementId"].as_str().unwrap()).unwrap();
    assert_eq!(returned.owner_agent_id.as_deref(), Some(global.as_str()));
    assert_eq!(returned.body, "仓库收到消息");
}

#[test]
fn discussion_identity_is_bound_to_the_published_agent_and_can_be_revoked() {
    let env = setup();
    let (id, secret) = super::discussion_identity::issue(&env.conn, &env.owner).unwrap();
    assert_eq!(super::discussion_identity::authorize(&env.conn, &id, &secret).unwrap(), env.owner);
    assert_eq!(super::discussion_identity::authorize(&env.conn, &id, "forged").unwrap_err().code, codes::FORBIDDEN);
    super::bridge::write_discussion_credentials(&id, &secret).unwrap();
    let credential_path = super::bridge::collab_dir().unwrap().join("discussions").join(format!("{id}.json"));
    assert!(credential_path.exists());
    super::discussion_identity::revoke(&id);
    assert!(!credential_path.exists());
    assert_eq!(super::discussion_identity::authorize(&env.conn, &id, &secret).unwrap_err().code, codes::FORBIDDEN);
}

#[test]
fn discussion_sends_persistent_messages_and_receiver_can_authenticate_sender() {
    let env = setup();
    let (id, secret) = super::discussion_identity::issue(&env.conn, &env.owner).unwrap();
    let sender = super::discussion_identity::authorize(&env.conn, &id, &secret).unwrap();
    let directory=super::discussion_identity::command(&env.conn,&env.repos,&sender,"directory",&json!({})).unwrap();
    assert_eq!(directory["selfAgentId"],env.owner);
    assert_eq!(directory["repositories"].as_array().unwrap().len(),env.repos.len());
    assert!(directory["agents"].as_array().unwrap().iter().any(|a|a["id"]==env.ops));
    let payload = json!({"requestId":"discussion-send", "agentId":env.ops,"content":"请核查运维状态"});
    let sent = super::discussion_identity::command(&env.conn,&env.repos,&sender,"agent-send",&payload).unwrap();
    assert_eq!(super::discussion_identity::command(&env.conn,&env.repos,&sender,"agent-send",&payload).unwrap()["replayed"], true);
    let receiver = claim(&env);
    let incoming = run(&env,&receiver,"agent-incoming",json!({}));
    assert_eq!(incoming["messages"][0]["senderAgentId"], env.owner);
    assert_eq!(incoming["messages"][0]["content"], "请核查运维状态");
    let reply = super::discussion_identity::command(&env.conn,&env.repos,&sender,"agent-replies",&json!({"requestId":"discussion-send"})).unwrap();
    assert_eq!(reply["requirementId"],sent["requirementId"]);
    assert!(super::discussion_identity::command(&env.conn,&env.repos,&env.ops,"agent-replies",&json!({"requestId":"discussion-send"})).is_err());
    assert!(super::discussion_identity::command(&env.conn,&env.repos,&sender,"plan",&json!({})).is_err());
}

#[test]
fn discussion_identity_is_invalidated_when_agent_authorization_changes() {
    let env = setup();
    let (id,secret)=super::discussion_identity::issue(&env.conn,&env.owner).unwrap();
    env.conn.execute("UPDATE repository_agent_profiles SET auth_version=auth_version+1 WHERE id=?1",params![env.owner]).unwrap();
    assert_eq!(super::discussion_identity::authorize(&env.conn,&id,&secret).unwrap_err().code,codes::FORBIDDEN);
}

#[test]
fn global_agent_settles_without_explicit_result_when_reply_is_present() {
    let (c, repos, matrix, id) = global_env();
    let out = dispatch_global(&c, &repos, &matrix, &id, "global-direct-reply");
    let req_id = out.requirement_id.unwrap();
    let claim = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    // Complete with a normal reply and NO wise-collab result call.
    let finished = scheduler::finish_attempt(&c, &FinishInput {
        attempt_id: claim.attempt.id.clone(),
        fencing_token: claim.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("你好！我可以帮你整理日报。".into()),
        ..Default::default()
    }).unwrap();
    assert_eq!(finished.result.as_deref(), Some("succeeded"));
    assert_eq!(finished.result_json.unwrap()["reply"], "你好！我可以帮你整理日报。");
    let task = model::load_task(&c, &claim.task.id).unwrap();
    assert_eq!(task.state, "succeeded");
    assert_eq!(task.failure_count, 0);
    assert_eq!(model::load_requirement(&c, &req_id).unwrap().business_status, "done");

    // Empty reply without wise-collab result should still fail so broken sessions are caught.
    let out_empty = dispatch_global(&c, &repos, &matrix, &id, "global-empty-reply");
    let _req_empty = out_empty.requirement_id.unwrap();
    let claim2 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    let finished2 = scheduler::finish_attempt(&c, &FinishInput {
        attempt_id: claim2.attempt.id.clone(),
        fencing_token: claim2.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("   ".into()),
        ..Default::default()
    }).unwrap();
    assert_eq!(finished2.result.as_deref(), Some("failed"));
}

#[test]
fn global_agent_carries_multi_turn_conversation_and_respects_new_session_boundary() {
    let (c, repos, matrix, id) = global_env();
    // Turn 1
    let r1 = requirements::dispatch_to_agent(&c, &DispatchIntentInput {
        request_id: "turn-1".into(),
        agent_id: id.clone(),
        mode: "execute".into(),
        body: "帮我记住今天完成了登录重构".into(),
        ..Default::default()
    }, &repos, &matrix).unwrap().requirement_id.unwrap();
    let c1 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    scheduler::finish_attempt(&c, &FinishInput {
        attempt_id: c1.attempt.id,
        fencing_token: c1.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("好的，已记录今天完成了登录重构。".into()),
        ..Default::default()
    }).unwrap();

    // Automation run in between should NOT pollute interactive conversation history.
    let rule = super::automations::save(&c, &global_rule(&id, "interval")).unwrap();
    let _auto_req = super::automations::run_now(&c, &rule.id, "auto-between", &repos).unwrap().unwrap();
    let c_auto = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    assert!(!c_auto.prompt.contains("帮我记住今天完成了登录重构"));
    scheduler::finish_attempt(&c, &FinishInput {
        attempt_id: c_auto.attempt.id,
        fencing_token: c_auto.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("自动化输出内容".into()),
        ..Default::default()
    }).unwrap();

    // Turn 2 in same conversation should see Turn 1, NOT automation output.
    requirements::dispatch_to_agent(&c, &DispatchIntentInput {
        request_id: "turn-2".into(),
        agent_id: id.clone(),
        mode: "execute".into(),
        body: "把它整理成英文周报".into(),
        ..Default::default()
    }, &repos, &matrix).unwrap();
    let c2 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    assert!(c2.prompt.contains("## 近期对话上下文"));
    assert!(c2.prompt.contains("帮我记住今天完成了登录重构"));
    assert!(c2.prompt.contains("好的，已记录今天完成了登录重构。"));
    assert!(!c2.prompt.contains("自动化输出内容"));
    assert_eq!(c2.attempt.input_manifest["recentConversation"].as_array().unwrap().len(), 1);
    assert_eq!(c2.attempt.input_manifest["recentConversation"][0], r1);
    scheduler::finish_attempt(&c, &FinishInput {
        attempt_id: c2.attempt.id,
        fencing_token: c2.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("Completed login refactor today.".into()),
        ..Default::default()
    }).unwrap();

    // Turn 3 after "New Conversation" sets conversation_since_ms in the future of prior turns.
    let future_boundary = super::util::now_ms() + 10_000;
    requirements::dispatch_to_agent(&c, &DispatchIntentInput {
        request_id: "turn-3".into(),
        agent_id: id.clone(),
        mode: "execute".into(),
        body: "开始全新话题".into(),
        conversation_since_ms: Some(future_boundary),
        ..Default::default()
    }, &repos, &matrix).unwrap();
    let c3 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    assert!(!c3.prompt.contains("## 近期对话上下文"));
    assert!(!c3.prompt.contains("帮我记住今天完成了登录重构"));
    assert!(c3.attempt.input_manifest["recentConversation"].as_array().unwrap().is_empty());
}

#[test]
fn global_agent_memory_defaults_to_agent_scope_and_auto_promotes_on_success() {
    let (c, repos, matrix, id) = global_env();
    dispatch_global(&c, &repos, &matrix, &id, "global-mem-1");
    let claim = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    // Call bridge memory command WITHOUT specifying scope — should default to "agent" for global agents!
    let att = model::load_attempt(&c, &claim.attempt.id).unwrap();
    let saved = match agent_command(
        &c,
        &repos,
        &att,
        "memory",
        &json!({ "content": "用户偏好：日报固定按「已完成 / 进行中 / 风险」三段式输出" }),
    ).unwrap() {
        Step::Done(v) => v,
        _ => panic!("memory command should complete synchronously"),
    };
    assert_eq!(saved["scope"], "agent");
    assert_eq!(saved["trust"], "candidate");

    // Finish global task cleanly -> candidate memory auto-promotes to verified.
    scheduler::finish_attempt(&c, &FinishInput {
        attempt_id: claim.attempt.id,
        fencing_token: claim.attempt.fencing_token,
        outcome: "completed".into(),
        reply: Some("已记住你的日报格式偏好。".into()),
        ..Default::default()
    }).unwrap();
    let mems = super::memory::list_memories(&c, &id, false).unwrap();
    assert_eq!(mems.len(), 1);
    assert_eq!(mems[0].trust, "verified");

    // New conversation still retrieves verified long-term memory!
    requirements::dispatch_to_agent(&c, &DispatchIntentInput {
        request_id: "global-mem-2".into(),
        agent_id: id.clone(),
        mode: "execute".into(),
        body: "帮我写今天日报".into(),
        conversation_since_ms: Some(super::util::now_ms() + 10_000),
        ..Default::default()
    }, &repos, &matrix).unwrap();
    let claim2 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix).unwrap().claimed.unwrap();
    assert!(claim2.prompt.contains("三段式输出"));
}

#[test]
fn global_agent_workspace_markdown_syncs_for_editor_and_rollback() {
    let (c, _repos, _matrix, id) = global_env();
    let dir = std::path::PathBuf::from(runtime::global_workspace(&id).unwrap());
    let profile = agents::get_agent(&c, &id).unwrap();
    let mut cfg = profile.draft.clone();
    cfg.agents_md = "V1_RULES".into();
    let updated = agents::update_agent(&c, agents::UpdateAgentInput {
        agent_id: id.clone(),
        expected_row_version: profile.row_version,
        draft: Some(cfg),
        ..Default::default()
    }).unwrap();
    let v1_rev = updated.active_revision;

    // Simulate agent self-evolving AGENTS.md in conversation.
    std::fs::write(dir.join("AGENTS.md"), "SELF_EVOLVED_RULES").unwrap();
    let mut loaded = agents::get_agent(&c, &id).unwrap();
    agents::sync_global_workspace_markdown(&id, &mut loaded);
    assert_eq!(loaded.draft.agents_md, "SELF_EVOLVED_RULES");

    // Renaming metadata without draft must NOT overwrite disk AGENTS.md.
    let renamed = agents::update_agent(&c, agents::UpdateAgentInput {
        agent_id: id.clone(),
        expected_row_version: loaded.row_version,
        name: Some("日报助手 Pro".into()),
        ..Default::default()
    }).unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("AGENTS.md")).unwrap(), "SELF_EVOLVED_RULES");

    // Rolling back to v1 restores V1_RULES on disk.
    agents::rollback_agent(&c, &id, v1_rev, renamed.row_version).unwrap();
    assert_eq!(std::fs::read_to_string(dir.join("AGENTS.md")).unwrap(), "V1_RULES");
}

#[test]
fn bot_threads_isolate_multi_turn_context_and_auto_title() {
    let (c, repos, matrix, id) = global_env();
    let t1 = super::bot_workbench::create_thread(&c, &id, "新对话", "chat", None).unwrap();
    let t2 = super::bot_workbench::create_thread(&c, &id, "竞品跟踪", "chat", None).unwrap();

    // Turn 1 in thread 1
    let d1 = requirements::dispatch_to_agent(
        &c,
        &DispatchIntentInput {
            request_id: "thr-1-turn-1".into(),
            agent_id: id.clone(),
            mode: "execute".into(),
            body: "请帮我调研 A 公司定价".into(),
            thread_id: Some(t1.id.clone()),
            ..Default::default()
        },
        &repos,
        &matrix,
    )
    .unwrap();
    let claim1 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix)
        .unwrap()
        .claimed
        .unwrap();
    scheduler::finish_attempt(
        &c,
        &FinishInput {
            attempt_id: claim1.attempt.id.clone(),
            fencing_token: claim1.attempt.fencing_token,
            outcome: "completed".into(),
            reply: Some("A 公司定价为 $20/月".into()),
            ..Default::default()
        },
    )
    .unwrap();

    // Thread 1 auto-titled from first prompt
    let refreshed_t1 = super::bot_workbench::get_thread(&c, &t1.id).unwrap();
    assert!(refreshed_t1.title.contains("A 公司定价"));
    assert_eq!(refreshed_t1.requirement_ids, vec![d1.requirement_id.unwrap()]);

    // Turn 1 in thread 2 must NOT see thread 1's conversation
    requirements::dispatch_to_agent(
        &c,
        &DispatchIntentInput {
            request_id: "thr-2-turn-1".into(),
            agent_id: id.clone(),
            mode: "execute".into(),
            body: "分析 B 公司产品".into(),
            thread_id: Some(t2.id.clone()),
            ..Default::default()
        },
        &repos,
        &matrix,
    )
    .unwrap();
    let claim2 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix)
        .unwrap()
        .claimed
        .unwrap();
    assert!(!claim2.prompt.contains("A 公司定价为 $20/月"));
    scheduler::finish_attempt(
        &c,
        &FinishInput {
            attempt_id: claim2.attempt.id.clone(),
            fencing_token: claim2.attempt.fencing_token,
            outcome: "completed".into(),
            reply: Some("B 公司主打免费增值".into()),
            ..Default::default()
        },
    )
    .unwrap();

    // Turn 2 in thread 1 MUST see thread 1's prior turn, and NOT thread 2's
    requirements::dispatch_to_agent(
        &c,
        &DispatchIntentInput {
            request_id: "thr-1-turn-2".into(),
            agent_id: id.clone(),
            mode: "execute".into(),
            body: "再对比它的企业版".into(),
            thread_id: Some(t1.id.clone()),
            ..Default::default()
        },
        &repos,
        &matrix,
    )
    .unwrap();
    let claim3 = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix)
        .unwrap()
        .claimed
        .unwrap();
    assert!(claim3.prompt.contains("A 公司定价为 $20/月"));
    assert!(!claim3.prompt.contains("B 公司主打免费增值"));

    // Pin & archive work cleanly
    let pinned = super::bot_workbench::update_thread(
        &c,
        &super::bot_workbench::UpdateThreadInput {
            thread_id: t2.id.clone(),
            pinned: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    assert!(pinned.pinned);
    let listed = super::bot_workbench::list_threads(&c, &id, false).unwrap();
    assert_eq!(listed[0].id, t2.id);
}

#[test]
fn bot_routines_support_cron_webhook_isolated_threads_and_token_rotation() {
    let (c, repos, _matrix, id) = global_env();

    // Cron routine
    let cron_rule = super::automations::save(
        &c,
        &super::automations::Automation {
            name: "每日早报".into(),
            agent_id: id.clone(),
            prompt: "输出今日简报".into(),
            trigger_kind: "cron".into(),
            schedule_expr: "0 9 * * *".into(),
            isolate_thread: true,
            enabled: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(cron_rule.next_run_at > super::util::now_ms());
    c.execute("UPDATE agent_automations SET next_run_at=1 WHERE id=?1", params![cron_rule.id]).unwrap();
    assert_eq!(super::automations::tick(&c, &repos).unwrap(), 1);
    let cron_runs = super::automations::list_runs(&c, &cron_rule.id, 10).unwrap();
    assert_eq!(cron_runs.len(), 1);
    let routine_thread_id = cron_runs[0].thread_id.clone().expect("isolated routine thread created");
    let routine_thread = super::bot_workbench::get_thread(&c, &routine_thread_id).unwrap();
    assert_eq!(routine_thread.kind, "routine");
    assert_eq!(routine_thread.automation_id.as_deref(), Some(cron_rule.id.as_str()));

    // Webhook routine
    let wh_rule = super::automations::save(
        &c,
        &super::automations::Automation {
            name: "GitHub Issue 告警".into(),
            agent_id: id.clone(),
            prompt: "分析告警载荷并总结".into(),
            trigger_kind: "webhook".into(),
            isolate_thread: true,
            enabled: true,
            ..Default::default()
        },
    )
    .unwrap();
    let token = wh_rule.webhook_token.clone().expect("webhook token generated");
    assert!(token.starts_with("whk_"));

    let out1 = super::automations::trigger_webhook(
        &c,
        &token,
        Some("gh-evt-42"),
        &json!({ "issue": 42, "severity": "high" }),
        &repos,
    )
    .unwrap();
    assert!(!out1.replayed);
    assert!(out1.requirement_id.is_some());
    assert!(out1.thread_id.is_some());

    // Idempotent replay with same event_id
    let out2 = super::automations::trigger_webhook(
        &c,
        &token,
        Some("gh-evt-42"),
        &json!({ "issue": 42, "severity": "high" }),
        &repos,
    )
    .unwrap();
    assert!(out2.replayed);
    assert_eq!(out1.requirement_id, out2.requirement_id);

    // Token rotation invalidates old token
    let rotated = super::automations::rotate_webhook_token(&c, &wh_rule.id).unwrap();
    let new_token = rotated.webhook_token.unwrap();
    assert_ne!(new_token, token);
    assert!(super::automations::trigger_webhook(&c, &token, None, &json!({}), &repos).is_err());
    assert!(super::automations::trigger_webhook(&c, &new_token, None, &json!({}), &repos).is_ok());
}

#[test]
fn bot_workspace_files_and_local_skills_enforce_containment() {
    let (_c, _repos, _matrix, id) = global_env();

    // Write & read normal file
    let written = super::bot_workbench::write_workspace_file(&id, "notes/brief.md", "# 日报\n一切正常").unwrap();
    assert_eq!(written.relative_path, "notes/brief.md");
    assert_eq!(written.content, "# 日报\n一切正常");

    let entries = super::bot_workbench::list_workspace_files(&id, "notes").unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "brief.md");

    // Path traversal & protected agent.json must be rejected
    assert!(super::bot_workbench::read_workspace_file(&id, "../escape.txt").is_err());
    assert!(super::bot_workbench::write_workspace_file(&id, "../../pwn.txt", "x").is_err());
    assert!(super::bot_workbench::delete_workspace_file(&id, "agent.json").is_err());

    // Save, list, and delete Bot-local skill
    let skill = super::bot_workbench::save_bot_local_skill(&super::bot_workbench::SaveBotLocalSkillInput {
        agent_id: id.clone(),
        slug: "daily-briefing".into(),
        name: "每日简报流程".into(),
        description: "每日 9 点汇总进展并发送摘要".into(),
        content: "# 步骤\n1. 读取今日更新\n2. 输出中文要点".into(),
    })
    .unwrap();
    assert_eq!(skill.slug, "daily-briefing");
    assert_eq!(skill.name, "每日简报流程");
    assert!(skill.content.contains("description:"));
    assert_eq!(super::bot_workbench::list_bot_local_skills(&id).unwrap().len(), 1);

    super::bot_workbench::delete_bot_local_skill(&id, "daily-briefing").unwrap();
    assert!(super::bot_workbench::list_bot_local_skills(&id).unwrap().is_empty());
}

#[test]
fn bot_approvals_pause_high_risk_actions_and_auto_continue_in_thread() {
    let (c, repos, matrix, id) = global_env();
    let thread = super::bot_workbench::create_thread(&c, &id, "客户邮件跟进", "chat", None).unwrap();

    // Configure strict approval policy with custom guardrail
    let profile = agents::get_agent(&c, &id).unwrap();
    let mut cfg = profile.draft.clone();
    cfg.approval_policy.mode = "strict".into();
    cfg.approval_policy.custom_guardrails = "绝不自动发送对外邮件".into();
    agents::update_agent(
        &c,
        agents::UpdateAgentInput {
            agent_id: id.clone(),
            expected_row_version: profile.row_version,
            draft: Some(cfg),
            ..Default::default()
        },
    )
    .unwrap();

    requirements::dispatch_to_agent(
        &c,
        &DispatchIntentInput {
            request_id: "appr-test-1".into(),
            agent_id: id.clone(),
            mode: "execute".into(),
            body: "准备给客户发送报价单".into(),
            thread_id: Some(thread.id.clone()),
            ..Default::default()
        },
        &repos,
        &matrix,
    )
    .unwrap();
    let claim = scheduler::claim_next(&c, &ClaimInput::default(), &repos, &matrix)
        .unwrap()
        .claimed
        .unwrap();
    // Guardrail policy is injected into system prompt
    assert!(claim.spawn.append_system_prompt.contains("绝不自动发送对外邮件"));
    assert!(claim.spawn.append_system_prompt.contains("approval-request"));

    // Running Bot calls approval-request via bridge
    let Step::Done(created_val) = agent_command(
        &c,
        &repos,
        &claim.attempt,
        "approval-request",
        &json!({
            "category": "external_message",
            "riskLevel": "high",
            "title": "向客户发送报价邮件",
            "actionSummary": "收件人 alice@example.com，金额 ¥50,000",
            "payload": { "to": "alice@example.com" }
        }),
    )
    .unwrap() else {
        panic!("expected Done");
    };
    let approval_id = created_val["id"].as_str().unwrap().to_string();
    assert_eq!(created_val["status"], "pending");
    assert_eq!(created_val["threadId"], thread.id);

    // User approves with auto_continue=true → dispatches follow-up in the exact same thread!
    let decided = super::bot_workbench::decide_approval(
        &c,
        &super::bot_workbench::DecideApprovalInput {
            approval_id: approval_id.clone(),
            decision: "approved".into(),
            note: "确认无误，可以发出".into(),
            auto_continue: true,
        },
        &repos,
    )
    .unwrap();
    assert_eq!(decided.approval.status, "approved");
    let follow_req_id = decided.continued_requirement_id.expect("auto-continued requirement");
    let refreshed_thread = super::bot_workbench::get_thread(&c, &thread.id).unwrap();
    assert!(refreshed_thread.requirement_ids.contains(&follow_req_id));
    assert_eq!(refreshed_thread.pending_approvals, 0);
}

#[test]
fn bot_blueprint_export_strips_secrets_and_import_restores_skills_and_paused_routines() {
    let (c, _repos, _matrix, id) = global_env();

    // Add MCP with secret ref, local skill, and webhook routine
    let profile = agents::get_agent(&c, &id).unwrap();
    let mut cfg = profile.draft.clone();
    cfg.mcp_bindings.push(agents::McpBinding {
        server_id: "slack".into(),
        label: "Slack".into(),
        tools: vec!["post_message".into()],
        credential_ref: Some("secret-token-xyz".into()),
        required: false,
        source_path: Some("/Users/private/.mcp.json".into()),
    });
    agents::update_agent(
        &c,
        agents::UpdateAgentInput {
            agent_id: id.clone(),
            expected_row_version: profile.row_version,
            draft: Some(cfg),
            ..Default::default()
        },
    )
    .unwrap();

    super::bot_workbench::save_bot_local_skill(&super::bot_workbench::SaveBotLocalSkillInput {
        agent_id: id.clone(),
        slug: "triage-sop".into(),
        name: "分拣 SOP".into(),
        description: "按紧急度分拣".into(),
        content: "# 分拣步骤\n先看 P0".into(),
    })
    .unwrap();
    super::automations::save(
        &c,
        &super::automations::Automation {
            name: "告警钩子".into(),
            agent_id: id.clone(),
            prompt: "处理告警".into(),
            trigger_kind: "webhook".into(),
            enabled: true,
            ..Default::default()
        },
    )
    .unwrap();

    let bp = super::bot_workbench::export_bot_blueprint(&c, &id, false).unwrap();
    let bp_json = serde_json::to_string_pretty(&bp).unwrap();
    assert!(!bp_json.contains("secret-token-xyz"));
    assert!(!bp_json.contains("/Users/private/.mcp.json"));
    assert!(!bp_json.contains("whk_"));
    assert_eq!(bp.local_skills.len(), 1);
    assert_eq!(bp.routines.len(), 1);

    let imported = super::bot_workbench::import_bot_blueprint(
        &c,
        &super::bot_workbench::ImportBotBlueprintInput {
            blueprint_json: bp_json,
            name_override: Some("导入的分拣机器人".into()),
            import_routines: true,
            import_memories: false,
        },
    )
    .unwrap();
    assert_eq!(imported.profile.name, "导入的分拣机器人");
    assert_eq!(imported.imported_skills, 1);
    assert_eq!(imported.imported_routines, 1);

    let imported_skills = super::bot_workbench::list_bot_local_skills(&imported.profile.id).unwrap();
    assert_eq!(imported_skills.len(), 1);
    assert_eq!(imported_skills[0].slug, "triage-sop");

    // Imported routines start paused for safety and get fresh webhook tokens
    let imported_rules: Vec<_> = super::automations::list(&c)
        .unwrap()
        .into_iter()
        .filter(|r| r.agent_id == imported.profile.id)
        .collect();
    assert_eq!(imported_rules.len(), 1);
    assert!(!imported_rules[0].enabled);
    assert!(imported_rules[0].webhook_token.as_deref().unwrap().starts_with("whk_"));
}

#[test]
fn bot_roster_prefs_and_background_task_deliverable_lifecycle() {
    let env = setup();
    let c = &env.conn;
    let repos = &env.repos;
    let make_global = |name: &str| {
        let mut cfg = AgentConfig::default();
        cfg.scope = "global".into();
        cfg.run_policy.isolation = "best_effort".into();
        enabled_agent_with(c, name, &[], cfg)
    };
    let parent_id = make_global("发布搭档");
    let worker_id = make_global("评审搭档");

    // 1. Update roster preferences (pinning, avatar style, role badge, bound repository)
    let prefs = super::bot_workbench::update_bot_roster_prefs(
        &c,
        &super::bot_workbench::UpdateBotRosterPrefsInput {
            agent_id: parent_id.clone(),
            pinned: Some(true),
            pin_order: Some(1),
            avatar_style: Some("pixel".into()),
            role_badge: Some("发布搭档".into()),
            bound_repository_id: Some(Some(1)),
        },
    )
    .unwrap();
    assert!(prefs.pinned);
    assert_eq!(prefs.avatar_style, "pixel");
    assert_eq!(prefs.role_badge, "发布搭档");
    assert_eq!(prefs.bound_repository_id, Some(1));

    let roster = super::bot_workbench::list_bot_roster(&c, false).unwrap();
    assert!(roster.len() >= 2);
    assert_eq!(roster[0].agent["id"].as_str(), Some(parent_id.as_str()));
    assert!(roster[0].pinned);
    assert_eq!(roster[0].bound_repository_id, Some(1));

    // 2. Dispatch an async background task to worker using a specific engine
    let thread = super::bot_workbench::create_thread(&c, &parent_id, "v2.0 发布筹备", "chat", None).unwrap();
    let bg = super::bot_workbench::dispatch_background_task(
        &c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: parent_id.clone(),
            parent_thread_id: Some(thread.id.clone()),
            parent_requirement_id: None,
            title: "评审发布文档".into(),
            prompt: "检查 docs/release.md 与 CHANGELOG.md 是否一致".into(),
            worker_agent_id: Some(worker_id.clone()),
            engine_id: Some("codex-rpc".into()),
            model: None,
            repository_id: None,
            request_id: Some("review-1".into()),
        },
        &repos,
    )
    .unwrap();
    assert_eq!(bg.status, "queued");
    assert_eq!(bg.engine_id, "codex-rpc");
    assert_eq!(bg.worker_agent_id, worker_id);
    assert_eq!(bg.repository_id, Some(1));
    let child_req = bg.child_requirement_id.clone().expect("child requirement created");

    // Roster reports 1 running/queued background task
    let roster_active = super::bot_workbench::list_bot_roster(&c, false).unwrap();
    let parent_item = roster_active
        .iter()
        .find(|item| item.agent["id"].as_str() == Some(parent_id.as_str()))
        .unwrap();
    assert_eq!(parent_item.running_bg_task_count, 1);

    // 3. Mark running when claimed, then settle when finished (idempotent)
    super::bot_workbench::mark_background_task_running_for_requirement(&c, &child_req).unwrap();
    let running = super::bot_workbench::get_background_task(&c, &bg.id).unwrap();
    assert_eq!(running.status, "running");

    super::bot_workbench::settle_background_task_for_requirement(
        &c,
        &child_req,
        "completed",
        Some("# 评审结果\n已检查 3 份文档，确认 `docs/release.md` 与 `CHANGELOG.md` 一致。"),
        None,
    )
    .unwrap();
    // Second settlement call must be idempotent and keep original result
    super::bot_workbench::settle_background_task_for_requirement(
        &c,
        &child_req,
        "failed",
        Some("should be ignored"),
        None,
    )
    .unwrap();

    let settled = super::bot_workbench::get_background_task(&c, &bg.id).unwrap();
    assert_eq!(settled.status, "completed");
    assert!(settled.delivered_at.is_some());
    assert!(settled.summary.contains("评审结果"));
    assert!(settled.deliverable_files.iter().any(|f| f == "docs/release.md"));

    // Thread preview updated to deliverable returned
    let updated_thread = super::bot_workbench::get_thread(&c, &thread.id).unwrap();
    assert!(updated_thread.last_message_preview.contains("成果已回传"));

    // 4. Mark read clears unread state
    let read_prefs = super::bot_workbench::mark_bot_read(&c, &parent_id).unwrap();
    assert!(read_prefs.last_read_at > 0);

    // 5. Steer creates a new steered background task
    let steered = super::bot_workbench::steer_background_task(
        &c,
        &super::bot_workbench::SteerBackgroundTaskInput {
            task_id: bg.id.clone(),
            instruction: "顺便补充检查英文版 README.en.md".into(),
        },
        &repos,
    )
    .unwrap();
    assert_ne!(steered.id, bg.id);
    assert_eq!(steered.status, "queued");
    assert!(steered.prompt.contains("README.en.md"));

    // Cancel steered task
    let cancelled = super::bot_workbench::cancel_background_task(&c, &steered.id).unwrap();
    assert_eq!(cancelled.status, "cancelled");

    // 6. Claiming a foreground task for a Bot with bound_repository_id mounts repo path in add_dirs and prompt
    let fg = requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "fg-bound-repo-1".into(),
            agent_id: parent_id.clone(),
            mode: "execute".into(),
            body: "检查当前绑定项目的 README".into(),
            thread_id: Some(thread.id.clone()),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap();
    assert!(fg.requirement_id.is_some());
    let claimed = claim(&env);
    assert!(
        claimed.spawn.add_dirs.iter().any(|dir| dir == &repos.get(&1).unwrap().path),
        "bound repository path should be mounted in spawn.add_dirs"
    );
    assert!(
        claimed.prompt.contains("当前关联本地项目工作区"),
        "bound repository section should be injected into prompt"
    );
    assert!(
        claimed.prompt.contains("评审发布文档"),
        "completed thread background task deliverable should be visible in subsequent turn context"
    );

    // 7. Bridge CLI bg-dispatch & bg-list work from a running global Bot attempt
    let att = model::load_attempt(c, &claimed.attempt.id).unwrap();
    let step = agent_command(
        c,
        repos,
        &att,
        "bg-dispatch",
        &json!({
            "title": "整理发布清单",
            "prompt": "梳理待发布条目并输出清单",
            "engineId": "codex-rpc",
            "workerAgentId": worker_id,
        }),
    )
    .unwrap();
    let Step::Done(dispatched_val) = step else {
        panic!("expected Step::Done from bg-dispatch");
    };
    assert_eq!(dispatched_val["title"].as_str(), Some("整理发布清单"));
    assert_eq!(dispatched_val["engineId"].as_str(), Some("codex-rpc"));

    let list_step = agent_command(c, repos, &att, "bg-list", &json!({})).unwrap();
    let Step::Done(list_val) = list_step else {
        panic!("expected Step::Done from bg-list");
    };
    assert!(list_val.as_array().unwrap().len() >= 2);
}

#[test]
fn bot_high_availability_idempotency_retry_reconcile_parallel_and_depth_guard() {
    let env = setup();
    let c = &env.conn;
    let repos = &env.repos;
    let make_global = |name: &str, budget: i64| {
        let mut cfg = AgentConfig::default();
        cfg.scope = "global".into();
        cfg.run_policy.isolation = "best_effort".into();
        cfg.run_policy.execution_attempt_budget = budget;
        enabled_agent_with(c, name, &[], cfg)
    };
    let bot_a = make_global("总管搭档", 2);
    let bot_b = make_global("执行搭档", 2);

    // 1. Idempotent dispatch_background_task replay does NOT create duplicate rows
    let bg1 = super::bot_workbench::dispatch_background_task(
        c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: bot_a.clone(),
            title: "幂等检查".into(),
            prompt: "检查服务健康状态".into(),
            worker_agent_id: Some(bot_b.clone()),
            engine_id: Some("codex-rpc".into()),
            request_id: Some("idem-ha-1".into()),
            ..Default::default()
        },
        repos,
    )
    .unwrap();
    let bg1_replay = super::bot_workbench::dispatch_background_task(
        c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: bot_a.clone(),
            title: "幂等检查".into(),
            prompt: "检查服务健康状态".into(),
            worker_agent_id: Some(bot_b.clone()),
            engine_id: Some("codex-rpc".into()),
            request_id: Some("idem-ha-1".into()),
            ..Default::default()
        },
        repos,
    )
    .unwrap();
    assert_eq!(bg1.id, bg1_replay.id);
    let bg_count: i64 = c
        .query_row(
            "SELECT COUNT(*) FROM bot_background_tasks WHERE child_requirement_id = ?1",
            params![bg1.child_requirement_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(bg_count, 1, "idempotent replay must not insert duplicate background tasks");

    // 2. Transient failure retries without prematurely settling as failed; retry success delivers cleanly
    let attempt1 = claim(&env);
    assert_eq!(
        super::bot_workbench::get_background_task(c, &bg1.id).unwrap().status,
        "running"
    );
    scheduler::finish_attempt(
        c,
        &FinishInput {
            attempt_id: attempt1.attempt.id.clone(),
            fencing_token: attempt1.attempt.fencing_token,
            outcome: "error".into(),
            message: Some("临时网络抖动".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let after_transient_fail = super::bot_workbench::get_background_task(c, &bg1.id).unwrap();
    assert_eq!(after_transient_fail.status, "queued", "retryable failure returns task to queued");
    assert!(after_transient_fail.delivered_at.is_none(), "must not set delivered_at before terminal state");

    let attempt2 = claim(&env);
    assert_eq!(attempt2.task.id, attempt1.task.id);
    scheduler::finish_attempt(
        c,
        &FinishInput {
            attempt_id: attempt2.attempt.id.clone(),
            fencing_token: attempt2.attempt.fencing_token,
            outcome: "completed".into(),
            reply: Some("重试成功：所有服务健康".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let after_retry_ok = super::bot_workbench::get_background_task(c, &bg1.id).unwrap();
    assert_eq!(after_retry_ok.status, "completed");
    assert!(after_retry_ok.delivered_at.is_some());
    assert!(after_retry_ok.result_markdown.contains("所有服务健康"));

    // 3. Reported failure (`outcome=completed`, `reported.status=failed`) settles as failed, NOT completed
    let bot_single_budget = make_global("单次预算搭档", 1);
    let bg_fail = super::bot_workbench::dispatch_background_task(
        c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: bot_a.clone(),
            title: "显式失败任务".into(),
            prompt: "执行失败场景".into(),
            worker_agent_id: Some(bot_single_budget.clone()),
            ..Default::default()
        },
        repos,
    )
    .unwrap();
    let fail_claim = claim(&env);
    run(&env, &fail_claim, "result", json!({ "status": "failed", "summary": "缺少部署权限" }));
    scheduler::finish_attempt(
        c,
        &FinishInput {
            attempt_id: fail_claim.attempt.id.clone(),
            fencing_token: fail_claim.attempt.fencing_token,
            outcome: "completed".into(),
            reply: Some("无法完成，权限不足".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let settled_fail = super::bot_workbench::get_background_task(c, &bg_fail.id).unwrap();
    assert_eq!(settled_fail.status, "failed", "reported failure must not be marked completed");
    assert!(settled_fail.delivered_at.is_some());

    // 4. Crash/restart recovery (`reconcile` with observed=missing) settles background task cleanly
    let bg_crash = super::bot_workbench::dispatch_background_task(
        c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: bot_a.clone(),
            title: "崩溃恢复任务".into(),
            prompt: "模拟进程失联".into(),
            worker_agent_id: Some(bot_single_budget.clone()),
            ..Default::default()
        },
        repos,
    )
    .unwrap();
    let crash_claim = claim(&env);
    c.execute(
        "UPDATE collab_attempts SET lease_expiry = 0 WHERE id = ?1",
        params![crash_claim.attempt.id],
    )
    .unwrap();
    scheduler::expire_leases(c).unwrap();
    scheduler::reconcile(
        c,
        &scheduler::ReconcileInput {
            dispatch_key: crash_claim.attempt.dispatch_key.clone(),
            observed: "missing".into(),
            session_id: crash_claim.attempt.session_id.clone(),
        },
    )
    .unwrap();
    let settled_crash = super::bot_workbench::get_background_task(c, &bg_crash.id).unwrap();
    assert_eq!(settled_crash.status, "failed", "reconciled lost task must settle instead of hanging in running");
    assert!(settled_crash.delivered_at.is_some());

    // 5. Parallel multi-bot + foreground execution: bot_a foreground + 2 parallel background tasks claim concurrently
    requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "fg-parallel-ha".into(),
            agent_id: bot_a.clone(),
            mode: "execute".into(),
            body: "主对话任务".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap();
    let _p1 = super::bot_workbench::dispatch_background_task(
        c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: bot_a.clone(),
            title: "并行子任务 1".into(),
            prompt: "子任务 1".into(),
            worker_agent_id: Some(bot_a.clone()),
            ..Default::default()
        },
        repos,
    )
    .unwrap();
    let _p2 = super::bot_workbench::dispatch_background_task(
        c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: bot_a.clone(),
            title: "并行子任务 2".into(),
            prompt: "子任务 2".into(),
            worker_agent_id: Some(bot_b.clone()),
            ..Default::default()
        },
        repos,
    )
    .unwrap();
    let c1 = claim(&env);
    let c2 = claim(&env);
    let c3 = claim(&env);
    assert_ne!(c1.attempt.id, c2.attempt.id);
    assert_ne!(c2.attempt.id, c3.attempt.id);
    for active in [&c1, &c2, &c3] {
        scheduler::finish_attempt(
            c,
            &FinishInput {
                attempt_id: active.attempt.id.clone(),
                fencing_token: active.attempt.fencing_token,
                outcome: "completed".into(),
                reply: Some("并行完成".into()),
                ..Default::default()
            },
        )
        .unwrap();
    }

    // 6. Multi-bot recursive bg-dispatch chain is capped at MAX_BG_TASK_DEPTH (6) to prevent fork bombs
    let mut parent_req: Option<String> = None;
    for depth in 0..6 {
        let sender = if depth % 2 == 0 { &bot_a } else { &bot_b };
        let receiver = if depth % 2 == 0 { &bot_b } else { &bot_a };
        let step = super::bot_workbench::dispatch_background_task(
            c,
            &super::bot_workbench::DispatchBackgroundTaskInput {
                parent_agent_id: sender.clone(),
                parent_requirement_id: parent_req.clone(),
                title: format!("级联任务 {depth}"),
                prompt: format!("深度 {depth}"),
                worker_agent_id: Some(receiver.clone()),
                ..Default::default()
            },
            repos,
        )
        .unwrap();
        parent_req = step.child_requirement_id;
    }
    let overflow = super::bot_workbench::dispatch_background_task(
        c,
        &super::bot_workbench::DispatchBackgroundTaskInput {
            parent_agent_id: bot_a.clone(),
            parent_requirement_id: parent_req,
            title: "超限级联".into(),
            prompt: "应被拒绝".into(),
            worker_agent_id: Some(bot_b.clone()),
            ..Default::default()
        },
        repos,
    )
    .unwrap_err();
    assert_eq!(overflow.code, codes::BUDGET_EXHAUSTED);
}

#[test]
fn a2a_inbound_burst_slots_prevent_blocking_deadlock() {
    let env = setup();
    let c = &env.conn;
    let repos = &env.repos;
    let make_global = |name: &str| {
        let mut cfg = AgentConfig::default();
        cfg.scope = "global".into();
        cfg.run_policy.isolation = "best_effort".into();
        enabled_agent_with(c, name, &[], cfg)
    };
    let bot_a = make_global("主责 Bot A");
    let bot_b = make_global("协同 Bot B");
    let bot_c = make_global("入站 A2A Bot C");

    requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "normal-slot-1".into(),
            agent_id: bot_a.clone(),
            mode: "execute".into(),
            body: "普通任务 1".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap();
    requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "normal-slot-2".into(),
            agent_id: bot_b.clone(),
            mode: "execute".into(),
            body: "普通任务 2".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap();

    let first = try_claim_limit(&env, 1).expect("first normal task claims the sole normal slot");
    assert!(
        try_claim_limit(&env, 1).is_none(),
        "second normal task must wait when global_limit=1 is saturated"
    );

    let a2a_req = requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "a2a-inbound-burst-1".into(),
            origin_session_id: Some("wise-a2a".into()),
            agent_id: bot_c.clone(),
            mode: "execute".into(),
            body: "来自远端的阻塞 A2A 请求".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap()
    .requirement_id
    .unwrap();

    let burst = try_claim_limit(&env, 1)
        .expect("inbound A2A task must claim a reserved burst slot to prevent blocking deadlock");
    assert_eq!(burst.requirement_id, a2a_req);
    assert!(
        try_claim_limit(&env, 1).is_none(),
        "pending normal task must not consume A2A burst slots"
    );
    let _ = first;
}

#[test]
fn cross_channel_bg_dispatch_and_peer_send_share_hop_budget() {
    let env = setup();
    let c = &env.conn;
    let repos = &env.repos;
    let make_global = |name: &str| {
        let mut cfg = AgentConfig::default();
        cfg.scope = "global".into();
        cfg.run_policy.isolation = "best_effort".into();
        enabled_agent_with(c, name, &[], cfg)
    };
    let bot_a = make_global("跳数 Bot A");
    let bot_b = make_global("跳数 Bot B");

    let root_req = requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "cross-hop-root".into(),
            agent_id: bot_a.clone(),
            mode: "execute".into(),
            body: "根任务".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap()
    .requirement_id
    .unwrap();

    // 5 hops via bg-dispatch: root(0) -> bg1(1) -> bg2(2) -> bg3(3) -> bg4(4) -> bg5(5)
    let mut current_req = root_req;
    let mut current_agent = bot_a.clone();
    for depth in 1..=5 {
        let next_agent = if current_agent == bot_a { bot_b.clone() } else { bot_a.clone() };
        let step = super::bot_workbench::dispatch_background_task(
            c,
            &super::bot_workbench::DispatchBackgroundTaskInput {
                parent_agent_id: current_agent.clone(),
                parent_requirement_id: Some(current_req.clone()),
                title: format!("后台跳数 {depth}"),
                prompt: format!("第 {depth} 跳"),
                worker_agent_id: Some(next_agent.clone()),
                ..Default::default()
            },
            repos,
        )
        .unwrap();
        current_req = step.child_requirement_id.unwrap();
        current_agent = next_agent;
    }

    // 3 more hops via agent-send: 5 -> 6 -> 7 -> 8 (all allowed since depth < 8 before send)
    for hop in 6..=8 {
        let next_agent = if current_agent == bot_a { bot_b.clone() } else { bot_a.clone() };
        let task = model::list_tasks(c, &current_req, true).unwrap().pop().unwrap();
        let claimed = claim_task(&env, &task.id);
        let sent = run(
            &env,
            &claimed,
            "agent-send",
            json!({
                "requestId": format!("peer-hop-{hop}"),
                "agentId": next_agent,
                "content": format!("跨通道第 {hop} 跳")
            }),
        );
        finish(&env, &claimed, "stopped");
        current_req = sent["requirementId"].as_str().unwrap().to_string();
        current_agent = next_agent;
    }

    // At depth 8, another agent-send must be rejected by the shared 8-hop budget.
    let final_target = if current_agent == bot_a { bot_b.clone() } else { bot_a.clone() };
    let task8 = model::list_tasks(c, &current_req, true).unwrap().pop().unwrap();
    let claimed8 = claim_task(&env, &task8.id);
    let err = run_err(
        &env,
        &claimed8,
        "agent-send",
        json!({
            "requestId": "peer-hop-overflow",
            "agentId": final_target,
            "content": "应触发跨通道 8 跳上限"
        }),
    );
    assert_eq!(err.code, codes::BUDGET_EXHAUSTED);

    // Symmetrically, bg-dispatch from an already-deep peer chain must also be rejected (>= MAX_BG_TASK_DEPTH = 6).
    let bg_err = run_err(
        &env,
        &claimed8,
        "bg-dispatch",
        json!({
            "title": "跨通道后台超限",
            "prompt": "应触发统一跨通道深度上限",
            "workerAgentId": final_target
        }),
    );
    assert_eq!(bg_err.code, codes::BUDGET_EXHAUSTED);
}

#[test]
fn poison_pill_tasks_and_malformed_automation_events_do_not_block_healthy_bots() {
    let env = setup();
    let c = &env.conn;
    let repos = &env.repos;
    let make_global = |name: &str| {
        let mut cfg = AgentConfig::default();
        cfg.scope = "global".into();
        cfg.run_policy.isolation = "best_effort".into();
        enabled_agent_with(c, name, &[], cfg)
    };
    let bot_poison = make_global("异常配置 Bot");
    let bot_healthy = make_global("健康 Bot");

    // 1. Poison-pill task in claim_next() (missing profile revision) must be skipped instead of starving healthy bots
    let poison_req = requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "poison-task-1".into(),
            agent_id: bot_poison.clone(),
            mode: "execute".into(),
            body: "异常任务".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap()
    .requirement_id
    .unwrap();
    let healthy_req = requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "healthy-task-1".into(),
            agent_id: bot_healthy.clone(),
            mode: "execute".into(),
            body: "健康任务".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap()
    .requirement_id
    .unwrap();

    // Corrupt poison task's profile_revision so runtime::resolve_with_engine returns Err
    c.execute(
        "UPDATE collab_tasks SET profile_revision = 999 WHERE requirement_id = ?1",
        params![poison_req],
    )
    .unwrap();

    let outcome = scheduler::claim_next(
        c,
        &ClaimInput {
            lease_owner: "test".into(),
            global_limit: Some(4),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap();
    let claimed = outcome
        .claimed
        .expect("healthy bot task must still be claimed when an earlier task is a poison pill");
    assert_eq!(claimed.requirement_id, healthy_req);
    assert!(
        outcome.skipped.iter().any(|s| s["requirementId"] == poison_req),
        "poison task should be recorded in skipped blockers"
    );

    // 2. Poison-pill requirement in evaluate_all() must not prevent other requirements from being evaluated
    let healthy_cancel = requirements::dispatch_to_agent(
        c,
        &DispatchIntentInput {
            request_id: "healthy-cancel-eval".into(),
            agent_id: bot_healthy.clone(),
            mode: "execute".into(),
            body: "待取消健康需求".into(),
            ..Default::default()
        },
        repos,
        &env.matrix,
    )
    .unwrap()
    .requirement_id
    .unwrap();
    // Corrupt poison task with a broken groupId reference so evaluate_requirement/task_blockers or dependency fails
    let poison_task_id: String = c
        .query_row(
            "SELECT id FROM collab_tasks WHERE requirement_id = ?1 LIMIT 1",
            params![poison_req],
            |r| r.get(0),
        )
        .unwrap();
    c.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    c.execute(
        "INSERT INTO collab_dependencies (id, requirement_id, plan_revision, task_id, producer_task_id, gate_kind, created_at)
         VALUES ('dep-broken', ?1, 1, ?2, 'non-existent-producer-task', 'task_succeeded', 0)",
        params![poison_req, poison_task_id],
    )
    .unwrap();
    c.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    c.execute(
        "UPDATE collab_requirements SET control_status = 'cancelling' WHERE id = ?1",
        params![healthy_cancel],
    )
    .unwrap();

    scheduler::evaluate_all(c).expect("evaluate_all must isolate per-requirement errors");
    assert_eq!(
        model::load_requirement(c, &healthy_cancel).unwrap().control_status,
        "cancelled",
        "healthy requirement must still be evaluated despite broken sibling requirement"
    );

    // 3. Malformed JSON in agent_automation_events must not roll back automations::tick()
    let rule = super::automations::save(c, &global_rule(&bot_healthy, "event")).unwrap();
    let now = super::util::now_ms();
    c.execute(
        "INSERT INTO agent_automation_events (id, name, payload_json, requirement_id, created_at)
         VALUES ('evt-malformed-1', 'report.ready', '{not-valid-json', NULL, ?1)",
        params![now],
    )
    .unwrap();
    let triggered = super::automations::tick(c, repos)
        .expect("malformed event JSON must fall back to raw payload instead of failing tick");
    assert_eq!(triggered, 1);
    let updated_rule = super::automations::list(c)
        .unwrap()
        .into_iter()
        .find(|r| r.id == rule.id)
        .unwrap();
    assert!(updated_rule.last_run.unwrap()["requirementId"].is_string());
}
