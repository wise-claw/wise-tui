-- M1: 仓库级硬验证门闸配置、验证运行历史与注入归因硬证据关联。

CREATE TABLE IF NOT EXISTS repo_verification_profiles (
    repository_path TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    auto_run_on_session_settled INTEGER NOT NULL DEFAULT 0,
    checks_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS harness_verification_runs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    session_id TEXT,
    trigger_kind TEXT NOT NULL DEFAULT 'manual',
    cwd TEXT NOT NULL,
    head_commit TEXT,
    dirty INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    required_failed_count INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    checks_result_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_verification_runs_repo_session
    ON harness_verification_runs(repository_path, session_id, created_at DESC);

ALTER TABLE harness_injection_attributions ADD COLUMN evidence_source TEXT NOT NULL DEFAULT 'soft';
ALTER TABLE harness_injection_attributions ADD COLUMN verification_run_id TEXT;
