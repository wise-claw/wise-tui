import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import {
  Alert,
  Button,
  Empty,
  Input,
  InputNumber,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
  message,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import {
  detectVerificationChecks,
  getVerificationProfile,
  listVerificationRuns,
  runVerificationGate,
  saveVerificationProfile,
  type HarnessVerificationRun,
  type VerificationCheckSpec,
} from "../../services/harnessVerification";

export interface HarnessVerificationGateTabProps {
  repositoryPath: string;
  activeSessionId?: string | null;
  onGateCompleted?: () => void;
}

function formatRunTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function HarnessVerificationGateTab({
  repositoryPath,
  activeSessionId,
  onGateCompleted,
}: HarnessVerificationGateTabProps) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [autoRun, setAutoRun] = useState(false);
  const [checks, setChecks] = useState<VerificationCheckSpec[]>([]);
  const [runs, setRuns] = useState<HarnessVerificationRun[]>([]);

  const loadAll = useCallback(async () => {
    const repo = repositoryPath.trim();
    if (!repo) return;
    setLoading(true);
    try {
      const [profile, runList] = await Promise.all([
        getVerificationProfile(repo),
        listVerificationRuns(repo, { limit: 20 }),
      ]);
      if (profile) {
        setEnabled(profile.enabled);
        setAutoRun(profile.autoRunOnSessionSettled);
        setChecks(profile.checks);
      } else {
        setEnabled(false);
        setAutoRun(false);
        setChecks([]);
      }
      setRuns(runList);
    } catch (err) {
      message.error(`加载验证门闸配置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [repositoryPath]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleDetect = useCallback(async () => {
    try {
      const detected = await detectVerificationChecks(repositoryPath);
      if (detected.length === 0) {
        message.info("未在仓库根目录探测到常见工程清单，可手动添加验证命令");
        return;
      }
      setChecks((prev) => {
        const existingIds = new Set(prev.map((c) => c.id));
        const merged = [...prev];
        for (const item of detected) {
          if (!existingIds.has(item.id)) {
            merged.push(item);
          }
        }
        return merged;
      });
      setEnabled(true);
      message.success(`已探测 ${detected.length} 项默认检查，保存后生效`);
    } catch (err) {
      message.error(`探测默认检查失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [repositoryPath]);

  const handleAddCustomCommand = useCallback(() => {
    const id = `cmd-custom-${Date.now().toString(36)}`;
    setChecks((prev) => [
      ...prev,
      {
        id,
        label: "自定义命令检查",
        kind: "command",
        enabled: true,
        required: true,
        timeoutMs: 180_000,
        command: "",
      },
    ]);
    setEnabled(true);
  }, []);

  const handleUpdateCheck = useCallback(
    (index: number, patch: Partial<VerificationCheckSpec>) => {
      setChecks((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
    },
    [],
  );

  const handleRemoveCheck = useCallback((index: number) => {
    setChecks((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const saved = await saveVerificationProfile({
        repositoryPath,
        enabled,
        autoRunOnSessionSettled: autoRun,
        checks,
      });
      setEnabled(saved.enabled);
      setAutoRun(saved.autoRunOnSessionSettled);
      setChecks(saved.checks);
      message.success("已保存仓库硬验证门闸配置");
      onGateCompleted?.();
    } catch (err) {
      message.error(`保存验证门闸失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  }, [repositoryPath, enabled, autoRun, checks, onGateCompleted]);

  const handleRunGate = useCallback(async () => {
    setRunning(true);
    try {
      const run = await runVerificationGate({
        repositoryPath,
        sessionId: activeSessionId ?? null,
        triggerKind: "manual",
        resolveAttribution: true,
      });
      if (run.passed) {
        message.success(`硬验证门闸通过（${run.durationMs}ms）`);
      } else {
        message.warning(`硬验证门闸未通过（必选失败 ${run.requiredFailedCount} 项）`);
      }
      await loadAll();
      onGateCompleted?.();
    } catch (err) {
      message.error(`运行硬验证门闸失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
    }
  }, [repositoryPath, activeSessionId, loadAll, onGateCompleted]);

  return (
    <div className="harness-evo-panel__list">
      <Alert
        type="info"
        showIcon
        icon={<SafetyCertificateOutlined />}
        message="硬验证门闸驱动真实归因：仅对话结束默认记为 neutral（不推升已验证）；运行硬验证通过/失败后才会将关联会话经验升级为 helpful 或 harmful。"
      />

      <div className="harness-evo-panel__card">
        <div className="harness-evo-panel__card-head">
          <Space size={12} wrap>
            <span className="harness-evo-panel__toggle-item">
              <Switch size="small" checked={enabled} onChange={setEnabled} />
              <span>启用硬验证门闸</span>
            </span>
            <span className="harness-evo-panel__toggle-item">
              <Switch
                size="small"
                checked={autoRun}
                disabled={!enabled}
                onChange={setAutoRun}
              />
              <span>会话结束后自动运行</span>
            </span>
          </Space>

          <Space size={8} wrap>
            <Button size="small" icon={<SearchOutlined />} onClick={() => void handleDetect()}>
              探测仓库默认命令
            </Button>
            <Button size="small" icon={<PlusOutlined />} onClick={handleAddCustomCommand}>
              添加命令
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<SaveOutlined />}
              loading={saving}
              onClick={() => void handleSave()}
            >
              保存配置
            </Button>
            <Button
              size="small"
              icon={<PlayCircleOutlined />}
              loading={running}
              disabled={loading || !checks.some((c) => c.enabled)}
              onClick={() => void handleRunGate()}
            >
              立即运行门闸
            </Button>
          </Space>
        </div>

        {checks.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="尚未配置验证检查项。点击「探测仓库默认命令」或「添加命令」开始。"
          />
        ) : (
          <div className="harness-evo-panel__list">
            {checks.map((check, idx) => (
              <div key={check.id} className="harness-evo-panel__card">
                <div className="harness-evo-panel__card-head">
                  <Space size={8} wrap>
                    <Switch
                      size="small"
                      checked={check.enabled}
                      onChange={(v) => handleUpdateCheck(idx, { enabled: v })}
                    />
                    <Input
                      size="small"
                      value={check.label}
                      onChange={(e) => handleUpdateCheck(idx, { label: e.target.value })}
                      style={{ width: 170 }}
                    />
                    <Select
                      size="small"
                      value={check.kind}
                      style={{ width: 110 }}
                      onChange={(v) => handleUpdateCheck(idx, { kind: v })}
                      options={[
                        { label: "命令检查", value: "command" },
                        { label: "OCR 审查", value: "ocr" },
                      ]}
                    />
                    <Tag color={check.required ? "red" : "default"}>
                      <Switch
                        size="small"
                        checked={check.required}
                        onChange={(v) => handleUpdateCheck(idx, { required: v })}
                        style={{ marginRight: 4 }}
                      />
                      必选
                    </Tag>
                  </Space>
                  <Button
                    size="small"
                    type="text"
                    danger
                    icon={<DeleteOutlined />}
                    onClick={() => handleRemoveCheck(idx)}
                  />
                </div>

                {check.kind === "command" ? (
                  <Space size={8} style={{ width: "100%" }} wrap>
                    <Input
                      size="small"
                      placeholder="例如：bun test 或 cargo test"
                      value={check.command ?? ""}
                      onChange={(e) => handleUpdateCheck(idx, { command: e.target.value })}
                      style={{ width: 380 }}
                    />
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      超时(秒)：
                    </Typography.Text>
                    <InputNumber
                      size="small"
                      min={5}
                      max={600}
                      value={Math.round((check.timeoutMs || 180_000) / 1000)}
                      onChange={(val) =>
                        handleUpdateCheck(idx, { timeoutMs: Math.max(5, Number(val) || 180) * 1000 })
                      }
                      style={{ width: 78 }}
                    />
                  </Space>
                ) : (
                  <Space size={8} wrap>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      审查范围：
                    </Typography.Text>
                    <Select
                      size="small"
                      value={check.ocrScope ?? "uncommitted"}
                      style={{ width: 120 }}
                      onChange={(v) => handleUpdateCheck(idx, { ocrScope: v })}
                      options={[
                        { label: "未提交改动", value: "uncommitted" },
                        { label: "暂存区", value: "staged" },
                      ]}
                    />
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      阻断级别：
                    </Typography.Text>
                    <Select
                      size="small"
                      value={check.ocrMaxBlockingSeverity ?? "high"}
                      style={{ width: 110 }}
                      onChange={(v) => handleUpdateCheck(idx, { ocrMaxBlockingSeverity: v })}
                      options={[
                        { label: "Critical", value: "critical" },
                        { label: "High 及以上", value: "high" },
                        { label: "Medium 及以上", value: "medium" },
                      ]}
                    />
                  </Space>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="harness-evo-panel__card">
        <Typography.Text strong style={{ fontSize: 12 }}>
          最近硬验证运行记录（{runs.length}）
        </Typography.Text>
        {runs.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无硬验证运行记录" />
        ) : (
          runs.slice(0, 12).map((run) => (
            <div key={run.id} className="harness-evo-panel__card" style={{ marginTop: 8 }}>
              <div className="harness-evo-panel__card-head">
                <Space size={6} wrap>
                  <Tag
                    icon={run.passed ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
                    color={run.passed ? "green" : "red"}
                  >
                    {run.passed ? "通过" : `失败 (${run.requiredFailedCount})`}
                  </Tag>
                  <Tag>{run.triggerKind === "session_settled" ? "会话自动" : "手动"}</Tag>
                  {run.headCommit ? (
                    <Typography.Text code style={{ fontSize: 11 }}>
                      {run.headCommit.slice(0, 8)}
                    </Typography.Text>
                  ) : null}
                  {run.dirty ? <Tag color="orange">dirty</Tag> : null}
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {run.durationMs}ms
                  </Typography.Text>
                </Space>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                  {formatRunTime(run.createdAt)}
                </Typography.Text>
              </div>
              {run.checksResult.map((cr) => (
                <div key={`${run.id}_${cr.checkId}`} className="harness-evo-panel__card-meta">
                  <Tag color={cr.skipped ? "default" : cr.passed ? "success" : "error"}>
                    {cr.label}
                  </Tag>
                  <span>{cr.summary}</span>
                  <span>{cr.durationMs}ms</span>
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
