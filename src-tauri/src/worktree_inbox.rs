//! Worktree 并行编排 + 异步验收收件箱主工作流（含本地全自动闭环）：
//! - 支持单仓或多仓并发派发隔离 Git Worktree 任务，绝不污染主工作区
//! - 自动接入 M1 硬验证门闸证据、支持验证失败有界自愈循环与 M4 跨引擎回退追踪
//! - 支持串行 Merge Queue：自动 Rebase 到主分支最新 HEAD、检测并暴露冲突文件供 AI 解冲突、复验后无冲突合入并清理 Worktree

use std::fs;
use std::path::Path;
use std::process::Command;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::wise_db::{in_write_tx, unix_now_ms, WiseDb};

pub const WORKTREE_INBOX_CHANGED_EVENT: &str = "wise-worktree-inbox-changed";
const MAX_DIFF_PATCH_BYTES: usize = 64 * 1024;
const MAX_CONFLICT_PREVIEW_BYTES: usize = 12 * 1024;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateWorktreeInboxTaskInput {
    pub repository_path: String,
    pub title: String,
    pub prompt: String,
    pub engine: String,
    pub model: Option<String>,
    pub max_heal_attempts: Option<i64>,
    pub depends_on_task_id: Option<String>,
    pub source_kind: Option<String>,
    pub source_ref: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateWorktreeInboxTaskInput {
    pub task_id: String,
    pub status: String,
    pub session_id: Option<String>,
    pub verification_run_id: Option<String>,
    pub gate_passed: Option<bool>,
    pub diff_files_count: Option<i64>,
    pub diff_insertions: Option<i64>,
    pub diff_deletions: Option<i64>,
    pub summary: Option<String>,
    pub duration_ms: Option<i64>,
    pub error_message: Option<String>,
    pub active_engine: Option<String>,
    pub heal_attempts: Option<i64>,
    pub max_heal_attempts: Option<i64>,
    pub fallback_history_json: Option<String>,
    pub merge_queue_status: Option<String>,
    pub merge_strategy: Option<String>,
    pub conflict_files_json: Option<String>,
    pub rebase_attempts: Option<i64>,
    pub merge_queue_error: Option<String>,
    pub clear_merge_queue_error: Option<bool>,
    pub pr_auto_fix_enabled: Option<bool>,
    pub pr_auto_fix_attempts: Option<i64>,
    pub pr_last_feedback_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInboxTask {
    pub id: String,
    pub repository_path: String,
    pub title: String,
    pub prompt: String,
    pub engine: String,
    pub model: Option<String>,
    pub base_commit: String,
    pub branch_name: String,
    pub worktree_path: String,
    pub status: String,
    pub session_id: Option<String>,
    pub verification_run_id: Option<String>,
    pub gate_passed: Option<bool>,
    pub diff_files_count: i64,
    pub diff_insertions: i64,
    pub diff_deletions: i64,
    pub summary: Option<String>,
    pub review_notes: Option<String>,
    pub revision_count: i64,
    pub duration_ms: i64,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub finished_at: Option<i64>,
    pub resolved_at: Option<i64>,
    pub heal_attempts: i64,
    pub max_heal_attempts: i64,
    pub active_engine: Option<String>,
    pub fallback_history_json: Option<String>,
    pub merge_queue_status: String,
    pub merge_strategy: Option<String>,
    pub conflict_files_json: Option<String>,
    pub rebase_attempts: i64,
    pub merge_queue_error: Option<String>,
    pub pr_number: Option<i64>,
    pub pr_url: Option<String>,
    pub pr_state: String,
    pub pr_base_branch: Option<String>,
    pub pr_ci_status: String,
    pub pr_ci_summary_json: Option<String>,
    pub pr_review_status: String,
    pub pr_last_feedback_digest: Option<String>,
    pub pr_auto_fix_enabled: bool,
    pub pr_auto_fix_attempts: i64,
    pub pr_last_synced_at: Option<i64>,
    pub preview_url: Option<String>,
    pub ui_verify_status: String,
    pub ui_verify_summary: Option<String>,
    pub ui_verify_evidence_json: Option<String>,
    pub depends_on_task_id: Option<String>,
    pub source_kind: String,
    pub source_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInboxSummary {
    pub total: i64,
    pub running: i64,
    pub healing: i64,
    pub merge_queued: i64,
    pub ready_for_review: i64,
    pub changes_requested: i64,
    pub merged: i64,
    pub failed: i64,
    pub discarded: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInboxDiffPreview {
    pub diff_files_count: i64,
    pub diff_insertions: i64,
    pub diff_deletions: i64,
    pub changed_files: Vec<String>,
    pub diff_patch: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptWorktreeInboxResult {
    pub task: WorktreeInboxTask,
    pub strategy: String,
    pub cleaned_worktree: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRebaseResult {
    /// "clean" | "conflicts"
    pub status: String,
    pub target_head: String,
    pub conflict_files: Vec<String>,
    pub conflict_preview: String,
}

pub(crate) fn normalize_repo_path(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).to_string()
}

fn new_task_id() -> String {
    format!("wtbx_{}", uuid::Uuid::new_v4().simple())
}

fn normalize_status(raw: &str) -> &'static str {
    match raw.trim() {
        "queued" => "queued",
        "running" => "running",
        "verifying" => "verifying",
        "healing" => "healing",
        "merge_queued" => "merge_queued",
        "ready_for_review" => "ready_for_review",
        "changes_requested" => "changes_requested",
        "merged" => "merged",
        "discarded" => "discarded",
        _ => "failed",
    }
}

fn normalize_merge_queue_status(raw: &str) -> &'static str {
    match raw.trim() {
        "none" => "none",
        "queued" => "queued",
        "rebasing" => "rebasing",
        "resolving_conflicts" => "resolving_conflicts",
        "re_verifying" => "re_verifying",
        "merged" => "merged",
        "conflict_failed" => "conflict_failed",
        _ => "none",
    }
}

pub(crate) fn resolve_worktree_base_dir(
    repository_path: &str,
) -> Result<(String, std::path::PathBuf), String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repository_path)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("定位 Git 仓库根失败: {e}"))?;
    if !out.status.success() {
        return Err("目标目录不是有效的 Git 仓库".to_string());
    }
    let repo_root = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let root_path = Path::new(&repo_root);
    let parent = root_path
        .parent()
        .ok_or_else(|| "仓库根目录无上级目录，无法创建隔离 Worktree".to_string())?;
    let wt_parent = parent.join("wise-worktrees");
    fs::create_dir_all(&wt_parent).map_err(|e| format!("创建 wise-worktrees 失败: {e}"))?;
    Ok((repo_root, wt_parent))
}

fn map_task_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorktreeInboxTask> {
    Ok(WorktreeInboxTask {
        id: r.get(0)?,
        repository_path: r.get(1)?,
        title: r.get(2)?,
        prompt: r.get(3)?,
        engine: r.get(4)?,
        model: r.get(5)?,
        base_commit: r.get(6)?,
        branch_name: r.get(7)?,
        worktree_path: r.get(8)?,
        status: r.get(9)?,
        session_id: r.get(10)?,
        verification_run_id: r.get(11)?,
        gate_passed: r.get::<_, Option<i64>>(12)?.map(|v| v != 0),
        diff_files_count: r.get(13)?,
        diff_insertions: r.get(14)?,
        diff_deletions: r.get(15)?,
        summary: r.get(16)?,
        review_notes: r.get(17)?,
        revision_count: r.get(18)?,
        duration_ms: r.get(19)?,
        error_message: r.get(20)?,
        created_at: r.get(21)?,
        updated_at: r.get(22)?,
        finished_at: r.get(23)?,
        resolved_at: r.get(24)?,
        heal_attempts: r.get(25)?,
        max_heal_attempts: r.get(26)?,
        active_engine: r.get(27)?,
        fallback_history_json: r.get(28)?,
        merge_queue_status: r.get(29)?,
        merge_strategy: r.get(30)?,
        conflict_files_json: r.get(31)?,
        rebase_attempts: r.get(32)?,
        merge_queue_error: r.get(33)?,
        pr_number: r.get(34)?,
        pr_url: r.get(35)?,
        pr_state: r.get(36)?,
        pr_base_branch: r.get(37)?,
        pr_ci_status: r.get(38)?,
        pr_ci_summary_json: r.get(39)?,
        pr_review_status: r.get(40)?,
        pr_last_feedback_digest: r.get(41)?,
        pr_auto_fix_enabled: r.get::<_, i64>(42)? != 0,
        pr_auto_fix_attempts: r.get(43)?,
        pr_last_synced_at: r.get(44)?,
        preview_url: r.get(45)?,
        ui_verify_status: r.get(46)?,
        ui_verify_summary: r.get(47)?,
        ui_verify_evidence_json: r.get(48)?,
        depends_on_task_id: r.get(49)?,
        source_kind: r.get(50)?,
        source_ref: r.get(51)?,
    })
}

const SELECT_TASK_COLS: &str = "id, repository_path, title, prompt, engine, model,
    base_commit, branch_name, worktree_path, status, session_id, verification_run_id,
    gate_passed, diff_files_count, diff_insertions, diff_deletions, summary, review_notes,
    revision_count, duration_ms, error_message, created_at, updated_at, finished_at, resolved_at,
    heal_attempts, max_heal_attempts, active_engine, fallback_history_json,
    merge_queue_status, merge_strategy, conflict_files_json, rebase_attempts, merge_queue_error,
    pr_number, pr_url, pr_state, pr_base_branch, pr_ci_status, pr_ci_summary_json,
    pr_review_status, pr_last_feedback_digest, pr_auto_fix_enabled, pr_auto_fix_attempts, pr_last_synced_at,
    preview_url, ui_verify_status, ui_verify_summary, ui_verify_evidence_json,
    depends_on_task_id, source_kind, source_ref";

pub(crate) fn get_inbox_task(conn: &Connection, task_id: &str) -> Result<WorktreeInboxTask, String> {
    let sql = format!("SELECT {SELECT_TASK_COLS} FROM worktree_inbox_tasks WHERE id = ?1");
    conn.query_row(&sql, params![task_id], map_task_row)
        .optional()
        .map_err(|e| format!("查询异步验收任务失败: {e}"))?
        .ok_or_else(|| format!("异步验收任务不存在: {task_id}"))
}

pub(crate) fn create_inbox_task(
    conn: &Connection,
    input: CreateWorktreeInboxTaskInput,
) -> Result<WorktreeInboxTask, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let prompt = input.prompt.trim();
    if prompt.is_empty() {
        return Err("任务提示词不能为空".to_string());
    }
    let title = {
        let t = input.title.trim();
        if t.is_empty() {
            prompt.chars().take(48).collect::<String>()
        } else {
            t.to_string()
        }
    };
    let engine = {
        let e = input.engine.trim();
        if e.is_empty() {
            "claude".to_string()
        } else {
            e.to_string()
        }
    };
    let max_heal_attempts = input.max_heal_attempts.unwrap_or(2).clamp(0, 5);

    let (repo_root, wt_parent) = resolve_worktree_base_dir(&repo)?;
    let base_commit =
        crate::verification_runner::git_head(&repo_root).unwrap_or_else(|| "HEAD".to_string());
    let task_id = new_task_id();
    let short_id: String = task_id
        .chars()
        .rev()
        .take(8)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let branch_name = format!("wise/inbox/{short_id}");
    let worktree_path = wt_parent
        .join(format!("inbox-{short_id}"))
        .to_string_lossy()
        .to_string();
    let now = unix_now_ms();
    let depends_on = input
        .depends_on_task_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let source_kind = input
        .source_kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if depends_on.is_some() { "dag_chain" } else { "manual" })
        .to_string();
    let source_ref = input
        .source_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    conn.execute(
        "INSERT INTO worktree_inbox_tasks (
            id, repository_path, title, prompt, engine, model,
            base_commit, branch_name, worktree_path, status,
            max_heal_attempts, active_engine, merge_queue_status,
            depends_on_task_id, source_kind, source_ref,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'queued', ?10, ?5, 'none', ?11, ?12, ?13, ?14, ?14)",
        params![
            task_id,
            repo,
            title,
            prompt,
            engine,
            input.model,
            base_commit,
            branch_name,
            worktree_path,
            max_heal_attempts,
            depends_on,
            source_kind,
            source_ref,
            now
        ],
    )
    .map_err(|e| format!("创建异步验收任务失败: {e}"))?;

    get_inbox_task(conn, &task_id)
}

pub(crate) fn update_inbox_task_state(
    conn: &Connection,
    input: UpdateWorktreeInboxTaskInput,
) -> Result<WorktreeInboxTask, String> {
    let status = normalize_status(&input.status);
    let merge_q = input
        .merge_queue_status
        .as_deref()
        .map(normalize_merge_queue_status);
    let clear_mq_err = input.clear_merge_queue_error.unwrap_or(false);
    let now = unix_now_ms();
    let finished_at = if matches!(status, "ready_for_review" | "failed") {
        Some(now)
    } else {
        None
    };

    conn.execute(
        "UPDATE worktree_inbox_tasks
         SET status = ?1,
             session_id = COALESCE(?2, session_id),
             verification_run_id = COALESCE(?3, verification_run_id),
             gate_passed = COALESCE(?4, gate_passed),
             diff_files_count = COALESCE(?5, diff_files_count),
             diff_insertions = COALESCE(?6, diff_insertions),
             diff_deletions = COALESCE(?7, diff_deletions),
             summary = COALESCE(?8, summary),
             duration_ms = COALESCE(?9, duration_ms),
             error_message = ?10,
             active_engine = COALESCE(?11, active_engine),
             heal_attempts = COALESCE(?12, heal_attempts),
             max_heal_attempts = COALESCE(?13, max_heal_attempts),
             fallback_history_json = COALESCE(?14, fallback_history_json),
             merge_queue_status = COALESCE(?15, merge_queue_status),
             merge_strategy = COALESCE(?16, merge_strategy),
             conflict_files_json = CASE WHEN ?20 = 1 THEN NULL ELSE COALESCE(?17, conflict_files_json) END,
             rebase_attempts = COALESCE(?18, rebase_attempts),
             merge_queue_error = CASE WHEN ?20 = 1 THEN NULL ELSE COALESCE(?19, merge_queue_error) END,
             pr_auto_fix_enabled = COALESCE(?21, pr_auto_fix_enabled),
             pr_auto_fix_attempts = COALESCE(?22, pr_auto_fix_attempts),
             pr_last_feedback_digest = COALESCE(?23, pr_last_feedback_digest),
             updated_at = ?24,
             finished_at = COALESCE(?25, finished_at)
         WHERE id = ?26",
        params![
            status,
            input.session_id,
            input.verification_run_id,
            input.gate_passed.map(i64::from),
            input.diff_files_count,
            input.diff_insertions,
            input.diff_deletions,
            input.summary,
            input.duration_ms,
            input.error_message,
            input.active_engine,
            input.heal_attempts,
            input.max_heal_attempts.map(|v| v.clamp(0, 5)),
            input.fallback_history_json,
            merge_q,
            input.merge_strategy,
            input.conflict_files_json,
            input.rebase_attempts,
            input.merge_queue_error,
            i64::from(clear_mq_err),
            input.pr_auto_fix_enabled.map(i64::from),
            input.pr_auto_fix_attempts,
            input.pr_last_feedback_digest,
            now,
            finished_at,
            input.task_id
        ],
    )
    .map_err(|e| format!("更新异步验收任务状态失败: {e}"))?;

    get_inbox_task(conn, &input.task_id)
}

pub(crate) fn request_inbox_task_changes(
    conn: &Connection,
    task_id: &str,
    feedback: &str,
) -> Result<WorktreeInboxTask, String> {
    let note = feedback.trim();
    if note.is_empty() {
        return Err("请填写修改意见后再打回".to_string());
    }
    let existing = get_inbox_task(conn, task_id)?;
    let next_rev = existing.revision_count + 1;
    let combined_notes = match existing.review_notes.as_deref().map(str::trim) {
        Some(prev) if !prev.is_empty() => format!("{prev}\n\n[第 {next_rev} 轮批注] {note}"),
        _ => format!("[第 {next_rev} 轮批注] {note}"),
    };
    let now = unix_now_ms();
    conn.execute(
        "UPDATE worktree_inbox_tasks
         SET status = 'changes_requested',
             review_notes = ?1,
             revision_count = ?2,
             error_message = NULL,
             merge_queue_status = 'none',
             conflict_files_json = NULL,
             merge_queue_error = NULL,
             updated_at = ?3
         WHERE id = ?4",
        params![combined_notes, next_rev, now, task_id],
    )
    .map_err(|e| format!("记录修改批注失败: {e}"))?;

    get_inbox_task(conn, task_id)
}

pub(crate) fn mark_inbox_task_resolved(
    conn: &Connection,
    task_id: &str,
    status: &str,
) -> Result<WorktreeInboxTask, String> {
    let (normalized, mq_status) = if status == "merged" {
        ("merged", "merged")
    } else {
        ("discarded", "none")
    };
    let now = unix_now_ms();
    in_write_tx(conn, |conn| {
        conn.execute(
            "UPDATE worktree_inbox_tasks
             SET status = ?1,
                 merge_queue_status = ?2,
                 conflict_files_json = NULL,
                 merge_queue_error = NULL,
                 updated_at = ?3,
                 resolved_at = ?3
             WHERE id = ?4",
            params![normalized, mq_status, now, task_id],
        )
        .map_err(|e| format!("更新任务终态失败: {e}"))?;
        Ok(())
    })?;
    get_inbox_task(conn, task_id)
}

pub(crate) fn list_inbox_tasks(
    conn: &Connection,
    repository_path: Option<&str>,
    status_filter: Option<&str>,
    limit: i64,
) -> Result<Vec<WorktreeInboxTask>, String> {
    let safe_limit = limit.clamp(1, 200);
    let repo = repository_path
        .map(normalize_repo_path)
        .filter(|s| !s.is_empty());
    let status = status_filter
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");

    let (sql, rows_res) = match (repo.as_deref(), status) {
        (Some(r), Some(s)) => {
            let sql = format!(
                "SELECT {SELECT_TASK_COLS} FROM worktree_inbox_tasks
                 WHERE repository_path = ?1 AND status = ?2
                 ORDER BY updated_at DESC LIMIT ?3"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let res = stmt
                .query_map(params![r, s, safe_limit], map_task_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            (sql, res)
        }
        (Some(r), None) => {
            let sql = format!(
                "SELECT {SELECT_TASK_COLS} FROM worktree_inbox_tasks
                 WHERE repository_path = ?1
                 ORDER BY updated_at DESC LIMIT ?2"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let res = stmt
                .query_map(params![r, safe_limit], map_task_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            (sql, res)
        }
        (None, Some(s)) => {
            let sql = format!(
                "SELECT {SELECT_TASK_COLS} FROM worktree_inbox_tasks
                 WHERE status = ?1
                 ORDER BY updated_at DESC LIMIT ?2"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let res = stmt
                .query_map(params![s, safe_limit], map_task_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            (sql, res)
        }
        (None, None) => {
            let sql = format!(
                "SELECT {SELECT_TASK_COLS} FROM worktree_inbox_tasks
                 ORDER BY updated_at DESC LIMIT ?1"
            );
            let mut stmt = conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
            let res = stmt
                .query_map(params![safe_limit], map_task_row)
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            (sql, res)
        }
    };
    let _ = sql;
    Ok(rows_res)
}

pub(crate) fn get_inbox_summary(
    conn: &Connection,
    repository_path: Option<&str>,
) -> Result<WorktreeInboxSummary, String> {
    let repo = repository_path
        .map(normalize_repo_path)
        .filter(|s| !s.is_empty());

    let pairs: Vec<(String, i64)> = if let Some(r) = repo {
        let mut stmt = conn
            .prepare_cached(
                "SELECT status, COUNT(*) FROM worktree_inbox_tasks
                 WHERE repository_path = ?1 GROUP BY status",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![r], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows
    } else {
        let mut stmt = conn
            .prepare_cached("SELECT status, COUNT(*) FROM worktree_inbox_tasks GROUP BY status")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    let mut summary = WorktreeInboxSummary::default();
    for (status, count) in pairs {
        summary.total += count;
        match status.as_str() {
            "queued" | "running" | "verifying" => summary.running += count,
            "healing" => {
                summary.running += count;
                summary.healing += count;
            }
            "merge_queued" => {
                summary.running += count;
                summary.merge_queued += count;
            }
            "ready_for_review" => summary.ready_for_review += count,
            "changes_requested" => summary.changes_requested += count,
            "merged" => summary.merged += count,
            "failed" => summary.failed += count,
            "discarded" => summary.discarded += count,
            _ => {}
        }
    }
    Ok(summary)
}

pub(crate) fn prepare_inbox_worktree_blocking(
    repository_path: &str,
    base_commit: &str,
    branch_name: &str,
    worktree_path: &str,
) -> Result<(), String> {
    let (repo_root, _) = resolve_worktree_base_dir(repository_path)?;
    let repo_canon =
        fs::canonicalize(Path::new(&repo_root)).map_err(|e| format!("仓库根路径无效: {e}"))?;
    let wt_path = Path::new(worktree_path);
    if wt_path.starts_with(&repo_canon) {
        return Err("安全拦截：隔离 Worktree 不能落在主仓库目录内".to_string());
    }
    // 复跑/自愈/打回修改场景：若 Worktree 已存在且是有效目录，直接复用保留上下文改动
    if wt_path.is_dir() && wt_path.join(".git").exists() {
        return Ok(());
    }
    if wt_path.exists() {
        let _ = Command::new("git")
            .arg("-C")
            .arg(&repo_root)
            .args(["worktree", "remove", "--force", worktree_path])
            .output();
        let _ = fs::remove_dir_all(wt_path);
    }

    let out = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["worktree", "add", worktree_path, "-b", branch_name, base_commit])
        .output()
        .map_err(|e| format!("创建隔离 Worktree 失败: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("git worktree add 失败: {stderr}"));
    }
    Ok(())
}

pub(crate) fn inspect_inbox_worktree_diff_blocking(
    worktree_path: &str,
) -> Result<WorktreeInboxDiffPreview, String> {
    if !Path::new(worktree_path).is_dir() {
        return Err("该任务的临时 Worktree 已被清理，无法查看实时 Diff".to_string());
    }

    let mut changed_files = Vec::new();
    let mut insertions = 0i64;
    let mut deletions = 0i64;

    if let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["diff", "--numstat", "HEAD"])
        .output()
    {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let mut parts = line.splitn(3, '\t');
                let a = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
                let d = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
                let p = parts.next().unwrap_or("").trim();
                if !p.is_empty() {
                    changed_files.push(p.to_string());
                    insertions += a;
                    deletions += d;
                }
            }
        }
    }

    let mut untracked_files = Vec::new();
    if let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["ls-files", "--others", "--exclude-standard"])
        .output()
    {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let p = line.trim();
                if !p.is_empty() {
                    changed_files.push(p.to_string());
                    untracked_files.push(p.to_string());
                }
            }
        }
    }

    let mut patch = String::new();
    if let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["diff", "HEAD"])
        .output()
    {
        if out.status.success() {
            patch.push_str(&String::from_utf8_lossy(&out.stdout));
        }
    }

    for rel in untracked_files.iter().take(8) {
        let abs = Path::new(worktree_path).join(rel);
        if let Ok(content) = fs::read_to_string(&abs) {
            let line_count = content.lines().count() as i64;
            insertions += line_count;
            patch.push_str(&format!("\n--- /dev/null\n+++ b/{rel}\n"));
            for l in content.lines().take(120) {
                patch.push('+');
                patch.push_str(l);
                patch.push('\n');
            }
        }
    }

    let mut truncated = false;
    if patch.len() > MAX_DIFF_PATCH_BYTES {
        let mut end = MAX_DIFF_PATCH_BYTES;
        while !patch.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        patch.truncate(end);
        patch.push_str("\n... (Diff 内容过长，已截断显示前 64KB) ...\n");
        truncated = true;
    }

    Ok(WorktreeInboxDiffPreview {
        diff_files_count: changed_files.len() as i64,
        diff_insertions: insertions,
        diff_deletions: deletions,
        changed_files,
        diff_patch: patch,
        truncated,
    })
}

pub(crate) fn cleanup_inbox_worktree_blocking(
    repository_path: &str,
    worktree_path: &str,
    branch_name: &str,
) -> bool {
    let Ok((repo_root, _)) = resolve_worktree_base_dir(repository_path) else {
        return false;
    };
    let repo_canon = fs::canonicalize(Path::new(&repo_root)).ok();
    let wt = Path::new(worktree_path);
    if let (Some(a), Some(b)) = (&repo_canon, fs::canonicalize(wt).ok()) {
        if *a == b {
            return false;
        }
    }
    let mut removed = false;
    if wt.exists() {
        let _ = Command::new("git")
            .arg("-C")
            .arg(&repo_root)
            .args(["worktree", "remove", "--force", worktree_path])
            .output();
        if wt.exists() {
            let _ = fs::remove_dir_all(wt);
        }
        removed = true;
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["branch", "-D", branch_name])
        .output();
    let _ = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["worktree", "prune"])
        .output();
    removed
}

pub(crate) fn commit_worktree_changes_if_dirty_blocking(
    worktree_path: &str,
    title: &str,
) -> Result<(), String> {
    let status_out = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|e| format!("检查 Worktree 状态失败: {e}"))?;
    if !String::from_utf8_lossy(&status_out.stdout).trim().is_empty() {
        let add_ok = Command::new("git")
            .arg("-C")
            .arg(worktree_path)
            .args(["add", "-A"])
            .status()
            .map_err(|e| format!("暂存 Worktree 改动失败: {e}"))?;
        if !add_ok.success() {
            return Err("暂存 Worktree 改动失败".to_string());
        }
        let commit_msg = format!("wise inbox: {}", title.chars().take(72).collect::<String>());
        let commit_out = Command::new("git")
            .arg("-C")
            .arg(worktree_path)
            .args([
                "-c",
                "user.name=Wise Inbox",
                "-c",
                "user.email=inbox@wise.local",
                "commit",
                "-m",
                &commit_msg,
            ])
            .output()
            .map_err(|e| format!("提交 Worktree 改动失败: {e}"))?;
        if !commit_out.status.success() {
            let err = String::from_utf8_lossy(&commit_out.stderr).trim().to_string();
            return Err(format!("提交临时分支失败: {err}"));
        }
    }
    Ok(())
}

fn collect_unmerged_files_blocking(worktree_path: &str) -> Vec<String> {
    let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["diff", "--name-only", "--diff-filter=U"])
        .output()
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn collect_conflict_preview_blocking(worktree_path: &str, conflict_files: &[String]) -> String {
    let mut preview = String::new();
    for rel in conflict_files.iter().take(6) {
        let abs = Path::new(worktree_path).join(rel);
        let Ok(content) = fs::read_to_string(&abs) else {
            continue;
        };
        preview.push_str(&format!("=== 冲突文件: {rel} ===\n"));
        for line in content.lines().take(120) {
            preview.push_str(line);
            preview.push('\n');
        }
        preview.push('\n');
        if preview.len() >= MAX_CONFLICT_PREVIEW_BYTES {
            let mut end = MAX_CONFLICT_PREVIEW_BYTES;
            while !preview.is_char_boundary(end) && end > 0 {
                end -= 1;
            }
            preview.truncate(end);
            preview.push_str("\n... (冲突片段已截断) ...\n");
            break;
        }
    }
    preview
}

fn is_rebase_in_progress(worktree_path: &str) -> bool {
    let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["rev-parse", "--git-path", "rebase-merge"])
        .output()
    else {
        return false;
    };
    if out.status.success() {
        let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !p.is_empty() {
            let path = Path::new(&p);
            let resolved = if path.is_absolute() {
                path.to_path_buf()
            } else {
                Path::new(worktree_path).join(path)
            };
            if resolved.exists() {
                return true;
            }
        }
    }
    let Ok(out2) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["rev-parse", "--git-path", "rebase-apply"])
        .output()
    else {
        return false;
    };
    if out2.status.success() {
        let p = String::from_utf8_lossy(&out2.stdout).trim().to_string();
        if !p.is_empty() {
            let path = Path::new(&p);
            let resolved = if path.is_absolute() {
                path.to_path_buf()
            } else {
                Path::new(worktree_path).join(path)
            };
            if resolved.exists() {
                return true;
            }
        }
    }
    false
}

/// 将隔离 Worktree 分支 Rebase 到主仓库当前最新 HEAD：
/// - 若无冲突（或已包含主仓库最新 HEAD），返回 `status = "clean"`
/// - 若存在冲突，保留暂停中的 Rebase 状态并返回冲突文件列表及冲突标记片段，供 AI Agent 自动解冲突
pub(crate) fn rebase_inbox_worktree_onto_head_blocking(
    repository_path: &str,
    worktree_path: &str,
    title: &str,
) -> Result<WorktreeRebaseResult, String> {
    let (repo_root, _) = resolve_worktree_base_dir(repository_path)?;
    if !Path::new(worktree_path).is_dir() {
        return Err(format!("任务 Worktree 目录不存在: {worktree_path}"));
    }

    let target_head = crate::verification_runner::git_head(&repo_root)
        .ok_or_else(|| "无法读取主仓库最新 HEAD".to_string())?;

    // 如果上次意外残留了未完成的 rebase，先安全 abort 再基于最新改动重来
    if is_rebase_in_progress(worktree_path) {
        let _ = Command::new("git")
            .arg("-C")
            .arg(worktree_path)
            .args(["rebase", "--abort"])
            .output();
    }

    commit_worktree_changes_if_dirty_blocking(worktree_path, title)?;

    // 若主仓库最新 HEAD 已经是当前 Worktree 分支祖先，无需 rebase
    let is_ancestor = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["merge-base", "--is-ancestor", &target_head, "HEAD"])
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if is_ancestor {
        return Ok(WorktreeRebaseResult {
            status: "clean".to_string(),
            target_head,
            conflict_files: Vec::new(),
            conflict_preview: String::new(),
        });
    }

    let rebase_out = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args([
            "-c",
            "user.name=Wise Inbox",
            "-c",
            "user.email=inbox@wise.local",
            "rebase",
            &target_head,
        ])
        .output()
        .map_err(|e| format!("执行 git rebase 失败: {e}"))?;

    if rebase_out.status.success() {
        return Ok(WorktreeRebaseResult {
            status: "clean".to_string(),
            target_head,
            conflict_files: Vec::new(),
            conflict_preview: String::new(),
        });
    }

    let conflict_files = collect_unmerged_files_blocking(worktree_path);
    if conflict_files.is_empty() {
        let _ = Command::new("git")
            .arg("-C")
            .arg(worktree_path)
            .args(["rebase", "--abort"])
            .output();
        let stderr = String::from_utf8_lossy(&rebase_out.stderr).trim().to_string();
        return Err(format!("git rebase 失败（未检测到可解冲突文件）: {stderr}"));
    }

    let conflict_preview = collect_conflict_preview_blocking(worktree_path, &conflict_files);
    Ok(WorktreeRebaseResult {
        status: "conflicts".to_string(),
        target_head,
        conflict_files,
        conflict_preview,
    })
}

/// 在 AI Agent 解决冲突文件后继续推进 Rebase。
pub(crate) fn continue_inbox_worktree_rebase_blocking(
    repository_path: &str,
    worktree_path: &str,
) -> Result<WorktreeRebaseResult, String> {
    let (repo_root, _) = resolve_worktree_base_dir(repository_path)?;
    let target_head = crate::verification_runner::git_head(&repo_root).unwrap_or_default();

    if !Path::new(worktree_path).is_dir() {
        return Err(format!("任务 Worktree 目录不存在: {worktree_path}"));
    }

    if !is_rebase_in_progress(worktree_path) {
        return Ok(WorktreeRebaseResult {
            status: "clean".to_string(),
            target_head,
            conflict_files: Vec::new(),
            conflict_preview: String::new(),
        });
    }

    // 检查是否仍残留未清理的冲突标记
    let unmerged_before = collect_unmerged_files_blocking(worktree_path);
    let mut still_marked = Vec::new();
    for rel in &unmerged_before {
        let abs = Path::new(worktree_path).join(rel);
        if let Ok(text) = fs::read_to_string(&abs) {
            if text.contains("<<<<<<<") && text.contains("=======") && text.contains(">>>>>>>") {
                still_marked.push(rel.clone());
            }
        }
    }
    if !still_marked.is_empty() {
        let preview = collect_conflict_preview_blocking(worktree_path, &still_marked);
        return Ok(WorktreeRebaseResult {
            status: "conflicts".to_string(),
            target_head,
            conflict_files: still_marked,
            conflict_preview: preview,
        });
    }

    let add_ok = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["add", "-A"])
        .status()
        .map_err(|e| format!("暂存已解决冲突文件失败: {e}"))?;
    if !add_ok.success() {
        return Err("暂存已解决冲突文件失败".to_string());
    }

    let cont_out = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .env("GIT_EDITOR", "true")
        .args([
            "-c",
            "core.editor=true",
            "-c",
            "user.name=Wise Inbox",
            "-c",
            "user.email=inbox@wise.local",
            "rebase",
            "--continue",
        ])
        .output()
        .map_err(|e| format!("执行 git rebase --continue 失败: {e}"))?;

    if cont_out.status.success() || !is_rebase_in_progress(worktree_path) {
        return Ok(WorktreeRebaseResult {
            status: "clean".to_string(),
            target_head,
            conflict_files: Vec::new(),
            conflict_preview: String::new(),
        });
    }

    let next_conflicts = collect_unmerged_files_blocking(worktree_path);
    if !next_conflicts.is_empty() {
        let preview = collect_conflict_preview_blocking(worktree_path, &next_conflicts);
        return Ok(WorktreeRebaseResult {
            status: "conflicts".to_string(),
            target_head,
            conflict_files: next_conflicts,
            conflict_preview: preview,
        });
    }

    let stderr = String::from_utf8_lossy(&cont_out.stderr).trim().to_string();
    Err(format!("git rebase --continue 失败: {stderr}"))
}

/// 中止进行中的 Rebase，保证原 Worktree 分支回退到安全状态。
pub(crate) fn abort_inbox_worktree_rebase_blocking(worktree_path: &str) -> Result<(), String> {
    if !Path::new(worktree_path).is_dir() {
        return Ok(());
    }
    if is_rebase_in_progress(worktree_path) {
        let _ = Command::new("git")
            .arg("-C")
            .arg(worktree_path)
            .args(["rebase", "--abort"])
            .output();
    }
    Ok(())
}

pub(crate) fn accept_inbox_task_blocking(
    repository_path: &str,
    worktree_path: &str,
    branch_name: &str,
    title: &str,
    strategy: &str,
) -> Result<bool, String> {
    let (repo_root, _) = resolve_worktree_base_dir(repository_path)?;
    if !Path::new(worktree_path).is_dir() {
        return Err(format!("任务 Worktree 目录不存在: {worktree_path}"));
    }

    commit_worktree_changes_if_dirty_blocking(worktree_path, title)?;

    let head_sha = crate::verification_runner::git_head(worktree_path)
        .ok_or_else(|| "无法读取临时分支 HEAD".to_string())?;
    let args: Vec<&str> = if strategy == "cherry_pick" {
        vec!["cherry-pick", &head_sha]
    } else {
        vec!["merge", "--no-edit", branch_name]
    };

    let apply_out = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(&args)
        .output()
        .map_err(|e| format!("合入分支失败: {e}"))?;
    if !apply_out.status.success() {
        let err = String::from_utf8_lossy(&apply_out.stderr).trim().to_string();
        return Err(format!("合入主仓库失败（请先处理冲突或保持主工作区干净）：{err}"));
    }

    let cleaned = cleanup_inbox_worktree_blocking(&repo_root, worktree_path, branch_name);
    Ok(cleaned)
}

pub(crate) async fn run_db<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let state = app.state::<WiseDb>();
        let conn = state.conn();
        f(&conn)
    })
    .await
    .map_err(|e| format!("异步验收收件箱后台任务异常: {e}"))?
}

pub(crate) fn emit_inbox_changed(app: &AppHandle, repository_path: &str) {
    let _ = app.emit(
        WORKTREE_INBOX_CHANGED_EVENT,
        json!({ "repositoryPath": normalize_repo_path(repository_path) }),
    );
}

#[tauri::command]
pub(crate) async fn worktree_inbox_create_task(
    app: AppHandle,
    input: CreateWorktreeInboxTaskInput,
) -> Result<WorktreeInboxTask, String> {
    let repo = input.repository_path.clone();
    let task = run_db(&app, move |conn| create_inbox_task(conn, input)).await?;
    emit_inbox_changed(&app, &repo);
    Ok(task)
}

#[tauri::command]
pub(crate) async fn worktree_inbox_prepare_worktree(
    repository_path: String,
    base_commit: String,
    branch_name: String,
    worktree_path: String,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("worktree_inbox_prepare_worktree", move || {
        prepare_inbox_worktree_blocking(&repository_path, &base_commit, &branch_name, &worktree_path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_update_task(
    app: AppHandle,
    input: UpdateWorktreeInboxTaskInput,
) -> Result<WorktreeInboxTask, String> {
    let task = run_db(&app, move |conn| update_inbox_task_state(conn, input)).await?;
    emit_inbox_changed(&app, &task.repository_path);
    Ok(task)
}

#[tauri::command]
pub(crate) async fn worktree_inbox_inspect_diff(
    worktree_path: String,
) -> Result<WorktreeInboxDiffPreview, String> {
    crate::blocking_ipc::run_blocking("worktree_inbox_inspect_diff", move || {
        inspect_inbox_worktree_diff_blocking(&worktree_path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_list_tasks(
    app: AppHandle,
    repository_path: Option<String>,
    status_filter: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<WorktreeInboxTask>, String> {
    run_db(&app, move |conn| {
        list_inbox_tasks(
            conn,
            repository_path.as_deref(),
            status_filter.as_deref(),
            limit.unwrap_or(80),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_get_summary(
    app: AppHandle,
    repository_path: Option<String>,
) -> Result<WorktreeInboxSummary, String> {
    run_db(&app, move |conn| {
        get_inbox_summary(conn, repository_path.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_accept_task(
    app: AppHandle,
    task_id: String,
    strategy: Option<String>,
) -> Result<AcceptWorktreeInboxResult, String> {
    let strat = if strategy.as_deref() == Some("cherry_pick") {
        "cherry_pick".to_string()
    } else {
        "merge".to_string()
    };
    let tid_fetch = task_id.clone();
    let task = run_db(&app, move |conn| get_inbox_task(conn, &tid_fetch)).await?;
    let repo_git = task.repository_path.clone();
    let wt_git = task.worktree_path.clone();
    let br_git = task.branch_name.clone();
    let title_git = task.title.clone();
    let strat_git = strat.clone();
    let app_for_stop = app.clone();
    let tid_for_stop = task_id.clone();

    let cleaned = crate::blocking_ipc::run_blocking("worktree_inbox_accept_task", move || {
        if let Some(preview_state) =
            app_for_stop.try_state::<crate::worktree_preview::WorktreePreviewServerState>()
        {
            let _ = preview_state.stop_task(&tid_for_stop);
        }
        accept_inbox_task_blocking(&repo_git, &wt_git, &br_git, &title_git, &strat_git)
    })
    .await?;

    let updated = run_db(&app, move |conn| mark_inbox_task_resolved(conn, &task_id, "merged")).await?;
    emit_inbox_changed(&app, &updated.repository_path);
    Ok(AcceptWorktreeInboxResult {
        task: updated,
        strategy: strat,
        cleaned_worktree: cleaned,
    })
}

#[tauri::command]
pub(crate) async fn worktree_inbox_rebase_onto_head(
    app: AppHandle,
    task_id: String,
) -> Result<WorktreeRebaseResult, String> {
    let task = run_db(&app, move |conn| get_inbox_task(conn, &task_id)).await?;
    let repo_git = task.repository_path.clone();
    let wt_git = task.worktree_path.clone();
    let title_git = task.title.clone();
    crate::blocking_ipc::run_blocking("worktree_inbox_rebase_onto_head", move || {
        rebase_inbox_worktree_onto_head_blocking(&repo_git, &wt_git, &title_git)
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_continue_rebase(
    app: AppHandle,
    task_id: String,
) -> Result<WorktreeRebaseResult, String> {
    let task = run_db(&app, move |conn| get_inbox_task(conn, &task_id)).await?;
    let repo_git = task.repository_path.clone();
    let wt_git = task.worktree_path.clone();
    crate::blocking_ipc::run_blocking("worktree_inbox_continue_rebase", move || {
        continue_inbox_worktree_rebase_blocking(&repo_git, &wt_git)
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_abort_rebase(
    app: AppHandle,
    task_id: String,
) -> Result<(), String> {
    let task = run_db(&app, move |conn| get_inbox_task(conn, &task_id)).await?;
    let wt_git = task.worktree_path.clone();
    crate::blocking_ipc::run_blocking("worktree_inbox_abort_rebase", move || {
        abort_inbox_worktree_rebase_blocking(&wt_git)
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_request_changes(
    app: AppHandle,
    task_id: String,
    feedback: String,
) -> Result<WorktreeInboxTask, String> {
    let updated = run_db(&app, move |conn| {
        request_inbox_task_changes(conn, &task_id, &feedback)
    })
    .await?;
    emit_inbox_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn worktree_inbox_discard_task(
    app: AppHandle,
    task_id: String,
) -> Result<WorktreeInboxTask, String> {
    let tid_fetch = task_id.clone();
    let task = run_db(&app, move |conn| get_inbox_task(conn, &tid_fetch)).await?;
    let repo_git = task.repository_path.clone();
    let wt_git = task.worktree_path.clone();
    let br_git = task.branch_name.clone();
    let app_for_stop = app.clone();
    let tid_for_stop = task_id.clone();
    let _ = crate::blocking_ipc::run_blocking("worktree_inbox_discard_task", move || {
        if let Some(preview_state) =
            app_for_stop.try_state::<crate::worktree_preview::WorktreePreviewServerState>()
        {
            let _ = preview_state.stop_task(&tid_for_stop);
        }
        Ok(cleanup_inbox_worktree_blocking(&repo_git, &wt_git, &br_git))
    })
    .await?;
    let updated =
        run_db(&app, move |conn| mark_inbox_task_resolved(conn, &task_id, "discarded")).await?;
    emit_inbox_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn worktree_inbox_cleanup_worktree(
    app: AppHandle,
    task_id: String,
) -> Result<bool, String> {
    let tid_fetch = task_id.clone();
    let task = run_db(&app, move |conn| get_inbox_task(conn, &tid_fetch)).await?;
    let repo_git = task.repository_path.clone();
    let wt_git = task.worktree_path.clone();
    let br_git = task.branch_name.clone();
    let app_for_stop = app.clone();
    let tid_for_stop = task_id;
    crate::blocking_ipc::run_blocking("worktree_inbox_cleanup_worktree", move || {
        if let Some(preview_state) =
            app_for_stop.try_state::<crate::worktree_preview::WorktreePreviewServerState>()
        {
            let _ = preview_state.stop_task(&tid_for_stop);
        }
        Ok(cleanup_inbox_worktree_blocking(&repo_git, &wt_git, &br_git))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wise_db::open_migrated_test_connection;

    fn init_temp_git_repo(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wise_wt_inbox_{label}_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let repo = git2::Repository::init(&dir).unwrap();
        fs::write(dir.join("README.md"), "inbox init\n").unwrap();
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
    fn worktree_inbox_full_lifecycle_diff_revision_merge_and_discard() {
        let conn = open_migrated_test_connection();
        let repo_dir = init_temp_git_repo("lifecycle");
        let repo = repo_dir.to_string_lossy().to_string();

        // 1. 创建两个并行任务
        let t1 = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "新增 feature_a.txt".to_string(),
                prompt: "创建一个 feature_a.txt 文件".to_string(),
                engine: "claude".to_string(),
                model: None,
                max_heal_attempts: Some(3),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(t1.max_heal_attempts, 3);
        assert_eq!(t1.active_engine.as_deref(), Some("claude"));
        assert_eq!(t1.merge_queue_status, "none");

        let t2 = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "实验性方案 B".to_string(),
                prompt: "创建一个 experiment_b.txt 文件".to_string(),
                engine: "codex-rpc".to_string(),
                model: None,
                max_heal_attempts: None,
                ..Default::default()
            },
        )
        .unwrap();

        // 2. 并行准备隔离 Worktree
        prepare_inbox_worktree_blocking(&repo, &t1.base_commit, &t1.branch_name, &t1.worktree_path)
            .unwrap();
        prepare_inbox_worktree_blocking(&repo, &t2.base_commit, &t2.branch_name, &t2.worktree_path)
            .unwrap();
        assert!(Path::new(&t1.worktree_path).is_dir());
        assert!(Path::new(&t2.worktree_path).is_dir());

        // 3. 在 t1 Worktree 产出文件并检查实时 Diff 预览
        fs::write(Path::new(&t1.worktree_path).join("feature_a.txt"), "hello inbox\n").unwrap();
        let diff = inspect_inbox_worktree_diff_blocking(&t1.worktree_path).unwrap();
        assert_eq!(diff.diff_files_count, 1);
        assert!(diff.changed_files.contains(&"feature_a.txt".to_string()));
        assert!(diff.diff_patch.contains("hello inbox"));

        // 4. 模拟 M1 失败自愈 + 跨引擎回退状态持久化
        let healed = update_inbox_task_state(
            &conn,
            UpdateWorktreeInboxTaskInput {
                task_id: t1.id.clone(),
                status: "healing".to_string(),
                active_engine: Some("codex-rpc".to_string()),
                heal_attempts: Some(1),
                fallback_history_json: Some(r#"[{"round":1,"engine":"codex-rpc"}]"#.to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(healed.status, "healing");
        assert_eq!(healed.heal_attempts, 1);
        assert_eq!(healed.active_engine.as_deref(), Some("codex-rpc"));

        let mid_summary = get_inbox_summary(&conn, Some(&repo)).unwrap();
        assert_eq!(mid_summary.healing, 1);
        assert_eq!(mid_summary.running, 2); // t1(healing) + t2(queued)

        // 5. 更新为待验收并打回一次，验证复用同 Worktree 与 revision_count 递增
        update_inbox_task_state(
            &conn,
            UpdateWorktreeInboxTaskInput {
                task_id: t1.id.clone(),
                status: "ready_for_review".to_string(),
                gate_passed: Some(true),
                diff_files_count: Some(diff.diff_files_count),
                diff_insertions: Some(diff.diff_insertions),
                ..Default::default()
            },
        )
        .unwrap();
        let revised = request_inbox_task_changes(&conn, &t1.id, "请补充第二行说明").unwrap();
        assert_eq!(revised.status, "changes_requested");
        assert_eq!(revised.revision_count, 2);
        assert!(revised.review_notes.unwrap().contains("请补充第二行说明"));

        // 再次调用 prepare 应复用已有 Worktree，不清空改动
        prepare_inbox_worktree_blocking(&repo, &t1.base_commit, &t1.branch_name, &t1.worktree_path)
            .unwrap();
        assert!(Path::new(&t1.worktree_path).join("feature_a.txt").is_file());

        // 6. 采纳 t1（Merge）并丢弃 t2
        let cleaned_t1 = accept_inbox_task_blocking(
            &repo,
            &t1.worktree_path,
            &t1.branch_name,
            &t1.title,
            "merge",
        )
        .unwrap();
        assert!(cleaned_t1);
        let merged_t1 = mark_inbox_task_resolved(&conn, &t1.id, "merged").unwrap();
        assert_eq!(merged_t1.merge_queue_status, "merged");
        assert!(repo_dir.join("feature_a.txt").is_file());
        assert!(!Path::new(&t1.worktree_path).exists());

        assert!(cleanup_inbox_worktree_blocking(&repo, &t2.worktree_path, &t2.branch_name));
        mark_inbox_task_resolved(&conn, &t2.id, "discarded").unwrap();
        assert!(!Path::new(&t2.worktree_path).exists());

        let summary = get_inbox_summary(&conn, Some(&repo)).unwrap();
        assert_eq!(summary.total, 2);
        assert_eq!(summary.merged, 1);
        assert_eq!(summary.discarded, 1);

        let _ = fs::remove_dir_all(&repo_dir);
    }

    #[test]
    fn worktree_inbox_rebase_detects_conflict_and_continues_after_resolution() {
        let conn = open_migrated_test_connection();
        let repo_dir = init_temp_git_repo("rebase_conflict");
        let repo = repo_dir.to_string_lossy().to_string();

        // 1. 创建两个基于同一初始提交的并发 Worktree 任务，二者都会修改 README.md
        let t1 = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "任务一修改 README".to_string(),
                prompt: "更新 README 第一行".to_string(),
                engine: "claude".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        let t2 = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "任务二修改 README".to_string(),
                prompt: "更新 README 第一行为 B".to_string(),
                engine: "codex-rpc".to_string(),
                ..Default::default()
            },
        )
        .unwrap();

        prepare_inbox_worktree_blocking(&repo, &t1.base_commit, &t1.branch_name, &t1.worktree_path)
            .unwrap();
        prepare_inbox_worktree_blocking(&repo, &t2.base_commit, &t2.branch_name, &t2.worktree_path)
            .unwrap();

        fs::write(Path::new(&t1.worktree_path).join("README.md"), "line from task 1\n").unwrap();
        fs::write(Path::new(&t2.worktree_path).join("README.md"), "line from task 2\n").unwrap();

        // 2. 任务一先合入主分支
        let r1 = rebase_inbox_worktree_onto_head_blocking(&repo, &t1.worktree_path, &t1.title)
            .unwrap();
        assert_eq!(r1.status, "clean");
        accept_inbox_task_blocking(&repo, &t1.worktree_path, &t1.branch_name, &t1.title, "merge")
            .unwrap();
        mark_inbox_task_resolved(&conn, &t1.id, "merged").unwrap();

        // 3. 任务二进入 Merge Queue，rebase 到最新 HEAD 应精确检出 README.md 冲突
        let r2 = rebase_inbox_worktree_onto_head_blocking(&repo, &t2.worktree_path, &t2.title)
            .unwrap();
        assert_eq!(r2.status, "conflicts");
        assert!(r2.conflict_files.contains(&"README.md".to_string()));
        assert!(r2.conflict_preview.contains("<<<<<<<"));

        // 4. 模拟 AI Agent 解决冲突并清理冲突标记
        fs::write(
            Path::new(&t2.worktree_path).join("README.md"),
            "line from task 1\nline from task 2\n",
        )
        .unwrap();

        // 5. 继续推进 rebase，返回 clean 后即可无冲突合入主分支
        let r2_cont = continue_inbox_worktree_rebase_blocking(&repo, &t2.worktree_path).unwrap();
        assert_eq!(r2_cont.status, "clean");
        assert!(r2_cont.conflict_files.is_empty());

        let cleaned = accept_inbox_task_blocking(
            &repo,
            &t2.worktree_path,
            &t2.branch_name,
            &t2.title,
            "merge",
        )
        .unwrap();
        assert!(cleaned);
        mark_inbox_task_resolved(&conn, &t2.id, "merged").unwrap();

        let final_readme = fs::read_to_string(repo_dir.join("README.md")).unwrap();
        assert!(final_readme.contains("line from task 1"));
        assert!(final_readme.contains("line from task 2"));

        let _ = fs::remove_dir_all(&repo_dir);
    }
}
