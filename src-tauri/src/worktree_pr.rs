//! 远端交付闭环：PR 创建、分支推送与 CI / Review 状态同步。

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::process::Command;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::wise_db::unix_now_ms;
use crate::worktree_inbox::{
    cleanup_inbox_worktree_blocking, commit_worktree_changes_if_dirty_blocking, emit_inbox_changed,
    get_inbox_task, mark_inbox_task_resolved, resolve_worktree_base_dir, run_db, WorktreeInboxTask,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GhCliStatus {
    pub available: bool,
    pub authenticated: bool,
    pub default_base_branch: String,
    pub remote_url: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateWorktreePrInput {
    pub task_id: String,
    pub base_branch: Option<String>,
    pub title: Option<String>,
    pub body: Option<String>,
    pub draft: Option<bool>,
    pub auto_fix_enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePrCreateResult {
    pub task: WorktreeInboxTask,
    pub pr_number: i64,
    pub pr_url: String,
    pub pr_state: String,
    pub pushed_branch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCiCheckItem {
    pub name: String,
    pub state: String,
    pub conclusion: Option<String>,
    pub details_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrReviewCommentItem {
    pub id: String,
    pub author: String,
    pub body: String,
    pub path: Option<String>,
    pub line: Option<i64>,
    pub created_at: Option<String>,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePrSyncSnapshot {
    pub pr_number: i64,
    pub pr_url: String,
    pub pr_state: String,
    pub pr_base_branch: String,
    pub ci_status: String,
    pub ci_checks: Vec<PrCiCheckItem>,
    pub review_status: String,
    pub review_comments: Vec<PrReviewCommentItem>,
    pub feedback_digest: String,
    pub has_actionable_feedback: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreePrSyncResult {
    pub task: WorktreeInboxTask,
    pub snapshot: WorktreePrSyncSnapshot,
    pub cleaned_worktree: bool,
}

fn stable_digest_hex(input: &str) -> String {
    let mut hasher = DefaultHasher::new();
    input.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn is_failing_check(state: &str, conclusion: Option<&str>) -> bool {
    let s = state.trim().to_ascii_uppercase();
    let c = conclusion.unwrap_or("").trim().to_ascii_uppercase();
    matches!(
        c.as_str(),
        "FAILURE" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" | "CANCELLED" | "ERROR"
    ) || matches!(s.as_str(), "FAILURE" | "ERROR")
}

fn is_pending_check(state: &str, conclusion: Option<&str>) -> bool {
    let s = state.trim().to_ascii_uppercase();
    let c = conclusion.unwrap_or("").trim().to_ascii_uppercase();
    if is_failing_check(&s, Some(&c)) {
        return false;
    }
    matches!(
        s.as_str(),
        "IN_PROGRESS" | "QUEUED" | "PENDING" | "EXPECTED" | "WAITING" | "REQUESTED"
    ) || (c.is_empty() && !matches!(s.as_str(), "SUCCESS" | "COMPLETED"))
}

pub(crate) fn parse_gh_pr_view_json(raw: &str) -> Result<WorktreePrSyncSnapshot, String> {
    let val: Value =
        serde_json::from_str(raw).map_err(|e| format!("解析 PR 状态 JSON 失败: {e}"))?;

    let pr_number = val
        .get("number")
        .and_then(Value::as_i64)
        .ok_or_else(|| "PR JSON 缺少 number 字段".to_string())?;
    let pr_url = val
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let is_draft = val.get("isDraft").and_then(Value::as_bool).unwrap_or(false);
    let raw_state = val
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("OPEN")
        .to_ascii_uppercase();
    let pr_state = match raw_state.as_str() {
        "MERGED" => "merged",
        "CLOSED" => "closed",
        _ if is_draft => "draft",
        _ => "open",
    }
    .to_string();
    let pr_base_branch = val
        .get("baseRefName")
        .and_then(Value::as_str)
        .unwrap_or("main")
        .to_string();

    let mut ci_checks = Vec::new();
    if let Some(arr) = val.get("statusCheckRollup").and_then(Value::as_array) {
        for item in arr {
            let name = item
                .get("name")
                .or_else(|| item.get("context"))
                .and_then(Value::as_str)
                .unwrap_or("check")
                .to_string();
            let state = item
                .get("status")
                .or_else(|| item.get("state"))
                .and_then(Value::as_str)
                .unwrap_or("UNKNOWN")
                .to_string();
            let conclusion = item
                .get("conclusion")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            let details_url = item
                .get("detailsUrl")
                .or_else(|| item.get("targetUrl"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            ci_checks.push(PrCiCheckItem {
                name,
                state,
                conclusion,
                details_url,
            });
        }
    }

    let ci_status = if ci_checks.is_empty() {
        "unknown"
    } else if ci_checks
        .iter()
        .any(|c| is_failing_check(&c.state, c.conclusion.as_deref()))
    {
        "failing"
    } else if ci_checks
        .iter()
        .any(|c| is_pending_check(&c.state, c.conclusion.as_deref()))
    {
        "pending"
    } else {
        "passing"
    }
    .to_string();

    let mut review_comments: Vec<PrReviewCommentItem> = Vec::new();
    if let Some(reviews) = val.get("reviews").and_then(Value::as_array) {
        for (idx, rv) in reviews.iter().enumerate() {
            let body = rv.get("body").and_then(Value::as_str).unwrap_or("").trim();
            let state = rv
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_uppercase();
            if body.is_empty() && state != "CHANGES_REQUESTED" {
                continue;
            }
            let author = rv
                .get("author")
                .and_then(|a| a.get("login"))
                .and_then(Value::as_str)
                .unwrap_or("reviewer")
                .to_string();
            let id = rv
                .get("id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("review_{idx}"));
            review_comments.push(PrReviewCommentItem {
                id,
                author,
                body: if body.is_empty() {
                    "[请求修改]".to_string()
                } else {
                    body.to_string()
                },
                path: None,
                line: None,
                created_at: rv
                    .get("submittedAt")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                kind: "review".to_string(),
            });
        }
    }

    if let Some(comments) = val.get("comments").and_then(Value::as_array) {
        for (idx, cm) in comments.iter().enumerate() {
            let body = cm.get("body").and_then(Value::as_str).unwrap_or("").trim();
            if body.is_empty() {
                continue;
            }
            let author = cm
                .get("author")
                .and_then(|a| a.get("login"))
                .and_then(Value::as_str)
                .unwrap_or("commenter")
                .to_string();
            let id = cm
                .get("id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("comment_{idx}"));
            review_comments.push(PrReviewCommentItem {
                id,
                author,
                body: body.to_string(),
                path: None,
                line: None,
                created_at: cm
                    .get("createdAt")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                kind: "issue_comment".to_string(),
            });
        }
    }

    let review_decision = val
        .get("reviewDecision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    let review_status = match review_decision.as_str() {
        "APPROVED" => "approved",
        "CHANGES_REQUESTED" => "changes_requested",
        "REVIEW_REQUIRED" => {
            if review_comments.is_empty() {
                "pending"
            } else {
                "commented"
            }
        }
        _ => {
            if review_comments.is_empty() {
                "none"
            } else {
                "commented"
            }
        }
    }
    .to_string();

    let mut digest_parts = Vec::new();
    for chk in &ci_checks {
        if is_failing_check(&chk.state, chk.conclusion.as_deref()) {
            digest_parts.push(format!(
                "ci:{}:{}:{}",
                chk.name,
                chk.state,
                chk.conclusion.as_deref().unwrap_or("")
            ));
        }
    }
    for cm in &review_comments {
        digest_parts.push(format!("cm:{}:{}:{}", cm.kind, cm.id, cm.body));
    }
    let has_actionable_feedback =
        ci_status == "failing" || review_status == "changes_requested" || !review_comments.is_empty();
    let feedback_digest = if digest_parts.is_empty() {
        String::new()
    } else {
        stable_digest_hex(&digest_parts.join("\n"))
    };

    Ok(WorktreePrSyncSnapshot {
        pr_number,
        pr_url,
        pr_state,
        pr_base_branch,
        ci_status,
        ci_checks,
        review_status,
        review_comments,
        feedback_digest,
        has_actionable_feedback,
    })
}

pub(crate) fn persist_pr_created(
    conn: &Connection,
    task_id: &str,
    pr_number: i64,
    pr_url: &str,
    pr_state: &str,
    pr_base_branch: &str,
    auto_fix_enabled: bool,
) -> Result<WorktreeInboxTask, String> {
    let now = unix_now_ms();
    conn.execute(
        "UPDATE worktree_inbox_tasks
         SET pr_number = ?1,
             pr_url = ?2,
             pr_state = ?3,
             pr_base_branch = ?4,
             pr_auto_fix_enabled = ?5,
             pr_last_synced_at = ?6,
             updated_at = ?6
         WHERE id = ?7",
        params![
            pr_number,
            pr_url,
            pr_state,
            pr_base_branch,
            i64::from(auto_fix_enabled),
            now,
            task_id
        ],
    )
    .map_err(|e| format!("保存 PR 信息失败: {e}"))?;
    get_inbox_task(conn, task_id)
}

pub(crate) fn persist_pr_sync_snapshot(
    conn: &Connection,
    task_id: &str,
    snap: &WorktreePrSyncSnapshot,
) -> Result<WorktreeInboxTask, String> {
    let now = unix_now_ms();
    let ci_json = serde_json::to_string(&snap.ci_checks).unwrap_or_else(|_| "[]".to_string());
    conn.execute(
        "UPDATE worktree_inbox_tasks
         SET pr_number = ?1,
             pr_url = ?2,
             pr_state = ?3,
             pr_base_branch = ?4,
             pr_ci_status = ?5,
             pr_ci_summary_json = ?6,
             pr_review_status = ?7,
             pr_last_synced_at = ?8,
             updated_at = ?8
         WHERE id = ?9",
        params![
            snap.pr_number,
            snap.pr_url,
            snap.pr_state,
            snap.pr_base_branch,
            snap.ci_status,
            ci_json,
            snap.review_status,
            now,
            task_id
        ],
    )
    .map_err(|e| format!("更新 PR 同步状态失败: {e}"))?;
    get_inbox_task(conn, task_id)
}

fn resolve_default_base_branch_blocking(repo_root: &str) -> String {
    if let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .output()
    {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() && s != "HEAD" {
                return s;
            }
        }
    }
    "main".to_string()
}

fn read_origin_remote_url_blocking(repo_root: &str) -> Option<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["remote", "get-url", "origin"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

pub(crate) fn push_worktree_branch_blocking(
    worktree_path: &str,
    branch_name: &str,
    title: &str,
) -> Result<String, String> {
    if !Path::new(worktree_path).is_dir() {
        return Err(format!("任务 Worktree 目录不存在: {worktree_path}"));
    }
    commit_worktree_changes_if_dirty_blocking(worktree_path, title)?;
    crate::git_commands::git_push_blocking(worktree_path.to_string())?;
    Ok(branch_name.to_string())
}

#[tauri::command]
pub(crate) async fn worktree_inbox_push_branch(
    app: AppHandle,
    task_id: String,
) -> Result<String, String> {
    let task = run_db(&app, move |conn| get_inbox_task(conn, &task_id)).await?;
    let wt = task.worktree_path.clone();
    let br = task.branch_name.clone();
    let title = task.title.clone();
    crate::blocking_ipc::run_blocking("worktree_inbox_push_branch", move || {
        push_worktree_branch_blocking(&wt, &br, &title)
    })
    .await
}

fn run_pr_tool(repo_root: &str, args: &[&str]) -> Result<std::process::Output, String> {
    Command::new("gh")
        .args(args)
        .current_dir(repo_root)
        .output()
        .map_err(|e| format!("调用 GitHub CLI 失败: {e}"))
}

pub(crate) fn check_gh_cli_status_blocking(repository_path: &str) -> Result<GhCliStatus, String> {
    let (repo_root, _) = resolve_worktree_base_dir(repository_path)?;
    let default_base_branch = resolve_default_base_branch_blocking(&repo_root);
    let remote_url = read_origin_remote_url_blocking(&repo_root);

    let ver_ok = run_pr_tool(&repo_root, &["--version"])
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ver_ok {
        return Ok(GhCliStatus {
            available: false,
            authenticated: false,
            default_base_branch,
            remote_url,
            message: "未检测到 GitHub CLI (gh)，请先安装并登录".to_string(),
        });
    }

    let authenticated = run_pr_tool(&repo_root, &["pr", "list", "--limit", "1"])
        .map(|o| o.status.success())
        .unwrap_or(false);
    let message = if authenticated {
        "GitHub CLI 已就绪，可直接推送并创建 PR".to_string()
    } else {
        "GitHub CLI 已安装但当前仓库尚未完成登录或未配置 GitHub 远端".to_string()
    };

    Ok(GhCliStatus {
        available: true,
        authenticated,
        default_base_branch,
        remote_url,
        message,
    })
}

fn push_and_create_pr_blocking(
    task: &WorktreeInboxTask,
    base_branch_opt: Option<&str>,
    title_opt: Option<&str>,
    body_opt: Option<&str>,
    draft: bool,
) -> Result<(i64, String, String, String), String> {
    let (repo_root, _) = resolve_worktree_base_dir(&task.repository_path)?;
    let base_branch = base_branch_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| resolve_default_base_branch_blocking(&repo_root));

    push_worktree_branch_blocking(&task.worktree_path, &task.branch_name, &task.title)?;

    if let Ok(out) = run_pr_tool(
        &repo_root,
        &[
            "pr",
            "view",
            &task.branch_name,
            "--json",
            "number,url,state,isDraft,baseRefName",
        ],
    ) {
        if out.status.success() {
            if let Ok(snap) = parse_gh_pr_view_json(&String::from_utf8_lossy(&out.stdout)) {
                return Ok((snap.pr_number, snap.pr_url, snap.pr_state, snap.pr_base_branch));
            }
        }
    }

    let pr_title = title_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&task.title);
    let pr_body = body_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&task.prompt);

    let mut args = vec![
        "pr",
        "create",
        "--head",
        &task.branch_name,
        "--base",
        &base_branch,
        "--title",
        pr_title,
        "--body",
        pr_body,
    ];
    if draft {
        args.push("--draft");
    }

    let create_out = run_pr_tool(&repo_root, &args)?;
    if !create_out.status.success() {
        let stderr = String::from_utf8_lossy(&create_out.stderr).trim().to_string();
        return Err(format!("创建 PR 失败：{stderr}"));
    }

    let view_out = run_pr_tool(
        &repo_root,
        &[
            "pr",
            "view",
            &task.branch_name,
            "--json",
            "number,url,state,isDraft,baseRefName",
        ],
    )?;
    if !view_out.status.success() {
        let fallback_url = String::from_utf8_lossy(&create_out.stdout).trim().to_string();
        let pr_num = fallback_url
            .rsplit('/')
            .next()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        return Ok((
            pr_num,
            fallback_url,
            if draft { "draft" } else { "open" }.to_string(),
            base_branch,
        ));
    }

    let snap = parse_gh_pr_view_json(&String::from_utf8_lossy(&view_out.stdout))?;
    Ok((snap.pr_number, snap.pr_url, snap.pr_state, snap.pr_base_branch))
}

fn sync_pr_status_blocking(task: &WorktreeInboxTask) -> Result<WorktreePrSyncSnapshot, String> {
    let (repo_root, _) = resolve_worktree_base_dir(&task.repository_path)?;
    let selector = task
        .pr_number
        .map(|n| n.to_string())
        .unwrap_or_else(|| task.branch_name.clone());

    let out = run_pr_tool(
        &repo_root,
        &[
            "pr",
            "view",
            &selector,
            "--json",
            "number,url,state,isDraft,baseRefName,reviewDecision,statusCheckRollup,reviews,comments",
        ],
    )?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("同步 PR 状态失败：{stderr}"));
    }

    parse_gh_pr_view_json(&String::from_utf8_lossy(&out.stdout))
}

#[tauri::command]
pub(crate) async fn worktree_inbox_check_gh_status(
    repository_path: String,
) -> Result<GhCliStatus, String> {
    crate::blocking_ipc::run_blocking("worktree_inbox_check_gh_status", move || {
        check_gh_cli_status_blocking(&repository_path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_inbox_push_and_create_pr(
    app: AppHandle,
    input: CreateWorktreePrInput,
) -> Result<WorktreePrCreateResult, String> {
    let tid = input.task_id.clone();
    let task = run_db(&app, move |conn| get_inbox_task(conn, &tid)).await?;
    let branch_name = task.branch_name.clone();
    let draft = input.draft.unwrap_or(false);
    let auto_fix = input.auto_fix_enabled.unwrap_or(true);
    let base_branch_opt = input.base_branch.clone();
    let title_opt = input.title.clone();
    let body_opt = input.body.clone();
    let task_for_git = task.clone();

    let (pr_number, pr_url, pr_state, pr_base_branch) =
        crate::blocking_ipc::run_blocking("worktree_inbox_push_and_create_pr", move || {
            push_and_create_pr_blocking(
                &task_for_git,
                base_branch_opt.as_deref(),
                title_opt.as_deref(),
                body_opt.as_deref(),
                draft,
            )
        })
        .await?;

    let tid_save = input.task_id.clone();
    let url_save = pr_url.clone();
    let state_save = pr_state.clone();
    let base_save = pr_base_branch.clone();
    let updated = run_db(&app, move |conn| {
        persist_pr_created(
            conn,
            &tid_save,
            pr_number,
            &url_save,
            &state_save,
            &base_save,
            auto_fix,
        )
    })
    .await?;

    emit_inbox_changed(&app, &updated.repository_path);
    Ok(WorktreePrCreateResult {
        task: updated,
        pr_number,
        pr_url,
        pr_state,
        pushed_branch: branch_name,
    })
}

#[tauri::command]
pub(crate) async fn worktree_inbox_sync_pr_status(
    app: AppHandle,
    task_id: String,
) -> Result<WorktreePrSyncResult, String> {
    let tid = task_id.clone();
    let task = run_db(&app, move |conn| get_inbox_task(conn, &tid)).await?;
    let task_for_gh = task.clone();
    let snapshot =
        crate::blocking_ipc::run_blocking("worktree_inbox_sync_pr_status", move || {
            sync_pr_status_blocking(&task_for_gh)
        })
        .await?;

    let tid_save = task_id.clone();
    let snap_save = snapshot.clone();
    let mut updated = run_db(&app, move |conn| {
        persist_pr_sync_snapshot(conn, &tid_save, &snap_save)
    })
    .await?;

    let mut cleaned_worktree = false;
    if snapshot.pr_state == "merged" && updated.status != "merged" {
        let repo_git = updated.repository_path.clone();
        let wt_git = updated.worktree_path.clone();
        let br_git = updated.branch_name.clone();
        cleaned_worktree =
            crate::blocking_ipc::run_blocking("worktree_inbox_cleanup_after_pr_merge", move || {
                Ok(cleanup_inbox_worktree_blocking(&repo_git, &wt_git, &br_git))
            })
            .await
            .unwrap_or(false);
        let tid_merge = task_id.clone();
        updated = run_db(&app, move |conn| {
            mark_inbox_task_resolved(conn, &tid_merge, "merged")
        })
        .await?;
    }

    emit_inbox_changed(&app, &updated.repository_path);
    Ok(WorktreePrSyncResult {
        task: updated,
        snapshot,
        cleaned_worktree,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wise_db::open_migrated_test_connection;
    use crate::worktree_inbox::{create_inbox_task, CreateWorktreeInboxTaskInput};

    #[test]
    fn parse_gh_pr_view_json_classifies_ci_failure_and_review_feedback() {
        let raw = r#"{
            "number": 42,
            "url": "https://example.invalid/acme/wise/pull/42",
            "state": "OPEN",
            "isDraft": false,
            "baseRefName": "main",
            "reviewDecision": "CHANGES_REQUESTED",
            "statusCheckRollup": [
                {"name": "tsc", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://example.invalid/ci/1"},
                {"name": "cargo test", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://example.invalid/ci/2"}
            ],
            "reviews": [
                {"id": "rv1", "author": {"login": "alice"}, "state": "CHANGES_REQUESTED", "body": "请补齐空数组边界测试", "submittedAt": "2026-11-21T07:00:00Z"}
            ],
            "comments": [
                {"id": "cm1", "author": {"login": "bob"}, "body": "注意路径分隔符", "createdAt": "2026-11-21T07:05:00Z"}
            ]
        }"#;

        let snap = parse_gh_pr_view_json(raw).unwrap();
        assert_eq!(snap.pr_number, 42);
        assert_eq!(snap.pr_state, "open");
        assert_eq!(snap.ci_status, "failing");
        assert_eq!(snap.ci_checks.len(), 2);
        assert_eq!(snap.review_status, "changes_requested");
        assert_eq!(snap.review_comments.len(), 2);
        assert!(snap.has_actionable_feedback);
        assert!(!snap.feedback_digest.is_empty());

        let snap2 = parse_gh_pr_view_json(raw).unwrap();
        assert_eq!(snap.feedback_digest, snap2.feedback_digest);
    }

    #[test]
    fn parse_gh_pr_view_json_detects_passing_approved_pr() {
        let raw = r#"{
            "number": 7,
            "url": "https://example.invalid/acme/wise/pull/7",
            "state": "OPEN",
            "isDraft": true,
            "baseRefName": "develop",
            "reviewDecision": "APPROVED",
            "statusCheckRollup": [
                {"name": "build", "status": "COMPLETED", "conclusion": "SUCCESS"}
            ],
            "reviews": [],
            "comments": []
        }"#;
        let snap = parse_gh_pr_view_json(raw).unwrap();
        assert_eq!(snap.pr_state, "draft");
        assert_eq!(snap.ci_status, "passing");
        assert_eq!(snap.review_status, "approved");
        assert!(!snap.has_actionable_feedback);
        assert!(snap.feedback_digest.is_empty());
    }

    #[test]
    fn worktree_pr_db_persistence_tracks_ci_and_review_state() {
        let conn = open_migrated_test_connection();
        let dir = std::env::temp_dir().join(format!(
            "wise_wt_pr_db_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let repo = git2::Repository::init(&dir).unwrap();
        std::fs::write(dir.join("README.md"), "pr test\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("README.md")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let sig = git2::Signature::now("wise", "wise@local").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
            .unwrap();

        let task = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: dir.to_string_lossy().to_string(),
                title: "PR 交付测试".to_string(),
                prompt: "测试 PR 字段持久化".to_string(),
                engine: "claude".to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(task.pr_state, "none");
        assert_eq!(task.pr_ci_status, "unknown");
        assert!(!task.pr_auto_fix_enabled);

        let with_pr = persist_pr_created(
            &conn,
            &task.id,
            108,
            "https://example.invalid/acme/wise/pull/108",
            "open",
            "main",
            true,
        )
        .unwrap();
        assert_eq!(with_pr.pr_number, Some(108));
        assert_eq!(with_pr.pr_state, "open");
        assert!(with_pr.pr_auto_fix_enabled);

        let snap = WorktreePrSyncSnapshot {
            pr_number: 108,
            pr_url: "https://example.invalid/acme/wise/pull/108".to_string(),
            pr_state: "open".to_string(),
            pr_base_branch: "main".to_string(),
            ci_status: "failing".to_string(),
            ci_checks: vec![PrCiCheckItem {
                name: "unit-tests".to_string(),
                state: "COMPLETED".to_string(),
                conclusion: Some("FAILURE".to_string()),
                details_url: Some("https://example.invalid/ci/run/1".to_string()),
            }],
            review_status: "changes_requested".to_string(),
            review_comments: vec![],
            feedback_digest: "abc1234567890def".to_string(),
            has_actionable_feedback: true,
        };
        let synced = persist_pr_sync_snapshot(&conn, &task.id, &snap).unwrap();
        assert_eq!(synced.pr_ci_status, "failing");
        assert_eq!(synced.pr_review_status, "changes_requested");
        assert!(synced.pr_ci_summary_json.unwrap().contains("unit-tests"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
