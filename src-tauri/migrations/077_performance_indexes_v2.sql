-- Performance indexes for tables introduced in migrations 063–076 and verified hot queries.
-- Purely additive (IF NOT EXISTS); zero schema or behavioral changes.

-- A2A task ledger & remote agents
CREATE INDEX IF NOT EXISTS idx_a2a_remote_agents_enabled_updated
  ON a2a_remote_agents(enabled, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_direction_updated
  ON a2a_tasks(direction, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_direction_remote_updated
  ON a2a_tasks(direction, remote_agent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_direction_local_updated
  ON a2a_tasks(direction, local_agent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_direction_requirement
  ON a2a_tasks(direction, requirement_id);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_state_direction
  ON a2a_tasks(state, direction);
CREATE INDEX IF NOT EXISTS idx_a2a_push_configs_task_updated
  ON a2a_push_notification_configs(task_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_a2a_push_configs_task_created
  ON a2a_push_notification_configs(task_id, created_at ASC);

-- Worktree inbox & triggers
CREATE INDEX IF NOT EXISTS idx_worktree_inbox_repo_updated
  ON worktree_inbox_tasks(repository_path, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_wt_trigger_events_dedup
  ON worktree_trigger_events(repository_path, source_type, external_id);

-- Bot workbench & approvals
CREATE INDEX IF NOT EXISTS idx_agent_threads_agent_archived_order
  ON agent_threads(agent_id, archived, pinned DESC, updated_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_approvals_agent_status_created
  ON agent_approvals(agent_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_approvals_req_status_created
  ON agent_approvals(requirement_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_bg_tasks_parent_status
  ON bot_background_tasks(parent_agent_id, status);

-- Incident pipeline & collaboration sync
CREATE INDEX IF NOT EXISTS idx_incident_pipeline_repo_updated
  ON incident_pipeline_runs(repository_path, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_incident_pipeline_stage_updated
  ON incident_pipeline_runs(stage, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_collab_tasks_req_updated
  ON collab_tasks(requirement_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_collab_artifact_versions_req_draft_ver
  ON collab_artifact_versions(requirement_id, is_draft, version ASC);
