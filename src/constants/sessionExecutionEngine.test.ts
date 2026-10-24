import { expect, test } from "bun:test";
import { SESSION_EXECUTION_ENGINE_LABELS, normalizeSessionExecutionEngine } from "./sessionExecutionEngine";
import { EXECUTION_ENVIRONMENT_ENGINE_MENTION_NAMES } from "./executionEnvironmentDispatch";

test("执行环境显示名称和新建会话 mention 统一", () => {
  expect(SESSION_EXECUTION_ENGINE_LABELS["codex-rpc"].title).toBe("Codex");
  expect(SESSION_EXECUTION_ENGINE_LABELS["codex-rpc"].short).toBe("Codex");
  expect(SESSION_EXECUTION_ENGINE_LABELS.cursor.title).toBe("Cursor");
  expect(EXECUTION_ENVIRONMENT_ENGINE_MENTION_NAMES["codex-rpc"]).toBe("Codex");
  expect(EXECUTION_ENVIRONMENT_ENGINE_MENTION_NAMES.cursor).toBe("Cursor");
});

test("已有引擎标识继续解析到原来的调用路径", () => {
  expect(normalizeSessionExecutionEngine("codex-rpc")).toBe("codex-rpc");
  expect(normalizeSessionExecutionEngine("codex")).toBe("codex");
  expect(normalizeSessionExecutionEngine("cursor")).toBe("cursor");
});
