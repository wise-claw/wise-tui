import { useMemo, useState } from "react";
import { Alert, Button, Drawer, Select, Space, Spin, Tag, Typography } from "antd";
import type { ClaudeMessage, ClaudeSession, ToolUsePart } from "../../types";
import { buildSubagentCardModel, subagentTranscriptIds } from "../../utils/subagentToolDisplay";
import { useSessionSubagentMessages } from "../../hooks/useSessionSubagentMessages";
import { ClaudeSessionMessagesColumn } from "./ClaudeSessionMessagesColumn";
import { TraceContent } from "./TraceContent";

export default function SubagentMessagesDrawer({ parentSession, part, onClose }: {
  parentSession: ClaudeSession;
  part: ToolUsePart;
  onClose: () => void;
}) {
  const model = buildSubagentCardModel(part);
  const ids = subagentTranscriptIds(part);
  const [selectedId, setSelectedId] = useState("");
  const agentId = ids.includes(selectedId) ? selectedId : ids[0] ?? "";
  const [revision, setRevision] = useState(0);
  const [fullHistory, setFullHistory] = useState(false);
  const codex = part.name.toLowerCase().startsWith("collab_") || parentSession.executionEngine === "codex-rpc";
  const running = model.waiting || parentSession.status === "running" || parentSession.status === "connecting"
    || part.input.run_in_background === true;
  const transcript = useSessionSubagentMessages({
    repositoryPath: parentSession.repositoryPath,
    parentSessionId: parentSession.claudeSessionId ?? "",
    toolUseId: part.id,
    agentId,
    codex,
    running,
    fullHistory,
    revision,
  });
  const fallbackMessages = useMemo(() => {
    const messages: ClaudeMessage[] = [];
    const prompt = part.input.prompt ?? part.input.instructions ?? part.input.message;
    if (typeof prompt === "string" && prompt.trim()) {
      messages.push({ id: 1, role: "user", content: prompt, parts: [], timestamp: 0 });
    }
    const states = part.input.agentsStates ?? part.input.agents_states;
    const agentState = states && typeof states === "object" ? (states as Record<string, unknown>)[agentId] : null;
    const stateMessage = agentState && typeof agentState === "object" ? (agentState as Record<string, unknown>).message : null;
    const result = typeof stateMessage === "string" ? stateMessage : "";
    if (result.trim()) {
      messages.push({ id: 2, role: "assistant", content: result, parts: [], timestamp: 0 });
    }
    return messages;
  }, [part, agentId]);
  const session: ClaudeSession = {
    ...parentSession,
    id: `subagent-${part.id}-${agentId}`,
    claudeSessionId: codex ? null : parentSession.claudeSessionId,
    messages: transcript.messages.length > 0 ? transcript.messages : fallbackMessages,
    status: model.waiting ? "running" : part.status === "error" ? "error" : "completed",
    diskTranscriptPartial: transcript.partial,
    transcriptMemoryUnlimited: fullHistory,
    pendingPrompt: "",
  };

  return (
    <Drawer
      title={`子代理 · ${model.title}`}
      open
      onClose={onClose}
      size={Math.min(800, typeof window === "undefined" ? 800 : window.innerWidth - 32)}
      destroyOnHidden
      classNames={{ body: "app-subagent-messages-drawer__body" }}
      extra={<Tag color={model.waiting ? "processing" : part.status === "error" ? "error" : "success"}>
        {model.waiting ? "调用进行中" : part.status === "error" ? "调用失败" : "调用已返回"}
      </Tag>}
    >
      <Space wrap className="app-subagent-messages-drawer__toolbar">
        {agentId ? <Typography.Text copyable={{ text: agentId }}>代理 ID：{agentId}</Typography.Text> : <Typography.Text type="secondary">未记录代理 ID</Typography.Text>}
        {ids.length > 1 ? <Select aria-label="选择子代理" value={agentId} onChange={(value) => {
          setSelectedId(value); setFullHistory(false);
        }} options={ids.map((id) => ({ label: id, value: id }))} /> : null}
        <Button size="small" loading={transcript.loading} onClick={() => setRevision((value) => value + 1)}>刷新消息</Button>
        {transcript.partial ? <Button size="small" onClick={() => setFullHistory(true)}>加载完整历史</Button> : null}
      </Space>
      <details className="app-subagent-messages-drawer__evidence">
        <summary>调用详情与原始参数</summary>
        <div className="app-subagent-messages-drawer__evidence-content">
          <div className="app-subagent-messages-drawer__meta"><span>工具</span><code>{part.name}</code><span>调用 ID</span><code>{part.id || "未记录"}</code></div>
          <div className="app-subagent-messages-drawer__section-title">输入参数</div>
          <TraceContent value={part.input} />
          {part.output?.trim() ? <><div className="app-subagent-messages-drawer__section-title">工具返回</div><TraceContent value={part.output} /></> : null}
          {part.error?.trim() ? <><div className="app-subagent-messages-drawer__section-title">调用错误</div><TraceContent value={part.error} mode="text" /></> : null}
        </div>
      </details>
      {transcript.error ? <Alert type="warning" showIcon title="暂时无法读取子代理消息" description={transcript.error} /> : null}
      {!transcript.loading && transcript.messages.length === 0 ? (
        <Alert type="info" showIcon title={running ? "等待独立消息记录" : "暂无独立消息记录"} description="下方仅展示当前调用中可用的任务和代理状态消息，完整工具返回可在调用详情中查看；调用已返回不代表子代理任务已完成。" />
      ) : null}
      {transcript.messages.length > 0 ? <Typography.Text type="secondary">子代理消息记录{transcript.partial ? " · 当前显示最近部分记录" : ""}</Typography.Text> : null}
      {transcript.loading && session.messages.length === 0 ? <Spin /> : null}
      <ClaudeSessionMessagesColumn session={session} listVariant="chat" pinUserMessages={false} />
    </Drawer>
  );
}
