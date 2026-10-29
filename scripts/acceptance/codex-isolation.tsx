/** Real effective-config panel, rendering a manifest exported by the SQLite regression. */
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { CollabAgentEffectiveConfigPanel } from "../../src/components/Collaboration/agents/CollabAgentEffectiveConfigPanel";
import fixture from "./codex-isolation-manifest.json";
import type { CollabAgentBinding, CollabEffectiveConfigManifest } from "../../src/types/collaboration";
import type { Repository } from "../../src/types";
const manifest=fixture.manifest as unknown as CollabEffectiveConfigManifest;
const binding=fixture.binding as unknown as CollabAgentBinding;
const repositories=fixture.repositories as unknown as Repository[];
mockIPC(async (command) => {
  if(command==="collab_effective_config") return manifest;
  throw new Error(`Unexpected fixture IPC: ${command}`);
});
const ids: string[]=[];
createRoot(document.getElementById("root")!).render(<ConfigProvider><App><main style={{padding:32,maxWidth:1100,margin:"auto"}}>
  <h2>Codex · 实际生效配置</h2>
  <CollabAgentEffectiveConfigPanel agentId={manifest.agentId} bindings={[]} groupScopes={[{groupId:fixture.group.id,name:fixture.group.name,status:"active",binding}]} projects={[]} repositories={repositories} knownMcpServerIds={ids} activeRevision={manifest.profileRevision}/>
</main></App></ConfigProvider>);
