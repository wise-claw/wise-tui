import { AutoComplete, Form, Select } from "antd";
import type { FormInstance } from "antd";
import { useEffect, useState } from "react";
import { normalizeSessionExecutionEngine, SESSION_EXECUTION_ENGINES_OFFERED, SESSION_EXECUTION_ENGINE_LABELS, type SessionExecutionEngine } from "../../constants/sessionExecutionEngine";
import { executionEngineModelListKind, loadExecutionEngineModelLists } from "../../services/executionEngineModelListCache";
import { getClaudeModelPickerOptions } from "../../services/claude";
import { listCodexModels } from "../../services/codex";
import { listCursorModels } from "../../services/cursorAgent";
import { listOpencodeModels } from "../../services/opencode";
import { listGeminiModels } from "../../services/gemini";
import { listQoderModels } from "../../services/qoder";
import { listAntigravityModels } from "../../services/antigravity";
import { listDeepSeekModels } from "../../services/deepseek";
import { listCodeBuddyModels } from "../../services/codebuddy";

export function ScheduledTaskRuntimeFields({ form, repositoryPath }: { form: FormInstance; repositoryPath: string }) {
  const rawEngine = Form.useWatch("executionEngine", form) as SessionExecutionEngine | undefined;
  const engine = rawEngine ? normalizeSessionExecutionEngine(rawEngine) : undefined;
  useEffect(() => {
    if (rawEngine === "codex") form.setFieldValue("executionEngine", "codex-rpc");
  }, [rawEngine, form]);
  const [options, setOptions] = useState<{ value: string; label: string }[]>([]);
  useEffect(() => {
    let active = true;
    setOptions([]);
    if (!engine) return;
    const kind = executionEngineModelListKind(engine);
    const apply = (items: { id: string; displayName: string }[]) => {
      if (active) setOptions(items.map((item) => ({ value: item.id, label: item.displayName })));
    };
    void (async () => {
      const cached = await loadExecutionEngineModelLists();
      if (!active) return;
      if (kind === "claude") apply((cached.claude?.availableModels ?? []).map((id) => ({ id, displayName: id })));
      else if (kind) apply(cached[kind] ?? []);
      try {
        const items = engine === "claude" ? (await getClaudeModelPickerOptions(repositoryPath)).availableModels.map((id) => ({ id, displayName: id }))
          : engine === "codex" || engine === "codex-rpc" ? await listCodexModels()
          : engine === "cursor" ? await listCursorModels()
          : engine === "opencode" ? await listOpencodeModels()
          : engine === "gemini" ? await listGeminiModels()
          : engine === "qoder" ? await listQoderModels()
          : engine === "antigravity" ? await listAntigravityModels()
          : engine === "deepseek" ? await listDeepSeekModels()
          : engine === "codebuddy" ? await listCodeBuddyModels(repositoryPath) : [];
        if (items.length) apply(items);
      } catch { /* 保留缓存和自定义模型输入。 */ }
    })().catch(() => {});
    return () => { active = false; };
  }, [engine, repositoryPath]);
  return <div className="app-scheduled-tasks-drawer__runtime-fields">
    <Form.Item name="executionEngine" label="执行环境">
      <Select allowClear placeholder="沿用默认环境" options={[
        ...SESSION_EXECUTION_ENGINES_OFFERED.map((value) => ({ value, label: SESSION_EXECUTION_ENGINE_LABELS[value].title })),
      ]} onChange={() => form.setFieldValue("model", "")} />
    </Form.Item>
    <Form.Item name="model" label="模型">
      <AutoComplete allowClear disabled={!engine} options={options} placeholder="默认模型，或输入模型 ID" filterOption={(input, option) => `${option?.value} ${option?.label}`.toLowerCase().includes(input.toLowerCase())} />
    </Form.Item>
  </div>;
}
