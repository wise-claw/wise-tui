/** 会话底栏入口验收：我发送的消息（定位 / 填入输入框 / 再次执行 / 复制）与执行报错记录（定位 / 删除 / 持久化）。 */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const cli = join(homedir(), ".wise/bin/wise");
const run = (...args) => JSON.parse(execFileSync(cli, ["browse", ...args], { encoding: "utf8" }));
const base = process.argv[2] || "http://localhost:16088";
const url = `${base}/scripts/acceptance/session-footer-entries.html`;

// 共享浏览器可能正在冷启动并短暂占用登录档案，重试拿独立标签页，避免污染其它会话的页面。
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

const popoverHidden = () =>
  evalInTab(
    'String(document.querySelector(".app-session-footer-user-messages-popover")?.classList.contains("ant-popover-hidden") ?? true)',
  ) === "true";
const openUserMessages = () => {
  evalInTab('document.querySelector("[aria-label=\\"查看本会话我发送的消息\\"]").click(); "opened"');
  wait(350);
};

wait(900);
const initial = readJson(`JSON.stringify({
  userEntry: !!document.querySelector("[aria-label='查看本会话我发送的消息']"),
  dangerLabel: document.querySelector(".app-engine-status__entry--danger")?.getAttribute("aria-label") ?? null,
})`);
assert.equal(initial.userEntry, true, "底栏应出现「我发送的消息」入口");
assert.equal(initial.dangerLabel, "会话执行报错 1 条", "无错误文本的 error 会话不计入，应只有 1 条报错记录");
checks.push("底栏渲染两个入口；无消息的 error 会话不产生记录");

openUserMessages();
const rows = readJson(`JSON.stringify({
  title: document.querySelector(".app-session-footer-user-messages-popover .ant-popover-title")?.innerText ?? "",
  texts: Array.from(document.querySelectorAll(".app-session-footer-user-messages__item-text")).map((el) => el.innerText),
  actions: Array.from(document.querySelectorAll(".app-session-footer-user-messages__row")[0].querySelectorAll("button")).map((b) => b.getAttribute("aria-label")).filter(Boolean),
})`);
assert.equal(rows.title, "我发送的消息 · 3");
assert.ok(rows.texts[0].startsWith("再补充一下"), "列表应按时间倒序，最新提问在最前");
assert.deepEqual(rows.actions, ["填入会话输入框", "再次执行该消息", "复制消息"]);
checks.push("我发送的消息：倒序列表 + 填入 / 再次执行 / 复制三个操作");

evalInTab('document.querySelector(".app-session-footer-user-messages__item").click(); "located"');
wait(350);
assert.equal(evalInTab('document.body.dataset.locatedMessage ?? ""'), "103", "点击条目应定位到该消息");
assert.equal(popoverHidden(), true, "定位后浮层应收起");
checks.push("定位：回调收到消息 id 且浮层收起");

evalInTab(`window.__composerInsert = null;
window.addEventListener("wise:apply-starter-prompt", (event) => { window.__composerInsert = event.detail; });
"armed"`);
openUserMessages();
evalInTab('document.querySelector("[aria-label=\\"填入会话输入框\\"]").click(); "inserted"');
wait(350);
const insert = readJson("JSON.stringify(window.__composerInsert)");
assert.equal(insert.sessionId, "tab-active");
assert.ok(insert.composerMain.startsWith("再补充一下"), "填入输入框应带上该条提问正文");
assert.equal(popoverHidden(), true);
checks.push("填入输入框：向本会话 composer 派发插入事件");

openUserMessages();
evalInTab('document.querySelector("[aria-label=\\"再次执行该消息\\"]").click(); "replayed"');
wait(350);
assert.ok(evalInTab('document.body.dataset.replayedPrompt ?? ""').startsWith("再补充一下"), "再次执行应回传该条提问");
assert.equal(popoverHidden(), true);
checks.push("再次执行：回传提问正文并收起浮层");

evalInTab('document.querySelector(".app-engine-status__entry--danger").click(); "opened"');
wait(400);
const modal = readJson(`JSON.stringify({
  title: document.querySelector(".ant-modal-title")?.innerText ?? "",
  row: document.querySelector(".app-session-error-log__row")?.innerText ?? "",
  toolbar: document.querySelector(".app-session-error-log__toolbar")?.innerText ?? "",
})`);
assert.equal(modal.title, "会话执行报错记录 · 1");
assert.ok(modal.row.includes("wise-flow") && modal.row.includes("API key has expired"), "记录应带仓库与错误正文");
assert.ok(modal.toolbar.includes("删除选中（0）"), "未选中时批量删除应禁用");
checks.push("报错记录：弹窗展示仓库 / 引擎 / 错误正文与批量工具栏");

evalInTab('document.querySelector(".app-session-error-log__main").click(); "opened-session"');
wait(400);
assert.equal(evalInTab('document.body.dataset.openedSession ?? ""'), "tab-error", "点击记录应定位到对应会话");
assert.equal(evalInTab('String(document.querySelectorAll(".ant-modal-wrap").length)'), "0", "定位后弹窗应关闭");
checks.push("报错定位：跳转到出错会话并关闭弹窗");

evalInTab('document.querySelector(".app-engine-status__entry--danger").click(); "opened"');
wait(400);
evalInTab('document.querySelector(".app-session-error-log__checkbox input").click(); "checked"');
wait(250);
assert.ok(evalInTab('document.querySelector(".app-session-error-log__toolbar").innerText').includes("删除选中（1）"));
evalInTab('Array.from(document.querySelectorAll(".app-session-error-log__toolbar button")).find((b) => b.innerText.includes("删除选中")).click(); "deleted"');
wait(450);
const afterDelete = readJson(`JSON.stringify({
  entry: !!document.querySelector(".app-engine-status__entry--danger"),
  toast: Array.from(document.querySelectorAll(".ant-message-notice")).map((el) => el.innerText),
  stored: JSON.parse(localStorage.getItem("wise.sessionExecutionErrorLog.v1") ?? "{}"),
})`);
assert.equal(afterDelete.entry, false, "删空后底栏报错入口应隐藏");
assert.ok(afterDelete.toast.some((text) => text.includes("已删除 1 条")), "删除应有 toast 反馈");
assert.equal(afterDelete.stored.records.length, 0);
assert.equal(afterDelete.stored.dismissed.length, 1, "删除应写入 dismissed，避免重启回填");
checks.push("删除：选中计数 / toast / 入口隐藏 / dismissed 落盘");

run("open", `${url}?keep`, "--tab", tab);
wait(900);
assert.equal(
  evalInTab('String(!!document.querySelector(".app-engine-status__entry--danger"))'),
  "false",
  "重载后仍是 error 的会话不应把已删除记录回填",
);
checks.push("持久化：重载后已删除记录不回填");

run("open", `${url}?empty`, "--tab", tab);
wait(900);
const emptyVariant = readJson(`JSON.stringify({
  danger: !!document.querySelector(".app-engine-status__entry--danger"),
  userEntry: !!document.querySelector("[aria-label='查看本会话我发送的消息']"),
})`);
assert.deepEqual(emptyVariant, { danger: false, userEntry: true });
evalInTab('document.querySelector("[aria-label=\\"查看本会话我发送的消息\\"]").click(); "opened"');
wait(350);
assert.ok(
  evalInTab('document.querySelector(".app-session-footer-user-messages-popover")?.innerText ?? ""').includes("本会话暂无已发送消息"),
  "无提问时应展示空态",
);
checks.push("空态：无报错记录隐藏入口，无提问展示空态文案");

run("tab", "close", tab);
const report = { passed: true, checks };
writeFileSync("/tmp/wise-session-footer-entries-acceptance.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));