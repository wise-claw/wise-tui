/** 多屏开合动效验收：1→N 窗格级联入场、N→M 重放、N→1 单屏淡入回归，动画收尾干净。 */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const cli = join(homedir(), ".wise/bin/wise");
const run = (...args) => JSON.parse(execFileSync(cli, ["browse", ...args], { encoding: "utf8" }));
const base = process.argv[2] || "http://localhost:16088";
const url = `${base}/scripts/acceptance/multi-pane-motion.html`;

let tab = null;
for (let attempt = 0; attempt < 4 && !tab; attempt += 1) {
  try {
    tab = run("tab", "new", url).data.pageId;
  } catch {
    execFileSync(cli, ["browse", "wait", "timeout", "1500"], { encoding: "utf8" });
  }
}
assert.ok(tab, "无法打开验收标签页");
const evalInTab = (expression) => run("eval", "--tab", tab, expression).data;
const readJson = (expression) => JSON.parse(evalInTab(expression));
const wait = (ms) => run("wait", "timeout", String(ms), "--tab", tab);
const checks = [];

const gridState = () => readJson(`JSON.stringify((() => {
  const grid = document.querySelector(".app-claude-sessions__multi-panes");
  if (!grid) return { grid: false };
  const panes = Array.from(grid.querySelectorAll(":scope > .app-claude-sessions__pane"));
  return {
    grid: true,
    count: panes.length,
    delays: panes.map((p) => p.getAnimations().map((a) => a.effect.getTiming().delay)),
    opacities: panes.map((p) => Number(getComputedStyle(p).opacity)),
    chatAnimationNames: panes.map((p) => getComputedStyle(p.querySelector(".app-claude-chat")).animationName),
  };
})())`);

wait(900);
const single = readJson(`JSON.stringify({
  chat: !!document.querySelector(".app-claude-chat"),
  animationName: getComputedStyle(document.querySelector(".app-claude-chat")).animationName,
  opacity: Number(getComputedStyle(document.querySelector(".app-claude-chat")).opacity),
})`);
assert.equal(single.chat, true);
assert.equal(single.animationName, "app-claude-chat-enter", "单屏会话应挂载入场动画");
assert.equal(single.opacity, 1, "入场结束后不透明度应回到 1");
checks.push("单屏：挂载淡入动画存在且收尾干净");

const clickAndSample = (count) => readJson(`(async () => {
  document.querySelector("[data-testid=pane-count-${count}]").click();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const grid = document.querySelector(".app-claude-sessions__multi-panes");
  if (!grid) {
    const chat = document.querySelector(".app-claude-chat");
    return JSON.stringify({
      grid: false,
      chat: !!chat,
      animationName: chat ? getComputedStyle(chat).animationName : null,
      opacity: chat ? Number(getComputedStyle(chat).opacity) : null,
    });
  }
  const panes = Array.from(grid.querySelectorAll(":scope > .app-claude-sessions__pane"));
  return JSON.stringify({
    grid: true,
    count: panes.length,
    delays: panes.map((p) => p.getAnimations().map((a) => a.effect.getTiming().delay)),
    opacities: panes.map((p) => Number(getComputedStyle(p).opacity)),
    chatAnimationNames: panes.map((p) => getComputedStyle(p.querySelector(".app-claude-chat")).animationName),
  });
})()`);

const opening = clickAndSample(2);
assert.equal(opening.grid, true);
assert.equal(opening.count, 2);
assert.deepEqual(opening.delays, [[0], [55]], "双屏打开时第二屏应延迟 55ms 级联入场");
assert.ok(opening.opacities[1] < 1, "级联进行中第二屏应仍在淡入");
assert.deepEqual(opening.chatAnimationNames, ["none", "none"], "窗格内会话不应叠加单屏入场动画");
checks.push("1→2：窗格级联淡入（0ms / 55ms），窗格内无双重动画");

wait(600);
const settled = gridState();
assert.deepEqual(settled.delays, [[], []], "动画结束后不应残留");
assert.deepEqual(settled.opacities, [1, 1]);
checks.push("动画收尾：不透明度归 1，无残留动画");

const growing = clickAndSample(4);
assert.equal(growing.count, 4);
assert.deepEqual(growing.delays, [[0], [55], [110], [165]], "2→4 应重放四屏级联");
checks.push("2→4：屏数变化立即重放级联入场");

wait(700);
const returning = clickAndSample(1);
assert.equal(returning.grid, false);
assert.equal(returning.chat, true);
assert.equal(returning.animationName, "app-claude-chat-enter");
assert.ok(returning.opacity < 1, "返回单屏应正在淡入");
checks.push("4→1：网格退出，单屏会话淡入回归");

wait(500);
for (const count of [2, 4, 2, 1]) {
  evalInTab(`document.querySelector("[data-testid=pane-count-${count}]").click(); "switch"`);
  wait(120);
}
wait(700);
const rapid = readJson(`JSON.stringify({
  grid: !!document.querySelector(".app-claude-sessions__multi-panes"),
  opacity: Number(getComputedStyle(document.querySelector(".app-claude-chat")).opacity),
  animations: document.getAnimations().length,
})`);
assert.deepEqual(rapid, { grid: false, opacity: 1, animations: 0 }, "快速连续切换后应稳定在单屏且无残留动画");
checks.push("快速连续切换 2→4→2→1：状态稳定，无动画泄漏");

evalInTab('document.querySelector("[data-testid=pane-count-4]").click(); "four"');
wait(800);
const layout = readJson(`JSON.stringify((() => {
  const panes = Array.from(document.querySelectorAll(".app-claude-sessions__pane")).map((p) => p.getBoundingClientRect());
  const [a, b, c, d] = panes;
  return {
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    sized: panes.every((r) => r.width > 100 && r.height > 100),
    disjoint: a.right <= b.left + 3 && c.right <= d.left + 3 && a.bottom <= c.top + 3 && b.bottom <= d.top + 3,
  };
})())`);
assert.deepEqual(layout, { overflowX: false, sized: true, disjoint: true }, "四屏网格应整齐分格无溢出");
checks.push("四屏布局：分格整齐、无横向溢出");

run("tab", "close", tab);
const report = { passed: true, checks };
writeFileSync("/tmp/wise-multi-pane-motion-acceptance.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));