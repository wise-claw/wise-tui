/** Real SQLite manifest -> existing effective-config UI, with a tab-scoped Wise browser check. */
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
const root=fileURLToPath(new URL("../../",import.meta.url));
execFileSync("cargo",["test","--manifest-path","src-tauri/Cargo.toml","--lib","codex_rpc_strict_group","--","--test-threads=1"],{
  cwd:root,env:{...process.env,WISE_CODEX_MANIFEST_FIXTURE:join(root,"scripts/acceptance/codex-isolation-manifest.json")},stdio:["ignore","pipe","pipe"],
});
let pageId;
const run=(...args)=>{
  const result=JSON.parse(execFileSync(join(homedir(),".wise/bin/wise"),["browse",...args,...(pageId?["--tab",pageId]:[])],{encoding:"utf8"}));
  assert.notEqual(result.passed,false,result.summary);return result.data;
};
const url=`${process.argv[2]||"http://localhost:16088"}/scripts/acceptance/codex-isolation.html?run=${Date.now()}`;
pageId=run("tab","new",url).pageId;
run("wait","timeout","500");
run("assert","visible","css=.ant-descriptions");
assert.equal(run("eval",'document.querySelectorAll(".ant-alert-error").length'),0);
assert.equal(run("eval",'Array.from(document.querySelectorAll(".ant-descriptions-item-content")).filter(e=>e.textContent==="verified").length'),3);
run("assert","text","contains","严格");
run("assert","text","contains","docs");
const screenshot="/tmp/wise-codex-isolation-verified.png";
run("screenshot","--full","--path",screenshot);
console.log(JSON.stringify({passed:true,url,checks:"真实配置清单、严格模式无阻塞、独立指令/MCP/记忆隔离三项已验证、所选 MCP 可见",screenshot},null,2));
