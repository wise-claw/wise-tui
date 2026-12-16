// bun scripts/acceptance/wise-web.region-wait.mjs in an isolated Wise workspace.
// Optionally pass --compare-playwright with PLAYWRIGHT_CORE set to playwright-core/index.mjs.
// The oracle observes actual input events, independent of the driver's status.
import assert from "node:assert/strict";
import {web,webResult,webStream} from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length,0);
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response(
  '<!doctype html><meta charset="utf-8"><main></main><input id="after"><script>'+
  'window.events=[];for (const type of ["focusin","input","pointerdown","click"]) document.addEventListener(type,e=>events.push([type,e.target.id,e.target.closest("article")?.dataset.itemId||""]));</script>',
  {headers:{"Content-Type":"text/html; charset=utf-8"}})});
const {label:tab}=await web("open",server.url.href,"--snapshot");
const run=(...args)=>web(...args,"--tab",tab);
const evaluate=async expr=>(await run("eval",expr)).result;
const batch=steps=>webResult("batch",JSON.stringify(steps),"--tab",tab,"--continue-on-error");
const row={within:"item=张三",also:"杭州"};
const button={...row,target:"role=button:保存"};
const setup=(change="",delay=85,enabled=false)=>`(() => {
  document.activeElement?.blur();events.length=0;after.value="";window.readyAt=null;window.hitAt=null;
  document.querySelector("main").innerHTML=
    '<article id="a" data-item-id="first"><b>张三</b><i>南京</i><em>已确认</em><button class="ready">保存</button></article>'+
    '<article id="b" data-item-id="second"><b>张三</b><i>杭州</i><em>处理中</em><button id="save" ${enabled?"":"disabled"}>保存</button></article>';
  document.onpointerdown=()=>window.hitAt=performance.now();
  clearTimeout(window.timer);
  ${change?`window.timer=setTimeout(()=>{${change};window.readyAt=performance.now()},${delay});`:""}
  return true;
})()`;
const empty=async()=>assert.deepEqual(await evaluate("[events,after.value]"),[[],""]);
const later={fill:"#after",value:"wrong"};
try {
  await evaluate(setup());
  assert.equal((await run("wait","--text","已确认","--within=item=张三","--also=杭州","--hidden","--timeout","300")).settled,true);
  assert.equal((await run("wait",".ready","--within","item=张三","--also","南京")).settled,true);
  for(const wait of [{...row,target:".ready"},{...row,text:"已确认"},{...row,target:"text=已确认"},
    {within:"item=不存在",state:"hidden",target:".ready"},{...button,state:"actionable"}]) {
    const receipt=await run("batch",JSON.stringify([{wait,timeoutMs:220,optional:true}]));
    assert.equal(receipt.steps[0].skipped,true,JSON.stringify(receipt));
    assert.match(receipt.steps[0].error,/超时/);
    await empty();
  }
  console.log("PASS scoped CLI, other record, missing record, hidden and disabled");
  const duplicate=await batch([{wait:{within:"item=张三",text:"已确认"},optional:true,retries:2},later]);
  assert.equal(duplicate.ok,false);
  assert.equal(duplicate.steps.length,1);
  assert.deepEqual(duplicate.steps[0].suggestions.map(s=>s.also).sort(),["南京","杭州"].sort());
  await empty();
  console.log("PASS ambiguous wait stops retries and offers two confirmed choices");
  const mcp=webStream("mcp");
  for(const [id,also] of [[1,"杭州"],[2,"南京"]]) {
    await mcp.send({id,jsonrpc:"2.0",method:"tools/call",params:{name:"wise_web_wait",arguments:{
      tab,...button,also,state:"actionable",timeoutMs:220,
    }}});
    const result=(await mcp.receive()).result;
    assert.equal(!!result.isError,id===1,JSON.stringify(result));
  }
  await mcp.close();
  await empty();
  console.log("PASS MCP checks the selected record without input events");

  for(const [name,change] of [
    ["rekey",'b.dataset.itemId="new";save.disabled=false'],
    ["replace-row",'b.replaceWith(b.cloneNode(true));save.disabled=false'],
    ["replace-label",'b.querySelector("i").outerHTML="<i>杭州</i>";save.disabled=false'],
    ["move-region",'b.querySelector("i").textContent="北京";a.querySelector("i").textContent="杭州"'],
    ["duplicate",'a.querySelector("i").textContent="杭州";save.disabled=false'],
    ["route",'history.pushState({},"","#next");history.replaceState({},"","/");save.disabled=false'],
  ]) {
    const r=await batch([{eval:setup(change)},
      {wait:{...button,state:"actionable"},timeoutMs:1400,optional:true,retries:2},later]);
    assert.ok(!r.ok && r.steps.length===2 && !r.steps[1].ok,JSON.stringify(r));
    assert.match(r.steps[1].error,/记录|切换|多个区域/);
    assert.ok(r.steps[1].elapsedMs<1000,JSON.stringify(r));
    await empty();
    console.log("PASS interrupted",name,r.steps[1].elapsedMs);
  }

  for(const [name,change,ok] of [
    ["key",'b.dataset.itemId="other"',false],
    ["button",'save.replaceWith(save.cloneNode(true))',false],
    ["reorder",'a.before(b)',true],
  ]) {
    const r=await batch([{eval:setup(change,85,true)},
      {wait:{...button,state:"actionable"},delayMs:160},
      {action:"click",...button,noWait:true},later]);
    assert.equal(r.ok,ok,JSON.stringify(r));
    if (ok) {
      assert.deepEqual(await evaluate('events.filter(e=>e[0]==="click")'),[["click","save","second"]]);
    } else {
      assert.equal(r.steps.length,3);
      assert.match(r.steps[2].error,/记录/);
      await empty();
    }
    console.log("PASS coalesced handoff",name);
  }
  const changed=await batch([{eval:setup('b.dataset.itemId="other"')},
    {wait:{...row,text:"处理中"},delayMs:160},
    {click:"#save",...row,optional:true,retries:2},later]);
  assert.equal(changed.ok,false,JSON.stringify(changed));
  assert.equal(changed.steps.length,3);
  await empty();
  console.log("PASS text wait carries region through optional single-action dispatch");
  await evaluate(setup());
  const delayed=await batch([{eval:`(() => {
    const region=b;region.remove();
    setTimeout(()=>{a.after(region);setTimeout(()=>region.querySelector("button").disabled=false,60)},60);
    return true;
  })()`},{wait:{...button,state:"actionable"},timeoutMs:1000},
    {action:"click",...button,noWait:true}]);
  assert.ok(delayed.ok && delayed.steps[1].elapsedMs>=90,JSON.stringify(delayed));
  assert.deepEqual(await evaluate('events.filter(e=>e[0]==="click")'),[["click","save","second"]]);
  console.log("PASS region mounted before its control becomes ready");
  await evaluate(setup());
  await evaluate('(()=>{b.style.marginTop="5000px";save.disabled=false;return true})()');
  const start=await evaluate("scrollY");
  const outside=await run("batch",JSON.stringify([{wait:{...button,state:"actionable"},timeoutMs:220,optional:true}]));
  assert.ok(outside.steps[0].skipped && /超时/.test(outside.steps[0].error));
  assert.equal(await evaluate("scrollY"),start);
  await empty();
  console.log("PASS off-screen readiness never scrolls, activates or focuses");
  await evaluate(setup());
  const stream=webStream();
  await stream.call("inspect",{tab});
  await measure("Wise",evaluate,async()=>{
    const result=await stream.call("batch",{tab,steps:[
      {wait:{...button,state:"actionable",timeoutMs:1000}},{action:"click",...button,noWait:true},
    ]});
    assert.equal(result.ok,true,JSON.stringify(result));
  });
  await measure("Wise split",evaluate,async()=>{
    const result=await stream.call("wait",{tab,...button,state:"actionable",timeoutMs:1000});
    assert.ok(result.waitToken);
    await stream.call("click",{tab,...button,noWait:true});
  });
  await stream.close();
  if (process.argv.includes("--compare-playwright")) {
    const {chromium}=await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
    const browser=await chromium.launch({channel:"chrome",headless:true});
    try {
      console.log("Chrome",browser.version());
      const page=await browser.newPage();
      await page.goto(server.url.href);
      const save=page.getByRole("article")
        .filter({has:page.getByText("张三",{exact:true})})
        .filter({has:page.getByText("杭州",{exact:true})})
        .getByRole("button",{name:"保存",exact:true});
      // Let the locator's built-in actionability checks do the waiting.
      await measure("Playwright",expr=>page.evaluate(expr),()=>save.click({timeout:1000}));
    } finally {
      await browser.close();
    }
  }
} finally {
  await run("close");
  server.stop(true);
}

async function measure(engine,read,activate) {
  const gaps=[];
  for(let i=0;i<40;i++){
    const delay=30+(i*17)%60;
    const change='save.disabled=false;save.className="ready";b.querySelector("em").textContent="已确认";a.before(b)';
    await read(setup(change,delay));
    await activate();
    const [ready,hit,clicks]=await read('[readyAt,hitAt,events.filter(e=>e[0]==="click"||e[0]==="pointerdown")]');
    assert.ok(Number.isFinite(ready) && Number.isFinite(hit) && hit>=ready);
    assert.deepEqual(clicks,[["pointerdown","save","second"],["click","save","second"]]);
    gaps.push(hit-ready);
  }
  gaps.sort((a,b)=>a-b);
  console.log("PASS ready to down",JSON.stringify({engine,n:gaps.length,p50:gaps[19],p95:gaps[37],max:gaps.at(-1)}));
}
