import { describe, expect, test } from "bun:test";
import { groupMemberState } from "./groups";
import type { CollabAgentGroup } from "../../types/collaboration";

describe("群组成员运行状态", () => {
  const member = { agentId: "a", name: "成员", status: "draft", revision: 1, instanceId: "i", taskState: null };
  const group = { status: "active" } as CollabAgentGroup;
  test("已发布的定义在工作范围内待命，状态取自实例任务", () => {
    expect(groupMemberState(group, member)).toBe("保活待命");
    expect(groupMemberState(group, { ...member, taskState: "running" })).toBe("处理中");
    expect(groupMemberState(group, { ...member, taskState: "ready" })).toBe("等待执行");
    expect(groupMemberState(group, { ...member, taskState: "failed" })).toBe("执行失败");
    expect(groupMemberState(group, { ...member, blockReasons: ["缺少引擎能力"] })).toBe("配置待完善");
  });
  test("暂停和停用优先于旧任务状态", () => {
    expect(groupMemberState({ ...group, status: "paused" }, { ...member, taskState: "running" })).toBe("已暂停");
    expect(groupMemberState(group, { ...member, status: "disabled" })).toBe("已停用");
  });
});

describe("群消息分页合并", () => {
  test("历史页、新消息和任务状态刷新不会覆盖或重复消息", async () => {
    const { mergeCollabGroupMessages } = await import("./groups");
    const row = (id: string, sequence: number, content: string) => ({ id, sequence, content, senderAgentId: null, mentions: [], createdAt: sequence });
    const result = mergeCollabGroupMessages([row("b", 2, "旧状态"), row("c", 3, "最近")], [row("a", 1, "更早"), row("b", 2, "已完成")]);
    expect(result.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(result[1]!.content).toBe("已完成");
  });
});
