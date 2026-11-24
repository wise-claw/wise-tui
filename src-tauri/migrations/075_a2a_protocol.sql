-- Agent2Agent (A2A) protocol tables: remote agent registry, task ledger, and local server config.

CREATE TABLE IF NOT EXISTS a2a_remote_agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    endpoint_url TEXT NOT NULL,
    card_url TEXT NOT NULL,
    protocol_version TEXT NOT NULL DEFAULT '0.3.0',
    agent_card_json TEXT NOT NULL DEFAULT '{}',
    auth_type TEXT NOT NULL DEFAULT 'none',
    auth_header TEXT NOT NULL DEFAULT 'Authorization',
    auth_token TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_synced_at INTEGER,
    last_status TEXT NOT NULL DEFAULT 'unknown',
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_a2a_remote_agents_enabled
    ON a2a_remote_agents (enabled, updated_at DESC);

CREATE TABLE IF NOT EXISTS a2a_tasks (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL,
    remote_agent_id TEXT,
    remote_agent_name TEXT,
    local_agent_id TEXT,
    context_id TEXT NOT NULL,
    remote_task_id TEXT,
    requirement_id TEXT,
    state TEXT NOT NULL DEFAULT 'submitted',
    request_text TEXT NOT NULL DEFAULT '',
    response_text TEXT NOT NULL DEFAULT '',
    messages_json TEXT NOT NULL DEFAULT '[]',
    artifacts_json TEXT NOT NULL DEFAULT '[]',
    error_message TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_updated
    ON a2a_tasks (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_direction
    ON a2a_tasks (direction, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_context
    ON a2a_tasks (context_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_a2a_tasks_requirement
    ON a2a_tasks (requirement_id);

CREATE TABLE IF NOT EXISTS a2a_server_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 1,
    auto_start INTEGER NOT NULL DEFAULT 1,
    host TEXT NOT NULL DEFAULT '127.0.0.1',
    port INTEGER NOT NULL DEFAULT 9321,
    auth_mode TEXT NOT NULL DEFAULT 'none',
    auth_token TEXT NOT NULL DEFAULT '',
    expose_all_enabled INTEGER NOT NULL DEFAULT 1,
    exposed_agent_ids_json TEXT NOT NULL DEFAULT '[]',
    default_agent_id TEXT,
    public_base_url TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0
);
