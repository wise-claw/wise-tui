-- 仓库会话 Harness 自进化子系统：动态经验记忆、技能草稿索引、受控静态规则提案、蒸馏游标、注入归因与审计日志。

CREATE TABLE IF NOT EXISTS experience_memories (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'unknown',
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    content TEXT NOT NULL,
    related_paths_json TEXT NOT NULL DEFAULT '[]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    evidence_json TEXT NOT NULL DEFAULT '{}',
    source_session_id TEXT,
    source_engine TEXT,
    source_attempt_id TEXT,
    trust TEXT NOT NULL DEFAULT 'candidate',
    revision INTEGER NOT NULL DEFAULT 1,
    dedupe_key TEXT NOT NULL,
    helpful_count INTEGER NOT NULL DEFAULT 0,
    harmful_count INTEGER NOT NULL DEFAULT 0,
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_at INTEGER,
    promoted_rule_proposal_id TEXT,
    expires_at INTEGER,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experience_memories_scope_trust
    ON experience_memories(scope, scope_key, trust, deleted_at, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_experience_memories_dedupe
    ON experience_memories(scope, scope_key, dedupe_key, deleted_at);

CREATE TABLE IF NOT EXISTS experience_memory_revisions (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    content TEXT NOT NULL,
    trust TEXT NOT NULL,
    change_note TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experience_memory_revisions_memory
    ON experience_memory_revisions(memory_id, revision DESC);

CREATE TABLE IF NOT EXISTS harness_skill_drafts (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    action TEXT NOT NULL DEFAULT 'create',
    draft_path TEXT NOT NULL,
    target_rel_path TEXT NOT NULL,
    rationale TEXT NOT NULL DEFAULT '',
    source_session_id TEXT,
    source_engine TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    snapshot_path TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_skill_drafts_repo_status
    ON harness_skill_drafts(repository_path, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS harness_rule_proposals (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    target_rel_path TEXT NOT NULL,
    operation TEXT NOT NULL,
    section_heading TEXT,
    proposed_content TEXT NOT NULL,
    base_file_sha256 TEXT,
    estimated_token_delta INTEGER NOT NULL DEFAULT 0,
    rationale TEXT NOT NULL DEFAULT '',
    source_session_ids_json TEXT NOT NULL DEFAULT '[]',
    source_experience_ids_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    backup_path TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_rule_proposals_repo_status
    ON harness_rule_proposals(repository_path, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS harness_distillation_runs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    session_id TEXT NOT NULL,
    engine TEXT,
    trigger_kind TEXT NOT NULL DEFAULT 'auto',
    from_message_index INTEGER NOT NULL DEFAULT 0,
    to_message_index INTEGER NOT NULL DEFAULT 0,
    last_message_hash TEXT,
    verdict TEXT NOT NULL DEFAULT 'unknown',
    status TEXT NOT NULL,
    experiences_created INTEGER NOT NULL DEFAULT 0,
    skills_created INTEGER NOT NULL DEFAULT 0,
    rules_created INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_distillation_runs_session
    ON harness_distillation_runs(repository_path, session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS harness_injection_attributions (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn_key TEXT NOT NULL,
    asset_kind TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    asset_revision INTEGER NOT NULL DEFAULT 1,
    outcome TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_harness_injection_attributions_session
    ON harness_injection_attributions(session_id, resolved_at, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_harness_injection_attributions_asset
    ON harness_injection_attributions(asset_kind, asset_id, created_at DESC);

CREATE TABLE IF NOT EXISTS harness_audit_logs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    event_type TEXT NOT NULL,
    asset_kind TEXT,
    asset_id TEXT,
    summary TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_audit_logs_repo
    ON harness_audit_logs(repository_path, created_at DESC);
