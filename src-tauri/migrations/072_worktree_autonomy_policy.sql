-- 072: Worktree 无人值守治理（分级自治策略、并发与日预算熔断、启动恢复开关）

CREATE TABLE IF NOT EXISTS worktree_autonomy_policies (
    repository_path TEXT PRIMARY KEY NOT NULL,
    max_concurrent_worktrees INTEGER NOT NULL DEFAULT 3,
    daily_task_budget INTEGER NOT NULL DEFAULT 20,
    max_task_duration_ms INTEGER NOT NULL DEFAULT 420000,
    auto_action_mode TEXT NOT NULL DEFAULT 'review_only',
    low_risk_max_files INTEGER NOT NULL DEFAULT 6,
    low_risk_max_changed_lines INTEGER NOT NULL DEFAULT 200,
    protected_path_patterns TEXT NOT NULL DEFAULT 'migrations/,auth,security,.env,package.json,Cargo.toml',
    require_gate_pass INTEGER NOT NULL DEFAULT 1,
    auto_recover_on_launch INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
);
