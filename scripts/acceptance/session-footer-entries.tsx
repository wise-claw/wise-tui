import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { ExecutionEngineStatusBar } from "../../src/components/ClaudeSessions/ExecutionEngineStatusBar";
import { publishClaudeSessions } from "../../src/stores/claudeSessionsLiveStore";
import {
  resetSessionExecutionErrorLogForTests,
  startSessionExecutionErrorLogCapture,
} from "../../src/stores/sessionExecutionErrorLogStore";
import type { ClaudeMessage, ClaudeSession } from "../../src/types";
import "../../src/App.css";
import "../../src/components/ClaudeSessions/index.css";

const now = Date.now();
const userMessages: ClaudeMessage[] = [
  { id: 101, role: "user", content: "你好", parts: [], timestamp: now - 3_600_000 },
  {
    id: 102,
    role: "user",
    content: "请帮我检查登录失败的原因，并给出修复建议。",
    parts: [],
    timestamp: now - 120_000,
  },
  {
    id: 103,
    role: "user",
    content: "再补充一下：错误发生在 OpenCode ACP 初始化阶段。",
    parts: [],
    timestamp: now - 60_000,
  },
];

const activeSession = {
  id: "tab-active",
  claudeSessionId: null,
  repositoryPath: "/repo/wise-tui",
  repositoryName: "wise-tui",
  model: "default",
  status: "running",
  turnTiming: { startedAt: now - 9_000, completedAt: now },
  messages: [...userMessages],
  createdAt: now - 3_600_000,
  pendingPrompt: "",
  executionEngine: "opencode",
} as ClaudeSession;

const errorSession = {
  id: "tab-error",
  claudeSessionId: "claude-error",
  repositoryPath: "/repo/wise-flow",
  repositoryName: "wise-flow",
  model: "default",
  status: "error",
  turnTiming: { startedAt: now - 40_000, completedAt: now - 20_000 },
  messages: [
    { id: 201, role: "user", content: "修复登录失败", parts: [], timestamp: now - 40_000 },
    {
      id: 202,
      role: "assistant",
      content:
        "OpenCode ACP 错误: Internal error: This API key has expired. Create a new API key in OpenCode Console and replace it in your client or secret store.",
      parts: [],
      timestamp: now - 20_000,
    },
  ],
  createdAt: now - 40_000,
  pendingPrompt: "",
  executionEngine: "opencode",
} as ClaudeSession;

const params = new URLSearchParams(location.search);
// `keep` 保留上一次落盘的记录与 dismissed，用于验证删除后重载不回填。
if (!params.has("keep")) resetSessionExecutionErrorLogForTests();
const emptyOnly = params.has("empty");
const emptyErrorSession = {
  id: "tab-empty-error",
  claudeSessionId: null,
  repositoryPath: "/repo/empty",
  repositoryName: "empty",
  model: "default",
  status: "error",
  messages: [],
  createdAt: now - 10_000,
  pendingPrompt: "",
  executionEngine: "claude",
} as ClaudeSession;
publishClaudeSessions(emptyOnly ? [emptyErrorSession] : [activeSession, errorSession, emptyErrorSession]);
startSessionExecutionErrorLogCapture();

const mark = (key: string, value: string) => {
  document.body.dataset[key] = value;
};

createRoot(document.getElementById("root")!).render(
  <ConfigProvider>
    <App>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          justifyContent: "flex-end",
          height: "100vh",
          background: "#f4f4f5",
        }}
      >
        <div style={{ padding: "0 12px 8px", borderTop: "1px solid #e5e7eb", background: "#fff" }}>
          <ExecutionEngineStatusBar
            engine="opencode"
            turnTiming={emptyOnly ? emptyErrorSession.turnTiming : activeSession.turnTiming}
            session={emptyOnly ? emptyErrorSession : activeSession}
            onScrollToSessionMessageId={(messageId) => mark("locatedMessage", String(messageId))}
            onReplayUserMessage={(prompt) => mark("replayedPrompt", prompt)}
            onOpenSession={(sessionId) => mark("openedSession", sessionId)}
          />
        </div>
      </div>
    </App>
  </ConfigProvider>,
);
