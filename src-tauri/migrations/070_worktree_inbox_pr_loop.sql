-- 070: Worktree 收件箱远端交付闭环（PR 自动创建 + CI / Review 监听与自动修复回流）

ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_number INTEGER;
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_url TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_state TEXT NOT NULL DEFAULT 'none';
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_base_branch TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_ci_status TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_ci_summary_json TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_review_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_last_feedback_digest TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_auto_fix_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_auto_fix_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE worktree_inbox_tasks ADD COLUMN pr_last_synced_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_worktree_inbox_pr_watch
    ON worktree_inbox_tasks (pr_state, pr_auto_fix_enabled, updated_at DESC);
