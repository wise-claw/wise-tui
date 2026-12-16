// bun scripts/acceptance/wise-web.wait.mjs with an isolated running Wise development workspace.
// Each timed condition records its own ready timestamp inside the same WebView.
import assert from "node:assert/strict";
import { cli, web, webResult } from "./wise-web-cli.mjs";

const started = Promise.withResolvers();
const waiting = Promise.withResolvers();
const optional = Promise.withResolvers();
const server = Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch(request) {
    if (new URL(request.url).pathname === "/optional") {
      optional.resolve();
      return new Response("ok");
    }
    if (new URL(request.url).pathname === "/waiting") {
      waiting.resolve();
      return new Response("ok");
    }
    if (new URL(request.url).pathname === "/started") {
      started.resolve();
      return new Response("ok");
    }
    return new Response('<!doctype html><meta charset="utf-8"><title>Wait</title><main></main>',
      {headers:{"Content-Type":"text/html; charset=utf-8"}});
  },
});
const before = await web("tabs");
assert.ok(!before.tabs.some(t=>t.active && t.url.startsWith("about:blank")));
const tab = (await web("open",server.url.href,"--snapshot")).label;
assert.ok(tab && !before.tabs.some(t=>t.label===tab));
const failures = [];
const run = steps => webResult("batch",JSON.stringify(steps),"--tab",tab);
async function measureInput(page) {
  // Use the page clock for both endpoints and require actual input. A
  // JS-only update has no mutation signal and must still wake the host.
  const predicates = {
    "attribute": () => document.querySelector("#field").hasAttribute("data-done"),
    "js-only": () => window.readyAt !== null,
    "async-false-then-true": async () => window.readyAt !== null,
  };
  const receipt = "[window.gap,window.inputs,document.querySelector('#field').value]";
  const kinds = Object.keys(predicates);
  for (const kind of page ? kinds : [...kinds,"idle"]) {
    const gaps=[];
    let early=0;
    for (let i=0;i<40;i++) {
      const delay=15+(i*17)%69;
      const setup=`(() => {
        const root=document.querySelector('main');
        root.innerHTML='<input id="field">';
        const el=root.firstElementChild;
        clearTimeout(window.delayedUpdate);
        window.gap=null;window.readyAt=null;window.inputs=0;
        el.oninput=()=>{window.inputs++;window.gap=${kind==="idle" ?
          "Date.now()-window.__wiseProbe.lastMutationAt-50" :
          "window.readyAt===null?null:performance.now()-window.readyAt"};};
        ${kind==="idle"?"":`window.delayedUpdate=setTimeout(()=>{
          ${kind==="js-only"?"":"el.dataset.done='1';"}
          window.readyAt=performance.now();
        },${delay});`}
        return true;
      })()`;
      let actual;
      if (page) {
        await page.evaluate(setup);
        const match=await page.waitForFunction(predicates[kind],undefined,{timeout:900});
        await page.locator("#field").fill("ok");
        actual=await page.evaluate(receipt);
        await match.dispose();
      } else {
        const wait=kind==="idle"?{idle:true,settleMs:50}:{fn:predicates[kind].toString()};
        const result=await run([{eval:setup},{wait,timeoutMs:900},{fill:"#field",value:"ok"},{eval:receipt}]);
        assert.ok(result.ok && result.steps[1].data.settled,JSON.stringify(result));
        actual=result.steps[3].data.result;
      }
      const [gap,count,value]=actual;
      assert.ok(count===1 && value==="ok",JSON.stringify({kind,i,actual}));
      // A resolved false Promise can be treated as truthy by a transport.
      // Count early inputs separately and omit latency for incomplete series.
      if (page && gap===null) { early++; continue; }
      assert.ok(Number.isFinite(gap) && gap>=0,JSON.stringify({kind,i,actual}));
      gaps.push(gap);
    }
    gaps.sort((a,b)=>a-b);
    console.log(page?"Playwright Chrome":"Wise",kind,"to input",{
      samples:gaps.length+early,correct:gaps.length,early,
      ...(!early ? {p50Ms:gaps[19],p95Ms:gaps[37],maxMs:gaps[39]} : {}),
    });
  }
}

const cases = [
  ["duplicates", '<i class="row" hidden>旧</i><i class="row">新</i>', {target:".row"}, true],
  ["hidden-all", '<i class="row" hidden>旧</i><i class="row">新</i>', {target:".row",state:"hidden"}, false],
  ["opacity", '<div style="opacity:0"><button id="buy">购买</button></div>', {target:"#buy"}, false],
  ["hidden-text", '<div hidden>保存完毕</div>', {text:"保存完毕"}, false],
  ["invisible-text", '<div style="opacity:0">保存完毕</div>', {text:"保存完毕"}, false],
  ["shadow-text", '<div id="host"></div>', {text:"保存完毕"}, true,
    'host.attachShadow({mode:"open"}).innerHTML="<span>保存完毕</span>"'],
  ["frame-text", '<iframe id="frame"></iframe>', {text:"保存完毕"}, true,
    'frame.contentDocument.body.innerHTML="<span>保存完毕</span>"'],
  ["hidden-frame", '<iframe id="frame" hidden></iframe>', {target:"#inside"}, false,
    'frame.contentDocument.body.innerHTML=\'<button id="inside">内容</button>\''],
  ["sync-function", "", {fn:"() => false"}, false],
  ["async-false", "", {fn:"Promise.resolve(false)"}, false],
  ["async-function", "", {fn:"async () => false"}, false],
  ["async-stalled", "", {fn:"new Promise(() => {})"}, false],
  ["async-recovery", "", {fn:"(async () => true)()"}, true],
];
try {
  for (const [name, html, wait, expected, extra=""] of cases) {
    const setup = `(() => {document.querySelector('main').innerHTML=${JSON.stringify(html)};${extra};return true})()`;
    const res = await run([{eval:setup},{action:"wait",...wait,timeoutMs:220}]);
    const ok = res.steps[0].ok && res.steps.length === 2 && res.ok === expected &&
      (expected || /超时/.test(res.steps[1].error));
    console.log(ok?"PASS":"FAIL", name, res.steps[1]?.elapsedMs, res.steps[1]?.error || "");
    if (!ok) failures.push(name);
  }
  for (const kind of ["url","css","async"]) {
    const gaps = [];
    for (let i=0;i<20;i++) {
      const delay = 22 + (i*17)%61;
      const code = `(() => {
        history.replaceState({}, "", "/start");
        const root = document.querySelector('main');
        root.innerHTML='<style>#late {display:none}</style><button id="late">完成</button>';
        window.readyAt=null; window.calls=0;
        window.readyPromise=new Promise(resolve=>setTimeout(()=>{
          ${kind==="url"?'history.pushState({}, "", "/ready")':kind==="css"?
            'root.querySelector("style").sheet.cssRules[0].style.display="block"':''}
          window.readyAt=performance.now();
          resolve(true);
        }, ${delay}));
        return true;
      })()`;
      const wait = kind==="url" ? {url:"/ready"} : kind==="css" ? {target:"#late"} : {fn:"(++window.calls, window.readyPromise)"};
      const res = await run([{eval:code},{action:"wait",...wait,timeoutMs:750},
        {eval:'[window.readyAt===null?null:performance.now()-window.readyAt,window.calls]'}]);
      const [gap,calls] = res.steps[2]?.data?.result || [];
      if (!res.ok || !Number.isFinite(gap) || (kind==="async" && calls!==1)) {
        failures.push(kind);
        console.log("FAIL",kind,JSON.stringify(res).slice(0,480));
        break;
      }
      gaps.push(gap);
    }
    gaps.sort((a,b)=>a-b);
    console.log(kind,{samples:gaps.length,p50Ms:(gaps[9]+gaps[10])/2,p95Ms:gaps[18]});
  }
  await measureInput();
  // Optional baseline uses Chrome in a new temporary profile. Keep the same
  // input events, page-clock endpoints and delay schedule on both engines.
  if (process.argv.includes("--compare-playwright")) {
    const {chromium}=await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
    const browser=await chromium.launch({channel:"chrome",headless:true});
    try {
      console.log("Chrome",browser.version());
      const page=await browser.newPage();
      await page.goto(server.url.href);
      await measureInput(page);
    } finally {
      await browser.close();
    }
  }
  for (const kind of ["sync-eval","async-eval"]) {
    const gaps = [];
    for (let i=0;i<20;i++) {
      const expr = kind==="sync-eval" ? '({n:++window.executions,at:performance.now()})' :
        `new Promise(resolve=>setTimeout(()=>resolve({n:++window.executions,at:performance.now()}),${6+i%9}))`;
      const result = await run([{eval:"(window.executions=0)"},{eval:expr},{eval:"performance.now()"}]);
      assert.equal(result.ok,true,JSON.stringify(result));
      assert.equal(result.steps[1].data.result.n,1);
      gaps.push(result.steps[2].data.result-result.steps[1].data.result.at);
    }
    gaps.sort((a,b)=>a-b);
    console.log(kind,{samples:gaps.length,p50Ms:(gaps[9]+gaps[10])/2,p95Ms:gaps[18]});
  }
  assert.deepEqual(failures,[]);
  const command = (...args) => web(...args,"--tab",tab);
  assert.equal((await command("wait","--fn","async () => true","--timeout","500")).settled,true);
  const token=(await command("inspect")).pageToken;
  const waiter=Bun.spawn([cli,"web","wait","--fn",
    '(fetch("/waiting"),new Promise(resolve=>window.finishWait=resolve))',"--if-page",token,"--tab",tab,"--timeout","4000"],
    {env:{...process.env,WISE_WEB_FORMAT:"json"},stdout:"pipe",stderr:"pipe",timeout:6000});
  await Promise.race([waiting.promise,Bun.sleep(2500).then(()=>{throw new Error("wait did not start")})]);
  assert.equal((await command("cancel")).cancelled,true);
  const stopped=await new Response(waiter.stdout).json();
  assert.notEqual(await waiter.exited,0);
  assert.match(stopped.error.message,/取消|接管/);
  await command("eval","window.finishWait(true)");
  assert.equal((await command("wait","--fn","async()=>true","--timeout","500")).settled,true);
  console.log("PASS cancellation during guarded predicate and fresh wait after late completion");
  const lastWait=webResult("batch",JSON.stringify([{
    wait:{fn:'(fetch("/optional"),new Promise(()=>{}))',timeoutMs:4000},optional:true,retries:2,
  }]),"--tab",tab,"--if-page",(await command("inspect")).pageToken,"--continue-on-error");
  await Promise.race([optional.promise,Bun.sleep(2500).then(()=>{throw new Error("optional wait did not start")})]);
  assert.equal((await command("cancel")).cancelled,true);
  const lastReceipt=await lastWait;
  assert.equal(lastReceipt.ok,false,JSON.stringify(lastReceipt));
  assert.equal(lastReceipt.steps[0].ok,false);
  assert.match(lastReceipt.steps[0].error,/取消|接管/);
  console.log("PASS cancellation cannot be skipped by the final optional step");
  const values = await run([{eval:"await\nPromise.resolve({text:'中文🙂', n:42})"},
    {eval:"undefined"},{eval:"Promise.resolve(false)"},{eval:"'line\\nquote\\\"'"}]);
  assert.deepEqual(values.steps.map(s=>s.data?.result),[{text:"中文🙂",n:42},null,false,'line\nquote"']);
  for (const [script,error] of [
    ["Promise.reject(new Error('expected rejection'))",/expected rejection/],
    ["new Promise(()=>{})",/超时/],
  ]) {
    const result = await run([{eval:"window.writes=0"},{eval:`(++window.writes,${script})`,timeoutMs:500,retries:2}]);
    assert.equal(result.ok,false);
    assert.match(result.steps[1].error,error);
    assert.equal((await command("eval","window.writes")).result,1);
  }
  const proc = Bun.spawn([cli,"web","eval",
    '(fetch("/started"),new Promise(resolve=>window.finishLate=resolve))',"--tab",tab],
    {env:{...process.env,WISE_WEB_FORMAT:"json"},stdout:"pipe",stderr:"pipe",timeout:5000});
  await Promise.race([started.promise,Bun.sleep(2500).then(()=>{throw new Error("eval did not start")})]);
  assert.equal((await command("cancel")).cancelled,true);
  const receipt = await new Response(proc.stdout).json();
  assert.notEqual(await proc.exited,0);
  assert.match(receipt.error.message,/取消/);
  const fresh = await command("eval",'(window.finishLate("stale"),Promise.resolve("fresh"))');
  assert.equal(fresh.result,"fresh");
  if (process.platform==="darwin") {
    assert.equal((await command("eval",'Object.keys(window.__wiseEvalJobs || {}).length')).result,0);
  }
  console.log("PASS eval serialization, rejection, timeout, cancellation and late completion");
  const canAnimate = (await command("eval",'!document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches')).result;
  if (canAnimate) {
    for (const mode of ["paused","late","interrupted"]) {
      // Simulate compositor back-pressure without stalling the page or the host.
      const setup = `(() => {
        document.querySelector("main").innerHTML =
          '<div id="box" style="overflow:auto;height:100px"><div style="height:1000px"></div></div>';
        const box = document.querySelector("#box");
        window.writes=0;
        const scrollTo = box.scrollTo.bind(box);
        box.scrollTo = box.scrollBy = opts => {
          if (opts.behavior !== 'smooth') return scrollTo(opts);
          writes++;
          ${mode==="late" ? "" : "box.scrollTop=125;"}
          ${mode==="interrupted" ? "" : "setTimeout(()=>box.scrollTop=300,150);"}
        };
        return true;
      })()`;
      const result = await run([{eval:setup},
        {action:"scroll",container:"#box",direction:"down",amount:300,smooth:true,timeoutMs:550,retries:2}]);
      const stroke = result.steps[1];
      if (mode==="interrupted") {
        assert.equal(result.ok,false);
        assert.match(stroke.error,/滚动/);
      } else {
        assert.equal(stroke.data?.scrollY,300,JSON.stringify(result));
        assert.equal((await command("eval",'document.querySelector("#box").scrollTop')).result,300);
      }
      assert.equal((await command("eval","window.writes")).result,1);
      console.log("PASS scroll",mode,stroke.elapsedMs);
    }
  }
} finally {
  await web("close","--tab",tab);
  server.stop(true);
}
