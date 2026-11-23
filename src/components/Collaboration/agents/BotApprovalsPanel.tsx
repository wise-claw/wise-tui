import { useEffect, useState } from "react";
import { App as AntApp, Button, Checkbox, Divider, Empty, Input, Popconfirm, Segmented, Space, Typography } from "antd";
import { CheckOutlined, SaveOutlined, UndoOutlined } from "@ant-design/icons";
import type { BotApproval, CollabAgentProfile, CollabApprovalPolicy } from "../../../types/collaboration";
import {
  APPROVAL_CATEGORY_OPTIONS,
  decideBotApproval,
  DEFAULT_APPROVAL_POLICY,
  formatCollabError,
  getCollabAgent,
  updateCollabAgent,
} from "../../../services/collaboration";
import { BotApprovalCard } from "./BotApprovalCard";

export function BotApprovalsPanel({
  agent,
  approvals,
  onChanged,
  onOpenThread,
}: {
  agent: CollabAgentProfile | null;
  approvals: BotApproval[];
  onChanged: () => void;
  onOpenThread?: (threadId: string) => void;
}) {
  const { message } = AntApp.useApp();
  const [policy, setPolicy] = useState<CollabApprovalPolicy>(DEFAULT_APPROVAL_POLICY);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [batchApproving, setBatchApproving] = useState(false);

  useEffect(() => {
    if (!agent || dirty) return;
    setPolicy(agent.draft.approvalPolicy ?? DEFAULT_APPROVAL_POLICY);
  }, [agent, dirty]);

  useEffect(() => {
    setDirty(false);
  }, [agent?.id]);

  const handleModeChange = (mode: CollabApprovalPolicy["mode"]) => {
    const nextCategories =
      mode === "strict"
        ? APPROVAL_CATEGORY_OPTIONS.map((c) => c.value)
        : mode === "autonomous"
          ? []
          : DEFAULT_APPROVAL_POLICY.requireApprovalCategories;
    setPolicy((prev) => ({
      ...prev,
      mode,
      requireApprovalCategories: nextCategories,
    }));
    setDirty(true);
  };

  const handleSavePolicy = async () => {
    if (!agent || saving) return;
    setSaving(true);
    try {
      const fresh = await getCollabAgent(agent.id);
      await updateCollabAgent({
        agentId: agent.id,
        expectedRowVersion: fresh.profile.rowVersion,
        draft: {
          ...fresh.profile.draft,
          approvalPolicy: policy,
        },
      });
      setDirty(false);
      message.success("已更新智能体安全审批策略");
      onChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSaving(false);
    }
  };

  const pending = approvals.filter((a) => a.status === "pending");
  const history = approvals.filter((a) => a.status !== "pending");

  const handleApproveAllPending = async () => {
    if (pending.length === 0 || batchApproving) return;
    setBatchApproving(true);
    try {
      await Promise.all(
        pending.map((item) =>
          decideBotApproval({
            approvalId: item.id,
            decision: "approved",
            note: "",
            autoContinue: true,
          }),
        ),
      );
      message.success(`已批量批准 ${pending.length} 项待审批操作`);
      onChanged();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBatchApproving(false);
    }
  };

  return (
    <div className="bot-inspector-section">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
        <Typography.Text strong>
          待审批操作（{pending.length}）
        </Typography.Text>
        {pending.length >= 2 && (
          <Popconfirm
            title={`确认批量批准全部 ${pending.length} 项操作？`}
            okText="全部批准"
            cancelText="取消"
            onConfirm={() => void handleApproveAllPending()}
          >
            <Button size="small" type="primary" ghost icon={<CheckOutlined />} loading={batchApproving}>
              全部批准
            </Button>
          </Popconfirm>
        )}
      </div>
      {pending.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前无待审批的高风险操作" />
      ) : (
        <div className="bot-approval-list">
          {pending.map((item) => (
            <BotApprovalCard key={item.id} approval={item} onDecided={onChanged} onOpenThread={onOpenThread} />
          ))}
        </div>
      )}

      <Divider style={{ margin: "16px 0 12px" }} />

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <Typography.Text strong>安全边界与审批策略</Typography.Text>
        <Space size={4}>
          {dirty && (
            <Button
              size="small"
              type="text"
              icon={<UndoOutlined />}
              onClick={() => {
                setPolicy(agent?.draft.approvalPolicy ?? DEFAULT_APPROVAL_POLICY);
                setDirty(false);
              }}
            >
              还原
            </Button>
          )}
          <Button
            size="small"
            type="primary"
            icon={<SaveOutlined />}
            disabled={!dirty || !agent}
            loading={saving}
            onClick={() => void handleSavePolicy()}
          >
            保存策略
          </Button>
        </Space>
      </div>

      <Space direction="vertical" size={10} style={{ width: "100%" }}>
        <Segmented
          block
          size="small"
          value={policy.mode}
          onChange={(v) => handleModeChange(v as CollabApprovalPolicy["mode"])}
          options={[
            { value: "balanced", label: "平衡（推荐）" },
            { value: "strict", label: "严格审批" },
            { value: "autonomous", label: "自主模式" },
          ]}
        />

        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 6 }}>
            以下动作执行前必须暂停并请求人工审批：
          </Typography.Text>
          <Checkbox.Group
            style={{ display: "flex", flexDirection: "column", gap: 6 }}
            value={policy.requireApprovalCategories}
            onChange={(vals) => {
              setPolicy((prev) => ({
                ...prev,
                requireApprovalCategories: vals as string[],
              }));
              setDirty(true);
            }}
          >
            {APPROVAL_CATEGORY_OPTIONS.map((opt) => (
              <Checkbox key={opt.value} value={opt.value}>
                <span style={{ fontSize: 12 }}>{opt.label}</span>
              </Checkbox>
            ))}
          </Checkbox.Group>
        </div>

        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12, display: "block", marginBottom: 4 }}>
            自定义安全红线（自动注入智能体运行指令）
          </Typography.Text>
          <Input.TextArea
            rows={3}
            placeholder="例如：绝不向外部群发送未经审阅的报价；删除任何超过 3 天的记录前必须确认。"
            value={policy.customGuardrails}
            onChange={(e) => {
              setPolicy((prev) => ({ ...prev, customGuardrails: e.target.value }));
              setDirty(true);
            }}
          />
        </div>
      </Space>

      {history.length > 0 && (
        <>
          <Divider style={{ margin: "16px 0 12px" }} />
          <Typography.Text strong style={{ display: "block", marginBottom: 8 }}>
            历史审批记录（{history.length}）
          </Typography.Text>
          <div className="bot-approval-list">
            {history.slice(0, 15).map((item) => (
              <BotApprovalCard key={item.id} approval={item} compact />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
