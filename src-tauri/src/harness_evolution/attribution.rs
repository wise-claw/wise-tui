//! 蒸馏游标、注入归因、审计日志与仓库 Harness 健康度统计。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::memory::apply_attribution_outcome_for_experience_with_hit_delta;
use super::rules::{inspect_repo_static_rule_budget, StaticRuleFileBudget};
use super::skills::list_repo_skills_catalog;
use super::{append_audit_log, new_id, normalize_repo_path, now_ms, parse_value_json};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DistillationRunRecord {
    pub id: String,
    pub repository_path: String,
    pub session_id: String,
    pub engine: Option<String>,
    pub trigger_kind: String,
    pub from_message_index: i64,
    pub to_message_index: i64,
    pub last_message_hash: Option<String>,
    pub verdict: String,
    pub status: String,
    pub experiences_created: i64,
    pub skills_created: i64,
    pub rules_created: i64,
    pub duration_ms: i64,
    pub error_message: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDistillationCursor {
    pub session_id: String,
    pub last_message_index: i64,
    pub last_message_hash: Option<String>,
    pub last_run_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordDistillationRunInput {
    pub repository_path: String,
    pub session_id: String,
    pub engine: Option<String>,
    pub trigger_kind: Option<String>,
    pub from_message_index: i64,
    pub to_message_index: i64,
    pub last_message_hash: Option<String>,
    pub verdict: Option<String>,
    pub status: String,
    pub experiences_created: i64,
    pub skills_created: i64,
    pub rules_created: i64,
    pub duration_ms: i64,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectionAssetRef {
    pub asset_kind: String, // "experience" | "skill"
    pub asset_id: String,
    pub asset_revision: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordInjectionSnapshotInput {
    pub repository_path: String,
    pub session_id: String,
    pub turn_key: String,
    pub assets: Vec<InjectionAssetRef>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessAuditLogEntry {
    pub id: String,
    pub repository_path: String,
    pub event_type: String,
    pub asset_kind: Option<String>,
    pub asset_id: Option<String>,
    pub summary: String,
    pub detail: Value,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoHarnessHealthSummary {
    pub repository_path: String,
    pub experience_candidate_count: i64,
    pub experience_approved_count: i64,
    pub experience_verified_count: i64,
    pub experience_archived_count: i64,
    pub skill_draft_pending_count: i64,
    pub skill_installed_count: i64,
    pub rule_proposal_pending_count: i64,
    pub rule_proposal_applied_count: i64,
    pub total_pending_review_count: i64,
    pub total_helpful_hits: i64,
    pub total_harmful_hits: i64,
    pub hard_verified_attribution_count: i64,
    pub soft_attribution_count: i64,
    pub hard_verified_attribution_ratio: f64,
    pub static_rule_budgets: Vec<StaticRuleFileBudget>,
}

pub(crate) fn record_distillation_run(
    conn: &Connection,
    input: RecordDistillationRunInput,
) -> Result<DistillationRunRecord, String> {
    let id = new_id("hrun");
    let repo = normalize_repo_path(&input.repository_path);
    let now = now_ms();
    let trigger_kind = match input.trigger_kind.as_deref() {
        Some("manual") => "manual",
        _ => "auto",
    };
    let verdict = input.verdict.unwrap_or_else(|| "unknown".to_string());
    let status = match input.status.trim() {
        "completed" => "completed",
        "failed" => "failed",
        _ => "skipped",
    };

    conn.execute(
        "INSERT INTO harness_distillation_runs (
            id, repository_path, session_id, engine, trigger_kind,
            from_message_index, to_message_index, last_message_hash,
            verdict, status, experiences_created, skills_created, rules_created,
            duration_ms, error_message, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        params![
            id,
            repo,
            input.session_id,
            input.engine,
            trigger_kind,
            input.from_message_index,
            input.to_message_index,
            input.last_message_hash,
            verdict,
            status,
            input.experiences_created,
            input.skills_created,
            input.rules_created,
            input.duration_ms,
            input.error_message,
            now
        ],
    )
    .map_err(|e| format!("记录蒸馏运行失败: {e}"))?;

    if status == "completed" || status == "failed" {
        let total = input.experiences_created + input.skills_created + input.rules_created;
        let summary = if status == "failed" {
            format!(
                "会话 {} 蒸馏失败：{}",
                input.session_id,
                input.error_message.as_deref().unwrap_or("未知错误")
            )
        } else {
            format!(
                "会话 {} 蒸馏完成（{}）：新增 {} 条经验 / {} 个技能草稿 / {} 条规则提案",
                input.session_id,
                trigger_kind,
                input.experiences_created,
                input.skills_created,
                input.rules_created
            )
        };
        let _ = append_audit_log(
            conn,
            &repo,
            if status == "failed" {
                "distillation_failed"
            } else {
                "distillation_completed"
            },
            None,
            Some(&id),
            &summary,
            &json!({
                "sessionId": input.session_id,
                "verdict": verdict,
                "totalCreated": total,
                "durationMs": input.duration_ms
            }),
        );
    }

    Ok(DistillationRunRecord {
        id,
        repository_path: repo,
        session_id: input.session_id,
        engine: input.engine,
        trigger_kind: trigger_kind.to_string(),
        from_message_index: input.from_message_index,
        to_message_index: input.to_message_index,
        last_message_hash: input.last_message_hash,
        verdict,
        status: status.to_string(),
        experiences_created: input.experiences_created,
        skills_created: input.skills_created,
        rules_created: input.rules_created,
        duration_ms: input.duration_ms,
        error_message: input.error_message,
        created_at: now,
    })
}

pub(crate) fn get_session_distillation_cursor(
    conn: &Connection,
    repository_path: &str,
    session_id: &str,
) -> Result<SessionDistillationCursor, String> {
    let repo = normalize_repo_path(repository_path);
    let row = conn
        .query_row(
            "SELECT to_message_index, last_message_hash, created_at
             FROM harness_distillation_runs
             WHERE repository_path = ?1 AND session_id = ?2 AND status IN ('completed', 'skipped')
             ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![repo, session_id],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, i64>(2)?)),
        )
        .optional()
        .map_err(|e| format!("查询会话蒸馏游标失败: {e}"))?;

    match row {
        Some((idx, hash, ts)) => Ok(SessionDistillationCursor {
            session_id: session_id.to_string(),
            last_message_index: idx,
            last_message_hash: hash,
            last_run_at: Some(ts),
        }),
        None => Ok(SessionDistillationCursor {
            session_id: session_id.to_string(),
            last_message_index: 0,
            last_message_hash: None,
            last_run_at: None,
        }),
    }
}

pub(crate) fn list_distillation_runs(
    conn: &Connection,
    repository_path: &str,
    limit: i64,
) -> Result<Vec<DistillationRunRecord>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 200);
    let mut stmt = conn
        .prepare(
            "SELECT id, repository_path, session_id, engine, trigger_kind,
                    from_message_index, to_message_index, last_message_hash,
                    verdict, status, experiences_created, skills_created, rules_created,
                    duration_ms, error_message, created_at
             FROM harness_distillation_runs
             WHERE repository_path = ?1
             ORDER BY created_at DESC LIMIT ?2",
        )
        .map_err(|e| format!("查询蒸馏记录失败: {e}"))?;
    let rows = stmt
        .query_map(params![repo, safe_limit], |r| {
            Ok(DistillationRunRecord {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                session_id: r.get(2)?,
                engine: r.get(3)?,
                trigger_kind: r.get(4)?,
                from_message_index: r.get(5)?,
                to_message_index: r.get(6)?,
                last_message_hash: r.get(7)?,
                verdict: r.get(8)?,
                status: r.get(9)?,
                experiences_created: r.get(10)?,
                skills_created: r.get(11)?,
                rules_created: r.get(12)?,
                duration_ms: r.get(13)?,
                error_message: r.get(14)?,
                created_at: r.get(15)?,
            })
        })
        .map_err(|e| format!("读取蒸馏记录失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射蒸馏记录失败: {e}"))?;
    Ok(rows)
}

pub(crate) fn record_injection_snapshot(
    conn: &Connection,
    input: RecordInjectionSnapshotInput,
) -> Result<u32, String> {
    let repo = normalize_repo_path(&input.repository_path);
    if repo.is_empty() || input.session_id.trim().is_empty() || input.assets.is_empty() {
        return Ok(0);
    }
    let now = now_ms();
    crate::wise_db::in_write_tx(conn, |conn| {
        let mut stmt = conn
            .prepare_cached(
                "INSERT INTO harness_injection_attributions (
                    id, repository_path, session_id, turn_key, asset_kind, asset_id, asset_revision,
                    outcome, created_at, resolved_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, NULL)",
            )
            .map_err(|e| format!("预编译 Harness 注入快照语句失败: {e}"))?;
        let mut inserted: u32 = 0;
        for asset in &input.assets {
            let kind = match asset.asset_kind.trim() {
                "skill" => "skill",
                _ => "experience",
            };
            if asset.asset_id.trim().is_empty() {
                continue;
            }
            let id = new_id("hattr");
            stmt.execute(params![
                id,
                repo,
                input.session_id,
                input.turn_key,
                kind,
                asset.asset_id,
                asset.asset_revision,
                now
            ])
            .map_err(|e| format!("记录 Harness 注入快照失败: {e}"))?;
            inserted += 1;
        }
        Ok(inserted)
    })
}

/// 会话终态归因（测试用向后兼容入口，默认按硬证据结算）。
#[cfg(test)]
pub(crate) fn resolve_session_attribution(
    conn: &Connection,
    session_id: &str,
    outcome: &str,
) -> Result<u32, String> {
    resolve_session_attribution_with_evidence(conn, session_id, outcome, "hard_gate", None)
}

/// M1 硬/软证据分级归因：
/// - `evidence_source == "soft"`：禁止把仅对话结束误判为 `helpful`（自动降级为 `neutral`，仅计 hit、不推升 verified）；
/// - `evidence_source == "hard_gate"`：按硬验证门闸客观结果结算 `helpful`/`harmful`，并支持将同会话早先 `soft + neutral` 快照升级为硬归因而不重复累加 `hit_count`。
pub(crate) fn resolve_session_attribution_with_evidence(
    conn: &Connection,
    session_id: &str,
    outcome: &str,
    evidence_source: &str,
    verification_run_id: Option<&str>,
) -> Result<u32, String> {
    let normalized_source = match evidence_source.trim() {
        "hard_gate" => "hard_gate",
        _ => "soft",
    };
    let raw_outcome = match outcome.trim() {
        "helpful" | "success" => "helpful",
        "harmful" | "failure" => "harmful",
        _ => "neutral",
    };
    // 软归因禁止产出 helpful，防止自我投毒推升 verified
    let normalized_outcome = if normalized_source == "soft" && raw_outcome == "helpful" {
        "neutral"
    } else {
        raw_outcome
    };

    let rows: Vec<(String, String, String, bool)> = {
        let sql = if normalized_source == "hard_gate" {
            "SELECT id, asset_kind, asset_id, (resolved_at IS NOT NULL) AS was_resolved
             FROM harness_injection_attributions
             WHERE session_id = ?1
               AND (resolved_at IS NULL OR (evidence_source = 'soft' AND outcome = 'neutral'))"
        } else {
            "SELECT id, asset_kind, asset_id, 0 AS was_resolved
             FROM harness_injection_attributions
             WHERE session_id = ?1 AND resolved_at IS NULL"
        };
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| format!("查询待结算注入快照失败: {e}"))?;
        let mapped = stmt
            .query_map(params![session_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? != 0))
            })
            .map_err(|e| format!("读取待结算注入快照失败: {e}"))?;
        mapped
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("映射待结算注入快照失败: {e}"))?
    };

    if rows.is_empty() {
        return Ok(0);
    }

    let now = now_ms();
    crate::wise_db::in_write_tx(conn, |conn| {
        let mut updated_assets = std::collections::HashSet::new();
        let mut resolved_count: u32 = 0;

        for (attr_id, asset_kind, asset_id, was_resolved) in rows {
            {
                let mut upd = conn
                    .prepare_cached(
                        "UPDATE harness_injection_attributions
                         SET outcome = ?1, resolved_at = ?2, evidence_source = ?3, verification_run_id = ?4
                         WHERE id = ?5",
                    )
                    .map_err(|e| format!("预编译更新归因状态失败: {e}"))?;
                upd.execute(params![
                    normalized_outcome,
                    now,
                    normalized_source,
                    verification_run_id,
                    attr_id
                ])
                .map_err(|e| format!("更新归因状态失败: {e}"))?;
            }
            resolved_count += 1;

            // 同一次会话结算里对同一资产去重计次，避免多轮重复放大
            if asset_kind == "experience" && updated_assets.insert(asset_id.clone()) {
                let increment_hit = !was_resolved;
                let _ = apply_attribution_outcome_for_experience_with_hit_delta(
                    conn,
                    &asset_id,
                    normalized_outcome,
                    increment_hit,
                )?;
            }
        }

        Ok(resolved_count)
    })
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ResolveAttributionV2Input {
    pub repository_path: String,
    pub session_id: String,
    pub outcome: String,
    pub evidence_source: Option<String>,
    pub verification_run_id: Option<String>,
    pub loaded_skill_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttributionResolutionSummary {
    pub resolved_experiences: u32,
    pub resolved_skills: u32,
}

/// M2 统一归因结算（同时结算 experience 与 skill 遥测，覆盖注入目录与显式加载技能）。
pub(crate) fn resolve_session_attribution_v2(
    conn: &Connection,
    input: ResolveAttributionV2Input,
) -> Result<AttributionResolutionSummary, String> {
    let repo = normalize_repo_path(&input.repository_path);
    let source = match input.evidence_source.as_deref().map(str::trim) {
        Some("hard_gate") => "hard_gate",
        _ => "soft",
    };
    let raw_outcome = match input.outcome.trim() {
        "helpful" | "success" => "helpful",
        "harmful" | "failure" => "harmful",
        _ => "neutral",
    };
    let normalized_outcome = if source == "soft" && raw_outcome == "helpful" {
        "neutral"
    } else {
        raw_outcome
    };

    // 1. 先查询本会话注入过的 skill 资产（在更新 resolved_at 前捕获）
    let injected_skills: Vec<(String, bool)> = {
        let sql = if source == "hard_gate" {
            "SELECT DISTINCT asset_id, (resolved_at IS NOT NULL) AS was_resolved
             FROM harness_injection_attributions
             WHERE session_id = ?1 AND asset_kind = 'skill'
               AND (resolved_at IS NULL OR (evidence_source = 'soft' AND outcome = 'neutral'))"
        } else {
            "SELECT DISTINCT asset_id, 0 AS was_resolved
             FROM harness_injection_attributions
             WHERE session_id = ?1 AND asset_kind = 'skill' AND resolved_at IS NULL"
        };
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| format!("查询会话技能注入快照失败: {e}"))?;
        let mapped = stmt
            .query_map(params![input.session_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0))
            })
            .map_err(|e| format!("读取会话技能注入快照失败: {e}"))?;
        mapped
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("映射会话技能注入快照失败: {e}"))?
    };

    // 2. 结算全部快照行（含 experience 晋升/衰减）
    let resolved_total = resolve_session_attribution_with_evidence(
        conn,
        &input.session_id,
        normalized_outcome,
        source,
        input.verification_run_id.as_deref(),
    )?;

    // 3. 结算技能遥测（注入的技能 + 实际加载的技能去重合并）
    let loaded_set: std::collections::HashSet<String> = input
        .loaded_skill_ids
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut handled_skills = std::collections::HashSet::new();
    let mut resolved_skills = 0u32;

    for (skill_id, was_resolved) in injected_skills {
        let was_loaded = loaded_set.contains(&skill_id);
        super::skills::record_skill_attribution_outcome(
            conn,
            &repo,
            &skill_id,
            !was_resolved,
            was_loaded && !was_resolved,
            normalized_outcome,
            source,
        )?;
        handled_skills.insert(skill_id);
        resolved_skills += 1;
    }

    // Claude 原生发现或用户显式触发加载的技能（未经过目录注入快照）
    for skill_id in loaded_set {
        if handled_skills.insert(skill_id.clone()) {
            super::skills::record_skill_attribution_outcome(
                conn,
                &repo,
                &skill_id,
                false,
                true,
                normalized_outcome,
                source,
            )?;
            resolved_skills += 1;
        }
    }

    let resolved_experiences = resolved_total.saturating_sub(
        resolved_skills.min(resolved_total),
    );
    Ok(AttributionResolutionSummary {
        resolved_experiences,
        resolved_skills,
    })
}

pub(crate) fn list_audit_logs(
    conn: &Connection,
    repository_path: &str,
    limit: i64,
) -> Result<Vec<HarnessAuditLogEntry>, String> {
    let repo = normalize_repo_path(repository_path);
    let safe_limit = limit.clamp(1, 200);
    let mut stmt = conn
        .prepare(
            "SELECT id, repository_path, event_type, asset_kind, asset_id, summary, detail_json, created_at
             FROM harness_audit_logs
             WHERE repository_path = ?1
             ORDER BY created_at DESC LIMIT ?2",
        )
        .map_err(|e| format!("查询 Harness 审计日志失败: {e}"))?;
    let rows = stmt
        .query_map(params![repo, safe_limit], |r| {
            Ok(HarnessAuditLogEntry {
                id: r.get(0)?,
                repository_path: r.get(1)?,
                event_type: r.get(2)?,
                asset_kind: r.get(3)?,
                asset_id: r.get(4)?,
                summary: r.get(5)?,
                detail: parse_value_json(&r.get::<_, String>(6)?),
                created_at: r.get(7)?,
            })
        })
        .map_err(|e| format!("读取审计日志失败: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("映射审计日志失败: {e}"))?;
    Ok(rows)
}

/// 仅从 SQLite 聚合仓库级 Harness 健康度指标（单趟条件聚合替代 5 次独立扫描），
/// 将磁盘扫描（技能目录、静态规则预算）留给锁外步骤，避免持有 WiseDb Mutex 做文件 I/O。
pub(crate) fn get_repo_harness_health_db_only(
    conn: &Connection,
    repository_path: &str,
) -> Result<RepoHarnessHealthSummary, String> {
    let repo = normalize_repo_path(repository_path);
    let (
        experience_candidate_count,
        experience_approved_count,
        experience_verified_count,
        experience_archived_count,
        total_helpful_hits,
        total_harmful_hits,
    ): (i64, i64, i64, i64, i64, i64) = conn
        .query_row(
            "SELECT
                COALESCE(SUM(CASE WHEN trust = 'candidate' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN trust = 'approved' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN trust = 'verified' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN trust = 'archived' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(helpful_count), 0),
                COALESCE(SUM(harmful_count), 0)
             FROM experience_memories
             WHERE scope = 'repository' AND scope_key = ?1 AND deleted_at IS NULL",
            params![repo],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .unwrap_or((0, 0, 0, 0, 0, 0));

    let skill_draft_pending_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM harness_skill_drafts WHERE repository_path = ?1 AND status = 'pending'",
            params![repo],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let (rule_proposal_pending_count, rule_proposal_applied_count): (i64, i64) = conn
        .query_row(
            "SELECT
                COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN status = 'applied' THEN 1 ELSE 0 END), 0)
             FROM harness_rule_proposals
             WHERE repository_path = ?1",
            params![repo],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, 0));

    let (hard_verified_attribution_count, soft_attribution_count): (i64, i64) = conn
        .query_row(
            "SELECT
                COALESCE(SUM(CASE WHEN evidence_source = 'hard_gate' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN evidence_source != 'hard_gate' THEN 1 ELSE 0 END), 0)
             FROM harness_injection_attributions
             WHERE repository_path = ?1 AND resolved_at IS NOT NULL",
            params![repo],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, 0));
    let total_resolved_attrs = hard_verified_attribution_count + soft_attribution_count;
    let hard_verified_attribution_ratio = if total_resolved_attrs > 0 {
        (hard_verified_attribution_count as f64) / (total_resolved_attrs as f64)
    } else {
        0.0
    };

    let total_pending_review_count =
        experience_candidate_count + skill_draft_pending_count + rule_proposal_pending_count;

    Ok(RepoHarnessHealthSummary {
        repository_path: repo,
        experience_candidate_count,
        experience_approved_count,
        experience_verified_count,
        experience_archived_count,
        skill_draft_pending_count,
        skill_installed_count: 0,
        rule_proposal_pending_count,
        rule_proposal_applied_count,
        total_pending_review_count,
        total_helpful_hits,
        total_harmful_hits,
        hard_verified_attribution_count,
        soft_attribution_count,
        hard_verified_attribution_ratio,
        static_rule_budgets: Vec::new(),
    })
}

pub(crate) fn populate_repo_harness_health_fs(mut summary: RepoHarnessHealthSummary) -> RepoHarnessHealthSummary {
    summary.skill_installed_count = list_repo_skills_catalog(&summary.repository_path)
        .map(|v| v.len() as i64)
        .unwrap_or(0);
    summary.static_rule_budgets = inspect_repo_static_rule_budget(&summary.repository_path);
    summary
}

#[cfg(test)]
pub(crate) fn get_repo_harness_health(
    conn: &Connection,
    repository_path: &str,
) -> Result<RepoHarnessHealthSummary, String> {
    let summary = get_repo_harness_health_db_only(conn, repository_path)?;
    Ok(populate_repo_harness_health_fs(summary))
}
