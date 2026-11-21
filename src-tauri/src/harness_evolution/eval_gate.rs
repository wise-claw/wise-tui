//! M3 留出集回归验证（Frozen Eval Gate）：
//! - 仓库冻结回归用例 CRUD（`harness_eval_cases`）
//! - 独立临时 Worktree 创建（`--detach`，不污染主工作区与分支）与 100% 安全回收
//! - Baseline vs Candidate 逐用例结果记录、回归判定（任意 Pass → Fail 即判 `regressed`）与取消控制

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::rules::{compute_patched_rule_content, get_rule_proposal};
use super::skills::get_skill_draft;
use super::{
    append_audit_log, new_id, normalize_repo_path, now_ms, parse_string_vec_json, parse_value_json,
};

static ACTIVE_EVAL_CANCELS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> =
    LazyLock::new(Default::default);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessEvalCase {
    pub id: String,
    pub repository_path: String,
    pub title: String,
    pub prompt: String,
    pub base_commit: Option<String>,
    pub verification_check_ids: Vec<String>,
    pub tags: Vec<String>,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct UpsertEvalCaseInput {
    pub id: Option<String>,
    pub repository_path: String,
    pub title: String,
    pub prompt: String,
    pub base_commit: Option<String>,
    pub verification_check_ids: Vec<String>,
    pub tags: Vec<String>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessEvalRun {
    pub id: String,
    pub repository_path: String,
    pub target_kind: String,
    pub target_id: Option<String>,
    pub engine: String,
    pub model: Option<String>,
    pub status: String,
    pub baseline_pass_rate: f64,
    pub candidate_pass_rate: f64,
    pub regressed_case_count: i64,
    pub improved_case_count: i64,
    pub avg_token_delta: i64,
    pub verdict: String,
    pub created_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessEvalCaseResult {
    pub id: String,
    pub eval_run_id: String,
    pub case_id: String,
    pub arm: String,
    pub passed: bool,
    pub verification_run_id: Option<String>,
    pub duration_ms: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub diff_stat: Value,
    pub error_message: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessEvalRunDetail {
    pub run: HarnessEvalRun,
    pub results: Vec<HarnessEvalCaseResult>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateEvalRunInput {
    pub repository_path: String,
    /// `'skill_draft'` | `'rule_proposal'` | `'experience'` | `'manual_suite'`
    pub target_kind: Option<String>,
    pub target_id: Option<String>,
    pub engine: String,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordEvalCaseResultInput {
    pub eval_run_id: String,
    pub case_id: String,
    /// `'baseline'` | `'candidate'`
    pub arm: String,
    pub passed: bool,
    pub verification_run_id: Option<String>,
    pub duration_ms: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub diff_stat: Option<Value>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalWorktreeHandle {
    pub repo_root: String,
    pub worktree_path: String,
    pub base_commit: String,
}

pub(crate) fn upsert_eval_case(
    conn: &Connection,
    input: UpsertEvalCaseInput,
) -> Result<HarnessEvalCase, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let title = input.title.trim();
    let prompt = input.prompt.trim();
    if title.is_empty() || prompt.is_empty() {
        return Err("回归用例标题与提示词均不能为空".to_string());
    }
    let now = now_ms();
    let enabled = input.enabled.unwrap_or(true);
    let check_ids_json =
        serde_json::to_string(&input.verification_check_ids).unwrap_or_else(|_| "[]".to_string());
    let tags: Vec<String> = input
        .tags
        .into_iter()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())
        .take(10)
        .collect();
    let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());
    let base_commit = input
        .base_commit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let id = match input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(existing_id) => {
            let n = conn
                .execute(
                    "UPDATE harness_eval_cases
                     SET title = ?1, prompt = ?2, base_commit = ?3,
                         verification_check_ids_json = ?4, tags_json = ?5,
                         enabled = ?6, updated_at = ?7
                     WHERE id = ?8 AND repository_path = ?9",
                    params![
                        title,
                        prompt,
                        base_commit,
                        check_ids_json,
                        tags_json,
                        i64::from(enabled),
                        now,
                        existing_id,
                        repo
                    ],
                )
                .map_err(|e| format!("更新回归用例失败: {e}"))?;
            if n == 0 {
                return Err(format!("回归用例不存在: {existing_id}"));
            }
            existing_id.to_string()
        }
        None => {
            let new_case_id = new_id("hevalc");
            conn.execute(
                "INSERT INTO harness_eval_cases (
                    id, repository_path, title, prompt, base_commit,
                    verification_check_ids_json, tags_json, enabled, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
                params![
                    new_case_id,
                    repo,
                    title,
                    prompt,
                    base_commit,
                    check_ids_json,
                    tags_json,
                    i64::from(enabled),
                    now
                ],
            )
            .map_err(|e| format!("创建回归用例失败: {e}"))?;
            new_case_id
        }
    };

    get_eval_case(conn, &id)
}

pub(crate) fn get_eval_case(conn: &Connection, id: &str) -> Result<HarnessEvalCase, String> {
    conn.query_row(
        "SELECT id, repository_path, title, prompt, base_commit,
                verification_check_ids_json, tags_json, enabled, created_at, updated_at
         FROM harness_eval_cases WHERE id = ?1",
        params![id],
        |r| {
            Ok(HarnessEvalCase {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                title: r.get(2)?,
                prompt: r.get(3)?,
                base_commit: r.get(4)?,
                verification_check_ids: parse_string_vec_json(&r.get::<_, String>(5)?),
                tags: parse_string_vec_json(&r.get::<_, String>(6)?),
                enabled: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
                updated_at: r.get(9)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询回归用例失败: {e}"))?
    .ok_or_else(|| format!("回归用例不存在: {id}"))
}

pub(crate) fn list_eval_cases(
    conn: &Connection,
    repository_path: &str,
) -> Result<Vec<HarnessEvalCase>, String> {
    let repo = normalize_repo_path(repository_path);
    let mut stmt = conn
        .prepare(
            "SELECT id, repository_path, title, prompt, base_commit,
                    verification_check_ids_json, tags_json, enabled, created_at, updated_at
             FROM harness_eval_cases
             WHERE repository_path = ?1
             ORDER BY enabled DESC, updated_at DESC LIMIT 100",
        )
        .map_err(|e| format!("查询回归用例列表失败: {e}"))?;
    let rows = stmt
        .query_map(params![repo], |r| {
            Ok(HarnessEvalCase {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                title: r.get(2)?,
                prompt: r.get(3)?,
                base_commit: r.get(4)?,
                verification_check_ids: parse_string_vec_json(&r.get::<_, String>(5)?),
                tags: parse_string_vec_json(&r.get::<_, String>(6)?),
                enabled: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
                updated_at: r.get(9)?,
            })
        })
        .map_err(|e| format!("读取回归用例列表失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射回归用例列表失败: {e}"))?;
    Ok(rows)
}

pub(crate) fn delete_eval_case(conn: &Connection, id: &str) -> Result<bool, String> {
    let n = conn
        .execute("DELETE FROM harness_eval_cases WHERE id = ?1", params![id])
        .map_err(|e| format!("删除回归用例失败: {e}"))?;
    Ok(n > 0)
}

pub(crate) fn create_eval_run(
    conn: &Connection,
    input: CreateEvalRunInput,
) -> Result<HarnessEvalRun, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() {
        return Err("仓库路径不能为空".to_string());
    }
    let id = new_id("hevalr");
    let now = now_ms();
    let target_kind = match input.target_kind.as_deref().map(str::trim) {
        Some("skill_draft") => "skill_draft",
        Some("rule_proposal") => "rule_proposal",
        Some("experience") => "experience",
        _ => "manual_suite",
    };
    let engine = if input.engine.trim().is_empty() {
        "claude".to_string()
    } else {
        input.engine.trim().to_string()
    };

    conn.execute(
        "INSERT INTO harness_eval_runs (
            id, repository_path, target_kind, target_id, engine, model,
            status, baseline_pass_rate, candidate_pass_rate,
            regressed_case_count, improved_case_count, avg_token_delta,
            verdict, created_at, finished_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'running', 0, 0, 0, 0, 0, 'pending', ?7, NULL)",
        params![
            id,
            repo,
            target_kind,
            input.target_id,
            engine,
            input.model,
            now
        ],
    )
    .map_err(|e| format!("创建回归评测运行失败: {e}"))?;

    if let Ok(mut map) = ACTIVE_EVAL_CANCELS.lock() {
        map.insert(id.clone(), Arc::new(AtomicBool::new(false)));
    }

    get_eval_run(conn, &id)
}

pub(crate) fn record_eval_case_result(
    conn: &Connection,
    input: RecordEvalCaseResultInput,
) -> Result<HarnessEvalCaseResult, String> {
    let id = new_id("hevalres");
    let now = now_ms();
    let arm = if input.arm.trim() == "candidate" {
        "candidate"
    } else {
        "baseline"
    };
    let diff_json = input
        .diff_stat
        .as_ref()
        .and_then(|v| serde_json::to_string(v).ok())
        .unwrap_or_else(|| "{}".to_string());

    conn.execute(
        "INSERT INTO harness_eval_case_results (
            id, eval_run_id, case_id, arm, passed, verification_run_id,
            duration_ms, input_tokens, output_tokens, diff_stat_json, error_message, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            id,
            input.eval_run_id,
            input.case_id,
            arm,
            i64::from(input.passed),
            input.verification_run_id,
            input.duration_ms,
            input.input_tokens,
            input.output_tokens,
            diff_json,
            input.error_message,
            now
        ],
    )
    .map_err(|e| format!("记录回归用例结果失败: {e}"))?;

    Ok(HarnessEvalCaseResult {
        id,
        eval_run_id: input.eval_run_id,
        case_id: input.case_id,
        arm: arm.to_string(),
        passed: input.passed,
        verification_run_id: input.verification_run_id,
        duration_ms: input.duration_ms,
        input_tokens: input.input_tokens,
        output_tokens: input.output_tokens,
        diff_stat: input.diff_stat.unwrap_or_else(|| json!({})),
        error_message: input.error_message,
        created_at: now,
    })
}

/// 汇总 Baseline vs Candidate 回归对比指标，任意 Pass → Fail 立即判定为 `regressed`。
pub(crate) fn finalize_eval_run(
    conn: &Connection,
    eval_run_id: &str,
    final_status: &str,
) -> Result<HarnessEvalRun, String> {
    let detail = get_eval_run_detail(conn, eval_run_id)?;
    let mut base_map: HashMap<String, &HarnessEvalCaseResult> = HashMap::new();
    let mut cand_map: HashMap<String, &HarnessEvalCaseResult> = HashMap::new();
    let mut case_ids: HashSet<String> = HashSet::new();

    for r in &detail.results {
        case_ids.insert(r.case_id.clone());
        if r.arm == "candidate" {
            cand_map.insert(r.case_id.clone(), r);
        } else {
            base_map.insert(r.case_id.clone(), r);
        }
    }

    let base_total = base_map.len();
    let cand_total = cand_map.len();
    let base_pass = base_map.values().filter(|r| r.passed).count();
    let cand_pass = cand_map.values().filter(|r| r.passed).count();

    let baseline_pass_rate = if base_total > 0 {
        (base_pass as f64) / (base_total as f64)
    } else {
        0.0
    };
    let candidate_pass_rate = if cand_total > 0 {
        (cand_pass as f64) / (cand_total as f64)
    } else {
        0.0
    };

    let mut regressed_case_count = 0i64;
    let mut improved_case_count = 0i64;
    let mut token_deltas: Vec<i64> = Vec::new();

    for cid in &case_ids {
        if let (Some(b), Some(c)) = (base_map.get(cid), cand_map.get(cid)) {
            if b.passed && !c.passed {
                regressed_case_count += 1;
            } else if !b.passed && c.passed {
                improved_case_count += 1;
            }
            let b_tok = b.input_tokens + b.output_tokens;
            let c_tok = c.input_tokens + c.output_tokens;
            token_deltas.push(c_tok - b_tok);
        }
    }

    let avg_token_delta = if token_deltas.is_empty() {
        0
    } else {
        token_deltas.iter().sum::<i64>() / (token_deltas.len() as i64)
    };

    let normalized_status = match final_status.trim() {
        "completed" => "completed",
        "cancelled" => "cancelled",
        _ => "failed",
    };

    let verdict = if normalized_status != "completed" || base_total == 0 || cand_total == 0 {
        "inconclusive"
    } else if regressed_case_count > 0 {
        "regressed"
    } else if candidate_pass_rate >= baseline_pass_rate {
        "pass"
    } else {
        "regressed"
    };

    let now = now_ms();
    conn.execute(
        "UPDATE harness_eval_runs
         SET status = ?1, baseline_pass_rate = ?2, candidate_pass_rate = ?3,
             regressed_case_count = ?4, improved_case_count = ?5,
             avg_token_delta = ?6, verdict = ?7, finished_at = ?8
         WHERE id = ?9",
        params![
            normalized_status,
            baseline_pass_rate,
            candidate_pass_rate,
            regressed_case_count,
            improved_case_count,
            avg_token_delta,
            verdict,
            now,
            eval_run_id
        ],
    )
    .map_err(|e| format!("更新回归评测结果失败: {e}"))?;

    if let Ok(mut map) = ACTIVE_EVAL_CANCELS.lock() {
        map.remove(eval_run_id);
    }

    let updated = get_eval_run(conn, eval_run_id)?;
    append_audit_log(
        conn,
        &updated.repository_path,
        "eval_run_finished",
        Some(&updated.target_kind),
        updated.target_id.as_deref().or(Some(&updated.id)),
        &format!(
            "留出集回归评测结束（{}）：基线 {:.0}% → 候选 {:.0}%（退化 {} / 改善 {}）",
            updated.verdict,
            updated.baseline_pass_rate * 100.0,
            updated.candidate_pass_rate * 100.0,
            updated.regressed_case_count,
            updated.improved_case_count
        ),
        &json!({
            "evalRunId": updated.id,
            "verdict": updated.verdict,
            "regressed": updated.regressed_case_count,
            "improved": updated.improved_case_count
        }),
    )?;

    Ok(updated)
}

pub(crate) fn cancel_eval_run(conn: &Connection, eval_run_id: &str) -> Result<bool, String> {
    let mut signalled = false;
    if let Ok(mut map) = ACTIVE_EVAL_CANCELS.lock() {
        if let Some(flag) = map.remove(eval_run_id) {
            flag.store(true, Ordering::SeqCst);
            signalled = true;
        }
    }
    let now = now_ms();
    let updated = conn
        .execute(
            "UPDATE harness_eval_runs SET status = 'cancelled', verdict = 'inconclusive', finished_at = ?1
             WHERE id = ?2 AND status = 'running'",
            params![now, eval_run_id],
        )
        .map_err(|e| format!("取消回归评测失败: {e}"))?;
    Ok(signalled || updated > 0)
}

pub(crate) fn get_eval_run(conn: &Connection, eval_run_id: &str) -> Result<HarnessEvalRun, String> {
    conn.query_row(
        "SELECT id, repository_path, target_kind, target_id, engine, model,
                status, baseline_pass_rate, candidate_pass_rate,
                regressed_case_count, improved_case_count, avg_token_delta,
                verdict, created_at, finished_at
         FROM harness_eval_runs WHERE id = ?1",
        params![eval_run_id],
        |r| {
            Ok(HarnessEvalRun {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                target_kind: r.get(2)?,
                target_id: r.get(3)?,
                engine: r.get(4)?,
                model: r.get(5)?,
                status: r.get(6)?,
                baseline_pass_rate: r.get(7)?,
                candidate_pass_rate: r.get(8)?,
                regressed_case_count: r.get(9)?,
                improved_case_count: r.get(10)?,
                avg_token_delta: r.get(11)?,
                verdict: r.get(12)?,
                created_at: r.get(13)?,
                finished_at: r.get(14)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("查询回归评测运行失败: {e}"))?
    .ok_or_else(|| format!("回归评测运行不存在: {eval_run_id}"))
}

pub(crate) fn list_eval_runs(
    conn: &Connection,
    repository_path: &str,
    limit: i64,
) -> Result<Vec<HarnessEvalRun>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 100);
    let mut stmt = conn
        .prepare(
            "SELECT id, repository_path, target_kind, target_id, engine, model,
                    status, baseline_pass_rate, candidate_pass_rate,
                    regressed_case_count, improved_case_count, avg_token_delta,
                    verdict, created_at, finished_at
             FROM harness_eval_runs
             WHERE repository_path = ?1
             ORDER BY created_at DESC LIMIT ?2",
        )
        .map_err(|e| format!("查询回归评测历史失败: {e}"))?;
    let rows = stmt
        .query_map(params![repo, safe_limit], |r| {
            Ok(HarnessEvalRun {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                target_kind: r.get(2)?,
                target_id: r.get(3)?,
                engine: r.get(4)?,
                model: r.get(5)?,
                status: r.get(6)?,
                baseline_pass_rate: r.get(7)?,
                candidate_pass_rate: r.get(8)?,
                regressed_case_count: r.get(9)?,
                improved_case_count: r.get(10)?,
                avg_token_delta: r.get(11)?,
                verdict: r.get(12)?,
                created_at: r.get(13)?,
                finished_at: r.get(14)?,
            })
        })
        .map_err(|e| format!("读取回归评测历史失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射回归评测历史失败: {e}"))?;
    Ok(rows)
}

pub(crate) fn get_eval_run_detail(
    conn: &Connection,
    eval_run_id: &str,
) -> Result<HarnessEvalRunDetail, String> {
    let run = get_eval_run(conn, eval_run_id)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, eval_run_id, case_id, arm, passed, verification_run_id,
                    duration_ms, input_tokens, output_tokens, diff_stat_json, error_message, created_at
             FROM harness_eval_case_results
             WHERE eval_run_id = ?1
             ORDER BY created_at ASC",
        )
        .map_err(|e| format!("查询回归用例结果失败: {e}"))?;
    let results = stmt
        .query_map(params![eval_run_id], |r| {
            Ok(HarnessEvalCaseResult {
                id: r.get(0)?,
                eval_run_id: r.get(1)?,
                case_id: r.get(2)?,
                arm: r.get(3)?,
                passed: r.get::<_, i64>(4)? != 0,
                verification_run_id: r.get(5)?,
                duration_ms: r.get(6)?,
                input_tokens: r.get(7)?,
                output_tokens: r.get(8)?,
                diff_stat: parse_value_json(&r.get::<_, String>(9)?),
                error_message: r.get(10)?,
                created_at: r.get(11)?,
            })
        })
        .map_err(|e| format!("读取回归用例结果失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射回归用例结果失败: {e}"))?;
    Ok(HarnessEvalRunDetail { run, results })
}

/// 在 `<repo-parent>/wise-worktrees/harness-eval-<slug>` 创建 detached 临时 Worktree，不污染主工作区。
pub(crate) fn create_temp_eval_worktree_blocking(
    repository_path: &str,
    base_commit: Option<&str>,
    slug: &str,
) -> Result<EvalWorktreeHandle, String> {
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
        .ok_or_else(|| "仓库根目录无上级目录，无法创建临时 Worktree".to_string())?;
    let wt_parent = parent.join("wise-worktrees");
    fs::create_dir_all(&wt_parent).map_err(|e| format!("创建 wise-worktrees 失败: {e}"))?;
    let safe_slug: String = slug
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(36)
        .collect();
    let wt_path = wt_parent.join(format!("harness-eval-{safe_slug}"));
    let wt_str = wt_path.to_string_lossy().to_string();
    let base_ref = base_commit
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD");

    let add_out = Command::new("git")
        .arg("-C")
        .arg(&repo_root)
        .args(["worktree", "add", "--detach", &wt_str, base_ref])
        .output()
        .map_err(|e| format!("创建临时 Eval Worktree 失败: {e}"))?;
    if !add_out.status.success() {
        let stderr = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
        return Err(format!("git worktree add 失败: {stderr}"));
    }

    let resolved_commit = crate::verification_runner::git_head(&wt_str)
        .unwrap_or_else(|| base_ref.to_string());
    Ok(EvalWorktreeHandle {
        repo_root,
        worktree_path: wt_str,
        base_commit: resolved_commit,
    })
}

/// 100% 回收临时 Eval Worktree（安全校验绝不误删主仓库）。
pub(crate) fn cleanup_temp_eval_worktree_blocking(
    repo_root: &str,
    worktree_path: &str,
) -> Result<(), String> {
    let repo_canon = fs::canonicalize(Path::new(repo_root))
        .map_err(|e| format!("仓库根路径无效: {e}"))?;
    let wt = Path::new(worktree_path);
    if wt.exists() {
        if let Ok(wt_canon) = fs::canonicalize(wt) {
            if wt_canon == repo_canon {
                return Err("安全拦截：禁止删除主仓库目录".to_string());
            }
        }
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["worktree", "remove", "--force", worktree_path])
        .output();
    if wt.exists() {
        let _ = fs::remove_dir_all(wt);
    }
    let _ = Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["worktree", "prune"])
        .output();
    Ok(())
}

/// 将候选技能草稿或规则提案仅覆盖写入到临时 Candidate Worktree 内，不修改主仓库。
pub(crate) fn apply_candidate_overlay_to_worktree(
    conn: &Connection,
    worktree_path: &str,
    target_kind: &str,
    target_id: Option<&str>,
) -> Result<(), String> {
    let Some(tid) = target_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let wt_root = Path::new(worktree_path);
    match target_kind {
        "skill_draft" => {
            let draft = get_skill_draft(conn, tid)?;
            let content = fs::read_to_string(&draft.draft_path)
                .map_err(|e| format!("读取候选技能草稿失败: {e}"))?;
            let dest = wt_root.join(&draft.target_rel_path);
            if let Some(p) = dest.parent() {
                fs::create_dir_all(p).map_err(|e| format!("创建技能目录失败: {e}"))?;
            }
            fs::write(&dest, content).map_err(|e| format!("写入候选技能到 Worktree 失败: {e}"))?;
        }
        "rule_proposal" => {
            let prop = get_rule_proposal(conn, tid)?;
            let dest = wt_root.join(&prop.target_rel_path);
            let current = if dest.is_file() {
                fs::read_to_string(&dest).ok()
            } else {
                None
            };
            let next_content = compute_patched_rule_content(
                current.as_deref(),
                &prop.operation,
                prop.section_heading.as_deref(),
                &prop.proposed_content,
            );
            if let Some(p) = dest.parent() {
                fs::create_dir_all(p).map_err(|e| format!("创建规则目录失败: {e}"))?;
            }
            fs::write(&dest, next_content)
                .map_err(|e| format!("写入候选规则到 Worktree 失败: {e}"))?;
        }
        _ => {}
    }
    Ok(())
}
