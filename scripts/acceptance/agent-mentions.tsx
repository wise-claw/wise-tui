/** Production composer; IPC dispatch captured for explicit agent mention acceptance. */
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { ComposerRegion } from "../../src/components/ClaudeChatInput/composer-region";
import { setCollabComposerSelection, refreshCollabComposerAgents } from "../../src/stores/collabComposerStore";
import type { ClaudeSession } from "../../src/types";
import "../../src/App.css";
const session: ClaudeSession = { id: "files-composer", claudeSessionId: null, repositoryPath: "/fixture/wise", repositoryName: "wise", model: "default", status: "idle", messages: [], createdAt: Date.now(), pendingPrompt: "" };
const fixture = { selected: null as string[] | null };
Object.assign(window, { __composerFilesFixture: fixture });
mockIPC(async (command, args) => {
  if (command === "plugin:dialog|open") return fixture.selected;
  if (command === "read_project_relative_file_base64") return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6kXcAAAAASUVORK5CYII=";
  if (command === "save_composer_file") return "/fixture/composer-files/需求.txt";
  if (command === "save_composer_image") return "/fixture/composer-images/design.png";
  if (command === "plugin:event|listen") return 1;
  if (command === "plugin:event|unlisten") return;
  if (command === "collab_list_agents") return [
    { id: "global-agent", name: "全局验收助手", scope: "global", status: "enabled", bindings: [] },
    { id: "repository-agent", name: "仓库验收助手", scope: "repository", status: "enabled", bindings: [] }
  ];
  if (command === "collab_dispatch_intent") {
    document.getElementById("sent")!.textContent = JSON.stringify(args?.input);
    return { requestId: "accepted", mode: "execute", agentId: (args?.input as {agentId:string}).agentId,
      requirementId: "acceptance-requirement", state: "queued", message: "已派发", replayed: false };
  }
  if (command === "collab_list_requirements_for_session") return [];
  if (command.startsWith("collab_")) throw new Error(`Unexpected collaboration dispatch: ${command}`);
  if (/list|scan|models|commands|skills/.test(command)) return [];
  if (command === "get_app_setting") return null;
  return null;
});

void refreshCollabComposerAgents();
const noop = () => {};
createRoot(document.getElementById("root")!).render(<ConfigProvider><App><main style={{ maxWidth: 1000, margin: "40px auto" }}><h2>普通会话</h2><ComposerRegion session={session} onExecute={(_, prompt) => { document.getElementById("sent")!.textContent = prompt; return true; }} onSessionModelChange={noop} onCancel={noop} todos={[]} questionRequest={null} permissionRequest={null} followupItems={[]} revertItems={[]} respondQuestionAt={noop} dismissQuestionAt={noop} onRespondToPermission={noop} onSendFollowup={noop} onRestoreRevert={noop} /><pre id="sent" /></main></App></ConfigProvider>);
