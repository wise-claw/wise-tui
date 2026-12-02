-- Bot Teams: add designated team leader / coordinator (lead_agent_id)
-- so lead-mode teams route unmentioned user messages to the host first.
ALTER TABLE agent_groups ADD COLUMN lead_agent_id TEXT;
