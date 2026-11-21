//! Worktree 无人值守治理：
//! - 仓库级/全局级自治策略配置（仅人工验收 / 低风险全绿自动入队合入 / 低风险全绿自动提 PR）
//! - 并发 Worktree 上限与 24 小时日预算熔断器
//! - 变更风险评估（校验 M1 门闸通过、文件数与行数阈值、受保护敏感路径白/黑名单）
//! - 应用重启或崩溃后的未完成任务自动对账与恢复

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::wise_db::unix_now_ms;
use crate::worktree_inbox::{
    emit_inbox_changed, get_inbox_task, inspect_inbox_worktree_diff_blocking, run_db,
};

pub const GLOBAL_POLICY_SCOPE: &str = "__GLOBAL__";
const DEFAULT_PROTECTED_PATTERNS: &str = "migrations/,auth,security,.env,package.json,Cargo.toml";
const MS_PER_DAY: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeAutonomyPolicy {
    pub repository_path: String,
    pub max_concurrent_worktrees: i64,
    pub daily_task_budget: i64,
    pub max_task_duration_ms: i64,
    /// "review_only" | "auto_merge_low_risk" | "auto_pr_low_risk"
    pub auto_action_mode: String,
    pub low_risk_max_files: i64,
    pub low_risk_max_changed_lines: i64,
    pub protected_path_patterns: String,
    pub require_gate_pass: bool,
    pub auto_recover_on_launch: bool,
    pub updated_at: i64,
}

impl WorktreeAutonomyPolicy {
    pub fn default_for(scope: &str) -> Self {
        Self {
            repository_path: scope.to_string(),
            max_concurrent_worktrees: 3,
            daily_task_budget: 20,
            max_task_duration_ms: 420_000,
            auto_action_mode: "review_only".to_string(),
            low_risk_max_files: 6,
            low_risk_max_changed_lines: 200,
            protected_path_patterns: DEFAULT_PROTECTED_PATTERNS.to_string(),
            require_gate_pass: true,
            auto_recover_on_launch: true,
            updated_at: 0,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SaveWorktreeAutonomyPolicyInput {
    pub repository_path: Option<String>,
    pub max_concurrent_worktrees: Option<i64>,
    pub daily_task_budget: Option<i64>,
    pub max_task_duration_ms: Option<i64>,
    pub auto_action_mode: Option<String>,
    pub low_risk_max_files: Option<i64>,
    pub low_risk_max_changed_lines: Option<i64>,
    pub protected_path_patterns: Option<String>,
    pub require_gate_pass: Option<bool>,
    pub auto_recover_on_launch: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeBudgetSnapshot {
    pub repository_path: String,
    pub active_running_count: i64,
    pub max_concurrent_worktrees: i64,
    pub today_task_count: i64,
    pub daily_task_budget: i64,
    pub can_dispatch: bool,
    pub blocked_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRiskEvaluation {
    /// "low" | "high"
    pub risk_level: String,
    /// "review_only" | "auto_merge" | "auto_pr"
    pub recommended_action: String,
    pub reasons: Vec<String>,
    pub matched_protected_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRecoveryReport {
    pub recovered_count: usize,
    pub recovered_task_ids: Vec<String>,
    pub failed_missing_worktree_count: usize,
    pub summary: String,
}

fn normalize_scope(path: Option<&str>) -> String {
    let trimmed = path
        .map(|p| p.trim().trim_end_matches(['/', '\\']))
        .unwrap_or("");
    if trimmed.is_empty() || trimmed == "__ALL__" {
        GLOBAL_POLICY_SCOPE.to_string()
    } else {
        trimmed.to_string()
    }
}

fn normalize_action_mode(raw: &str) -> &'static str {
    match raw.trim() {
        "auto_merge_low_risk" => "auto_merge_low_risk",
        "auto_pr_low_risk" => "auto_pr_low_risk",
        _ => "review_only",
    }
}

fn map_policy_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorktreeAutonomyPolicy> {
    Ok(WorktreeAutonomyPolicy {
        repository_path: r.get(0)?,
        max_concurrent_worktrees: r.get(1)?,
        daily_task_budget: r.get(2)?,
        max_task_duration_ms: r.get(3)?,
        auto_action_mode: r.get(4)?,
        low_risk_max_files: r.get(5)?,
        low_risk_max_changed_lines: r.get(6)?,
        protected_path_patterns: r.get(7)?,
        require_gate_pass: r.get::<_, i64>(8)? != 0,
        auto_recover_on_launch: r.get::<_, i64>(9)? != 0,
        updated_at: r.get(10)?,
    })
}

fn query_policy_exact(
    conn: &Connection,
    scope: &str,
) -> Result<Option<WorktreeAutonomyPolicy>, String> {
    conn.query_row(
        "SELECT repository_path, max_concurrent_worktrees, daily_task_budget,
                max_task_duration_ms, auto_action_mode, low_risk_max_files,
                low_risk_max_changed_lines, protected_path_patterns,
                require_gate_pass, auto_recover_on_launch, updated_at
         FROM worktree_autonomy_policies WHERE repository_path = ?1",
        params![scope],
        map_policy_row,
    )
    .optional()
    .map_err(|e| format!("读取自治策略失败: {e}"))
}

pub(crate) fn get_autonomy_policy(
    conn: &Connection,
    repository_path: Option<&str>,
) -> Result<WorktreeAutonomyPolicy, String> {
    let scope = normalize_scope(repository_path);
    if let Some(exact) = query_policy_exact(conn, &scope)? {
        return Ok(exact);
    }
    if scope != GLOBAL_POLICY_SCOPE {
        if let Some(mut global) = query_policy_exact(conn, GLOBAL_POLICY_SCOPE)? {
            global.repository_path = scope;
            return Ok(global);
        }
    }
    Ok(WorktreeAutonomyPolicy::default_for(&scope))
}

pub(crate) fn save_autonomy_policy(
    conn: &Connection,
    input: SaveWorktreeAutonomyPolicyInput,
) -> Result<WorktreeAutonomyPolicy, String> {
    let scope = normalize_scope(input.repository_path.as_deref());
    let base = get_autonomy_policy(conn, Some(&scope))?;
    let now = unix_now_ms();

    let max_concurrent = input
        .max_concurrent_worktrees
        .unwrap_or(base.max_concurrent_worktrees)
        .clamp(1, 16);
    let daily_budget = input
        .daily_task_budget
        .unwrap_or(base.daily_task_budget)
        .clamp(1, 500);
    let max_duration = input
        .max_task_duration_ms
        .unwrap_or(base.max_task_duration_ms)
        .clamp(30_000, 3_600_000);
    let mode = normalize_action_mode(
        input
            .auto_action_mode
            .as_deref()
            .unwrap_or(&base.auto_action_mode),
    );
    let max_files = input
        .low_risk_max_files
        .unwrap_or(base.low_risk_max_files)
        .clamp(1, 100);
    let max_lines = input
        .low_risk_max_changed_lines
        .unwrap_or(base.low_risk_max_changed_lines)
        .clamp(10, 5000);
    let patterns = input
        .protected_path_patterns
        .unwrap_or(base.protected_path_patterns)
        .trim()
        .to_string();
    let require_gate = input.require_gate_pass.unwrap_or(base.require_gate_pass);
    let auto_recover = input
        .auto_recover_on_launch
        .unwrap_or(base.auto_recover_on_launch);

    conn.execute(
        "INSERT INTO worktree_autonomy_policies (
            repository_path, max_concurrent_worktrees, daily_task_budget,
            max_task_duration_ms, auto_action_mode, low_risk_max_files,
            low_risk_max_changed_lines, protected_path_patterns,
            require_gate_pass, auto_recover_on_launch, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(repository_path) DO UPDATE SET
            max_concurrent_worktrees = excluded.max_concurrent_worktrees,
            daily_task_budget = excluded.daily_task_budget,
            max_task_duration_ms = excluded.max_task_duration_ms,
            auto_action_mode = excluded.auto_action_mode,
            low_risk_max_files = excluded.low_risk_max_files,
            low_risk_max_changed_lines = excluded.low_risk_max_changed_lines,
            protected_path_patterns = excluded.protected_path_patterns,
            require_gate_pass = excluded.require_gate_pass,
            auto_recover_on_launch = excluded.auto_recover_on_launch,
            updated_at = excluded.updated_at",
        params![
            scope,
            max_concurrent,
            daily_budget,
            max_duration,
            mode,
            max_files,
            max_lines,
            patterns,
            i64::from(require_gate),
            i64::from(auto_recover),
            now
        ],
    )
    .map_err(|e| format!("保存自治策略失败: {e}"))?;

    get_autonomy_policy(conn, Some(&scope))
}

pub(crate) fn check_dispatch_budget(
    conn: &Connection,
    repository_path: Option<&str>,
) -> Result<WorktreeBudgetSnapshot, String> {
    let policy = get_autonomy_policy(conn, repository_path)?;
    let cutoff = unix_now_ms() - MS_PER_DAY;

    let active_running_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM worktree_inbox_tasks
             WHERE status IN ('queued', 'running', 'verifying', 'healing', 'merge_queued')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| format!("统计活跃并发任务失败: {e}"))?;

    let today_task_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM worktree_inbox_tasks WHERE created_at >= ?1",
            params![cutoff],
            |row| row.get(0),
        )
        .map_err(|e| format!("统计 24 小时任务预算失败: {e}"))?;

    let blocked_reason = if active_running_count >= policy.max_concurrent_worktrees {
        Some(format!(
            "已触发并发熔断：当前运行中 Worktree 任务 {active_running_count}/{}，请等待现有任务完成后再派发",
            policy.max_concurrent_worktrees
        ))
    } else if today_task_count >= policy.daily_task_budget {
        Some(format!(
            "已触发日预算熔断：近 24 小时已派发 {today_task_count}/{} 个任务，可在「自治策略」中调整上限",
            policy.daily_task_budget
        ))
    } else {
        None
    };

    Ok(WorktreeBudgetSnapshot {
        repository_path: policy.repository_path,
        active_running_count,
        max_concurrent_worktrees: policy.max_concurrent_worktrees,
        today_task_count,
        daily_task_budget: policy.daily_task_budget,
        can_dispatch: blocked_reason.is_none(),
        blocked_reason,
    })
}

pub(crate) fn evaluate_task_risk(
    policy: &WorktreeAutonomyPolicy,
    gate_passed: Option<bool>,
    changed_files: &[String],
    insertions: i64,
    deletions: i64,
) -> WorktreeRiskEvaluation {
    let mut reasons = Vec::new();
    let mut matched_protected_paths = Vec::new();

    if policy.require_gate_pass && gate_passed != Some(true) {
        reasons.push(match gate_passed {
            Some(false) => "M1 硬验证门闸未通过".to_string(),
            None => "当前仓库未产出 M1 硬验证通过证据".to_string(),
            Some(true) => String::new(),
        });
    }

    let file_count = changed_files.len() as i64;
    if file_count > policy.low_risk_max_files {
        reasons.push(format!(
            "改动文件数（{file_count}）超过低风险阈值（{}）",
            policy.low_risk_max_files
        ));
    }

    let total_lines = insertions.max(0) + deletions.max(0);
    if total_lines > policy.low_risk_max_changed_lines {
        reasons.push(format!(
            "改动总行数（{total_lines}）超过低风险阈值（{}）",
            policy.low_risk_max_changed_lines
        ));
    }

    let patterns: Vec<String> = policy
        .protected_path_patterns
        .split([',', '\n', ';'])
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    for file in changed_files {
        let lower = file.to_ascii_lowercase();
        if patterns.iter().any(|pat| lower.contains(pat)) {
            matched_protected_paths.push(file.clone());
        }
    }
    if !matched_protected_paths.is_empty() {
        reasons.push(format!(
            "触及受保护敏感路径：{}",
            matched_protected_paths.join(", ")
        ));
    }

    let is_low_risk = reasons.is_empty();
    let risk_level = if is_low_risk { "low" } else { "high" }.to_string();
    let recommended_action = if !is_low_risk {
        "review_only"
    } else {
        match policy.auto_action_mode.as_str() {
            "auto_merge_low_risk" => "auto_merge",
            "auto_pr_low_risk" => "auto_pr",
            _ => "review_only",
        }
    }
    .to_string();

    if is_low_risk {
        reasons.push("满足低风险自动放行条件（门闸通过、改动范围可控且未触及受保护路径）".to_string());
    }

    WorktreeRiskEvaluation {
        risk_level,
        recommended_action,
        reasons,
        matched_protected_paths,
    }
}

pub(crate) fn reconcile_interrupted_tasks(
    conn: &Connection,
    repository_path: Option<&str>,
) -> Result<WorktreeRecoveryReport, String> {
    let repo = repository_path
        .map(|p| p.trim().trim_end_matches(['/', '\\']).to_string())
        .filter(|s| !s.is_empty() && s != "__ALL__");

    let rows: Vec<(String, String, String)> = if let Some(r) = repo {
        let mut stmt = conn
            .prepare(
                "SELECT id, worktree_path, status FROM worktree_inbox_tasks
                 WHERE repository_path = ?1
                   AND status IN ('queued', 'running', 'verifying', 'healing', 'merge_queued')",
            )
            .map_err(|e| e.to_string())?;
        let collected = stmt
            .query_map(params![r], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        collected
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, worktree_path, status FROM worktree_inbox_tasks
                 WHERE status IN ('queued', 'running', 'verifying', 'healing', 'merge_queued')",
            )
            .map_err(|e| e.to_string())?;
        let collected = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        collected
    };

    let now = unix_now_ms();
    let mut recovered_task_ids = Vec::new();
    let mut failed_missing = 0usize;

    for (task_id, wt_path, prev_status) in rows {
        let wt_exists = Path::new(&wt_path).is_dir();
        if wt_exists {
            let msg = format!(
                "检测到上次应用退出前任务停留在「{prev_status}」状态，已自动恢复并保留原 Worktree，可直接点击「重新执行」续跑"
            );
            conn.execute(
                "UPDATE worktree_inbox_tasks
                 SET status = 'changes_requested',
                     merge_queue_status = 'none',
                     error_message = ?1,
                     updated_at = ?2
                 WHERE id = ?3",
                params![msg, now, task_id],
            )
            .map_err(|e| format!("恢复中断任务失败: {e}"))?;
        } else {
            failed_missing += 1;
            let msg = format!(
                "检测到上次应用退出前任务停留在「{prev_status}」状态，且临时 Worktree 已不存在，已标记失败"
            );
            conn.execute(
                "UPDATE worktree_inbox_tasks
                 SET status = 'failed',
                     merge_queue_status = 'none',
                     error_message = ?1,
                     updated_at = ?2
                 WHERE id = ?3",
                params![msg, now, task_id],
            )
            .map_err(|e| format!("标记丢失 Worktree 任务失败: {e}"))?;
        }
        recovered_task_ids.push(task_id);
    }

    let recovered_count = recovered_task_ids.len();
    let summary = if recovered_count == 0 {
        "未发现残留中断任务，所有 Worktree 状态一致".to_string()
    } else {
        format!(
            "已自动对账恢复 {recovered_count} 个中断任务（其中 {failed_missing} 个因 Worktree 丢失标为失败）"
        )
    };

    Ok(WorktreeRecoveryReport {
        recovered_count,
        recovered_task_ids,
        failed_missing_worktree_count: failed_missing,
        summary,
    })
}

#[tauri::command]
pub(crate) async fn worktree_autonomy_get_policy(
    app: AppHandle,
    repository_path: Option<String>,
) -> Result<WorktreeAutonomyPolicy, String> {
    run_db(&app, move |conn| {
        get_autonomy_policy(conn, repository_path.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_autonomy_save_policy(
    app: AppHandle,
    input: SaveWorktreeAutonomyPolicyInput,
) -> Result<WorktreeAutonomyPolicy, String> {
    run_db(&app, move |conn| save_autonomy_policy(conn, input)).await
}

#[tauri::command]
pub(crate) async fn worktree_autonomy_check_budget(
    app: AppHandle,
    repository_path: Option<String>,
) -> Result<WorktreeBudgetSnapshot, String> {
    run_db(&app, move |conn| {
        check_dispatch_budget(conn, repository_path.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_autonomy_reconcile_interrupted(
    app: AppHandle,
    repository_path: Option<String>,
) -> Result<WorktreeRecoveryReport, String> {
    let repo_emit = repository_path.clone().unwrap_or_default();
    let report = run_db(&app, move |conn| {
        reconcile_interrupted_tasks(conn, repository_path.as_deref())
    })
    .await?;
    if report.recovered_count > 0 {
        emit_inbox_changed(&app, &repo_emit);
    }
    Ok(report)
}

#[tauri::command]
pub(crate) async fn worktree_autonomy_evaluate_task(
    app: AppHandle,
    task_id: String,
) -> Result<WorktreeRiskEvaluation, String> {
    let task = run_db(&app, move |conn| get_inbox_task(conn, &task_id)).await?;
    let repo = task.repository_path.clone();
    let policy = run_db(&app, move |conn| get_autonomy_policy(conn, Some(&repo))).await?;
    let wt_path = task.worktree_path.clone();
    let diff = crate::blocking_ipc::run_blocking("worktree_autonomy_inspect_diff", move || {
        inspect_inbox_worktree_diff_blocking(&wt_path)
    })
    .await
    .ok();

    let changed_files = diff
        .as_ref()
        .map(|d| d.changed_files.clone())
        .unwrap_or_default();
    let insertions = diff
        .as_ref()
        .map(|d| d.diff_insertions)
        .unwrap_or(task.diff_insertions);
    let deletions = diff
        .as_ref()
        .map(|d| d.diff_deletions)
        .unwrap_or(task.diff_deletions);

    Ok(evaluate_task_risk(
        &policy,
        task.gate_passed,
        &changed_files,
        insertions,
        deletions,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wise_db::open_migrated_test_connection;
    use crate::worktree_inbox::{
        create_inbox_task, prepare_inbox_worktree_blocking, update_inbox_task_state,
        CreateWorktreeInboxTaskInput, UpdateWorktreeInboxTaskInput,
    };

    fn init_repo(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wise_wt_autonomy_{label}_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let repo = git2::Repository::init(&dir).unwrap();
        std::fs::write(dir.join("README.md"), "autonomy\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("README.md")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("wise", "wise@local").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();
        dir
    }

    #[test]
    fn autonomy_policy_crud_and_global_fallback() {
        let conn = open_migrated_test_connection();
        let saved_global = save_autonomy_policy(
            &conn,
            SaveWorktreeAutonomyPolicyInput {
                repository_path: None,
                max_concurrent_worktrees: Some(5),
                daily_task_budget: Some(30),
                auto_action_mode: Some("auto_pr_low_risk".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(saved_global.max_concurrent_worktrees, 5);
        assert_eq!(saved_global.auto_action_mode, "auto_pr_low_risk");

        let inherited = get_autonomy_policy(&conn, Some("/tmp/repo-a")).unwrap();
        assert_eq!(inherited.max_concurrent_worktrees, 5);
        assert_eq!(inherited.auto_action_mode, "auto_pr_low_risk");
    }

    #[test]
    fn autonomy_risk_evaluation_blocks_protected_paths_and_allows_low_risk() {
        let mut policy = WorktreeAutonomyPolicy::default_for("/tmp/repo");
        policy.auto_action_mode = "auto_merge_low_risk".to_string();

        let low = evaluate_task_risk(
            &policy,
            Some(true),
            &["src/utils/format.ts".to_string(), "src/utils/format.test.ts".to_string()],
            30,
            10,
        );
        assert_eq!(low.risk_level, "low");
        assert_eq!(low.recommended_action, "auto_merge");

        let high = evaluate_task_risk(
            &policy,
            Some(true),
            &["src-tauri/migrations/072_init.sql".to_string()],
            15,
            0,
        );
        assert_eq!(high.risk_level, "high");
        assert_eq!(high.recommended_action, "review_only");
        assert_eq!(high.matched_protected_paths.len(), 1);
    }

    #[test]
    fn autonomy_budget_and_reconcile_interrupted_tasks() {
        let conn = open_migrated_test_connection();
        let repo_dir = init_repo("budget");
        let repo = repo_dir.to_string_lossy().to_string();

        save_autonomy_policy(
            &conn,
            SaveWorktreeAutonomyPolicyInput {
                repository_path: Some(repo.clone()),
                max_concurrent_worktrees: Some(1),
                daily_task_budget: Some(10),
                ..Default::default()
            },
        )
        .unwrap();

        let t1 = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "中断任务测试".to_string(),
                prompt: "测试重启恢复".to_string(),
                engine: "claude".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        prepare_inbox_worktree_blocking(&repo, &t1.base_commit, &t1.branch_name, &t1.worktree_path)
            .unwrap();
        update_inbox_task_state(
            &conn,
            UpdateWorktreeInboxTaskInput {
                task_id: t1.id.clone(),
                status: "running".to_string(),
                ..Default::default()
            },
        )
        .unwrap();

        let budget = check_dispatch_budget(&conn, Some(&repo)).unwrap();
        assert!(!budget.can_dispatch);
        assert!(budget.blocked_reason.unwrap().contains("并发熔断"));

        let rec = reconcile_interrupted_tasks(&conn, Some(&repo)).unwrap();
        assert_eq!(rec.recovered_count, 1);
        assert_eq!(rec.failed_missing_worktree_count, 0);

        let after = get_inbox_task(&conn, &t1.id).unwrap();
        assert_eq!(after.status, "changes_requested");

        let budget_after = check_dispatch_budget(&conn, Some(&repo)).unwrap();
        assert!(budget_after.can_dispatch);

        let _ = crate::worktree_inbox::cleanup_inbox_worktree_blocking(
            &repo,
            &t1.worktree_path,
            &t1.branch_name,
        );
        let _ = std::fs::remove_dir_all(&repo_dir);
    }
}
