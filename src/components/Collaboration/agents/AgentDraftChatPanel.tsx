import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Input, Space, Tag, Typography } from "antd";
import { homeDir } from "@tauri-apps/api/path";
import { listMcpServers } from "../../../services/mcp";
import { getWiseSkillsHome, scanSkillPath } from "../../../services/skills";
import { getCollabCapabilityMatrix, listCollabResources } from "../../../services/collaboration";
import {
  requestAgentDraftPatch,
  type AgentDraft,
  type AgentDraftCandidates,
  type AgentDraftChange,
  type AgentDraftPatch,
} from "../../../services/collaboration/agentDraftChat";
import "./AgentDraftChatPanel.css";

export interface AgentDraftSources {
  candidates: AgentDraftCandidates;
  loading: boolean;
}

const EMPTY_SOURCES: AgentDraftCandidates = { skills: [], mcps: [], knowledge: [], engines: ["claude"] };

/**
 * 对话所需的候选清单：只读取本地已有能力，不安装、不连接外部服务。
 * `enabled` 为 false 时不发起读取，避免只用表单时产生额外 IPC。
 */
export function useAgentDraftCandidates(enabled = true): AgentDraftSources {
  const [candidates, setCandidates] = useState<AgentDraftCandidates>(EMPTY_SOURCES);
  const [loading, setLoading] = useState(enabled);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    setLoading(true);
    const skills = getWiseSkillsHome()
      .then((home) => (home ? scanSkillPath(home) : []))
      .catch(() => []);
    void Promise.all([
      skills,
      listMcpServers().catch(() => []),
      listCollabResources(null).catch(() => []),
      getCollabCapabilityMatrix().catch(() => ({})),
    ])
      .then(([skillRows, servers, resources, matrix]) => {
        if (disposed) return;
        setCandidates({
          skills: skillRows
            .filter((s) => s.hasSkillMd)
            .map((s) => ({ id: s.name, label: s.name, sourcePath: s.location })),
          mcps: servers.filter((s) => s.enabled).map((s) => ({ serverId: s.id, label: s.name })),
          knowledge: resources
            .filter((r) => r.status === "active")
            .map((r) => ({ resourceId: r.id, label: r.title, latestVersion: r.latestVersion })),
          engines: Object.keys(matrix).length ? Object.keys(matrix) : ["claude"],
        });
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [enabled]);
  return { candidates, loading: enabled ? loading : false };
}

/** 单次模型调用需要一个存在的目录；全局智能体没有仓库时退回 Wise 根目录。 */
export async function resolveAgentDraftWorkdir(repositoryPath?: string | null): Promise<string | null> {
  const repo = repositoryPath?.trim();
  if (repo) return repo;
  try {
    const home = await homeDir();
    return home ? `${home.replace(/\/+$/, "")}/.wise` : null;
  } catch {
    return null;
  }
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  changes?: AgentDraftChange[];
  source?: "model" | "rules";
  warnings?: string[];
}

interface Props {
  /** 当前配置草稿；对话每轮都基于它计算补丁，实现「实时回填」。 */
  draft: AgentDraft;
  candidates: AgentDraftCandidates;
  sourcesLoading?: boolean;
  workdir?: string | null;
  /** 收到补丁后由调用方落回表单 / 配置。 */
  onApply: (patch: AgentDraftPatch) => void;
  intro?: string;
  suggestions?: string[];
  placeholder?: string;
  disabled?: boolean;
}

const DEFAULT_SUGGESTIONS = [
  "创建一个代码评审官，负责审查提交质量，用 claude，全局运行",
  "负责多仓库交付验收，接入 Jira，订阅接口规范",
  "并发上限改成 3，预算 60 分钟，改成机器验收",
];

function nextId(): string {
  return `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 对话式配置面板：左侧对话，每轮把自然语言换成补丁回填右侧表单；
 * 模型不可用时自动退回本地规则解析，对话不会中断。
 */
export function AgentDraftChatPanel({
  draft,
  candidates,
  sourcesLoading,
  workdir,
  onApply,
  intro = "描述你要的智能体，我会把名称、职责、执行环境、技能和运行策略实时填到表单里；后续每一句都可以继续调整。",
  suggestions = DEFAULT_SUGGESTIONS,
  placeholder = "例如：叫代码评审官，负责审查提交质量，挂代码评审技能，并发上限 2",
  disabled,
}: Props) {
  const { message } = AntApp.useApp();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [snapshots, setSnapshots] = useState<AgentDraft[]>([]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /** 连点 Enter 时 busy 状态尚未刷新，用 ref 兜住重复提交。 */
  const busyRef = useRef(false);
  const sourcesReady = !sourcesLoading;

  useEffect(() => {
    const node = bodyRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, busy]);

  const send = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || busyRef.current || disabled || !sourcesReady) return;
      busyRef.current = true;
      const history = messages.map((m) => ({ role: m.role, content: m.text }));
      setMessages((rows) => [...rows, { id: nextId(), role: "user", text }]);
      setInput("");
      setBusy(true);
      const before = draftRef.current;
      try {
        const result = await requestAgentDraftPatch({
          message: text,
          draft: before,
          history,
          candidates,
          projectPath: workdir ?? null,
        });
        if (result.changes.length) {
          setSnapshots((rows) => [...rows, before]);
          onApply(result.patch);
        }
        setMessages((rows) => [
          ...rows,
          {
            id: nextId(),
            role: "assistant",
            text: result.reply,
            changes: result.changes,
            source: result.source,
            warnings: result.warnings,
          },
        ]);
      } catch (e) {
        message.error(e instanceof Error ? e.message : String(e));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [candidates, disabled, message, messages, onApply, sourcesReady, workdir],
  );

  const undo = () => {
    if (!snapshots.length || busy) return;
    const previous = snapshots[snapshots.length - 1]!;
    setSnapshots((rows) => rows.slice(0, -1));
    onApply(previous);
    setMessages((rows) => [
      ...rows,
      { id: nextId(), role: "assistant", text: "已撤销上一轮调整，配置回到这一轮之前的状态。" },
    ]);
  };

  const reset = () => {
    setMessages([]);
    setSnapshots([]);
  };

  return (
    <div className="agent-draft-chat" aria-label="对话式配置智能体">
      <div className="agent-draft-chat__head">
        <div>
          <strong>对话创建与调整</strong>
          <p>{intro}</p>
        </div>
        <Space size={4}>
          <Button size="small" type="link" disabled={!snapshots.length || busy} onClick={undo}>
            撤销上一轮
          </Button>
          <Button size="small" type="link" disabled={!messages.length || busy} onClick={reset}>
            清空对话
          </Button>
        </Space>
      </div>
      <div className="agent-draft-chat__body" ref={bodyRef}>
        {messages.length === 0 ? (
          <div className="agent-draft-chat__empty">
            <Typography.Text type="secondary">试试这样说：</Typography.Text>
            <div className="agent-draft-chat__suggestions">
              {suggestions.map((s) => (
                <button key={s} type="button" disabled={disabled || !sourcesReady} onClick={() => void send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {messages.map((m) => (
          <div key={m.id} className={`agent-draft-chat__msg agent-draft-chat__msg--${m.role}`}>
            <div className="agent-draft-chat__bubble">
              <span className="agent-draft-chat__text">{m.text}</span>
              {m.changes?.length ? (
                <ul className="agent-draft-chat__changes">
                  {m.changes.map((c) => (
                    <li key={c.key}>
                      <strong>{c.label}</strong>
                      <span>{c.from}</span>
                      <em>→</em>
                      <span>{c.to}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {m.warnings?.length ? (
                <div className="agent-draft-chat__warnings">{m.warnings.join("；")}</div>
              ) : null}
              {m.source ? (
                <Tag className="agent-draft-chat__source" variant="filled">
                  {m.source === "model" ? "模型解析" : "本地规则解析"}
                </Tag>
              ) : null}
            </div>
          </div>
        ))}
        {busy ? (
          <div className="agent-draft-chat__msg agent-draft-chat__msg--assistant">
            <div className="agent-draft-chat__bubble agent-draft-chat__bubble--pending">
              正在理解这句话并生成配置…
            </div>
          </div>
        ) : null}
      </div>
      {!sourcesReady ? (
        <Alert type="info" showIcon banner message="正在读取技能、MCP 与知识清单…" />
      ) : null}
      <div className="agent-draft-chat__input">
        <Input.TextArea
          value={input}
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(input);
            }
          }}
        />
        <div className="agent-draft-chat__actions">
          <Typography.Text type="secondary">Enter 发送，Shift + Enter 换行</Typography.Text>
          <Button
            type="primary"
            size="small"
            loading={busy}
            disabled={disabled || !sourcesReady || !input.trim()}
            onClick={() => void send(input)}
          >
            发送
          </Button>
        </div>
      </div>
    </div>
  );
}
