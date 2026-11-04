-- Preserve existing execution snapshots while making the current configuration active.
INSERT INTO repository_agent_revisions (agent_id, revision, config_json, config_hash, source, note, created_at)
SELECT p.id, COALESCE((SELECT MAX(r.revision) FROM repository_agent_revisions r WHERE r.agent_id = p.id), 0) + 1,
       p.draft_json, '', 'import', '', p.updated_at
FROM repository_agent_profiles p
WHERE p.status <> 'archived';

UPDATE repository_agent_profiles
SET active_revision = (SELECT MAX(r.revision) FROM repository_agent_revisions r WHERE r.agent_id = repository_agent_profiles.id),
    status = CASE WHEN status IN ('draft', 'checked') THEN 'enabled' ELSE status END,
    row_version = row_version + 1
WHERE status <> 'archived';
