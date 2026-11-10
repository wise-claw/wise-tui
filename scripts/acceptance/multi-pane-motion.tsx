import { useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ConfigProvider, theme } from "antd";
import { animatePaneGridEntrance } from "../../src/utils/multiPaneEnterAnimation";
import "../../src/App.css";
import "../../src/components/ClaudeSessions/index.css";

type PaneCount = 1 | 2 | 4;

function Chat({ label }: { label: string }) {
  return (
    <div className="app-claude-chat" style={{ padding: 24 }}>
      <div className="app-claude-chat-body" style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--ant-color-text-tertiary)" }}>
        {label}
      </div>
    </div>
  );
}

function Fixture() {
  const [paneCount, setPaneCount] = useState<PaneCount>(1);
  const gridRef = useRef<HTMLDivElement | null>(null);

  // 与 ClaudeMultiPaneGrid 相同的接线：挂载 / 屏数变化时级联入场。
  useLayoutEffect(() => {
    if (paneCount <= 1) return;
    const container = gridRef.current;
    if (!container) return;
    return animatePaneGridEntrance(container);
  }, [paneCount]);

  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column", background: "var(--ant-color-bg-layout)" }}>
      <div style={{ display: "flex", gap: 8, padding: 12 }}>
        {([1, 2, 4] as const).map((count) => (
          <button
            key={count}
            type="button"
            data-testid={`pane-count-${count}`}
            onClick={() => setPaneCount(count)}
            style={{
              padding: "6px 14px",
              borderRadius: 8,
              border: "1px solid var(--ant-color-border)",
              background: paneCount === count ? "var(--ant-color-primary)" : "var(--ant-color-bg-container)",
              color: paneCount === count ? "#fff" : "var(--ant-color-text)",
              cursor: "pointer",
            }}
          >
            {count === 1 ? "单屏" : `${count} 屏`}
          </button>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", padding: "0 12px 12px" }}>
        {paneCount === 1 ? (
          <Chat label="单屏会话" />
        ) : (
          <div
            ref={gridRef}
            className="app-claude-sessions__multi-panes"
            style={{
              gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
              gridTemplateRows: paneCount === 4 ? "repeat(2, 1fr)" : undefined,
            }}
          >
            {Array.from({ length: paneCount }, (_, index) => (
              <div key={index} className="app-claude-sessions__pane" data-pane-index={index}>
                <Chat label={`窗格 ${index + 1}`} />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <ConfigProvider theme={{ algorithm: new URLSearchParams(location.search).has("dark") ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
    <Fixture />
  </ConfigProvider>,
);