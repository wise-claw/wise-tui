import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button, ConfigProvider, theme as antdTheme } from "antd";
import zhCN from "antd/locale/zh_CN";
import { BrowserStartPage } from "./components/BrowserStartPage";
import { recordBrowserVisit } from "./services/browserStartPage";

recordBrowserVisit("https://github.com/openai/codex", "openai/codex: CLI coding agent");
recordBrowserVisit("https://developer.mozilla.org/zh-CN/docs/Web/CSS", "CSS 参考 - MDN");
recordBrowserVisit("https://arxiv.org/list/cs.AI/recent", "Artificial Intelligence");

function Harness() {
  const [dark, setDark] = useState(false);
  const [last, setLast] = useState<string | null>(null);
  return (
    <ConfigProvider
      locale={zhCN}
      theme={{ algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm }}
    >
      <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column" }}>
        <div
          style={{
            padding: 8,
            display: "flex",
            gap: 8,
            alignItems: "center",
            background: dark ? "#141414" : "#ffffff",
            color: dark ? "#eee" : "#333",
          }}
        >
          <Button
            size="small"
            onClick={() => {
              const next = !dark;
              setDark(next);
              document.documentElement.setAttribute("data-wise-theme", next ? "dark" : "light");
            }}
          >
            切换深浅
          </Button>
          <span style={{ fontSize: 12 }}>onNavigate: {last ?? "（无）"}</span>
        </div>
        <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
          <BrowserStartPage isActive onNavigate={(url) => setLast(url)} />
        </div>
      </div>
    </ConfigProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
