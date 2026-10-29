/** Real version component, deterministic IPC boundary; no packages are installed. */
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { RuntimeEnvironmentVersion } from "../../src/components/ClaudeChatInput/RuntimeEnvironmentVersion";
let installed: string | undefined;
let fail = false;
let refreshes = 0;
mockIPC(async (command, args) => {
  if (command === "agent_registry_list") return [];
  if (command === "agent_registry_refresh") {
    if (!args?.force) throw new Error("Must force detection");
    refreshes++;
    await new Promise(resolve => setTimeout(resolve, 600));
    if (fail) throw new Error("模拟探测失败：Node.js 不可用");
    return [];
  }
  if (command === "agent_registry_check_latest") return {
    kind: "codex", installed, latest: "0.159.3", manual: false, upgradable: !!installed && installed !== "codex-cli 0.159.3", checkedAt: 1,
  };
  throw new Error(`Unexpected IPC: ${command}`);
});
function Fixture() {
  const [, render] = useState(0);
  return <ConfigProvider><main style={{ width: 360, margin: 32, fontFamily: "sans-serif" }}>
    <h3>执行环境</h3>
    <RuntimeEnvironmentVersion engine="codex-rpc" active />
    <p><button onClick={() => { installed = "codex-cli 0.159.3"; render(n => n + 1); }}>模拟外部安装完成</button></p>
    <p><button onClick={() => { fail = !fail; render(n => n + 1); }}>切换探测故障</button></p>
    <output>刷新调用次数：{refreshes}</output>
  </main></ConfigProvider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
