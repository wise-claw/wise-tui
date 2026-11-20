//! Harness 自进化 Tauri IPC 命令入口（全 async + spawn_blocking，不阻塞主线程）。

use rusqlite::Connection;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::wise_db::WiseDb;

use super::arena::{
    self, AdoptArenaResult, CreateArenaRunInput, EngineRecommendation, HarnessArenaEntry,
    HarnessArenaRun, HarnessArenaRunDetail, UpdateArenaEntryInput, WorktreeDiffStat,
};
use super::attribution::{
    self, AttributionResolutionSummary, DistillationRunRecord, HarnessAuditLogEntry,
    RecordDistillationRunInput, RecordInjectionSnapshotInput, RepoHarnessHealthSummary,
    ResolveAttributionV2Input, SessionDistillationCursor,
};
use super::compiler::{
    self, CompilerSyncApplyResult, CompilerSyncPreview, CompilerTargetSpec,
};
use super::eval_gate::{
    self, CreateEvalRunInput, EvalWorktreeHandle, HarnessEvalCase, HarnessEvalCaseResult,
    HarnessEvalRun, HarnessEvalRunDetail, RecordEvalCaseResultInput, UpsertEvalCaseInput,
};
use super::memory::{
    self, ConsolidateResult, CreateExperienceCandidateInput, ExperienceMemory,
    RetrieveExperiencesInput, RetrievedExperience, UpdateExperienceInput,
};
use super::rules::{
    self, CreateRuleProposalInput, HarnessRuleProposal, RuleProposalPreview,
};
use super::skills::{
    self, CreateSkillDraftInput, HarnessSkillDraft, HarnessSkillMetric, RepoSkillCatalogEntry,
    SkillDraftPreview,
};
use super::verifier::{
    self, HarnessVerificationRun, RepoVerificationProfile, RunVerificationGateInput,
    SaveVerificationProfileInput, VerificationCheckSpec,
};

pub const HARNESS_EVOLUTION_CHANGED_EVENT: &str = "wise-harness-evolution-changed";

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
    .map_err(|e| format!("Harness 进化后台任务异常: {e}"))?
}

fn emit_changed(app: &AppHandle, repository_path: &str) {
    let _ = app.emit(
        HARNESS_EVOLUTION_CHANGED_EVENT,
        json!({ "repositoryPath": super::normalize_repo_path(repository_path) }),
    );
}

#[tauri::command]
pub(crate) async fn harness_create_or_consolidate_experience(
    app: AppHandle,
    input: CreateExperienceCandidateInput,
) -> Result<ConsolidateResult, String> {
    let repo = input.repository_path.clone();
    let res = run_db(&app, move |conn| memory::create_or_consolidate_experience(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(res)
}

#[tauri::command]
pub(crate) async fn harness_list_experiences(
    app: AppHandle,
    repository_path: String,
    trust_filter: Option<String>,
    include_deleted: Option<bool>,
    limit: Option<i64>,
) -> Result<Vec<ExperienceMemory>, String> {
    run_db(&app, move |conn| {
        memory::list_experiences(
            conn,
            &repository_path,
            trust_filter.as_deref(),
            include_deleted.unwrap_or(false),
            limit.unwrap_or(100),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_update_experience(
    app: AppHandle,
    input: UpdateExperienceInput,
) -> Result<ExperienceMemory, String> {
    let updated = run_db(&app, move |conn| memory::update_experience(conn, input)).await?;
    emit_changed(&app, &updated.scope_key);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_delete_experience(
    app: AppHandle,
    id: String,
    expected_revision: i64,
) -> Result<ExperienceMemory, String> {
    let updated = run_db(&app, move |conn| {
        memory::soft_delete_experience(conn, &id, expected_revision)
    })
    .await?;
    emit_changed(&app, &updated.scope_key);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_retrieve_experiences(
    app: AppHandle,
    input: RetrieveExperiencesInput,
) -> Result<Vec<RetrievedExperience>, String> {
    run_db(&app, move |conn| memory::retrieve_relevant_experiences(conn, input)).await
}

#[tauri::command]
pub(crate) async fn harness_run_stale_decay_sweep(
    app: AppHandle,
    repository_path: String,
) -> Result<u32, String> {
    let repo = repository_path.clone();
    let count = run_db(&app, move |conn| {
        memory::run_stale_decay_sweep(conn, &repository_path)
    })
    .await?;
    if count > 0 {
        emit_changed(&app, &repo);
    }
    Ok(count)
}

#[tauri::command]
pub(crate) async fn harness_create_skill_draft(
    app: AppHandle,
    input: CreateSkillDraftInput,
) -> Result<HarnessSkillDraft, String> {
    let repo = input.repository_path.clone();
    let draft = run_db(&app, move |conn| skills::create_skill_draft(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(draft)
}

#[tauri::command]
pub(crate) async fn harness_list_skill_drafts(
    app: AppHandle,
    repository_path: String,
    status_filter: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<HarnessSkillDraft>, String> {
    run_db(&app, move |conn| {
        skills::list_skill_drafts(
            conn,
            &repository_path,
            status_filter.as_deref(),
            limit.unwrap_or(100),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_preview_skill_draft(
    app: AppHandle,
    id: String,
) -> Result<SkillDraftPreview, String> {
    run_db(&app, move |conn| skills::preview_skill_draft(conn, &id)).await
}

#[tauri::command]
pub(crate) async fn harness_install_skill_draft(
    app: AppHandle,
    id: String,
    override_content: Option<String>,
) -> Result<HarnessSkillDraft, String> {
    let updated = run_db(&app, move |conn| {
        skills::install_skill_draft(conn, &id, override_content)
    })
    .await?;
    emit_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_reject_skill_draft(
    app: AppHandle,
    id: String,
) -> Result<HarnessSkillDraft, String> {
    let updated = run_db(&app, move |conn| skills::reject_skill_draft(conn, &id)).await?;
    emit_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_rollback_skill_draft(
    app: AppHandle,
    id: String,
) -> Result<HarnessSkillDraft, String> {
    let updated = run_db(&app, move |conn| skills::rollback_skill_draft(conn, &id)).await?;
    emit_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_list_repo_skills_catalog(
    repository_path: String,
) -> Result<Vec<RepoSkillCatalogEntry>, String> {
    tokio::task::spawn_blocking(move || skills::list_repo_skills_catalog(&repository_path))
        .await
        .map_err(|e| format!("扫描仓库技能目录异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn harness_create_rule_proposal(
    app: AppHandle,
    input: CreateRuleProposalInput,
) -> Result<HarnessRuleProposal, String> {
    let repo = input.repository_path.clone();
    let saved = run_db(&app, move |conn| rules::create_rule_proposal(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn harness_list_rule_proposals(
    app: AppHandle,
    repository_path: String,
    status_filter: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<HarnessRuleProposal>, String> {
    run_db(&app, move |conn| {
        rules::list_rule_proposals(
            conn,
            &repository_path,
            status_filter.as_deref(),
            limit.unwrap_or(100),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_preview_rule_proposal(
    app: AppHandle,
    id: String,
) -> Result<RuleProposalPreview, String> {
    run_db(&app, move |conn| rules::preview_rule_proposal(conn, &id)).await
}

#[tauri::command]
pub(crate) async fn harness_apply_rule_proposal(
    app: AppHandle,
    id: String,
    force_on_conflict: Option<bool>,
) -> Result<HarnessRuleProposal, String> {
    let updated = run_db(&app, move |conn| {
        rules::apply_rule_proposal(conn, &id, force_on_conflict.unwrap_or(false))
    })
    .await?;
    emit_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_reject_rule_proposal(
    app: AppHandle,
    id: String,
) -> Result<HarnessRuleProposal, String> {
    let updated = run_db(&app, move |conn| rules::reject_rule_proposal(conn, &id)).await?;
    emit_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_rollback_rule_proposal(
    app: AppHandle,
    id: String,
) -> Result<HarnessRuleProposal, String> {
    let updated = run_db(&app, move |conn| rules::rollback_rule_proposal(conn, &id)).await?;
    emit_changed(&app, &updated.repository_path);
    Ok(updated)
}

#[tauri::command]
pub(crate) async fn harness_promote_experience_to_rule(
    app: AppHandle,
    experience_id: String,
    target_rel_path: Option<String>,
) -> Result<HarnessRuleProposal, String> {
    let saved = run_db(&app, move |conn| {
        rules::promote_experience_to_rule_proposal(conn, &experience_id, target_rel_path)
    })
    .await?;
    emit_changed(&app, &saved.repository_path);
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn harness_record_distillation_run(
    app: AppHandle,
    input: RecordDistillationRunInput,
) -> Result<DistillationRunRecord, String> {
    let repo = input.repository_path.clone();
    let rec = run_db(&app, move |conn| attribution::record_distillation_run(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(rec)
}

#[tauri::command]
pub(crate) async fn harness_get_session_distillation_cursor(
    app: AppHandle,
    repository_path: String,
    session_id: String,
) -> Result<SessionDistillationCursor, String> {
    run_db(&app, move |conn| {
        attribution::get_session_distillation_cursor(conn, &repository_path, &session_id)
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_list_distillation_runs(
    app: AppHandle,
    repository_path: String,
    limit: Option<i64>,
) -> Result<Vec<DistillationRunRecord>, String> {
    run_db(&app, move |conn| {
        attribution::list_distillation_runs(conn, &repository_path, limit.unwrap_or(50))
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_record_injection_snapshot(
    app: AppHandle,
    input: RecordInjectionSnapshotInput,
) -> Result<u32, String> {
    run_db(&app, move |conn| attribution::record_injection_snapshot(conn, input)).await
}

#[tauri::command]
pub(crate) async fn harness_resolve_session_attribution(
    app: AppHandle,
    repository_path: String,
    session_id: String,
    outcome: String,
    evidence_source: Option<String>,
    verification_run_id: Option<String>,
) -> Result<u32, String> {
    let source = evidence_source.unwrap_or_else(|| "soft".to_string());
    let count = run_db(&app, move |conn| {
        attribution::resolve_session_attribution_with_evidence(
            conn,
            &session_id,
            &outcome,
            &source,
            verification_run_id.as_deref(),
        )
    })
    .await?;
    if count > 0 {
        emit_changed(&app, &repository_path);
    }
    Ok(count)
}

#[tauri::command]
pub(crate) async fn harness_detect_verification_checks(
    repository_path: String,
) -> Result<Vec<VerificationCheckSpec>, String> {
    crate::blocking_ipc::run_blocking("harness_detect_verification_checks", move || {
        Ok(verifier::detect_default_verification_checks(&repository_path))
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_get_verification_profile(
    app: AppHandle,
    repository_path: String,
) -> Result<RepoVerificationProfile, String> {
    run_db(&app, move |conn| {
        verifier::get_verification_profile(conn, &repository_path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_save_verification_profile(
    app: AppHandle,
    input: SaveVerificationProfileInput,
) -> Result<RepoVerificationProfile, String> {
    let repo = input.repository_path.clone();
    let saved = run_db(&app, move |conn| {
        verifier::save_verification_profile(conn, input)
    })
    .await?;
    emit_changed(&app, &repo);
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn harness_run_verification_gate(
    app: AppHandle,
    input: RunVerificationGateInput,
) -> Result<HarnessVerificationRun, String> {
    let repo_for_profile = input.repository_path.clone();
    let profile = run_db(&app, move |conn| {
        verifier::get_verification_profile(conn, &repo_for_profile)
    })
    .await?;
    let filter_ids = input.check_ids.clone();
    let selected_checks: Vec<VerificationCheckSpec> = profile
        .checks
        .into_iter()
        .filter(|c| {
            if let Some(ref ids) = filter_ids {
                ids.iter().any(|id| id == &c.id)
            } else {
                c.enabled
            }
        })
        .collect();
    if selected_checks.is_empty() {
        return Err("当前仓库未启用任何硬验证检查项，请先配置或勾选检查项".to_string());
    }
    let cwd = input
        .cwd_override
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&input.repository_path)
        .to_string();
    let executed = verifier::execute_gate_checks(cwd, selected_checks).await?;
    let repo = input.repository_path.clone();
    let session_id = input.session_id.clone();
    let trigger_kind = input
        .trigger_kind
        .clone()
        .unwrap_or_else(|| "manual".to_string());
    let resolve_attr = input.resolve_attribution.unwrap_or(true);
    let recorded = run_db(&app, move |conn| {
        let run = verifier::record_verification_run(
            conn,
            &repo,
            session_id.as_deref(),
            &trigger_kind,
            executed,
        )?;
        if resolve_attr {
            if let Some(sid) = session_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let outcome = if run.passed { "helpful" } else { "harmful" };
                let _ = attribution::resolve_session_attribution_with_evidence(
                    conn,
                    sid,
                    outcome,
                    "hard_gate",
                    Some(&run.id),
                )?;
            }
        }
        Ok(run)
    })
    .await?;
    emit_changed(&app, &recorded.repository_path);
    Ok(recorded)
}

#[tauri::command]
pub(crate) async fn harness_list_verification_runs(
    app: AppHandle,
    repository_path: String,
    session_id: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<HarnessVerificationRun>, String> {
    run_db(&app, move |conn| {
        verifier::list_verification_runs(
            conn,
            &repository_path,
            session_id.as_deref(),
            limit.unwrap_or(30),
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_list_skill_metrics(
    app: AppHandle,
    repository_path: String,
) -> Result<Vec<HarnessSkillMetric>, String> {
    run_db(&app, move |conn| skills::list_skill_metrics(conn, &repository_path)).await
}

#[tauri::command]
pub(crate) async fn harness_resolve_session_attribution_v2(
    app: AppHandle,
    input: ResolveAttributionV2Input,
) -> Result<AttributionResolutionSummary, String> {
    let repo = input.repository_path.clone();
    let res = run_db(&app, move |conn| {
        attribution::resolve_session_attribution_v2(conn, input)
    })
    .await?;
    if res.resolved_experiences > 0 || res.resolved_skills > 0 {
        emit_changed(&app, &repo);
    }
    Ok(res)
}

#[tauri::command]
pub(crate) async fn harness_retire_installed_skill(
    app: AppHandle,
    repository_path: String,
    skill_id: String,
) -> Result<HarnessSkillDraft, String> {
    let repo = repository_path.clone();
    let draft = run_db(&app, move |conn| {
        skills::retire_installed_skill(conn, &repository_path, &skill_id)
    })
    .await?;
    emit_changed(&app, &repo);
    Ok(draft)
}

#[tauri::command]
pub(crate) async fn harness_preview_compiler_sync(
    app: AppHandle,
    repository_path: String,
    targets: Option<Vec<CompilerTargetSpec>>,
) -> Result<Vec<CompilerSyncPreview>, String> {
    run_db(&app, move |conn| {
        compiler::preview_compiler_sync(conn, &repository_path, targets)
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_apply_compiler_sync(
    app: AppHandle,
    repository_path: String,
    targets: Option<Vec<CompilerTargetSpec>>,
    force_on_conflict: Option<bool>,
) -> Result<CompilerSyncApplyResult, String> {
    let repo = repository_path.clone();
    let res = run_db(&app, move |conn| {
        compiler::apply_compiler_sync(
            conn,
            &repository_path,
            targets,
            force_on_conflict.unwrap_or(false),
        )
    })
    .await?;
    if !res.applied_targets.is_empty() {
        emit_changed(&app, &repo);
    }
    Ok(res)
}

#[tauri::command]
pub(crate) async fn harness_rollback_compiler_sync(
    app: AppHandle,
    repository_path: String,
    sync_batch_id: String,
) -> Result<u32, String> {
    let repo = repository_path.clone();
    let restored = run_db(&app, move |conn| {
        compiler::rollback_compiler_sync(conn, &repository_path, &sync_batch_id)
    })
    .await?;
    if restored > 0 {
        emit_changed(&app, &repo);
    }
    Ok(restored)
}

#[tauri::command]
pub(crate) async fn harness_upsert_eval_case(
    app: AppHandle,
    input: UpsertEvalCaseInput,
) -> Result<HarnessEvalCase, String> {
    let repo = input.repository_path.clone();
    let saved = run_db(&app, move |conn| eval_gate::upsert_eval_case(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(saved)
}

#[tauri::command]
pub(crate) async fn harness_list_eval_cases(
    app: AppHandle,
    repository_path: String,
) -> Result<Vec<HarnessEvalCase>, String> {
    run_db(&app, move |conn| eval_gate::list_eval_cases(conn, &repository_path)).await
}

#[tauri::command]
pub(crate) async fn harness_delete_eval_case(
    app: AppHandle,
    id: String,
) -> Result<bool, String> {
    run_db(&app, move |conn| eval_gate::delete_eval_case(conn, &id)).await
}

#[tauri::command]
pub(crate) async fn harness_create_eval_run(
    app: AppHandle,
    input: CreateEvalRunInput,
) -> Result<HarnessEvalRun, String> {
    let repo = input.repository_path.clone();
    let run = run_db(&app, move |conn| eval_gate::create_eval_run(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(run)
}

#[tauri::command]
pub(crate) async fn harness_record_eval_case_result(
    app: AppHandle,
    input: RecordEvalCaseResultInput,
) -> Result<HarnessEvalCaseResult, String> {
    run_db(&app, move |conn| eval_gate::record_eval_case_result(conn, input)).await
}

#[tauri::command]
pub(crate) async fn harness_finalize_eval_run(
    app: AppHandle,
    eval_run_id: String,
    final_status: String,
) -> Result<HarnessEvalRun, String> {
    let run = run_db(&app, move |conn| {
        eval_gate::finalize_eval_run(conn, &eval_run_id, &final_status)
    })
    .await?;
    emit_changed(&app, &run.repository_path);
    Ok(run)
}

#[tauri::command]
pub(crate) async fn harness_cancel_eval_run(
    app: AppHandle,
    eval_run_id: String,
) -> Result<bool, String> {
    run_db(&app, move |conn| eval_gate::cancel_eval_run(conn, &eval_run_id)).await
}

#[tauri::command]
pub(crate) async fn harness_list_eval_runs(
    app: AppHandle,
    repository_path: String,
    limit: Option<i64>,
) -> Result<Vec<HarnessEvalRun>, String> {
    run_db(&app, move |conn| {
        eval_gate::list_eval_runs(conn, &repository_path, limit.unwrap_or(20))
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_get_eval_run_detail(
    app: AppHandle,
    eval_run_id: String,
) -> Result<HarnessEvalRunDetail, String> {
    run_db(&app, move |conn| eval_gate::get_eval_run_detail(conn, &eval_run_id)).await
}

#[tauri::command]
pub(crate) async fn harness_prepare_eval_worktree(
    app: AppHandle,
    repository_path: String,
    base_commit: Option<String>,
    slug: String,
    apply_candidate: Option<bool>,
    target_kind: Option<String>,
    target_id: Option<String>,
) -> Result<EvalWorktreeHandle, String> {
    let handle = crate::blocking_ipc::run_blocking("harness_prepare_eval_worktree", move || {
        eval_gate::create_temp_eval_worktree_blocking(
            &repository_path,
            base_commit.as_deref(),
            &slug,
        )
    })
    .await?;
    if apply_candidate.unwrap_or(false) {
        let wt_path = handle.worktree_path.clone();
        let kind = target_kind.unwrap_or_else(|| "manual_suite".to_string());
        run_db(&app, move |conn| {
            eval_gate::apply_candidate_overlay_to_worktree(
                conn,
                &wt_path,
                &kind,
                target_id.as_deref(),
            )
        })
        .await?;
    }
    Ok(handle)
}

#[tauri::command]
pub(crate) async fn harness_cleanup_eval_worktree(
    repo_root: String,
    worktree_path: String,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("harness_cleanup_eval_worktree", move || {
        eval_gate::cleanup_temp_eval_worktree_blocking(&repo_root, &worktree_path)
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_create_arena_run(
    app: AppHandle,
    input: CreateArenaRunInput,
) -> Result<HarnessArenaRunDetail, String> {
    let repo = input.repository_path.clone();
    let detail = run_db(&app, move |conn| arena::create_arena_run(conn, input)).await?;
    emit_changed(&app, &repo);
    Ok(detail)
}

#[tauri::command]
pub(crate) async fn harness_prepare_arena_worktree(
    repository_path: String,
    base_commit: String,
    branch_name: String,
    worktree_path: String,
) -> Result<(), String> {
    crate::blocking_ipc::run_blocking("harness_prepare_arena_worktree", move || {
        arena::prepare_arena_worktree_blocking(
            &repository_path,
            &base_commit,
            &branch_name,
            &worktree_path,
        )
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_collect_worktree_diff_stat(
    worktree_path: String,
) -> Result<WorktreeDiffStat, String> {
    crate::blocking_ipc::run_blocking("harness_collect_worktree_diff_stat", move || {
        Ok(arena::collect_worktree_diff_stat_blocking(&worktree_path))
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_update_arena_entry(
    app: AppHandle,
    input: UpdateArenaEntryInput,
) -> Result<HarnessArenaEntry, String> {
    run_db(&app, move |conn| arena::update_arena_entry(conn, input)).await
}

#[tauri::command]
pub(crate) async fn harness_finalize_arena_run(
    app: AppHandle,
    arena_run_id: String,
    status: String,
) -> Result<HarnessArenaRunDetail, String> {
    let detail = run_db(&app, move |conn| {
        arena::finalize_arena_run(conn, &arena_run_id, &status)
    })
    .await?;
    emit_changed(&app, &detail.run.repository_path);
    Ok(detail)
}

#[tauri::command]
pub(crate) async fn harness_cleanup_arena_run_worktrees(
    app: AppHandle,
    arena_run_id: String,
) -> Result<u32, String> {
    let detail = run_db(&app, move |conn| arena::get_arena_run_detail(conn, &arena_run_id)).await?;
    crate::blocking_ipc::run_blocking("harness_cleanup_arena_run_worktrees", move || {
        Ok(arena::cleanup_arena_entries_worktrees_blocking(
            &detail.run.repository_path,
            &detail.entries,
        ))
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_adopt_arena_winner(
    app: AppHandle,
    arena_run_id: String,
    winner_entry_id: String,
    strategy: Option<String>,
) -> Result<AdoptArenaResult, String> {
    let strat = if strategy.as_deref() == Some("cherry_pick") {
        "cherry_pick".to_string()
    } else {
        "merge".to_string()
    };
    let run_id_fetch = arena_run_id.clone();
    let detail = run_db(&app, move |conn| arena::get_arena_run_detail(conn, &run_id_fetch)).await?;
    let winner = detail
        .entries
        .iter()
        .find(|e| e.id == winner_entry_id)
        .cloned()
        .ok_or_else(|| format!("Arena 参赛条目不存在: {winner_entry_id}"))?;

    let repo_git = detail.run.repository_path.clone();
    let winner_git = winner.clone();
    let entries_git = detail.entries.clone();
    let strat_git = strat.clone();
    let cleaned = crate::blocking_ipc::run_blocking("harness_adopt_arena_winner", move || {
        arena::adopt_arena_winner_blocking(&repo_git, &winner_git, &entries_git, &strat_git)
    })
    .await?;

    let run_id_db = arena_run_id.clone();
    let strat_db = strat.clone();
    run_db(&app, move |conn| {
        arena::record_arena_winner_in_db(conn, &run_id_db, &winner, &strat_db)
    })
    .await?;
    emit_changed(&app, &detail.run.repository_path);
    Ok(AdoptArenaResult {
        arena_run_id,
        winner_entry_id,
        strategy: strat,
        cleaned_worktrees: cleaned,
    })
}

#[tauri::command]
pub(crate) async fn harness_list_arena_runs(
    app: AppHandle,
    repository_path: String,
    limit: Option<i64>,
) -> Result<Vec<HarnessArenaRun>, String> {
    run_db(&app, move |conn| {
        arena::list_arena_runs(conn, &repository_path, limit.unwrap_or(20))
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_get_arena_run_detail(
    app: AppHandle,
    arena_run_id: String,
) -> Result<HarnessArenaRunDetail, String> {
    run_db(&app, move |conn| arena::get_arena_run_detail(conn, &arena_run_id)).await
}

#[tauri::command]
pub(crate) async fn harness_recommend_engines(
    app: AppHandle,
    repository_path: String,
    task_category: Option<String>,
) -> Result<Vec<EngineRecommendation>, String> {
    run_db(&app, move |conn| {
        arena::recommend_engines(conn, &repository_path, task_category.as_deref())
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_list_audit_logs(
    app: AppHandle,
    repository_path: String,
    limit: Option<i64>,
) -> Result<Vec<HarnessAuditLogEntry>, String> {
    run_db(&app, move |conn| {
        attribution::list_audit_logs(conn, &repository_path, limit.unwrap_or(80))
    })
    .await
}

#[tauri::command]
pub(crate) async fn harness_get_repo_health(
    app: AppHandle,
    repository_path: String,
) -> Result<RepoHarnessHealthSummary, String> {
    let summary = run_db(&app, move |conn| {
        attribution::get_repo_harness_health_db_only(conn, &repository_path)
    })
    .await?;
    crate::blocking_ipc::run_blocking("harness_get_repo_health_fs", move || {
        Ok(attribution::populate_repo_harness_health_fs(summary))
    })
    .await
}
