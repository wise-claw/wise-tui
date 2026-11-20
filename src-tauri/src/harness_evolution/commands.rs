//! Harness 自进化 Tauri IPC 命令入口（全 async + spawn_blocking，不阻塞主线程）。

use rusqlite::Connection;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::wise_db::WiseDb;

use super::attribution::{
    self, DistillationRunRecord, HarnessAuditLogEntry, RecordDistillationRunInput,
    RecordInjectionSnapshotInput, RepoHarnessHealthSummary, SessionDistillationCursor,
};
use super::memory::{
    self, ConsolidateResult, CreateExperienceCandidateInput, ExperienceMemory,
    RetrieveExperiencesInput, RetrievedExperience, UpdateExperienceInput,
};
use super::rules::{
    self, CreateRuleProposalInput, HarnessRuleProposal, RuleProposalPreview,
};
use super::skills::{
    self, CreateSkillDraftInput, HarnessSkillDraft, RepoSkillCatalogEntry, SkillDraftPreview,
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
) -> Result<u32, String> {
    let count = run_db(&app, move |conn| {
        attribution::resolve_session_attribution(conn, &session_id, &outcome)
    })
    .await?;
    if count > 0 {
        emit_changed(&app, &repository_path);
    }
    Ok(count)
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
