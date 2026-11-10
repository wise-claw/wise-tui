/** 快捷操作合并入口验收：菜单只留一个「管理快捷操作」，弹窗内自定义 + 页脚进入编辑。 */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const cli = join(homedir(), ".wise/bin/wise");
const run = (...args) => JSON.parse(execFileSync(cli, ["browse", ...args], { encoding: "utf8" }));
const base = process.argv[2] || "http://localhost:16088";
const url = `${base}/scripts/acceptance/quick-actions-merge.html`;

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

const menuTexts = () => readJson(`JSON.stringify(
  Array.from(document.querySelectorAll(".app-session-quick-more-menu-inner .ant-dropdown-menu-item"))
    .map((el) => el.innerText.trim())
    .filter(Boolean)
)`);

wait(900);
evalInTab('document.querySelector(".app-session-quick-pill--more").click(); "opened"');
wait(400);
const items = menuTexts();
assert.equal(items.filter((text) => text === "管理快捷操作").length, 1, "合并后应只有一个管理入口");
assert.equal(items.includes("自定义快捷操作"), false, "旧的自定义入口应移除");
assert.equal(items.includes("常用语"), true, "常用语入口不受影响");
checks.push(`菜单合并：${items.join(" / ")}`);

evalInTab(`Array.from(document.querySelectorAll(".app-session-quick-more-menu-inner .ant-dropdown-menu-item"))
  .find((el) => el.innerText.trim() === "管理快捷操作").click(); "clicked"`);
wait(500);
const modal = readJson(`JSON.stringify({
  title: document.querySelector(".app-session-quick-customize-modal .ant-modal-title")?.innerText ?? "",
  rows: document.querySelectorAll(".app-session-quick-customize-modal__row").length,
  switches: document.querySelectorAll(".app-session-quick-customize-modal__visible").length,
  footer: Array.from(document.querySelectorAll(".app-session-quick-customize-modal__footer button")).map((b) => b.innerText.replace(/\\s+/g, "")),
})`);
assert.equal(modal.title, "管理快捷操作");
assert.ok(modal.rows > 0 && modal.switches === modal.rows, "弹窗应列出全部快捷操作并带显示开关");
assert.deepEqual(modal.footer, ["编辑快捷操作", "恢复默认", "完成"]);
checks.push("管理弹窗：标题统一，显示/排序列表 + 编辑入口页脚");

evalInTab(`Array.from(document.querySelectorAll(".app-session-quick-customize-modal__footer button"))
  .find((b) => b.innerText.trim() === "编辑快捷操作").click(); "to-hub"`);
wait(600);
const afterEdit = readJson(`JSON.stringify({
  hub: !!document.querySelector("[data-testid=hub-marker]"),
  modal: !!document.querySelector(".app-session-quick-customize-modal .ant-modal-title"),
})`);
assert.deepEqual(afterEdit, { hub: true, modal: false }, "编辑入口应关闭弹窗并进入助手模板管理");
checks.push("编辑快捷操作：关闭弹窗并进入助手模板管理页");

evalInTab('document.querySelector(".app-session-quick-pill--more").click(); "opened"');
wait(400);
evalInTab(`Array.from(document.querySelectorAll(".app-session-quick-more-menu-inner .ant-dropdown-menu-item"))
  .find((el) => el.innerText.trim() === "常用语").click(); "phrases"`);
wait(400);
assert.equal(evalInTab('String(!!document.querySelector("[data-testid=phrases-marker]"))'), "true");
checks.push("常用语入口回归正常");

evalInTab('document.querySelector(".app-session-quick-pill--more").click(); "opened"');
wait(400);
evalInTab(`Array.from(document.querySelectorAll(".app-session-quick-more-menu-inner .ant-dropdown-menu-item"))
  .find((el) => el.innerText.trim() === "管理快捷操作").click(); "clicked"`);
wait(500);
evalInTab(`Array.from(document.querySelectorAll(".app-session-quick-customize-modal__footer button"))
  .find((b) => b.innerText.replace(/\\s+/g, "") === "完成").click(); "done"`);
wait(500);
assert.equal(
  evalInTab('String(!!document.querySelector(".app-session-quick-customize-modal .ant-modal-title"))'),
  "false",
  "完成应关闭弹窗",
);
checks.push("重复打开 / 完成关闭稳定");

run("tab", "close", tab);
const report = { passed: true, checks };
writeFileSync("/tmp/wise-quick-actions-merge-acceptance.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));