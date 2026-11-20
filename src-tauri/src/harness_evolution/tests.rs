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
