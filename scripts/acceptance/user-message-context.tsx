/** Engine transcript fixtures rendered with the production message and title extractors. */
import { createRoot } from "react-dom/client";
import { UserMessageDisplayBody } from "../../src/components/ClaudeSessions/UserMessageDisplayBody";
import { ClaudeChatMessageRow } from "../../src/components/ClaudeSessions/ClaudeChatMessageRow";
import { App, ConfigProvider } from "antd";
import { applyPageDevelopmentVerificationToPrompt, PAGE_DEVELOPMENT_VERIFICATION_PROMPT } from "../../src/utils/pageDevelopmentVerificationPrompt";
import { applySessionDisplayLanguageToPrompt } from "../../src/utils/sessionDisplayLanguagePrompt";
import { deriveSessionListPreviewFromMessages } from "../../src/utils/sessionListPreview";
import type { ClaudeMessage } from "../../src/types";
import "../../src/App.css";
import "../../src/components/ClaudeSessions/index.css";

const fixtures = [
  ["complete", applySessionDisplayLanguageToPrompt("zh-CN", `你好\n\n${PAGE_DEVELOPMENT_VERIFICATION_PROMPT}`)],
  ["truncated", "你好\n<wise-page-development-verification>\n执行说明和上下文"],
  ["long", applyPageDevelopmentVerificationToPrompt("请检查页面。\n".repeat(30), "codex")],
];
const spacingMessages: ClaudeMessage[] = [
  { id: 100, role: "user", content: "你好", parts: [{ type: "text", text: "你好" }], timestamp: 1 },
  { id: 101, role: "assistant", content: "你好！有什么我可以帮你处理的？", parts: [{ type: "text", text: "你好！有什么我可以帮你处理的？" }], timestamp: 2 },
];
const spacingPreview = new URLSearchParams(location.search).has("spacing");
createRoot(document.getElementById("root")!).render(
  <ConfigProvider><App><main style={{ maxWidth: 900, margin: "32px auto", padding: 16 }}>
    {spacingPreview ? <div className="app-claude-messages" style={{ height: 500 }}>
      {spacingMessages.map((msg, index) => <div key={msg.id} className={`app-claude-messages-virtual-row${index ? " app-claude-messages-virtual-row--group-start" : " app-claude-messages-virtual-row--user-sticky"}`}>
        <ClaudeChatMessageRow msg={msg} streamingThisBubble={false} mergedWithPrevious={false} toolUser={false} />
      </div>)}
    </div> : <>
    {fixtures.map(([id, content], index) => {
      const msg: ClaudeMessage = { id: index, role: "user", content, parts: [{ type: "text", text: content }], timestamp: index };
      return <section id={id} key={id} style={{ marginBottom: 32, padding: 16, background: "#eef7ff" }}>
        <h3 className="session-title">{deriveSessionListPreviewFromMessages([msg])}</h3>
        <UserMessageDisplayBody msg={msg} />
      </section>;
    })}</>}
  </main></App></ConfigProvider>,
);
