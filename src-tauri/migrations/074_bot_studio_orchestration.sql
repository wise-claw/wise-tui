-- Bot Studio Orchestration: durable roster preferences (pinning, avatar style, role badge, workspace binding, unread tracking)
-- and asynchronous multi-agent/multi-engine background tasks with idempotent deliverable return cards.

CREATE TABLE IF NOT EXISTS bot_roster_prefs (
  agent_id TEXT PRIMARY KEY NOT NULL REFERENCES repository_agent_profiles(id) ON DELETE CASCADE,
  pinned INTEGER NOT NULL DEFAULT 0,
  pin_order INTEGER NOT NULL DEFAULT 0,
  avatar_style TEXT NOT NULL DEFAULT 'mascot' CHECK(avatar_style IN ('mascot', 'blob', 'pixel', 'spark', 'orb')),
  role_badge TEXT NOT NULL DEFAULT '',
  bound_repository_id INTEGER,
  last_read_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_roster_prefs_pin
  ON bot_roster_prefs(pinned DESC, pin_order ASC, updated_at DESC);

CREATE TABLE IF NOT EXISTS bot_background_tasks (
  id TEXT PRIMARY KEY NOT NULL,
  parent_agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id) ON DELETE CASCADE,
  parent_thread_id TEXT,
  parent_requirement_id TEXT,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  worker_agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id),
  worker_agent_name TEXT NOT NULL DEFAULT '',
  engine_id TEXT NOT NULL DEFAULT '',
  model TEXT,
  repository_id INTEGER,
  child_requirement_id TEXT REFERENCES collab_requirements(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  summary TEXT NOT NULL DEFAULT '',
  result_markdown TEXT NOT NULL DEFAULT '',
  deliverable_files_json TEXT NOT NULL DEFAULT '[]',
  delivered_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_bg_tasks_parent
  ON bot_background_tasks(parent_agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_bg_tasks_thread
  ON bot_background_tasks(parent_thread_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_bot_bg_tasks_child_req
  ON bot_background_tasks(child_requirement_id);
