-- Bot Teams: extend agent_groups so teams support both global Bot collaboration
-- (no repository required) and repository-bound collaboration, plus team metadata and pinning.
PRAGMA foreign_keys = OFF;
BEGIN IMMEDIATE;

CREATE TABLE agent_groups_v2 (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  project_id TEXT,
  repository_id INTEGER,
  requirement_id TEXT NOT NULL UNIQUE REFERENCES collab_requirements(id),
  scope_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused')),
  created_at INTEGER NOT NULL,
  row_version INTEGER NOT NULL DEFAULT 1,
  scope_version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  max_auto_turns INTEGER NOT NULL DEFAULT 32,
  description TEXT NOT NULL DEFAULT '',
  avatar_color TEXT NOT NULL DEFAULT '#4f46e5',
  org_mode TEXT NOT NULL DEFAULT 'group' CHECK(org_mode IN ('group', 'lead', 'pipeline')),
  template_preset_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  pin_order INTEGER NOT NULL DEFAULT 0
);

INSERT INTO agent_groups_v2 (
  id, name, project_id, repository_id, requirement_id, scope_json, status,
  created_at, row_version, scope_version, updated_at, archived_at, max_auto_turns,
  description, avatar_color, org_mode, template_preset_id, pinned, pin_order
)
SELECT
  id, name, project_id, repository_id, requirement_id, scope_json, status,
  created_at, row_version, scope_version, updated_at, archived_at, max_auto_turns,
  '', '#4f46e5', 'group', NULL, 0, 0
FROM agent_groups;

DROP TABLE agent_groups;
ALTER TABLE agent_groups_v2 RENAME TO agent_groups;

CREATE INDEX IF NOT EXISTS idx_agent_groups_active
  ON agent_groups(archived_at, pinned DESC, pin_order ASC, updated_at DESC);

COMMIT;
PRAGMA foreign_keys = ON;
