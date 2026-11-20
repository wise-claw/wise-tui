import { useEffect, useState } from "react";
import { Alert, App as AntApp, Button, Form, Input, Modal, Space } from "antd";
import { ThunderboltOutlined } from "@ant-design/icons";
import type { BotLocalSkill } from "../../../types/collaboration";
import type { ClaudeMessage } from "../../../types";
import {
  buildRoutinePresetFromSkill,
  buildSkillMarkdown,
  distillSkillFromMessages,
  formatCollabError,
  sanitizeSkillSlugClient,
  saveBotLocalSkill,
  stripSkillFrontmatter,
} from "../../../services/collaboration";

interface Props {
  open: boolean;
  agentId: string;
  agentName?: string;
  threadTitle?: string;
  messages?: readonly Pick<ClaudeMessage, "role" | "content">[];
  editingSkill?: BotLocalSkill | null;
  onClose: () => void;
  onSaved: (skill: BotLocalSkill) => void;
  onCreateRoutineFromSkill?: (preset: ReturnType<typeof buildRoutinePresetFromSkill>) => void;
}

export function BotTeachSkillModal({
  open,
  agentId,
  agentName,
  threadTitle,
  messages = [],
  editingSkill,
  onClose,
  onSaved,
  onCreateRoutineFromSkill,
}: Props) {
  const { message } = AntApp.useApp();
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editingSkill) {
      setSlug(editingSkill.slug);
      setName(editingSkill.name);
      setDescription(editingSkill.description);
      setBody(stripSkillFrontmatter(editingSkill.content));
      return;
    }
    if (messages.length > 0) {
      const draft = distillSkillFromMessages({ threadTitle, agentName, messages });
      setSlug(draft.slug);
      setName(draft.name);
      setDescription(draft.description);
      setBody(draft.body);
    } else {
      setSlug("");
      setName("");
      setDescription("");
      setBody(
        [
          "# 技能标题",
          "",
          "## 适用场景与目标",
          "- 什么时候使用这套流程",
          "",
          "## 执行步骤",
          "1. 读取输入与工作区资料",
          "2. 处理并验证关键结果",
          "3. 输出中文摘要并落盘产物",
          "",
          "## 安全边界",
          "- 高风险动作前先调用 `wise-collab approval-request` 等待确认。",
        ].join("\n"),
      );
    }
  }, [agentName, editingSkill, messages, open, threadTitle]);

  const persist = async (andSchedule: boolean) => {
    if (!name.trim() || !body.trim()) {
      message.warning("请填写技能名称和流程内容");
      return;
    }
    setBusy(true);
    try {
      const cleanSlug = sanitizeSkillSlugClient(slug.trim() || name.trim());
      const markdown = buildSkillMarkdown({
        slug: cleanSlug,
        name: name.trim(),
        description: description.trim(),
        body,
      });
      const saved = await saveBotLocalSkill({
        agentId,
        slug: cleanSlug,
        name: name.trim(),
        description: description.trim(),
        content: markdown,
      });
      message.success(`已保存技能「${saved.name}」（skills/${saved.slug}/SKILL.md）`);
      onSaved(saved);
      onClose();
      if (andSchedule && onCreateRoutineFromSkill) {
        onCreateRoutineFromSkill(buildRoutinePresetFromSkill(saved));
      }
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      width={760}
      open={open}
      onCancel={onClose}
      title={editingSkill ? `编辑技能 · ${editingSkill.name}` : "教学与技能沉淀（Teach → Save as Skill）"}
      footer={
        <Space>
          <Button onClick={onClose}>取消</Button>
          <Button type="primary" loading={busy} onClick={() => void persist(false)}>
            保存技能
          </Button>
          {onCreateRoutineFromSkill && (
            <Button
              type="primary"
              ghost
              icon={<ThunderboltOutlined />}
              loading={busy}
              onClick={() => void persist(true)}
            >
              保存并转为自动化 Routine
            </Button>
          )}
        </Space>
      }
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 14 }}
        message="将验证过的工作流保存为 SKILL.md 后，智能体会在后续所有会话中自动发现它，并可一键挂载为定时或 Webhook Routine。"
      />
      <Form layout="vertical" size="small">
        <div style={{ display: "grid", gridTemplateColumns: "1fr 220px", gap: 12 }}>
          <Form.Item label="技能名称" required>
            <Input
              placeholder="例如：每日竞品巡检简报"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (!editingSkill && !slug) {
                  setSlug(sanitizeSkillSlugClient(e.target.value));
                }
              }}
            />
          </Form.Item>
          <Form.Item label="目录标识（slug）" extra="保存为 skills/<slug>/SKILL.md">
            <Input
              placeholder="daily-intel"
              disabled={Boolean(editingSkill)}
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
            />
          </Form.Item>
        </div>
        <Form.Item label="一句话描述（触发条件与用途）">
          <Input
            placeholder="简述何时调用此技能及预期产出"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Form.Item>
        <Form.Item label="技能 SOP 内容（Markdown）" required>
          <Input.TextArea
            rows={12}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}
