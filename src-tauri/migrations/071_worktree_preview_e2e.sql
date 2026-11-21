-- 071: Worktree 动态预览服务与 Stagehand / 浏览器真实 UI 回归证据

ALTER TABLE worktree_inbox_tasks ADD COLUMN preview_url TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN ui_verify_status TEXT NOT NULL DEFAULT 'none';
ALTER TABLE worktree_inbox_tasks ADD COLUMN ui_verify_summary TEXT;
ALTER TABLE worktree_inbox_tasks ADD COLUMN ui_verify_evidence_json TEXT;
