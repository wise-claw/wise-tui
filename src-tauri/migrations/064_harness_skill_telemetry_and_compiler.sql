-- M2: 技能遥测归因指标、跨引擎 Harness 编译器目标与同步批次备份表。

CREATE TABLE IF NOT EXISTS harness_skill_metrics (
    repository_path TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    catalog_injected_count INTEGER NOT NULL DEFAULT 0,
    actual_loaded_count INTEGER NOT NULL DEFAULT 0,
    hard_pass_count INTEGER NOT NULL DEFAULT 0,
    hard_fail_count INTEGER NOT NULL DEFAULT 0,
    last_loaded_at INTEGER,
    lifecycle_status TEXT NOT NULL DEFAULT 'active',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (repository_path, skill_id)
);

CREATE TABLE IF NOT EXISTS harness_compiler_targets (
    repository_path TEXT NOT NULL,
    target_engine TEXT NOT NULL,
    target_rel_path TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    last_compiled_sha256 TEXT,
    last_compiled_at INTEGER,
    PRIMARY KEY (repository_path, target_engine, target_rel_path)
);

CREATE TABLE IF NOT EXISTS harness_compiler_sync_batches (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL,
    targets_json TEXT NOT NULL DEFAULT '[]',
    backup_dir TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'applied',
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_harness_compiler_sync_batches_repo
    ON harness_compiler_sync_batches(repository_path, created_at DESC);
