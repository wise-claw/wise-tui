import { expect, test } from "bun:test";
import { decideGroupComposerIntent } from "./groupComposerIntent";
const agents = [
  { id: "local", name: "仓库助手", status: "enabled", bindings: [] },
  { id: "global", name: "全局助手", status: "enabled", bindings: [] },
  { id: "disabled", name: "停用助手", status: "disabled", bindings: [] },
];
test("a group member mention stays in the group and overrides focus", () => {
  expect(decideGroupComposerIntent("@local 检查", "execute", agents, ["local"], "other"))
    .toMatchObject({kind:"group",agentId:"local",body:"检查"});
});
test("an external global agent is dispatched directly in the chosen mode", () => {
  expect(decideGroupComposerIntent("@global 聊方案", "discuss", agents, ["local"], "local"))
    .toMatchObject({kind:"direct",agentId:"global",body:"聊方案",mode:"discuss"});
});
test("ordinary group text preserves the focused recipient and body", () => {
  expect(decideGroupComposerIntent("检查文件 @./README.md", "execute", agents, ["local"], "local"))
    .toEqual({kind:"group",agentId:"local",body:"检查文件 @./README.md"});
});
test("ambiguous and disabled mentions do not broadcast to group members", () => {
  expect(decideGroupComposerIntent("@停用助手 执行", "execute", agents, ["local"], null).kind).toBe("error");
  expect(decideGroupComposerIntent("@全局助手 检查", "execute", [...agents,{...agents[1]!,id:"duplicate"}], ["local"], null).kind).toBe("error");
});
