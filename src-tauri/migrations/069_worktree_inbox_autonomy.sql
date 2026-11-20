-- 069: Worktree 收件箱自治闭环（M1 失败自愈循环、M4 跨引擎回退、Merge Queue 冲突自动 Rebase）

ALTER TABLE worktree_inbox_tasks ADD COLUMN heal_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE worktree_inbox_tasks ADD COLUMN max_heal_attempts INTEGER NOT NULL DEFAULT 2;
ALTER TABLE worktree_inbox_tasks ADD COLUMN active_engine TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN fallback_history_json TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN merge_queue_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE worktree_inbox_tasks ADD COLUMN merge_strategy TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN conflict_files_json TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN rebase_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE worktree_inbox_tasks ADD COLUMN merge_queue_error TEXT;

CREATE INDEX IF NOT EXISTS idx_worktree_inbox_merge_queue
    ON worktree_inbox_tasks (repository_path, merge_queue_status, updated_at DESC);
