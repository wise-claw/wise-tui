-- 群组是智能体实例共享的工作范围；复用既有任务、租约、会话和配置发布机制。
CREATE TABLE IF NOT EXISTS agent_groups (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  project_id TEXT NOT NULL,
  repository_id INTEGER NOT NULL,
  requirement_id TEXT NOT NULL UNIQUE REFERENCES collab_requirements(id),
  scope_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_group_members (
  group_id TEXT NOT NULL REFERENCES agent_groups(id),
  agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id),
  instance_id TEXT NOT NULL UNIQUE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(group_id, agent_id)
);
CREATE TABLE IF NOT EXISTS agent_group_messages (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  group_id TEXT NOT NULL REFERENCES agent_groups(id),
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  sender_agent_id TEXT,
  content TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  depth INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(group_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_group_history ON agent_group_messages(group_id, sequence);
