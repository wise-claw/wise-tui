-- 群组运行可恢复性：乐观并发、可配置范围、历史身份、持久投递与因果预算。
ALTER TABLE agent_groups ADD COLUMN row_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE agent_groups ADD COLUMN scope_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE agent_groups ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_groups ADD COLUMN archived_at INTEGER;
ALTER TABLE agent_groups ADD COLUMN max_auto_turns INTEGER NOT NULL DEFAULT 32;
UPDATE agent_groups SET updated_at=created_at;
ALTER TABLE agent_group_messages ADD COLUMN sender_name TEXT;
ALTER TABLE agent_group_messages ADD COLUMN sender_instance_id TEXT;
ALTER TABLE agent_group_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'message';
ALTER TABLE agent_group_messages ADD COLUMN root_message_id TEXT;
ALTER TABLE agent_group_messages ADD COLUMN reply_to_id TEXT;
UPDATE agent_group_messages SET sender_name=COALESCE((SELECT name FROM repository_agent_profiles p WHERE p.id=sender_agent_id),'你'),root_message_id=id;
CREATE TABLE agent_group_runs (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES collab_tasks(id),
  group_id TEXT NOT NULL REFERENCES agent_groups(id),
  message_id TEXT NOT NULL REFERENCES agent_group_messages(id),
  agent_id TEXT NOT NULL REFERENCES repository_agent_profiles(id),
  instance_id TEXT NOT NULL,
  root_message_id TEXT NOT NULL,
  UNIQUE(message_id,instance_id)
);
INSERT OR IGNORE INTO agent_group_runs(task_id,group_id,message_id,agent_id,instance_id,root_message_id)
SELECT t.id,g.id,msg.id,t.executor_agent_id,COALESCE(m.instance_id,'legacy-'||t.executor_agent_id),msg.id
FROM collab_tasks t JOIN agent_groups g ON g.id=json_extract(t.spec_json,'$.groupId')
JOIN agent_group_messages msg ON msg.id=json_extract(t.spec_json,'$.groupMessageId')
LEFT JOIN agent_group_members m ON m.group_id=g.id AND m.agent_id=t.executor_agent_id;
CREATE INDEX idx_agent_group_runs_root ON agent_group_runs(group_id,root_message_id);
CREATE INDEX idx_agent_group_runs_message ON agent_group_runs(message_id);
CREATE INDEX IF NOT EXISTS idx_collab_tasks_agent_queue ON collab_tasks(requirement_id,executor_agent_id,active,state);
