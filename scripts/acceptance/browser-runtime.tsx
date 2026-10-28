/** Development-only UI fixture. Package installation is covered separately by updater tests. */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { mockIPC } from "@tauri-apps/api/mocks";
import { BrowserAutomationPanel } from "../../src/components/BrowserAutomation/BrowserAutomationPanel";
import { useStagehandBrowse } from "../../src/hooks/useStagehandBrowse";
let config = { env: "local", autoUpdate: true };
let updates = 0;
let running = false;
mockIPC(async (command, args) => {
  switch (command) {
    case "stagehand_browse_probe": return { sidecarReady: true, sidecarAvailable: true, cliAvailable: true, skillInstalled: true, runtime: "Node.js fixture" };
    case "stagehand_browse_daemon_status": return { running, title: running ? "验收任务" : null };
    case "stagehand_browse_load_config": return config;
    case "stagehand_browse_save_config": config = args!.config as typeof config; return config;
    case "stagehand_browse_latest_report": return {};
    case "stagehand_browse_update": updates++; return { ok: true, stdout: "验收更新完成", stderr: "", exitCode: 0 };
    case "stagehand_browse_daemon_stop": running = false; return {};
    default: throw new Error(`Unexpected IPC: ${command}`);
  }
});
function Fixture() {
  const automation = useStagehandBrowse();
  const [, render] = useState(0);
  return <main style={{ width: 430, padding: 24 }}>
    <BrowserAutomationPanel automation={automation} onClose={() => {}} />
    <button onClick={async () => { running = !running; await automation.refresh(); }}>切换运行状态</button>
    <button onClick={() => render(n => n + 1)}>读取保存结果</button>
    <output>自动更新已保存：{String(config.autoUpdate)}；手动更新次数：{updates}</output>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
