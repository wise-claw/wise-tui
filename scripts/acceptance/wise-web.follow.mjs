// Dedicated Wise instance only. Source and destination use identical selectors.
// The old button is an inert counter, so an early follow-up is measurable.
import assert from "node:assert/strict";
import { web,webResult,webStream } from "./wise-web-cli.mjs";

assert.equal(process.env.WISE_TEST_DATA_DIR,process.env.HOME+"/.wise");
assert.equal((await web("tabs")).tabs.length,0);
const baseline=process.argv.includes("--baseline");
const count=Number(process.argv.find(x=>x.startsWith("--cycles="))?.split("=")[1]||6);
assert.ok(Number.isSafeInteger(count) && count>0);
const requests=new Map();
const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request){
  const url=new URL(request.url);
  const path=url.pathname;
  if(path==="/img"){
    await Bun.sleep(1200);
    return new Response("image",{headers:{"Content-Type":"image/png"}});
  }
  if(path==="/defer"){
    await Bun.sleep(735);
    return new Response("document.title='destination';save.textContent='Confirm';save.onclick=()=>window.hit='destination'",{headers:{"Content-Type":"text/javascript"}});
  }
  const [_,kind,id]=path.split("/");
  const round=kind+"-"+id;
  const visits=(requests.get(path)||0)+1;
  requests.set(path,visits);
  const incoming=path.endsWith("/end") || (kind==="reload" && visits>1);
  const dest="/"+kind+"/"+id+"/end";
  const image=["image","popup","submit","enter","native"].includes(kind)?'<img src="/img?i='+round+'">':"";
  const click='<button id="save" onclick="window.hit=document.title;window.trusted=event.isTrusted;window.hits=(window.hits||0)+1">Confirm</button>';
  const link=`<a id="go" href="${dest}" ${kind==="popup"?'target="_blank"':""}>Go</a>`;
  const controls={
    reload:'<button id="go" onclick="location.reload()">Go</button>',
    submit:`<form action="${dest}"><button id="go">Go</button></form>`,
    enter:`<form action="${dest}"><input id="go" name="q"><button>Go</button></form>`,
    form:`<form action="${dest}"><label>Query<input name="q" id="go"></label><button>Go</button></form>`,
    spa:'<button id="go" onclick="history.pushState({},&quot;&quot;,&quot;#done&quot;);document.title=&quot;destination&quot;;save.textContent=&quot;Confirm&quot;">Go</button>',
    cancel:'<a id="go" href="/wrong" onclick="event.preventDefault();document.title=\'destination\'">Go</a>',
  };
  if(incoming && ["slow","reload","form"].includes(kind)) await Bun.sleep(720);
  let html=incoming?click+image:(controls[kind]||link)+click.replace("Confirm","Old control");
  if(incoming && kind==="deferred") html='<button id="save" onclick="window.hit=\'premature\'">Loading</button><script defer src="/defer"></script>';
  return new Response(`<!doctype html><meta charset="utf-8"><title>${incoming && kind!=="deferred"?"destination":"source"}</title>${html}`,
    {headers:{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"}});
}});
let tab;
let failed=0;

// Equal work on warm connections. Both engines get the same selectors and
// an actionable source page. Include navigation and a final receipt read.
// Exclude process startup and fixture preparation. Chrome can use the known
// URL and DOMContentLoaded milestone to avoid waiting for the slow image.
async function compare(){
  const {chromium}=await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser=await chromium.launch({channel:"chrome",headless:true});
  const stream=webStream();
  try{
    const page=await browser.newPage();
    console.log("Chrome",browser.version());
    const read="[window.hit,window.trusted,window.hits,location.href]";
    for(const kind of ["fast","image","slow"]){
      const times={Wise:[],Playwright:[]};
      for(let i=-1;i<count;i++){
        for(const engine of i%2===0?["Wise","Playwright"]:["Playwright","Wise"]){
          const url=server.url.href+kind+"/pair-"+engine+"-"+i;
          const wise=engine==="Wise";
          if(wise) await stream.call("open",{tab,url});
          else await page.goto(url);
          const start=performance.now();
          let hit;
          if(wise){
            await stream.call("click",{tab,target:"#go",native:true});
            await stream.call("click",{tab,target:"#save",native:true,noWait:true});
            hit=(await stream.call("eval",{tab,script:read})).result;
          }else{
            await Promise.all([
              page.waitForURL(url+"/end",{waitUntil:"domcontentloaded",timeout:6000}),
              page.locator("#go").click({noWaitAfter:true,timeout:6000})
            ]);
            await page.locator("#save").click({noWaitAfter:true,timeout:6000});
            hit=await page.evaluate(read);
          }
          const elapsed=Math.round(performance.now()-start);
          assert.deepEqual(hit,["destination",true,1,url+"/end"],engine+" "+kind+" "+JSON.stringify(hit));
          assert.equal(requests.get(new URL(url).pathname+"/end"),1);
          if(i>=0) times[engine].push(elapsed);
        }
      }
      for(const [engine,samples] of Object.entries(times)){
        const sorted=[...samples].sort((a,b)=>a-b);
        console.log("PAIR",kind,engine,JSON.stringify({count,samples,p50:sorted[Math.ceil(count*.5)-1],p95:sorted[Math.ceil(count*.95)-1]}));
      }
    }
  }finally{
    await stream.close();
    await browser.close();
  }
}

try{
  for(const kind of ["fast","image","popup","slow","reload","deferred","submit","enter","native","spa","cancel"]){
    const times=[];
    let passed=0;
    for(let i=0;i<count;i++){
      const url=server.url.href+kind+"/"+i;
      tab=(await web("open",url,...(tab?["--tab",tab]:[]))).label;
      const first=kind==="enter"?{fill:"#go",value:"x",enter:true}:{click:"#go",native:kind==="native"};
      const snapshot=i%2===0;
      const start=performance.now();
      const result=await webResult("batch",JSON.stringify([{...first,snapshot},{click:"#save",noWait:true},
        {eval:"[window.hit,document.title,location.pathname]"}]),"--tab",tab,"--no-error-snapshot");
      const ms=Math.round(performance.now()-start);
      times.push(ms);
      const data=result.steps[0].data??{}, hit=result.steps[2]?.data?.result;
      const correct=result.ok && !("sourceDocument" in data) && hit?.[0]==="destination" && hit[1]==="destination" &&
        (!snapshot || kind==="cancel" || data.snapshot?.tree.includes("Confirm")) &&
        (kind==="cancel"? !data.navigated : kind==="popup"?data.openedNewTab:data.navigated);
      if(correct) passed++;
      else failed++;
      if(!correct || process.argv.includes("--trace")) console.log(correct?"TRACE":"MISS",JSON.stringify({kind,i,ms,first:result.steps[0].elapsedMs,
        hit,nav:data.navigated,spa:data.spaNavigated,title:data.title,snapshot:data.snapshot?.tree.slice(0,110),error:result.steps.find(s=>!s.ok)?.error}));
      if(data.openedNewTab && data.label!==tab) await web("close","--tab",data.label);
      if(!correct) await Bun.sleep(800);
    }
    times.sort((a,b)=>a-b);
    console.log(kind,JSON.stringify({count,passed,p50:times[Math.ceil(count*.5)-1],p95:times[Math.ceil(count*.95)-1]}));
  }
  if(!baseline){
    const url=server.url.href+"slow/timeout";
    await web("open",url,"--tab",tab);
    const result=await webResult("batch",JSON.stringify([
      {click:"#go",timeoutMs:500,optional:true,retries:2},{click:"#save",noWait:true},
    ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
    assert.ok(!result.ok && result.count===1 && result.steps[0].error.includes("超时"),JSON.stringify(result));
    await Bun.sleep(400);
    assert.equal(requests.get("/slow/timeout/end"),1);
    assert.deepEqual((await web("eval","[document.title,!!window.hit]","--tab",tab)).result,["destination",false]);
    console.log("PASS slow commit timeout cannot retry, skip or continue");
    for(const [id,first] of [["press",{press:"Enter",target:"#go"}],
      ["form",{action:"fill-form",fields:{Query:"next"},submit:true}]]){
      await web("open",server.url.href+"form/"+id,"--tab",tab);
      const result=await webResult("batch",JSON.stringify([
        {...first,snapshot:true},{click:"#save",noWait:true},{eval:"window.hit"}
      ]),"--tab",tab,"--no-error-snapshot");
      assert.ok(result.ok && result.steps[0].data.navigated && result.steps[0].data.snapshot.tree.includes("Confirm") &&
        result.steps[2].data.result==="destination",JSON.stringify(result));
      assert.equal(requests.get("/form/"+id+"/end"),1);
      console.log("PASS",id,"waits for the new document without replay");
    }
    await web("open",server.url.href+"fast/history","--tab",tab);
    await web("click","#go","--timeout","1500","--tab",tab);
    for(const [action,title] of [["back","source"],["forward","destination"],["reload","destination"]]){
      const result=await web("batch",JSON.stringify([{action,snapshot:true},{eval:"document.title"}]),"--tab",tab);
      assert.equal(result.steps[1].data.result,title);
      assert.equal(result.steps[0].data.title,title);
      console.log("PASS",action,title);
    }
    assert.equal(failed,0);
    if(process.argv.includes("--compare-playwright")) await compare();
  }
}finally{
  for(const t of (await web("tabs")).tabs) if(t.url.startsWith(server.url.href)) await web("close","--tab",t.label);
  server.stop(true);
}
