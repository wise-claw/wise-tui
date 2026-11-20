//! 仓库级硬验证门闸（M1）：
//! - 自动探测仓库默认验证命令（package.json / Cargo.toml / pyproject.toml / go.mod）
//! - 仓库声明式验证配置 CRUD（`repo_verification_profiles`）
//! - 锁外执行命令/OCR 门闸并落库（`harness_verification_runs`）
//! - 执行完成后按客观通过/失败自动回写关联会话的硬归因

use std::fs;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::verification_runner::{self, DEFAULT_TIMEOUT_MS};

use super::{append_audit_log, new_id, normalize_repo_path, now_ms};

const DEFAULT_CHECK_TIMEOUT_MS: u64 = 180_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationCheckSpec {
    pub id: String,
    pub label: String,
    /// `"command"` | `"ocr"` | `"browse"`
    pub kind: String,
    pub enabled: bool,
    pub required: bool,
    #[serde(default = "default_check_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub ocr_scope: Option<String>,
    #[serde(default)]
    pub ocr_max_blocking_severity: Option<String>,
    #[serde(default)]
    pub browse_script_path: Option<String>,
}

fn default_check_timeout_ms() -> u64 {
    DEFAULT_CHECK_TIMEOUT_MS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoVerificationProfile {
    pub repository_path: String,
    pub enabled: bool,
    pub auto_run_on_session_settled: bool,
    pub checks: Vec<VerificationCheckSpec>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SaveVerificationProfileInput {
    pub repository_path: String,
    pub enabled: bool,
    pub auto_run_on_session_settled: bool,
    pub checks: Vec<VerificationCheckSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationCheckResult {
    pub check_id: String,
    pub label: String,
    pub kind: String,
    pub required: bool,
    pub passed: bool,
    pub skipped: bool,
    pub exit_code: Option<i64>,
    pub duration_ms: i64,
    pub summary: String,
    pub output_tail: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RunVerificationGateInput {
    pub repository_path: String,
    pub session_id: Option<String>,
    /// `"manual"` | `"session_settled"` | `"eval"` | `"arena"`
    pub trigger_kind: Option<String>,
    /// 可选覆盖执行目录（例如 Worktree）
    pub cwd_override: Option<String>,
    /// 可选只执行指定 check id 列表
    pub check_ids: Option<Vec<String>>,
    /// 执行完毕后若携带 `session_id`，是否自动结算硬归因（默认 true）
    pub resolve_attribution: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessVerificationRun {
    pub id: String,
    pub repository_path: String,
    pub session_id: Option<String>,
    pub trigger_kind: String,
    pub cwd: String,
    pub head_commit: Option<String>,
    pub dirty: bool,
    pub passed: bool,
    pub required_failed_count: i64,
    pub duration_ms: i64,
    pub checks_result: Vec<VerificationCheckResult>,
    pub created_at: i64,
}

/// 只读扫描仓库常见工程清单，生成默认候选检查项（默认不启用，由用户按需勾选）。
pub(crate) fn detect_default_verification_checks(repository_path: &str) -> Vec<VerificationCheckSpec> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Vec::new();
    }
    let root = Path::new(&repo);
    if !root.is_dir() {
        return Vec::new();
    }

    let mut checks: Vec<VerificationCheckSpec> = Vec::new();

    // 1. Node / Bun / JS / TS
    let pkg_path = root.join("package.json");
    if let Ok(raw) = fs::read_to_string(&pkg_path) {
        if let Ok(pkg) = serde_json::from_str::<Value>(&raw) {
            let runner = if root.join("bun.lock").is_file() || root.join("bun.lockb").is_file() {
                "bun run"
            } else if root.join("pnpm-lock.yaml").is_file() {
                "pnpm run"
            } else if root.join("yarn.lock").is_file() {
                "yarn"
            } else {
                "npm run"
            };
            if let Some(scripts) = pkg.get("scripts").and_then(Value::as_object) {
                if scripts.contains_key("test") {
                    let cmd = if runner == "bun run" {
                        "bun test".to_string()
                    } else {
                        format!("{runner} test")
                    };
                    checks.push(VerificationCheckSpec {
                        id: "cmd-test".to_string(),
                        label: "单元测试".to_string(),
                        kind: "command".to_string(),
                        enabled: true,
                        required: true,
                        timeout_ms: DEFAULT_CHECK_TIMEOUT_MS,
                        command: Some(cmd),
                        ocr_scope: None,
                        ocr_max_blocking_severity: None,
                        browse_script_path: None,
                    });
                }
                for (script_key, id, label) in [
                    ("typecheck", "cmd-typecheck", "类型检查"),
                    ("lint", "cmd-lint", "代码规范检查"),
                ] {
                    if scripts.contains_key(script_key) {
                        checks.push(VerificationCheckSpec {
                            id: id.to_string(),
                            label: label.to_string(),
                            kind: "command".to_string(),
                            enabled: false,
                            required: true,
                            timeout_ms: DEFAULT_CHECK_TIMEOUT_MS,
                            command: Some(format!("{runner} {script_key}")),
                            ocr_scope: None,
                            ocr_max_blocking_severity: None,
                            browse_script_path: None,
                        });
                    }
                }
            }
        }
    }

    // 2. Rust (root or src-tauri)
    if root.join("Cargo.toml").is_file() {
        checks.push(VerificationCheckSpec {
            id: "cmd-cargo-test".to_string(),
            label: "Cargo 单元测试".to_string(),
            kind: "command".to_string(),
            enabled: checks.is_empty(),
            required: true,
            timeout_ms: 300_000,
            command: Some("cargo test".to_string()),
            ocr_scope: None,
            ocr_max_blocking_severity: None,
            browse_script_path: None,
        });
    } else if root.join("src-tauri").join("Cargo.toml").is_file() {
        checks.push(VerificationCheckSpec {
            id: "cmd-tauri-cargo-check".to_string(),
            label: "Tauri Rust 检查".to_string(),
            kind: "command".to_string(),
            enabled: false,
            required: true,
            timeout_ms: 300_000,
            command: Some("cargo check --manifest-path src-tauri/Cargo.toml".to_string()),
            ocr_scope: None,
            ocr_max_blocking_severity: None,
            browse_script_path: None,
        });
    }

    // 3. Python
    if root.join("pyproject.toml").is_file() || root.join("pytest.ini").is_file() {
        checks.push(VerificationCheckSpec {
            id: "cmd-pytest".to_string(),
            label: "Pytest 测试".to_string(),
            kind: "command".to_string(),
            enabled: checks.is_empty(),
            required: true,
            timeout_ms: DEFAULT_CHECK_TIMEOUT_MS,
            command: Some("pytest".to_string()),
            ocr_scope: None,
            ocr_max_blocking_severity: None,
            browse_script_path: None,
        });
    }

    // 4. Go
    if root.join("go.mod").is_file() {
        checks.push(VerificationCheckSpec {
            id: "cmd-go-test".to_string(),
            label: "Go 单元测试".to_string(),
            kind: "command".to_string(),
            enabled: checks.is_empty(),
            required: true,
            timeout_ms: DEFAULT_CHECK_TIMEOUT_MS,
            command: Some("go test ./...".to_string()),
            ocr_scope: None,
            ocr_max_blocking_severity: None,
            browse_script_path: None,
        });
    }

    // 5. Open Code Review（可选，默认关闭以免未配置 OCR 时阻塞）
    checks.push(VerificationCheckSpec {
        id: "ocr-uncommitted".to_string(),
        label: "Open Code Review（未提交改动）".to_string(),
        kind: "ocr".to_string(),
        enabled: false,
        required: false,
        timeout_ms: DEFAULT_CHECK_TIMEOUT_MS,
        command: None,
        ocr_scope: Some("uncommitted".to_string()),
        ocr_max_blocking_severity: Some("high".to_string()),
        browse_script_path: None,
    });

    checks
}

fn sanitize_checks(checks: Vec<VerificationCheckSpec>) -> Result<Vec<VerificationCheckSpec>, String> {
    let mut out = Vec::with_capacity(checks.len());
    let mut seen_ids = std::collections::HashSet::new();
    for (idx, mut c) in checks.into_iter().take(20).enumerate() {
        let id = c.id.trim().to_string();
        let id = if id.is_empty() {
            format!("check-{}", idx + 1)
        } else {
            id
        };
        if !seen_ids.insert(id.clone()) {
            return Err(format!("验证检查项 id 重复: {id}"));
        }
        c.id = id;
        let kind = match c.kind.trim() {
            "command" => "command",
            "ocr" => "ocr",
            "browse" => "browse",
            other => return Err(format!("不支持的验证检查类型: {other}")),
        };
        c.kind = kind.to_string();
        c.label = if c.label.trim().is_empty() {
            c.id.clone()
        } else {
            c.label.trim().to_string()
        };
        c.timeout_ms = c.timeout_ms.clamp(5_000, DEFAULT_TIMEOUT_MS);
        if kind == "command" && c.enabled {
            let cmd = c.command.as_deref().map(str::trim).unwrap_or("");
            if cmd.is_empty() {
                return Err(format!("启用的命令检查「{}」缺少命令内容", c.label));
            }
            c.command = Some(cmd.to_string());
        }
        out.push(c);
    }
    Ok(out)
}

pub(crate) fn get_verification_profile(
    conn: &Connection,
    repository_path: &str,
) -> Result<RepoVerificationProfile, String> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let row = conn
        .query_row(
            "SELECT enabled, auto_run_on_session_settled, checks_json, updated_at
             FROM repo_verification_profiles
             WHERE repository_path = ?1",
            params![repo],
            |r| {
                Ok((
                    r.get::<_, i64>(0)? != 0,
                    r.get::<_, i64>(1)? != 0,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("读取仓库验证配置失败: {e}"))?;

    match row {
        Some((enabled, auto_run, checks_json, updated_at)) => {
            let checks = serde_json::from_str::<Vec<VerificationCheckSpec>>(&checks_json)
                .unwrap_or_default();
            Ok(RepoVerificationProfile {
                repository_path: repo,
                enabled,
                auto_run_on_session_settled: auto_run,
                checks,
                updated_at,
            })
        }
        None => Ok(RepoVerificationProfile {
            repository_path: repo,
            enabled: false,
            auto_run_on_session_settled: false,
            checks: Vec::new(),
            updated_at: 0,
        }),
    }
}

pub(crate) fn save_verification_profile(
    conn: &Connection,
    input: SaveVerificationProfileInput,
) -> Result<RepoVerificationProfile, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let checks = sanitize_checks(input.checks)?;
    let checks_json = serde_json::to_string(&checks).map_err(|e| format!("序列化检查项失败: {e}"))?;
    let now = now_ms();

    conn.execute(
        "INSERT INTO repo_verification_profiles (
            repository_path, enabled, auto_run_on_session_settled, checks_json, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(repository_path) DO UPDATE SET
            enabled = excluded.enabled,
            auto_run_on_session_settled = excluded.auto_run_on_session_settled,
            checks_json = excluded.checks_json,
            updated_at = excluded.updated_at",
        params![
            repo,
            i64::from(input.enabled),
            i64::from(input.auto_run_on_session_settled),
            checks_json,
            now
        ],
    )
    .map_err(|e| format!("保存仓库验证配置失败: {e}"))?;

    let enabled_count = checks.iter().filter(|c| c.enabled).count();
    append_audit_log(
        conn,
        &repo,
        "verification_profile_saved",
        None,
        None,
        &format!(
            "更新仓库验证门闸配置（启用={}，会话结束自动运行={}，已启检查项={}）",
            input.enabled, input.auto_run_on_session_settled, enabled_count
        ),
        &json!({
            "enabled": input.enabled,
            "autoRunOnSessionSettled": input.auto_run_on_session_settled,
            "enabledChecks": enabled_count
        }),
    )?;

    get_verification_profile(conn, &repo)
}

fn severity_rank(raw: &str) -> u8 {
    match raw.trim().to_ascii_lowercase().as_str() {
        "critical" | "blocker" => 4,
        "high" | "error" => 3,
        "medium" | "warning" | "warn" => 2,
        "low" | "info" => 1,
        _ => 0,
    }
}

fn evaluate_ocr_json(payload: &Value, max_blocking_severity: &str) -> (bool, String) {
    let threshold = severity_rank(max_blocking_severity).max(2);
    let issues = payload
        .get("issues")
        .or_else(|| payload.get("findings"))
        .or_else(|| payload.get("comments"))
        .and_then(Value::as_array);
    let Some(items) = issues else {
        return (true, "OCR 审查完成（未发现结构化问题）".to_string());
    };
    let mut blocking = 0usize;
    for item in items {
        let sev = item
            .get("severity")
            .or_else(|| item.get("level"))
            .and_then(Value::as_str)
            .unwrap_or("low");
        if severity_rank(sev) >= threshold {
            blocking += 1;
        }
    }
    if blocking > 0 {
        (
            false,
            format!("OCR 发现 {blocking} 条 ≥{max_blocking_severity} 严重度问题（总计 {} 条）", items.len()),
        )
    } else {
        (
            true,
            format!("OCR 审查通过（总计 {} 条非阻断提示）", items.len()),
        )
    }
}

pub(crate) struct ExecutedGatePayload {
    pub cwd: String,
    pub head_commit: Option<String>,
    pub dirty: bool,
    pub passed: bool,
    pub required_failed_count: i64,
    pub duration_ms: i64,
    pub checks_result: Vec<VerificationCheckResult>,
}

/// 锁外异步执行门闸检查列表（命令检查走 `spawn_blocking` + `verification_runner`，OCR 复用 `open_code_review`）。
pub(crate) async fn execute_gate_checks(
    cwd: String,
    checks: Vec<VerificationCheckSpec>,
) -> Result<ExecutedGatePayload, String> {
    if !Path::new(&cwd).is_dir() {
        return Err(format!("验证目录不存在：{cwd}"));
    }
    let gate_start = now_ms();
    let mut results: Vec<VerificationCheckResult> = Vec::with_capacity(checks.len());
    let mut required_failed_count: i64 = 0;

    for check in checks {
        if !check.enabled {
            continue;
        }
        let started = now_ms();
        match check.kind.as_str() {
            "command" => {
                let cmd_str = check.command.clone().unwrap_or_default();
                let cwd_clone = cwd.clone();
                let timeout = check.timeout_ms;
                let run_res = tokio::task::spawn_blocking(move || {
                    verification_runner::execute_command_blocking(&cwd_clone, &cmd_str, timeout)
                })
                .await
                .map_err(|e| format!("命令验证线程异常: {e}"))?;

                match run_res {
                    Ok(out) => {
                        let passed = out.exit_code == Some(0) && !out.timed_out;
                        if check.required && !passed {
                            required_failed_count += 1;
                        }
                        let summary = if out.timed_out {
                            format!("执行超时（{} ms）", check.timeout_ms)
                        } else if passed {
                            "命令退出码 0（通过）".to_string()
                        } else {
                            format!(
                                "命令退出码 {}（失败）",
                                out.exit_code
                                    .map(|c| c.to_string())
                                    .unwrap_or_else(|| "未知".to_string())
                            )
                        };
                        results.push(VerificationCheckResult {
                            check_id: check.id,
                            label: check.label,
                            kind: check.kind,
                            required: check.required,
                            passed,
                            skipped: false,
                            exit_code: out.exit_code,
                            duration_ms: (out.finished_at - out.started_at).max(0),
                            summary,
                            output_tail: Some(out.output_tail),
                        });
                    }
                    Err(err) => {
                        if check.required {
                            required_failed_count += 1;
                        }
                        results.push(VerificationCheckResult {
                            check_id: check.id,
                            label: check.label,
                            kind: check.kind,
                            required: check.required,
                            passed: false,
                            skipped: false,
                            exit_code: None,
                            duration_ms: (now_ms() - started).max(0),
                            summary: err,
                            output_tail: None,
                        });
                    }
                }
            }
            "ocr" => {
                let scope = check
                    .ocr_scope
                    .clone()
                    .unwrap_or_else(|| "uncommitted".to_string());
                let max_sev = check
                    .ocr_max_blocking_severity
                    .clone()
                    .unwrap_or_else(|| "high".to_string());
                let inv_key = new_id("hgate_ocr");
                let ocr_res = crate::open_code_review::run_review_internal(
                    cwd.clone(),
                    scope,
                    None,
                    None,
                    inv_key,
                    Some(check.timeout_ms),
                )
                .await;
                match ocr_res {
                    Ok(payload) => {
                        let (passed, summary) = evaluate_ocr_json(&payload, &max_sev);
                        if check.required && !passed {
                            required_failed_count += 1;
                        }
                        results.push(VerificationCheckResult {
                            check_id: check.id,
                            label: check.label,
                            kind: check.kind,
                            required: check.required,
                            passed,
                            skipped: false,
                            exit_code: Some(if passed { 0 } else { 1 }),
                            duration_ms: (now_ms() - started).max(0),
                            summary,
                            output_tail: None,
                        });
                    }
                    Err(err) => {
                        if check.required {
                            required_failed_count += 1;
                        }
                        results.push(VerificationCheckResult {
                            check_id: check.id,
                            label: check.label,
                            kind: check.kind,
                            required: check.required,
                            passed: false,
                            skipped: false,
                            exit_code: None,
                            duration_ms: (now_ms() - started).max(0),
                            summary: err,
                            output_tail: None,
                        });
                    }
                }
            }
            _ => {
                results.push(VerificationCheckResult {
                    check_id: check.id,
                    label: check.label,
                    kind: check.kind,
                    required: check.required,
                    passed: true,
                    skipped: true,
                    exit_code: None,
                    duration_ms: 0,
                    summary: "当前版本跳过该检查类型".to_string(),
                    output_tail: None,
                });
            }
        }
    }

    let cwd_for_git = cwd.clone();
    let (head_commit, dirty) = tokio::task::spawn_blocking(move || {
        (
            verification_runner::git_head(&cwd_for_git),
            verification_runner::git_dirty(&cwd_for_git),
        )
    })
    .await
    .unwrap_or((None, false));

    let executed_non_skipped = results.iter().filter(|r| !r.skipped).count();
    let passed = executed_non_skipped > 0 && required_failed_count == 0;
    let duration_ms = (now_ms() - gate_start).max(0);

    Ok(ExecutedGatePayload {
        cwd,
        head_commit,
        dirty,
        passed,
        required_failed_count,
        duration_ms,
        checks_result: results,
    })
}

pub(crate) fn record_verification_run(
    conn: &Connection,
    repository_path: &str,
    session_id: Option<&str>,
    trigger_kind: &str,
    payload: ExecutedGatePayload,
) -> Result<HarnessVerificationRun, String> {
    let id = new_id("hvr");
    let repo = normalize_repo_path(repository_path);
    let now = now_ms();
    let trigger = match trigger_kind.trim() {
        "session_settled" => "session_settled",
        "eval" => "eval",
        "arena" => "arena",
        _ => "manual",
    };
    let checks_json =
        serde_json::to_string(&payload.checks_result).unwrap_or_else(|_| "[]".to_string());

    conn.execute(
        "INSERT INTO harness_verification_runs (
            id, repository_path, session_id, trigger_kind, cwd,
            head_commit, dirty, passed, required_failed_count, duration_ms,
            checks_result_json, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            id,
            repo,
            session_id,
            trigger,
            payload.cwd,
            payload.head_commit,
            i64::from(payload.dirty),
            i64::from(payload.passed),
            payload.required_failed_count,
            payload.duration_ms,
            checks_json,
            now
        ],
    )
    .map_err(|e| format!("写入验证门闸运行记录失败: {e}"))?;

    append_audit_log(
        conn,
        &repo,
        if payload.passed {
            "verification_gate_passed"
        } else {
            "verification_gate_failed"
        },
        None,
        Some(&id),
        &format!(
            "硬验证门闸{}（{}，耗时 {}ms，必选失败 {} 项）",
            if payload.passed { "通过" } else { "失败" },
            trigger,
            payload.duration_ms,
            payload.required_failed_count
        ),
        &json!({
            "sessionId": session_id,
            "passed": payload.passed,
            "requiredFailedCount": payload.required_failed_count,
            "durationMs": payload.duration_ms
        }),
    )?;

    Ok(HarnessVerificationRun {
        id,
        repository_path: repo,
        session_id: session_id.map(str::to_string),
        trigger_kind: trigger.to_string(),
        cwd: payload.cwd,
        head_commit: payload.head_commit,
        dirty: payload.dirty,
        passed: payload.passed,
        required_failed_count: payload.required_failed_count,
        duration_ms: payload.duration_ms,
        checks_result: payload.checks_result,
        created_at: now,
    })
}

pub(crate) fn list_verification_runs(
    conn: &Connection,
    repository_path: &str,
    session_id: Option<&str>,
    limit: i64,
) -> Result<Vec<HarnessVerificationRun>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 200);
    let map_row = |r: &rusqlite::Row<'_>| {
        let checks_raw: String = r.get(10)?;
        let checks_result =
            serde_json::from_str::<Vec<VerificationCheckResult>>(&checks_raw).unwrap_or_default();
        Ok(HarnessVerificationRun {
            id: r.get(0)?,
            repository_path: r.get(1)?,
            session_id: r.get(2)?,
            trigger_kind: r.get(3)?,
            cwd: r.get(4)?,
            head_commit: r.get(5)?,
            dirty: r.get::<_, i64>(6)? != 0,
            passed: r.get::<_, i64>(7)? != 0,
            required_failed_count: r.get(8)?,
            duration_ms: r.get(9)?,
            checks_result,
            created_at: r.get(11)?,
        })
    };

    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn
            .prepare(
                "SELECT id, repository_path, session_id, trigger_kind, cwd,
                        head_commit, dirty, passed, required_failed_count, duration_ms,
                        checks_result_json, created_at
                 FROM harness_verification_runs
                 WHERE repository_path = ?1 AND session_id = ?2
                 ORDER BY created_at DESC LIMIT ?3",
            )
            .map_err(|e| format!("查询会话验证记录失败: {e}"))?;
        let rows = stmt
            .query_map(params![repo, sid, safe_limit], map_row)
            .map_err(|e| format!("读取会话验证记录失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("映射会话验证记录失败: {e}"))?;
        Ok(rows)
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, repository_path, session_id, trigger_kind, cwd,
                        head_commit, dirty, passed, required_failed_count, duration_ms,
                        checks_result_json, created_at
                 FROM harness_verification_runs
                 WHERE repository_path = ?1
                 ORDER BY created_at DESC LIMIT ?2",
            )
            .map_err(|e| format!("查询仓库验证记录失败: {e}"))?;
        let rows = stmt
            .query_map(params![repo, safe_limit], map_row)
            .map_err(|e| format!("读取仓库验证记录失败: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("映射仓库验证记录失败: {e}"))?;
        Ok(rows)
    }
}
