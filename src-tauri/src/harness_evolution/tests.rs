use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::json;

use crate::wise_db::open_migrated_test_connection;

use super::attribution::{
    get_repo_harness_health, get_session_distillation_cursor, list_audit_logs,
    record_distillation_run, record_injection_snapshot, resolve_session_attribution,
    InjectionAssetRef, RecordDistillationRunInput, RecordInjectionSnapshotInput,
};
use super::memory::{
    create_or_consolidate_experience, list_experiences, retrieve_relevant_experiences,
    soft_delete_experience, update_experience, CreateExperienceCandidateInput,
    RetrieveExperiencesInput, UpdateExperienceInput,
};
use super::rules::{
    apply_rule_proposal, create_rule_proposal, preview_rule_proposal,
    promote_experience_to_rule_proposal, rollback_rule_proposal, validate_rule_target_rel_path,
    CreateRuleProposalInput,
};
use super::skills::{
    create_skill_draft, install_skill_draft, list_repo_skills_catalog, preview_skill_draft,
    rollback_skill_draft, CreateSkillDraftInput,
};

static TEST_ENV_LOCK: Mutex<()> = Mutex::new(());

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "wise_harness_evo_{label}_{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn experience_crud_cas_consolidate_and_retrieve_cjk_and_paths() {
    let conn = open_migrated_test_connection();
    let repo = "/tmp/demo-repo-speech";

    let first = create_or_consolidate_experience(
        &conn,
        CreateExperienceCandidateInput {
            repository_path: repo.to_string(),
            kind: "pitfall".to_string(),
            outcome: Some("success".to_string()),
            title: "语音起录不能串行等待权限和后端会话".to_string(),
            description: "按下快捷键立即开麦预滚，避免丢失开头音频".to_string(),
            content: "先开麦写入 4 秒预滚缓冲，后端会话就绪后冲刷头部音频，并缓存麦克风权限结果。"
                .to_string(),
            related_paths: vec!["src/hooks/useComposerSpeechDictation.ts".to_string()],
            tags: vec!["speech".to_string(), "audio".to_string()],
            evidence: Some(json!({ "testsPassed": 29 })),
            source_session_id: Some("sess_speech_1".to_string()),
            source_engine: Some("codex-rpc".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(first.action, "created");
    assert_eq!(first.memory.trust, "candidate");
    assert_eq!(first.memory.revision, 1);

    // 重复沉淀同标题经验 -> 自动合并而非新建
    let dup = create_or_consolidate_experience(
        &conn,
        CreateExperienceCandidateInput {
            repository_path: repo.to_string(),
            kind: "pitfall".to_string(),
            outcome: Some("success".to_string()),
            title: "语音起录不能串行等待权限和后端会话".to_string(),
            description: "按下快捷键立即开麦预滚，避免丢失开头 0.5-1s 音频".to_string(),
            content: "先开麦写入 4 秒预滚缓冲，后端会话就绪后冲刷头部音频，并缓存麦克风权限结果，跳过每次探测。"
                .to_string(),
            related_paths: vec!["src/services/composerMicrophone.ts".to_string()],
            tags: vec!["latency".to_string()],
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(dup.action, "merged");
    assert_eq!(dup.memory.id, first.memory.id);
    assert_eq!(dup.memory.revision, 2);
    assert_eq!(dup.memory.related_paths.len(), 2);

    // candidate 态不会被检索注入
    let before_approve = retrieve_relevant_experiences(
        &conn,
        RetrieveExperiencesInput {
            repository_path: repo.to_string(),
            query: "语音快捷键立即说话丢字".to_string(),
            touched_paths: vec!["src/hooks/useComposerSpeechDictation.ts".to_string()],
            top_k: Some(3),
            max_tokens: None,
        },
    )
    .unwrap();
    assert!(before_approve.is_empty());

    // CAS 冲突保护
    let conflict = update_experience(
        &conn,
        UpdateExperienceInput {
            id: dup.memory.id.clone(),
            expected_revision: 1,
            trust: Some("approved".to_string()),
            ..Default::default()
        },
    );
    assert!(conflict.is_err());

    // 批准生效
    let approved = update_experience(
        &conn,
        UpdateExperienceInput {
            id: dup.memory.id.clone(),
            expected_revision: 2,
            trust: Some("approved".to_string()),
            change_note: Some("审阅批准".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(approved.trust, "approved");
    assert_eq!(approved.revision, 3);

    // 批准后按中文语义 + 路径精准召回
    let hits = retrieve_relevant_experiences(
        &conn,
        RetrieveExperiencesInput {
            repository_path: repo.to_string(),
            query: "语音快捷键立即说话不准".to_string(),
            touched_paths: vec!["src/hooks/useComposerSpeechDictation.ts".to_string()],
            top_k: Some(3),
            max_tokens: None,
        },
    )
    .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].memory.id, approved.id);
    assert!(!hits[0].matched_paths.is_empty());

    // 软删后不再出现在列表与检索
    let deleted = soft_delete_experience(&conn, &approved.id, approved.revision).unwrap();
    assert!(deleted.deleted_at.is_some());
    assert!(list_experiences(&conn, repo, None, false, 50).unwrap().is_empty());
}

#[test]
fn attribution_auto_promotes_verified_and_auto_decays_harmful() {
    let conn = open_migrated_test_connection();
    let repo = "/tmp/demo-repo-attr";

    let created = create_or_consolidate_experience(
        &conn,
        CreateExperienceCandidateInput {
            repository_path: repo.to_string(),
            kind: "strategy".to_string(),
            title: "先跑定向单测再全量构建".to_string(),
            description: "缩短验证反馈时间".to_string(),
            content: "修改单个 service 后先执行 bun test 对应文件，再跑 tsc --noEmit。".to_string(),
            trust: Some("approved".to_string()),
            ..Default::default()
        },
    )
    .unwrap();

    for i in 1..=3 {
        let sid = format!("sess_ok_{i}");
        record_injection_snapshot(
            &conn,
            RecordInjectionSnapshotInput {
                repository_path: repo.to_string(),
                session_id: sid.clone(),
                turn_key: format!("turn_{i}"),
                assets: vec![InjectionAssetRef {
                    asset_kind: "experience".to_string(),
                    asset_id: created.memory.id.clone(),
                    asset_revision: 1,
                }],
            },
        )
        .unwrap();
        let resolved = resolve_session_attribution(&conn, &sid, "helpful").unwrap();
        assert_eq!(resolved, 1);
    }

    let list = list_experiences(&conn, repo, Some("verified"), false, 10).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].helpful_count, 3);
    assert_eq!(list[0].trust, "verified");

    // 连续 2 次 harmful 自动归档
    for i in 1..=2 {
        let sid = format!("sess_bad_{i}");
        record_injection_snapshot(
            &conn,
            RecordInjectionSnapshotInput {
                repository_path: repo.to_string(),
                session_id: sid.clone(),
                turn_key: format!("bad_{i}"),
                assets: vec![InjectionAssetRef {
                    asset_kind: "experience".to_string(),
                    asset_id: created.memory.id.clone(),
                    asset_revision: 2,
                }],
            },
        )
        .unwrap();
        resolve_session_attribution(&conn, &sid, "harmful").unwrap();
    }
    let archived = list_experiences(&conn, repo, Some("archived"), false, 10).unwrap();
    assert_eq!(archived.len(), 1);
    assert_eq!(archived[0].harmful_count, 2);
}

#[test]
fn skill_draft_gate_install_catalog_and_rollback() {
    let _guard = TEST_ENV_LOCK.lock().unwrap();
    let wise_tmp = make_temp_dir("wise_data_skills");
    let repo_tmp = make_temp_dir("repo_skills");
    std::env::set_var("WISE_TEST_DATA_DIR", &wise_tmp);

    let conn = open_migrated_test_connection();
    let repo = repo_tmp.to_string_lossy().to_string();

    // 非法名称被门闸拦截
    let bad = create_skill_draft(
        &conn,
        CreateSkillDraftInput {
            repository_path: repo.clone(),
            skill_id: "../escape".to_string(),
            description: "bad".to_string(),
            body_markdown: "body".to_string(),
            ..Default::default()
        },
    );
    assert!(bad.is_err());

    let draft = create_skill_draft(
        &conn,
        CreateSkillDraftInput {
            repository_path: repo.clone(),
            skill_id: "verify-speech-dictation".to_string(),
            description: "修改语音输入链路后执行类型检查与定向单测。仅在改语音模块时触发。".to_string(),
            body_markdown: "## 步骤\n1. 运行 `bunx tsc -p tsconfig.app.json --noEmit`\n2. 运行 `bun test src/services/composerMicrophone`"
                .to_string(),
            rationale: Some("沉淀语音验证步骤".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(draft.status, "pending");

    let preview = preview_skill_draft(&conn, &draft.id).unwrap();
    assert!(preview.installed_content.is_none());
    assert!(preview.draft_content.contains("verify-speech-dictation"));

    let installed = install_skill_draft(&conn, &draft.id, None).unwrap();
    assert_eq!(installed.status, "installed");
    let installed_file = repo_tmp.join(".claude/skills/verify-speech-dictation/SKILL.md");
    assert!(installed_file.is_file());

    // 扫描仓库 Level-1 技能目录
    let catalog = list_repo_skills_catalog(&repo).unwrap();
    assert_eq!(catalog.len(), 1);
    assert_eq!(catalog[0].skill_id, "verify-speech-dictation");
    assert!(catalog[0].description.contains("语音输入"));

    // 回滚移除新安装的技能
    let rolled = rollback_skill_draft(&conn, &draft.id).unwrap();
    assert_eq!(rolled.status, "rolled_back");
    assert!(!installed_file.exists());

    std::env::remove_var("WISE_TEST_DATA_DIR");
    let _ = fs::remove_dir_all(&wise_tmp);
    let _ = fs::remove_dir_all(&repo_tmp);
}

#[test]
fn rule_proposal_whitelist_conflict_apply_and_rollback() {
    let _guard = TEST_ENV_LOCK.lock().unwrap();
    let wise_tmp = make_temp_dir("wise_data_rules");
    let repo_tmp = make_temp_dir("repo_rules");
    std::env::set_var("WISE_TEST_DATA_DIR", &wise_tmp);

    // 白名单校验
    assert!(validate_rule_target_rel_path("AGENTS.md").is_ok());
    assert!(validate_rule_target_rel_path("CLAUDE.md").is_ok());
    assert!(validate_rule_target_rel_path(".claude/rules/speech-pipeline.md").is_ok());
    assert!(validate_rule_target_rel_path("src/main.ts").is_err());
    assert!(validate_rule_target_rel_path("../AGENTS.md").is_err());

    let agents_path = repo_tmp.join("AGENTS.md");
    fs::write(&agents_path, "# Repo Rules\n\nInitial rule.\n").unwrap();

    let conn = open_migrated_test_connection();
    let repo = repo_tmp.to_string_lossy().to_string();

    let prop = create_rule_proposal(
        &conn,
        CreateRuleProposalInput {
            repository_path: repo.clone(),
            target_rel_path: "AGENTS.md".to_string(),
            operation: "append_section".to_string(),
            section_heading: Some("语音输入约定".to_string()),
            proposed_content: "- 语音起录必须采用先开麦预滚 + 权限缓存，禁止串行等待后端会话。".to_string(),
            rationale: Some("高频回归约定".to_string()),
            ..Default::default()
        },
    )
    .unwrap();

    // 模拟外部并发修改 -> 冲突拦截
    fs::write(&agents_path, "# Repo Rules\n\nEdited externally.\n").unwrap();
    let preview = preview_rule_proposal(&conn, &prop.id).unwrap();
    assert!(preview.has_conflict);
    assert!(apply_rule_proposal(&conn, &prop.id, false).is_err());

    // 强制确认后应用 + 备份
    let applied = apply_rule_proposal(&conn, &prop.id, true).unwrap();
    assert_eq!(applied.status, "applied");
    let after_text = fs::read_to_string(&agents_path).unwrap();
    assert!(after_text.contains("Edited externally."));
    assert!(after_text.contains("语音输入约定"));

    // 一键回滚恢复到应用前原文
    let rolled = rollback_rule_proposal(&conn, &prop.id).unwrap();
    assert_eq!(rolled.status, "rolled_back");
    let restored_text = fs::read_to_string(&agents_path).unwrap();
    assert_eq!(restored_text, "# Repo Rules\n\nEdited externally.\n");

    // 经验一键晋升为规则提案
    let exp = create_or_consolidate_experience(
        &conn,
        CreateExperienceCandidateInput {
            repository_path: repo.clone(),
            kind: "verification_cmd".to_string(),
            title: "前端类型检查命令".to_string(),
            description: "修改 TS 后执行".to_string(),
            content: "执行 bunx tsc -p tsconfig.app.json --noEmit。".to_string(),
            trust: Some("verified".to_string()),
            ..Default::default()
        },
    )
    .unwrap();
    let promoted = promote_experience_to_rule_proposal(&conn, &exp.memory.id, None).unwrap();
    assert_eq!(promoted.target_rel_path, ".claude/rules/harness-learned.md");

    // 蒸馏游标与健康度统计
    record_distillation_run(
        &conn,
        RecordDistillationRunInput {
            repository_path: repo.clone(),
            session_id: "sess_1".to_string(),
            engine: Some("codex-rpc".to_string()),
            trigger_kind: Some("auto".to_string()),
            from_message_index: 0,
            to_message_index: 6,
            last_message_hash: Some("abc123".to_string()),
            verdict: Some("success".to_string()),
            status: "completed".to_string(),
            experiences_created: 1,
            skills_created: 0,
            rules_created: 0,
            duration_ms: 820,
            error_message: None,
        },
    )
    .unwrap();
    let cursor = get_session_distillation_cursor(&conn, &repo, "sess_1").unwrap();
    assert_eq!(cursor.last_message_index, 6);

    let health = get_repo_harness_health(&conn, &repo).unwrap();
    assert_eq!(health.experience_verified_count, 1);
    assert_eq!(health.rule_proposal_pending_count, 1);
    assert!(!list_audit_logs(&conn, &repo, 20).unwrap().is_empty());

    std::env::remove_var("WISE_TEST_DATA_DIR");
    let _ = fs::remove_dir_all(&wise_tmp);
    let _ = fs::remove_dir_all(&repo_tmp);
}

#[test]
fn soft_attribution_never_promotes_verified_and_hard_gate_upgrades_without_double_hit() {
    let conn = open_migrated_test_connection();
    let repo = "/tmp/demo-repo-hard-attr";

    let created = create_or_consolidate_experience(
        &conn,
        CreateExperienceCandidateInput {
            repository_path: repo.to_string(),
            kind: "strategy".to_string(),
            title: "硬验证驱动晋升测试".to_string(),
            description: "仅硬验证通过可累加 helpful".to_string(),
            content: "运行硬验证门闸通过后再推进 verified。".to_string(),
            trust: Some("approved".to_string()),
            ..Default::default()
        },
    )
    .unwrap();

    record_injection_snapshot(
        &conn,
        RecordInjectionSnapshotInput {
            repository_path: repo.to_string(),
            session_id: "sess_m1_1".to_string(),
            turn_key: "turn_1".to_string(),
            assets: vec![InjectionAssetRef {
                asset_kind: "experience".to_string(),
                asset_id: created.memory.id.clone(),
                asset_revision: 1,
            }],
        },
    )
    .unwrap();

    // 软归因即使传 helpful 也会被强制降级为 neutral：hit + 1，helpful 保持 0
    let soft_n = super::attribution::resolve_session_attribution_with_evidence(
        &conn,
        "sess_m1_1",
        "helpful",
        "soft",
        None,
    )
    .unwrap();
    assert_eq!(soft_n, 1);

    let after_soft = list_experiences(&conn, repo, None, false, 10).unwrap();
    assert_eq!(after_soft[0].hit_count, 1);
    assert_eq!(after_soft[0].helpful_count, 0);
    assert_eq!(after_soft[0].trust, "approved");

    // 随后同会话执行硬验证门闸通过 -> 升级为 hard_gate + helpful，且不重复累加 hit_count
    let run = super::verifier::record_verification_run(
        &conn,
        repo,
        Some("sess_m1_1"),
        "manual",
        super::verifier::ExecutedGatePayload {
            cwd: repo.to_string(),
            head_commit: Some("deadbeef".to_string()),
            dirty: false,
            passed: true,
            required_failed_count: 0,
            duration_ms: 420,
            checks_result: vec![],
        },
    )
    .unwrap();

    let hard_n = super::attribution::resolve_session_attribution_with_evidence(
        &conn,
        "sess_m1_1",
        "helpful",
        "hard_gate",
        Some(&run.id),
    )
    .unwrap();
    assert_eq!(hard_n, 1);

    let after_hard = list_experiences(&conn, repo, None, false, 10).unwrap();
    assert_eq!(after_hard[0].hit_count, 1);
    assert_eq!(after_hard[0].helpful_count, 1);

    let health = get_repo_harness_health(&conn, repo).unwrap();
    assert_eq!(health.hard_verified_attribution_count, 1);
    assert_eq!(health.soft_attribution_count, 0);
    assert!((health.hard_verified_attribution_ratio - 1.0).abs() < 1e-6);
}

#[test]
fn verification_profile_detect_save_and_history() {
    let repo_tmp = make_temp_dir("repo_verify_detect");
    fs::write(
        repo_tmp.join("package.json"),
        r#"{"name":"demo","scripts":{"test":"bun test","typecheck":"tsc --noEmit"}}"#,
    )
    .unwrap();
    fs::write(repo_tmp.join("bun.lock"), "").unwrap();

    let repo = repo_tmp.to_string_lossy().to_string();
    let detected = super::verifier::detect_default_verification_checks(&repo);
    assert!(detected.iter().any(|c| c.command.as_deref() == Some("bun test")));
    assert!(detected
        .iter()
        .any(|c| c.command.as_deref() == Some("bun run typecheck")));
    assert!(detected.iter().any(|c| c.kind == "ocr"));

    let conn = open_migrated_test_connection();
    let saved = super::verifier::save_verification_profile(
        &conn,
        super::verifier::SaveVerificationProfileInput {
            repository_path: repo.clone(),
            enabled: true,
            auto_run_on_session_settled: true,
            checks: detected,
        },
    )
    .unwrap();
    assert!(saved.enabled);
    assert!(saved.auto_run_on_session_settled);

    let loaded = super::verifier::get_verification_profile(&conn, &repo).unwrap();
    assert_eq!(loaded.checks.len(), saved.checks.len());

    let run = super::verifier::record_verification_run(
        &conn,
        &repo,
        Some("sess_v1"),
        "session_settled",
        super::verifier::ExecutedGatePayload {
            cwd: repo.clone(),
            head_commit: None,
            dirty: true,
            passed: false,
            required_failed_count: 1,
            duration_ms: 1200,
            checks_result: vec![],
        },
    )
    .unwrap();
    assert!(!run.passed);

    let runs = super::verifier::list_verification_runs(&conn, &repo, Some("sess_v1"), 10).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].id, run.id);

    let _ = fs::remove_dir_all(&repo_tmp);
}

#[test]
fn compiler_sync_preserves_handwritten_content_detects_conflict_and_rolls_back() {
    let _guard = TEST_ENV_LOCK.lock().unwrap();
    let wise_tmp = make_temp_dir("wise_data_compiler");
    let repo_tmp = make_temp_dir("repo_compiler");
    std::env::set_var("WISE_TEST_DATA_DIR", &wise_tmp);

    let agents_path = repo_tmp.join("AGENTS.md");
    fs::write(&agents_path, "# My Custom Rules\n\nKeep this handwritten section.\n").unwrap();

    let conn = open_migrated_test_connection();
    let repo = repo_tmp.to_string_lossy().to_string();

    create_or_consolidate_experience(
        &conn,
        CreateExperienceCandidateInput {
            repository_path: repo.clone(),
            kind: "pitfall".to_string(),
            title: "禁止在持有 DB 锁时做文件 IO".to_string(),
            description: "避免阻塞 IPC".to_string(),
            content: "SQLite 聚合查询与磁盘扫描分离执行。".to_string(),
            related_paths: vec!["packages/core/db/lock.rs".to_string()],
            trust: Some("verified".to_string()),
            ..Default::default()
        },
    )
    .unwrap();

    let previews = super::compiler::preview_compiler_sync(&conn, &repo, None).unwrap();
    assert_eq!(previews.len(), 3);
    let cursor_prev = previews
        .iter()
        .find(|p| p.target_engine == "cursor")
        .unwrap();
    assert!(cursor_prev.proposed_content.contains("alwaysApply: false"));
    assert!(cursor_prev.proposed_content.contains("<!-- wise-harness:begin -->"));

    let applied = super::compiler::apply_compiler_sync(&conn, &repo, None, false).unwrap();
    assert_eq!(applied.applied_targets.len(), 3);

    // 验证手写段落被保留且 Cursor .mdc 已生成
    let agents_after = fs::read_to_string(&agents_path).unwrap();
    assert!(agents_after.contains("Keep this handwritten section."));
    assert!(agents_after.contains("禁止在持有 DB 锁时做文件 IO"));
    assert!(repo_tmp.join(".cursor/rules/wise-harness.mdc").is_file());

    // 二次同步应幂等跳过
    let second = super::compiler::apply_compiler_sync(&conn, &repo, None, false).unwrap();
    assert!(second.applied_targets.is_empty());

    // 外部修改触发冲突拦截
    fs::write(&agents_path, "# Modified Externally\n").unwrap();
    let conflict_err = super::compiler::apply_compiler_sync(&conn, &repo, None, false);
    assert!(conflict_err.is_err());

    // 一键回滚首批同步：恢复原 AGENTS.md 并删除新建的 .cursor/rules/wise-harness.mdc
    let restored = super::compiler::rollback_compiler_sync(&conn, &repo, &applied.batch_id).unwrap();
    assert_eq!(restored, 3);
    assert_eq!(
        fs::read_to_string(&agents_path).unwrap(),
        "# My Custom Rules\n\nKeep this handwritten section.\n"
    );
    assert!(!repo_tmp.join(".cursor/rules/wise-harness.mdc").exists());

    std::env::remove_var("WISE_TEST_DATA_DIR");
    let _ = fs::remove_dir_all(&wise_tmp);
    let _ = fs::remove_dir_all(&repo_tmp);
}

#[test]
fn skill_telemetry_v2_and_retire_installed_skill() {
    let _guard = TEST_ENV_LOCK.lock().unwrap();
    let wise_tmp = make_temp_dir("wise_data_skill_metrics");
    let repo_tmp = make_temp_dir("repo_skill_metrics");
    std::env::set_var("WISE_TEST_DATA_DIR", &wise_tmp);

    let conn = open_migrated_test_connection();
    let repo = repo_tmp.to_string_lossy().to_string();

    let draft = create_skill_draft(
        &conn,
        CreateSkillDraftInput {
            repository_path: repo.clone(),
            skill_id: "go-test-suite".to_string(),
            description: "修改 cmd/ 或 internal/ 下 Go 代码时运行 go test".to_string(),
            body_markdown: "## 步骤\n1. 执行 `go test ./...`".to_string(),
            ..Default::default()
        },
    )
    .unwrap();
    install_skill_draft(&conn, &draft.id, None).unwrap();

    record_injection_snapshot(
        &conn,
        RecordInjectionSnapshotInput {
            repository_path: repo.clone(),
            session_id: "sess_sk_1".to_string(),
            turn_key: "t1".to_string(),
            assets: vec![InjectionAssetRef {
                asset_kind: "skill".to_string(),
                asset_id: "go-test-suite".to_string(),
                asset_revision: 1,
            }],
        },
    )
    .unwrap();

    let res = super::attribution::resolve_session_attribution_v2(
        &conn,
        super::attribution::ResolveAttributionV2Input {
            repository_path: repo.clone(),
            session_id: "sess_sk_1".to_string(),
            outcome: "helpful".to_string(),
            evidence_source: Some("hard_gate".to_string()),
            verification_run_id: Some("hvr_test".to_string()),
            loaded_skill_ids: vec!["go-test-suite".to_string()],
        },
    )
    .unwrap();
    assert_eq!(res.resolved_skills, 1);

    let metrics = super::skills::list_skill_metrics(&conn, &repo).unwrap();
    assert_eq!(metrics.len(), 1);
    assert_eq!(metrics[0].catalog_injected_count, 1);
    assert_eq!(metrics[0].actual_loaded_count, 1);
    assert_eq!(metrics[0].hard_pass_count, 1);

    let retired = super::skills::retire_installed_skill(&conn, &repo, "go-test-suite").unwrap();
    assert_eq!(retired.action, "retire");
    assert!(!repo_tmp.join(".claude/skills/go-test-suite/SKILL.md").exists());

    let metrics_after = super::skills::list_skill_metrics(&conn, &repo).unwrap();
    assert_eq!(metrics_after[0].lifecycle_status, "retired");
    assert!(!metrics_after[0].installed);

    std::env::remove_var("WISE_TEST_DATA_DIR");
    let _ = fs::remove_dir_all(&wise_tmp);
    let _ = fs::remove_dir_all(&repo_tmp);
}

#[test]
fn eval_gate_case_crud_regression_verdict_and_worktree_lifecycle() {
    let conn = open_migrated_test_connection();
    let repo_tmp = make_temp_dir("repo_eval_gate");
    let repo = repo_tmp.to_string_lossy().to_string();

    // 初始化临时 Git 仓库验证 detached worktree 创建与回收
    let git_repo = git2::Repository::init(&repo_tmp).unwrap();
    fs::write(repo_tmp.join("README.md"), "init\n").unwrap();
    let mut index = git_repo.index().unwrap();
    index.add_path(std::path::Path::new("README.md")).unwrap();
    index.write().unwrap();
    let tree_id = index.write_tree().unwrap();
    let tree = git_repo.find_tree(tree_id).unwrap();
    let sig = git2::Signature::now("wise", "wise@local").unwrap();
    git_repo
        .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();
    drop(tree);
    drop(git_repo);

    let wt = super::eval_gate::create_temp_eval_worktree_blocking(&repo, None, "unit1").unwrap();
    assert!(std::path::Path::new(&wt.worktree_path).is_dir());
    super::eval_gate::cleanup_temp_eval_worktree_blocking(&wt.repo_root, &wt.worktree_path)
        .unwrap();
    assert!(!std::path::Path::new(&wt.worktree_path).exists());

    // 用例 CRUD
    let c1 = super::eval_gate::upsert_eval_case(
        &conn,
        super::eval_gate::UpsertEvalCaseInput {
            repository_path: repo.clone(),
            title: "回归用例 A".to_string(),
            prompt: "修复 A 问题".to_string(),
            enabled: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    let c2 = super::eval_gate::upsert_eval_case(
        &conn,
        super::eval_gate::UpsertEvalCaseInput {
            repository_path: repo.clone(),
            title: "回归用例 B".to_string(),
            prompt: "修复 B 问题".to_string(),
            enabled: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(super::eval_gate::list_eval_cases(&conn, &repo).unwrap().len(), 2);

    // 模拟一次出现退化的评测：c1 Pass -> Fail，c2 Fail -> Pass => 必须判 regressed
    let run = super::eval_gate::create_eval_run(
        &conn,
        super::eval_gate::CreateEvalRunInput {
            repository_path: repo.clone(),
            target_kind: Some("rule_proposal".to_string()),
            target_id: Some("hrule_1".to_string()),
            engine: "claude".to_string(),
            model: None,
        },
    )
    .unwrap();

    for (cid, arm, passed, out_tok) in [
        (&c1.id, "baseline", true, 400),
        (&c1.id, "candidate", false, 450),
        (&c2.id, "baseline", false, 500),
        (&c2.id, "candidate", true, 520),
    ] {
        super::eval_gate::record_eval_case_result(
            &conn,
            super::eval_gate::RecordEvalCaseResultInput {
                eval_run_id: run.id.clone(),
                case_id: cid.clone(),
                arm: arm.to_string(),
                passed,
                verification_run_id: None,
                duration_ms: 1000,
                input_tokens: 100,
                output_tokens: out_tok,
                diff_stat: None,
                error_message: None,
            },
        )
        .unwrap();
    }

    let finalized = super::eval_gate::finalize_eval_run(&conn, &run.id, "completed").unwrap();
    assert_eq!(finalized.verdict, "regressed");
    assert_eq!(finalized.regressed_case_count, 1);
    assert_eq!(finalized.improved_case_count, 1);
    assert_eq!(finalized.avg_token_delta, 35);

    assert!(super::eval_gate::delete_eval_case(&conn, &c2.id).unwrap());
    assert_eq!(super::eval_gate::list_eval_cases(&conn, &repo).unwrap().len(), 1);

    let _ = fs::remove_dir_all(&repo_tmp);
}

#[test]
fn arena_run_lifecycle_winner_adoption_and_engine_recommendation() {
    let conn = open_migrated_test_connection();
    let repo_tmp = make_temp_dir("repo_arena_m4");
    let repo = repo_tmp.to_string_lossy().to_string();

    let git_repo = git2::Repository::init(&repo_tmp).unwrap();
    fs::write(repo_tmp.join("README.md"), "arena init\n").unwrap();
    let mut index = git_repo.index().unwrap();
    index.add_path(std::path::Path::new("README.md")).unwrap();
    index.write().unwrap();
    let tree_id = index.write_tree().unwrap();
    let tree = git_repo.find_tree(tree_id).unwrap();
    let sig = git2::Signature::now("wise", "wise@local").unwrap();
    git_repo
        .commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
        .unwrap();
    drop(tree);
    drop(git_repo);

    let created = super::arena::create_arena_run(
        &conn,
        super::arena::CreateArenaRunInput {
            repository_path: repo.clone(),
            prompt: "新增 arena_winner.txt".to_string(),
            task_category: Some("feature".to_string()),
            engines: vec![
                super::arena::ArenaEngineSpec {
                    engine: "claude".to_string(),
                    model: None,
                },
                super::arena::ArenaEngineSpec {
                    engine: "codex-rpc".to_string(),
                    model: None,
                },
            ],
        },
    )
    .unwrap();
    assert_eq!(created.entries.len(), 2);

    for entry in &created.entries {
        super::arena::prepare_arena_worktree_blocking(
            &repo,
            &created.run.base_commit,
            &entry.branch_name,
            &entry.worktree_path,
        )
        .unwrap();
        assert!(std::path::Path::new(&entry.worktree_path).is_dir());
    }

    // 模拟 claude 产出新文件且硬验证通过，codex-rpc 未通过
    fs::write(
        std::path::Path::new(&created.entries[0].worktree_path).join("arena_winner.txt"),
        "hello from claude\n",
    )
    .unwrap();
    let diff = super::arena::collect_worktree_diff_stat_blocking(&created.entries[0].worktree_path);
    assert_eq!(diff.diff_files_count, 1);

    super::arena::update_arena_entry(
        &conn,
        super::arena::UpdateArenaEntryInput {
            entry_id: created.entries[0].id.clone(),
            status: "completed".to_string(),
            gate_passed: Some(true),
            duration_ms: Some(12_000),
            diff_files_count: Some(diff.diff_files_count),
            ..Default::default()
        },
    )
    .unwrap();
    super::arena::update_arena_entry(
        &conn,
        super::arena::UpdateArenaEntryInput {
            entry_id: created.entries[1].id.clone(),
            status: "completed".to_string(),
            gate_passed: Some(false),
            duration_ms: Some(18_000),
            ..Default::default()
        },
    )
    .unwrap();

    let finalized = super::arena::finalize_arena_run(&conn, &created.run.id, "completed").unwrap();
    let cleaned = super::arena::adopt_arena_winner_blocking(
        &repo,
        &finalized.entries[0],
        &finalized.entries,
        "merge",
    )
    .unwrap();
    assert_eq!(cleaned, 2);
    super::arena::record_arena_winner_in_db(
        &conn,
        &created.run.id,
        &finalized.entries[0],
        "merge",
    )
    .unwrap();

    // 主仓库已合入胜出文件，且全部临时 Worktree 已清理
    assert!(repo_tmp.join("arena_winner.txt").is_file());
    for entry in &finalized.entries {
        assert!(!std::path::Path::new(&entry.worktree_path).exists());
    }

    // 推荐引擎画像将 claude 排在首位
    let recs = super::arena::recommend_engines(&conn, &repo, Some("feature")).unwrap();
    assert_eq!(recs.len(), 2);
    assert_eq!(recs[0].engine, "claude");
    assert!(recs[0].score > recs[1].score);
    assert!((recs[0].win_rate - 1.0).abs() < 1e-6);

    let _ = fs::remove_dir_all(&repo_tmp);
}
