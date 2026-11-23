import { useState } from "react";
import { App as AntApp, Button, Collapse, Input, Space, Tag, Tooltip, Typography } from "antd";
import { CheckOutlined, CloseOutlined, CopyOutlined, SafetyOutlined } from "@ant-design/icons";
import type { BotApproval } from "../../../types/collaboration";
import { APPROVAL_CATEGORY_OPTIONS, decideBotApproval, formatCollabError } from "../../../services/collaboration";

const RISK_META: Record<BotApproval["riskLevel"], { label: string; color: string }> = {
  low: { label: "低风险", color: "default" },
  medium: { label: "中风险", color: "warning" },
  high: { label: "高风险", color: "error" },
  critical: { label: "极高风险", color: "magenta" },
};

const STATUS_META: Record<BotApproval["status"], { label: string; color: string }> = {
  pending: { label: "待审批", color: "processing" },
  approved: { label: "已批准", color: "success" },
  rejected: { label: "已拒绝", color: "error" },
  expired: { label: "已过期", color: "default" },
};

const QUICK_APPROVAL_NOTES = [
  "批准，按当前方案执行",
  "请先缩小影响范围后再试",
  "先只读核查，不要执行写入",
];

export function BotApprovalCard({
  approval,
  compact = false,
  onDecided,
  onOpenThread,
}: {
  approval: BotApproval;
  compact?: boolean;
  onDecided?: () => void;
  onOpenThread?: (threadId: string) => void;
}) {
  const { message } = AntApp.useApp();
  const [note, setNote] = useState("");
  const [showReview, setShowReview] = useState(
    approval.status === "pending" && (approval.riskLevel === "high" || approval.riskLevel === "critical"),
  );
  const [busy, setBusy] = useState<string | null>(null);

  const risk = RISK_META[approval.riskLevel] ?? RISK_META.medium;
  const status = STATUS_META[approval.status] ?? STATUS_META.pending;
  const catLabel =
    APPROVAL_CATEGORY_OPTIONS.find((c) => c.value === approval.category)?.label ?? approval.category;

  const hasPayload =
    approval.payload != null &&
    typeof approval.payload === "object" &&
    Object.keys(approval.payload as Record<string, unknown>).length > 0;

  const payloadJson = hasPayload ? JSON.stringify(approval.payload, null, 2) : "";

  const handleDecision = async (decision: "approved" | "rejected", autoContinue: boolean) => {
    setBusy(`${decision}:${autoContinue}`);
    try {
      const res = await decideBotApproval({
        approvalId: approval.id,
        decision,
        note: note.trim(),
        autoContinue,
      });
      if (decision === "approved") {
        message.success(
          res.continuedRequirementId ? "已批准并自动继续执行后续步骤" : "已批准该操作",
        );
      } else {
        message.info(
          res.continuedRequirementId ? "已拒绝并通知智能体调整方案" : "已拒绝该操作",
        );
      }
      onDecided?.();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={`bot-approval-card${approval.status === "pending" ? " bot-approval-card--pending" : ""}`}>
      {approval.status === "pending" && (
        <div className="bot-approval-card__eyebrow">
          <span>
            {approval.riskLevel === "high" || approval.riskLevel === "critical"
              ? "高风险操作 · 请仔细核对后确认"
              : "需要你确认"}
          </span>
          <Tag color={risk.color} bordered={false} style={{ marginInlineEnd: 0 }}>
            {risk.label}
          </Tag>
        </div>
      )}
      <div className="bot-approval-card__head">
        <Space size={6} wrap>
          <SafetyOutlined style={{ color: "var(--ant-color-warning)" }} />
          <strong>{approval.title}</strong>
          {approval.status !== "pending" && <Tag color={risk.color}>{risk.label}</Tag>}
          <Tag bordered={false}>{catLabel}</Tag>
          {approval.status !== "pending" && <Tag color={status.color}>{status.label}</Tag>}
        </Space>
        <Space size={6}>
          {onOpenThread && approval.threadId && (
            <Button
              size="small"
              type="link"
              style={{ paddingInline: 4 }}
              onClick={() => onOpenThread(approval.threadId!)}
            >
              跳转线程
            </Button>
          )}
          <Typography.Text type="secondary" style={{ fontSize: 11 }}>
            {new Date(approval.createdAt).toLocaleString("zh-CN", {
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </Typography.Text>
        </Space>
      </div>

      <div className="bot-approval-card__summary">{approval.actionSummary}</div>

      {hasPayload && (showReview || approval.status !== "pending") && (
        <Collapse
          ghost
          size="small"
          defaultActiveKey={showReview ? ["payload"] : []}
          items={[
            {
              key: "payload",
              label: "操作详情与载荷（JSON）",
              extra: (
                <Tooltip title="复制 JSON 载荷">
                  <Button
                    type="text"
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={(e) => {
                      e.stopPropagation();
                      void navigator.clipboard
                        ?.writeText(payloadJson)
                        .then(() => message.success("已复制操作载荷"))
                        .catch(() => message.error("复制失败"));
                    }}
                  />
                </Tooltip>
              ),
              children: <pre className="bot-approval-card__payload">{payloadJson}</pre>,
            },
          ]}
        />
      )}

      {approval.status === "pending" ? (
        <div className="bot-approval-card__controls">
          {showReview && (
            <>
              <Input
                size="small"
                placeholder="可选：补充审批备注或修改要求…（按 ⌘/Ctrl + Enter 批准）"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                disabled={busy != null}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && busy == null) {
                    e.preventDefault();
                    void handleDecision("approved", true);
                  }
                }}
              />
              <Space size={4} wrap>
                {QUICK_APPROVAL_NOTES.map((preset) => (
                  <Tag
                    key={preset}
                    style={{ cursor: "pointer", marginInlineEnd: 0, fontSize: 11 }}
                    onClick={() => setNote(preset)}
                  >
                    {preset}
                  </Tag>
                ))}
              </Space>
            </>
          )}
          <Space size={8} wrap>
            <Button
              size="small"
              type="primary"
              shape="round"
              icon={<CheckOutlined />}
              loading={busy === "approved:true"}
              disabled={busy != null && busy !== "approved:true"}
              onClick={() => void handleDecision("approved", true)}
            >
              批准执行
            </Button>
            <Button
              size="small"
              shape="round"
              onClick={() => setShowReview((v) => !v)}
            >
              {showReview ? "收起审查" : "审查 / 备注"}
            </Button>
            {!compact && showReview && (
              <Button
                size="small"
                shape="round"
                loading={busy === "approved:false"}
                disabled={busy != null && busy !== "approved:false"}
                onClick={() => void handleDecision("approved", false)}
              >
                仅记录批准
              </Button>
            )}
            <Button
              size="small"
              danger
              type="text"
              icon={<CloseOutlined />}
              loading={busy === "rejected:true"}
              disabled={busy != null && busy !== "rejected:true"}
              onClick={() => void handleDecision("rejected", true)}
            >
              拒绝
            </Button>
          </Space>
        </div>
      ) : (
        approval.decisionNote && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            审批备注：{approval.decisionNote}
          </Typography.Text>
        )
      )}
    </div>
  );
}
