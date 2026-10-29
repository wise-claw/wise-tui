/** bun scripts/acceptance/user-message-context.accept.mjs <running Vite base URL> */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const cli = join(homedir(), ".wise/bin/wise");
let pageId;
const checks = [];
const run = (...args) => {
  const result = JSON.parse(execFileSync(cli, ["browse", ...args, ...(pageId && args[0] !== "tab" ? ["--tab", pageId] : [])], { encoding: "utf8" }));
  assert.notEqual(result.passed, false, result.summary);
  return result.data;
};
const check = (name, expression) => {
  assert.equal(run("eval", expression), true, name);
  checks.push(name);
};
const click = (selector) => { run("click", `css=${selector}`); run("wait", "timeout", "100"); };
const url = `${process.argv[2] || "http://127.0.0.1:16088"}/scripts/acceptance/user-message-context.html`;
pageId = run("tab", "new", url).pageId;
run("wait", "timeout", "500");
run("assert", "visible", "css=#complete .app-claude-user-message-plain");
run("snapshot");
run("viewport", "1280", "900");
run("wait", "timeout", "300");
check("完整和截断历史均只展示用户原话及标题", '["complete", "truncated"].every(id => { const el=document.getElementById(id); return el.querySelector(".session-title").textContent === "你好" && el.querySelector(".app-claude-user-message-plain").textContent === "你好" && !el.querySelector(".app-claude-user-message-collapsible > button"); })');
click("#complete .app-claude-user-message-meta-row button");
check("原始输入可展开查看内部上下文", 'document.querySelector("#complete .app-claude-user-message-plain").textContent.includes("<wise-page-development-verification>")');
click("#complete .app-claude-user-message-meta-row button");
check("收起原始输入后恢复原话", 'document.querySelector("#complete .app-claude-user-message-plain").textContent === "你好"');
click("#long .app-claude-user-message-collapsible > button");
check("展开长消息也不混入规则", 'document.querySelector("#long .app-claude-user-message-collapsible > button").textContent === "收起" && !document.querySelector("#long .app-claude-user-message-plain").textContent.includes("wise-page-development")');
click("#long .app-claude-user-message-collapsible > button");
run("viewport", "620", "900");
run("wait", "timeout", "200");
check("窄窗口仍不显示内部规则", '!document.querySelector("main").textContent.includes("wise-page-development") && document.documentElement.scrollWidth <= window.innerWidth');
const screenshot = "/tmp/wise-user-message-context.png";
run("screenshot", "--path", screenshot);
const report = { url, passed: true, checks, screenshot };
writeFileSync("/tmp/wise-user-message-context-report.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
