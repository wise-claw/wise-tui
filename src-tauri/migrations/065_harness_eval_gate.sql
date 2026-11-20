-- M3: 留出集回归验证用例、评测运行记录与逐用例 Baseline vs Candidate 结果表。

CREATE TABLE IF NOT EXISTS harness_eval_cases (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    base_commit TEXT,
    verification_check_ids_json TEXT NOT NULL DEFAULT '[]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_eval_cases_repo
    ON harness_eval_cases(repository_path, enabled, updated_at DESC);

CREATE TABLE IF NOT EXISTS harness_eval_runs (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    target_kind TEXT NOT NULL DEFAULT 'manual_suite',
    target_id TEXT,
    engine TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    baseline_pass_rate REAL NOT NULL DEFAULT 0,
    candidate_pass_rate REAL NOT NULL DEFAULT 0,
    regressed_case_count INTEGER NOT NULL DEFAULT 0,
    improved_case_count INTEGER NOT NULL DEFAULT 0,
    avg_token_delta INTEGER NOT NULL DEFAULT 0,
    verdict TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_harness_eval_runs_repo
    ON harness_eval_runs(repository_path, created_at DESC);

CREATE TABLE IF NOT EXISTS harness_eval_case_results (
    id TEXT PRIMARY KEY,
    eval_run_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    arm TEXT NOT NULL,
    passed INTEGER NOT NULL DEFAULT 0,
    verification_run_id TEXT,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    diff_stat_json TEXT NOT NULL DEFAULT '{}',
    error_message TEXT,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_eval_case_results_run
    ON harness_eval_case_results(eval_run_id, case_id, arm);
