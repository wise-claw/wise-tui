/** Run with a Vite dev server: bun scripts/acceptance/agent-draft-chat.accept.mjs [base URL].
 * Covers 对话创建 → 回填表单 → 多轮调整 → 撤销，以及模型失败时的本地规则退路。
 */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";

const cli = process.env.WISE_BROWSE_CLI || join(homedir(), ".wise/bin/wise");
const base = process.argv[2] || "http://localhost:16088";
let pageId;
const run = (...args) => {
  const result = JSON.parse(
    execFileSync(cli, ["browse", ...args, ...(pageId ? ["--tab", pageId] : [])], { encoding: "utf8" }),
  );
  assert.notEqual(result.passed, false, result.summary);
  return result.data;
};
const click = (selector) => run("click", `css=${selector}`);
const fill = (selector, value) => run("fill", `css=${selector}`, value);
const pause = () => run("wait", "timeout", "450");
const text = (selector) => run("eval", `document.querySelector(${JSON.stringify(selector)}).innerText`);
const value = (selector) => run("eval", `document.querySelector(${JSON.stringify(selector)}).value`);
const openPage = (query) => {
  pageId = run("tab", "new", `${base}/scripts/acceptance/agent-create.html?run=${Date.now()}${query}`).pageId;
  pause();
  run("viewport", "1440", "1000");
};

// 1) 对话创建：模型解析 → 实时回填表单
openPage("");
click(".agent-create-mode .ant-segmented-item:nth-child(2)");
pause();
run("assert", "visible", "css=.agent-draft-chat");
run("assert", "visible", "css=.agent-draft-preview");
click(".agent-draft-chat__suggestions button:nth-child(1)");
pause();
assert.match(text(".agent-draft-preview"), /对话创建官/);
assert.match(text(".agent-draft-chat__body"), /模型解析/);
assert.match(text(".agent-draft-preview"), /并发 3/);
assert.match(text(".agent-draft-preview"), /browser/);
assert.match(text(".agent-draft-preview"), /文档服务/);

// 2) 切到表单：同一份状态，技能计数已带上
click(".agent-create-mode .ant-segmented-item:nth-child(1)");
pause();
assert.equal(value('input[placeholder="例如：产品研发伙伴"]'), "对话创建官");
assert.match(text('[id$="tab-skills"]'), /2/);

// 3) 回到对话做多轮调整，再撤销
click(".agent-create-mode .ant-segmented-item:nth-child(2)");
pause();
fill(".agent-draft-chat__input textarea", "并发上限改成 5");
run("press", "Enter");
pause();
assert.match(text(".agent-draft-preview"), /并发 5/);
assert.match(text(".agent-draft-chat__body"), /并发上限/);
run("click", "css=.agent-draft-chat__head .ant-btn:nth-child(1)");
pause();
assert.match(text(".agent-draft-preview"), /并发 3/);
assert.match(text(".agent-draft-chat__body"), /已撤销上一轮调整/);

// 4) 模型不可用：本地规则解析仍能改配置
openPage("&nomodel=1");
click(".agent-create-mode .ant-segmented-item:nth-child(2)");
pause();
fill(".agent-draft-chat__input textarea", "叫交付官，负责交付验收，并发上限改成 4，关闭记忆");
run("press", "Enter");
pause();
assert.match(text(".agent-draft-chat__body"), /本地规则解析/);
assert.match(text(".agent-draft-preview"), /交付官/);
assert.match(text(".agent-draft-preview"), /并发 4/);
assert.match(text(".agent-draft-preview"), /关闭/);

console.log(JSON.stringify({ ok: true, tab: pageId }, null, 2));
