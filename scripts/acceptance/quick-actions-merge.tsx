import { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider, theme } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { SessionQuickActionsBar } from "../../src/components/ClaudeSessions/SessionQuickActionsBar";
import "../../src/App.css";
import "../../src/components/ClaudeSessions/index.css";

mockIPC(async (command) => {
  if (command === "plugin:event|listen") return 1;
  if (/list|scan|models|commands|skills|watcher/.test(command)) return [];
  return null;
});

function Fixture() {
  const [hubOpen, setHubOpen] = useState(false);
  const [phrasesOpen, setPhrasesOpen] = useState(false);
  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column", background: "var(--ant-color-bg-layout)" }}>
      <main style={{ flex: 1, minHeight: 0, margin: 12, borderRadius: 16, background: "var(--ant-color-bg-container)", display: "flex", alignItems: "center", justifyContent: "center" }}>
        {hubOpen ? (
          <div data-testid="hub-marker" style={{ fontSize: 16 }}>助手模板管理页（Author 域）</div>
        ) : phrasesOpen ? (
          <div data-testid="phrases-marker" style={{ fontSize: 16 }}>常用语面板</div>
        ) : (
          <div style={{ color: "var(--ant-color-text-tertiary)" }}>会话区</div>
        )}
      </main>
      <div style={{ padding: "0 12px 12px" }}>
        <SessionQuickActionsBar
          onOpenCommonPhrases={() => { setPhrasesOpen(true); setHubOpen(false); }}
          onOpenAssistantsHub={() => { setHubOpen(true); setPhrasesOpen(false); }}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <ConfigProvider theme={{ algorithm: new URLSearchParams(location.search).has("dark") ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
    <App><Fixture /></App>
  </ConfigProvider>,
);