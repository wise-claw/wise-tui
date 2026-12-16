// bun scripts/acceptance/wise-web.response.mjs with an isolated, running Wise workspace.
// An immediate snapshot must reflect the actual linked panel, not its trigger alone.
import assert from "node:assert/strict";
import {cli,web,webResult} from "./wise-web-cli.mjs";

const waiting=Promise.withResolvers();
const server=Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch:request=>new URL(request.url).pathname==="/waiting"
    ? (waiting.resolve(),new Response("ok")) : new Response('<!doctype html><meta charset="utf-8"><title>Response</title><main></main>',
    {headers:{"content-type":"text/html;charset=utf-8"}}),
});
const before=await web("tabs");
assert.ok(!before.tabs.some(t=>t.active && t.url.startsWith("about:blank")));
const tab=(await web("open",server.url.href,"--snapshot")).label;
assert.ok(tab && !before.tabs.some(t=>t.label===tab));
const failures=[];
function prepare(mode,delay) {
  history.replaceState({},"","/");
  const host=document.querySelector("main");
  const control=mode==="tab"?'role="tab" aria-selected="false"':'aria-expanded="false"';
  const linked=mode==="analytics" || mode==="plain" ? "" : control+' aria-controls="panel"';
  host.innerHTML='<button id="trigger" '+linked+'>展开</button><div id="panel" hidden><button>详情</button></div><span id="tick"></span>';
  const btn=host.querySelector("#trigger"),panel=host.querySelector("#panel");
  if (mode==="close") {
    btn.setAttribute("aria-expanded","true");
    panel.hidden=false;
  }
  window.events=[];
  const ready=()=>{
    if (!btn.isConnected) return;
    if (mode==="analytics" || mode==="plain" || mode==="route") {
      history.pushState({},"","/detail");
      host.innerHTML="<button>新页面</button>";
    } else if (mode==="mount") {
      panel.outerHTML='<div id="panel"><button>详情</button></div>';
    } else {
      panel.hidden=mode==="close";
      panel.removeAttribute("aria-busy");
      panel.style.opacity="1";
      panel.innerHTML="<button>详情</button>";
    }
    events.push(["ready",performance.now()]);
  };
  btn.onclick=()=>{
    events.push(["click",performance.now()]);
    if (mode==="analytics") btn.dataset.analyticsId="713";
    if (mode==="busy") {
      panel.hidden=false;
      panel.setAttribute("aria-busy","true");
      panel.innerHTML="<button>旧内容</button>";
    }
    if (mode==="opacity") {
      panel.hidden=false;
      panel.style.opacity="0";
    }
    if (mode==="async") {
      setTimeout(()=>{btn.setAttribute("aria-expanded","true");ready()},delay);
      return;
    }
    if (linked) btn.setAttribute(mode==="tab"?"aria-selected":"aria-expanded",String(mode!=="close"));
    if (mode==="sync") ready();
    else setTimeout(ready,delay);
  };
  return true;
}
try {
  const cases=["sync","async","mount","busy","opacity","tab","close","route","analytics","plain"];
  for (const native of process.platform==="darwin"?[false,true]:[false]) {
    for (const mode of cases) {
      const route=["analytics","plain","route"].includes(mode);
      const delay=route?32:mode==="async"?12:115;
      const setup=`(${prepare})("${mode}",${delay})`;
      const result=await webResult("batch",JSON.stringify([
        {eval:setup},{click:"#trigger",native,snapshot:true},{eval:"({events,now:performance.now()})"},
      ]),"--tab",tab);
      const step=result.steps[1], view=step.data?.snapshot;
      const state=result.steps[2]?.data?.result;
      const ok=result.ok && !step.data?.activation && !step.data?.panelPending && state?.events.length===2 && state.events[0][0]==="click" &&
        state.events[1][0]==="ready" && !view.tree.includes("旧内容") &&
        (route ? step.data?.spaNavigated && view.tree.includes("新页面") :
          view.tree.includes("详情")===(mode!=="close"));
      const label=(native?"native":"dom")+" "+mode;
      console.log(ok?"PASS":"FAIL",label,step.elapsedMs,"ms",state?.events.length===2?
        "ready-to-read "+Math.round(state.now-state.events[1][1])+"ms":JSON.stringify(state?.events),step.error||"");
      if (!ok) failures.push(label);
    }
  }
  const command=(...args)=>web(...args,"--tab",tab);
  function stalled(mode) {
    document.querySelector("main").innerHTML='<section data-row-key="a"><button id="expand" aria-expanded="false" aria-controls="missing">打开</button></section><input id="nextField">';
    window.n=0;
    expand.onclick=()=>{
      n++;
      expand.setAttribute("aria-expanded","true");
      if (mode==="recycle") setTimeout(()=>expand.parentElement.dataset.rowKey="b",35);
      if (mode==="cancel") fetch("/waiting");
    };
    return true;
  }
  const setup=mode=>({eval:`(${stalled})("${mode}")`});
  const check=()=>command("eval","[n,nextField.value]").then(value=>value.result);
  const follow={fill:"#nextField",value:"错误"};
  const recycled=await webResult("batch",JSON.stringify([
    setup("recycle"),{click:"#expand",optional:true,retries:2},follow,
  ]),"--tab",tab,"--continue-on-error");
  assert.equal(recycled.ok,false);
  assert.match(recycled.steps[1].error,/切换记录/);
  assert.deepEqual(await check(),[1,""]);
  console.log("PASS rekey while waiting stops optional click without replay");
  const missing=await command("batch",JSON.stringify([setup("missing"),{click:"#expand"}]));
  assert.equal(missing.steps[1].data.panelPending,true);
  assert.deepEqual(await check(),[1,""]);
  console.log("PASS missing panel returns pending",missing.steps[1].elapsedMs);
  await command("eval",setup("compact").eval);
  const compact=Bun.spawnSync([cli,"web","click","#expand","--tab",tab],{
    env:{...process.env,WISE_WEB_FORMAT:"text"},timeout:3000,
  });
  assert.equal(compact.exitCode,0,compact.stderr.toString());
  assert.match(compact.stdout.toString(),/关联面板尚未就绪/);
  assert.deepEqual(await check(),[1,""]);
  console.log("PASS compact status advises waiting after one click");
  const instant=await command("batch",JSON.stringify([setup("instant"),{click:"#expand",noWait:true}]));
  assert.ok(!instant.steps[1].data.panelPending && !instant.steps[1].data.activation);
  assert.deepEqual(await check(),[1,""]);
  console.log("PASS noWait skips observation",instant.steps[1].elapsedMs);
  const proc=Bun.spawn([cli,"web","batch",JSON.stringify([setup("cancel"),{click:"#expand",optional:true},follow]),"--tab",tab],{
    env:{...process.env,WISE_WEB_FORMAT:"json"},stdout:"pipe",stderr:"pipe",timeout:5000,
  });
  await Promise.race([waiting.promise,Bun.sleep(2000).then(()=>{throw new Error("missing click")})]);
  assert.equal((await command("cancel")).cancelled,true);
  const cancelled=await new Response(proc.stdout).json();
  await proc.exited;
  assert.ok(cancelled.ok===false || cancelled.data?.ok===false,JSON.stringify(cancelled));
  assert.deepEqual(await check(),[1,""]);
  console.log("PASS cancellation while waiting prevents follow-up write");
  assert.deepEqual(failures,[]);
} finally {
  await web("close","--tab",tab);
  server.stop(true);
}
