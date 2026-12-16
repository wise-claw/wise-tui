// Run against an isolated Wise workspace. A stale click only records the
// previous row key. No external services or real records are involved.
import assert from "node:assert/strict";
import {cli,web,webResult,webStream} from "./wise-web-cli.mjs";

assert.equal(process.env.WISE_TEST_DATA_DIR,process.env.HOME+"/.wise");
assert.equal((await web("tabs")).tabs.length,0);
const baseline=process.argv.includes("--baseline");
const cycles=Number(process.argv.find(x=>x.startsWith("--cycles="))?.split("=")[1]||4);
assert.ok(Number.isSafeInteger(cycles) && cycles>0);
const triggered=Promise.withResolvers();
const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request){
  if(new URL(request.url).pathname==="/triggered"){
    triggered.resolve();
    return new Response("ok");
  }
  if(new URL(request.url).pathname==="/data"){
    await Bun.sleep(900);
    return new Response("ready");
  }
  return new Response('<!doctype html><meta charset="utf-8"><title>Orders</title><header></header><main></main>',
    {headers:{"Content-Type":"text/html;charset=utf-8"}});
}});
const tab=(await web("open",server.url.href,"--snapshot")).label;
function prepare(kind,delay=285){
  history.replaceState({}, "", "/orders/a");
  window.stopClock?.();
  const root=document.querySelector("main");
  root.removeAttribute("aria-busy");
  root.innerHTML='<button id="next">Next</button><article data-row-key="A"><span>Order A</span><button id="save">Save</button></article>';
  const head=document.querySelector("header"),row=root.querySelector("article"),name=row.firstChild;
  if(kind==="text") row.removeAttribute("data-row-key");
  head.innerHTML="";
  window.log={starts:0,hits:[],ready:0,click:0};
  const now=()=>Math.round(performance.now());
  root.onclick=event=>{
    if(event.target.id==="save"){
      log.hits.push(event.target.closest("article").dataset.rowKey || name.textContent.slice(-1));
      log.click=now();
      log.trusted=event.isTrusted;
    }
  };
  const commit=()=>{
    if(!row.isConnected) return;
    if(kind==="swap") row.outerHTML='<article data-row-key="B"><span>Order B</span><button id="save">Save</button></article>';
    else{
      if(kind!=="key") name.firstChild.data="Order B";
      if(kind!=="text") row.dataset.rowKey="B";
    }
    root.removeAttribute("aria-busy");
    log.ready=now();
  };
  document.getElementById("next").onclick=event=>{
    log.starts++;
    log.start=now();
    log.startTrusted=event.isTrusted;
    if(kind==="before") commit();
    history.pushState({},"","/orders/b");
    if(kind==="before") return;
    if(kind==="sync") return commit();
    if(kind==="trigger") document.getElementById("next").textContent="Opening";
    if(kind==="heading") root.insertAdjacentHTML("afterbegin","<h1>Order B</h1>");
    if(kind==="silent") return;
    if(kind==="cancel"){fetch("/triggered");return}
    if(kind==="network"){fetch("/data").then(commit);return}
    if(kind==="busy" || kind==="stalled"){
      root.setAttribute("aria-busy","true");
      name.textContent="Loading";
      if(kind==="stalled") return;
      return setTimeout(commit,900);
    }
    if(kind==="noise"){
      document.title="Order B";
      const timer=setInterval(()=>head.textContent=String(now()),25);
      window.stopClock=()=>clearInterval(timer);
    }
    if(kind==="hidden"){
      head.innerHTML='<div hidden aria-busy="true">Waiting</div>';
      return commit();
    }
    if(kind==="redirect"){
      root.setAttribute("aria-busy","true");
      return setTimeout(()=>{history.replaceState({},"","/orders/c");row.dataset.rowKey="C";
        root.removeAttribute("aria-busy");name.textContent="Order C"},90);
    }
    setTimeout(commit,kind==="swap"?55:delay);
  };
  return true;
}
let failed=0;
async function compare(){
  const {chromium}=await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser=await chromium.launch({channel:"chrome",headless:true});
  const stream=webStream();
  try{
    const page=await browser.newPage();
    await page.goto(server.url.href);
    console.log("Chrome",browser.version());
    for(const kind of ["sync","swap","key","noise"]){
      await stream.call("open",{tab,url:server.url.href+"?pair="+kind});
      await page.goto(server.url.href+"?pair="+kind);
      const samples={Wise:[],Playwright:[],PlaywrightRAF:[]};
      const target='article[data-row-key="B"] #save';
      for(let i=-1;i<cycles;i++) for(let j=0;j<3;j++){
        const engine=Object.keys(samples)[(i+j+3)%3];
        // Sweep delays across multiple polling intervals for both engines.
        const delay=40+((i+1)*137)%410;
        let log;
        if(engine==="Wise"){
          await stream.call("eval",{tab,script:`(${prepare})("${kind}",${delay})`});
          await stream.call("click",{tab,target:"#next",native:true});
          await stream.call("click",{tab,target,native:true,noWait:true});
          log=(await stream.call("eval",{tab,script:"window.log"})).result;
        }else{
          await page.evaluate(`(${prepare})("${kind}",${delay})`);
          await page.locator("#next").click({timeout:3000,noWaitAfter:true});
          if(engine==="PlaywrightRAF"){
            const ready=await page.waitForFunction(css=>!!document.querySelector(css),target,{polling:"raf",timeout:3000});
            await ready.dispose();
          }
          await page.locator(target).click({timeout:3000,noWaitAfter:true});
          log=await page.evaluate("window.log");
        }
        assert.ok(log.startTrusted && log.trusted && log.starts===1 && log.hits.join()==="B" && log.ready && log.click>=log.ready,JSON.stringify(log));
        if(i>=0) samples[engine].push(log.click-log.ready);
      }
      for(const [engine,gaps] of Object.entries(samples)){
        const sorted=[...gaps].sort((a,b)=>a-b);
        console.log("PAIR",kind,engine,JSON.stringify({gaps,p50:sorted[Math.ceil(cycles*.5)-1],p95:sorted[Math.ceil(cycles*.95)-1]}));
      }
    }
  }finally{
    await stream.close();
    await browser.close();
  }
}
try{
  const extra=["trigger","heading","text","silent"];
  for(const kind of process.argv.includes("--extra")?extra:["sync","swap","before","delay","key","noise","hidden","busy","network","stalled","redirect",...extra]){
    // Give each scenario a fresh document. WebKit rate limits history
    // mutations, and a failed setup must never run the preceding fixture.
    await web("open",server.url.href+"?case="+kind,"--tab",tab);
    const times=[],gaps=[];
    const stop=["stalled","redirect","silent"].includes(kind);
    let passed=0;
    for(let i=0;i<cycles;i++){
      const snapshot=i%2===0;
      const action={click:"#next",snapshot,native:i%4>=2,...stop?{timeoutMs:500,optional:true,retries:2}:{}};
      assert.equal((await web("eval",`(${prepare})("${kind}")`,"--tab",tab)).result,true);
      const result=await webResult("batch",JSON.stringify([action,
        {click:"#save",noWait:true},{eval:"window.log"}]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
      const data=result.steps[0],log=result.steps[2]?.data?.result || (await web("eval","window.log","--tab",tab)).result;
      const gap=log.ready && log.click?log.click-log.ready:null;
      const ok=log.starts===1 && (stop?!result.ok && result.count===1 && !log.hits.length:
        result.ok && data.data?.spaNavigated && log.hits.join()==="B" && gap!==null && gap>=0 &&
        (!snapshot || data.data.snapshot?.excerpt?.includes("Order B") || kind==="key"));
      if(ok) passed++;
      else failed++;
      times.push(data.elapsedMs);
      if(ok && gap!==null) gaps.push(gap);
      if(!ok || process.argv.includes("--trace")) console.log(ok?"TRACE":"MISS",JSON.stringify({kind,i,ms:data.elapsedMs,log,
        error:data.error,excerpt:data.data?.snapshot?.excerpt?.slice(0,100)}));
    }
    const pct=(a,p)=>a.length?a.sort((a,b)=>a-b)[Math.ceil(a.length*p)-1]:null;
    console.log(kind,JSON.stringify({cycles,passed,p50:pct(times,.5),p95:pct(times,.95),gap50:pct(gaps,.5),gap95:pct(gaps,.95)}));
  }
  if(!baseline){
    assert.equal(failed,0);
    const proc=Bun.spawn([cli,"web","batch",JSON.stringify([{eval:`(${prepare})("cancel")`},
      {click:"#next",optional:true,retries:2},{click:"#save",noWait:true}]),"--continue-on-error","--tab",tab],{
      env:{...process.env,WISE_WEB_FORMAT:"json"},stdout:"pipe",stderr:"pipe",timeout:5000,
    });
    await Promise.race([triggered.promise,Bun.sleep(2000).then(()=>{throw new Error("missing trigger")})]);
    await Bun.sleep(70);
    assert.ok((await web("cancel","--tab",tab)).cancelled);
    const cancelled=await new Response(proc.stdout).json();
    await proc.exited;
    assert.ok(cancelled.ok===false || cancelled.data?.ok===false);
    assert.deepEqual((await web("eval","[log.starts,log.hits]","--tab",tab)).result,[1,[]]);
    console.log("PASS takeover interrupts pending route without replay");
    if(process.argv.includes("--compare-playwright")) await compare();
  }
}finally{
  await web("close","--tab",tab);
  server.stop(true);
}
