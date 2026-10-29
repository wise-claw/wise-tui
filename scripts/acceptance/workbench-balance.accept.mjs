/** bun scripts/acceptance/workbench-balance.accept.mjs <running Vite base URL> */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
let pageId;
const checks = [];
const screenshots = [];
const base = process.argv[2] || "http://127.0.0.1:16088";
function run(...args) {
  const response = JSON.parse(execFileSync(join(homedir(), ".wise/bin/wise"), ["browse", ...args, ...(pageId && args[0] !== "tab" ? ["--tab", pageId] : [])], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }));
  assert.notEqual(response.passed, false, response.summary);
  return response.data;
}
function check(name, expression) {
  assert.equal(run("eval", expression), true, name);
  checks.push(name);
}
for (const [mode, width] of [["light", 1440], ["compact", 1000], ["dark", 1440]]) {
  pageId = run("tab", "new", `${base}/scripts/acceptance/sidebar-typography.html?${mode}=1`).pageId;
  run("viewport", String(width), "900");
  run("wait", "timeout", "1000");
  run("snapshot");
  check(`${mode}：正文与执行信息层级`, 'getComputedStyle(document.querySelector(".app-markdown")).fontSize === "15px" && getComputedStyle(document.querySelector(".app-message-parts__tool-group-summary__text")).fontSize === "12px" && getComputedStyle(document.querySelector(".app-claude-user-message-plain")).fontSize === "14px"');
  check(`${mode}：消息、差异卡和输入区对齐`, '(() => { const left=s=>document.querySelector(s).getBoundingClientRect().left; return Math.abs(left(".app-claude-message--user")-left(".semi-aiChatInput"))<1 && Math.abs(left(".app-tool-edit-card")-left(".semi-aiChatInput"))<1; })()');
  check(`${mode}：卡片统一轻量样式`, '[".app-tool-edit-card", ".app-turn-files-changed"].every(s => {const st=getComputedStyle(document.querySelector(s)); return st.boxShadow === "none" && st.borderRadius === "8px"; })');
  check(`${mode}：页面无横向溢出且保留工作区行高`, 'document.documentElement.scrollWidth <= innerWidth && document.querySelector("aside").scrollWidth === 300 && document.querySelector(".app-workspace-session-tree__row").clientHeight === 26');
  run("click", "css=.app-message-parts__tool-group-summary");
  run("wait", "timeout", "150");
  check(`${mode}：执行记录可展开`, '!!document.querySelector(".app-message-parts__tool-group-details")');
  run("click", "css=.app-message-parts__tool-group-summary");
  run("click", "css=.app-turn-files-changed__card-toggle");
  run("wait", "timeout", "150");
  check(`${mode}：文件变更可折叠`, '!document.querySelector(".app-turn-files-changed__list")');
  run("click", "css=.app-turn-files-changed__card-toggle");
  run("fill", "css=.tiptap", "检查新的内容层级");
  check(`${mode}：输入区可编辑`, 'document.querySelector(".tiptap").textContent.includes("检查新的内容层级")');
  const path = `/tmp/wise-workbench-balance-${mode}.png`;
  run("screenshot", "--path", path);
  screenshots.push(path);
}
const report = { passed: true, url: `${base}/scripts/acceptance/sidebar-typography.html`, checks, screenshots };
writeFileSync("/tmp/wise-workbench-balance-report.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
