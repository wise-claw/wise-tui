//! 外部触发器（GitHub Issues 自动接入 + 幂等去重 + Issue 回写）与跨任务依赖 DAG 解锁：
//! - 通过本机已认证的 `gh issue list` 按仓库与标签自动拉取待处理 Issue，并受并发/24h 日预算熔断保护
//! - 使用 `worktree_trigger_events` 唯一键 `(repository_path, source_type, external_id)` 防止重复派发
//! - 当依赖链中的前置任务合入后，自动刷新下游排队任务的 `base_commit` 到主仓库最新 HEAD 并解锁执行

use std::process::Command;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::wise_db::unix_now_ms;
use crate::worktree_autonomy::check_dispatch_budget;
use crate::worktree_inbox::{
    create_inbox_task, emit_inbox_changed, get_inbox_task, normalize_repo_path,
    resolve_worktree_base_dir, run_db, CreateWorktreeInboxTaskInput, WorktreeInboxTask,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeTriggerRule {
    pub repository_path: String,
    pub enabled: bool,
    pub source_type: String,
    pub label_filter: String,
    pub default_engine: String,
    pub max_heal_attempts: i64,
    pub poll_interval_sec: i64,
    pub comment_back_on_pr: bool,
    pub last_polled_at: Option<i64>,
    pub last_error: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SaveWorktreeTriggerRuleInput {
    pub repository_path: String,
    pub enabled: bool,
    pub source_type: Option<String>,
    pub label_filter: String,
    pub default_engine: String,
    pub max_heal_attempts: i64,
    pub poll_interval_sec: i64,
    pub comment_back_on_pr: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeTriggerEvent {
    pub id: String,
    pub repository_path: String,
    pub source_type: String,
    pub external_id: String,
    pub external_url: Option<String>,
    pub title: String,
    pub task_id: Option<String>,
    pub status: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
struct GhIssueItem {
    number: i64,
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollGithubIssuesResult {
    pub repository_path: String,
    pub fetched_count: i64,
    pub dispatched_tasks: Vec<WorktreeInboxTask>,
    pub skipped_duplicate_count: i64,
    pub blocked_by_budget_reason: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DagUnlockResult {
    pub unlocked_tasks: Vec<WorktreeInboxTask>,
    pub refreshed_head: Option<String>,
}

fn default_rule(repository_path: &str) -> WorktreeTriggerRule {
    WorktreeTriggerRule {
        repository_path: normalize_repo_path(repository_path),
        enabled: false,
        source_type: "github_issues".to_string(),
        label_filter: "ai-auto".to_string(),
        default_engine: "claude".to_string(),
        max_heal_attempts: 2,
        poll_interval_sec: 120,
        comment_back_on_pr: true,
        last_polled_at: None,
        last_error: None,
        updated_at: 0,
    }
}

pub(crate) fn get_trigger_rule(
    conn: &Connection,
    repository_path: &str,
) -> Result<WorktreeTriggerRule, String> {
    let repo = normalize_repo_path(repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let row = conn
        .query_row(
            "SELECT repository_path, enabled, source_type, label_filter, default_engine,
                    max_heal_attempts, poll_interval_sec, comment_back_on_pr,
                    last_polled_at, last_error, updated_at
             FROM worktree_trigger_rules
             WHERE repository_path = ?1",
            params![repo],
            |r| {
                Ok(WorktreeTriggerRule {
                    repository_path: r.get(0)?,
                    enabled: r.get::<_, i64>(1)? != 0,
                    source_type: r.get(2)?,
                    label_filter: r.get(3)?,
                    default_engine: r.get(4)?,
                    max_heal_attempts: r.get(5)?,
                    poll_interval_sec: r.get(6)?,
                    comment_back_on_pr: r.get::<_, i64>(7)? != 0,
                    last_polled_at: r.get(8)?,
                    last_error: r.get(9)?,
                    updated_at: r.get(10)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("查询外部触发器规则失败: {e}"))?;

    Ok(row.unwrap_or_else(|| default_rule(&repo)))
}

pub(crate) fn save_trigger_rule(
    conn: &Connection,
    input: SaveWorktreeTriggerRuleInput,
) -> Result<WorktreeTriggerRule, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let source_type = input
        .source_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("github_issues")
        .to_string();
    let label_filter = input.label_filter.trim().to_string();
    let default_engine = {
        let e = input.default_engine.trim();
        if e.is_empty() {
            "claude".to_string()
        } else {
            e.to_string()
        }
    };
    let max_heal_attempts = input.max_heal_attempts.clamp(0, 5);
    let poll_interval_sec = input.poll_interval_sec.clamp(30, 3600);
    let now = unix_now_ms();

    conn.execute(
        "INSERT INTO worktree_trigger_rules (
            repository_path, enabled, source_type, label_filter, default_engine,
            max_heal_attempts, poll_interval_sec, comment_back_on_pr, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(repository_path) DO UPDATE SET
            enabled = excluded.enabled,
            source_type = excluded.source_type,
            label_filter = excluded.label_filter,
            default_engine = excluded.default_engine,
            max_heal_attempts = excluded.max_heal_attempts,
            poll_interval_sec = excluded.poll_interval_sec,
            comment_back_on_pr = excluded.comment_back_on_pr,
            updated_at = excluded.updated_at",
        params![
            repo,
            i64::from(input.enabled),
            source_type,
            label_filter,
            default_engine,
            max_heal_attempts,
            poll_interval_sec,
            i64::from(input.comment_back_on_pr),
            now
        ],
    )
    .map_err(|e| format!("保存外部触发器规则失败: {e}"))?;

    get_trigger_rule(conn, &repo)
}

pub(crate) fn list_trigger_events(
    conn: &Connection,
    repository_path: Option<&str>,
    limit: i64,
) -> Result<Vec<WorktreeTriggerEvent>, String> {
    let safe_limit = limit.clamp(1, 200);
    let repo = repository_path
        .map(normalize_repo_path)
        .filter(|s| !s.is_empty());

    let map_row = |r: &rusqlite::Row<'_>| {
        Ok(WorktreeTriggerEvent {
            id: r.get(0)?,
            repository_path: r.get(1)?,
            source_type: r.get(2)?,
            external_id: r.get(3)?,
            external_url: r.get(4)?,
            title: r.get(5)?,
            task_id: r.get(6)?,
            status: r.get(7)?,
            created_at: r.get(8)?,
        })
    };

    if let Some(r) = repo {
        let mut stmt = conn
            .prepare(
                "SELECT id, repository_path, source_type, external_id, external_url, title, task_id, status, created_at
                 FROM worktree_trigger_events
                 WHERE repository_path = ?1
                 ORDER BY created_at DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![r, safe_limit], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, repository_path, source_type, external_id, external_url, title, task_id, status, created_at
                 FROM worktree_trigger_events
                 ORDER BY created_at DESC LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![safe_limit], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }
}

fn fetch_github_issues_blocking(
    repository_path: &str,
    label_filter: &str,
) -> Result<Vec<GhIssueItem>, String> {
    let mut cmd = Command::new("gh");
    cmd.current_dir(repository_path)
        .args(["issue", "list", "--state", "open", "--limit", "20"]);
    let trimmed_label = label_filter.trim();
    if !trimmed_label.is_empty() {
        for lbl in trimmed_label
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd.args(["--label", lbl]);
        }
    }
    cmd.args(["--json", "number,title,body,url"]);

    let out = cmd
        .output()
        .map_err(|e| format!("调用 gh CLI 拉取 Issue 失败（请确认已安装并登录 gh）：{e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("gh issue list 失败：{stderr}"));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let parsed: Vec<GhIssueItem> =
        serde_json::from_str(&stdout).map_err(|e| format!("解析 gh issue list JSON 失败: {e}"))?;
    Ok(parsed)
}

fn ingest_external_issues_into_inbox(
    conn: &Connection,
    rule: &WorktreeTriggerRule,
    issues: Vec<GhIssueItem>,
) -> Result<PollGithubIssuesResult, String> {
    let repo = normalize_repo_path(&rule.repository_path);
    let fetched_count = issues.len() as i64;
    let mut dispatched_tasks = Vec::new();
    let mut skipped_duplicate_count = 0i64;
    let mut blocked_by_budget_reason: Option<String> = None;

    for issue in issues {
        let ext_id = format!("issue_{}", issue.number);
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM worktree_trigger_events
                 WHERE repository_path = ?1 AND source_type = 'github_issues' AND external_id = ?2",
                params![repo, ext_id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists > 0 {
            skipped_duplicate_count += 1;
            continue;
        }

        let budget = check_dispatch_budget(conn, Some(&repo))?;
        if !budget.can_dispatch {
            blocked_by_budget_reason = budget
                .blocked_reason
                .or_else(|| Some("已触发并发或 24h 日预算熔断".to_string()));
            break;
        }

        let task_title = format!("[#{}] {}", issue.number, issue.title.trim());
        let body_trimmed = issue.body.trim();
        let prompt = if body_trimmed.is_empty() {
            format!(
                "请解决 GitHub Issue #{}：{}\n链接：{}\n请在隔离 Worktree 中完成代码实现、补充必要测试并确保所有硬验证门闸通过。",
                issue.number,
                issue.title.trim(),
                issue.url
            )
        } else {
            format!(
                "请解决 GitHub Issue #{}：{}\n链接：{}\n\nIssue 详细描述：\n{}\n\n请在隔离 Worktree 中完成代码实现、补充必要测试并确保所有硬验证门闸通过。",
                issue.number,
                issue.title.trim(),
                issue.url,
                body_trimmed.chars().take(4000).collect::<String>()
            )
        };

        let task = create_inbox_task(
            conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: task_title.clone(),
                prompt,
                engine: rule.default_engine.clone(),
                model: None,
                max_heal_attempts: Some(rule.max_heal_attempts),
                depends_on_task_id: None,
                source_kind: Some("github_issue".to_string()),
                source_ref: Some(format!("gh_issue#{}|{}", issue.number, issue.url)),
            },
        )?;

        let event_id = format!("wte_{}", uuid::Uuid::new_v4().simple());
        let now = unix_now_ms();
        conn.execute(
            "INSERT OR IGNORE INTO worktree_trigger_events (
                id, repository_path, source_type, external_id, external_url, title, task_id, status, created_at
             ) VALUES (?1, ?2, 'github_issues', ?3, ?4, ?5, ?6, 'dispatched', ?7)",
            params![
                event_id,
                repo,
                ext_id,
                if issue.url.is_empty() { None } else { Some(issue.url.clone()) },
                task_title,
                task.id,
                now
            ],
        )
        .map_err(|e| format!("记录触发事件失败: {e}"))?;

        dispatched_tasks.push(task);
    }

    let now = unix_now_ms();
    let _ = conn.execute(
        "UPDATE worktree_trigger_rules SET last_polled_at = ?1, last_error = NULL, updated_at = ?1 WHERE repository_path = ?2",
        params![now, repo],
    );

    let summary = if let Some(ref reason) = blocked_by_budget_reason {
        format!(
            "拉取 {fetched_count} 条 Issue：新派发 {} 条，去重跳过 {skipped_duplicate_count} 条，剩余因预算熔断暂停（{reason}）",
            dispatched_tasks.len()
        )
    } else {
        format!(
            "拉取 {fetched_count} 条 Issue：新派发 {} 条隔离 Worktree 任务，去重跳过 {skipped_duplicate_count} 条",
            dispatched_tasks.len()
        )
    };

    Ok(PollGithubIssuesResult {
        repository_path: repo,
        fetched_count,
        dispatched_tasks,
        skipped_duplicate_count,
        blocked_by_budget_reason,
        summary,
    })
}

pub(crate) fn comment_github_issue_blocking(
    repository_path: &str,
    issue_number: i64,
    body: &str,
) -> Result<(), String> {
    let out = Command::new("gh")
        .current_dir(repository_path)
        .args([
            "issue",
            "comment",
            &issue_number.to_string(),
            "--body",
            body,
        ])
        .output()
        .map_err(|e| format!("调用 gh issue comment 失败: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("回写 Issue #{issue_number} 评论失败：{stderr}"));
    }
    Ok(())
}

/// 当 DAG 前置任务合入或完成后，查找所有依赖它的 `queued` 下游任务，
/// 将其 `base_commit` 刷新到主仓库最新 `HEAD` 并返回给前端编排器立即启动执行。
pub(crate) fn unlock_ready_dag_dependents(
    conn: &Connection,
    parent_task_id: &str,
) -> Result<DagUnlockResult, String> {
    let parent = get_inbox_task(conn, parent_task_id)?;
    let refreshed_head = resolve_worktree_base_dir(&parent.repository_path)
        .ok()
        .and_then(|(repo_root, _)| crate::verification_runner::git_head(&repo_root));

    let dependent_ids: Vec<String> = {
        let mut stmt = conn
            .prepare(
                "SELECT id FROM worktree_inbox_tasks
                 WHERE depends_on_task_id = ?1 AND status = 'queued'
                 ORDER BY created_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![parent_task_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        rows
    };

    let now = unix_now_ms();
    let mut unlocked_tasks = Vec::with_capacity(dependent_ids.len());
    for dep_id in dependent_ids {
        if let Some(ref head) = refreshed_head {
            let _ = conn.execute(
                "UPDATE worktree_inbox_tasks SET base_commit = ?1, updated_at = ?2 WHERE id = ?3",
                params![head, now, dep_id],
            );
        }
        if let Ok(task) = get_inbox_task(conn, &dep_id) {
            unlocked_tasks.push(task);
        }
    }

    Ok(DagUnlockResult {
        unlocked_tasks,
        refreshed_head,
    })
}

#[tauri::command]
pub(crate) async fn worktree_triggers_get_rule(
    app: AppHandle,
    repository_path: String,
) -> Result<WorktreeTriggerRule, String> {
    run_db(&app, move |conn| get_trigger_rule(conn, &repository_path)).await
}

#[tauri::command]
pub(crate) async fn worktree_triggers_save_rule(
    app: AppHandle,
    input: SaveWorktreeTriggerRuleInput,
) -> Result<WorktreeTriggerRule, String> {
    run_db(&app, move |conn| save_trigger_rule(conn, input)).await
}

#[tauri::command]
pub(crate) async fn worktree_triggers_list_events(
    app: AppHandle,
    repository_path: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<WorktreeTriggerEvent>, String> {
    run_db(&app, move |conn| {
        list_trigger_events(conn, repository_path.as_deref(), limit.unwrap_or(40))
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_triggers_poll_github_issues(
    app: AppHandle,
    repository_path: String,
) -> Result<PollGithubIssuesResult, String> {
    let repo_fetch = repository_path.clone();
    let rule = run_db(&app, move |conn| get_trigger_rule(conn, &repo_fetch)).await?;
    let repo_cli = rule.repository_path.clone();
    let label_cli = rule.label_filter.clone();

    let fetched = crate::blocking_ipc::run_blocking("worktree_triggers_poll_github_issues", move || {
        fetch_github_issues_blocking(&repo_cli, &label_cli)
    })
    .await;

    let issues = match fetched {
        Ok(list) => list,
        Err(err) => {
            let repo_err = rule.repository_path.clone();
            let err_clone = err.clone();
            let _ = run_db(&app, move |conn| {
                let now = unix_now_ms();
                let _ = conn.execute(
                    "UPDATE worktree_trigger_rules SET last_polled_at = ?1, last_error = ?2, updated_at = ?1 WHERE repository_path = ?3",
                    params![now, err_clone, repo_err],
                );
                Ok(())
            })
            .await;
            return Err(err);
        }
    };

    let repo_emit = rule.repository_path.clone();
    let res = run_db(&app, move |conn| {
        ingest_external_issues_into_inbox(conn, &rule, issues)
    })
    .await?;

    if !res.dispatched_tasks.is_empty() {
        emit_inbox_changed(&app, &repo_emit);
    }
    Ok(res)
}

#[tauri::command]
pub(crate) async fn worktree_triggers_comment_issue(
    repository_path: String,
    issue_number: i64,
    body: String,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("worktree_triggers_comment_issue", move || {
        comment_github_issue_blocking(&repository_path, issue_number, &body)
    })
    .await
}

#[tauri::command]
pub(crate) async fn worktree_triggers_unlock_dependents(
    app: AppHandle,
    parent_task_id: String,
) -> Result<DagUnlockResult, String> {
    let res = run_db(&app, move |conn| {
        unlock_ready_dag_dependents(conn, &parent_task_id)
    })
    .await?;
    if let Some(first) = res.unlocked_tasks.first() {
        emit_inbox_changed(&app, &first.repository_path);
    }
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wise_db::open_migrated_test_connection;
    use crate::worktree_autonomy::{save_autonomy_policy, SaveWorktreeAutonomyPolicyInput};
    use std::fs;
    use std::path::Path;

    fn init_temp_git_repo(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wise_wt_triggers_{label}_{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        let repo = git2::Repository::init(&dir).unwrap();
        fs::write(dir.join("README.md"), "triggers init\n").unwrap();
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
    fn trigger_rule_crud_dedup_and_budget_guard() {
        let conn = open_migrated_test_connection();
        let repo_dir = init_temp_git_repo("dedup");
        let repo = repo_dir.to_string_lossy().to_string();

        let rule = save_trigger_rule(
            &conn,
            SaveWorktreeTriggerRuleInput {
                repository_path: repo.clone(),
                enabled: true,
                source_type: Some("github_issues".to_string()),
                label_filter: "ai-auto".to_string(),
                default_engine: "claude".to_string(),
                max_heal_attempts: 2,
                poll_interval_sec: 90,
                comment_back_on_pr: true,
            },
        )
        .unwrap();
        assert!(rule.enabled);
        assert_eq!(rule.label_filter, "ai-auto");

        // 限制日预算为 1，验证第二条 Issue 会触发预算熔断
        save_autonomy_policy(
            &conn,
            SaveWorktreeAutonomyPolicyInput {
                repository_path: Some(repo.clone()),
                max_concurrent_worktrees: Some(4),
                daily_task_budget: Some(1),
                max_task_duration_ms: Some(420_000),
                auto_action_mode: Some("review_only".to_string()),
                low_risk_max_files: Some(6),
                low_risk_max_changed_lines: Some(200),
                protected_path_patterns: Some("migrations/".to_string()),
                require_gate_pass: Some(true),
                auto_recover_on_launch: Some(true),
            },
        )
        .unwrap();

        let issues = vec![
            GhIssueItem {
                number: 101,
                title: "修复登录空指针".to_string(),
                body: "复现步骤...".to_string(),
                url: "https://github.com/org/repo/issues/101".to_string(),
            },
            GhIssueItem {
                number: 102,
                title: "补充单测".to_string(),
                body: String::new(),
                url: "https://github.com/org/repo/issues/102".to_string(),
            },
        ];

        let r1 = ingest_external_issues_into_inbox(&conn, &rule, issues.clone()).unwrap();
        assert_eq!(r1.dispatched_tasks.len(), 1);
        assert_eq!(r1.dispatched_tasks[0].source_kind, "github_issue");
        assert!(r1.blocked_by_budget_reason.is_some());

        // 放宽预算后重拉相同列表：#101 应被去重跳过，仅派发 #102
        save_autonomy_policy(
            &conn,
            SaveWorktreeAutonomyPolicyInput {
                repository_path: Some(repo.clone()),
                max_concurrent_worktrees: Some(4),
                daily_task_budget: Some(10),
                max_task_duration_ms: Some(420_000),
                auto_action_mode: Some("review_only".to_string()),
                low_risk_max_files: Some(6),
                low_risk_max_changed_lines: Some(200),
                protected_path_patterns: Some("migrations/".to_string()),
                require_gate_pass: Some(true),
                auto_recover_on_launch: Some(true),
            },
        )
        .unwrap();

        let r2 = ingest_external_issues_into_inbox(&conn, &rule, issues).unwrap();
        assert_eq!(r2.skipped_duplicate_count, 1);
        assert_eq!(r2.dispatched_tasks.len(), 1);
        assert!(r2.dispatched_tasks[0].title.contains("#102"));

        let events = list_trigger_events(&conn, Some(&repo), 20).unwrap();
        assert_eq!(events.len(), 2);

        let _ = fs::remove_dir_all(&repo_dir);
    }

    #[test]
    fn dag_unlock_refreshes_base_commit_for_queued_dependents() {
        let conn = open_migrated_test_connection();
        let repo_dir = init_temp_git_repo("dag");
        let repo = repo_dir.to_string_lossy().to_string();

        let parent = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "Step 1: 后端 API".to_string(),
                prompt: "实现接口".to_string(),
                engine: "claude".to_string(),
                ..Default::default()
            },
        )
        .unwrap();

        let child = create_inbox_task(
            &conn,
            CreateWorktreeInboxTaskInput {
                repository_path: repo.clone(),
                title: "Step 2: 前端联调".to_string(),
                prompt: "接入 Step 1 接口".to_string(),
                engine: "claude".to_string(),
                depends_on_task_id: Some(parent.id.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(child.depends_on_task_id.as_deref(), Some(parent.id.as_str()));
        assert_eq!(child.source_kind, "dag_chain");
        let initial_head = child.base_commit.clone();

        // 模拟 Step 1 合入主分支，产生新提交
        let git_repo = git2::Repository::open(&repo_dir).unwrap();
        fs::write(repo_dir.join("api.rs"), "pub fn ok() {}\n").unwrap();
        let mut index = git_repo.index().unwrap();
        index.add_path(Path::new("api.rs")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = git_repo.find_tree(tree_id).unwrap();
        let head_commit = git_repo.head().unwrap().peel_to_commit().unwrap();
        let sig = git2::Signature::now("wise", "wise@local").unwrap();
        let new_oid = git_repo
            .commit(Some("HEAD"), &sig, &sig, "step 1 merged", &tree, &[&head_commit])
            .unwrap();

        let unlocked = unlock_ready_dag_dependents(&conn, &parent.id).unwrap();
        assert_eq!(unlocked.unlocked_tasks.len(), 1);
        assert_eq!(unlocked.unlocked_tasks[0].id, child.id);
        assert_ne!(unlocked.unlocked_tasks[0].base_commit, initial_head);
        assert_eq!(unlocked.unlocked_tasks[0].base_commit, new_oid.to_string());

        let _ = fs::remove_dir_all(&repo_dir);
    }
}
