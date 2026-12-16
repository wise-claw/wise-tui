import { joinAssistantTextPartBodies } from "../src/utils/assistantTextParts";
import { extractLatestTodoWriteFromMessages } from "../src/notifications/todoIngest";
import { applyToolResultPartsToMessages, foldToolResultUserMessagesIntoAssistant } from "../src/services/claudeStreamAssembler";
import type { ClaudeMessage, ToolUsePart } from "../src/types";

// Run with: bun scripts/benchmark-stream-processing.ts
// Synthetic CPU workloads; these do not measure model or network latency.
const fragments = Array.from({ length: 2_000 }, (_, i) => `片段 ${i} 内容。`);
const tokenFragments = Array<string>(8_000).fill("好");
const messages: ClaudeMessage[] = Array.from({ length: 1_500 }, (_, i) => ({
  id: i,
  role: "assistant",
  content: "",
  timestamp: i,
  parts: [{
    type: "tool_use",
    id: `todo-${i}`,
    name: "TodoWrite",
    status: "completed",
    input: { todos: [{ id: "task", content: `任务 ${i}`, status: "pending" }] },
  }],
}));
const toolUpdates: ToolUsePart[] = messages.map((message, i) => ({
  ...(message.parts[0] as ToolUsePart),
  output: `工具结果 ${i}`,
}));
const transcript = messages.flatMap((message, i): ClaudeMessage[] => [message, {
  id: `result-${i}`, role: "user", content: "", timestamp: i,
  parts: [toolUpdates[i]!],
}]);

function measure(name: string, iterations: number, run: () => unknown): void {
  for (let i = 0; i < 5; i += 1) run();
  const samples: number[] = [];
  for (let sample = 0; sample < 7; sample += 1) {
    const start = performance.now();
    for (let i = 0; i < iterations; i += 1) run();
    samples.push((performance.now() - start) / iterations);
  }
  samples.sort((a, b) => a - b);
  console.log(`${name}: median ${samples[3]!.toFixed(4)} ms/op`);
}

measure("Join 2,000 text fragments", 10, () => joinAssistantTextPartBodies(fragments));
measure("Join 8,000 single-character deltas", 5, () => joinAssistantTextPartBodies(tokenFragments));
measure("Find latest TodoWrite in 1,500 messages", 100, () => extractLatestTodoWriteFromMessages(messages));
measure("Fold 1,500 tool results in 3,000 transcript messages", 5, () => foldToolResultUserMessagesIntoAssistant(transcript));
measure("Apply a batch of 1,500 tool results", 10, () => applyToolResultPartsToMessages(messages, toolUpdates));

// 30 个运行会话叠加历史标签；比较同一批交错事件的列表分发成本。
const { applyStreamSessionBatch } = await import("../src/services/streamSessionBatch");
const concurrentSessions = Array.from({ length: 300 }, (_, i) => ({
  id: `tab-${i}`, claudeSessionId: `real-${i}`, repositoryPath: `/repo/${i % 10}`,
  repositoryName: `repo-${i % 10}`, model: "codex", status: i < 30 ? "running" : "idle",
  createdAt: i, pendingPrompt: "", messages: [],
})) as import("../src/types").ClaudeSession[];
const concurrentUpdates = Array.from({ length: 300 }, (_, i) => ({
  tid: `tab-${i % 30}`,
  apply: (s: import("../src/types").ClaudeSession) => ({ ...s, createdAt: s.createdAt + 1 }),
}));
measure("30 streams / 300 tabs: previous per-event list map", 100, () => {
  let next = concurrentSessions;
  for (const update of concurrentUpdates) next = next.map((s) =>
    s.id === update.tid || s.claudeSessionId === update.tid ? update.apply(s) : s);
  return next;
});
measure("30 streams / 300 tabs: indexed frame batch", 100, () =>
  applyStreamSessionBatch(concurrentSessions, concurrentUpdates));

const { publishClaudeSessions } = await import("../src/stores/claudeSessionsLiveStore");
let frame = concurrentSessions;
measure("Publish a streaming frame / 300 tabs", 300, () => {
  const next = frame.slice();
  next[0] = { ...frame[0]!, createdAt: frame[0]!.createdAt + 1 };
  publishClaudeSessions(next);
  frame = next;
});
