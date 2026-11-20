-- Performance indexes for verified hot SQLite queries across wise.db.
-- Purely additive (IF NOT EXISTS); zero schema or behavioral changes.

CREATE INDEX IF NOT EXISTS idx_messages_unread
  ON messages(id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_direction_created
  ON messages(direction, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workflow_runs_updated
  ON workflow_runs(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_collab_attempts_req_state
  ON collab_attempts(requirement_id, state, created_at);

CREATE INDEX IF NOT EXISTS idx_collab_outbox_message
  ON collab_outbox(message_id, channel);
CREATE INDEX IF NOT EXISTS idx_collab_outbox_state_created
  ON collab_outbox(state, created_at);

CREATE INDEX IF NOT EXISTS idx_collab_decisions_req_state
  ON collab_decisions(requirement_id, state, created_at);

CREATE INDEX IF NOT EXISTS idx_collab_dependencies_req_rev
  ON collab_dependencies(requirement_id, plan_revision);

CREATE INDEX IF NOT EXISTS idx_collab_verification_runs_req_started
  ON collab_verification_runs(requirement_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_collab_runtime_resources_owner
  ON collab_runtime_resources(owner_requirement_id);
CREATE INDEX IF NOT EXISTS idx_collab_runtime_resources_state
  ON collab_runtime_resources(state);
CREATE INDEX IF NOT EXISTS idx_collab_runtime_consumers_req
  ON collab_runtime_consumers(requirement_id, released_at);
CREATE INDEX IF NOT EXISTS idx_collab_revision_impacts_req
  ON collab_revision_impacts(requirement_id);

CREATE INDEX IF NOT EXISTS idx_agent_approvals_thread_status
  ON agent_approvals(thread_id, status);

CREATE INDEX IF NOT EXISTS idx_agent_dispatch_intents_req_origin
  ON agent_dispatch_intents(requirement_id, origin_session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_dispatch_intents_origin_msg
  ON agent_dispatch_intents(origin_session_id, origin_message_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_automation_runs_auto_created
  ON agent_automation_runs(automation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_group_runs_group_agent
  ON agent_group_runs(group_id, agent_id);

CREATE INDEX IF NOT EXISTS idx_decisions_employee_decision
  ON task_stage_decisions(employee_id, decision, task_id);

CREATE INDEX IF NOT EXISTS idx_tasks_creator_updated
  ON tasks(creator, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_exec_env_dispatch_batch_repo_created
  ON execution_environment_dispatch_batch(repository_path, created_at_ms DESC);
