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
    kind==="opaque"||kind==="stream"?"/page/"+(id===100?"a":"b"):
    kind==="edit"?"/orders/100/"+(id===100?"view":"edit"):"/orders/"+id;
  history.replaceState({}, "", url(100));
  const root=document.querySelector("main");
  const form=id=>'<article id="editor" data-record-id="'+id+'"><span>Order '+id+'</span><button id="save">Save</button><input id="name"></article>';
  root.innerHTML='<button id="next">Next</button><div data-row-key="other">Quote</div>'+form(100);
  const row=root.querySelector("article"),quote=root.querySelector("div");
  window.log={starts:0,hits:[],ready:0};
  const now=()=>Math.round(performance.now());
  root.onclick=root.oninput=event=>{
    if(event.target.id==="save"||event.target.id==="name"){
      log.hits.push([event.type,event.target.closest("article").dataset.recordId,now(),event.target.value]);
    }
  };
  document.getElementById("next").onclick=()=>{
    log.starts++;
    history.pushState({}, "", url(101));
    quote.textContent="Quote updated";
    if(kind==="stream"){
      const timer=setInterval(()=>quote.textContent=String(now()),5);
      window.stopClock=()=>clearInterval(timer);
    }
    if(kind==="loading") row.firstChild.textContent="Loading";
    if(kind==="never") return;
    setTimeout(()=>{
      if(!row.isConnected) return;
      const id=kind==="wrong"?102:kind==="edit"?100:101;
      if(kind==="swap") row.outerHTML=form(id);
      else{
        if(kind!=="edit") row.dataset.recordId=id;
        row.firstChild.textContent="Ready "+id;
      }
      log.ready=now();
      if(kind==="recycled") setTimeout(()=>row.dataset.recordId="102",55);
    },kind==="recycled"?35:195);
  };
  return true;
}
let failed=0;
try{
  for(const kind of ["path","query","hash","swap","opaque","stream","loading","edit","never","wrong","recycled","single"]){
    await web("open",server.url.href+"?case="+kind,"--tab",tab);
    const stop=["never","wrong","recycled"].includes(kind);
    const gaps=[];
    let passed=0;
    for(let i=0;i<cycles;i++){
      assert.equal((await web("eval",`(${prepare})("${kind}")`,"--tab",tab)).result,true);
      const action={click:"#next",snapshot:i%2===0,native:i%4>=2,timeoutMs:550,
        ...(stop?{optional:true,retries:2}:{}),...(kind==="recycled"?{delayMs:150}:{})};
      const next={...i%2?{fill:"#name",value:"B"}:{click:"#save",noWait:true},
        ...i%4>=2?{within:"#editor"}:{},...stop?{optional:true,retries:2}:{}};
      let result;
      if(kind==="single"){
        const data=await web("click","#next","--snapshot","--tab",tab);
        await web("click","#save","--no-wait","--tab",tab);
        result={ok:true,steps:[{data}]};
      }else result=await webResult("batch",JSON.stringify([action,next,{eval:"window.log"}]),
        "--tab",tab,"--continue-on-error","--no-error-snapshot");
      const data=result.steps[0],log=result.steps[2]?.data?.result || (await web("eval","window.log","--tab",tab)).result;
      const hit=log.hits[0],gap=log.ready && hit?hit[2]-log.ready:null;
      const expected=kind==="edit"?"100":"101";
      const ok=log.starts===1 && (stop?!result.ok && result.count===(kind==="recycled"?2:1) && !hit:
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
