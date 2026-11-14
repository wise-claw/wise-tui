/** Browser-only form fixture: captures the real component's IPC payload without changing user data. */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, Button, ConfigProvider } from "antd";
import { mockIPC } from "@tauri-apps/api/mocks";
import { CollabAgentCreateModal } from "../../src/components/Collaboration/agents/CollabAgentCreateModal";
let payload: unknown;
/** `?nomodel=1` 让单次模型调用失败，用于验证对话退回到本地规则解析。 */
const noModel = new URLSearchParams(window.location.search).has("nomodel");
const draftReply = JSON.stringify({
  reply: "已按对话生成草稿",
  draft: {
    name: "对话创建官",
    description: "负责把需求拆成可验收的任务",
    skillIds: ["browser"],
    mcpServerIds: ["docs"],
    knowledgeIds: ["knowledge"],
    soulMd: "# 身份\n你是对话创建官。",
    run: { maxConcurrentAttempts: 3 },
  },
});
mockIPC(async (command, args) => {
  if (command === "run_claude_quick") {
    if (noModel) throw new Error("Claude 调用超时");
    const prompt = String((args as { prompt?: string } | undefined)?.prompt ?? "");
    const turn = prompt.split("【本轮用户输入】").pop()?.trim() ?? "";
    // 夹具按「本轮用户输入」返回不同补丁，模拟模型的多轮调整能力。
    if (turn.includes("并发上限改成 5")) {
      return JSON.stringify({ reply: "并发上限已改为 5", draft: { run: { maxConcurrentAttempts: 5 } } });
    }
    return draftReply;
  }
  if (command === "plugin:path|resolve_directory") return "/fixture/home";
  if (command === "collab_create_agent") {
    payload = args?.input;
    return { id: "acceptance-agent" };
  }
  if (command === "get_app_setting") return null;
  if (command === "get_claude_model_picker_options") return { defaultModel: "claude-default", availableModels: ["claude-default", "claude-review"] };
  if (command === "codex_list_models") return [
    { id: "codex-general", displayName: "通用模型" },
    { id: "codex-reasoner", displayName: "推理模型" },
  ];
  if (command === "collab_capability_matrix") return { claude: {}, codex: {}, "codex-rpc": {} };
  if (command === "skills_wise_home") return "/fixture/skills";
  if (command === "skills_scan_path")
    return [
      {
        name: "browser",
        location: "/fixture/skills/browser",
        hasSkillMd: true,
      },
    ];
  if (command === "assistants_list")
    return [
      {
        id: "assistant",
        name: "已有助手",
        engineId: "codex",
        model: "example-model",
        systemPrompt: "助手身份",
        defaultSkills: [],
        defaultMcps: [],
      },
    ];
  if (command === "collab_list_resources")
    return [{ id: "knowledge", title: "产品知识", latestVersion: 1 }];
  if (command === "mcp_list_servers")
    return [{ id: "docs", name: "文档服务", enabled: true }];
  if (
    command === "list_projects" ||
    command === "list_repositories" ||
    command === "load_repositories" ||
    command === "collab_list_agents"
  )
    return [];
  throw new Error(`Unexpected fixture IPC: ${command}`);
});
function Fixture() {
  const [open, setOpen] = useState(true);
  const [saved, setSaved] = useState(false);
  return (
    <>
      <Button
        onClick={() => {
          setSaved(false);
          setOpen(true);
        }}
      >
        新建智能体
      </Button>
      <CollabAgentCreateModal
        open={open}
        onClose={() => setOpen(false)}
        onCreated={() => {
          setOpen(false);
          setSaved(true);
        }}
      />
      {saved && <pre id="saved-config">{JSON.stringify(payload, null, 2)}</pre>}
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <ConfigProvider>
    <App>
      <Fixture />
    </App>
  </ConfigProvider>,
);
