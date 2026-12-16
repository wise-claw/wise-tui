// Run with an isolated Wise workspace. Time the complete CLI open + click,
// including tab creation, snapshot construction, and both process launches.
import assert from "node:assert/strict";
import {web,webResult,webStream} from "./wise-web-cli.mjs";

assert.equal(process.env.WISE_TEST_DATA_DIR,process.env.HOME+"/.wise");
assert.equal((await web("tabs")).tabs.length,0);
const baseline=process.argv.includes("--baseline");
const cycles=Number(process.argv.find(x=>x.startsWith("--cycles="))?.split("=")[1]||12);
assert.ok(Number.isSafeInteger(cycles) && cycles>=2);
let generation=0;
const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request){
  const url=new URL(request.url);
  if(url.pathname==="/slow") {
    await Bun.sleep(975);
    return new Response("image",{headers:{"Content-Type":"image/png"}});
  }
  if(url.pathname==="/defer") {
    await Bun.sleep(240);
    return new Response("document.addEventListener('DOMContentLoaded',()=>go.disabled=false)",{headers:{"Content-Type":"text/javascript"}});
  }
  const kind=url.searchParams.get("kind");
  const n=++generation;
  if(kind==="commit" || kind==="reload") await Bun.sleep(kind==="reload"?1050:670);
  const code="window.hit=[document.title,document.readyState,Math.round(performance.now()),(window.hit?.[3]||0)+1]";
  return new Response(`<!doctype html><meta charset="utf-8"><title>doc-${n}</title>
    <button id="go" ${["defer","disabled"].includes(kind)?"disabled":kind==="hidden"?"hidden":""} onclick="${code}">Go ${n}</button>
    ${kind==="defer"?'<script>document.dispatchEvent(new Event("DOMContentLoaded"))</script><script defer src="/defer"></script>':""}
    ${kind==="load"?'<script>go.disabled=true;addEventListener("load",()=>go.disabled=false)</script>':""}
    ${kind==="busy"?'<div aria-busy="true"></div>':""}
    ${kind==="script"?'<script>document.body.dataset.ready="yes"</script>':""}
    ${["commit","reload","fast"].includes(kind)?"":'<img src="/slow?i='+n+'">'}`,
    {headers:{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"}});
}});
const stream=webStream();
let tab,i=0;
async function close(){
  if(tab) await web("close","--tab",tab);
  tab=null;
}
async function sample(kind,mode,repeat=false){
  const url=server.url.href+"?kind="+kind+(repeat?"":"&i="+(++i));
  const start=performance.now();
  const opened=await web("open",url,"--snapshot",...(tab?["--tab",tab]:[]),...(mode?["--wait-until",mode]:[]));
  tab=opened.label;
  const id=generation;
  // Never issue a click when a navigation returns the previous document.
  if(opened.title!=="doc-"+id || opened.url!==url || !opened.snapshot?.tree.includes("Go "+id)){
    console.log("WRONG DOCUMENT",JSON.stringify({kind,id,title:opened.title,url:opened.url,ms:opened.elapsedMs}));
    assert.ok(baseline);
    await Bun.sleep(750);
    return;
  }
  await web("click","#go","--no-wait","--tab",tab);
  const ms=Math.round(performance.now()-start);
  const hit=(await stream.call("eval",{tab,script:"window.hit"})).result;
  assert.equal(hit[0],opened.title);
  assert.equal(hit[3],1);
  if(process.argv.includes("--trace")) console.log("TRACE",JSON.stringify({kind,mode,ms,open:opened.elapsedMs,hit}));
  return {ms,open:opened.elapsedMs,ready:hit[1]};
}
try {
  for(const [kind,mode] of [["static"],["fast"],...baseline?[]:[["script","domcontentloaded"]]]) {
    for(const reuse of [false,true]) {
      if(reuse) await sample("fast");
      const results=[];
      for(let k=0;k<cycles;k++){
        results.push(await sample(kind,mode));
        if(!reuse) await close();
      }
      const times=results.map(r=>r.ms).sort((a,b)=>a-b);
      console.log(kind,reuse?"reuse":"new",JSON.stringify({n:times.length,p50:times[Math.ceil(times.length*.5)-1],
        p95:times[Math.ceil(times.length*.95)-1],interactive:results.filter(r=>r.ready==="interactive").length}));
      await close();
    }
  }
  await sample("fast");
  await sample("commit",undefined,true);
  await sample("commit",undefined,true);
  if(!baseline){
    for(const kind of ["busy","script"]) assert.ok((await sample(kind)).open>=490);
    for(const kind of ["hidden","disabled"]){
      const page=await web("open",server.url.href+"?kind="+kind,"--tab",tab);
      assert.ok(page.elapsedMs>=490,kind+" control was treated as ready");
    }
    console.log("PASS hidden and disabled controls do not accelerate auto mode");
    const deferred=await sample("defer","domcontentloaded");
    assert.ok(deferred.open>=220 && deferred.ready==="interactive");
    assert.equal((await sample("load","load")).ready,"complete");
    console.log("PASS fresh documents, busy pages, synthetic DOMContentLoaded, deferred scripts and load handlers");
    const stopped=await webResult("batch",JSON.stringify([
      {open:server.url.href+"?kind=load&timeout",sameTab:true,waitUntil:"load",timeoutMs:500,optional:true},
      {click:"#go",noWait:true}
    ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
    assert.ok(!stopped.ok && stopped.count===1 && stopped.steps[0].error.includes("超时"),JSON.stringify(stopped));
    assert.equal((await stream.call("eval",{tab,script:"!!window.hit"})).result,false);
    console.log("PASS navigation timeout stops optional batch even with continue-on-error");
    for(const reused of [true,false]){
      if(!reused) await close();
      await sample("reload",undefined,true);
      const before=generation;
      const next=await web("open",server.url.href+"?kind=reload","--reload","--wait-until","load","--snapshot");
      if(next.label!==tab) await web("close","--tab",next.label);
      assert.equal(next.label,tab);
      assert.equal(generation,before+1);
      assert.equal(next.title,"doc-"+generation);
      assert.ok(next.elapsedMs>=1000);
      assert.equal((await web("tabs")).tabs.length,1);
      console.log("PASS fresh document without a duplicate tab",reused?"after navigation":"at initial URL");
    }
  }
}finally{
  await close();
  await stream.close();
  server.stop(true);
}
