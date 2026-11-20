-- M4: 多引擎并行竞速（Arena）运行记录、参赛引擎结果与仓库级引擎路由画像。

CREATE TABLE IF NOT EXISTS harness_arena_runs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    prompt TEXT NOT NULL,
    task_category TEXT NOT NULL DEFAULT 'general',
    base_commit TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    winner_entry_id TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_harness_arena_runs_repo
    ON harness_arena_runs(repository_path, created_at DESC);

CREATE TABLE IF NOT EXISTS harness_arena_entries (
    id TEXT PRIMARY KEY,
    arena_run_id TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT,
    session_id TEXT,
    worktree_path TEXT NOT NULL,
    branch_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    verification_run_id TEXT,
    gate_passed INTEGER,
    ocr_issue_count INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL,
    diff_files_count INTEGER NOT NULL DEFAULT 0,
    diff_insertions INTEGER NOT NULL DEFAULT 0,
    diff_deletions INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_harness_arena_entries_run
    ON harness_arena_entries(arena_run_id, created_at ASC);

CREATE TABLE IF NOT EXISTS repo_engine_profiles (
    repository_path TEXT NOT NULL,
    task_category TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    sample_count INTEGER NOT NULL DEFAULT 0,
    gate_pass_count INTEGER NOT NULL DEFAULT 0,
    winner_count INTEGER NOT NULL DEFAULT 0,
    avg_duration_ms INTEGER NOT NULL DEFAULT 0,
    avg_cost_usd REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repository_path, task_category, engine, model)
);
