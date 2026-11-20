-- 068: 感知 → 复现 → 修复 → 回归全链路闭环（Incident Pipeline）

CREATE TABLE IF NOT EXISTS incident_pipeline_runs (
    id TEXT PRIMARY KEY NOT NULL,
    repository_path TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'chrome_devtools',
    kind TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'error',
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    page_url TEXT,
    orig_source_location TEXT,
    trail_text TEXT,
    evidence_path TEXT,
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    stage TEXT NOT NULL DEFAULT 'sensed',
    engine TEXT,
    worktree_task_id TEXT,
    verification_run_id TEXT,
    repro_summary TEXT,
    regression_passed INTEGER,
    regression_detail TEXT,
    eval_case_id TEXT,
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_incident_pipeline_repo_stage
    ON incident_pipeline_runs (repository_path, stage, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_incident_pipeline_fingerprint
    ON incident_pipeline_runs (repository_path, fingerprint);
