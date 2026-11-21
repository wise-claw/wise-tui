-- 073: 外部触发器（GitHub Issues 自动接入 + 去重）与跨任务依赖 DAG 编排

ALTER TABLE worktree_inbox_tasks ADD COLUMN depends_on_task_id TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE worktree_inbox_tasks ADD COLUMN source_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_wt_inbox_depends_on
    ON worktree_inbox_tasks (depends_on_task_id);

CREATE TABLE IF NOT EXISTS worktree_trigger_rules (
    repository_path TEXT PRIMARY KEY NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    source_type TEXT NOT NULL DEFAULT 'github_issues',
    label_filter TEXT NOT NULL DEFAULT 'ai-auto',
    default_engine TEXT NOT NULL DEFAULT 'claude',
    max_heal_attempts INTEGER NOT NULL DEFAULT 2,
    poll_interval_sec INTEGER NOT NULL DEFAULT 120,
    comment_back_on_pr INTEGER NOT NULL DEFAULT 1,
    last_polled_at INTEGER,
    last_error TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worktree_trigger_events (
    id TEXT PRIMARY KEY NOT NULL,
    repository_path TEXT NOT NULL,
    source_type TEXT NOT NULL,
    external_id TEXT NOT NULL,
    external_url TEXT,
    title TEXT NOT NULL,
    task_id TEXT,
    status TEXT NOT NULL DEFAULT 'dispatched',
    created_at INTEGER NOT NULL,
    UNIQUE(repository_path, source_type, external_id)
);

CREATE INDEX IF NOT EXISTS idx_wt_trigger_events_repo_created
    ON worktree_trigger_events (repository_path, created_at DESC);
