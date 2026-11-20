-- 067: Worktree 并行编排 + 异步验收收件箱主工作流

CREATE TABLE IF NOT EXISTS worktree_inbox_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    repository_path TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT,
    base_commit TEXT NOT NULL,
    branch_name TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    session_id TEXT,
    verification_run_id TEXT,
    gate_passed INTEGER,
    diff_files_count INTEGER NOT NULL DEFAULT 0,
    diff_insertions INTEGER NOT NULL DEFAULT 0,
    diff_deletions INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    review_notes TEXT,
    revision_count INTEGER NOT NULL DEFAULT 1,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER,
    resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_worktree_inbox_repo_status
    ON worktree_inbox_tasks (repository_path, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_worktree_inbox_status_updated
    ON worktree_inbox_tasks (status, updated_at DESC);
