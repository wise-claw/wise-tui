CREATE TABLE IF NOT EXISTS agent_automations (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id),
  prompt TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('interval','event')),
  interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK(interval_minutes BETWEEN 1 AND 525600),
  event_name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL,
  event_cursor INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_automation_events (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  requirement_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_automation_runs (
  id TEXT PRIMARY KEY NOT NULL,
  automation_id TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  requirement_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(automation_id, trigger_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_automation_runs_requirement ON agent_automation_runs(requirement_id);
