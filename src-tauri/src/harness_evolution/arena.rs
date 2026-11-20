//! M4 多引擎 Arena 与数据驱动路由：
//! - 同一任务在独立 Worktree + 独立临时分支并行派发 2–3 个引擎
//! - 统一采集 M1 硬验证门闸结果、Diff 规模、耗时与估算成本
//! - 支持一键采纳胜出分支（merge / cherry-pick）并回收全部临时 Worktree
//! - 沉淀 `repo_engine_profiles` 仓库级引擎路由画像，提供按任务类别的数据驱动引擎推荐

use std::fs;
use std::path::Path;
use std::process::Command;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{append_audit_log, new_id, normalize_repo_path, now_ms};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArenaEngineSpec {
    pub engine: String,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateArenaRunInput {
    pub repository_path: String,
    pub prompt: String,
    pub task_category: Option<String>,
    pub engines: Vec<ArenaEngineSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessArenaRun {
    pub id: String,
    pub repository_path: String,
    pub prompt: String,
    pub task_category: String,
    pub base_commit: String,
    pub status: String,
    pub winner_entry_id: Option<String>,
    pub created_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessArenaEntry {
    pub id: String,
    pub arena_run_id: String,
    pub engine: String,
    pub model: Option<String>,
    pub session_id: Option<String>,
    pub worktree_path: String,
    pub branch_name: String,
    pub status: String,
    pub verification_run_id: Option<String>,
    pub gate_passed: Option<bool>,
    pub ocr_issue_count: Option<i64>,
    pub duration_ms: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub estimated_cost_usd: Option<f64>,
    pub diff_files_count: i64,
    pub diff_insertions: i64,
    pub diff_deletions: i64,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessArenaRunDetail {
    pub run: HarnessArenaRun,
    pub entries: Vec<HarnessArenaEntry>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateArenaEntryInput {
    pub entry_id: String,
    pub status: String,
    pub session_id: Option<String>,
    pub verification_run_id: Option<String>,
    pub gate_passed: Option<bool>,
    pub ocr_issue_count: Option<i64>,
    pub duration_ms: Option<i64>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub estimated_cost_usd: Option<f64>,
    pub diff_files_count: Option<i64>,
    pub diff_insertions: Option<i64>,
    pub diff_deletions: Option<i64>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptArenaResult {
    pub arena_run_id: String,
    pub winner_entry_id: String,
    pub strategy: String,
    pub cleaned_worktrees: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRecommendation {
    pub engine: String,
    pub model: String,
    pub task_category: String,
    pub sample_count: i64,
    pub gate_pass_rate: f64,
    pub win_rate: f64,
    pub avg_duration_ms: i64,
    pub avg_cost_usd: f64,
    pub score: f64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffStat {
    pub diff_files_count: i64,
    pub diff_insertions: i64,
    pub diff_deletions: i64,
}

fn normalize_category(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some("bugfix") => "bugfix",
        Some("feature") => "feature",
        Some("refactor") => "refactor",
        Some("test") => "test",
        Some("docs") => "docs",
        _ => "general",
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
        .ok_or_else(|| "仓库根目录无上级目录，无法创建 Arena Worktree".to_string())?;
    let wt_parent = parent.join("wise-worktrees");
    fs::create_dir_all(&wt_parent).map_err(|e| format!("创建 wise-worktrees 失败: {e}"))?;
    Ok((repo_root, wt_parent))
}

pub(crate) fn create_arena_run(
    conn: &Connection,
    input: CreateArenaRunInput,
) -> Result<HarnessArenaRunDetail, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let prompt = input.prompt.trim();
    if prompt.is_empty() {
        return Err("Arena 任务提示词不能为空".to_string());
    }
    if input.engines.len() < 2 || input.engines.len() > 4 {
        return Err("多引擎 Arena 需要选择 2 到 4 个参赛引擎".to_string());
    }

    let (repo_root, wt_parent) = resolve_worktree_base_dir(&repo)?;
    let base_commit = crate::verification_runner::git_head(&repo_root)
        .unwrap_or_else(|| "HEAD".to_string());
    let run_id = new_id("harena");
    let short_run: String = run_id.chars().rev().take(8).collect::<String>().chars().rev().collect();
    let category = normalize_category(input.task_category.as_deref());
    let now = now_ms();

    crate::wise_db::in_write_tx(conn, |conn| {
        conn.execute(
            "INSERT INTO harness_arena_runs (
                id, repository_path, prompt, task_category, base_commit, status, winner_entry_id, created_at, finished_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, 'running', NULL, ?6, NULL)",
            params![run_id, repo, prompt, category, base_commit, now],
        )
        .map_err(|e| format!("创建 Arena 运行记录失败: {e}"))?;

        for (idx, spec) in input.engines.iter().enumerate() {
            let engine = spec.engine.trim();
            if engine.is_empty() {
                continue;
            }
            let safe_eng: String = engine
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .collect();
            let entry_id = new_id("harent");
            let branch_name = format!("wise/arena/{short_run}/{safe_eng}-{idx}");
            let wt_path = wt_parent
                .join(format!("harness-arena-{short_run}-{safe_eng}-{idx}"))
                .to_string_lossy()
                .to_string();

            conn.execute(
                "INSERT INTO harness_arena_entries (
                    id, arena_run_id, engine, model, session_id, worktree_path, branch_name,
                    status, created_at
                 ) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, 'queued', ?7)",
                params![
                    entry_id,
                    run_id,
                    engine,
                    spec.model,
                    wt_path,
                    branch_name,
                    now
                ],
            )
            .map_err(|e| format!("创建 Arena 参赛条目失败: {e}"))?;
        }
        Ok(())
    })?;

    get_arena_run_detail(conn, &run_id)
}

pub(crate) fn prepare_arena_worktree_blocking(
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
        return Err("安全拦截：Arena Worktree 不能落在主仓库目录内".to_string());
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
        .map_err(|e| format!("创建 Arena Worktree 失败: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("git worktree add 失败: {stderr}"));
    }
    Ok(())
}

pub(crate) fn collect_worktree_diff_stat_blocking(worktree_path: &str) -> WorktreeDiffStat {
    let mut files = 0i64;
    let mut insertions = 0i64;
    let mut deletions = 0i64;

    if let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["diff", "--numstat", "HEAD"])
        .output()
    {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let mut parts = line.splitn(3, '\t');
                let a = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
                let d = parts.next().unwrap_or("0").parse::<i64>().unwrap_or(0);
                let p = parts.next().unwrap_or("").trim();
                if !p.is_empty() {
                    files += 1;
                    insertions += a;
                    deletions += d;
                }
            }
        }
    }
    if let Ok(out) = Command::new("git")
        .arg("-C")
        .arg(worktree_path)
        .args(["ls-files", "--others", "--exclude-standard"])
        .output()
    {
        if out.status.success() {
            let extra = String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter(|l| !l.trim().is_empty())
                .count() as i64;
            files += extra;
        }
    }
    WorktreeDiffStat {
        diff_files_count: files,
        diff_insertions: insertions,
        diff_deletions: deletions,
    }
}

pub(crate) fn update_arena_entry(
    conn: &Connection,
    input: UpdateArenaEntryInput,
) -> Result<HarnessArenaEntry, String> {
    let status = match input.status.trim() {
        "queued" => "queued",
        "running" => "running",
        "verifying" => "verifying",
        "completed" => "completed",
        "cancelled" => "cancelled",
        _ => "failed",
    };
    let finished_at = if matches!(status, "completed" | "failed" | "cancelled") {
        Some(now_ms())
    } else {
        None
    };

    conn.execute(
        "UPDATE harness_arena_entries
         SET status = ?1,
             session_id = COALESCE(?2, session_id),
             verification_run_id = COALESCE(?3, verification_run_id),
             gate_passed = COALESCE(?4, gate_passed),
             ocr_issue_count = COALESCE(?5, ocr_issue_count),
             duration_ms = COALESCE(?6, duration_ms),
             input_tokens = COALESCE(?7, input_tokens),
             output_tokens = COALESCE(?8, output_tokens),
             estimated_cost_usd = COALESCE(?9, estimated_cost_usd),
             diff_files_count = COALESCE(?10, diff_files_count),
             diff_insertions = COALESCE(?11, diff_insertions),
             diff_deletions = COALESCE(?12, diff_deletions),
             error_message = COALESCE(?13, error_message),
             finished_at = COALESCE(?14, finished_at)
         WHERE id = ?15",
        params![
            status,
            input.session_id,
            input.verification_run_id,
            input.gate_passed.map(i64::from),
            input.ocr_issue_count,
            input.duration_ms,
            input.input_tokens,
            input.output_tokens,
            input.estimated_cost_usd,
            input.diff_files_count,
            input.diff_insertions,
            input.diff_deletions,
            input.error_message,
            finished_at,
            input.entry_id
        ],
    )
    .map_err(|e| format!("更新 Arena 条目失败: {e}"))?;

    get_arena_entry(conn, &input.entry_id)
}

fn upsert_engine_profile_sample(
    conn: &Connection,
    repository_path: &str,
    task_category: &str,
    engine: &str,
    model: &str,
    gate_passed: bool,
    duration_ms: i64,
    cost_usd: f64,
) -> Result<(), String> {
    let now = now_ms();
    let existing: Option<(i64, i64, i64, i64, f64)> = conn
        .query_row(
            "SELECT sample_count, gate_pass_count, winner_count, avg_duration_ms, avg_cost_usd
             FROM repo_engine_profiles
             WHERE repository_path = ?1 AND task_category = ?2 AND engine = ?3 AND model = ?4",
            params![repository_path, task_category, engine, model],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|e| format!("查询引擎画像失败: {e}"))?;

    let (samples, passes, winners, avg_dur, avg_cost) = existing.unwrap_or((0, 0, 0, 0, 0.0));
    let next_samples = samples + 1;
    let next_passes = passes + i64::from(gate_passed);
    let next_avg_dur = ((avg_dur * samples) + duration_ms) / next_samples;
    let next_avg_cost = ((avg_cost * (samples as f64)) + cost_usd) / (next_samples as f64);

    conn.execute(
        "INSERT INTO repo_engine_profiles (
            repository_path, task_category, engine, model,
            sample_count, gate_pass_count, winner_count, avg_duration_ms, avg_cost_usd, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(repository_path, task_category, engine, model) DO UPDATE SET
            sample_count = excluded.sample_count,
            gate_pass_count = excluded.gate_pass_count,
            avg_duration_ms = excluded.avg_duration_ms,
            avg_cost_usd = excluded.avg_cost_usd,
            updated_at = excluded.updated_at",
        params![
            repository_path,
            task_category,
            engine,
            model,
            next_samples,
            next_passes,
            winners,
            next_avg_dur,
            next_avg_cost,
            now
        ],
    )
    .map_err(|e| format!("更新引擎画像失败: {e}"))?;
    Ok(())
}

pub(crate) fn finalize_arena_run(
    conn: &Connection,
    arena_run_id: &str,
    status: &str,
) -> Result<HarnessArenaRunDetail, String> {
    let detail = get_arena_run_detail(conn, arena_run_id)?;
    let normalized_status = match status.trim() {
        "completed" => "completed",
        "cancelled" => "cancelled",
        _ => "failed",
    };
    let now = now_ms();

    crate::wise_db::in_write_tx(conn, |conn| {
        conn.execute(
            "UPDATE harness_arena_runs SET status = ?1, finished_at = ?2 WHERE id = ?3",
            params![normalized_status, now, arena_run_id],
        )
        .map_err(|e| format!("更新 Arena 运行状态失败: {e}"))?;

        if normalized_status == "completed" {
            for entry in &detail.entries {
                if entry.status == "completed" {
                    upsert_engine_profile_sample(
                        conn,
                        &detail.run.repository_path,
                        &detail.run.task_category,
                        &entry.engine,
                        entry.model.as_deref().unwrap_or(""),
                        entry.gate_passed.unwrap_or(false),
                        entry.duration_ms,
                        entry.estimated_cost_usd.unwrap_or(0.0),
                    )?;
                }
            }
        }
        Ok(())
    })?;

    get_arena_run_detail(conn, arena_run_id)
}

pub(crate) fn cleanup_arena_entries_worktrees_blocking(
    repository_path: &str,
    entries: &[HarnessArenaEntry],
) -> u32 {
    let mut cleaned = 0u32;
    let Ok((repo_root, _)) = resolve_worktree_base_dir(repository_path) else {
        return 0;
    };
    let repo_canon = fs::canonicalize(Path::new(&repo_root)).ok();

    for entry in entries {
        let wt = Path::new(&entry.worktree_path);
        let is_main = match (&repo_canon, fs::canonicalize(wt).ok()) {
            (Some(a), Some(b)) => a == &b,
            _ => false,
        };
        if is_main {
            continue;
        }
        if wt.exists() {
            let _ = Command::new("git")
                .arg("-C")
                .arg(&repo_root)
                .args(["worktree", "remove", "--force", &entry.worktree_path])
                .output();
            if wt.exists() {
                let _ = fs::remove_dir_all(wt);
            }
            cleaned += 1;
        }
        let _ = Command::new("git")
            .arg("-C")
            .arg(&repo_root)
            .args(["branch", "-D", &entry.branch_name])
            .output();
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["worktree", "prune"])
        .output();
    cleaned
}

/// 采纳胜出参赛分支到主仓库（merge 或 cherry_pick），随后清理本次 Arena 全部临时 Worktree 与临时分支。
pub(crate) fn adopt_arena_winner_blocking(
    repository_path: &str,
    winner: &HarnessArenaEntry,
    all_entries: &[HarnessArenaEntry],
    strategy: &str,
) -> Result<u32, String> {
    let (repo_root, _) = resolve_worktree_base_dir(repository_path)?;
    if !Path::new(&winner.worktree_path).is_dir() {
        return Err(format!("胜出 Worktree 目录不存在: {}", winner.worktree_path));
    }

    // 若胜出 Worktree 中有未提交改动，先在其临时分支提交，以便安全 merge / cherry-pick
    let status_out = Command::new("git")
        .arg("-C")
        .arg(&winner.worktree_path)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|e| format!("检查胜出 Worktree 状态失败: {e}"))?;
    if !String::from_utf8_lossy(&status_out.stdout).trim().is_empty() {
        let add_ok = Command::new("git")
            .arg("-C")
            .arg(&winner.worktree_path)
            .args(["add", "-A"])
            .status()
            .map_err(|e| format!("暂存胜出改动失败: {e}"))?;
        if !add_ok.success() {
            return Err("暂存胜出 Worktree 改动失败".to_string());
        }
        let commit_msg = format!("wise arena winner ({})", winner.engine);
        let commit_out = Command::new("git")
            .arg("-C")
            .arg(&winner.worktree_path)
            .args([
                "-c",
                "user.name=Wise Arena",
                "-c",
                "user.email=arena@wise.local",
                "commit",
                "-m",
                &commit_msg,
            ])
            .output()
            .map_err(|e| format!("提交胜出 Worktree 改动失败: {e}"))?;
        if !commit_out.status.success() {
            let err = String::from_utf8_lossy(&commit_out.stderr).trim().to_string();
            return Err(format!("提交胜出分支失败: {err}"));
        }
    }

    let winner_sha = crate::verification_runner::git_head(&winner.worktree_path)
        .ok_or_else(|| "无法读取胜出分支 HEAD".to_string())?;

    let apply_args: Vec<&str> = if strategy == "cherry_pick" {
        vec!["cherry-pick", &winner_sha]
    } else {
        vec!["merge", "--no-edit", &winner.branch_name]
    };
    let apply_out = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(&apply_args)
        .output()
        .map_err(|e| format!("应用胜出分支失败: {e}"))?;
    if !apply_out.status.success() {
        let err = String::from_utf8_lossy(&apply_out.stderr).trim().to_string();
        return Err(format!("合入胜出分支失败（请检查冲突）：{err}"));
    }

    let cleaned = cleanup_arena_entries_worktrees_blocking(&repo_root, all_entries);
    Ok(cleaned)
}

pub(crate) fn record_arena_winner_in_db(
    conn: &Connection,
    arena_run_id: &str,
    winner: &HarnessArenaEntry,
    strategy: &str,
) -> Result<(), String> {
    let run = get_arena_run(conn, arena_run_id)?;
    let now = now_ms();
    crate::wise_db::in_write_tx(conn, |conn| {
        conn.execute(
            "UPDATE harness_arena_runs SET winner_entry_id = ?1, status = 'completed', finished_at = COALESCE(finished_at, ?2) WHERE id = ?3",
            params![winner.id, now, arena_run_id],
        )
        .map_err(|e| format!("记录 Arena 胜出者失败: {e}"))?;

        conn.execute(
            "INSERT INTO repo_engine_profiles (
                repository_path, task_category, engine, model,
                sample_count, gate_pass_count, winner_count, avg_duration_ms, avg_cost_usd, updated_at
             ) VALUES (?1, ?2, ?3, ?4, 1, ?5, 1, ?6, ?7, ?8)
             ON CONFLICT(repository_path, task_category, engine, model) DO UPDATE SET
                winner_count = winner_count + 1,
                updated_at = excluded.updated_at",
            params![
                run.repository_path,
                run.task_category,
                winner.engine,
                winner.model.as_deref().unwrap_or(""),
                i64::from(winner.gate_passed.unwrap_or(false)),
                winner.duration_ms,
                winner.estimated_cost_usd.unwrap_or(0.0),
                now
            ],
        )
        .map_err(|e| format!("更新胜出引擎画像失败: {e}"))?;

        append_audit_log(
            conn,
            &run.repository_path,
            "arena_winner_adopted",
            Some("arena"),
            Some(arena_run_id),
            &format!("采纳 Arena 胜出引擎 {}（方式：{}）", winner.engine, strategy),
            &json!({ "arenaRunId": arena_run_id, "winnerEntryId": winner.id, "engine": winner.engine }),
        )?;
        Ok(())
    })
}

pub(crate) fn recommend_engines(
    conn: &Connection,
    repository_path: &str,
    task_category: Option<&str>,
) -> Result<Vec<EngineRecommendation>, String> {
    let repo = normalize_repo_path(repository_path);
    let cat = task_category.map(str::trim).filter(|s| !s.is_empty());

    let mut stmt = if cat.is_some() {
        conn.prepare(
            "SELECT task_category, engine, model, sample_count, gate_pass_count,
                    winner_count, avg_duration_ms, avg_cost_usd
             FROM repo_engine_profiles
             WHERE repository_path = ?1 AND task_category = ?2
             ORDER BY sample_count DESC LIMIT 20",
        )
    } else {
        conn.prepare(
            "SELECT task_category, engine, model, sample_count, gate_pass_count,
                    winner_count, avg_duration_ms, avg_cost_usd
             FROM repo_engine_profiles
             WHERE repository_path = ?1
             ORDER BY sample_count DESC LIMIT 20",
        )
    }
    .map_err(|e| format!("查询引擎推荐画像失败: {e}"))?;

    let map_row = |r: &rusqlite::Row<'_>| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, i64>(6)?,
            r.get::<_, f64>(7)?,
        ))
    };

    let rows = if let Some(c) = cat {
        stmt.query_map(params![repo, c], map_row)
    } else {
        stmt.query_map(params![repo], map_row)
    }
    .map_err(|e| format!("读取引擎推荐画像失败: {e}"))?
    .collect::<Result<Vec<_>, _>>()
    .map_err(|e| format!("映射引擎推荐画像失败: {e}"))?;

    let mut recs: Vec<EngineRecommendation> = rows
        .into_iter()
        .filter(|r| r.3 > 0)
        .map(|(task_cat, engine, model, samples, passes, winners, avg_dur, avg_cost)| {
            let pass_rate = (passes as f64) / (samples as f64);
            let win_rate = (winners as f64) / (samples as f64);
            let speed_bonus = 1.0 / (1.0 + (avg_dur.max(1) as f64) / 60_000.0);
            let score = pass_rate * 0.55 + win_rate * 0.35 + speed_bonus * 0.10;
            let reason = format!(
                "硬验证通过率 {:.0}% · 胜出率 {:.0}%（{} 次样本）",
                pass_rate * 100.0,
                win_rate * 100.0,
                samples
            );
            EngineRecommendation {
                engine,
                model,
                task_category: task_cat,
                sample_count: samples,
                gate_pass_rate: pass_rate,
                win_rate,
                avg_duration_ms: avg_dur,
                avg_cost_usd: avg_cost,
                score,
                reason,
            }
        })
        .collect();

    recs.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.sample_count.cmp(&a.sample_count))
    });
    Ok(recs)
}

pub(crate) fn get_arena_run(conn: &Connection, arena_run_id: &str) -> Result<HarnessArenaRun, String> {
    conn.query_row(
        "SELECT id, repository_path, prompt, task_category, base_commit, status, winner_entry_id, created_at, finished_at
         FROM harness_arena_runs WHERE id = ?1",
        params![arena_run_id],
        |r| {
            Ok(HarnessArenaRun {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                prompt: r.get(2)?,
                task_category: r.get(3)?,
                base_commit: r.get(4)?,
                status: r.get(5)?,
                winner_entry_id: r.get(6)?,
                created_at: r.get(7)?,
                finished_at: r.get(8)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询 Arena 运行失败: {e}"))?
    .ok_or_else(|| format!("Arena 运行不存在: {arena_run_id}"))
}

pub(crate) fn get_arena_entry(conn: &Connection, entry_id: &str) -> Result<HarnessArenaEntry, String> {
    conn.query_row(
        "SELECT id, arena_run_id, engine, model, session_id, worktree_path, branch_name,
                status, verification_run_id, gate_passed, ocr_issue_count, duration_ms,
                input_tokens, output_tokens, estimated_cost_usd, diff_files_count,
                diff_insertions, diff_deletions, error_message, created_at, finished_at
         FROM harness_arena_entries WHERE id = ?1",
        params![entry_id],
        |r| {
            Ok(HarnessArenaEntry {
                id: r.get(0)?,
                arena_run_id: r.get(1)?,
                engine: r.get(2)?,
                model: r.get(3)?,
                session_id: r.get(4)?,
                worktree_path: r.get(5)?,
                branch_name: r.get(6)?,
                status: r.get(7)?,
                verification_run_id: r.get(8)?,
                gate_passed: r.get::<_, Option<i64>>(9)?.map(|v| v != 0),
                ocr_issue_count: r.get(10)?,
                duration_ms: r.get(11)?,
                input_tokens: r.get(12)?,
                output_tokens: r.get(13)?,
                estimated_cost_usd: r.get(14)?,
                diff_files_count: r.get(15)?,
                diff_insertions: r.get(16)?,
                diff_deletions: r.get(17)?,
                error_message: r.get(18)?,
                created_at: r.get(19)?,
                finished_at: r.get(20)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询 Arena 参赛条目失败: {e}"))?
    .ok_or_else(|| format!("Arena 参赛条目不存在: {entry_id}"))
}

pub(crate) fn get_arena_run_detail(
    conn: &Connection,
    arena_run_id: &str,
) -> Result<HarnessArenaRunDetail, String> {
    let run = get_arena_run(conn, arena_run_id)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, arena_run_id, engine, model, session_id, worktree_path, branch_name,
                    status, verification_run_id, gate_passed, ocr_issue_count, duration_ms,
                    input_tokens, output_tokens, estimated_cost_usd, diff_files_count,
                    diff_insertions, diff_deletions, error_message, created_at, finished_at
             FROM harness_arena_entries
             WHERE arena_run_id = ?1
             ORDER BY created_at ASC",
        )
        .map_err(|e| format!("查询 Arena 条目列表失败: {e}"))?;
    let entries = stmt
        .query_map(params![arena_run_id], |r| {
            Ok(HarnessArenaEntry {
                id: r.get(0)?,
                arena_run_id: r.get(1)?,
                engine: r.get(2)?,
                model: r.get(3)?,
                session_id: r.get(4)?,
                worktree_path: r.get(5)?,
                branch_name: r.get(6)?,
                status: r.get(7)?,
                verification_run_id: r.get(8)?,
                gate_passed: r.get::<_, Option<i64>>(9)?.map(|v| v != 0),
                ocr_issue_count: r.get(10)?,
                duration_ms: r.get(11)?,
                input_tokens: r.get(12)?,
                output_tokens: r.get(13)?,
                estimated_cost_usd: r.get(14)?,
                diff_files_count: r.get(15)?,
                diff_insertions: r.get(16)?,
                diff_deletions: r.get(17)?,
                error_message: r.get(18)?,
                created_at: r.get(19)?,
                finished_at: r.get(20)?,
            })
        })
        .map_err(|e| format!("读取 Arena 条目列表失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射 Arena 条目列表失败: {e}"))?;
    Ok(HarnessArenaRunDetail { run, entries })
}

pub(crate) fn list_arena_runs(
    conn: &Connection,
    repository_path: &str,
    limit: i64,
) -> Result<Vec<HarnessArenaRun>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 50);
    let mut stmt = conn
        .prepare(
            "SELECT id, repository_path, prompt, task_category, base_commit, status, winner_entry_id, created_at, finished_at
             FROM harness_arena_runs
             WHERE repository_path = ?1
             ORDER BY created_at DESC LIMIT ?2",
        )
        .map_err(|e| format!("查询 Arena 历史失败: {e}"))?;
    let rows = stmt
        .query_map(params![repo, safe_limit], |r| {
            Ok(HarnessArenaRun {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                prompt: r.get(2)?,
                task_category: r.get(3)?,
                base_commit: r.get(4)?,
                status: r.get(5)?,
                winner_entry_id: r.get(6)?,
                created_at: r.get(7)?,
                finished_at: r.get(8)?,
            })
        })
        .map_err(|e| format!("读取 Arena 历史失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射 Arena 历史失败: {e}"))?;
    Ok(rows)
}
