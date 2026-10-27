import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { SessionTraceExplorer } from "../../src/components/ClaudeSessions/SessionTraceExplorer";
import type { SessionLinkRecord } from "../../src/types/sessionLink";

const base = Date.parse("2026-10-27T09:03:39+08:00");
const records: SessionLinkRecord[] = [];
const record = (turn: number, id: string, kind: string, layer: SessionLinkRecord["layer"], detail: string, extra: Partial<SessionLinkRecord> = {}): SessionLinkRecord => ({ id, timestampMs: base + turn * 60000 + records.length * 120, layer, kind, turnIndex: turn, summary: detail.slice(0, 110), detail, observed: true, source: "jsonl", ...extra });
for (let turn = 1; turn <= 3; turn++) {
  records.push(record(turn, `user-${turn}`, "user_input", "input", ["检查会话的启动与执行流程。", "分析关键路径上的性能瓶颈，保留必要的监听与校验。", "优化会话执行链路，移除关键路径中的串行等待。"][turn - 1]!));
  records.push(record(turn, `input-${turn}`, "model_input", "model_input", "模型请求正文", { inputScope: "model_request", source: "llm_proxy", payload: { model: "example-model", system: "检查仓库执行链路，保留现有能力并验证改动。", messages: [{ role: "user", content: records[records.length - 1]!.detail }], tools: [{ name: "Bash", input_schema: { type: "object", properties: { command: { type: "string" } } } }, { name: "Read" }], max_tokens: 8192 } }));
  records.push(record(turn, `thought-${turn}`, "thinking", "protocol", "先定位会话准备、进程启动和事件监听之间的依赖，确认哪些操作可以并行。"));
  const count = turn === 3 ? 135 : 4;
  for (let i = 0; i < count; i++) {
    const name = i === 0 ? "Read" : i === 2 ? "Skill" : i === 3 ? "mcp__docs__search" : i === 5 ? "apply_patch" : "Bash";
    const input = name === "Read" ? { file_path: "src/services/claudeSessionRuntime.ts" } : name === "Skill" ? { skill: "performance-audit" } : name.startsWith("mcp") ? { query: "会话事件监听生命周期" } : name === "apply_patch" ? { patch: "*** Update File: src/services/claudeSpawnExtras.ts\n@@\n- await prepareConfig();\n- await registerListeners();\n+ await Promise.all([prepareConfig(), registerListeners()]);" } : { command: i === 1 ? "rg -n 'spawn|registerListeners|prepareConfig' src/services" : i === 6 ? "bun test src/utils/sessionExecutionEngine.test.ts" : `rg -n 'session|runtime' src/services/module-${i}.ts`, description: "检查执行链路中的依赖关系" };
    const layer = name === "Skill" ? "skill" : name.startsWith("mcp") ? "mcp" : "tool";
    const call = record(turn, `${turn}-call-${i}`, layer === "tool" ? "tool_use" : layer, layer, name, { toolUseId: `call-${turn}-${i}`, toolName: name, payload: { type: "tool_use", id: `call-${turn}-${i}`, name, input }, status: "running" });
    records.push(call);
    const failed = turn === 3 && i === 8;
    records.push(record(turn, `${turn}-result-${i}`, "tool_result", layer, failed ? "路径不存在：src/services/module-8.ts" : i === 6 ? "12 pass · 0 fail\n全部执行引擎路由测试通过。" : i === 0 ? "export async function prepareSessionRuntime() {\n  await initializeListeners();\n  return resolveRuntime();\n}" : "已完成检查，找到 3 处相关调用。", { toolUseId: call.toolUseId, toolName: name, status: failed ? "error" : "completed" }));
  }
  records.push(record(turn, `output-${turn}`, "assistant_text", "protocol", "已定位两处可以并行的启动准备：配置解析与事件监听注册。接下来将核对取消路径与异常恢复，确认并行后不会遗漏必要的监听和验证。"));
  for (let i = 0; i < (turn === 3 ? 350 : 8); i++) records.push(record(turn, `${turn}-raw-${i}`, "jsonl_other", "protocol", `response_item · event ${i}`, { rawJsonlLine: JSON.stringify({ type: "stream_event", index: i, timestamp: base, payload: { type: "delta", text: "演示协议数据" } }) }));
}
const previewRecords = new URLSearchParams(location.search).get("capture") === "missing" ? records.map(record => record.layer !== "model_input" ? record : {
  ...record, observed: false, source: "jsonl" as const, inputScope: "visible_context" as const,
  payload: { userInput: { timestamp: record.timestampMs, ordinal: 189, type: "event_msg", payload: { type: "item_completed", thread_id: "demo-thread-id", item: { type: "UserMessage", id: "demo-item-id", content: [{ type: "text", text: records.find(entry => entry.turnIndex === record.turnIndex && entry.layer === "input")!.detail }] } } }, captureStatus: "未捕获完整模型请求" },
}) : records;
const richInstructions = "# 会话执行规范\n\n检查仓库执行链路，保留现有能力，并记录每一步的验证结果。\n\n## 工作原则\n\n- **先确认依赖**，再调整执行顺序。\n- 工具参数、返回结果和错误必须能够追溯。\n- 使用 `Promise.all` 并行处理互不依赖的准备操作。\n\n## 执行顺序\n\n1. 读取运行时配置。\n2. 检查监听注册与取消路径。\n3. 完成修改并运行针对性测试。\n\n| 阶段 | 需要保留的内容 |\n| --- | --- |\n| 模型输入 | 指令、消息和工具定义 |\n| 工具执行 | 命令、参数、返回和状态 |\n| 结果验证 | 测试结果与原始记录 |\n\n## 并行准备示例\n\n```ts\nawait Promise.all([\n  prepareConfig(),\n  registerListeners(),\n]);\n```";
const displayRecords = new URLSearchParams(location.search).get("format") === "rich" ? previewRecords.map(record => record.layer !== "model_input" ? record : {
  ...record, inputScope: "context_fragment" as const, source: "jsonl" as const,
  payload: { base_instructions: { text: richInstructions }, model: "example-model", tools: [{ name: "Bash", description: "执行命令并返回结果", input_schema: { type: "object", properties: { command: { type: "string" } } } }, { name: "Read", description: "读取文件内容" }] },
}) : previewRecords;
function Preview() {
  const [query, setQuery] = useState(""); const [inputOnly, setInputOnly] = useState(false);
  return <><header className="preview-header"><span style={{ color: "#10b981" }}>●</span><b>全链路分析</b><span>当前会话 · wise-tui</span><small>交互预览 · 演示数据</small></header><nav className="preview-toolbar"><button aria-pressed={!inputOnly} onClick={() => setInputOnly(false)}>执行链路</button><button aria-pressed={inputOnly} onClick={() => setInputOnly(true)}>模型输入</button><input placeholder="搜索命令、文件、调用 ID 或原始内容" aria-label="搜索链路" value={query} onChange={event => setQuery(event.target.value)} /></nav><div className="preview-content"><SessionTraceExplorer records={displayRecords} searchText={query} modelInputOnly={inputOnly} /></div></>;
}
createRoot(document.getElementById("root")!).render(<Preview />);
