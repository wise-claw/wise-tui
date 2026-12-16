// Run in a dedicated, visible Wise test workspace. Set HOME and WISE_TEST_DATA_DIR.
import assert from "node:assert/strict";
import {web,webStream,webResult} from "./wise-web-cli.mjs";

assert.equal(process.env.WISE_TEST_DATA_DIR,process.env.HOME+"/.wise");
assert.equal((await web("tabs")).tabs.length,0);
const baseline=process.argv.includes("--baseline");
const cycles=Number(process.argv.find(x=>x.startsWith("--cycles="))?.split("=")[1]||48);
assert.ok(Number.isSafeInteger(cycles) && cycles>=4);
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch(request){
  const url=new URL(request.url);
  if(url.pathname==="/later") return Bun.sleep(550).then(()=>new Response("ok"));
  const kind=url.searchParams.get("kind");
  const delay=kind==="delayed"?95:0;
  return new Response(`<!doctype html><meta charset="utf-8"><title>First action</title>
    <style>.menu a {display:none} ${delay?".menu.open":".menu:hover"} a {display:block}</style>
    <div class="menu" data-row-key="one"><button id="trigger" style="width:60px" ${delay?'aria-controls="panel" aria-haspopup="menu"':""}>菜单</button>
      <a href="#detail" id="panel">查看详情</a></div>
    <script>
      window.log={enter:0,down:0,up:0,cancel:0,moves:0,events:[]};
      for (const type of ["pointermove","pointerdown","wheel","pagehide","resize","visibilitychange"]) {
        addEventListener(type,e=>{
          if (!e.isTrusted || log.events.length>12) return;
          log.events.push([type,Math.round(performance.now()),innerWidth,innerHeight,trigger.offsetHeight,!!(e.movementX||e.movementY),!!e.buttons]);
        },true);
      }
      trigger.onpointerenter=()=>{log.enter++;
        if(${delay}) setTimeout(()=>trigger.parentNode.classList.add("open"),${delay});
      };
      const sample=()=>{
        const r=trigger.getBoundingClientRect(), x=r.left+r.width/2+120, y=r.top+r.height/2;
        return {size:[innerWidth,innerHeight],rect:[r.left,r.top,r.width,r.height],
          stack:document.elementsFromPoint(x,y).map(el=>el.tagName+"."+el.id)};
      };
      trigger.onmousedown=()=>{log.down++;log.start=sample();log.at=Math.round(performance.now())};
      document.onpointercancel=()=>{log.cancel++;log.aborted=sample()};
      document.onmousemove=e=>{if(!e.isTrusted && e.buttons){log.moves++;log.x=e.clientX}};
      document.onmouseup=e=>{if(!e.isTrusted){log.up++;log.end=e.clientX}};
    </script>${url.searchParams.has("slow")?'<img src="/later">':''}`,
    {headers:{"Content-Type":"text/html;charset=utf-8"}});
}});
const stream=webStream();
const stats={};
let tab;
try {
  for(let i=0;i<cycles;i++) {
    const kind=process.argv.includes("--drag-only")?"drag":["css","drag","delayed","drag"][i%4];
    const slow=(i%8)>=4;
    tab=(await web("open",server.url.href+"?kind="+kind+"&i="+i+(slow?"&slow":""),"--snapshot")).label;
    const steps=kind==="drag"?[{drag:"#trigger",mode:"pointer",dx:120,dy:0,durationMs:90,steps:i%4===1?undefined:6}]
      :[{hover:"#trigger",snapshot:true}];
    const result=await webResult("batch",JSON.stringify([...steps,{eval:"window.log"}]),"--tab",tab,"--no-error-snapshot");
    const first=result.steps[0],data=first.data,log=result.steps[1]?.data?.result ??
      (await stream.call("eval",{tab,script:"window.log"})).result;
    const ok=result.ok && (kind==="drag"?log.up===1 && log.down===1 && log.cancel===0 && log.end===log.x &&
      log.moves===data.steps && log.end>=120 : data.snapshot?.tree.includes("查看详情") && !!data.snapshot.pageToken);
    (stats[kind]??=[]).push({ok,ms:first.elapsedMs});
    if(!ok) console.log("MISS",JSON.stringify({kind,i,slow,error:first.error,mode:data?.hoverMode,log}));
    else if(process.argv.includes("--trace") && kind==="drag") console.log("TRACE",JSON.stringify({i,ms:first.elapsedMs,log}));
    await web("close","--tab",tab);
    tab=null;
  }
  for(const [kind,values] of Object.entries(stats)) {
    const ms=values.map(x=>x.ms).sort((a,b)=>a-b);
    console.log(kind,JSON.stringify({total:values.length,passed:values.filter(x=>x.ok).length,
      p50:ms[Math.ceil(ms.length*.5)-1],p95:ms[Math.ceil(ms.length*.95)-1]}));
  }
  if(!baseline) {
    assert.ok(Object.values(stats).flat().every(x=>x.ok),"first-action failures");
    if(!process.argv.includes("--drag-only")) {
      tab=(await web("open",server.url.href+"?kind=css","--snapshot")).label;
      const setup=handler=>stream.call("eval",{tab,script:`(() => {
        document.body.innerHTML='<div data-row-key="one"><button id="menu" aria-controls="pane">选项</button><a id="pane" hidden href="#details">已展开</a></div>';
        window.calls=0;
        menu.onpointerenter=()=>{window.calls++;${handler}};
        return true;
      })()`});
      await setup("");
      const pending=await web("hover","#menu","--snapshot","--tab",tab);
      assert.ok(pending.panelPending && !pending.snapshot.tree.includes("已展开"));
      assert.equal((await stream.call("eval",{tab,script:"window.calls"})).result,1);
      await setup("setTimeout(()=>pane.hidden=false,150)");
      const now=await web("hover","#menu","--snapshot","--no-wait","--tab",tab);
      assert.ok(now.panelPending && !now.snapshot.tree.includes("已展开"));
      await web("wait","#pane","--timeout","750","--tab",tab);
      await setup('setTimeout(()=>menu.parentNode.dataset.rowKey="two",35)');
      const stopped=await webResult("batch",JSON.stringify([
        {hover:"#menu",snapshot:true,optional:true,retries:2},
        {eval:"window.calls+=100"},
      ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
      assert.ok(!stopped.ok && stopped.count===1,JSON.stringify(stopped));
      assert.equal((await stream.call("eval",{tab,script:"window.calls"})).result,1);
      console.log("PASS pending panel, immediate snapshot and changed record without replay");
      // In this isolated fixture hold the resize signal across the whole
      // preflight. A zero-wait optional gesture must not fall through to Save.
      const guard=await webResult("batch",JSON.stringify([
        {eval:'(()=>{window.__wiseProbe.viewportChanging=()=>true;window.calls=0;return true})()'},
        {drag:"#menu",mode:"pointer",dx:60,optional:true,retries:2,waitMs:0},
        {eval:"window.calls+=100"},
      ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
      assert.ok(!guard.ok && guard.count===2 && guard.steps[1].error.includes("视口"),JSON.stringify(guard));
      assert.deepEqual((await stream.call("eval",{tab,script:"[window.calls,log.down,log.up]"})).result,[0,0,0]);
      console.log("PASS unstable viewport prevents optional drag and save",guard.steps[1].elapsedMs);
    }
  }
} finally {
  if(tab) await web("close","--tab",tab);
  await stream.close();
  server.stop(true);
}
