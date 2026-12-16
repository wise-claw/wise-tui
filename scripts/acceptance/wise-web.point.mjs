// bun scripts/acceptance/wise-web.point.mjs with an isolated Wise development workspace.
// --sweep runs 120 combinations. Optional --compare-stagehand uses the local sidecar.
// --trace-input records native event order and focus for diagnosing a failed sweep.
// --compare-playwright needs Chrome and playwright-core (or WISE_PLAYWRIGHT_MODULE pointing to its index.mjs).
import {join} from "node:path";
import assert from "node:assert/strict";
import {web, webResult} from "./wise-web-cli.mjs";

const server=Bun.serve({
  hostname:"127.0.0.1", port:0,
  fetch:()=>new Response('<!doctype html><meta charset="utf-8"><title>Point</title><style>body{margin:0}</style><main></main>',
    {headers:{"content-type":"text/html;charset=utf-8"}}),
});
const before=await web("tabs");
assert.ok(!before.tabs.some(t=>t.active && t.url.startsWith("about:blank")));
const tab=(await web("open",server.url.href,"--snapshot")).label;
assert.ok(tab && !before.tabs.some(t=>t.label===tab));
const command=(...args)=>web(...args,"--tab",tab);
const failures=[];

function setup(side, mode, scale, size) {
  const vertical=side==="top" || side==="bottom";
  const leading=side==="top" || side==="left";
  const along=vertical?"height":"width";
  const cross=vertical?"width":"height";
  const control='<button id="act" style="display:block;flex:none;width:40px;height:40px;padding:0">打开</button>';
  const space='<div style="flex:none;'+along+':540px"></div>';
  const bar='<div id="bar" style="position:'+(mode==="sticky"?"sticky":"fixed")+';'+side+':0;flex:none;' +
    cross+':'+(mode==="sticky"?"100%":"200px")+';'+along+':'+size+'px;z-index:5"><span style="display:block;width:100%;height:100%">工具栏</span></div>';
  const host=document.querySelector("main");
  host.innerHTML='<div id="pane" style="border:0;display:flex;flex-direction:'+(vertical?'column':'row')+
    ';width:200px;height:200px;overflow:auto;transform-origin:0 0;transform:scale('+scale+')">' +
    (mode==="sticky" && leading ? bar : "")+space+control+space+
    (mode==="sticky" && !leading ? bar : "")+'</div>'+(mode==="sticky" ? "" : bar);
  const pane=host.querySelector("#pane"), btn=host.querySelector("button");
  window.log=[];
  for(const type of ["pointerdown","click"]) host.addEventListener(type,window.capturePoint ??= event=>{
    log.push([event.type,event.target.id,document.elementFromPoint(event.clientX,event.clientY)?.id]);
  });
  if (mode==="mask") host.querySelector("#bar").style.cssText="position:fixed;inset:0;z-index:5";
  if (mode!=="cold") btn.scrollIntoView({block:"center",inline:"center",behavior:"instant"});
  if (mode==="mask") pane.scrollTop-=35; // recentering the obscured page would be visible here
  return [pane.scrollLeft,pane.scrollTop];
}

// Compare the actual hit targets, not a successful return from the driver.
// Always include uncovered controls to detect a broken comparison fixture.
async function sweep(compare,playwright) {
  const cases=[];
  if (process.argv.includes("--trace-input")) {
    await command("eval",`(() => {
      window.inputHistory=[];
      for(const type of ["pointerdown","mousedown","pointerup","mouseup","click","pointercancel","blur","focus"]) {
        window.addEventListener(type,e=>{
          inputHistory.push([type,e.target?.id,e.isTrusted,e.clientX,e.clientY,e.buttons,document.hasFocus(),document.visibilityState]);
          if(inputHistory.length>24)inputHistory.shift();
        },true);
      }
      return true;
    })()`);
  }
  for (const side of ["top","right","bottom","left"]) {
    for (const scale of [.65,.8,1,1.2,1.5]) {
      for (const size of [60,127,145,161,185,193]) {
        const init=`(() => {
          (${setup})("${side}","sticky",${scale},${size});
          // WebKit can scale the trailing sticky inset twice. Align the test
          // panel to the measured edge so both engines see the same obstruction.
          if (!["left","top"].includes("${side}")) {
            const edge="${side}", panel=document.querySelector('#bar');
            const delta=panel.getBoundingClientRect()[edge]-pane.getBoundingClientRect()[edge];
            panel.style[edge]=delta/${scale}+"px";
          }
          const r=act.getBoundingClientRect();
          const clear=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===act;
          window.trace={events:log,onBar:0};
          bar.onclick=()=>trace.onBar++;
          const start=performance.now();
          act.onpointerdown=e=>{trace.trusted=e.isTrusted; trace.downMs=performance.now()-start};
          return clear;
        })()`;
        cases.push({side,scale,size,init});
      }
    }
  }
  const expected=[["pointerdown","act","act"],["click","act","act"]];
  const hit=events=>JSON.stringify(events)===JSON.stringify(expected);
  const results=[];
  for (const test of cases) {
    const batch=await command("batch",JSON.stringify([
      {eval:test.init},{click:"#act",native:process.platform==="darwin"},{eval:"window.trace"},
    ]));
    const [prepared,action,received]=batch.steps;
    assert.equal(prepared.data.result,test.size===60,JSON.stringify(test));
    const trace=received.data.result;
    if (!hit(trace.events) || (process.platform==="darwin" && trace.trusted!==true)) {
      const {side,scale,size}=test;
      const history=(await command("eval","window.inputHistory || []")).result;
      assert.fail(JSON.stringify({side,scale,size,trace,history}));
    }
    results.push({control:test.size===60,ok:hit(trace.events),ms:action.elapsedMs,trace});
  }
  function report(engine,rows) {
    const controls=rows.filter(x=>x.control), covered=rows.filter(x=>!x.control);
    assert.ok(controls.every(x=>x.ok),engine+" failed on unobstructed controls");
    const p95=values=>values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1];
    const hits=covered.filter(x=>x.ok);
    console.log(engine,JSON.stringify({controls:controls.length,covered:covered.length,
      hits:hits.length,timeouts:covered.filter(x=>x.timeout).length,panelClicks:covered.reduce((count,x)=>count+x.trace.onBar,0),
      p95ActionMs:p95(covered.map(x=>x.ms)),p95ReadyToDownMs:p95(hits.map(x=>x.trace.downMs))}));
  }
  report("Wise",results);
  assert.ok(results.every(x=>x.ok));
  if (playwright) {
    const {chromium}=await import(process.env.WISE_PLAYWRIGHT_MODULE || "playwright-core");
    const browser=await chromium.launch({channel:"chrome",headless:true});
    try {
      const page=await browser.newPage();
      await page.goto(server.url.href);
      const rows=[];
      for (const test of cases) {
        assert.equal(await page.evaluate(test.init),test.size===60,JSON.stringify(test));
        let timeout=false;
        const start=performance.now();
        try {
          await page.locator("#act").click({timeout:1500});
        } catch (e) {
          if (e.name!=="TimeoutError") throw e;
          timeout=true;
        }
        const ms=Math.round(performance.now()-start);
        const trace=await page.evaluate("window.trace");
        rows.push({control:test.size===60,ok:!timeout && hit(trace.events),ms,trace,timeout});
      }
      report("Playwright / Chrome "+browser.version(),rows);
    } finally {
      await browser.close();
    }
  }
  if (!compare) return;
  const commands=[
    {method:"start",params:{env:"local",headed:false,persistAuth:false}},
    {method:"open",params:{url:server.url.href}},
    {method:"waitLoad",params:{state:"domcontentloaded",timeout:5000}},
    ...cases.flatMap(test=>[
      {method:"evaluate",params:{expression:test.init}},
      {method:"click",params:{target:"#act"}},
      {method:"evaluate",params:{expression:"window.trace"}},
    ]),
    {method:"stop"},
  ];
  const input=commands.map((c,id)=>JSON.stringify({id,...c})).join("\n")+"\n";
  const child=Bun.spawn(["node",join(import.meta.dir,"../../stagehand-cli/cli.mjs")],{
    stdin:new Blob([input]),stdout:"pipe",stderr:"inherit",timeout:90000,
  });
  const output=await new Response(child.stdout).text();
  assert.equal(await child.exited,0);
  const replies=output.trim().split("\n").map(line=>JSON.parse(line)).sort((a,b)=>a.id-b.id);
  assert.equal(replies.length,commands.length);
  for (const reply of replies) assert.ok(reply.ok,reply.error);
  report("Stagehand",cases.map((test,i)=>{
    const [prepared,,received]=replies.slice(3+3*i,6+3*i);
    assert.equal(prepared.result,test.size===60,JSON.stringify(test));
    return {control:test.size===60,ok:hit(received.result.events),trace:received.result};
  }));
}

try {
  for (const [name,side,mode,scale,size] of [
    ["sticky-header","top","sticky",1,135], ["sticky-footer","bottom","sticky",1,142],
    ["locked-column","left","sticky",1,145], ["right-sidebar","right","sticky",1,145],
    ["scaled-pane","top","sticky",.75,150], ["zoomed-pane","left","sticky",1.35,150],
    ["fixed-toolbar","top","fixed",1,155], ["cold-fixed","top","cold",1,155],
    ["partial","top","sticky",1,116], ["full-mask","top","mask",1,200],
  ]) {
    const initial=(await command("eval",`(${setup})(${JSON.stringify(side)},"${mode}",${scale},${size})`)).result;
    const result=await webResult("batch",JSON.stringify([{click:"#act",waitMs:100}]),"--tab",tab);
    const step=result.steps[0];
    const state=(await command("eval",`({log,pos:[pane.scrollLeft,pane.scrollTop],page:[scrollX,scrollY]})`)).result;
    const stationary=initial.every((value,i)=>value===state.pos[i]);
    const ok=state.page.every(v=>v===0) && (mode==="mask"
      ? !step.ok && !state.log.length && stationary
      : step.ok && JSON.stringify(state.log)===JSON.stringify([["pointerdown","act","act"],["click","act","act"]]) &&
        (name!=="partial" || stationary));
    if (!ok) failures.push(name);
    console.log(ok?"PASS":"FAIL",name,step.elapsedMs,JSON.stringify({initial,...state}),step.error||"");
  }
  const covered=(await command("eval",`(() => {
    (${setup})("top","sticky",1,135);
    pane.insertAdjacentHTML("beforeend",'<div id="bottomDock" style="position:sticky;bottom:0;height:65px;z-index:6;flex:none">底部</div>');
    window.offsets=[];
    pane.onscroll=()=>offsets.push(pane.scrollTop);
    return pane.scrollTop;
  })()`)).result;
  const hidden=await webResult("batch",JSON.stringify([{click:"#act",waitMs:220}]),"--tab",tab);
  assert.equal(hidden.ok,false);
  const stopped=(await command("eval","[log,pane.scrollTop,offsets]")).result;
  assert.deepEqual(stopped[0],[]);
  assert.equal(stopped[1],covered);
  assert.ok(stopped[2].every(y=>y===covered),JSON.stringify(stopped));
  await command("eval",'(bottomDock.style.height="59px",true)');
  await command("click","#act",...(process.platform==="darwin"?["--native"]:[]));
  assert.deepEqual((await command("eval","log")).result,[["pointerdown","act","act"],["click","act","act"]]);
  console.log("PASS opposing docks stay still until a six-pixel opening appears");
  if (process.platform==="darwin") {
    await command("eval",`(() => {
      (${setup})("top","sticky",.85,142);
      window.trusted=[];
      act.addEventListener("click",e=>trusted.push(e.isTrusted));
      return true;
    })()`);
    const native=await command("click","#act","--native");
    const state=(await command("eval","[trusted,log]")).result;
    const ok=native.native && JSON.stringify(state)===JSON.stringify([[true],[["pointerdown","act","act"],["click","act","act"]]]);
    if (!ok) failures.push("native");
    console.log(ok?"PASS":"FAIL","native",JSON.stringify(state),native.x,native.y);
  }
  for (const coalesced of [true,false]) {
    await command("eval",`(() => {
      (${setup})("top","sticky",1,135);
      pane.dataset.rowKey="a";
      pane.insertAdjacentHTML("afterend",'<input id="after">');
      const original=pane.scrollTo;
      pane.scrollTo=function(...args) {
        original.apply(this,args);
        this.dataset.rowKey="b";
      };
      return true;
    })()`);
    const result=await webResult("batch",JSON.stringify([
      {click:"#act",noWait:true,...(coalesced?{}:{optional:true,retries:2})},
      {fill:"#after",value:"错误"},
    ]),"--tab",tab,"--continue-on-error");
    const state=(await command("eval","[pane.dataset.rowKey,log,after.value]")).result;
    const ok=result.ok===false && result.steps.length===1 && state[0]==="b" && !state[1].length && state[2]==="";
    const name=coalesced?"coalesced recycled row":"optional recycled row";
    console.log(ok?"PASS":"FAIL",name,JSON.stringify(state),result.steps[0].error);
    if (!ok) failures.push(name);
  }
  assert.deepEqual(failures,[]);
  const compare=process.argv.includes("--compare-stagehand");
  const playwright=process.argv.includes("--compare-playwright");
  if (compare || playwright || process.argv.includes("--sweep")) await sweep(compare,playwright);
} finally {
  await command("close");
  server.stop(true);
}
