import { expect, test } from "bun:test";
import { SESSION_EXECUTION_ENGINE_LABELS, normalizeSessionExecutionEngine, executionEngineSelectOptions } from "./sessionExecutionEngine";
import { EXECUTION_ENVIRONMENT_ENGINE_MENTION_NAMES } from "./executionEnvironmentDispatch";

test("执行环境显示名称和新建会话 mention 统一", () => {
  expect(SESSION_EXECUTION_ENGINE_LABELS["codex-rpc"].title).toBe("codex");
  expect(SESSION_EXECUTION_ENGINE_LABELS["codex-rpc"].short).toBe("codex");
  expect(SESSION_EXECUTION_ENGINE_LABELS.cursor.title).toBe("Cursor");
  expect(EXECUTION_ENVIRONMENT_ENGINE_MENTION_NAMES["codex-rpc"]).toBe("codex");
  expect(EXECUTION_ENVIRONMENT_ENGINE_MENTION_NAMES.cursor).toBe("Cursor");
});

test("历史 Codex 标识统一使用 RPC，其他引擎保持原路径", () => {
  expect(normalizeSessionExecutionEngine("codex-rpc")).toBe("codex-rpc");
  expect(normalizeSessionExecutionEngine("codex")).toBe("codex-rpc");
  expect(normalizeSessionExecutionEngine("cursor")).toBe("cursor");
});

test("引擎选项合并旧 Codex 标识且显示 codex", () => {
  expect(executionEngineSelectOptions(["claude", "codex", "codex-rpc", "cursor"])).toEqual([
    { value: "claude", label: "claude" }, { value: "codex-rpc", label: "codex" }, { value: "cursor", label: "cursor" },
  ]);
});
