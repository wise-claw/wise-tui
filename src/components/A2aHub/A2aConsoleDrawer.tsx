import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  App,
  Button,
  Collapse,
  Drawer,
  Empty,
  Input,
  Space,
  Switch,
  Tag,
  Typography,
} from "antd";
import {
  CodeOutlined,
  PaperClipOutlined,
  PlusOutlined,
  SendOutlined,
  StopOutlined,
} from "@ant-design/icons";
import type {
  A2aConsoleTarget,
  A2aMessage,
  A2aOutboundFileSpec,
  A2aTaskRecord,
  A2aTaskState,
} from "../../types/a2a";
import {
  a2aTaskStateMeta,
  cancelA2aTask,
  extractTextFromA2aMessage,
  formatA2aDuration,
  formatA2aError,
  onA2aTaskEvent,
  sendA2aMessage,
} from "../../services/a2a";

interface ConsoleEntry {
  id: string;
  role: "user" | "agent";
  text: string;
  state?: A2aTaskState;
  taskId?: string;
  artifactCount?: number;
  durationMs?: number | null;
}

export interface A2aConsoleInitialSession {
  contextId: string;
  taskId?: string;
  messages: A2aMessage[];
}

export interface A2aConsoleDrawerProps {
  open: boolean;
  agent: A2aConsoleTarget | null;
  initialSession?: A2aConsoleInitialSession | null;
  onClose: () => void;
  onTaskUpdated: () => void;
}

export function A2aConsoleDrawer({
  open,
  agent,
  initialSession = null,
  onClose,
  onTaskUpdated,
}: A2aConsoleDrawerProps) {
  const { message } = App.useApp();
  const [contextId, setContextId] = useState<string>("");
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null);
  const [activeLocalTaskId, setActiveLocalTaskId] = useState<string | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [useStream, setUseStream] = useState<boolean>(true);
  const [inputText, setInputText] = useState("");
  const [jsonDataText, setJsonDataText] = useState("");
  const [filePathOrUri, setFilePathOrUri] = useState("");
  const [sending, setSending] = useState(false);
  const [entries, setEntries] = useState<ConsoleEntry[]>([]);
  const [liveBuffer, setLiveBuffer] = useState<string>("");
  const liveBufferRef = useRef<string>("");
  const [liveState, setLiveState] = useState<A2aTaskState | null>(null);
  const [lastTask, setLastTask] = useState<A2aTaskRecord | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !agent) return;
    if (initialSession && initialSession.contextId) {
      setContextId(initialSession.contextId);
      setPendingTaskId(initialSession.taskId || null);
      setEntries(
        initialSession.messages.map((m, idx) => ({
          id: m.messageId || `hist-${idx}`,
          role: m.role === "agent" ? "agent" : "user",
          text: extractTextFromA2aMessage(m) || "(空消息)",
        })),
      );
    } else {
      setContextId(`ctx-${Date.now().toString(36)}`);
      setPendingTaskId(null);
      setEntries([]);
    }
    setUseStream(Boolean(agent.streaming ?? agent.agentCard?.capabilities?.streaming));
    liveBufferRef.current = "";
    setLiveBuffer("");
    setLiveState(null);
    setActiveLocalTaskId(null);
    setCanceling(false);
    setLastTask(null);
    setError(null);
    setInputText("");
    setJsonDataText("");
    setFilePathOrUri("");
  }, [agent, initialSession, open]);

  useEffect(() => {
    if (!open || !agent) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void onA2aTaskEvent((ev) => {
      if (disposed || ev.remoteAgentId !== agent.id) return;
      if (ev.kind === "outbound-started" && ev.localTaskId) {
        setActiveLocalTaskId(ev.localTaskId);
      }
      if (ev.kind === "stream-chunk" && ev.chunk) {
        if (ev.chunk.state) setLiveState(ev.chunk.state);
        if (ev.chunk.textDelta) {
          const delta = ev.chunk.textDelta;
          setLiveBuffer((prev) => {
            const next = prev ? `${prev}\n${delta}` : delta;
            liveBufferRef.current = next;
            return next;
          });
        }
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [agent, open]);

  const handleNewSession = useCallback(() => {
    setContextId(`ctx-${Date.now().toString(36)}`);
    setPendingTaskId(null);
    setEntries([]);
    liveBufferRef.current = "";
    setLiveBuffer("");
    setLiveState(null);
    setLastTask(null);
    setError(null);
  }, []);

  const handleCancelActive = useCallback(async () => {
    if (!activeLocalTaskId || canceling) return;
    setCanceling(true);
    try {
      await cancelA2aTask(activeLocalTaskId);
      message.info("已发送取消任务请求");
      onTaskUpdated();
    } catch (e) {
      message.error(formatA2aError(e));
    } finally {
      setCanceling(false);
    }
  }, [activeLocalTaskId, canceling, message, onTaskUpdated]);

  const handleSend = useCallback(async () => {
    if (!agent) return;
    const text = inputText.trim();
    const rawJson = jsonDataText.trim();
    const rawFile = filePathOrUri.trim();

    if (!text && !rawJson && !rawFile) return;

    let parsedData: unknown = undefined;
    if (rawJson) {
      try {
        parsedData = JSON.parse(rawJson);
      } catch {
        message.error("结构化数据不是合法的 JSON 格式");
        return;
      }
    }

    let files: A2aOutboundFileSpec[] | undefined = undefined;
    if (rawFile) {
      if (rawFile.startsWith("http://") || rawFile.startsWith("https://")) {
        files = [{ uri: rawFile }];
      } else {
        files = [{ path: rawFile }];
      }
    }

    const userDisplayParts: string[] = [];
    if (text) userDisplayParts.push(text);
    if (rawJson) userDisplayParts.push(`[DataPart JSON]\n${rawJson}`);
    if (rawFile) userDisplayParts.push(`[FilePart: ${rawFile}]`);

    setError(null);
    setSending(true);
    setActiveLocalTaskId(null);
    liveBufferRef.current = "";
    setLiveBuffer("");
    setLiveState("working");
    setEntries((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: "user", text: userDisplayParts.join("\n") },
    ]);
    setInputText("");
    setJsonDataText("");
    setFilePathOrUri("");

    try {
      const record = await sendA2aMessage({
        remoteAgentId: agent.id,
        message: text,
        data: parsedData,
        files,
        contextId: contextId || undefined,
        taskId: pendingTaskId || undefined,
        stream: useStream,
        blocking: true,
      });
      setLastTask(record);
      if (record.contextId) setContextId(record.contextId);
      if (record.state === "input-required" || record.state === "auth-required") {
        setPendingTaskId(record.remoteTaskId || record.id);
      } else {
        setPendingTaskId(null);
      }
      setEntries((prev) => [
        ...prev,
        {
          id: record.id,
          role: "agent",
          text:
            record.responseText ||
            record.errorMessage ||
            liveBufferRef.current ||
            `（任务状态：${a2aTaskStateMeta(record.state).label}）`,
          state: record.state,
          taskId: record.remoteTaskId || record.id,
          artifactCount: record.artifacts.length,
          durationMs: record.durationMs,
        },
      ]);
      liveBufferRef.current = "";
      setLiveBuffer("");
      setLiveState(null);
      onTaskUpdated();
    } catch (e) {
      const msg = formatA2aError(e);
      setError(msg);
      message.error(msg);
      liveBufferRef.current = "";
      setLiveBuffer("");
      setLiveState(null);
      onTaskUpdated();
    } finally {
      setSending(false);
      setActiveLocalTaskId(null);
    }
  }, [
    agent,
    contextId,
    filePathOrUri,
    inputText,
    jsonDataText,
    message,
    onTaskUpdated,
    pendingTaskId,
    useStream,
  ]);

  const canSend = Boolean(inputText.trim() || jsonDataText.trim() || filePathOrUri.trim());

  return (
    <Drawer
      open={open}
      title={agent ? `A2A 交互控制台 · ${agent.name}` : "A2A 交互控制台"}
      styles={{ wrapper: { width: 620 } }}
      onClose={onClose}
      destroyOnHidden
      extra={
        <Space size={8}>
          <Switch
            size="small"
            checked={useStream}
            onChange={setUseStream}
            checkedChildren="SSE 流式"
            unCheckedChildren="同步 RPC"
          />
          <Button size="small" icon={<PlusOutlined />} onClick={handleNewSession}>
            新会话
          </Button>
        </Space>
      }
    >
      {agent ? (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              端点：<code>{agent.endpointUrl}</code>
            </Typography.Text>
            <Space size={4} wrap>
              <Tag color={agent.source === "local" ? "geekblue" : "blue"} variant="filled">
                {agent.source === "local" ? "Wise 本地智能体" : "外部 A2A 节点"}
              </Tag>
              <Tag variant="filled">Context: {contextId}</Tag>
              {pendingTaskId ? (
                <Tag color="warning" variant="filled">
                  续接任务: {pendingTaskId.slice(0, 14)}
                </Tag>
              ) : null}
            </Space>
          </div>

          {error ? <Alert type="error" showIcon message="调用失败" description={error} /> : null}

          <div className="a2a-hub__console-messages">
            {entries.length === 0 && !sending ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="输入消息向该 A2A 智能体发起多轮会话（支持 Text / JSON Data / File 部件）"
              />
            ) : (
              entries.map((item) => {
                const stateMeta = item.state ? a2aTaskStateMeta(item.state) : null;
                return (
                  <div
                    key={item.id}
                    className={`a2a-hub__msg${item.role === "user" ? " a2a-hub__msg--user" : ""}`}
                  >
                    <div className="a2a-hub__msg-meta">
                      <span>{item.role === "user" ? "发送消息" : agent.name}</span>
                      <Space size={4}>
                        {item.durationMs != null ? (
                          <Tag variant="filled" style={{ margin: 0 }}>
                            {formatA2aDuration(item.durationMs)}
                          </Tag>
                        ) : null}
                        {stateMeta ? (
                          <Tag color={stateMeta.color} variant="filled" style={{ margin: 0 }}>
                            {stateMeta.label}
                          </Tag>
                        ) : null}
                        {item.artifactCount && item.artifactCount > 0 ? (
                          <Tag color="geekblue" variant="filled" style={{ margin: 0 }}>
                            {item.artifactCount} 交付物
                          </Tag>
                        ) : null}
                      </Space>
                    </div>
                    <p className="a2a-hub__msg-body">{item.text}</p>
                  </div>
                );
              })
            )}

            {sending ? (
              <div className="a2a-hub__msg">
                <div className="a2a-hub__msg-meta">
                  <span>{agent.name}</span>
                  <Tag color="processing" variant="filled" style={{ margin: 0 }}>
                    {liveState ? a2aTaskStateMeta(liveState).label : "等待响应…"}
                  </Tag>
                </div>
                <p className="a2a-hub__msg-body">
                  {liveBuffer || "正在等待 A2A 智能体返回结果…"}
                </p>
              </div>
            ) : null}
          </div>

          <Input.TextArea
            rows={3}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            placeholder="输入要委派给 A2A 智能体的消息（⌘/Ctrl + Enter 发送）"
            disabled={sending}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void handleSend();
              }
            }}
          />

          <Collapse
            size="small"
            items={[
              {
                key: "rich-parts",
                label: (
                  <Space size={6} style={{ fontSize: 12 }}>
                    <CodeOutlined />
                    <span>附加结构化数据 (DataPart) / 文件附件 (FilePart)</span>
                  </Space>
                ),
                children: (
                  <Space direction="vertical" size={8} style={{ width: "100%" }}>
                    <Input.TextArea
                      rows={2}
                      value={jsonDataText}
                      onChange={(e) => setJsonDataText(e.target.value)}
                      placeholder='可选 JSON 结构化载荷，如 {"prNumber": 102, "strict": true}'
                      disabled={sending}
                    />
                    <Input
                      prefix={<PaperClipOutlined />}
                      value={filePathOrUri}
                      onChange={(e) => setFilePathOrUri(e.target.value)}
                      placeholder="可选本地文件绝对路径（自动编码为 FilePart）或远程 https:// 文件 URI"
                      disabled={sending}
                    />
                  </Space>
                ),
              },
            ]}
          />

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            {sending && activeLocalTaskId ? (
              <Button
                danger
                icon={<StopOutlined />}
                loading={canceling}
                onClick={() => void handleCancelActive()}
              >
                取消任务
              </Button>
            ) : null}
            <Button
              type="primary"
              icon={<SendOutlined />}
              loading={sending}
              disabled={!canSend}
              onClick={() => void handleSend()}
            >
              {pendingTaskId
                ? "补充回复"
                : `发送 (${useStream ? "message/stream" : "message/send"})`}
            </Button>
          </div>

          {lastTask && lastTask.artifacts.length > 0 ? (
            <div>
              <Typography.Text strong style={{ fontSize: 12.5 }}>
                最近返回交付物（Artifacts）
              </Typography.Text>
              <pre className="a2a-hub__json-pre" style={{ marginTop: 6 }}>
                {JSON.stringify(lastTask.artifacts, null, 2)}
              </pre>
            </div>
          ) : null}
        </Space>
      ) : null}
    </Drawer>
  );
}
