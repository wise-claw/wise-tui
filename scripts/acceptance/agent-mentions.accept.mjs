/** Production ComposerRegion, mock IPC captures the actual dispatched payload. Uses wise-browse. */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
const cli = join(homedir(), ".wise/bin/wise");
const run = (...args) => JSON.parse(execFileSync(cli,["browse",...args],{encoding:"utf8"}));
run("open",`${process.argv[2] || "http://127.0.0.1:16088"}/scripts/acceptance/agent-mentions.html`);
run("wait","timeout","700");
const checks=[];
for (const [id,body] of [["global-agent","全局调用验收"],["repository-agent","仓库调用验收"]]) {
  run("fill","[contenteditable=true]",`@${id} ${body}`);
  run("click",'button[aria-label="发送消息（Enter）"]');
  run("wait","timeout","200");
  const payload=JSON.parse(run("get","text","#sent").data.value);
  assert.equal(payload.agentId,id); assert.equal(payload.body,body); assert.equal(payload.mode,"execute");
  checks.push(`${id}: 派发目标和正文正确`);
}
run("fill","[contenteditable=true]","@");
run("wait","timeout","200");
assert.equal(run("assert","text","contains","全局验收助手").passed,true);
assert.equal(run("assert","text","contains","仓库验收助手").passed,true);
run("eval",'Array.from(document.querySelectorAll(".app-claude-slash-popover-item")).find(e=>e.textContent==="全局验收助手").click(); true');
const editor=run("get","text","[contenteditable=true]").data.value;
assert.ok(editor.includes("@global-agent"),editor);
checks.push("@ 候选包含两类智能体，选择后插入稳定 ID");
const report={passed:true,checks};
writeFileSync("/tmp/wise-agent-mentions-acceptance.json",JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
