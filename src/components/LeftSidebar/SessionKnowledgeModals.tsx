import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Form, Input, Modal, Radio, Select, Space, Spin, message } from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import type { ClaudeMessage, ClaudeSession } from "../../types";
import type { CollabAgentSummary } from "../../types/collaboration";
import { listCollabAgents } from "../../services/collaboration/ipc";
import { formatCollabError } from "../../services/collaboration/errors";
import { sanitizeSkillSlugClient } from "../../services/collaboration/botTeachSkill";
import {
  distillSessionMemoryDraft,
  distillSessionSkillDraft,
  extractPlainConversationTurns,
  loadSessionMessagesForActions,
  saveSessionMemoryToTarget,
  saveSessionSkillToTarget,
  type SessionMemoryTarget,
  type SessionSkillTarget,
} from "../../services/sessionKnowledgeActions";

export interface SessionDistillSkillModalProps {
  open: boolean;
  session: ClaudeSession | null;
  sessionTitle: string;
  repositoryPath: string;
  repositoryName: string;
  onClose: () => void;
}

export function SessionDistillSkillModal({
  open,
  session,
  sessionTitle,
  repositoryPath,
  repositoryName,
  onClose,
}: SessionDistillSkillModalProps) {
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadedMessages, setLoadedMessages] = useState<ClaudeMessage[]>([]);
  const [target, setTarget] = useState<SessionSkillTarget>("project");
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);

  const applyDraftFromMessages = useCallback(
    (msgs: readonly ClaudeMessage[]) => {
      const draft = distillSessionSkillDraft({
        sessionTitle,
        repositoryName,
        messages: msgs,
      });
      setName(draft.name);
      setSlug(draft.slug);
      setDescription(draft.description);
      setBody(draft.body);
    },
    [repositoryName, sessionTitle],
  );

  useEffect(() => {
    if (!open || !session) return;
    let cancelled = false;
    setTarget(repositoryPath.trim() ? "project" : "wise-global");
    setLoadingMessages(true);
    void Promise.all([
      loadSessionMessagesForActions(session, repositoryPath),
      listCollabAgents(false).catch(() => [] as CollabAgentSummary[]),
    ])
      .then(([msgs, agentList]) => {
        if (cancelled) return;
        setLoadedMessages(msgs);
        setAgents(agentList);
        if (agentList.length > 0) {
          setSelectedBotId((cur) => cur ?? agentList[0]!.id);
        }
        applyDraftFromMessages(msgs);
      })
      .finally(() => {
        if (!cancelled) setLoadingMessages(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyDraftFromMessages, open, repositoryPath, session]);

  const turnCount = extractPlainConversationTurns(loadedMessages).length;

  const handleSave = async () => {
    if (!name.trim() || !body.trim()) {
      message.warning("请填写技能名称和技能内容");
      return;
    }
    if (target === "bot" && !selectedBotId) {
      message.warning("请先选择一个 Bot 搭档");
      return;
    }
    setSaving(true);
    try {
      const result = await saveSessionSkillToTarget({
        target,
        repositoryPath,
        botAgentId: selectedBotId,
        slug,
        name,
        description,
        body,
      });
      message.success(`已沉淀技能「${name.trim()}」→ ${result.locationLabel}`);
      onClose();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      width={760}
      open={open}
      destroyOnHidden
      onCancel={() => {
        if (!saving) onClose();
      }}
      title={`沉淀为技能 · ${sessionTitle || "当前会话"}`}
      footer={
        <Space>
          <Button
            icon={<ReloadOutlined />}
            disabled={loadingMessages || saving}
            onClick={() => applyDraftFromMessages(loadedMessages)}
          >
            重新提炼
          </Button>
          <Button disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button
            type="primary"
            loading={saving}
            disabled={loadingMessages}
            onClick={() => void handleSave()}
          >
            保存技能
          </Button>
        </Space>
      }
    >
      <Spin spinning={loadingMessages} tip="正在读取会话完整记录并提炼技能草稿…">
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 14 }}
          message={
            turnCount > 0
              ? `已从该会话提取 ${turnCount} 条对话消息并生成 SKILL.md 草稿，可按需修改后保存。`
              : "该会话暂无历史文本记录，已为你生成标准技能模板，可直接编辑保存。"
          }
        />

        <Form layout="vertical" size="small">
          <Form.Item label="保存位置">
            <Radio.Group
              value={target}
              onChange={(e) => setTarget(e.target.value as SessionSkillTarget)}
              optionType="button"
              buttonStyle="solid"
              options={[
                { label: "当前项目 (.claude/skills)", value: "project", disabled: !repositoryPath.trim() },
                { label: "Wise 全局技能库", value: "wise-global" },
                { label: "指定 Bot 搭档", value: "bot", disabled: agents.length === 0 },
              ]}
            />
          </Form.Item>

          {target === "bot" && (
            <Form.Item label="目标 Bot 搭档" required>
              <Select
                value={selectedBotId}
                onChange={setSelectedBotId}
                placeholder="选择要挂载此技能的 Bot"
                options={agents.map((a) => ({ label: a.name, value: a.id }))}
              />
            </Form.Item>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "1fr 220px", gap: 12 }}>
            <Form.Item label="技能名称" required>
              <Input
                placeholder="例如：接口联调排查流程"
                value={name}
                onChange={(e) => {
                  const next = e.target.value;
                  setName(next);
                  if (!slug) setSlug(sanitizeSkillSlugClient(next));
                }}
              />
            </Form.Item>
            <Form.Item
              label="目录标识（slug）"
              extra={
                target === "project"
                  ? `.claude/skills/${slug || "<slug>"}/SKILL.md`
                  : target === "wise-global"
                    ? `~/.wise/skills/${slug || "<slug>"}/SKILL.md`
                    : `skills/${slug || "<slug>"}/SKILL.md`
              }
            >
              <Input
                placeholder="my-workflow"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
              />
            </Form.Item>
          </div>

          <Form.Item label="一句话描述（触发条件与用途）">
            <Input
              placeholder="简述何时触发此技能及预期产出"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Form.Item>

          <Form.Item label="技能 SOP 内容（Markdown）" required>
            <Input.TextArea
              rows={11}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }}
            />
          </Form.Item>
        </Form>
      </Spin>
    </Modal>
  );
}

export interface SessionSaveMemoryModalProps {
  open: boolean;
  session: ClaudeSession | null;
  sessionTitle: string;
  repositoryPath: string;
  repositoryName: string;
  onClose: () => void;
}

export function SessionSaveMemoryModal({
  open,
  session,
  sessionTitle,
  repositoryPath,
  repositoryName,
  onClose,
}: SessionSaveMemoryModalProps) {
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [loadedMessages, setLoadedMessages] = useState<ClaudeMessage[]>([]);
  const [target, setTarget] = useState<SessionMemoryTarget>("auto-memory");
  const [agents, setAgents] = useState<CollabAgentSummary[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | undefined>(undefined);
  const [botScope, setBotScope] = useState<"agent" | "repository">("agent");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);

  const applyDraftFromMessages = useCallback(
    (msgs: readonly ClaudeMessage[]) => {
      const draft = distillSessionMemoryDraft({
        sessionTitle,
        repositoryName,
        messages: msgs,
      });
      setTitle(draft.title);
      setContent(draft.content);
    },
    [repositoryName, sessionTitle],
  );

  useEffect(() => {
    if (!open || !session) return;
    let cancelled = false;
    setTarget("auto-memory");
    setLoadingMessages(true);
    void Promise.all([
      loadSessionMessagesForActions(session, repositoryPath),
      listCollabAgents(false).catch(() => [] as CollabAgentSummary[]),
    ])
      .then(([msgs, agentList]) => {
        if (cancelled) return;
        setLoadedMessages(msgs);
        setAgents(agentList);
        if (agentList.length > 0) {
          setSelectedBotId((cur) => cur ?? agentList[0]!.id);
        }
        applyDraftFromMessages(msgs);
      })
      .finally(() => {
        if (!cancelled) setLoadingMessages(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applyDraftFromMessages, open, repositoryPath, session]);

  const turnCount = extractPlainConversationTurns(loadedMessages).length;

  const handleSave = async () => {
    if (!content.trim()) {
      message.warning("请填写需要保存的记忆内容");
      return;
    }
    if (target === "bot-memory" && !selectedBotId) {
      message.warning("请先选择目标 Bot 搭档");
      return;
    }
    setSaving(true);
    try {
      const result = await saveSessionMemoryToTarget({
        target,
        repositoryPath,
        title,
        content,
        botAgentId: selectedBotId,
        botScope,
      });
      message.success(`已添加到 ${result.locationLabel}`);
      onClose();
    } catch (e) {
      message.error(formatCollabError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      width={680}
      open={open}
      destroyOnHidden
      onCancel={() => {
        if (!saving) onClose();
      }}
      title={`添加到记忆 · ${sessionTitle || "当前会话"}`}
      footer={
        <Space>
          <Button
            icon={<ReloadOutlined />}
            disabled={loadingMessages || saving}
            onClick={() => applyDraftFromMessages(loadedMessages)}
          >
            重新提炼
          </Button>
          <Button disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button
            type="primary"
            loading={saving}
            disabled={loadingMessages}
            onClick={() => void handleSave()}
          >
            写入记忆
          </Button>
        </Space>
      }
    >
      <Spin spinning={loadingMessages} tip="正在读取会话内容并提炼记忆要点…">
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 14 }}
          message={
            target === "auto-memory"
              ? "追加写入项目自动记忆（MEMORY.md），后续会话启动时将自动加载前 200 行。"
              : target === "claude-md"
                ? "追加写入仓库根目录 CLAUDE.md，作为团队共享的项目持久指令。"
                : "写入所选 Bot 搭档的长期记忆库，供该 Bot 在后续对话与后台任务中持续参考。"
          }
          description={
            turnCount > 0 ? `已分析该会话中的 ${turnCount} 条对话消息。` : undefined
          }
        />

        <Form layout="vertical" size="small">
          <Form.Item label="记忆写入位置">
            <Radio.Group
              value={target}
              onChange={(e) => setTarget(e.target.value as SessionMemoryTarget)}
              optionType="button"
              buttonStyle="solid"
              options={[
                { label: "项目自动记忆 (MEMORY.md)", value: "auto-memory" },
                { label: "项目持久指令 (CLAUDE.md)", value: "claude-md", disabled: !repositoryPath.trim() },
                { label: "Bot 搭档长期记忆", value: "bot-memory", disabled: agents.length === 0 },
              ]}
            />
          </Form.Item>

          {target === "bot-memory" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 180px", gap: 12 }}>
              <Form.Item label="目标 Bot 搭档" required>
                <Select
                  value={selectedBotId}
                  onChange={setSelectedBotId}
                  placeholder="选择 Bot 搭档"
                  options={agents.map((a) => ({ label: a.name, value: a.id }))}
                />
              </Form.Item>
              <Form.Item label="记忆作用域">
                <Select
                  value={botScope}
                  onChange={(v) => setBotScope(v)}
                  options={[
                    { label: "Bot 通用记忆", value: "agent" },
                    { label: "仅当前仓库", value: "repository" },
                  ]}
                />
              </Form.Item>
            </div>
          )}

          <Form.Item label="记忆标题 / 主题">
            <Input
              placeholder="例如：鉴权接口排查结论与约定"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Form.Item>

          <Form.Item label="记忆要点（Markdown）" required>
            <Input.TextArea
              rows={9}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="提炼需要长期记住的规则、结论、坑点或偏好…"
            />
          </Form.Item>
        </Form>
      </Spin>
    </Modal>
  );
}
