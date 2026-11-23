import { useMemo, useState } from "react";
import { Alert, Button, Form, Input, Modal, Space, Tag, Typography } from "antd";
import {
  BOT_TASK_BRIEF_PRESETS,
  compileBotTaskBrief,
  EMPTY_TASK_BRIEF,
  type BotTaskBrief,
} from "../../../services/collaboration/botTaskBrief";

interface Props {
  open: boolean;
  busy?: boolean;
  onClose: () => void;
  onSend: (compiledPrompt: string) => Promise<void> | void;
}

export function BotTaskBriefModal({ open, busy = false, onClose, onSend }: Props) {
  const [brief, setBrief] = useState<BotTaskBrief>(EMPTY_TASK_BRIEF);
  const compiled = useMemo(() => compileBotTaskBrief(brief), [brief]);

  const handleSubmit = async () => {
    if (!compiled.trim()) return;
    await onSend(compiled);
    setBrief(EMPTY_TASK_BRIEF);
    onClose();
  };

  return (
    <Modal
      width={720}
      title="结构化派单（五要素任务模板）"
      open={open}
      onCancel={onClose}
      okText="立即派发给智能体"
      cancelText="取消"
      confirmLoading={busy}
      okButtonProps={{ disabled: !brief.outcome.trim() }}
      onOk={() => void handleSubmit()}
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 14 }}
        message="明确目标、来源、约束、交付物与人工确认点，减少返工与误操作。按 ⌘/Ctrl + Enter 可直接派发。"
      />

      <div style={{ marginBottom: 12 }}>
        <Typography.Text type="secondary" style={{ fontSize: 12, marginRight: 8 }}>
          快速套用场景：
        </Typography.Text>
        <Space size={6} wrap>
          {BOT_TASK_BRIEF_PRESETS.map((p) => (
            <Tag
              key={p.id}
              style={{ cursor: "pointer" }}
              onClick={() => setBrief({ ...p.brief })}
            >
              {p.label}
            </Tag>
          ))}
          <Button size="small" type="link" onClick={() => setBrief(EMPTY_TASK_BRIEF)}>
            清空
          </Button>
        </Space>
      </div>

      <Form
        layout="vertical"
        size="small"
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            if (brief.outcome.trim() && !busy) {
              void handleSubmit();
            }
          }
        }}
      >
        <Form.Item label="1. 目标结果（Outcome）" required>
          <Input.TextArea
            autoFocus
            rows={2}
            placeholder="希望智能体最终达成什么结果？例如：对比 3 款产品的定价与核心能力并输出结论"
            value={brief.outcome}
            onChange={(e) => setBrief({ ...brief, outcome: e.target.value })}
          />
        </Form.Item>
        <Form.Item label="2. 参考来源（Sources）">
          <Input
            placeholder="应参考哪些文件、网页、知识库或其他智能体？"
            value={brief.sources}
            onChange={(e) => setBrief({ ...brief, sources: e.target.value })}
          />
        </Form.Item>
        <Form.Item label="3. 约束与禁区（Constraints）">
          <Input
            placeholder="什么绝对不能做？例如：不要编造数据、不要对外发送邮件"
            value={brief.constraints}
            onChange={(e) => setBrief({ ...brief, constraints: e.target.value })}
          />
        </Form.Item>
        <Form.Item label="4. 交付物格式（Deliverable）">
          <Input
            placeholder="输出什么格式、保存到工作区哪个目录？例如：中文 Markdown 报告保存到 reports/"
            value={brief.deliverable}
            onChange={(e) => setBrief({ ...brief, deliverable: e.target.value })}
          />
        </Form.Item>
        <Form.Item label="5. 人工确认点（Review Point）">
          <Input
            placeholder="做到哪一步必须暂停并提交审批？例如：发送外部通知或提交网页表单前先确认"
            value={brief.reviewPoint}
            onChange={(e) => setBrief({ ...brief, reviewPoint: e.target.value })}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}
