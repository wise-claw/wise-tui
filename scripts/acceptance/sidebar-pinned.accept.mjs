/** 置顶会话行数验收：置顶行永远可见且不占默认展示行数，「更多」只统计未置顶行。 */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const cli = join(homedir(), ".wise/bin/wise");
const run = (...args) => JSON.parse(execFileSync(cli, ["browse", ...args], { encoding: "utf8" }));
const base = process.argv[2] || "http://localhost:16088";
const url = `${base}/scripts/acceptance/sidebar-pinned.html`;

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

const snapshot = () => readJson(`JSON.stringify({
  titles: Array.from(document.querySelectorAll(".app-workspace-session-tree__title")).map((el) => el.textContent),
  pins: document.querySelectorAll(".app-workspace-session-tree__pin").length,
  more: !!document.querySelector(".app-workspace-session-tree__more"),
})`);

wait(900);
const initial = snapshot();
assert.deepEqual(initial.titles, ["置顶的老会话", "最新会话零", "会话一", "会话二"], "置顶行在最前，未置顶仍占满默认 3 行");
assert.equal(initial.pins, 1);
assert.equal(initial.more, true, "还有 2 条未置顶被折叠，应出现「更多」");
checks.push("置顶不占限额：1 置顶 + 3 未置顶，更多入口仍在");

evalInTab('document.querySelector(".app-workspace-session-tree__more").click(); "more"');
wait(350);
const expanded = snapshot();
assert.deepEqual(expanded.titles, ["置顶的老会话", "最新会话零", "会话一", "会话二", "会话三", "会话四"]);
assert.equal(expanded.more, false, "未置顶全部展示后「更多」应消失");
checks.push("更多会话：追加行数只作用于未置顶，展开后入口消失");

evalInTab('document.querySelector("[data-testid=unpin]").click(); "unpinned"');
wait(400);
const unpinned = snapshot();
assert.deepEqual(unpinned.titles, ["最新会话零", "会话一", "会话二", "会话三", "会话四", "置顶的老会话"], "取消置顶后回到时间序");
assert.equal(unpinned.pins, 0);
assert.equal(unpinned.more, false, "已展开的行数不因取消置顶回收");
checks.push("取消置顶：回到时间序，已展开行数保持");

evalInTab('document.querySelector("[data-testid=repin]").click(); "repinned"');
wait(400);
const repinned = snapshot();
assert.equal(repinned.titles[0], "置顶的老会话");
assert.equal(repinned.pins, 1);
checks.push("重新置顶：立即回到顶部并带置顶标记");

const layout = readJson(`JSON.stringify((() => {
  const aside = document.querySelector("[data-testid=sidebar]").getBoundingClientRect();
  const rows = Array.from(document.querySelectorAll(".app-workspace-session-tree__row")).map((el) => el.getBoundingClientRect());
  return {
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    rowsInside: rows.every((r) => r.left >= aside.left - 1 && r.right <= aside.right + 1 && r.width > 100),
    titlesVisible: Array.from(document.querySelectorAll(".app-workspace-session-tree__title")).every((el) => el.getBoundingClientRect().width > 40),
  };
})())`);
assert.deepEqual(layout, { overflowX: false, rowsInside: true, titlesVisible: true }, "侧栏行不应溢出或被压没");
checks.push("布局：行宽正常、无横向溢出、标题可见");

run("open", url, "--tab", tab);
wait(900);
const reloaded = snapshot();
assert.deepEqual(reloaded.titles, ["置顶的老会话", "最新会话零", "会话一", "会话二"], "重载后默认仍只展示 3 条未置顶");
assert.equal(reloaded.more, true);
checks.push("重载：默认限额恢复，置顶行依旧不占限额");

run("tab", "close", tab);
const report = { passed: true, checks };
writeFileSync("/tmp/wise-sidebar-pinned-acceptance.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));