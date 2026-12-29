use crate::project_workspace_paths::{canonicalize_existing_dir, validate_repository_folder_name};
use git2::build::CheckoutBuilder;
use git2::{BranchType, Oid, Repository, Sort, Status, StatusOptions};
use rayon::prelude::*;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const COMMIT_MESSAGE_DIFF_MAX_CHARS: usize = 24_000;

/// 在后台线程执行 Git 阻塞操作，避免 `git push` / `commit` 等卡住 WebView 主线程。
async fn run_git_blocking<T, F>(label: &'static str, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("{label} 任务异常: {e}"))?
}

#[derive(Serialize, Clone)]
pub(crate) struct GitFileStatus {
    path: String,
    status: String,
    additions: usize,
    deletions: usize,
}

#[derive(Serialize, Clone)]
pub(crate) struct GitStatusResponse {
    staged: Vec<GitFileStatus>,
    unstaged: Vec<GitFileStatus>,
    branch: Option<String>,
    additions: usize,
    deletions: usize,
    ahead: usize,
    behind: usize,
    upstream: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitStatusSummaryResponse {
    branch: Option<String>,
    additions: usize,
    deletions: usize,
    ahead: usize,
    behind: usize,
    staged_count: usize,
    unstaged_count: usize,
    upstream: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitWorkspaceDirtyStatus {
    path: String,
    is_git_repo: bool,
    changed_count: usize,
    staged_count: usize,
    unstaged_count: usize,
}

#[derive(Serialize, Clone)]
pub(crate) struct GitLogEntry {
    sha: String,
    summary: String,
    author: String,
    timestamp: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitLogResponse {
    total: usize,
    entries: Vec<GitLogEntry>,
    ahead: usize,
    behind: usize,
    upstream: Option<String>,
    has_more: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitGraphRefLabel {
    name: String,
    kind: String,
    is_head: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitGraphCommit {
    sha: String,
    summary: String,
    author: String,
    timestamp: i64,
    parent_shas: Vec<String>,
    refs: Vec<GitGraphRefLabel>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitGraphResponse {
    commits: Vec<GitGraphCommit>,
    ahead: usize,
    behind: usize,
    upstream: Option<String>,
    has_more: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCommitFileChange {
    path: String,
    status: String,
    additions: usize,
    deletions: usize,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCommitDetailResponse {
    sha: String,
    summary: String,
    body: String,
    author: String,
    timestamp: i64,
    parent_shas: Vec<String>,
    files: Vec<GitCommitFileChange>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCompareCommitsResponse {
    base_sha: String,
    head_sha: String,
    base_summary: String,
    head_summary: String,
    files: Vec<GitCommitFileChange>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitBranchCompareFile {
    path: String,
    old_path: Option<String>,
    status: String,
    additions: usize,
    deletions: usize,
    is_binary: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCompareBranchesResponse {
    base_ref: String,
    head_ref: String,
    mode: String,
    base_sha: String,
    head_sha: String,
    effective_base_sha: String,
    merge_base_sha: Option<String>,
    base_summary: String,
    head_summary: String,
    ahead_count: usize,
    behind_count: usize,
    total_additions: usize,
    total_deletions: usize,
    files: Vec<GitBranchCompareFile>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitCompareBranchesPageResponse {
    base_ref: String,
    head_ref: String,
    mode: String,
    base_sha: String,
    head_sha: String,
    effective_base_sha: String,
    merge_base_sha: Option<String>,
    base_summary: String,
    head_summary: String,
    ahead_count: usize,
    behind_count: usize,
    total_files: usize,
    filtered_total_files: usize,
    added_count: usize,
    modified_count: usize,
    deleted_count: usize,
    offset: usize,
    limit: usize,
    has_more: bool,
    page_additions: usize,
    page_deletions: usize,
    files: Vec<GitBranchCompareFile>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitBlameLineEntry {
    line: u32,
    sha: String,
    author: String,
    summary: String,
    timestamp: i64,
    content: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitBlameFileResponse {
    path: String,
    revision: String,
    revision_sha: String,
    lines: Vec<GitBlameLineEntry>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitBranchEntry {
    name: String,
    is_remote: bool,
    is_current: bool,
    last_commit_timestamp: Option<i64>,
    last_commit_summary: Option<String>,
    author: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitWorktreeEntry {
    path: String,
    head: Option<String>,
    branch: Option<String>,
    is_primary: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitWorktreeAddOmcBatchResult {
    repo_root: String,
    worktree_path: String,
    branch_name: String,
}

/// 若 `path` 本身不是 git 仓库根（例如是仓库内的子目录），
/// 沿父目录向上查找最近的仓库根；找不到任何仓库时回退为原路径。
fn resolve_repository_root(path: &str) -> PathBuf {
    match Repository::discover(path) {
        Ok(repo) => repo
            .workdir()
            .map(|w| w.to_path_buf())
            .unwrap_or_else(|| PathBuf::from(path)),
        Err(_) => PathBuf::from(path),
    }
}

fn open_repo(path: &str) -> Result<Repository, String> {
    Repository::discover(path).map_err(|e| format!("Failed to open git repo: {}", e))
}

fn git_cli_combined_output(stdout: &[u8], stderr: &[u8]) -> String {
    let out = String::from_utf8_lossy(stdout).trim().to_string();
    let err = String::from_utf8_lossy(stderr).trim().to_string();
    if out.is_empty() {
        err
    } else if err.is_empty() {
        out
    } else {
        format!("{out}\n{err}")
    }
}

/// Git 偶发 exit 0 但输出含 rejected / fatal 等失败信号（钩子、托管平台文案）。
fn git_cli_output_indicates_failure(text: &str) -> bool {
    let lower = text.to_lowercase();
    const MARKERS: &[&str] = &[
        "[rejected]",
        "[remote rejected]",
        "! [rejected]",
        "error: failed to push",
        "error: failed to pull",
        "pre-receive hook declined",
        "remote: error",
        "push declined",
        "fatal:",
    ];
    MARKERS.iter().any(|marker| lower.contains(marker))
}

fn run_git_command(path: &str, args: &[&str], action: &str) -> Result<(), String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(path)
        .args(args)
        .output()
        .map_err(|e| format!("{} failed to start: {}", action, e))?;

    let detail = git_cli_combined_output(&output.stdout, &output.stderr);

    if output.status.success() {
        if git_cli_output_indicates_failure(&detail) {
            return Err(if detail.is_empty() {
                format!("{action} failed: remote rejected the update")
            } else {
                format!("{action} failed: {detail}")
            });
        }
        return Ok(());
    }

    if detail.is_empty() {
        Err(format!(
            "{} failed with exit code {}",
            action, output.status
        ))
    } else {
        Err(format!("{} failed: {}", action, detail))
    }
}

fn branch_has_upstream(repo: &Repository) -> bool {
    let Ok(head) = repo.head() else {
        return false;
    };
    if !head.is_branch() {
        return false;
    }
    git2::Branch::wrap(head).upstream().is_ok()
}

/// `refs/remotes/origin/feature/foo` → (`origin`, `feature/foo`)
fn parse_remote_tracking_ref(full_name: &str) -> Option<(String, String)> {
    let rest = full_name.strip_prefix("refs/remotes/")?;
    let (remote, branch) = rest.split_once('/')?;
    if remote.is_empty() || branch.is_empty() {
        return None;
    }
    Some((remote.to_string(), branch.to_string()))
}

fn tracking_remote_and_short_branch(repo: &Repository) -> Option<(String, String)> {
    let head = repo.head().ok()?;
    if !head.is_branch() {
        return None;
    }
    let upstream = git2::Branch::wrap(head).upstream().ok()?;
    let full = upstream.get().name()?;
    parse_remote_tracking_ref(full)
}

/// 本地分支名与 upstream 不一致时，plain `git push` 会失败；推送到已配置的上游分支。
fn build_push_git_args(
    had_upstream: bool,
    local_branch: &str,
    tracking: Option<&(String, String)>,
) -> Vec<String> {
    if !had_upstream {
        return vec![
            "push".to_string(),
            "-u".to_string(),
            "origin".to_string(),
            local_branch.to_string(),
        ];
    }
    match tracking {
        Some((remote, upstream_branch)) if upstream_branch != local_branch => {
            vec![
                "push".to_string(),
                remote.clone(),
                format!("HEAD:{upstream_branch}"),
            ]
        }
        _ => vec!["push".to_string()],
    }
}

fn verify_head_on_remote(
    repo: &Repository,
    remote: &str,
    branch: &str,
    expected: Oid,
) -> Result<(), String> {
    let remote_ref = format!("refs/remotes/{remote}/{branch}");
    let remote_oid = repo.refname_to_id(&remote_ref).map_err(|_| {
        format!("推送后未在远程找到分支 {remote}/{branch}，请检查 remote 配置与权限")
    })?;
    if remote_oid != expected {
        return Err(format!(
            "推送未生效：本地提交 {} 与 {remote}/{branch} ({}) 不一致",
            &expected.to_string()[..7.min(expected.to_string().len())],
            &remote_oid.to_string()[..7.min(remote_oid.to_string().len())]
        ));
    }
    Ok(())
}

fn git_rev_parse_show_toplevel(repo_any_path: &str) -> Result<String, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo_any_path)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|e| format!("git rev-parse --show-toplevel failed to start: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git rev-parse --show-toplevel failed".to_string()
        } else {
            format!("git rev-parse --show-toplevel: {}", stderr)
        });
    }
    let top = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if top.is_empty() {
        return Err("git rev-parse --show-toplevel returned empty".to_string());
    }
    Ok(top)
}

fn fnv1a_hash64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 14695981039346656037;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(1099511628211);
    }
    h
}

/// Derives the fixed 10-digit hexadecimal worktree slug from `task_id` + `attempt`.
fn omc_batch_worktree_slug_hex(task_id: &str, attempt: i64) -> String {
    let mut h = fnv1a_hash64(task_id.as_bytes());
    h ^= fnv1a_hash64(&attempt.to_le_bytes());
    h = h.rotate_left(13).wrapping_mul(1099511628211);
    h ^= h >> 33;
    format!("{:010x}", h & 0xffff_ffffff)
}

fn get_git_branch_from_repo(repo: &Repository) -> Option<String> {
    let head = repo.head().ok()?;
    if head.is_branch() {
        head.shorthand().map(|s| s.to_string())
    } else {
        head.target()
            .map(|oid| format!("({})", &oid.to_string()[..7]))
    }
}

pub(crate) fn get_git_branch(path: &str) -> Option<String> {
    match Repository::discover(path) {
        Ok(repo) => get_git_branch_from_repo(&repo),
        Err(_) => None,
    }
}

fn status_char_to_str(status: Status) -> String {
    if status.is_conflicted() {
        "U".into()
    } else if status.is_index_new() {
        "A".into()
    } else if status.is_index_modified() {
        "M".into()
    } else if status.is_index_deleted() {
        "D".into()
    } else if status.is_index_renamed() {
        "R".into()
    } else if status.is_index_typechange() {
        "T".into()
    } else if status.is_wt_new() {
        "A".into()
    } else if status.is_wt_modified() {
        "M".into()
    } else if status.is_wt_deleted() {
        "D".into()
    } else if status.is_wt_renamed() {
        "R".into()
    } else if status.is_wt_typechange() {
        "T".into()
    } else {
        "?".into()
    }
}

fn count_commits_between(repo: &Repository, from: git2::Oid, to: git2::Oid) -> usize {
    let mut count = 0;
    if let Ok(mut revwalk) = repo.revwalk() {
        let _ = revwalk.push(to);
        let _ = revwalk.hide(from);
        count = revwalk.count();
    }
    count
}

fn compute_ahead_behind(repo: &Repository) -> Result<(usize, usize, Option<String>), String> {
    let head = repo.head().map_err(|e| e.to_string())?;
    let head_oid = head.target().ok_or("HEAD has no target")?;

    if !head.is_branch() {
        return Ok((0, 0, None));
    }

    let branch = git2::Branch::wrap(head);
    let upstream = match branch.upstream() {
        Ok(u) => u,
        Err(_) => return Ok((0, 0, None)),
    };

    let upstream_ref = upstream
        .get()
        .name()
        .ok_or_else(|| "upstream branch name is not valid UTF-8".to_string())?;

    let upstream_short = upstream_ref
        .strip_prefix("refs/remotes/")
        .unwrap_or(upstream_ref)
        .to_string();

    let upstream_oid = repo
        .refname_to_id(upstream_ref)
        .map_err(|e| e.to_string())?;

    let ahead = count_commits_between(repo, upstream_oid, head_oid);
    let behind = count_commits_between(repo, head_oid, upstream_oid);

    Ok((ahead, behind, Some(upstream_short)))
}

#[tauri::command]
pub(crate) async fn git_status(path: String) -> Result<GitStatusResponse, String> {
    run_git_blocking("git_status", move || {
        let repo = open_repo(&path)?;
        let root = repo
            .workdir()
            .map(|w| w.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.clone());
        let branch = get_git_branch_from_repo(&repo);

        let mut opts = StatusOptions::new();
        opts.include_untracked(true);
        opts.include_ignored(false);
        opts.recurse_untracked_dirs(true);

        let statuses = repo
            .statuses(Some(&mut opts))
            .map_err(|e| format!("Failed to get status: {}", e))?;

        let mut has_index_changes = false;
        let mut has_tracked_wt_changes = false;
        let mut untracked_candidates: Vec<String> = Vec::new();
        for entry in statuses.iter() {
            let status = entry.status();
            let file_path = entry.path().unwrap_or("");
            if file_path.is_empty() {
                continue;
            }
            if status.is_index_new()
                || status.is_index_modified()
                || status.is_index_deleted()
                || status.is_index_renamed()
                || status.is_index_typechange()
            {
                has_index_changes = true;
            }
            if status.is_wt_modified()
                || status.is_wt_deleted()
                || status.is_wt_renamed()
                || status.is_wt_typechange()
                || status.is_conflicted()
            {
                has_tracked_wt_changes = true;
            }
            if status.is_wt_new() {
                untracked_candidates.push(file_path.to_string());
            }
        }

        // 仅在确实存在已暂存/已跟踪工作区改动时才派生 git diff --numstat，且双路并行执行。
        let (staged_line_stats, unstaged_line_stats) = rayon::join(
            || {
                if has_index_changes {
                    collect_staged_line_stats(&root)
                } else {
                    HashMap::new()
                }
            },
            || {
                if has_tracked_wt_changes {
                    collect_unstaged_line_stats(&root)
                } else {
                    HashMap::new()
                }
            },
        );

        let untracked_need_count: Vec<String> = untracked_candidates
            .into_iter()
            .filter(|file_path| !unstaged_line_stats.contains_key(file_path))
            .collect();
        let untracked_line_stats = count_untracked_line_stats_parallel(&root, &untracked_need_count);

        let mut staged: Vec<GitFileStatus> = Vec::new();
        let mut unstaged: Vec<GitFileStatus> = Vec::new();

        for entry in statuses.iter() {
            let status = entry.status();
            let file_path = entry.path().unwrap_or("").to_string();
            if file_path.is_empty() {
                continue;
            }
            let status_str = status_char_to_str(status);

            let is_index = status.is_index_new()
                || status.is_index_modified()
                || status.is_index_deleted()
                || status.is_index_renamed()
                || status.is_index_typechange();
            let is_wt = status.is_wt_new()
                || status.is_wt_modified()
                || status.is_wt_deleted()
                || status.is_wt_renamed()
                || status.is_wt_typechange()
                || status.is_conflicted();

            let file_status = GitFileStatus {
                path: file_path.clone(),
                status: status_str,
                additions: 0,
                deletions: 0,
            };

            if is_index {
                let (adds, dels) = staged_line_stats.get(&file_path).copied().unwrap_or((0, 0));
                let file_status = GitFileStatus {
                    additions: adds,
                    deletions: dels,
                    ..file_status
                };
                if is_wt {
                    let (wt_adds, wt_dels) = unstaged_line_stats
                        .get(&file_path)
                        .copied()
                        .unwrap_or_else(|| {
                            untracked_line_stats
                                .get(&file_path)
                                .copied()
                                .unwrap_or((0, 0))
                        });
                    unstaged.push(GitFileStatus {
                        additions: wt_adds,
                        deletions: wt_dels,
                        ..file_status.clone()
                    });
                }
                staged.push(file_status);
            } else {
                let (adds, dels) = unstaged_line_stats
                    .get(&file_path)
                    .copied()
                    .unwrap_or_else(|| {
                        untracked_line_stats
                            .get(&file_path)
                            .copied()
                            .unwrap_or((0, 0))
                    });
                unstaged.push(GitFileStatus {
                    additions: adds,
                    deletions: dels,
                    ..file_status
                });
            }
        }

        let (total_additions, total_deletions) = (
            staged.iter().map(|f| f.additions).sum::<usize>()
                + unstaged.iter().map(|f| f.additions).sum::<usize>(),
            staged.iter().map(|f| f.deletions).sum::<usize>()
                + unstaged.iter().map(|f| f.deletions).sum::<usize>(),
        );

        let (ahead, behind, upstream) = compute_ahead_behind(&repo).unwrap_or((0, 0, None));

        Ok(GitStatusResponse {
            staged,
            unstaged,
            branch,
            additions: total_additions,
            deletions: total_deletions,
            ahead,
            behind,
            upstream,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_status_summary(path: String) -> Result<GitStatusSummaryResponse, String> {
    run_git_blocking("git_status_summary", move || {
        let repo = open_repo(&path)?;
        let root = repo
            .workdir()
            .map(|w| w.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.clone());
        let branch = get_git_branch_from_repo(&repo);

        let mut opts = StatusOptions::new();
        opts.include_untracked(true);
        opts.include_ignored(false);
        opts.recurse_untracked_dirs(true);

        let statuses = repo
            .statuses(Some(&mut opts))
            .map_err(|e| format!("Failed to get status: {}", e))?;

        let mut staged_count = 0usize;
        let mut unstaged_count = 0usize;
        let mut has_tracked_wt_changes = false;
        let mut untracked_paths: Vec<String> = Vec::new();

        for entry in statuses.iter() {
            let status = entry.status();
            let file_path = entry.path().unwrap_or("");
            if file_path.is_empty() {
                continue;
            }

            let is_index = status.is_index_new()
                || status.is_index_modified()
                || status.is_index_deleted()
                || status.is_index_renamed()
                || status.is_index_typechange();
            let is_tracked_wt = status.is_wt_modified()
                || status.is_wt_deleted()
                || status.is_wt_renamed()
                || status.is_wt_typechange()
                || status.is_conflicted();
            let is_wt = status.is_wt_new() || is_tracked_wt;

            if is_index {
                staged_count += 1;
            }
            if is_wt {
                unstaged_count += 1;
            }
            if is_tracked_wt {
                has_tracked_wt_changes = true;
            }
            if status.is_wt_new() && !status.is_index_new() {
                untracked_paths.push(file_path.to_string());
            }
        }

        // 复用首趟 statuses 结果：不再二次调用 repo.statuses()，且按需并行派生 git diff --numstat。
        let ((staged_stats, unstaged_stats), untracked_stats) = rayon::join(
            || {
                rayon::join(
                    || {
                        if staged_count > 0 {
                            collect_staged_line_stats(&root)
                        } else {
                            HashMap::new()
                        }
                    },
                    || {
                        if has_tracked_wt_changes {
                            collect_unstaged_line_stats(&root)
                        } else {
                            HashMap::new()
                        }
                    },
                )
            },
            || {
                if untracked_paths.is_empty() {
                    HashMap::new()
                } else {
                    count_untracked_line_stats_parallel(&root, &untracked_paths)
                }
            },
        );
        let mut additions = 0usize;
        let mut deletions = 0usize;
        for (_, (a, d)) in staged_stats {
            additions += a;
            deletions += d;
        }
        for (_, (a, d)) in unstaged_stats {
            additions += a;
            deletions += d;
        }
        for (_, (a, d)) in untracked_stats {
            additions += a;
            deletions += d;
        }
        let (ahead, behind, upstream) = compute_ahead_behind(&repo).unwrap_or((0, 0, None));

        Ok(GitStatusSummaryResponse {
            branch,
            additions,
            deletions,
            ahead,
            behind,
            staged_count,
            unstaged_count,
            upstream,
        })
    })
    .await
}

fn compute_workspace_dirty_status(path: &str) -> GitWorkspaceDirtyStatus {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return GitWorkspaceDirtyStatus {
            path: String::new(),
            is_git_repo: false,
            changed_count: 0,
            staged_count: 0,
            unstaged_count: 0,
        };
    }

    let Ok(repo) = open_repo(trimmed) else {
        return GitWorkspaceDirtyStatus {
            path: trimmed.to_string(),
            is_git_repo: false,
            changed_count: 0,
            staged_count: 0,
            unstaged_count: 0,
        };
    };

    let mut opts = StatusOptions::new();
    opts.include_untracked(true);
    opts.include_ignored(false);
    opts.recurse_untracked_dirs(true);

    let Ok(statuses) = repo.statuses(Some(&mut opts)) else {
        return GitWorkspaceDirtyStatus {
            path: trimmed.to_string(),
            is_git_repo: false,
            changed_count: 0,
            staged_count: 0,
            unstaged_count: 0,
        };
    };

    let mut changed_count = 0usize;
    let mut staged_count = 0usize;
    let mut unstaged_count = 0usize;

    for entry in statuses.iter() {
        let status = entry.status();
        let file_path = entry.path().unwrap_or("");
        if file_path.is_empty() {
            continue;
        }
        let is_index = status.is_index_new()
            || status.is_index_modified()
            || status.is_index_deleted()
            || status.is_index_renamed()
            || status.is_index_typechange();
        let is_wt = status.is_wt_new()
            || status.is_wt_modified()
            || status.is_wt_deleted()
            || status.is_wt_renamed()
            || status.is_wt_typechange()
            || status.is_conflicted();

        if is_index {
            staged_count += 1;
        }
        if is_wt {
            unstaged_count += 1;
        }
        if is_index || is_wt {
            changed_count += 1;
        }
    }

    GitWorkspaceDirtyStatus {
        path: trimmed.to_string(),
        is_git_repo: true,
        changed_count,
        staged_count,
        unstaged_count,
    }
}

#[tauri::command]
pub(crate) async fn git_workspaces_dirty_status(
    paths: Vec<String>,
) -> Result<Vec<GitWorkspaceDirtyStatus>, String> {
    run_git_blocking("git_workspaces_dirty_status", move || {
        let mut seen = HashSet::new();
        let unique_paths: Vec<String> = paths
            .into_iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty() && seen.insert(p.clone()))
            .collect();
        Ok(unique_paths
            .par_iter()
            .map(|path| compute_workspace_dirty_status(path))
            .collect())
    })
    .await
}

fn parse_numstat(repo_path: &str, args: &[&str]) -> HashMap<String, (usize, usize)> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo_path)
        .args(args)
        .output();
    let Ok(output) = output else { return HashMap::new() };
    if !output.status.success() {
        return HashMap::new();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut map = HashMap::new();
    for line in stdout.lines() {
        let mut parts = line.splitn(3, '\t');
        let adds_str = parts.next().unwrap_or("0");
        let dels_str = parts.next().unwrap_or("0");
        let path = parts.next().unwrap_or("").trim();
        if path.is_empty() {
            continue;
        }
        let adds: usize = adds_str.parse().unwrap_or(0);
        let dels: usize = dels_str.parse().unwrap_or(0);
        map.insert(path.to_string(), (adds, dels));
    }
    map
}

fn collect_commit_message_diff(
    repo_path: &str,
    args: &[&str],
    label: &str,
) -> Result<String, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo_path)
        .args(args)
        .output()
        .map_err(|e| format!("无法读取{label}: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("读取{label}失败")
        } else {
            format!("读取{label}失败: {stderr}")
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn truncate_commit_message_diff(input: String) -> String {
    if input.chars().count() <= COMMIT_MESSAGE_DIFF_MAX_CHARS {
        return input;
    }
    let truncated: String = input.chars().take(COMMIT_MESSAGE_DIFF_MAX_CHARS).collect();
    format!("{truncated}\n... [diff 已截断]")
}

/// AI 生成提交信息所需的实际变更上下文。分别读取 staged / unstaged，避免只凭文件名猜测。
#[tauri::command]
pub(crate) async fn git_commit_message_context(path: String) -> Result<String, String> {
    run_git_blocking("git_commit_message_context", move || {
        let staged = collect_commit_message_diff(
            &path,
            &["diff", "--no-ext-diff", "--unified=1", "--cached"],
            "已暂存 diff",
        )?;
        let unstaged = collect_commit_message_diff(
            &path,
            &["diff", "--no-ext-diff", "--unified=1"],
            "未暂存 diff",
        )?;
        let combined = format!(
            "## 已暂存变更\n{}\n\n## 未暂存变更\n{}",
            if staged.trim().is_empty() {
                "（无）"
            } else {
                staged.trim()
            },
            if unstaged.trim().is_empty() {
                "（无）"
            } else {
                unstaged.trim()
            },
        );
        Ok(truncate_commit_message_diff(combined))
    })
    .await
}

fn collect_staged_line_stats(repo_path: &str) -> HashMap<String, (usize, usize)> {
    parse_numstat(repo_path, &["diff", "--numstat", "--cached", "HEAD"])
}

fn collect_unstaged_line_stats(repo_path: &str) -> HashMap<String, (usize, usize)> {
    parse_numstat(repo_path, &["diff", "--numstat"])
}

/// 超过该大小的 untracked 文件跳过精确行数（常见于 `.next` / 构建产物），避免整文件读盘拖垮 status。
const MAX_UNTRACKED_LINE_COUNT_BYTES: u64 = 2 * 1024 * 1024;

fn count_untracked_line_stats_parallel(
    repo_path: &str,
    paths: &[String],
) -> HashMap<String, (usize, usize)> {
    if paths.is_empty() {
        return HashMap::new();
    }
    paths
        .par_iter()
        .map(|rel| {
            let stats = count_file_lines_for_untracked(repo_path, rel);
            (rel.clone(), stats)
        })
        .collect()
}

fn count_file_lines_for_untracked(repo_path: &str, rel_path: &str) -> (usize, usize) {
    let full_path = Path::new(repo_path).join(rel_path);
    let Ok(meta) = fs::metadata(&full_path) else {
        return (0, 0);
    };
    if !meta.is_file() {
        return (0, 0);
    }
    if meta.len() > MAX_UNTRACKED_LINE_COUNT_BYTES {
        return (0, 0);
    }
    // 走字节级扫描：untracked 可能含 binary / 非 UTF-8 内容，
    // 用 `\n` 个数代替 `lines().count()` 避免整文件解码失败导致行数归零。
    let Ok(bytes) = fs::read(&full_path) else {
        return (0, 0);
    };
    let newline_count = memchr::memchr_iter(b'\n', &bytes).count();
    // 与 `str::lines().count()` 行为对齐：最后一行若无换行也算 1 行；
    // 全空文件 / 只有换行的文件都按 0/1 走，实际多数代码库不会全是空文件。
    let additions = if bytes.is_empty() {
        0
    } else if bytes.last() == Some(&b'\n') {
        newline_count
    } else {
        newline_count + 1
    };
    (additions, 0)
}

/// 将相对路径转为 libgit2 pathspec：目录用 `dir/**` 一次匹配子树，单文件用精确路径。
fn normalize_stage_pathspec(repo_path: &str, rel_path: &str) -> String {
    let rel = rel_path.trim();
    if rel.is_empty() || rel == "." {
        return ".".to_string();
    }
    let rel = rel.trim_end_matches('/');
    let full = Path::new(repo_path).join(rel);
    if full.is_dir() {
        return format!("{rel}/**");
    }
    rel.to_string()
}

#[tauri::command]
pub(crate) async fn git_stage(path: String, file_path: String) -> Result<(), String> {
    run_git_blocking("git_stage", move || {
        let root = resolve_repository_root(&path).to_string_lossy().into_owned();
        let spec = normalize_stage_pathspec(&root, &file_path);
        git_stage_paths_inner(&root, &[spec.as_str()])
    })
    .await
}

/// 按多个 pathspec 一次性暂存（目录项会展开为 `dir/**`），单次 IPC。
#[tauri::command]
pub(crate) async fn git_stage_paths(path: String, file_paths: Vec<String>) -> Result<(), String> {
    run_git_blocking("git_stage_paths", move || {
        if file_paths.is_empty() {
            return Ok(());
        }
        let root = resolve_repository_root(&path).to_string_lossy().into_owned();
        let mut specs: Vec<String> = file_paths
            .iter()
            .map(|p| normalize_stage_pathspec(&root, p))
            .collect();
        specs.sort();
        specs.dedup();
        let refs: Vec<&str> = specs.iter().map(|s| s.as_str()).collect();
        git_stage_paths_inner(&root, &refs)
    })
    .await
}

/// 一次性暂存工作区全部变更（等价于仓库根目录 `git add .`），避免逐文件 IPC。
#[tauri::command]
pub(crate) async fn git_stage_all(path: String) -> Result<(), String> {
    run_git_blocking("git_stage_all", move || git_stage_all_blocking(path)).await
}

fn git_stage_all_blocking(path: String) -> Result<(), String> {
    let root = resolve_repository_root(&path).to_string_lossy().into_owned();
    git_stage_paths_inner(&root, &["."])
}

fn git_stage_paths_inner(path: &str, pathspecs: &[&str]) -> Result<(), String> {
    let repo = open_repo(path)?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    index
        .add_all(pathspecs, git2::IndexAddOption::DEFAULT, None)
        .map_err(|e| e.to_string())?;
    index.write().map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn git_unstage(path: String, file_path: String) -> Result<(), String> {
    run_git_blocking("git_unstage", move || {
        let repo = open_repo(&path)?;
        let target = repo
            .head()
            .ok()
            .and_then(|h| h.peel_to_commit().ok())
            .map(|c| c.into_object());
        repo.reset_default(target.as_ref(), [&file_path])
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_unstage_all(path: String) -> Result<(), String> {
    run_git_blocking("git_unstage_all", move || {
        let repo = open_repo(&path)?;
        let head = repo
            .head()
            .ok()
            .and_then(|h| h.peel_to_commit().ok())
            .map(|c| c.into_object())
            .ok_or_else(|| "No commits in repository, nothing to unstage".to_string())?;
        repo.reset(&head, git2::ResetType::Mixed, None)
            .map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_commit(path: String, message: String, expected_tree: Option<String>) -> Result<String, String> {
    run_git_blocking("git_commit", move || git_commit_with_review_blocking(path, message, expected_tree.as_deref())).await
}

#[cfg(test)]
fn git_commit_blocking(path: String, message: String) -> Result<String, String> {
    git_commit_with_review_blocking(path, message, None)
}

fn git_commit_with_review_blocking(path: String, message: String, expected_tree: Option<&str>) -> Result<String, String> {
    let repo = open_repo(&path)?;
    let tree_id = repo.index().and_then(|mut index| index.write_tree()).map_err(|e| e.to_string())?;
    if expected_tree.is_some_and(|expected| expected != tree_id.to_string()) {
        return Err("暂存内容在审查后发生变化，请重新提交以重新审查".into());
    }
    if repo.state() == git2::RepositoryState::Merge {
        // Git CLI 保留 MERGE_HEAD 的所有父提交并清理合并状态；普通提交继续使用原实现。
        run_git_command(&path, &["commit", "-m", &message], "合并提交")?;
        return repo
            .head()
            .and_then(|head| head.peel_to_commit())
            .map(|commit| commit.id().to_string())
            .map_err(|e| e.to_string());
    }
    let sig = repo
        .signature()
        .or_else(|_| git2::Signature::now("Wise User", "wise@local"))
        .map_err(|e| e.to_string())?;

    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;

    let head = repo.head().map_err(|e| e.to_string())?;
    let parent = head.peel_to_commit().map_err(|e| e.to_string())?;

    let commit_oid = repo
        .commit(Some("HEAD"), &sig, &sig, &message, &tree, &[&parent])
        .map_err(|e| e.to_string())?;

    Ok(commit_oid.to_string())
}

#[tauri::command]
pub(crate) async fn git_push(path: String) -> Result<(), String> {
    run_git_blocking("git_push", move || git_push_blocking(path)).await
}

pub(crate) fn git_push_blocking(path: String) -> Result<(), String> {
    let repo = open_repo(&path)?;
    let head = repo.head().map_err(|e| e.to_string())?;
    if !head.is_branch() {
        return Err("无法在 detached HEAD 状态下推送，请先切换到分支".to_string());
    }
    let branch_name = head
        .shorthand()
        .ok_or_else(|| "无法解析当前分支名".to_string())?
        .to_string();
    let head_oid = head.target().ok_or_else(|| "HEAD 无有效提交".to_string())?;

    let had_upstream = branch_has_upstream(&repo);
    let (verify_remote, verify_branch) = tracking_remote_and_short_branch(&repo).unwrap_or_else(|| {
        ("origin".to_string(), branch_name.clone())
    });

    let tracking = tracking_remote_and_short_branch(&repo);
    let push_args = build_push_git_args(had_upstream, &branch_name, tracking.as_ref());
    let push_arg_refs: Vec<&str> = push_args.iter().map(String::as_str).collect();
    run_git_command(&path, &push_arg_refs, "Push")?;

    let _ = run_git_command(
        &path,
        &["fetch", verify_remote.as_str(), verify_branch.as_str()],
        "Fetch",
    );

    let repo = open_repo(&path)?;
    verify_head_on_remote(&repo, &verify_remote, &verify_branch, head_oid)
}

/// 推送单个 tag 到指定远端（默认 origin），适用于在 tag 创建弹窗中"创建即推送"场景。
/// 失败时不会回滚本地 tag，由前端根据错误信息提示用户重试。
#[tauri::command]
pub(crate) async fn git_push_tag(
    path: String,
    tag_name: String,
    remote: Option<String>,
    force: Option<bool>,
) -> Result<(), String> {
    run_git_blocking("git_push_tag", move || {
        git_push_tag_blocking(path, tag_name, remote, force.unwrap_or(false))
    })
    .await
}

fn git_push_tag_blocking(
    path: String,
    tag_name: String,
    remote: Option<String>,
    force: bool,
) -> Result<(), String> {
    let name = tag_name.trim();
    if name.is_empty() {
        return Err("标签名不能为空".to_string());
    }
    if name.contains(' ') {
        return Err("标签名不能包含空格".to_string());
    }

    let repo = open_repo(&path)?;
    let remote_name = remote.unwrap_or_else(|| "origin".to_string());

    if repo.find_remote(&remote_name).is_err() {
        return Err(format!("未找到远程 '{}'，请先添加远程仓库", remote_name));
    }

    repo.revparse_single(name)
        .map_err(|_| format!("本地不存在标签 '{}'，请先创建", name))?;

    let refspec = format!("refs/tags/{}", name);
    let mut args: Vec<String> = vec!["push".to_string()];
    if force {
        args.push("--force".to_string());
    }
    args.push(remote_name.clone());
    args.push(refspec.clone());
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run_git_command(&path, &arg_refs, "Push tag")?;

    let repo = open_repo(&path)?;
    verify_tag_on_remote(&repo, &remote_name, name)
}

/// 推送 tag 后用 `git ls-remote` 二次校验远端是否真的接收到该 tag。
/// 严格按 `git ls-remote` 的 `<oid>\t<refname>` 输出格式精确匹配第二列，
/// 避免把同名 substring（如 `refs/tags/v1.0.0^{}` 的 peeled 形式）误判为命中。
/// 某些托管平台（pre-receive hook 部分通过、HTTP 502 等）会让 `git push` exit 0 但实际未落盘，
/// 这一步确保用户看到的"已推送"是有真实远端引用的。
fn verify_tag_on_remote(
    repo: &Repository,
    remote_name: &str,
    tag_name: &str,
) -> Result<(), String> {
    let workdir = repo
        .workdir()
        .ok_or_else(|| "无法定位仓库工作目录".to_string())?;
    let refspec = format!("refs/tags/{}", tag_name);
    let output = Command::new("git")
        .arg("-C")
        .arg(workdir)
        .args(["ls-remote", "--tags", remote_name, &refspec])
        .output()
        .map_err(|e| format!("ls-remote 启动失败: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ls-remote 失败: {}", stderr.trim()));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    // ls-remote 输出每行格式：`<oid>\t<refname>`，按 tab 切分后严格比较第二列
    // 排除 peeled 形式 `refs/tags/<name>^{}` 以避免误判未推送 annotated tag 对象
    let matched = stdout.lines().any(|line| {
        let mut parts = line.splitn(2, '\t');
        match (parts.next(), parts.next()) {
            (Some(_oid), Some(rname)) => rname == refspec,
            _ => false,
        }
    });

    if matched {
        Ok(())
    } else {
        Err(format!(
            "推送似乎成功但远端未找到标签 '{}'，请稍后重试或检查远程权限",
            tag_name
        ))
    }
}

#[tauri::command]
pub(crate) async fn git_pull(path: String) -> Result<(), String> {
    run_git_blocking("git_pull", move || git_pull_blocking(path)).await
}

fn git_pull_blocking(path: String) -> Result<(), String> {
    let repo = open_repo(&path)?;
    // 新本地分支尚未设置 upstream 时，plain `git pull` 会失败且提示不友好。
    if !branch_has_upstream(&repo) {
        return Err(
            "当前分支未设置上游（upstream）。请先推送以发布分支，或手动设置跟踪分支后重试。"
                .to_string(),
        );
    }
    run_git_command(&path, &["pull", "--no-rebase"], "Pull")
}

#[tauri::command]
pub(crate) async fn git_fetch(path: String) -> Result<(), String> {
    run_git_blocking("git_fetch", move || {
        open_repo(&path)?;
        run_git_command(&path, &["fetch", "--all", "--prune"], "Fetch")
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_discard(path: String, file_path: String) -> Result<(), String> {
    run_git_blocking("git_discard", move || {
        let root = resolve_repository_root(&path).to_string_lossy().into_owned();
        open_repo(&root)?;
        let restore = Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["restore", "--worktree", "--", &file_path])
            .output()
            .map_err(|e| format!("Discard failed to start: {}", e))?;
        if !restore.status.success() {
            let stderr = String::from_utf8_lossy(&restore.stderr);
            let s = stderr.to_lowercase();
            if !s.contains("did not match any file")
                && !s.contains("did not match any files")
                && !stderr.contains("未匹配")
            {
                return Err(format!("Discard failed: {}", stderr.trim()));
            }
        }
        run_git_command(
            &root,
            &["clean", "-fd", "--", &file_path],
            "Discard (clean)",
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_discard_all(path: String) -> Result<(), String> {
    run_git_blocking("git_discard_all", move || {
        let repo = open_repo(&path)?;
        let mut checkout_opts = CheckoutBuilder::new();
        checkout_opts.force();
        repo.checkout_index(None, Some(&mut checkout_opts))
            .map_err(|e| format!("Failed to discard changes: {}", e))?;
        let mut remove_opts = git2::build::CheckoutBuilder::new();
        remove_opts.remove_untracked(true);
        repo.checkout_head(Some(&mut remove_opts))
            .map_err(|e| e.to_string())
    })
    .await
}

/// 与 `project_relative_files::MAX_EDITOR_FILE_BYTES` 对齐：编辑器/Diff 不接收超大 blob。
const MAX_GIT_SHOW_REVISION_BYTES: usize = 4 * 1024 * 1024;

fn git_show_revision_blocking(
    repository_path: String,
    revision_path: String,
) -> Result<String, String> {
    // 固定 C locale：stderr 关键字匹配依赖英文报错，本地化后（如 zh_CN）
    // 「exists on disk, but not in」会变成中文，导致新增文件被误判为加载失败。
    let output = Command::new("git")
        .arg("-C")
        .arg(&repository_path)
        .arg("show")
        .arg(&revision_path)
        .env("LC_ALL", "C")
        .output()
        .map_err(|e| format!("git show failed to start: {}", e))?;

    if output.status.success() {
        if output.stdout.len() > MAX_GIT_SHOW_REVISION_BYTES {
            return Err("文件超过 4MB 编辑器上限，请用系统应用打开".into());
        }
        return String::from_utf8(output.stdout).map_err(|e| e.to_string());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let lower = stderr.to_lowercase();
    let missing = lower.contains("does not exist")
        || lower.contains("exists on disk, but not in")
        || (lower.contains("pathspec") && lower.contains("did not match"))
        || lower.contains("bad revision")
        || (lower.contains("fatal:")
            && (lower.contains("not a valid object name") || lower.contains("invalid object")));
    if missing {
        return Ok(String::new());
    }
    Err(format!("git show {}: {}", revision_path, stderr.trim()))
}

#[tauri::command]
pub(crate) async fn git_show_revision(
    repository_path: String,
    revision_path: String,
) -> Result<String, String> {
    run_git_blocking("git_show_revision", move || {
        git_show_revision_blocking(repository_path, revision_path)
    })
    .await
}

fn git_log_blocking(path: String, limit: usize, skip: usize) -> Result<GitLogResponse, String> {
    let repo = open_repo(&path)?;
    let (ahead, behind, upstream) = compute_ahead_behind(&repo).unwrap_or((0, 0, None));

    let limit = limit.clamp(1, 100);
    let skip = skip.min(usize::MAX / 2);

    let head = repo.head().map_err(|e| e.to_string())?;
    let head_oid = head.target().ok_or("HEAD has no target")?;
    let mut revwalk = repo.revwalk().map_err(|e| e.to_string())?;
    revwalk.push(head_oid).map_err(|e| e.to_string())?;

    let mut entries = Vec::new();
    let mut skipped = 0usize;
    let mut has_more = false;
    for oid in revwalk {
        let oid = oid.map_err(|e| e.to_string())?;
        if skipped < skip {
            skipped += 1;
            continue;
        }
        if entries.len() >= limit {
            has_more = true;
            break;
        }
        let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
        entries.push(GitLogEntry {
            sha: oid.to_string(),
            summary: commit.summary().unwrap_or("").to_string(),
            author: commit.author().name().unwrap_or("Unknown").to_string(),
            timestamp: commit.time().seconds(),
        });
    }

    Ok(GitLogResponse {
        total: entries.len(),
        entries,
        ahead,
        behind,
        upstream,
        has_more,
    })
}

#[tauri::command]
pub(crate) async fn git_log(
    path: String,
    limit: usize,
    skip: usize,
) -> Result<GitLogResponse, String> {
    run_git_blocking("git_log", move || git_log_blocking(path, limit, skip)).await
}

fn collect_commit_ref_labels(repo: &Repository) -> HashMap<Oid, Vec<GitGraphRefLabel>> {
    let mut map: HashMap<Oid, Vec<GitGraphRefLabel>> = HashMap::new();

    for branch_type in [BranchType::Local, BranchType::Remote] {
        let Ok(branches) = repo.branches(Some(branch_type)) else {
            continue;
        };
        for item in branches.flatten() {
            let (branch, _) = item;
            let Ok(Some(name_raw)) = branch.name() else {
                continue;
            };
            let name = name_raw.trim().to_string();
            if name.is_empty() || name == "HEAD" {
                continue;
            }
            let Some(oid) = branch.get().target() else {
                continue;
            };
            let kind = if branch_type == BranchType::Remote {
                "remote"
            } else {
                "branch"
            };
            map.entry(oid).or_default().push(GitGraphRefLabel {
                name,
                kind: kind.to_string(),
                is_head: branch.is_head(),
            });
        }
    }

    if let Ok(names) = repo.tag_names(None) {
        for name in names.iter().flatten() {
            let refname = format!("refs/tags/{name}");
            let Ok(reference) = repo.find_reference(&refname) else {
                continue;
            };
            let Ok(commit) = reference.peel_to_commit() else {
                continue;
            };
            map.entry(commit.id()).or_default().push(GitGraphRefLabel {
                name: name.to_string(),
                kind: "tag".to_string(),
                is_head: false,
            });
        }
    }

    for labels in map.values_mut() {
        labels.sort_by(|a, b| {
            a.kind
                .cmp(&b.kind)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
    }

    map
}

fn resolve_graph_root_oid(repo: &Repository, filter: &str) -> Result<Oid, String> {
    let candidates = [
        filter.to_string(),
        format!("refs/heads/{filter}"),
        format!("refs/remotes/{filter}"),
        format!("refs/tags/{filter}"),
    ];
    for candidate in candidates {
        if let Ok(oid) = repo.refname_to_id(&candidate) {
            return Ok(oid);
        }
    }
    if let Ok(branch) = repo.find_branch(filter, BranchType::Local) {
        if let Some(oid) = branch.get().target() {
            return Ok(oid);
        }
    }
    if let Ok(branch) = repo.find_branch(filter, BranchType::Remote) {
        if let Some(oid) = branch.get().target() {
            return Ok(oid);
        }
    }
    Err(format!("找不到分支：{filter}"))
}

fn push_git_graph_roots(
    revwalk: &mut git2::Revwalk,
    repo: &Repository,
    branch_filter: Option<&str>,
    ref_labels: &HashMap<Oid, Vec<GitGraphRefLabel>>,
) -> Result<(), String> {
    if let Some(filter) = branch_filter.map(str::trim).filter(|value| !value.is_empty()) {
        let oid = resolve_graph_root_oid(repo, filter)?;
        revwalk.push(oid).map_err(|e| e.to_string())?;
        return Ok(());
    }

    if let Ok(head) = repo.head() {
        if let Some(oid) = head.target() {
            revwalk.push(oid).map_err(|e| e.to_string())?;
        }
    }

    // 复用 collect_commit_ref_labels 已解析好的所有本地/远端分支与 tag 目标 OID，
    // 消除全部分支遍历与每个 annotated tag 的二次 peel_to_commit 开销。
    for &oid in ref_labels.keys() {
        let _ = revwalk.push(oid);
    }

    Ok(())
}

fn git_graph_blocking(
    path: String,
    limit: usize,
    skip: usize,
    branch_filter: Option<String>,
    search_query: Option<String>,
    author_filter: Option<String>,
) -> Result<GitGraphResponse, String> {
    let repo = open_repo(&path)?;
    let (ahead, behind, upstream) = compute_ahead_behind(&repo).unwrap_or((0, 0, None));

    let limit = limit.clamp(1, 200);
    let skip = skip.min(usize::MAX / 2);
    let ref_labels = collect_commit_ref_labels(&repo);
    let search_lower = search_query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);
    let author = author_filter
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let mut revwalk = repo.revwalk().map_err(|e| e.to_string())?;
    revwalk
        .set_sorting(Sort::TIME | Sort::TOPOLOGICAL)
        .map_err(|e| e.to_string())?;
    push_git_graph_roots(
        &mut revwalk,
        &repo,
        branch_filter.as_deref(),
        &ref_labels,
    )?;

    let mut commits = Vec::new();
    let mut skipped = 0usize;
    let mut has_more = false;

    for oid in revwalk {
        let oid = oid.map_err(|e| e.to_string())?;
        let commit = repo.find_commit(oid).map_err(|e| e.to_string())?;
        if !commit_matches_graph_filters(&commit, oid, &ref_labels, search_lower.as_deref(), author) {
            continue;
        }
        if skipped < skip {
            skipped += 1;
            continue;
        }
        if commits.len() >= limit {
            has_more = true;
            break;
        }
        let parent_shas = commit
            .parent_ids()
            .map(|parent| parent.to_string())
            .collect::<Vec<_>>();
        commits.push(GitGraphCommit {
            sha: oid.to_string(),
            summary: commit.summary().unwrap_or("").to_string(),
            author: commit.author().name().unwrap_or("Unknown").to_string(),
            timestamp: commit.time().seconds(),
            parent_shas,
            refs: ref_labels.get(&oid).cloned().unwrap_or_default(),
        });
    }

    Ok(GitGraphResponse {
        commits,
        ahead,
        behind,
        upstream,
        has_more,
    })
}

#[tauri::command]
pub(crate) async fn git_graph(
    path: String,
    limit: usize,
    skip: usize,
    branch_filter: Option<String>,
    search_query: Option<String>,
    author_filter: Option<String>,
) -> Result<GitGraphResponse, String> {
    run_git_blocking("git_graph", move || {
        git_graph_blocking(path, limit, skip, branch_filter, search_query, author_filter)
    })
    .await
}

fn commit_matches_graph_filters(
    commit: &git2::Commit<'_>,
    oid: Oid,
    ref_labels: &HashMap<Oid, Vec<GitGraphRefLabel>>,
    search_lower: Option<&str>,
    author: Option<&str>,
) -> bool {
    if let Some(author_name) = author {
        if commit.author().name().unwrap_or("") != author_name {
            return false;
        }
    }
    let Some(query) = search_lower else {
        return true;
    };
    if commit.summary().unwrap_or("").to_lowercase().contains(query) {
        return true;
    }
    if commit.author().name().unwrap_or("").to_lowercase().contains(query) {
        return true;
    }
    if oid.to_string().contains(query) {
        return true;
    }
    ref_labels
        .get(&oid)
        .is_some_and(|labels| labels.iter().any(|label| label.name.to_lowercase().contains(query)))
}

fn delta_status_label(status: git2::Delta) -> &'static str {
    match status {
        git2::Delta::Added => "A",
        git2::Delta::Deleted => "D",
        git2::Delta::Modified => "M",
        git2::Delta::Renamed => "R",
        git2::Delta::Copied => "C",
        git2::Delta::Typechange => "T",
        git2::Delta::Untracked => "A",
        git2::Delta::Conflicted => "U",
        _ => "?",
    }
}

fn collect_diff_file_changes(
    diff: &git2::Diff<'_>,
    line_stats: &HashMap<String, (usize, usize)>,
) -> Result<Vec<GitCommitFileChange>, String> {
    // 预建重命名目标路径索引（"{old} => {new}" -> (add, del)），把 O(R*N) 线性扫描降为 O(1)。
    let mut rename_stats: HashMap<&str, (usize, usize)> = HashMap::new();
    for (k, &v) in line_stats {
        if let Some((_, dst)) = k.rsplit_once(" => ") {
            rename_stats.entry(dst).or_insert(v);
        }
    }
    let mut files = Vec::new();
    diff.foreach(
        &mut |delta, _| {
            let path = delta
                .new_file()
                .path()
                .or_else(|| delta.old_file().path())
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_default();
            if path.is_empty() {
                return true;
            }
            // numstat 对重命名使用 "{old} => {new}" 形式；优先按 new path 查，
            // 命中失败再按预建索引 O(1) 反查重命名目标路径。
            let (additions, deletions) = line_stats
                .get(&path)
                .copied()
                .or_else(|| rename_stats.get(path.as_str()).copied())
                .unwrap_or((0, 0));
            files.push(GitCommitFileChange {
                path,
                status: delta_status_label(delta.status()).to_string(),
                additions,
                deletions,
            });
            true
        },
        None,
        None,
        None,
    )
    .map_err(|e| e.to_string())?;

    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

fn find_peeled_commit<'repo>(
    repo: &'repo Repository,
    revision: &str,
) -> Result<git2::Commit<'repo>, String> {
    let oid = repo
        .revparse_single(revision.trim())
        .map_err(|e| format!("无效的 revision: {e}"))?
        .peel_to_commit()
        .map_err(|e| e.to_string())?
        .id();
    repo.find_commit(oid).map_err(|e| e.to_string())
}

fn collect_commit_file_changes(
    repo_path: &str,
    repo: &Repository,
    commit: &git2::Commit<'_>,
) -> Result<Vec<GitCommitFileChange>, String> {
    let tree = commit.tree().map_err(|e| e.to_string())?;
    let diff = if commit.parent_count() > 0 {
        let parent = commit.parent(0).map_err(|e| e.to_string())?;
        let parent_tree = parent.tree().map_err(|e| e.to_string())?;
        repo.diff_tree_to_tree(Some(&parent_tree), Some(&tree), None)
            .map_err(|e| e.to_string())?
    } else {
        repo.diff_tree_to_tree(None, Some(&tree), None)
            .map_err(|e| e.to_string())?
    };

    // 使用 `git show <sha> --numstat` 一次性取到每个文件相对父提交的 +/- 数。
    // libgit2 diff 本身不直接产出 hunk 粒度的行数，借 numstat 既快又免去读 worktree。
    let line_stats = parse_numstat(
        repo_path,
        &[
            "show",
            commit.id().to_string().as_str(),
            "--numstat",
            "--format=",
        ],
    );
    collect_diff_file_changes(&diff, &line_stats)
}

fn git_commit_detail_blocking(path: String, sha: String) -> Result<GitCommitDetailResponse, String> {
    let repo = open_repo(&path)?;
    let commit = find_peeled_commit(&repo, &sha)?;
    let oid = commit.id();
    let parent_shas = commit
        .parent_ids()
        .map(|parent| parent.to_string())
        .collect::<Vec<_>>();
    let message = commit.message().unwrap_or("");
    let summary = commit.summary().unwrap_or("").to_string();
    let body = if summary.is_empty() {
        message.trim().to_string()
    } else {
        message
            .strip_prefix(&summary)
            .unwrap_or("")
            .trim_start_matches('\n')
            .trim()
            .to_string()
    };
    let author = commit.author().name().unwrap_or("Unknown").to_string();
    let timestamp = commit.time().seconds();
    let files = collect_commit_file_changes(&path, &repo, &commit)?;

    Ok(GitCommitDetailResponse {
        sha: oid.to_string(),
        summary,
        body,
        author,
        timestamp,
        parent_shas,
        files,
    })
}

#[tauri::command]
pub(crate) async fn git_commit_detail(
    path: String,
    sha: String,
) -> Result<GitCommitDetailResponse, String> {
    run_git_blocking("git_commit_detail", move || git_commit_detail_blocking(path, sha)).await
}

fn git_compare_commits_blocking(
    path: String,
    base_sha: String,
    head_sha: String,
) -> Result<GitCompareCommitsResponse, String> {
    let repo = open_repo(&path)?;
    let base = find_peeled_commit(&repo, &base_sha)?;
    let head = find_peeled_commit(&repo, &head_sha)?;
    let base_tree = base.tree().map_err(|e| e.to_string())?;
    let head_tree = head.tree().map_err(|e| e.to_string())?;
    let diff = repo
        .diff_tree_to_tree(Some(&base_tree), Some(&head_tree), None)
        .map_err(|e| e.to_string())?;

    // 使用 `git diff base..head --numstat` 一次性取到行数；libgit2 diff 本身不提供 hunk 行数。
    let line_stats = parse_numstat(
        &path,
        &[
            "diff",
            format!("{base_sha}..{head_sha}").as_str(),
            "--numstat",
        ],
    );

    Ok(GitCompareCommitsResponse {
        base_sha: base.id().to_string(),
        head_sha: head.id().to_string(),
        base_summary: base.summary().unwrap_or("").to_string(),
        head_summary: head.summary().unwrap_or("").to_string(),
        files: collect_diff_file_changes(&diff, &line_stats)?,
    })
}

#[tauri::command]
pub(crate) async fn git_compare_commits(
    path: String,
    base_sha: String,
    head_sha: String,
) -> Result<GitCompareCommitsResponse, String> {
    run_git_blocking("git_compare_commits", move || {
        git_compare_commits_blocking(path, base_sha, head_sha)
    })
    .await
}

fn parse_numstat_z_stdout(stdout: &[u8]) -> HashMap<String, (usize, usize, bool)> {
    let tokens: Vec<String> = stdout
        .split(|b| *b == 0)
        .map(|slice| String::from_utf8_lossy(slice).to_string())
        .collect();
    let mut map = HashMap::new();
    let mut idx = 0usize;
    while idx < tokens.len() {
        let entry = &tokens[idx];
        idx += 1;
        if entry.is_empty() {
            continue;
        }
        let mut parts = entry.splitn(3, '\t');
        let adds_str = parts.next().unwrap_or("0");
        let dels_str = parts.next().unwrap_or("0");
        let rest_path = parts.next().unwrap_or("");
        let is_binary = adds_str == "-" || dels_str == "-";
        let adds = if is_binary { 0 } else { adds_str.parse().unwrap_or(0) };
        let dels = if is_binary { 0 } else { dels_str.parse().unwrap_or(0) };

        let key_path = if rest_path.is_empty() {
            // Rename/copy under `-z`: `adds\tdels\t\0old_path\0new_path\0`
            let _old_path = tokens.get(idx).cloned().unwrap_or_default();
            let new_path = tokens.get(idx + 1).cloned().unwrap_or_default();
            idx += 2;
            new_path
        } else {
            rest_path.to_string()
        };
        if !key_path.is_empty() {
            map.insert(key_path, (adds, dels, is_binary));
        }
    }
    map
}

fn parse_numstat_z(repo_path: &str, base_sha: &str, head_sha: &str) -> HashMap<String, (usize, usize, bool)> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo_path)
        .args([
            "-c",
            "core.quotepath=false",
            "diff",
            "-M",
            "--numstat",
            "-z",
            base_sha,
            head_sha,
        ])
        .env("LC_ALL", "C")
        .output();
    let Ok(output) = output else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }
    parse_numstat_z_stdout(&output.stdout)
}

fn parse_numstat_z_for_paths(
    repo_path: &str,
    base_sha: &str,
    head_sha: &str,
    paths: &[String],
) -> HashMap<String, (usize, usize, bool)> {
    if paths.is_empty() {
        return HashMap::new();
    }
    let output = Command::new("git")
        .arg("-C")
        .arg(repo_path)
        .args([
            "--literal-pathspecs",
            "-c",
            "core.quotepath=false",
            "diff",
            "--no-renames",
            "--numstat",
            "-z",
            base_sha,
            head_sha,
            "--",
        ])
        .args(paths)
        .env("LC_ALL", "C")
        .output();
    let Ok(output) = output else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }
    parse_numstat_z_stdout(&output.stdout)
}

fn git_compare_branches_blocking(
    path: String,
    base_ref: String,
    head_ref: String,
    mode: Option<String>,
) -> Result<GitCompareBranchesResponse, String> {
    let base_ref_trimmed = base_ref.trim().to_string();
    let head_ref_trimmed = head_ref.trim().to_string();
    if base_ref_trimmed.is_empty() || head_ref_trimmed.is_empty() {
        return Err("请选择基准分支和对比分支".to_string());
    }
    let normalized_mode = match mode.as_deref().map(str::trim) {
        Some("two-dot") => "two-dot".to_string(),
        _ => "three-dot".to_string(),
    };

    let repo = open_repo(&path)?;
    let base = find_peeled_commit(&repo, &base_ref_trimmed)?;
    let head = find_peeled_commit(&repo, &head_ref_trimmed)?;
    let base_oid = base.id();
    let head_oid = head.id();

    let merge_base_oid = repo.merge_base(base_oid, head_oid).ok();
    let (ahead_count, behind_count) = repo
        .graph_ahead_behind(head_oid, base_oid)
        .unwrap_or((0, 0));

    let effective_base = if normalized_mode == "three-dot" {
        if let Some(mb_oid) = merge_base_oid {
            repo.find_commit(mb_oid).unwrap_or_else(|_| base.clone())
        } else {
            base.clone()
        }
    } else {
        base.clone()
    };

    let effective_base_sha = effective_base.id().to_string();
    let head_sha = head_oid.to_string();
    let base_tree = effective_base.tree().map_err(|e| e.to_string())?;
    let head_tree = head.tree().map_err(|e| e.to_string())?;

    let mut diff = repo
        .diff_tree_to_tree(Some(&base_tree), Some(&head_tree), None)
        .map_err(|e| e.to_string())?;
    let mut find_opts = git2::DiffFindOptions::new();
    find_opts.renames(true);
    let _ = diff.find_similar(Some(&mut find_opts));

    let line_stats = parse_numstat_z(&path, &effective_base_sha, &head_sha);

    let mut files = Vec::new();
    let mut total_additions = 0usize;
    let mut total_deletions = 0usize;

    diff.foreach(
        &mut |delta, _| {
            let new_p = delta
                .new_file()
                .path()
                .map(|p| p.to_string_lossy().to_string());
            let old_p = delta
                .old_file()
                .path()
                .map(|p| p.to_string_lossy().to_string());
            let path_val = new_p
                .clone()
                .or_else(|| old_p.clone())
                .unwrap_or_default();
            if path_val.is_empty() {
                return true;
            }
            let status_str = delta_status_label(delta.status()).to_string();
            let old_path = match (&old_p, &new_p) {
                (Some(o), Some(n)) if o != n => Some(o.clone()),
                _ => None,
            };
            let (additions, deletions, stat_binary) = line_stats
                .get(&path_val)
                .copied()
                .unwrap_or((0, 0, false));
            let is_binary = stat_binary || delta.old_file().is_binary() || delta.new_file().is_binary();
            total_additions += additions;
            total_deletions += deletions;
            files.push(GitBranchCompareFile {
                path: path_val,
                old_path,
                status: status_str,
                additions,
                deletions,
                is_binary,
            });
            true
        },
        None,
        None,
        None,
    )
    .map_err(|e| e.to_string())?;

    files.sort_by(|left, right| left.path.cmp(&right.path));

    Ok(GitCompareBranchesResponse {
        base_ref: base_ref_trimmed,
        head_ref: head_ref_trimmed,
        mode: normalized_mode,
        base_sha: base_oid.to_string(),
        head_sha,
        effective_base_sha,
        merge_base_sha: merge_base_oid.map(|oid| oid.to_string()),
        base_summary: base.summary().unwrap_or("").to_string(),
        head_summary: head.summary().unwrap_or("").to_string(),
        ahead_count,
        behind_count,
        total_additions,
        total_deletions,
        files,
    })
}

#[tauri::command]
pub(crate) async fn git_compare_branches(
    path: String,
    base_ref: String,
    head_ref: String,
    mode: Option<String>,
) -> Result<GitCompareBranchesResponse, String> {
    run_git_blocking("git_compare_branches", move || {
        git_compare_branches_blocking(path, base_ref, head_ref, mode)
    })
    .await
}

fn git_compare_branches_page_blocking(
    path: String,
    base_ref: String,
    head_ref: String,
    mode: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    search: Option<String>,
    status_filter: Option<String>,
    exclude_paths: Option<Vec<String>>,
) -> Result<GitCompareBranchesPageResponse, String> {
    let base_ref_trimmed = base_ref.trim().to_string();
    let head_ref_trimmed = head_ref.trim().to_string();
    if base_ref_trimmed.is_empty() || head_ref_trimmed.is_empty() {
        return Err("请选择基准分支和对比分支".to_string());
    }
    let normalized_mode = match mode.as_deref().map(str::trim) {
        Some("two-dot") => "two-dot".to_string(),
        _ => "three-dot".to_string(),
    };
    let page_offset = offset.unwrap_or(0);
    let page_limit = limit.unwrap_or(50).clamp(1, 200);
    let search_kw = search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let normalized_filter = status_filter
        .as_deref()
        .map(str::trim)
        .unwrap_or("all");
    let excluded_set: HashSet<String> = exclude_paths
        .unwrap_or_default()
        .into_iter()
        .collect();

    let repo = open_repo(&path)?;
    let base = find_peeled_commit(&repo, &base_ref_trimmed)?;
    let head = find_peeled_commit(&repo, &head_ref_trimmed)?;
    let base_oid = base.id();
    let head_oid = head.id();

    let merge_base_oid = repo.merge_base(base_oid, head_oid).ok();
    let (ahead_count, behind_count) = repo
        .graph_ahead_behind(head_oid, base_oid)
        .unwrap_or((0, 0));

    let effective_base = if normalized_mode == "three-dot" {
        if let Some(mb_oid) = merge_base_oid {
            repo.find_commit(mb_oid).unwrap_or_else(|_| base.clone())
        } else {
            base.clone()
        }
    } else {
        base.clone()
    };

    let effective_base_sha = effective_base.id().to_string();
    let head_sha = head_oid.to_string();
    let base_tree = effective_base.tree().map_err(|e| e.to_string())?;
    let head_tree = head.tree().map_err(|e| e.to_string())?;

    // Pure tree-to-tree diff without find_similar: avoids reading blobs for the entire diff.
    let diff = repo
        .diff_tree_to_tree(Some(&base_tree), Some(&head_tree), None)
        .map_err(|e| e.to_string())?;

    let mut total_files = 0usize;
    let mut added_count = 0usize;
    let mut modified_count = 0usize;
    let mut deleted_count = 0usize;
    let mut filtered_entries: Vec<(String, String, bool)> = Vec::new();

    for delta in diff.deltas() {
        let new_p = delta
            .new_file()
            .path()
            .map(|p| p.to_string_lossy().to_string());
        let old_p = delta
            .old_file()
            .path()
            .map(|p| p.to_string_lossy().to_string());
        let path_val = new_p.or(old_p).unwrap_or_default();
        if path_val.is_empty() {
            continue;
        }
        let status_str = delta_status_label(delta.status()).to_string();
        total_files += 1;
        match status_str.as_str() {
            "A" => added_count += 1,
            "D" => deleted_count += 1,
            _ => modified_count += 1,
        }

        let status_match = match normalized_filter {
            "A" => status_str == "A",
            "D" => status_str == "D",
            "M" => status_str != "A" && status_str != "D",
            "unviewed" => !excluded_set.contains(&path_val),
            _ => true,
        };
        if !status_match {
            continue;
        }
        if let Some(ref kw) = search_kw {
            if !path_val.to_lowercase().contains(kw) {
                continue;
            }
        }
        let delta_binary = delta.old_file().is_binary() || delta.new_file().is_binary();
        filtered_entries.push((path_val, status_str, delta_binary));
    }

    filtered_entries.sort_by(|left, right| left.0.cmp(&right.0));

    let filtered_total_files = filtered_entries.len();
    let start = page_offset.min(filtered_total_files);
    let end = (start + page_limit).min(filtered_total_files);
    let has_more = end < filtered_total_files;
    let page_slice = &filtered_entries[start..end];

    let page_paths: Vec<String> = page_slice.iter().map(|(p, _, _)| p.clone()).collect();
    let line_stats = parse_numstat_z_for_paths(&path, &effective_base_sha, &head_sha, &page_paths);

    let mut page_additions = 0usize;
    let mut page_deletions = 0usize;
    let mut files = Vec::with_capacity(page_slice.len());

    for (path_val, status_str, delta_binary) in page_slice {
        let (additions, deletions, stat_binary) = line_stats
            .get(path_val)
            .copied()
            .unwrap_or((0, 0, false));
        let is_binary = stat_binary || *delta_binary;
        page_additions += additions;
        page_deletions += deletions;
        files.push(GitBranchCompareFile {
            path: path_val.clone(),
            old_path: None,
            status: status_str.clone(),
            additions,
            deletions,
            is_binary,
        });
    }

    Ok(GitCompareBranchesPageResponse {
        base_ref: base_ref_trimmed,
        head_ref: head_ref_trimmed,
        mode: normalized_mode,
        base_sha: base_oid.to_string(),
        head_sha,
        effective_base_sha,
        merge_base_sha: merge_base_oid.map(|oid| oid.to_string()),
        base_summary: base.summary().unwrap_or("").to_string(),
        head_summary: head.summary().unwrap_or("").to_string(),
        ahead_count,
        behind_count,
        total_files,
        filtered_total_files,
        added_count,
        modified_count,
        deleted_count,
        offset: start,
        limit: page_limit,
        has_more,
        page_additions,
        page_deletions,
        files,
    })
}

#[tauri::command]
pub(crate) async fn git_compare_branches_page(
    path: String,
    base_ref: String,
    head_ref: String,
    mode: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    search: Option<String>,
    status_filter: Option<String>,
    exclude_paths: Option<Vec<String>>,
) -> Result<GitCompareBranchesPageResponse, String> {
    run_git_blocking("git_compare_branches_page", move || {
        git_compare_branches_page_blocking(
            path,
            base_ref,
            head_ref,
            mode,
            offset,
            limit,
            search,
            status_filter,
            exclude_paths,
        )
    })
    .await
}

fn git_create_tag_blocking(
    path: String,
    sha: String,
    tag_name: String,
    message: Option<String>,
) -> Result<(), String> {
    let name = tag_name.trim();
    let sha = sha.trim();
    if name.is_empty() {
        return Err("标签名不能为空".to_string());
    }
    if sha.is_empty() {
        return Err("commit SHA 不能为空".to_string());
    }
    if name.contains(' ') {
        return Err("标签名不能包含空格".to_string());
    }
    let annotation = message
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(text) = annotation {
        run_git_command(
            &path,
            &["tag", "-a", name, "-m", text, sha],
            "Create tag",
        )
    } else {
        run_git_command(&path, &["tag", name, sha], "Create tag")
    }
}

#[tauri::command]
pub(crate) async fn git_create_tag(
    path: String,
    sha: String,
    tag_name: String,
    message: Option<String>,
) -> Result<(), String> {
    run_git_blocking("git_create_tag", move || {
        git_create_tag_blocking(path, sha, tag_name, message)
    })
    .await
}

fn git_delete_tag_blocking(path: String, tag_name: String) -> Result<(), String> {
    let name = tag_name.trim();
    if name.is_empty() {
        return Err("标签名不能为空".to_string());
    }
    run_git_command(&path, &["tag", "-d", name], "Delete tag")
}

#[tauri::command]
pub(crate) async fn git_delete_tag(path: String, tag_name: String) -> Result<(), String> {
    run_git_blocking("git_delete_tag", move || git_delete_tag_blocking(path, tag_name)).await
}

const GIT_BLAME_MAX_LINES: u32 = 800;

fn read_commit_file_lines(
    repo: &Repository,
    commit: &git2::Commit,
    rel_path: &str,
) -> Result<Vec<String>, String> {
    let tree = commit.tree().map_err(|e| e.to_string())?;
    let entry = tree
        .get_path(std::path::Path::new(rel_path))
        .map_err(|e| format!("文件不存在: {e}"))?;
    if entry.kind() != Some(git2::ObjectType::Blob) {
        return Err("路径不是文件".to_string());
    }
    let blob = repo.find_blob(entry.id()).map_err(|e| e.to_string())?;
    let content = std::str::from_utf8(blob.content()).map_err(|e| e.to_string())?;
    Ok(content.lines().map(str::to_string).collect())
}

fn git_blame_file_blocking(
    path: String,
    revision: String,
    file_path: String,
) -> Result<GitBlameFileResponse, String> {
    let repo = open_repo(&path)?;
    let commit = find_peeled_commit(&repo, &revision)?;
    let revision_sha = commit.id().to_string();
    let rel_path = file_path.trim().trim_start_matches('/');
    if rel_path.is_empty() {
        return Err("文件路径不能为空".to_string());
    }

    let mut opts = git2::BlameOptions::new();
    opts.newest_commit(commit.id());
    let blame = repo
        .blame_file(std::path::Path::new(rel_path), Some(&mut opts))
        .map_err(|e| format!("Blame 失败: {e}"))?;

    let file_lines = read_commit_file_lines(&repo, &commit, rel_path).unwrap_or_default();

    let mut commit_meta_cache: HashMap<Oid, (String, String, String, i64)> = HashMap::new();
    let mut lines = Vec::new();
    for hunk in blame.iter() {
        if lines.len() as u32 >= GIT_BLAME_MAX_LINES {
            break;
        }
        let commit_id = hunk.final_commit_id();
        let (sha, author, summary, timestamp) = match commit_meta_cache.entry(commit_id) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(slot) => {
                let blamed = repo.find_commit(commit_id).map_err(|e| e.to_string())?;
                let sha = commit_id.to_string();
                let author = blamed.author().name().unwrap_or("Unknown").to_string();
                let summary = blamed.summary().unwrap_or("").to_string();
                let timestamp = blamed.time().seconds();
                slot.insert((sha, author, summary, timestamp))
            }
        };
        let start = hunk.final_start_line();
        for offset in 0..hunk.lines_in_hunk() {
            if lines.len() as u32 >= GIT_BLAME_MAX_LINES {
                break;
            }
            let line_no = (start + offset) as u32;
            let content = file_lines
                .get(line_no.saturating_sub(1) as usize)
                .cloned()
                .unwrap_or_default();
            lines.push(GitBlameLineEntry {
                line: line_no,
                sha: sha.clone(),
                author: author.clone(),
                summary: summary.clone(),
                timestamp: *timestamp,
                content,
            });
        }
    }

    Ok(GitBlameFileResponse {
        path: rel_path.to_string(),
        revision: revision.trim().to_string(),
        revision_sha,
        lines,
    })
}

#[tauri::command]
pub(crate) async fn git_blame_file(
    path: String,
    revision: String,
    file_path: String,
) -> Result<GitBlameFileResponse, String> {
    run_git_blocking("git_blame_file", move || {
        git_blame_file_blocking(path, revision, file_path)
    })
    .await
}

fn git_checkout_revision_blocking(path: String, revision: String) -> Result<(), String> {
    let revision = revision.trim();
    if revision.is_empty() {
        return Err("revision 不能为空".to_string());
    }
    run_git_command(&path, &["checkout", revision], "Checkout")
}

#[tauri::command]
pub(crate) async fn git_checkout_revision(path: String, revision: String) -> Result<(), String> {
    run_git_blocking("git_checkout_revision", move || {
        git_checkout_revision_blocking(path, revision)
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_cherry_pick(path: String, sha: String) -> Result<(), String> {
    run_git_blocking("Cherry-pick", move || {
        let sha = sha.trim();
        if sha.is_empty() {
            return Err("commit SHA 不能为空".to_string());
        }
        run_git_command(&path, &["cherry-pick", sha], "Cherry-pick")
    })
    .await
}

fn git_merge_blocking(path: String, revision: String) -> Result<(), String> {
    if revision.trim().is_empty() {
        return Err("合并目标不能为空".to_string());
    }
    let repo = open_repo(&path)?;
    let head = repo.head().map_err(|e| format!("无法读取当前分支：{e}"))?;
    if !head.is_branch() {
        return Err("当前处于分离 HEAD 状态，请先检出一个分支再合并".to_string());
    }
    if repo.state() != git2::RepositoryState::Clean {
        return Err("存在尚未完成的 Git 操作，请完成或取消后再合并".to_string());
    }
    // 先解析为提交 SHA，避免把用户传入的 revision 当作 Git 命令选项。
    let sha = find_peeled_commit(&repo, &revision)?.id().to_string();
    // UI 只使用成功/失败结果。默认 diffstat 会对全部变更计算行数，
    // 在大提交上比实际检出还慢；文件列表由合并后的 status/历史按需读取。
    let result = run_git_command(&path, &["merge", "--no-edit", "--no-stat", &sha], "合并");
    if let Err(error) = result {
        let conflicted = repo
            .index()
            .map(|index| index.has_conflicts())
            .unwrap_or(false);
        if conflicted {
            return Err(format!("合并产生冲突，请解决冲突并暂存后提交。\n{error}"));
        }
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn git_merge(path: String, revision: String) -> Result<(), String> {
    run_git_blocking("git_merge", move || git_merge_blocking(path, revision)).await
}

#[tauri::command]
pub(crate) async fn git_revert(path: String, sha: String) -> Result<(), String> {
    run_git_blocking("Revert", move || {
        let sha = sha.trim();
        if sha.is_empty() {
            return Err("commit SHA 不能为空".to_string());
        }
        run_git_command(&path, &["revert", "--no-edit", sha], "Revert")
    })
    .await
}

#[tauri::command]
pub(crate) async fn git_reset(
    path: String,
    revision: String,
    mode: String,
) -> Result<(), String> {
    run_git_blocking("Reset", move || {
        let revision = revision.trim();
        if revision.is_empty() {
            return Err("revision 不能为空".to_string());
        }
        let flag = match mode.trim().to_ascii_lowercase().as_str() {
            "soft" => "--soft",
            "mixed" => "--mixed",
            "hard" => "--hard",
            _ => return Err("无效的 reset 模式".to_string()),
        };
        run_git_command(&path, &["reset", flag, revision], "Reset")
    })
    .await
}

fn git_init_blocking(path: String) -> Result<String, String> {
    let repo = Repository::init(&path).map_err(|e| e.to_string())?;
    let sig = repo
        .signature()
        .or_else(|_| git2::Signature::now("Wise User", "wise@local"))
        .map_err(|e| e.to_string())?;
    let empty_tree_id = repo
        .treebuilder(None)
        .map_err(|e| e.to_string())?
        .write()
        .map_err(|e| e.to_string())?;
    let empty_tree = repo.find_tree(empty_tree_id).map_err(|e| e.to_string())?;
    let oid = repo
        .commit(Some("HEAD"), &sig, &sig, "Initial commit", &empty_tree, &[])
        .map_err(|e| e.to_string())?;
    Ok(oid.to_string())
}

#[tauri::command]
pub(crate) async fn git_init(path: String) -> Result<String, String> {
    run_git_blocking("git_init", move || git_init_blocking(path)).await
}

fn git_remote_url_blocking(path: String) -> Result<Option<String>, String> {
    let repo = open_repo(&path)?;
    let result = match repo.find_remote("origin") {
        Ok(remote) => remote.url().map(|s| s.to_string()),
        Err(_) => None,
    };
    Ok(result)
}

#[tauri::command]
pub(crate) async fn git_remote_url(path: String) -> Result<Option<String>, String> {
    run_git_blocking("git_remote_url", move || git_remote_url_blocking(path)).await
}

fn git_list_branches_blocking(path: String) -> Result<Vec<GitBranchEntry>, String> {
    let repo = open_repo(&path)?;
    let mut out: Vec<GitBranchEntry> = Vec::new();

    for branch_type in [BranchType::Local, BranchType::Remote] {
        let iter = repo
            .branches(Some(branch_type))
            .map_err(|e| e.to_string())?;
        for item in iter {
            let (branch, _) = item.map_err(|e| e.to_string())?;
            let Some(name_raw) = branch.name().map_err(|e| e.to_string())? else {
                continue;
            };
            let name = name_raw.trim().to_string();
            if name.is_empty() || name == "HEAD" {
                continue;
            }
            let oid = branch.get().target();
            let (last_commit_timestamp, last_commit_summary, author) = if let Some(target_oid) = oid
            {
                match repo.find_commit(target_oid) {
                    Ok(commit) => (
                        Some(commit.time().seconds()),
                        commit.summary().map(|s| s.to_string()),
                        commit.author().name().map(|s| s.to_string()),
                    ),
                    Err(_) => (None, None, None),
                }
            } else {
                (None, None, None)
            };
            out.push(GitBranchEntry {
                name,
                is_remote: branch_type == BranchType::Remote,
                is_current: branch.is_head(),
                last_commit_timestamp,
                last_commit_summary,
                author,
            });
        }
    }

    out.sort_by(|a, b| {
        let ta = a.last_commit_timestamp.unwrap_or(0);
        let tb = b.last_commit_timestamp.unwrap_or(0);
        tb.cmp(&ta)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(out)
}

#[tauri::command]
pub(crate) async fn git_list_branches(path: String) -> Result<Vec<GitBranchEntry>, String> {
    run_git_blocking("git_list_branches", move || git_list_branches_blocking(path)).await
}

fn git_checkout_branch_blocking(path: String, branch_name: String) -> Result<(), String> {
    let repo = open_repo(&path)?;
    let name = branch_name.trim();
    if name.is_empty() {
        return Err("Branch name is empty".to_string());
    }
    if repo.find_branch(name, BranchType::Local).is_ok() {
        return run_git_command(&path, &["checkout", name], "Checkout");
    }
    if repo.find_branch(name, BranchType::Remote).is_ok() {
        return run_git_command(&path, &["checkout", "--track", name], "Checkout");
    }
    Err(format!("Branch not found: {}", name))
}

#[tauri::command]
pub(crate) async fn git_checkout_branch(path: String, branch_name: String) -> Result<(), String> {
    run_git_blocking("git_checkout_branch", move || {
        git_checkout_branch_blocking(path, branch_name)
    })
    .await
}

/// 组装 `git checkout/branch` 创建参数；`--no-track` 必须在 `-b` 之前。
fn build_create_branch_git_args<'a>(
    name: &'a str,
    from: Option<&'a str>,
    should_checkout: bool,
    should_no_track: bool,
) -> Vec<&'a str> {
    if should_checkout {
        let mut args: Vec<&str> = vec!["checkout"];
        if should_no_track {
            args.push("--no-track");
        }
        args.push("-b");
        args.push(name);
        if let Some(from_name) = from {
            args.push(from_name);
        }
        args
    } else {
        let mut args: Vec<&str> = vec!["branch"];
        if should_no_track {
            args.push("--no-track");
        }
        args.push(name);
        if let Some(from_name) = from {
            args.push(from_name);
        }
        args
    }
}

fn git_create_branch_blocking(
    path: String,
    branch_name: String,
    from_ref: Option<String>,
    checkout: Option<bool>,
    no_track: Option<bool>,
) -> Result<(), String> {
    open_repo(&path)?;
    let name = branch_name.trim();
    if name.is_empty() {
        return Err("Branch name is empty".to_string());
    }
    if name.contains(' ') {
        return Err("Branch name cannot contain spaces".to_string());
    }
    let from = from_ref
        .as_ref()
        .map(|v| v.trim())
        .filter(|v| !v.is_empty());
    let should_checkout = checkout.unwrap_or(true);
    let should_no_track = no_track.unwrap_or(true);
    let args = build_create_branch_git_args(name, from, should_checkout, should_no_track);
    run_git_command(&path, &args, "Create branch")
}

#[tauri::command]
pub(crate) async fn git_create_branch(
    path: String,
    branch_name: String,
    from_ref: Option<String>,
    checkout: Option<bool>,
    no_track: Option<bool>,
) -> Result<(), String> {
    run_git_blocking("git_create_branch", move || {
        git_create_branch_blocking(path, branch_name, from_ref, checkout, no_track)
    })
    .await
}

fn git_delete_branch_blocking(
    path: String,
    branch_name: String,
    force: Option<bool>,
) -> Result<(), String> {
    let repo = open_repo(&path)?;
    let name = branch_name.trim();
    if name.is_empty() {
        return Err("分支名不能为空".to_string());
    }
    let head = repo.head().map_err(|e| e.to_string())?;
    if head.shorthand() == Some(name) {
        return Err("无法删除当前检出的分支".to_string());
    }
    if repo.find_branch(name, BranchType::Local).is_err() {
        return Err(format!("本地分支不存在: {}", name));
    }
    let flag = if force.unwrap_or(false) { "-D" } else { "-d" };
    run_git_command(&path, &["branch", flag, name], "Delete branch")
}

#[tauri::command]
pub(crate) async fn git_delete_branch(
    path: String,
    branch_name: String,
    force: Option<bool>,
) -> Result<(), String> {
    run_git_blocking("git_delete_branch", move || {
        git_delete_branch_blocking(path, branch_name, force)
    })
    .await
}

fn parse_git_worktree_porcelain(
    stdout: &str,
    repo_path: &str,
) -> Result<Vec<GitWorktreeEntry>, String> {
    let repo_canon = fs::canonicalize(Path::new(repo_path))
        .map_err(|e| format!("Invalid repository path: {}", e))?;
    let mut entries: Vec<GitWorktreeEntry> = Vec::new();
    let mut wt_path: Option<String> = None;
    let mut wt_head: Option<String> = None;
    let mut wt_branch: Option<String> = None;

    let mut flush_block =
        |path: &mut Option<String>, head: &mut Option<String>, branch: &mut Option<String>| {
            if let Some(p) = path.take() {
                let is_primary = fs::canonicalize(Path::new(&p))
                    .map(|c| c == repo_canon)
                    .unwrap_or(false);
                entries.push(GitWorktreeEntry {
                    path: p,
                    head: head.take(),
                    branch: branch.take(),
                    is_primary,
                });
            } else {
                head.take();
                branch.take();
            }
        };

    for line in stdout.lines() {
        if line.is_empty() {
            flush_block(&mut wt_path, &mut wt_head, &mut wt_branch);
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            flush_block(&mut wt_path, &mut wt_head, &mut wt_branch);
            wt_path = Some(rest.to_string());
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            wt_head = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("branch ") {
            wt_branch = Some(rest.trim().to_string());
        }
    }
    flush_block(&mut wt_path, &mut wt_head, &mut wt_branch);
    Ok(entries)
}

fn worktree_request_matches_entry(request: &str, entry_path: &str) -> bool {
    let request = request.trim();
    let entry_path = entry_path.trim();
    if request.is_empty() || entry_path.is_empty() {
        return false;
    }
    if request == entry_path {
        return true;
    }
    let rq = request.replace('\\', "/");
    let eq = entry_path.replace('\\', "/");
    if rq == eq {
        return true;
    }
    matches!(
        (
            fs::canonicalize(Path::new(request)),
            fs::canonicalize(Path::new(entry_path)),
        ),
        (Ok(a), Ok(b)) if a == b
    )
}

fn remove_worktree_directory_if_leftover(
    worktree_disk_path: &str,
    repo_path: &str,
) -> Result<(), String> {
    let wt = Path::new(worktree_disk_path);
    if !wt.exists() {
        return Ok(());
    }
    let repo_canon =
        fs::canonicalize(Path::new(repo_path)).map_err(|e| format!("仓库路径无效: {}", e))?;
    let wt_canon = fs::canonicalize(wt).map_err(|e| format!("无法访问 worktree 目录: {}", e))?;
    if wt_canon == repo_canon {
        return Err("安全限制：不可删除主仓库目录".to_string());
    }
    fs::remove_dir_all(&wt_canon).map_err(|e| format!("删除 worktree 目录失败: {}", e))
}

fn git_worktree_list_blocking(path: String) -> Result<Vec<GitWorktreeEntry>, String> {
    open_repo(&path)?;
    let root = resolve_repository_root(&path).to_string_lossy().into_owned();
    let output = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["worktree", "list", "--porcelain"])
        .output()
        .map_err(|e| format!("git worktree list failed to start: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(if detail.is_empty() {
            "git worktree list failed".to_string()
        } else {
            format!("git worktree list failed: {}", detail)
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_git_worktree_porcelain(&stdout, &root)
}

#[tauri::command]
pub(crate) async fn git_worktree_list(path: String) -> Result<Vec<GitWorktreeEntry>, String> {
    run_git_blocking("git_worktree_list", move || git_worktree_list_blocking(path)).await
}

fn git_worktree_remove_blocking(path: String, worktree_path: String) -> Result<(), String> {
    open_repo(&path)?;
    let list = git_worktree_list_blocking(path.clone())?;
    let target = worktree_path.trim();
    if target.is_empty() {
        return Err("Worktree path is empty".to_string());
    }
    let matched = list
        .iter()
        .find(|e| !e.is_primary && worktree_request_matches_entry(target, &e.path));
    let Some(entry) = matched else {
        return Err("未找到可移除的 worktree，或该路径为主工作区".to_string());
    };

    let worktree_disk_path = entry.path.clone();

    let remove_res = run_git_command(
        &path,
        &["worktree", "remove", "--force", worktree_disk_path.as_str()],
        "Remove worktree",
    );
    if remove_res.is_ok() {
        remove_worktree_directory_if_leftover(&worktree_disk_path, &path)?;
        return Ok(());
    }
    let remove_err = remove_res.unwrap_err();

    let _ = run_git_command(&path, &["worktree", "prune"], "Worktree prune");
    let after = git_worktree_list_blocking(path.clone())?;
    let still_there = after
        .iter()
        .any(|e| !e.is_primary && worktree_request_matches_entry(target, &e.path));
    if !still_there {
        remove_worktree_directory_if_leftover(&worktree_disk_path, &path)?;
        return Ok(());
    }

    Err(remove_err)
}

#[tauri::command]
pub(crate) async fn git_worktree_remove(path: String, worktree_path: String) -> Result<(), String> {
    run_git_blocking("git_worktree_remove", move || {
        git_worktree_remove_blocking(path, worktree_path)
    })
    .await
}

fn git_worktree_add_omc_batch_blocking(
    repo_path: String,
    task_id: String,
    attempt: i64,
) -> Result<GitWorktreeAddOmcBatchResult, String> {
    open_repo(&repo_path)?;
    let top = git_rev_parse_show_toplevel(&repo_path)?;
    let top_path = Path::new(&top);
    let parent = top_path.parent().ok_or_else(|| {
        "仓库根目录无上级路径，无法在其旁创建 wise-worktrees（与 omcAdapter 约定一致）".to_string()
    })?;
    let slug = omc_batch_worktree_slug_hex(&task_id, attempt);
    let branch_name = format!("wise/o/{}", slug);
    let dir_name = slug;
    let wt_parent = parent.join("wise-worktrees");
    fs::create_dir_all(&wt_parent).map_err(|e| format!("创建 wise-worktrees 父目录失败: {}", e))?;
    let wt_path = wt_parent.join(&dir_name);

    let top_canon = fs::canonicalize(top_path).map_err(|e| format!("无效仓库根: {}", e))?;
    if wt_path.starts_with(&top_canon) {
        return Err("内部错误：计算的 worktree 路径落在主仓库目录内，已中止".to_string());
    }

    if wt_path.exists() {
        let wt_arg = wt_path.to_string_lossy().to_string();
        let _ = git_worktree_remove_blocking(top.clone(), wt_arg.clone());
        if wt_path.exists() {
            remove_worktree_directory_if_leftover(&wt_arg, &top)?;
        }
        let _ = run_git_command(&top, &["worktree", "prune"], "Worktree prune");
    }

    let wt_str = wt_path.to_string_lossy().to_string();
    run_git_command(
        &top,
        &[
            "worktree",
            "add",
            wt_str.as_str(),
            "-b",
            branch_name.as_str(),
            "HEAD",
        ],
        "git worktree add (OMC batch)",
    )?;

    let abs = fs::canonicalize(&wt_path).map_err(|e| format!("无法解析 worktree 路径: {}", e))?;
    let abs_str = abs.to_string_lossy().to_string();
    Ok(GitWorktreeAddOmcBatchResult {
        repo_root: top,
        worktree_path: abs_str,
        branch_name,
    })
}

#[tauri::command]
pub(crate) async fn git_worktree_add_omc_batch(
    repo_path: String,
    task_id: String,
    attempt: i64,
) -> Result<GitWorktreeAddOmcBatchResult, String> {
    run_git_blocking("git_worktree_add_omc_batch", move || {
        git_worktree_add_omc_batch_blocking(repo_path, task_id, attempt)
    })
    .await
}

// ── Git Flow Operations ──

/// Git Flow 配置信息
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitFlowInfo {
    main_branch: String,
    develop_branch: Option<String>,
    has_develop: bool,
    current_branch: Option<String>,
    feature_prefix: String,
    release_prefix: String,
    hotfix_prefix: String,
}

/// 检测仓库的 Git Flow 状态（主分支、develop 分支、前缀配置）
fn git_flow_info_blocking(path: String) -> Result<GitFlowInfo, String> {
    let repo = open_repo(&path)?;
    let head = repo.head().ok();
    let current_branch = head
        .as_ref()
        .and_then(|h| {
            if h.is_branch() {
                h.shorthand().map(|s| s.to_string())
            } else {
                None
            }
        });

    // 判断 main 和 develop 分支是否存在
    let has_main = repo.find_branch("main", BranchType::Local).is_ok()
        || repo.find_branch("master", BranchType::Local).is_ok();
    let has_develop = repo.find_branch("develop", BranchType::Local).is_ok();

    // 仅打开一次 git config 读取全部 git flow 前缀配置，若未配置则用默认值
    let cfg = repo.config().ok();
    let feature_prefix = cfg
        .as_ref()
        .and_then(|c| c.get_string("gitflow.prefix.feature").ok())
        .unwrap_or_else(|| "feature/".to_string());
    let release_prefix = cfg
        .as_ref()
        .and_then(|c| c.get_string("gitflow.prefix.release").ok())
        .unwrap_or_else(|| "release/".to_string());
    let hotfix_prefix = cfg
        .as_ref()
        .and_then(|c| c.get_string("gitflow.prefix.hotfix").ok())
        .unwrap_or_else(|| "hotfix/".to_string());

    let main_branch = if has_main {
        // 确定实际 main 分支名
        if repo.find_branch("main", BranchType::Local).is_ok() { "main" } else { "master" }
    } else {
        "main"
    }.to_string();

    Ok(GitFlowInfo {
        main_branch,
        develop_branch: if has_develop { Some("develop".to_string()) } else { None },
        has_develop,
        current_branch,
        feature_prefix,
        release_prefix,
        hotfix_prefix,
    })
}

#[tauri::command]
pub(crate) async fn git_flow_info(path: String) -> Result<GitFlowInfo, String> {
    run_git_blocking("git_flow_info", move || git_flow_info_blocking(path)).await
}

/// 初始化 Git Flow：确保 develop 分支存在，写入 git flow 前缀配置
#[tauri::command]
pub(crate) async fn git_flow_init(path: String) -> Result<String, String> {
    run_git_blocking("git_flow_init", move || {
        let repo = open_repo(&path)?;

        // 确定 main 分支名
        let main_branch = if repo.find_branch("main", BranchType::Local).is_ok() {
            "main"
        } else if repo.find_branch("master", BranchType::Local).is_ok() {
            "master"
        } else {
            return Err("未找到 main/master 分支，请先创建初始分支".to_string());
        };

        // 如果 develop 不存在，从 main 创建
        if repo.find_branch("develop", BranchType::Local).is_err() {
            run_git_command(&path, &["branch", "develop", main_branch], "Git Flow Init (create develop)")?;
        }

        // 写入 git flow 前缀配置（libgit2 config）
        let mut cfg = repo.config().map_err(|e| e.to_string())?;
        let _ = cfg.set_str("gitflow.prefix.feature", "feature/");
        let _ = cfg.set_str("gitflow.prefix.release", "release/");
        let _ = cfg.set_str("gitflow.prefix.hotfix", "hotfix/");
        let _ = cfg.set_str("gitflow.branch.main", main_branch);
        let _ = cfg.set_str("gitflow.branch.develop", "develop");

        // 如果当前不在 develop，切过去
        let head = repo.head().ok();
        let on_main = head.as_ref().and_then(|h| h.shorthand()).map(|s| s.to_lowercase()) == Some(main_branch.to_lowercase());
        if on_main {
            run_git_command(&path, &["checkout", "develop"], "Git Flow Init (checkout develop)")?;
        }

        Ok(format!("Git Flow 初始化完成，main={main_branch}, develop=develop"))
    }).await
}

/// 开始一个 feature：从 develop 创建 feature/<name> 分支并切换过去
#[tauri::command]
pub(crate) async fn git_flow_feature_start(path: String, name: String) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Feature 名称不能为空".to_string());
    }
    if name.contains('/') || name.contains(' ') {
        return Err("Feature 名称不能包含斜杠或空格".to_string());
    }

    run_git_blocking("git_flow_feature_start", move || {
        let branch_name = format!("feature/{}", name);
        let repo = open_repo(&path)?;

        // 确保 develop 存在
        if repo.find_branch("develop", BranchType::Local).is_err() {
            return Err("develop 分支不存在，请先执行 Git Flow 初始化".to_string());
        }

        // 检查 feature 分支是否已存在
        if repo.find_branch(&branch_name, BranchType::Local).is_ok() {
            return Err(format!("Feature 分支已存在: {}", branch_name));
        }

        run_git_command(&path, &["checkout", "-b", &branch_name, "develop", "--no-track"], "Git Flow Feature Start")
    }).await
}

/// 完成一个 feature：切换到 develop → merge feature/<name> → 删除 feature 分支
#[tauri::command]
pub(crate) async fn git_flow_feature_finish(path: String, name: String) -> Result<(), String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("Feature 名称不能为空".to_string());
    }
    let branch_name = format!("feature/{}", name);

    run_git_blocking("git_flow_feature_finish", move || {
        let repo = open_repo(&path)?;

        if repo.find_branch(&branch_name, BranchType::Local).is_err() {
            return Err(format!("Feature 分支不存在: {}", branch_name));
        }

        // 切换到 develop
        run_git_command(&path, &["checkout", "develop"], "Git Flow Feature Finish (checkout develop)")?;

        // 合并 feature 分支
        run_git_command(&path, &["merge", "--no-ff", &branch_name, "-m", format!("Merge feature '{}' into develop", name).as_str()], "Git Flow Feature Finish (merge)")?;

        // 删除 feature 分支
        run_git_command(&path, &["branch", "-d", &branch_name], "Git Flow Feature Finish (delete branch)")?;

        Ok(())
    }).await
}

/// 开始一个 release：从 develop 创建 release/<version> 分支并切换过去
#[tauri::command]
pub(crate) async fn git_flow_release_start(path: String, version: String) -> Result<(), String> {
    let version = version.trim().to_string();
    if version.is_empty() {
        return Err("Release 版本号不能为空".to_string());
    }
    if version.contains(' ') {
        return Err("版本号不能包含空格".to_string());
    }
    let branch_name = format!("release/{}", version);

    run_git_blocking("git_flow_release_start", move || {
        let repo = open_repo(&path)?;

        if repo.find_branch("develop", BranchType::Local).is_err() {
            return Err("develop 分支不存在，请先执行 Git Flow 初始化".to_string());
        }
        if repo.find_branch(&branch_name, BranchType::Local).is_ok() {
            return Err(format!("Release 分支已存在: {}", branch_name));
        }

        run_git_command(&path, &["checkout", "-b", &branch_name, "develop", "--no-track"], "Git Flow Release Start")
    }).await
}

/// 完成一个 release：合并到 main 和 develop，打标签，删除 release 分支
#[tauri::command]
pub(crate) async fn git_flow_release_finish(path: String, version: String) -> Result<(), String> {
    let version = version.trim().to_string();
    if version.is_empty() {
        return Err("Release 版本号不能为空".to_string());
    }
    let branch_name = format!("release/{}", version);

    run_git_blocking("git_flow_release_finish", move || {
        let repo = open_repo(&path)?;

        if repo.find_branch(&branch_name, BranchType::Local).is_err() {
            return Err(format!("Release 分支不存在: {}", branch_name));
        }

        // 确定 main 分支名
        let main_branch = if repo.find_branch("main", BranchType::Local).is_ok() {
            "main"
        } else if repo.find_branch("master", BranchType::Local).is_ok() {
            "master"
        } else {
            return Err("未找到 main/master 分支".to_string());
        };

        // 1. 切换到 main，合并 release
        run_git_command(&path, &["checkout", main_branch], "Git Flow Release Finish (checkout main)")?;
        run_git_command(&path, &["merge", "--no-ff", &branch_name, "-m", format!("Merge release '{}' into {}", version, main_branch).as_str()], "Git Flow Release Finish (merge main)")?;

        // 2. 打标签
        let tag_name = format!("v{}", version);
        run_git_command(&path, &["tag", "-a", &tag_name, "-m", format!("Release {}", version).as_str()], "Git Flow Release Finish (tag)")?;

        // 3. 切换到 develop，合并 release
        run_git_command(&path, &["checkout", "develop"], "Git Flow Release Finish (checkout develop)")?;
        run_git_command(&path, &["merge", "--no-ff", &branch_name, "-m", format!("Merge release '{}' into develop", version).as_str()], "Git Flow Release Finish (merge develop)")?;

        // 4. 删除 release 分支
        run_git_command(&path, &["branch", "-d", &branch_name], "Git Flow Release Finish (delete branch)")?;

        Ok(())
    }).await
}

/// 开始一个 hotfix：从 main 创建 hotfix/<version> 分支并切换过去
#[tauri::command]
pub(crate) async fn git_flow_hotfix_start(path: String, version: String) -> Result<(), String> {
    let version = version.trim().to_string();
    if version.is_empty() {
        return Err("Hotfix 版本号不能为空".to_string());
    }
    if version.contains(' ') {
        return Err("版本号不能包含空格".to_string());
    }
    let branch_name = format!("hotfix/{}", version);

    run_git_blocking("git_flow_hotfix_start", move || {
        let repo = open_repo(&path)?;

        // 确定 main 分支名
        let main_branch = if repo.find_branch("main", BranchType::Local).is_ok() {
            "main"
        } else if repo.find_branch("master", BranchType::Local).is_ok() {
            "master"
        } else {
            return Err("未找到 main/master 分支".to_string());
        };

        if repo.find_branch(&branch_name, BranchType::Local).is_ok() {
            return Err(format!("Hotfix 分支已存在: {}", branch_name));
        }

        run_git_command(&path, &["checkout", "-b", &branch_name, main_branch, "--no-track"], "Git Flow Hotfix Start")
    }).await
}

/// 完成一个 hotfix：合并到 main 和 develop，打标签，删除 hotfix 分支
#[tauri::command]
pub(crate) async fn git_flow_hotfix_finish(path: String, version: String) -> Result<(), String> {
    let version = version.trim().to_string();
    if version.is_empty() {
        return Err("Hotfix 版本号不能为空".to_string());
    }
    let branch_name = format!("hotfix/{}", version);

    run_git_blocking("git_flow_hotfix_finish", move || {
        let repo = open_repo(&path)?;

        if repo.find_branch(&branch_name, BranchType::Local).is_err() {
            return Err(format!("Hotfix 分支不存在: {}", branch_name));
        }

        // 确定 main 分支名
        let main_branch = if repo.find_branch("main", BranchType::Local).is_ok() {
            "main"
        } else if repo.find_branch("master", BranchType::Local).is_ok() {
            "master"
        } else {
            return Err("未找到 main/master 分支".to_string());
        };

        // 1. 切换到 main，合并 hotfix
        run_git_command(&path, &["checkout", main_branch], "Git Flow Hotfix Finish (checkout main)")?;
        run_git_command(&path, &["merge", "--no-ff", &branch_name, "-m", format!("Merge hotfix '{}' into {}", version, main_branch).as_str()], "Git Flow Hotfix Finish (merge main)")?;

        // 2. 打标签
        let tag_name = format!("v{}", version);
        run_git_command(&path, &["tag", "-a", &tag_name, "-m", format!("Hotfix {}", version).as_str()], "Git Flow Hotfix Finish (tag)")?;

        // 3. 切换到 develop，合并 hotfix
        run_git_command(&path, &["checkout", "develop"], "Git Flow Hotfix Finish (checkout develop)")?;
        run_git_command(&path, &["merge", "--no-ff", &branch_name, "-m", format!("Merge hotfix '{}' into develop", version).as_str()], "Git Flow Hotfix Finish (merge develop)")?;

        // 4. 删除 hotfix 分支
        run_git_command(&path, &["branch", "-d", &branch_name], "Git Flow Hotfix Finish (delete branch)")?;

        Ok(())
    }).await
}

fn derive_folder_name_from_git_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return "repository".to_string();
    }
    let without_git = trimmed
        .strip_suffix(".git")
        .or_else(|| trimmed.strip_suffix(".GIT"))
        .unwrap_or(trimmed);
    let last = without_git
        .rsplit(&['/', ':'][..])
        .find(|s| !s.is_empty())
        .unwrap_or("repository");
    if last.is_empty() {
        "repository".to_string()
    } else {
        last.to_string()
    }
}

/// 在父目录下创建空文件夹，供后续 `git_init` 使用（放到阻塞线程池，避免同步文件系统调用占用主 IPC 线程）。
#[tauri::command]
pub(crate) async fn prepare_empty_repository_dir(
    parent_path: String,
    folder_name: String,
) -> Result<String, String> {
    run_git_blocking("prepare_empty_repository_dir", move || {
        let parent = canonicalize_existing_dir(&parent_path)?;
        let folder = validate_repository_folder_name(&folder_name)?;
        let dest: PathBuf = parent.join(&folder);
        if dest.exists() {
            return Err(format!("目标目录已存在: {}", dest.display()));
        }
        fs::create_dir_all(&dest).map_err(|e| format!("创建目录失败: {e}"))?;
        let canon = dest
            .canonicalize()
            .map_err(|e| format!("无法解析新建目录: {e}"))?;
        Ok(canon.to_string_lossy().to_string())
    })
    .await
}

fn git_clone_repository_blocking(
    parent_path: String,
    url: String,
    folder_name: Option<String>,
) -> Result<String, String> {
    let parent = canonicalize_existing_dir(&parent_path)?;
    let url_trim = url.trim();
    if url_trim.is_empty() {
        return Err("Git 地址不能为空".to_string());
    }
    let folder = match folder_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(name) => validate_repository_folder_name(name)?,
        None => validate_repository_folder_name(&derive_folder_name_from_git_url(url_trim))?,
    };
    let dest = parent.join(&folder);
    if dest.exists() {
        return Err(format!("目标目录已存在: {}", dest.display()));
    }
    let output = Command::new("git")
        .current_dir(&parent)
        .args(["clone", url_trim, folder.as_str()])
        .output()
        .map_err(|e| format!("git clone 启动失败: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(if detail.is_empty() {
            format!("git clone 失败 (exit {})", output.status)
        } else {
            format!("git clone 失败: {detail}")
        });
    }
    canonicalize_existing_dir(&dest.to_string_lossy())
        .map(|p| p.to_string_lossy().to_string())
}

/// 在父目录下执行 `git clone`，返回克隆后的仓库绝对路径（阻塞任务在后台线程执行）。
#[tauri::command]
pub async fn git_clone_repository(
    parent_path: String,
    url: String,
    folder_name: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || git_clone_repository_blocking(parent_path, url, folder_name))
        .await
        .map_err(|e| format!("git clone 任务异常: {e}"))?
}

#[cfg(test)]
mod git_push_tests {
    use super::*;

    #[test]
    fn git_cli_output_indicates_failure_detects_rejected() {
        assert!(git_cli_output_indicates_failure(
            "To github.com:org/repo.git\n ! [rejected] main -> main (fetch first)\n"
        ));
        assert!(!git_cli_output_indicates_failure(
            "Everything up-to-date\n"
        ));
    }

    #[test]
    fn parse_remote_tracking_ref_supports_slashed_branch() {
        assert_eq!(
            parse_remote_tracking_ref("refs/remotes/origin/feature/foo"),
            Some(("origin".to_string(), "feature/foo".to_string()))
        );
    }

    #[test]
    fn build_push_git_args_uses_head_refspec_when_upstream_name_differs() {
        let tracking = (
            "origin".to_string(),
            "sprint_gd-h5_S090011666170_20260520".to_string(),
        );
        assert_eq!(
            build_push_git_args(true, "main", Some(&tracking)),
            vec![
                "push".to_string(),
                "origin".to_string(),
                "HEAD:sprint_gd-h5_S090011666170_20260520".to_string(),
            ]
        );
    }

    #[test]
    fn build_push_git_args_plain_push_when_names_match() {
        let tracking = ("origin".to_string(), "main".to_string());
        assert_eq!(
            build_push_git_args(true, "main", Some(&tracking)),
            vec!["push".to_string()]
        );
    }

    #[test]
    fn build_push_git_args_sets_upstream_when_missing() {
        assert_eq!(
            build_push_git_args(false, "feature/foo", None),
            vec![
                "push".to_string(),
                "-u".to_string(),
                "origin".to_string(),
                "feature/foo".to_string(),
            ]
        );
    }
}

#[cfg(test)]
mod git_create_branch_tests {
    use super::*;

    #[test]
    fn build_create_branch_puts_no_track_before_dash_b() {
        assert_eq!(
            build_create_branch_git_args("develop", Some("origin/main"), true, true),
            vec!["checkout", "--no-track", "-b", "develop", "origin/main"]
        );
    }

    #[test]
    fn build_create_branch_without_checkout() {
        assert_eq!(
            build_create_branch_git_args("develop", Some("origin/main"), false, true),
            vec!["branch", "--no-track", "develop", "origin/main"]
        );
    }

    #[test]
    fn build_create_branch_allows_tracking() {
        assert_eq!(
            build_create_branch_git_args("feature", Some("origin/feature"), true, false),
            vec!["checkout", "-b", "feature", "origin/feature"]
        );
    }
}

#[cfg(test)]
mod git_push_tag_tests {
    use super::*;
    use git2::Repository;
    use std::process::Command;
    use tempfile::tempdir;

    fn run_git(dir: &std::path::Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .status()
            .expect("git command should run");
        assert!(status.success(), "git {:?} failed in {:?}", args, dir);
    }

    /// 建立一个本地 bare 远端 + 普通 work 仓库，并把 HEAD 推到 bare，建立 origin/main。
    fn setup_with_bare_remote() -> (tempfile::TempDir, tempfile::TempDir) {
        let work = tempdir().unwrap();
        let bare = tempdir().unwrap();
        let work_path = work.path().to_path_buf();
        let bare_path = bare.path().to_path_buf();

        Repository::init_bare(&bare_path).unwrap();
        let repo = Repository::init(&work_path).unwrap();

        run_git(&work_path, &["config", "user.email", "t@t.com"]);
        run_git(&work_path, &["config", "user.name", "T"]);
        run_git(&work_path, &["config", "commit.gpgsign", "false"]);
        run_git(&work_path, &["commit", "--allow-empty", "-m", "init"]);

        run_git(
            &work_path,
            &["remote", "add", "origin", bare_path.to_str().unwrap()],
        );
        // HEAD 指向 main，先推送建好 main
        run_git(
            &work_path,
            &["push", "-u", "origin", "HEAD:refs/heads/main"],
        );

        drop(repo);
        (work, bare)
    }

    #[test]
    fn push_tag_success_to_bare_remote() {
        let (work, _bare) = setup_with_bare_remote();
        let work_path = work.path().to_path_buf();

        // 本地创建 tag
        run_git(&work_path, &["tag", "v1.0.0"]);

        // 调用被测函数
        git_push_tag_blocking(
            work_path.to_string_lossy().to_string(),
            "v1.0.0".to_string(),
            Some("origin".to_string()),
            false,
        )
        .expect("push tag should succeed");

        // 远端应存在该 tag
        let output = Command::new("git")
            .arg("-C")
            .arg(&work_path)
            .args(["ls-remote", "--tags", "origin", "refs/tags/v1.0.0"])
            .output()
            .expect("ls-remote should run");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("refs/tags/v1.0.0"),
            "expected remote tag, got: {}",
            stdout
        );
    }

    #[test]
    fn push_tag_fails_when_remote_missing() {
        let work = tempdir().unwrap();
        let work_path = work.path().to_path_buf();
        Repository::init(&work_path).unwrap();
        run_git(&work_path, &["config", "user.email", "t@t.com"]);
        run_git(&work_path, &["config", "user.name", "T"]);
        run_git(&work_path, &["commit", "--allow-empty", "-m", "init"]);
        run_git(&work_path, &["tag", "v0.1.0"]);

        let err = git_push_tag_blocking(
            work_path.to_string_lossy().to_string(),
            "v0.1.0".to_string(),
            Some("origin".to_string()),
            false,
        )
        .unwrap_err();
        assert!(
            err.contains("未找到远程"),
            "expected remote-not-found error, got: {}",
            err
        );
    }

    #[test]
    fn push_tag_fails_when_tag_not_local() {
        let (work, _bare) = setup_with_bare_remote();
        let work_path = work.path().to_path_buf();

        let err = git_push_tag_blocking(
            work_path.to_string_lossy().to_string(),
            "v9.9.9".to_string(),
            Some("origin".to_string()),
            false,
        )
        .unwrap_err();
        assert!(
            err.contains("本地不存在标签"),
            "expected missing-local error, got: {}",
            err
        );
    }

    #[test]
    fn push_tag_rejects_empty_name() {
        let (work, _bare) = setup_with_bare_remote();
        let work_path = work.path().to_path_buf();

        let err = git_push_tag_blocking(
            work_path.to_string_lossy().to_string(),
            "  ".to_string(),
            None,
            false,
        )
        .unwrap_err();
        assert!(
            err.contains("标签名不能为空"),
            "expected empty-name error, got: {}",
            err
        );
    }

    #[test]
    fn push_tag_rejects_space_in_name() {
        let (work, _bare) = setup_with_bare_remote();
        let work_path = work.path().to_path_buf();

        let err = git_push_tag_blocking(
            work_path.to_string_lossy().to_string(),
            "bad name".to_string(),
            None,
            false,
        )
        .unwrap_err();
        assert!(
            err.contains("标签名不能包含空格"),
            "expected space-in-name error, got: {}",
            err
        );
    }
}

#[cfg(test)]
mod git_status_line_totals_tests {
    use super::*;
    use git2::{Repository, Signature};
    use std::fs;
    use std::process::Command;
    use tempfile::tempdir;

    fn write_and_commit(repo: &Repository, rel_path: &str, content: &str) {
        let workdir = repo.workdir().expect("workdir");
        let full = workdir.join(rel_path);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("mkdir");
        }
        fs::write(&full, content).expect("write");
        let mut index = repo.index().expect("index");
        index
            .add_path(Path::new(rel_path))
            .expect("index add");
        index.write().expect("index write");
        let tree_id = index.write_tree().expect("tree");
        let tree = repo.find_tree(tree_id).expect("find tree");
        let sig = Signature::now("wise", "wise@test").expect("sig");
        let parent = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
        if let Some(parent) = parent {
            repo.commit(
                Some("HEAD"),
                &sig,
                &sig,
                "commit",
                &tree,
                &[&parent],
            )
            .expect("commit");
        } else {
            repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
                .expect("initial commit");
        }
    }

    #[tokio::test]
    async fn git_status_summary_includes_pure_untracked_line_counts() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().to_string_lossy().to_string();
        let repo = Repository::init(dir.path()).expect("init");
        write_and_commit(&repo, "tracked.txt", "line1\nline2\n");
        drop(repo);

        let tracked_path = dir.path().join("tracked.txt");
        fs::write(&tracked_path, "line1\nline2\nline3-staged\n").expect("write tracked");
        Command::new("git")
            .args(["add", "tracked.txt"])
            .current_dir(dir.path())
            .output()
            .expect("git add");

        fs::write(dir.path().join("new.txt"), "a\nb\nc\n").expect("write untracked");

        let status = git_status(path.clone()).await.expect("git_status");
        let summary = git_status_summary(path).await.expect("git_status_summary");

        assert_eq!(
            summary.additions, status.additions,
            "summary should match full status additions (incl. untracked)"
        );
        assert_eq!(
            summary.deletions, status.deletions,
            "summary should match full status deletions"
        );
        assert!(
            status.additions >= 4,
            "expected staged + untracked additions, got {}",
            status.additions
        );
        let untracked = status
            .unstaged
            .iter()
            .find(|f| f.path == "new.txt")
            .expect("untracked file in unstaged list");
        assert_eq!(untracked.additions, 3, "new.txt line count");
    }

    #[tokio::test]
    async fn git_workspaces_dirty_status_reports_clean_dirty_mixed_and_non_git_repos() {
        let clean_dir = tempdir().expect("clean tempdir");
        let clean_path = clean_dir.path().to_string_lossy().to_string();
        let clean_repo = Repository::init(clean_dir.path()).expect("init clean repo");
        write_and_commit(&clean_repo, "README.md", "clean\n");
        drop(clean_repo);

        let dirty_dir = tempdir().expect("dirty tempdir");
        let dirty_path = dirty_dir.path().to_string_lossy().to_string();
        let dirty_repo = Repository::init(dirty_dir.path()).expect("init dirty repo");
        write_and_commit(&dirty_repo, "tracked.txt", "line1\n");
        drop(dirty_repo);

        // MM: staged modification + further working-tree modification (counts once in changed, once in staged, once in unstaged)
        let tracked = dirty_dir.path().join("tracked.txt");
        fs::write(&tracked, "line1\nline2\n").expect("write staged change");
        Command::new("git")
            .args(["add", "tracked.txt"])
            .current_dir(dirty_dir.path())
            .output()
            .expect("git add tracked");
        fs::write(&tracked, "line1\nline2\nline3\n").expect("write wt change");

        // Pure staged new file
        let staged_new = dirty_dir.path().join("staged_new.txt");
        fs::write(&staged_new, "new\n").expect("write staged_new");
        Command::new("git")
            .args(["add", "staged_new.txt"])
            .current_dir(dirty_dir.path())
            .output()
            .expect("git add staged_new");

        // Untracked file
        fs::write(dirty_dir.path().join("untracked.txt"), "u\n").expect("write untracked");

        let plain_dir = tempdir().expect("plain tempdir");
        let plain_path = plain_dir.path().to_string_lossy().to_string();

        let missing_path = plain_dir
            .path()
            .join("does-not-exist")
            .to_string_lossy()
            .to_string();

        let results = git_workspaces_dirty_status(vec![
            clean_path.clone(),
            dirty_path.clone(),
            dirty_path.clone(), // duplicate should be deduplicated
            plain_path.clone(),
            missing_path.clone(),
            "   ".to_string(),
        ])
        .await
        .expect("git_workspaces_dirty_status");

        assert_eq!(results.len(), 4);

        let clean = results.iter().find(|r| r.path == clean_path).expect("clean");
        assert!(clean.is_git_repo);
        assert_eq!(clean.changed_count, 0);
        assert_eq!(clean.staged_count, 0);
        assert_eq!(clean.unstaged_count, 0);

        let dirty = results.iter().find(|r| r.path == dirty_path).expect("dirty");
        assert!(dirty.is_git_repo);
        assert_eq!(dirty.changed_count, 3);
        assert_eq!(dirty.staged_count, 2);
        assert_eq!(dirty.unstaged_count, 2);

        let plain = results.iter().find(|r| r.path == plain_path).expect("plain");
        assert!(!plain.is_git_repo);
        assert_eq!(plain.changed_count, 0);
        assert_eq!(plain.staged_count, 0);
        assert_eq!(plain.unstaged_count, 0);

        let missing = results
            .iter()
            .find(|r| r.path == missing_path)
            .expect("missing");
        assert!(!missing.is_git_repo);
        assert_eq!(missing.changed_count, 0);
        assert_eq!(missing.staged_count, 0);
        assert_eq!(missing.unstaged_count, 0);
    }

    /// 当前目录不是仓库根（仓库内子目录）时，应沿父目录向上找到仓库并返回其 git 信息。
    #[tokio::test]
    async fn git_status_discovers_repository_from_subdirectory() {
        let dir = tempdir().expect("tempdir");
        let repo = Repository::init(dir.path()).expect("init");
        write_and_commit(&repo, "tracked.txt", "line1\n");
        drop(repo);

        let sub = dir.path().join("nested/deeper");
        fs::create_dir_all(&sub).expect("mkdir");
        let sub_path = sub.to_string_lossy().to_string();

        // 子目录下修改仓库根的文件：状态路径应以仓库根为基准返回
        fs::write(dir.path().join("tracked.txt"), "line1\nline2\n").expect("write");

        let status = git_status(sub_path.clone())
            .await
            .expect("git_status from subdir should walk up to repo root");
        let modified = status
            .unstaged
            .iter()
            .find(|f| f.path == "tracked.txt")
            .expect("tracked.txt should appear in status from subdir");
        assert_eq!(modified.additions, 1, "one added line");

        assert!(
            get_git_branch(&sub_path).is_some(),
            "branch should be found from subdir"
        );

        let expected_root = dir.path().canonicalize().expect("canonicalize root");
        assert_eq!(
            resolve_repository_root(&sub_path),
            expected_root,
            "should resolve upward to repo root"
        );

        // 从子目录以仓库根相对路径暂存也应成功
        git_stage(sub_path, "tracked.txt".to_string())
            .await
            .expect("stage from subdir");
        let staged = git_status(dir.path().to_string_lossy().to_string())
            .await
            .expect("git_status at root");
        assert!(
            staged.staged.iter().any(|f| f.path == "tracked.txt"),
            "tracked.txt should be staged"
        );
    }

    /// 复现 1000+ untracked 文件时 per-file 行数全 0 的回归。
    /// 之前的实现用 libgit2 diff.foreach，能正确对每个 untracked 文件调
    /// `count_file_lines_for_untracked`；新实现改用 `git --numstat` 时，map
    /// 对 untracked 始终 miss，回退到 per-file `fs::read_to_string` —— 这一步
    /// 在大量文件下应正常返回行数；若这里失败，说明 per-file 行数通道有 bug。
    #[tokio::test]
    async fn git_status_reports_untracked_line_counts_for_many_files() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().to_string_lossy().to_string();
        let repo = Repository::init(dir.path()).expect("init");
        write_and_commit(&repo, "tracked.txt", "init\n");
        drop(repo);

        // 模拟用户场景：一次性产生 1100 全新未跟踪文件
        for i in 0..1100 {
            let rel = format!("src/dir{i}/file{i}.txt");
            let full = dir.path().join(&rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).expect("mkdir");
            }
            fs::write(&full, format!("line-{i}-1\nline-{i}-2\nline-{i}-3\n")).expect("write");
        }

        let status = git_status(path).await.expect("git_status");
        assert_eq!(
            status.unstaged.len(),
            1100,
            "expected 1100 untracked files, got {}",
            status.unstaged.len()
        );
        let nonzero = status
            .unstaged
            .iter()
            .filter(|f| f.additions > 0)
            .count();
        assert_eq!(
            nonzero, 1100,
            "expected all untracked files to have non-zero line counts, got {nonzero}/1100"
        );
        // 合计应等于 sum(per-file)
        let sum: usize = status.unstaged.iter().map(|f| f.additions).sum();
        assert_eq!(
            status.additions, sum,
            "total additions ({}) must equal sum of per-file additions ({})",
            status.additions, sum
        );
    }

    /// 复现 binary / 非 UTF-8 untracked 文件不该把行数归零：之前用
    /// `fs::read_to_string` 一旦遇到无效 UTF-8 就回 (0, 0)，导致 per-file 全 0。
    /// 新实现走 memchr 字节扫描，应能正确数到换行数。
    #[tokio::test]
    async fn git_status_counts_lines_for_binary_untracked_files() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().to_string_lossy().to_string();
        let repo = Repository::init(dir.path()).expect("init");
        write_and_commit(&repo, "tracked.txt", "init\n");
        drop(repo);

        // 模拟图片 / 资源类文件：含 0xFF 0xFE 等非 UTF-8 字节，但有多次换行
        let binary_path = dir.path().join("image.bin");
        let binary_content: Vec<u8> = vec![
            0xFF, 0xD8, 0xFF, 0xE0, b'\n', // 4 bytes + newline
            0x00, 0x01, 0x02, b'\n', b'\n', // 3 bytes + 2 newlines
            0xCA, 0xFE, 0xBA, 0xBE, b'\n', // 4 bytes + newline
        ];
        fs::write(&binary_path, &binary_content).expect("write binary");

        // 一行无末尾换行的短文本
        fs::write(dir.path().join("no-trailing-newline.txt"), "single-line").expect("write");
        // 空文件
        fs::write(dir.path().join("empty.txt"), "").expect("write empty");

        let status = git_status(path).await.expect("git_status");
        assert_eq!(status.unstaged.len(), 3, "expected 3 untracked files");

        let by_path: std::collections::HashMap<_, _> = status
            .unstaged
            .iter()
            .map(|f| (f.path.as_str(), f))
            .collect();

        let bin = by_path.get("image.bin").expect("image.bin present");
        // 4 newlines (last byte is '\n'), 跟 str::lines().count() 行为一致 => 4 lines
        assert_eq!(
            bin.additions, 4,
            "binary file should count newlines, got {}",
            bin.additions
        );

        let no_trail = by_path
            .get("no-trailing-newline.txt")
            .expect("no-trailing-newline.txt present");
        assert_eq!(no_trail.additions, 1, "single line no newline should be 1");

        let empty = by_path.get("empty.txt").expect("empty.txt present");
        assert_eq!(empty.additions, 0, "empty file should be 0 lines");

        // 合计应等于 sum
        let sum: usize = status.unstaged.iter().map(|f| f.additions).sum();
        assert_eq!(
            status.additions, sum,
            "total additions ({}) must equal sum of per-file additions ({})",
            status.additions, sum
        );
    }
}

#[cfg(test)]
mod git_merge_tests {
    use super::*;
    use tempfile::{tempdir, TempDir};

    fn git(dir: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            git_cli_combined_output(&output.stdout, &output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn setup() -> TempDir {
        let dir = tempdir().unwrap();
        let mut options = git2::RepositoryInitOptions::new();
        options.initial_head("main");
        Repository::init_opts(dir.path(), &options).unwrap();
        git(dir.path(), &["config", "user.name", "Wise Test"]);
        git(dir.path(), &["config", "user.email", "wise@test"]);
        git(dir.path(), &["config", "commit.gpgsign", "false"]);
        git(dir.path(), &["config", "core.hooksPath", ".no-hooks"]);
        git(dir.path(), &["config", "merge.ff", "true"]);
        commit_file(dir.path(), "shared.txt", "base\n");
        dir
    }

    fn commit_file(dir: &Path, file: &str, content: &str) -> String {
        fs::write(dir.join(file), content).unwrap();
        git(dir, &["add", file]);
        git(dir, &["commit", "-m", file]);
        git(dir, &["rev-parse", "HEAD"])
    }

    #[test]
    fn reviewed_index_tree_is_checked_before_creating_a_commit() {
        let dir = setup();
        let path = dir.path().to_string_lossy().to_string();
        let head = git(dir.path(), &["rev-parse", "HEAD"]);
        fs::write(dir.path().join("shared.txt"), "reviewed\n").unwrap();
        git(dir.path(), &["add", "shared.txt"]);
        let reviewed_tree = git(dir.path(), &["write-tree"]);
        fs::write(dir.path().join("shared.txt"), "changed after review\n").unwrap();
        git(dir.path(), &["add", "shared.txt"]);
        assert!(git_commit_with_review_blocking(path.clone(), "must stop".into(), Some(&reviewed_tree)).is_err());
        assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), head);
        let latest_tree = git(dir.path(), &["write-tree"]);
        let committed = git_commit_with_review_blocking(path, "reviewed".into(), Some(&latest_tree)).unwrap();
        assert_ne!(committed, head);
        assert_eq!(git(dir.path(), &["rev-parse", "HEAD^{tree}"]), latest_tree);
    }

    #[test]
    fn fast_forward_keeps_current_branch_and_unrelated_local_changes() {
        let dir = setup();
        let path = dir.path().to_string_lossy().to_string();
        git(dir.path(), &["checkout", "-b", "feature"]);
        let target = commit_file(dir.path(), "feature.txt", "feature\n");
        git(dir.path(), &["checkout", "main"]);
        fs::write(dir.path().join("shared.txt"), "local edit\n").unwrap();
        git_merge_blocking(path.clone(), target.clone()).unwrap();
        assert_eq!(git(dir.path(), &["branch", "--show-current"]), "main");
        assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), target);
        assert_eq!(
            fs::read_to_string(dir.path().join("shared.txt")).unwrap(),
            "local edit\n"
        );
        git_merge_blocking(path, target).unwrap(); // 重复合并已包含的历史是无操作。
    }

    #[cfg(unix)]
    #[test]
    fn large_fast_forward_preserves_contents_and_runs_post_merge_hook() {
        use std::os::unix::fs::PermissionsExt;
        let dir = setup();
        let path = dir.path().to_string_lossy().to_string();
        git(dir.path(), &["checkout", "-b", "feature"]);
        let content = "large change\n".repeat(4000);
        for index in 0..256 {
            fs::write(dir.path().join(format!("file-{index:03}.txt")), &content).unwrap();
        }
        git(dir.path(), &["add", "."]);
        git(dir.path(), &["commit", "-m", "large change"]);
        let target = git(dir.path(), &["rev-parse", "HEAD"]);
        git(dir.path(), &["checkout", "main"]);
        let hooks = dir.path().join(".no-hooks");
        fs::create_dir(&hooks).unwrap();
        let hook = hooks.join("post-merge");
        fs::write(&hook, "#!/bin/sh\nprintf 'ran' > .git/post-merge-result\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();

        git_merge_blocking(path, target.clone()).unwrap();
        assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), target);
        assert_eq!(git(dir.path(), &["branch", "--show-current"]), "main");
        for index in 0..256 {
            assert_eq!(
                fs::read_to_string(dir.path().join(format!("file-{index:03}.txt"))).unwrap(),
                content
            );
        }
        assert_eq!(fs::read_to_string(dir.path().join(".git/post-merge-result")).unwrap(), "ran");
    }

    #[test]
    fn diverged_histories_create_a_merge_commit() {
        let dir = setup();
        let path = dir.path().to_string_lossy().to_string();
        git(dir.path(), &["checkout", "-b", "feature"]);
        let feature = commit_file(dir.path(), "feature.txt", "feature\n");
        git(dir.path(), &["checkout", "main"]);
        let main = commit_file(dir.path(), "main.txt", "main\n");
        git_merge_blocking(path, feature.clone()).unwrap();
        let repo = Repository::open(dir.path()).unwrap();
        let merged = repo.head().unwrap().peel_to_commit().unwrap();
        assert_eq!(merged.parent_count(), 2);
        assert_eq!(merged.parent_id(0).unwrap().to_string(), main);
        assert_eq!(merged.parent_id(1).unwrap().to_string(), feature);
        assert_eq!(git(dir.path(), &["branch", "--show-current"]), "main");
        assert!(dir.path().join("feature.txt").exists());
    }

    #[tokio::test]
    async fn conflicts_are_visible_and_resolved_commit_preserves_both_parents() {
        let dir = setup();
        let path = dir.path().to_string_lossy().to_string();
        git(dir.path(), &["checkout", "-b", "feature"]);
        let feature = commit_file(dir.path(), "shared.txt", "feature version\n");
        git(dir.path(), &["checkout", "main"]);
        let main = commit_file(dir.path(), "shared.txt", "main version\n");
        let error = git_merge_blocking(path.clone(), feature.clone()).unwrap_err();
        assert!(error.contains("合并产生冲突"), "{error}");
        let status = git_status(path.clone()).await.unwrap();
        assert!(status
            .unstaged
            .iter()
            .any(|file| file.path == "shared.txt" && file.status == "U"));
        assert_eq!(
            git_status_summary(path.clone())
                .await
                .unwrap()
                .unstaged_count,
            1
        );
        assert!(git_merge_blocking(path.clone(), feature.clone())
            .unwrap_err()
            .contains("尚未完成"));
        assert!(git_commit_blocking(path.clone(), "unresolved".into()).is_err());
        fs::write(dir.path().join("shared.txt"), "resolved\n").unwrap();
        git_stage_paths_inner(&path, &["shared.txt"]).unwrap();
        let merged_sha = git_commit_blocking(path, "resolve merge".into()).unwrap();
        let repo = Repository::open(dir.path()).unwrap();
        let merged = repo.head().unwrap().peel_to_commit().unwrap();
        assert_eq!(merged.id().to_string(), merged_sha);
        assert_eq!(merged.parent_count(), 2);
        assert_eq!(merged.parent_id(0).unwrap().to_string(), main);
        assert_eq!(merged.parent_id(1).unwrap().to_string(), feature);
        assert_eq!(repo.state(), git2::RepositoryState::Clean);
    }

    #[test]
    fn invalid_target_and_detached_head_are_rejected_without_mutation() {
        let dir = setup();
        let path = dir.path().to_string_lossy().to_string();
        let before = git(dir.path(), &["rev-parse", "HEAD"]);
        for target in ["", "missing-commit", "--abort"] {
            assert!(git_merge_blocking(path.clone(), target.into()).is_err());
        }
        assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), before);
        git(dir.path(), &["checkout", "--detach", "HEAD"]);
        assert!(git_merge_blocking(path, before)
            .unwrap_err()
            .contains("分离 HEAD"));
    }

    #[test]
    fn overlapping_local_changes_are_preserved_when_merge_is_refused() {
        let dir = setup();
        let path = dir.path().to_string_lossy().to_string();
        let before = git(dir.path(), &["rev-parse", "HEAD"]);
        git(dir.path(), &["checkout", "-b", "feature"]);
        let target = commit_file(dir.path(), "shared.txt", "feature version\n");
        git(dir.path(), &["checkout", "main"]);
        fs::write(dir.path().join("shared.txt"), "local edit\n").unwrap();
        assert!(git_merge_blocking(path, target).is_err());
        assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), before);
        assert_eq!(
            fs::read_to_string(dir.path().join("shared.txt")).unwrap(),
            "local edit\n"
        );
    }
}

#[cfg(test)]
mod repository_acquire_tests {
    use super::*;

    #[test]
    fn derive_folder_name_from_urls() {
        assert_eq!(
            derive_folder_name_from_git_url("https://github.com/org/wise.git"),
            "wise"
        );
        assert_eq!(
            derive_folder_name_from_git_url("git@github.com:org/wise.git"),
            "wise"
        );
    }
}

#[cfg(test)]
mod branch_compare_tests {
    use super::*;
    use std::fs;
    use std::path::Path;

    fn run_git_test(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git command");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn compare_branches_supports_three_dot_and_two_dot_and_renames() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let path_str = root.to_string_lossy().to_string();

        run_git_test(root, &["init", "-b", "main"]);
        run_git_test(root, &["config", "user.name", "Test"]);
        run_git_test(root, &["config", "user.email", "test@example.com"]);

        fs::write(root.join("common.txt"), "line1\nline2\n").unwrap();
        fs::write(root.join("to_rename.txt"), "alpha\nbeta\ngamma\n").unwrap();
        run_git_test(root, &["add", "."]);
        run_git_test(root, &["commit", "-m", "initial"]);

        // Create feature branch and make changes + rename
        run_git_test(root, &["checkout", "-b", "feature/diff"]);
        fs::write(root.join("common.txt"), "line1\nline2-edited\nline3\n").unwrap();
        fs::write(root.join("added.txt"), "hello\nworld\n").unwrap();
        fs::rename(root.join("to_rename.txt"), root.join("renamed.txt")).unwrap();
        run_git_test(root, &["add", "."]);
        run_git_test(root, &["commit", "-m", "feature changes"]);

        // Advance main independently so main and feature diverge
        run_git_test(root, &["checkout", "main"]);
        fs::write(root.join("main_only.txt"), "only on main\n").unwrap();
        run_git_test(root, &["add", "."]);
        run_git_test(root, &["commit", "-m", "main advances"]);

        // Three-dot (PR diff): should ONLY include feature/diff's changes, NOT main_only.txt
        let three_dot = git_compare_branches_blocking(
            path_str.clone(),
            "main".to_string(),
            "feature/diff".to_string(),
            Some("three-dot".to_string()),
        )
        .expect("three-dot compare");

        assert_eq!(three_dot.mode, "three-dot");
        assert_eq!(three_dot.ahead_count, 1);
        assert_eq!(three_dot.behind_count, 1);
        assert!(three_dot.merge_base_sha.is_some());
        assert!(three_dot.files.iter().all(|f| f.path != "main_only.txt"));
        assert!(three_dot.files.iter().any(|f| f.path == "added.txt" && f.status == "A" && f.additions == 2));
        assert!(three_dot.files.iter().any(|f| f.path == "common.txt" && f.status == "M" && f.additions == 2 && f.deletions == 1));
        assert!(three_dot.files.iter().any(|f| f.path == "renamed.txt" && f.old_path.as_deref() == Some("to_rename.txt") && f.status == "R"));

        // Two-dot (direct tip diff): should ALSO show main_only.txt as deleted in feature/diff
        let two_dot = git_compare_branches_blocking(
            path_str,
            "main".to_string(),
            "feature/diff".to_string(),
            Some("two-dot".to_string()),
        )
        .expect("two-dot compare");

        assert_eq!(two_dot.mode, "two-dot");
        assert_eq!(two_dot.effective_base_sha, two_dot.base_sha);
        assert!(two_dot.files.iter().any(|f| f.path == "main_only.txt" && f.status == "D"));
    }

    #[test]
    fn compare_branches_page_paginates_filters_and_computes_page_stats() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let path_str = root.to_string_lossy().to_string();

        run_git_test(root, &["init", "-b", "main"]);
        run_git_test(root, &["config", "user.name", "Test"]);
        run_git_test(root, &["config", "user.email", "test@example.com"]);

        fs::write(root.join("a_mod.txt"), "line1\nline2\n").unwrap();
        fs::write(root.join("b_del.txt"), "gone1\ngone2\n").unwrap();
        run_git_test(root, &["add", "."]);
        run_git_test(root, &["commit", "-m", "initial"]);

        run_git_test(root, &["checkout", "-b", "feature/page"]);
        fs::write(root.join("a_mod.txt"), "line1\nline2-edited\nline3\n").unwrap();
        fs::remove_file(root.join("b_del.txt")).unwrap();
        fs::write(root.join("c_add.txt"), "new1\nnew2\nnew3\n").unwrap();
        fs::write(root.join("d_add.txt"), "extra1\n").unwrap();
        run_git_test(root, &["add", "-A"]);
        run_git_test(root, &["commit", "-m", "feature changes"]);

        // Page 1: offset 0, limit 2
        let page1 = git_compare_branches_page_blocking(
            path_str.clone(),
            "main".to_string(),
            "feature/page".to_string(),
            Some("three-dot".to_string()),
            Some(0),
            Some(2),
            None,
            None,
            None,
        )
        .expect("page 1");

        assert_eq!(page1.total_files, 4);
        assert_eq!(page1.filtered_total_files, 4);
        assert_eq!(page1.added_count, 2);
        assert_eq!(page1.modified_count, 1);
        assert_eq!(page1.deleted_count, 1);
        assert_eq!(page1.offset, 0);
        assert_eq!(page1.limit, 2);
        assert!(page1.has_more);
        assert_eq!(page1.files.len(), 2);
        assert_eq!(page1.files[0].path, "a_mod.txt");
        assert_eq!(page1.files[0].additions, 2);
        assert_eq!(page1.files[0].deletions, 1);
        assert_eq!(page1.files[1].path, "b_del.txt");
        assert_eq!(page1.files[1].status, "D");
        assert_eq!(page1.files[1].deletions, 2);
        assert_eq!(page1.page_additions, 2);
        assert_eq!(page1.page_deletions, 3);

        // Page 2: offset 2, limit 2
        let page2 = git_compare_branches_page_blocking(
            path_str.clone(),
            "main".to_string(),
            "feature/page".to_string(),
            Some("three-dot".to_string()),
            Some(2),
            Some(2),
            None,
            None,
            None,
        )
        .expect("page 2");

        assert!(!page2.has_more);
        assert_eq!(page2.files.len(), 2);
        assert_eq!(page2.files[0].path, "c_add.txt");
        assert_eq!(page2.files[0].additions, 3);
        assert_eq!(page2.files[1].path, "d_add.txt");
        assert_eq!(page2.files[1].additions, 1);

        // Filter by status = A and search = "d_"
        let filtered = git_compare_branches_page_blocking(
            path_str.clone(),
            "main".to_string(),
            "feature/page".to_string(),
            Some("three-dot".to_string()),
            Some(0),
            Some(10),
            Some("d_".to_string()),
            Some("A".to_string()),
            None,
        )
        .expect("filtered");

        assert_eq!(filtered.total_files, 4);
        assert_eq!(filtered.filtered_total_files, 1);
        assert_eq!(filtered.files.len(), 1);
        assert_eq!(filtered.files[0].path, "d_add.txt");

        // Filter unviewed with exclude_paths
        let unviewed = git_compare_branches_page_blocking(
            path_str,
            "main".to_string(),
            "feature/page".to_string(),
            Some("three-dot".to_string()),
            Some(0),
            Some(10),
            None,
            Some("unviewed".to_string()),
            Some(vec!["a_mod.txt".to_string(), "b_del.txt".to_string()]),
        )
        .expect("unviewed");

        assert_eq!(unviewed.filtered_total_files, 2);
        assert_eq!(unviewed.files.len(), 2);
        assert_eq!(unviewed.files[0].path, "c_add.txt");
        assert_eq!(unviewed.files[1].path, "d_add.txt");
    }
}
