import { describe, expect, test } from "bun:test";
import {
  applyVariableAssignments,
  normalizeVariableAssignments,
  summarizeVariableAssignments,
} from "./workflowVariableAssign";

describe("workflowVariableAssign", () => {
  test("normalizes valid variable assignments and skips invalid names", () => {
    const list = normalizeVariableAssignments([
      { id: "1", variable: "status", operation: "set", value: "ok" },
      { id: "2", variable: "123bad", operation: "set", value: "nope" },
      { variable: "notes", operation: "append", value: "{{last_output}}" },
      { variable: "temp", operation: "clear", value: "ignored" },
    ]);
    expect(list).toHaveLength(3);
    expect(list[0]).toEqual({ id: "1", variable: "status", operation: "set", value: "ok" });
    expect(list[1].operation).toBe("append");
    expect(list[2].operation).toBe("clear");
  });

  test("applies set, append, and clear operations with variable substitution", () => {
    const assignments = normalizeVariableAssignments([
      { id: "a", variable: "summary", operation: "set", value: "模块={{module}} 产出={{last_output}}" },
      { id: "b", variable: "log", operation: "append", value: "step2: {{summary}}" },
      { id: "c", variable: "obsolete", operation: "clear", value: "" },
    ]);
    const next = applyVariableAssignments(assignments, {
      variables: { module: "auth", log: "step1", obsolete: "old" },
      lastOutput: "PASS",
    });
    expect(next.summary).toBe("模块=auth 产出=PASS");
    expect(next.log).toBe("step1\nstep2: 模块=auth 产出=PASS");
    expect(next.obsolete).toBe("");
  });

  test("summarizes assignments concisely", () => {
    expect(summarizeVariableAssignments([])).toBe("未配置赋值规则");
    const summary = summarizeVariableAssignments([
      { id: "1", variable: "a", operation: "set", value: "1" },
      { id: "2", variable: "b", operation: "append", value: "2" },
      { id: "3", variable: "c", operation: "clear", value: "" },
    ]);
    expect(summary).toContain("a = 1");
    expect(summary).toContain("共 3 项");
  });
});
