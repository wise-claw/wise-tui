import { useEffect, useState } from "react";
import { Select } from "antd";
import { getClaudeModelPickerOptions } from "../../../services/claude";
import { listCodexModels } from "../../../services/codex";
import { listCursorModels } from "../../../services/cursorAgent";
import { listOpencodeModels } from "../../../services/opencode";
import { listGeminiModels } from "../../../services/gemini";
import { listQoderModels } from "../../../services/qoder";
import { listAntigravityModels } from "../../../services/antigravity";
import { listDeepSeekModels } from "../../../services/deepseek";
import { listCodeBuddyModels } from "../../../services/codebuddy";
import { loadExecutionEngineModelLists } from "../../../services/executionEngineModelListCache";

interface Props {
  engine: string;
  repositoryPath?: string;
  value: string | null;
  onChange: (model: string | null) => void;
}

interface ModelItem { id: string; displayName: string }
const loaders: Record<string, () => Promise<ModelItem[]>> = {
  codex: listCodexModels,
  "codex-rpc": listCodexModels,
  cursor: listCursorModels,
  opencode: listOpencodeModels,
  gemini: listGeminiModels,
  qoder: listQoderModels,
  antigravity: listAntigravityModels,
  deepseek: listDeepSeekModels,
  codebuddy: listCodeBuddyModels,
};

/** 与会话共用运行环境模型目录；保留已有及自定义模型 ID。 */
export function CollabAgentModelSelect({ engine, repositoryPath, value, onChange }: Props) {
  const [items, setItems] = useState<ModelItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  useEffect(() => {
    let active = true;
    setItems([]);
    setSearch("");
    setLoading(true);
    void (async () => {
      try {
        const cached = await loadExecutionEngineModelLists();
        const kind = engine === "codex-rpc" ? "codex" : engine;
        const rows = kind === "claude"
          ? cached.claude?.availableModels.map((id) => ({ id, displayName: id }))
          : kind === "codex" || kind === "cursor" || kind === "opencode" || kind === "gemini" || kind === "qoder" || kind === "antigravity" || kind === "deepseek" || kind === "codebuddy"
            ? cached[kind] : [];
        if (active) setItems(rows ?? []);
      } catch { /* 缓存不可用时继续读取运行环境。 */ }
      try {
        const rows = engine === "claude"
          ? (await getClaudeModelPickerOptions(repositoryPath)).availableModels.map((id) => ({ id, displayName: id }))
          : await loaders[engine]?.() ?? [];
        if (active && rows.length) setItems(rows);
      } catch { /* 保留缓存、自定义值和默认模型选项。 */ }
      finally { if (active) setLoading(false); }
    })();
    return () => { active = false; };
  }, [engine, repositoryPath]);

  const options = new Map(items.map((item) => [item.id, {
    value: item.id,
    label: item.displayName === item.id ? item.id : `${item.displayName}（${item.id}）`,
  }]));
  if (value && !options.has(value)) options.set(value, { value, label: value });
  const custom = search.trim();
  if (custom && !options.has(custom)) options.set(custom, { value: custom, label: `使用自定义模型：${custom}` });
  return <Select
    aria-label="模型"
    className="collab-agent-model-select"
    style={{ width: "100%", minWidth: 200 }}
    showSearch
    allowClear
    loading={loading}
    value={value ?? ""}
    placeholder="选择模型或搜索模型 ID"
    options={[{ value: "", label: "跟随执行环境默认模型" }, ...options.values()]}
    optionFilterProp="label"
    onSearch={setSearch}
    onOpenChange={(open) => { if (!open) setSearch(""); }}
    onChange={(model?: string) => { setSearch(""); onChange(model || null); }}
  />;
}
