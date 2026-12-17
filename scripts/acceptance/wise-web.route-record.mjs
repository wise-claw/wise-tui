// Loopback only. Record the actual recipient of every write, even when the
// command reports an error or a later DOM replacement hides the mistake.
import assert from "node:assert/strict";
import {web,webResult} from "./wise-web-cli.mjs";

assert.equal(process.env.WISE_TEST_DATA_DIR,process.env.HOME+"/.wise");
assert.equal((await web("tabs")).tabs.length,0);
const baseline=process.argv.includes("--baseline");
const cycles=Number(process.argv.find(x=>x.startsWith("--cycles="))?.split("=")[1]||4);
assert.ok(Number.isSafeInteger(cycles) && cycles>0);
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(){
  return new Response('<!doctype html><meta charset="utf-8"><title>Records</title><main></main>',
    {headers:{"Content-Type":"text/html;charset=utf-8"}});
}});
const tab=(await web("open",server.url.href,"--snapshot")).label;
function prepare(kind){
  window.stopClock?.();
  const url=id=>kind==="query"?"/orders?id="+id:kind==="hash"?"/#/orders/"+id:
    ["opaque","stream","multi","remount","opaque-loading"].includes(kind)?"/page/"+(id===100?"a":"b"):
    kind==="edit"?"/orders/100/"+(id===100?"view":"edit"):"/orders/"+id;
  history.replaceState({}, "", url(100));
  const root=document.querySelector("main");
  const form=id=>'<article id="editor" data-record-id="'+id+'"><span>Order '+id+'</span><button id="save">Save</button><input id="name"></article>';
  root.innerHTML='<button id="next">Next</button><div data-row-key="other">Quote</div>'+form(100);
  const row=root.querySelector("article"),quote=root.querySelector("div");
  if(kind==="multi"||kind==="remount"){
    quote.innerHTML='<span>Quote</span><button>Save</button><input>';
  }
  window.log={starts:0,hits:[],ready:0};
  const now=()=>Math.round(performance.now());
  root.onclick=root.oninput=event=>{
    if(event.target.id==="save"||event.target.id==="name"){
      log.hits.push([event.type,event.target.closest("article").dataset.recordId,now(),event.target.value]);
    }
  };
  document.getElementById("next").onclick=()=>{
    log.starts++;
    if(kind.startsWith("before-")){
      const id=kind.endsWith("wrong")?102:101;
      if(kind.includes("swap")) row.outerHTML=form(id);
      else {
        row.dataset.recordId=id;
        row.firstChild.textContent="Ready "+id;
      }
      log.ready=now();
      history.pushState({}, "", url(101));
      return;
    }
    history.pushState({}, "", url(101));
    if(quote.firstElementChild) quote.firstElementChild.textContent="Quote updated";
    else quote.textContent="Quote updated";
    if(kind==="multi") root.insertBefore(document.createElement("hr"),row);
    if(kind==="stream"){
      const timer=setInterval(()=>quote.textContent=String(now()),5);
      window.stopClock=()=>clearInterval(timer);
    }
    if(kind==="loading") row.firstChild.textContent="Loading";
    if(kind==="opaque-loading") row.firstChild.textContent="加载中…";
    if(kind==="busy-other") quote.setAttribute("aria-busy","true");
    if(kind==="never") return;
    setTimeout(()=>{
      if(!row.isConnected) return;
      const id=kind==="wrong"?102:kind==="edit"?100:101;
      if(kind==="swap"||kind==="remount") row.outerHTML=form(id);
      else{
        if(kind!=="edit") row.dataset.recordId=id;
        row.firstChild.textContent="Ready "+id;
      }
      log.ready=now();
      if(kind.startsWith("recycled")) setTimeout(()=>row.dataset.recordId="102",55);
    },kind.startsWith("recycled")?35:195);
  };
  return true;
}
let failed=0;
try{
  for(const kind of ["path","query","hash","swap","opaque","stream","loading","edit","never","wrong","recycled","single",
    "multi","remount","recycled-batch","opaque-loading","busy-other","before-wrong","before-correct",
    "before-swap-wrong","before-swap-correct"]){
    await web("open",server.url.href+"?case="+kind,"--tab",tab);
    const recycled=kind.startsWith("recycled");
    const stop=recycled||kind==="never"||kind.endsWith("wrong");
    const gaps=[];
    let passed=0;
    for(let i=0;i<cycles;i++){
      assert.equal((await web("eval",`(${prepare})("${kind}")`,"--tab",tab)).result,true);
      const action={click:"#next",snapshot:i%2===0,native:i%4>=2,timeoutMs:550,
        ...(stop?{optional:true,retries:2}:{}),...(recycled?{delayMs:150}:{})};
      const next={...i%2?{fill:"#name",value:"B"}:{click:"#save",noWait:true},
        ...i%4>=2?{within:"#editor"}:{},...stop&&kind!=="recycled-batch"?{optional:true,retries:2}:{}};
      if(kind==="multi"||kind==="remount"){
        next.within="#editor";
        if(next.click) next.click="role=button:Save";
      }
      const tail=kind==="recycled-batch"?[{fill:"#name",value:"must not run"}]:[];
      let result;
      if(kind==="single"){
        const data=await web("click","#next","--snapshot","--tab",tab);
        await web("click","#save","--no-wait","--tab",tab);
        result={ok:true,steps:[{data}]};
      }else result=await webResult("batch",JSON.stringify([action,next,...tail,{eval:"window.log"}]),
        "--tab",tab,"--continue-on-error","--no-error-snapshot");
      assert.ok(!JSON.stringify(result).includes('"routeScope"'));
      const data=result.steps[0],log=result.steps[2]?.data?.result || (await web("eval","window.log","--tab",tab)).result;
      const hit=log.hits[0],gap=log.ready && hit?hit[2]-log.ready:null;
      const expected=kind==="edit"?"100":"101";
      const ok=log.starts===1 && (stop?!result.ok && result.count===(recycled?2:1) && !hit:
        result.ok && log.hits.length===1 && hit[1]===expected && gap!==null && gap>=0 &&
        (kind==="single"||i%2===0?hit[0]==="click":hit[0]==="input" && hit[3]==="B") &&
        (!action.snapshot || data.data.snapshot?.excerpt?.includes(expected)));
      if(ok) passed++;
      else failed++;
      if(ok && gap!==null) gaps.push(gap);
      if(!ok || process.argv.includes("--trace")) console.log(ok?"TRACE":"MISS",JSON.stringify({kind,i,log,
        error:data.error||result.steps[1]?.error,count:result.count,excerpt:data.data?.snapshot?.excerpt?.slice(0,100)}));
    }
    gaps.sort((a,b)=>a-b);
    console.log(kind,JSON.stringify({cycles,passed,gaps}));
  }
  if(!baseline) assert.equal(failed,0);
}finally{
  await web("close","--tab",tab);
  server.stop(true);
}
