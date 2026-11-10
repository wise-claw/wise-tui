-- 待办事项四象限（艾森豪威尔矩阵）：重要 / 紧急两个维度。
-- 旧数据默认归入「重要不紧急」（important=1, urgent=0），与前端 normalize 默认一致。

ALTER TABLE workspace_todos
  ADD COLUMN important INTEGER NOT NULL DEFAULT 1 CHECK (important IN (0, 1));

ALTER TABLE workspace_todos
  ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1));