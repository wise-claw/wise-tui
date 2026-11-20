-- Bot Workbench: persistent multi-thread conversations, upgraded routines (cron + webhook + isolated threads), and human-in-the-loop approvals.

CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id),
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat', 'routine', 'event', 'webhook', 'handoff')),
  automation_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  last_message_preview TEXT NOT NULL DEFAULT '',
  run_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_threads_agent
  ON agent_threads(agent_id, archived, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS agent_thread_runs (
  thread_id TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
  requirement_id TEXT NOT NULL REFERENCES collab_requirements(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(thread_id, requirement_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_thread_runs_req
  ON agent_thread_runs(requirement_id);

-- Upgrade agent_automations to support fixed-time cron schedules, local webhooks, linked skills, and isolated routine threads.
CREATE TABLE IF NOT EXISTS agent_automations_v2 (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id),
  prompt TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('interval', 'cron', 'event', 'webhook')),
  interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK(interval_minutes BETWEEN 1 AND 525600),
  schedule_expr TEXT NOT NULL DEFAULT '',
  event_name TEXT NOT NULL DEFAULT '',
  webhook_token TEXT,
  skill_id TEXT,
  isolate_thread INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL,
  event_cursor INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO agent_automations_v2 (
  id, name, agent_id, prompt, trigger_kind, interval_minutes, schedule_expr, event_name,
  webhook_token, skill_id, isolate_thread, enabled, next_run_at, event_cursor, revision,
  created_at, updated_at
)
SELECT
  id, name, agent_id, prompt, trigger_kind, interval_minutes, '', event_name,
  NULL, NULL, 1, enabled, next_run_at, event_cursor, revision,
  created_at, updated_at
FROM agent_automations;

DROP TABLE agent_automations;
ALTER TABLE agent_automations_v2 RENAME TO agent_automations;

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_automations_webhook_token
  ON agent_automations(webhook_token) WHERE webhook_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agent_automations_agent
  ON agent_automations(agent_id, created_at);

ALTER TABLE agent_automation_runs ADD COLUMN thread_id TEXT;

CREATE TABLE IF NOT EXISTS agent_approvals (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id),
  thread_id TEXT,
  requirement_id TEXT,
  attempt_id TEXT,
  category TEXT NOT NULL DEFAULT 'general',
  risk_level TEXT NOT NULL DEFAULT 'medium' CHECK(risk_level IN ('low', 'medium', 'high', 'critical')),
  title TEXT NOT NULL,
  action_summary TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
  decision_note TEXT NOT NULL DEFAULT '',
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_approvals_agent
  ON agent_approvals(agent_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_approvals_req
  ON agent_approvals(requirement_id, created_at DESC);
