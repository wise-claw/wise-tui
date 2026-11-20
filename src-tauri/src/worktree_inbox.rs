//! Worktree 并行编排 + 异步验收收件箱主工作流：
//! - 支持单仓或多仓并发派发隔离 Git Worktree 任务，绝不污染主工作区
//! - 自动接入 M1 硬验证门闸证据、实时采集工作区 Diff 预览与变更统计
//! - 异步验收收件箱支持：一键 Merge / Cherry-pick 合入主仓库并清理、带批注打回修改（复用同 Worktree 续跑）、一键丢弃并回收 Worktree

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

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateWorktreeInboxTaskInput {
    pub repository_path: String,
    pub title: String,
    pub prompt: String,
    pub engine: String,
    pub model: Option<String>,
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
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInboxSummary {
    pub total: i64,
    pub running: i64,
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

fn normalize_repo_path(path: &str) -> String {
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
        "ready_for_review" => "ready_for_review",
        "changes_requested" => "changes_requested",
        "merged" => "merged",
        "discarded" => "discarded",
        _ => "failed",
    }
}

fn resolve_worktree_base_dir(repository_path: &str) -> Result<(String, std::path::PathBuf), String> {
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
    })
}

const SELECT_TASK_COLS: &str = "id, repository_path, title, prompt, engine, model,
    base_commit, branch_name, worktree_path, status, session_id, verification_run_id,
    gate_passed, diff_files_count, diff_insertions, diff_deletions, summary, review_notes,
    revision_count, duration_ms, error_message, created_at, updated_at, finished_at, resolved_at";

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

    conn.execute(
        "INSERT INTO worktree_inbox_tasks (
            id, repository_path, title, prompt, engine, model,
            base_commit, branch_name, worktree_path, status,
            created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'queued', ?10, ?10)",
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
             updated_at = ?11,
             finished_at = COALESCE(?12, finished_at)
         WHERE id = ?13",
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
    let normalized = if status == "merged" {
        "merged"
    } else {
        "discarded"
    };
    let now = unix_now_ms();
    in_write_tx(conn, |conn| {
        conn.execute(
            "UPDATE worktree_inbox_tasks
             SET status = ?1, updated_at = ?2, resolved_at = ?2
             WHERE id = ?3",
            params![normalized, now, task_id],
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
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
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
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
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
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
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
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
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
            .prepare(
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
            .prepare("SELECT status, COUNT(*) FROM worktree_inbox_tasks GROUP BY status")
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
    // 复跑/打回修改场景：若 Worktree 已存在且是有效目录，直接复用保留上下文改动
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

async fn run_db<T: Send + 'static>(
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

fn emit_inbox_changed(app: &AppHandle, repository_path: &str) {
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

    let cleaned = crate::blocking_ipc::run_blocking("worktree_inbox_accept_task", move || {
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
    let _ = crate::blocking_ipc::run_blocking("worktree_inbox_discard_task", move || {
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
    let task = run_db(&app, move |conn| get_inbox_task(conn, &task_id)).await?;
    let repo_git = task.repository_path.clone();
    let wt_git = task.worktree_path.clone();
    let br_git = task.branch_name.clone();
    crate::blocking_ipc::run_blocking("worktree_inbox_cleanup_worktree", move || {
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
            },
        )
        .unwrap();
        let t2 = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "实验性方案 B".to_string(),
                prompt: "创建一个 experiment_b.txt 文件".to_string(),
                engine: "codex-rpc".to_string(),
                model: None,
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

        // 4. 更新为待验收并打回一次，验证复用同 Worktree 与 revision_count 递增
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

        // 5. 采纳 t1（Merge）并丢弃 t2
        let cleaned_t1 = accept_inbox_task_blocking(
            &repo,
            &t1.worktree_path,
            &t1.branch_name,
            &t1.title,
            "merge",
        )
        .unwrap();
        assert!(cleaned_t1);
        mark_inbox_task_resolved(&conn, &t1.id, "merged").unwrap();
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
}
