/** 左栏 Git / 会话 / 仓库切换动效验收：wise-browse 驱动，检查切换时确实触发入场动画。 */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const cli = join(homedir(), ".wise/bin/wise");
const run = (...args) => JSON.parse(execFileSync(cli, ["browse", ...args], { encoding: "utf8" }));
const base = process.argv[2] || "http://localhost:16088";
const opened = run("tab", "new", `${base}/scripts/acceptance/switch-motion.html`);
const tab = opened.data.pageId;
const evalInTab = (expression) => run("eval", "--tab", tab, expression).data;
const wait = (ms) => run("wait", "timeout", String(ms), "--tab", tab);

wait(800);
assert.equal(evalInTab('document.querySelectorAll(".git-diff-mode").length') >= 1, true, "git 面板应完成首帧渲染");

const checks = [];

const repoSwitch = evalInTab(`window.__motion = [];
document.querySelector("[data-testid=repo-repo-b]").click();
requestAnimationFrame(() => {
  const body = document.querySelector(".git-panel-body");
  const chat = document.querySelector(".app-claude-chat");
  const tree = document.querySelector(".app-workspace-session-tree");
  window.__motion.push({
    git: Array.from(body.children).flatMap((el) => el.getAnimations().map((a) => a.animationName)),
    chat: chat.getAnimations().map((a) => a.effect.getTiming().duration),
    tree: tree.getAnimations().map((a) => a.animationName),
  });
});
"armed"`);
assert.equal(repoSwitch, "armed");
wait(400);
const repoMotion = JSON.parse(evalInTab("JSON.stringify(window.__motion)"));
assert.ok(repoMotion[0].git.includes("git-panel-content-enter"), `git 面板切仓应淡入：${JSON.stringify(repoMotion[0].git)}`);
assert.deepEqual(repoMotion[0].chat, [180], `会话区切仓应淡入：${JSON.stringify(repoMotion[0].chat)}`);
assert.ok(repoMotion[0].tree.includes("app-workspace-session-tree-enter"), `会话树展开应淡入：${JSON.stringify(repoMotion[0].tree)}`);
checks.push("切仓：git 面板 / 会话区 / 会话树均触发入场动画");

wait(300);
const sessionSwitch = evalInTab(`window.__sessionMotion = [];
document.querySelectorAll(".app-workspace-session-tree__row")[1].click();
requestAnimationFrame(() => {
  const chat = document.querySelector(".app-claude-chat");
  window.__sessionMotion.push({
    session: chat.getAttribute("data-chat-session"),
    animations: chat.getAnimations().map((a) => a.effect.getTiming().duration),
    activeRow: document.querySelector(".app-workspace-session-tree__row--active")?.textContent ?? "",
  });
});
"armed"`);
assert.equal(sessionSwitch, "armed");
wait(400);
const sessionMotion = JSON.parse(evalInTab("JSON.stringify(window.__sessionMotion)"));
assert.deepEqual(sessionMotion[0].animations, [180], `切会话应淡入：${JSON.stringify(sessionMotion[0].animations)}`);
assert.ok(sessionMotion[0].activeRow.includes("统一消息区层级"), "切会话后高亮行应更新");
checks.push("切会话：会话区淡入且高亮行同步");

const report = { passed: true, checks };
writeFileSync("/tmp/wise-switch-motion-acceptance.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
