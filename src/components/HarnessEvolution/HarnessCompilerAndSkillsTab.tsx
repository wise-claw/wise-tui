import {
  CheckCircleOutlined,
  DeleteOutlined,
  EyeOutlined,
  RollbackOutlined,
  SyncOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Empty,
  Popconfirm,
  Space,
  Tag,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  applyCompilerSync,
  listSkillMetrics,
  previewCompilerSync,
  retireInstalledSkill,
  rollbackCompilerSync,
  type CompilerSyncPreview,
  type HarnessSkillMetric,
} from "../../services/harnessCompiler";

export interface HarnessCompilerAndSkillsTabProps {
  repositoryPath: string;
  onChanged?: () => void;
}

const LIFECYCLE_META: Record<
  HarnessSkillMetric["lifecycleStatus"],
  { label: string; color: string }
> = {
  active: { label: "健康运行", color: "green" },
  refine_suggested: { label: "建议修订触发词", color: "gold" },
  retire_suggested: { label: "建议退役", color: "red" },
  retired: { label: "已退役", color: "default" },
};

export function HarnessCompilerAndSkillsTab({
  repositoryPath,
  onChanged,
}: HarnessCompilerAndSkillsTabProps) {
  const [metrics, setMetrics] = useState<HarnessSkillMetric[]>([]);
  const [previews, setPreviews] = useState<CompilerSyncPreview[]>([]);
  const [lastBatchId, setLastBatchId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const loadMetrics = useCallback(async () => {
    const repo = repositoryPath.trim();
    if (!repo) {
      setMetrics([]);
      return;
    }
    try {
      const list = await listSkillMetrics(repo);
      setMetrics(list);
    } catch (err) {
      message.error(`加载技能遥测失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [repositoryPath]);

  useEffect(() => {
    void loadMetrics();
    setPreviews([]);
    setLastBatchId(null);
  }, [loadMetrics]);

  const handlePreviewSync = useCallback(async () => {
    setBusyKey("preview");
    try {
      const res = await previewCompilerSync(repositoryPath);
      setPreviews(res);
    } catch (err) {
      message.error(`生成跨引擎同步预览失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  }, [repositoryPath]);

  const handleApplySync = useCallback(
    async (force = false) => {
      setBusyKey("apply");
      try {
        const res = await applyCompilerSync(repositoryPath, null, force);
        if (res.appliedTargets.length === 0) {
          message.info("各目标引擎规则文件均已是最新，无需写入");
        } else {
          setLastBatchId(res.batchId);
          message.success(
            `已同步 ${res.appliedTargets.length} 个引擎规则文件（批次 ${res.batchId}）`,
          );
        }
        await handlePreviewSync();
        onChanged?.();
      } catch (err) {
        message.error(`同步失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyKey(null);
      }
    },
    [repositoryPath, handlePreviewSync, onChanged],
  );

  const handleRollback = useCallback(async () => {
    if (!lastBatchId) return;
    setBusyKey("rollback");
    try {
      const restored = await rollbackCompilerSync(repositoryPath, lastBatchId);
      message.success(`已回滚同步批次 ${lastBatchId}，恢复 ${restored} 个文件`);
      setLastBatchId(null);
      await handlePreviewSync();
      onChanged?.();
    } catch (err) {
      message.error(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  }, [repositoryPath, lastBatchId, handlePreviewSync, onChanged]);

  const handleRetireSkill = useCallback(
    async (skillId: string) => {
      setBusyKey(`retire_${skillId}`);
      try {
        await retireInstalledSkill(repositoryPath, skillId);
        message.success(`已安全退役技能「${skillId}」（已保留快照与草稿副本）`);
        await loadMetrics();
        onChanged?.();
      } catch (err) {
        message.error(`退役技能失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusyKey(null);
      }
    },
    [repositoryPath, loadMetrics, onChanged],
  );

  const hasConflict = previews.some((p) => p.hasConflict && p.changed);

  return (
    <div className="harness-evo-panel__list">
      <div className="harness-evo-panel__card">
        <div className="harness-evo-panel__card-head">
          <Typography.Text strong style={{ fontSize: 13 }}>
            跨引擎 Harness 规则编译同步
          </Typography.Text>
          <Space size={8} wrap>
            <Button
              size="small"
              icon={<EyeOutlined />}
              loading={busyKey === "preview"}
              onClick={() => void handlePreviewSync()}
            >
              {previews.length > 0 ? "刷新同步预览" : "预览多引擎同步"}
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<SyncOutlined />}
              loading={busyKey === "apply"}
              onClick={() => void handleApplySync(hasConflict)}
            >
              {hasConflict ? "确认无冲突并同步" : "同步到全引擎"}
            </Button>
            {lastBatchId ? (
              <Button
                size="small"
                icon={<RollbackOutlined />}
                loading={busyKey === "rollback"}
                onClick={() => void handleRollback()}
              >
                回滚本次同步
              </Button>
            ) : null}
          </Space>
        </div>

        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          仅更新文件内 <code>&lt;!-- wise-harness:begin/end --&gt;</code> 受管区块，保留用户手写段落，覆盖 Codex/通用（AGENTS.md）、Claude（.claude/rules/harness-learned.md）与 Cursor（.cursor/rules/wise-harness.mdc）。
        </Typography.Text>

        {hasConflict ? (
          <Alert
            type="warning"
            showIcon
            icon={<WarningOutlined />}
            message="检测到部分目标文件自上次同步后被外部修改，请核对下方预览后点击「确认无冲突并同步」。"
          />
        ) : null}

        {previews.length > 0 ? (
          <div className="harness-evo-panel__list" style={{ marginTop: 8 }}>
            {previews.map((p) => (
              <div key={`${p.targetEngine}:${p.targetRelPath}`} className="harness-evo-panel__card">
                <div className="harness-evo-panel__card-head">
                  <Space size={6} wrap>
                    <Tag color="blue">{p.targetEngine}</Tag>
                    <span>{p.targetRelPath}</span>
                    {p.changed ? (
                      <Tag color="gold">有变更（Δ{p.estimatedTokenDelta >= 0 ? `+${p.estimatedTokenDelta}` : p.estimatedTokenDelta} tok）</Tag>
                    ) : (
                      <Tag icon={<CheckCircleOutlined />} color="green">已同步</Tag>
                    )}
                    {p.hasConflict ? <Tag color="error">外部已修改</Tag> : null}
                    {p.overBudget ? <Tag color="warning">超预算（{p.proposedLineCount} 行）</Tag> : null}
                  </Space>
                </div>
                {p.changed ? (
                  <pre className="harness-evo-panel__code-pre">{p.proposedContent}</pre>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="harness-evo-panel__card">
        <div className="harness-evo-panel__card-head">
          <Typography.Text strong style={{ fontSize: 13 }}>
            仓库技能遥测与退化监测（{metrics.length}）
          </Typography.Text>
          <Button size="small" onClick={() => void loadMetrics()}>
            刷新指标
          </Button>
        </div>

        {metrics.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="暂无仓库技能遥测记录。安装仓库技能并在会话中使用后会自动统计触发率与硬验证通过率。"
          />
        ) : (
          <div className="harness-evo-panel__list">
            {metrics.map((m) => {
              const meta = LIFECYCLE_META[m.lifecycleStatus] ?? LIFECYCLE_META.active;
              return (
                <div key={m.skillId} className="harness-evo-panel__card">
                  <div className="harness-evo-panel__card-head">
                    <Space size={6} wrap>
                      <Tag color={meta.color}>{meta.label}</Tag>
                      <strong>{m.skillId}</strong>
                      {!m.installed ? <Tag>未安装</Tag> : null}
                    </Space>
                    {m.installed ? (
                      <Popconfirm
                        title={`确认退役技能「${m.skillId}」？`}
                        description="将移除生效文件并保留快照与草稿副本，随时可重新安装。"
                        onConfirm={() => void handleRetireSkill(m.skillId)}
                      >
                        <Button
                          size="small"
                          danger
                          icon={<DeleteOutlined />}
                          loading={busyKey === `retire_${m.skillId}`}
                        >
                          退役归档
                        </Button>
                      </Popconfirm>
                    ) : null}
                  </div>
                  {m.description ? (
                    <div className="harness-evo-panel__card-body">{m.description}</div>
                  ) : null}
                  <div className="harness-evo-panel__card-meta">
                    <span>目录注入 {m.catalogInjectedCount} 次</span>
                    <span>实际加载 {m.actualLoadedCount} 次</span>
                    <span>选择率 {Math.round(m.selectionRate * 100)}%</span>
                    <span>
                      硬验证通过 {m.hardPassCount} / 失败 {m.hardFailCount}
                      {m.hardPassRate !== null ? ` (${Math.round(m.hardPassRate * 100)}%)` : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
