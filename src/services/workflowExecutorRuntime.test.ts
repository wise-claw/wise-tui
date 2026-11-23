import { describe, expect, test } from "bun:test";
import {
  buildAssistantRuntimePreamble,
  buildCollabAgentRuntimePreamble,
  combineExecutorPreambleWithDispatchInput,
  formatMountedCapabilitiesBlock,
  resolveWorkflowExecutorEngine,
} from "./workflowExecutorRuntime";

describe("workflowExecutorRuntime", () => {
  test("maps executor engine aliases safely", () => {
    expect(resolveWorkflowExecutorEngine("claude")).toBe("claude");
    expect(resolveWorkflowExecutorEngine("codex")).toBe("codex-rpc");
    expect(resolveWorkflowExecutorEngine("codex-rpc")).toBe("codex-rpc");
    expect(resolveWorkflowExecutorEngine("gemini")).toBe("gemini");
    expect(resolveWorkflowExecutorEngine("unknown-engine")).toBeUndefined();
    expect(resolveWorkflowExecutorEngine("")).toBeUndefined();
  });

  test("formats mounted skills and MCP servers block", () => {
    expect(formatMountedCapabilitiesBlock({})).toBe("");
    const block = formatMountedCapabilitiesBlock({
      skillIds: ["code-review", "test-gen"],
      mcpServerIds: ["github", "postgres"],
    });
    expect(block).toContain("code-review、test-gen");
    expect(block).toContain("github、postgres");
  });

  test("builds collab agent runtime preamble with SOUL, AGENTS, and bindings", () => {
    const preamble = buildCollabAgentRuntimePreamble({
      agentName: "架构师智能体",
      description: "负责系统评审",
      config: {
        soulMd: "保持客观严谨",
        agentsMd: "先分析影响面再改代码",
        skillBindings: [
          { id: "arch-review", label: "架构评审", sourcePath: null, version: null, required: false, repositoryIds: [], params: null },
        ],
        mcpBindings: [
          { serverId: "docs-mcp", label: "文档检索", tools: [], credentialRef: null, required: false, sourcePath: null },
        ],
      },
    });
    expect(preamble).toContain("架构师智能体");
    expect(preamble).toContain("保持客观严谨");
    expect(preamble).toContain("先分析影响面再改代码");
    expect(preamble).toContain("架构评审");
    expect(preamble).toContain("文档检索");
  });

  test("builds assistant preamble and combines with dispatch input", () => {
    const preamble = buildAssistantRuntimePreamble({
      assistantName: "代码审查助手",
      description: "专注发现边界 bug",
      systemPrompt: "请列出高优先级缺陷",
    });
    const combined = combineExecutorPreambleWithDispatchInput(preamble, "请检查 PR #99");
    expect(combined).toContain("代码审查助手");
    expect(combined).toContain("请列出高优先级缺陷");
    expect(combined).toContain("请检查 PR #99");
    expect(combineExecutorPreambleWithDispatchInput(undefined, "直接执行")).toBe("直接执行");
  });
});
