-- Agent2Agent (A2A) enhancements: push notification webhook configs and task duration metrics.

ALTER TABLE a2a_tasks ADD COLUMN duration_ms INTEGER;

CREATE TABLE IF NOT EXISTS a2a_push_notification_configs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    url TEXT NOT NULL,
    token TEXT NOT NULL DEFAULT '',
    auth_schemes_json TEXT NOT NULL DEFAULT '[]',
    auth_credentials TEXT NOT NULL DEFAULT '',
    last_delivery_status TEXT,
    last_delivery_error TEXT,
    last_delivered_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_a2a_push_configs_task
    ON a2a_push_notification_configs (task_id, created_at ASC);

-- Ensure uncustomized local A2A gateway rows default to enabled + auto_start for global Wise agent interconnection.
UPDATE a2a_server_config
SET enabled = 1, auto_start = 1
WHERE id = 1 AND updated_at = 0;
