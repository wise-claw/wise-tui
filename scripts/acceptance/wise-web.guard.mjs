// Run against an isolated Wise workspace. All pages share the same selectors.
// Page-side values and event counters are the oracle, independent of CLI status.
import assert from "node:assert/strict";
import { cli, web, webResult, webStream } from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length, 0);
const server = Bun.serve({
  hostname:"127.0.0.1", port:0,
  fetch:()=>new Response(`<!doctype html><meta charset="utf-8"><title>Page guard</title>
    <main><input id="field"><button id="act">保存</button><input id="after"></main>
    <script>
      window.hits = [];
      document.addEventListener('input',e=>hits.push(['input',e.target.id,e.target.value]));
      document.addEventListener('click',e=>hits.push(['click',e.target.id]));
    </script>`, {headers:{"Content-Type":"text/html"}}),
});
const {label:tab, snapshot}=await web("open",server.url.href,"--snapshot");
assert.ok(tab);
const run=(...args)=>web(...args,"--tab",tab);
const evaluate=async code=>(await run("eval",code)).result;
const reset=()=>evaluate(`(() => {
  history.replaceState({}, '', '/a');
  document.activeElement?.blur();
  hits.length=0;field.value='';after.value='';return true;
})()`);
const moved=()=>evaluate(`(() => {
  history.pushState({}, '', '/other');
  history.replaceState({}, '', '/a');
  return true;
})()`);
const checkEmpty=async()=>assert.deepEqual(await evaluate("[field.value,after.value,hits]"),["","",[]]);
const blocked=async (...args)=>{
  const proc=Bun.spawn([cli,"web",...args,"--tab",tab],{
    env:{...process.env,WISE_WEB_FORMAT:"json"},stdout:"pipe",stderr:"pipe",timeout:5000,
  });
  const result=await new Response(proc.stdout).json();
  assert.notEqual(await proc.exited,0);
  assert.equal(result.ok,false);
  return result.error;
};
let other;
try {
  assert.ok(snapshot.pageToken);
  for (const mode of ["route","roundtrip","takeover","reload","batch","optional","native","focus-key","paste"]) {
    await reset();
    const stream=webStream();
    const before=await stream.call("find",{tab,role:"textbox"});
    assert.ok(before.pageToken);
    if(mode==="route") await evaluate("history.pushState({}, '', '/b')");
    else if(mode==="takeover") await run("takeover");
    else if(mode==="reload") await web("open",new URL("a",server.url).href,"--tab",tab,"--same-tab","--snapshot");
    else await moved();
    const first={id:2,action:"fill",args:{tab,target:"#field",value:"wrong"}};
    if(mode==="native") Object.assign(first,{action:"click",args:{tab,target:"#act",native:true}});
    if(mode==="focus-key") {
      await evaluate("field.focus()");
      Object.assign(first,{action:"press",args:{tab,key:"a",native:true}});
    }
    if(mode==="paste") Object.assign(first,{action:"paste",args:{tab,target:"#field",text:"wrong"}});
    if(mode==="batch" || mode==="optional") Object.assign(first,{
      action:"batch",args:{tab,continueOnError:true,steps:[
        {click:"#act",noWait:true,...(mode==="optional"?{optional:true,retries:2}:{})},
        {fill:"#field",value:"wrong"},
      ]},
    });
    await stream.send(first,{id:3,action:"fill",args:{tab,target:"#after",value:"queued"}});
    const reply=await stream.receive();
    assert.equal(reply.id,2);
    if (first.action==="batch") {
      assert.equal(reply.data.ok,false,JSON.stringify(reply));
      assert.equal(reply.data.steps.length,1);
      assert.match(reply.data.steps[0].error,/页面已切换/);
    } else {
      assert.equal(reply.ok,false,JSON.stringify(reply));
      assert.ok(reply.error.details?.stopRetry);
      assert.match(reply.error.message,/页面已切换|接管/);
    }
    await stream.close(1);
    await checkEmpty();
    console.log("PASS stale",mode,"blocked before activation and queue stopped");
  }

  await reset();
  const tokenBefore=(await run("inspect")).pageToken;
  assert.equal((await run("wait","#field","--if-page="+tokenBefore)).settled,true);
  await moved();
  assert.equal((await blocked("wait","--fn","(field.value='wrong',true)","--if-page",tokenBefore)).details.pageChanged,true);
  await checkEmpty();
  console.log("PASS stale CLI wait blocks expression execution");

  for (const [name,wait] of [
    ["target",{target:"[data-ready]"}], ["timer",{ms:2500}], ["idle",{idle:true,settleMs:1800}],
    ["pending",{fn:"(++calls,window.ready)"}], ["reload",{target:"[data-ready]"}],
  ]) {
    await reset();
    const s=webStream();
    await s.call("inspect",{tab});
    await evaluate(`(() => {
      delete field.dataset.ready;window.calls=0;
      window.ready=new Promise(resolve=>setTimeout(()=>{
        ${name==="reload" ? "location.reload();return;" :
          'history.pushState({}, "", "/other"); history.replaceState({}, "", "/a");'}
        field.dataset.ready="true";resolve(true);
      },150));
      return true;
    })()`);
    await s.send({id:2,action:"batch",args:{tab,continueOnError:true,steps:[
      {wait,timeoutMs:2500,optional:true,retries:2},{fill:"#field",value:"wrong"},
    ]}},{id:3,action:"fill",args:{tab,target:"#after",value:"queued"}});
    const reply=await s.receive();
    assert.equal(reply.data?.ok,false,JSON.stringify(reply));
    assert.equal(reply.data.steps.length,1);
    const step=reply.data.steps[0];
    assert.match(step.error,/页面已切换/);
    assert.ok(step.elapsedMs<1200,JSON.stringify(step));
    await s.close(1);
    if(name==="pending") assert.equal(await evaluate("calls"),1);
    await checkEmpty();
    console.log("PASS route interrupts",name,"wait and stops optional retries and queued input",step.elapsedMs);
  }
  {
    await reset();
    const s=webStream();
    await s.call("inspect",{tab});
    await evaluate('(() => {delete field.dataset.ready;setTimeout(()=>field.dataset.ready="1",80);return true})()');
    const result=await s.call("batch",{tab,steps:[{wait:{target:"[data-ready]",timeoutMs:900}},
      {wait:10},{fill:"#field",value:"ok"}]});
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.deepEqual(await evaluate("hits"),[["input","field","ok"]]);
    await evaluate('history.pushState({}, "", "/destination")');
    assert.equal((await s.call("wait",{tab,url:"/destination"})).settled,true);
    await s.send({id:4,action:"wait",args:{tab,fn:'(field.value="wrong",true)'}});
    assert.equal((await s.receive()).error.details.pageChanged,true);
    await s.close(1);
    assert.equal(await evaluate("field.value"),"ok");
    console.log("PASS guarded dynamic wait and fill, explicit navigation wait leaves original observation intact");
  }

  await reset();
  const current=await run("inspect");
  assert.equal((await run("snapshot","--diff")).pageToken,current.pageToken);
  assert.equal((await run("extract","forms")).pageToken,current.pageToken);
  await evaluate("(() => {history.replaceState({n:2}, '', location.href);field.after(act);after.before(field);return true})()");
  await run("fill","#field","correct","--if-page",current.pageToken);
  await run("click","#act","--if-page="+current.pageToken,"--no-wait");
  assert.deepEqual(await evaluate("hits"),[["input","field","correct"],["click","act"]]);
  console.log("PASS same-URL metadata and DOM reorder preserve valid CLI actions");
  await reset();
  await moved();
  const stale=await blocked("fill","#field","wrong","--if-page",current.pageToken);
  assert.equal(stale.details.pageChanged,true);
  const refreshed=(await run("find","保存")).pageToken;
  assert.notEqual(refreshed,current.pageToken);
  const mixed=await blocked("batch",JSON.stringify([{fill:"#field",value:"wrong"},{eval:"true"}]),"--if-page",refreshed);
  assert.match(mixed.message,/ifPage/);
  await checkEmpty();
  const guarded=await run("batch",JSON.stringify([{fill:"#field",value:"yes"},{click:"#act",noWait:true}]),"--if-page",refreshed);
  assert.equal(guarded.steps.length,2);
  assert.deepEqual(await evaluate("hits"),[["input","field","yes"],["click","act"]]);
  console.log("PASS stale CLI page, incompatible plan preflight and refreshed batch");

  await reset();
  const mcp=webStream("mcp");
  const rpc=(id,name,args)=>({jsonrpc:"2.0",id,method:"tools/call",params:{name,arguments:{tab,...args}}});
  await mcp.send(rpc(1,"wise_web_inspect",{}));
  const token=(await mcp.receive()).result.content[0].text.match(/^pageToken=(\S+)$/m)?.[1];
  assert.ok(token);
  await moved();
  await mcp.send(rpc(3,"wise_web_wait",{ifPage:token,fn:'(field.value="wrong",true)'}));
  assert.equal((await mcp.receive()).result.isError,true);
  await mcp.send(rpc(2,"wise_web_click",{ifPage:token,target:"#act"}));
  assert.equal((await mcp.receive()).result.isError,true);
  await mcp.close();
  await checkEmpty();
  console.log("PASS MCP read and conditional click");

  const session=webStream();
  await session.call("find",{role:"textbox"});
  other=(await web("open",new URL("other",server.url).href,"--snapshot")).label;
  assert.ok(other && other!==tab);
  assert.equal((await web("tabs")).activeLabel,other);
  await session.send({id:2,action:"fill",args:{target:"#field",value:"wrong"}});
  const cross=await session.receive();
  assert.equal(cross.error.details.stopRetry,true);
  assert.ok(cross.error.details.pageChanged || cross.error.details.stopBatch);
  await session.close(1);
  assert.deepEqual((await web("eval","[field.value,hits]","--tab",other)).result,["",[]]);
  await checkEmpty();
  console.log("PASS active tab changed between observation and action");

  const scoped=webStream();
  await scoped.call("snapshot",{tab});
  await scoped.call("find",{tab:other,role:"button"});
  await scoped.call("fill",{tab,target:"#field",value:"original"});
  await scoped.call("fill",{tab:other,target:"#field",value:"other"});
  await scoped.close();
  assert.equal(await evaluate("field.value"),"original");
  assert.equal((await web("eval","field.value","--tab",other)).result,"other");
  console.log("PASS two explicit tabs retain independent observations");
  await web("close","--tab",other);
  other=null;

  await reset();
  const ref=(await run("find","保存","--role","button")).matches[0].ref;
  await run("takeover");
  const previous=await webResult("batch",JSON.stringify([
    {click:ref,waitMs:0,noWait:true,optional:true,retries:2},
    {fill:"#field",value:"wrong"},
  ]),"--tab",tab,"--continue-on-error");
  assert.equal(previous.ok,false,"a prior ref must not survive user takeover");
  assert.equal(previous.steps.length,1);
  assert.match(previous.steps[0].error,/接管/);
  await checkEmpty();
  const fresh=(await run("find","保存","--role","button")).matches[0].ref;
  assert.notEqual(fresh,ref);
  await run("click",fresh,"--no-wait");
  assert.deepEqual(await evaluate("hits"),[["click","act"]]);
  console.log("PASS takeover invalidates old references without explicit guards and allows newly read refs");

  await reset();
  const nested=webStream();
  const scan=await nested.call("batch",{tab,steps:[{find:"保存",role:"button"}]});
  assert.ok(scan.steps[0].data.pageToken);
  await moved();
  await nested.send({id:2,action:"click",args:{tab,target:"#act"}});
  assert.ok((await nested.receive()).error.details.pageChanged);
  await nested.close(1);
  await checkEmpty();
  console.log("PASS a read nested in a batch protects the next stream action");

  const guardedPlan=webStream();
  await guardedPlan.call("inspect",{tab});
  await evaluate(`(() => {
    act.addEventListener("click",()=>history.pushState({}, "", "/next"),{once:true});
    return true;
  })()`);
  await guardedPlan.send({id:2,action:"batch",args:{tab,continueOnError:true,steps:[
    {click:"#act",noWait:true},{find:"保存",role:"button"},
    {fill:"#field",value:"wrong",optional:true,retries:1},{fill:"#after",value:"queued"},
  ]}});
  const changed=await guardedPlan.receive();
  assert.equal(changed.data.ok,false);
  assert.equal(changed.data.steps.length,3);
  assert.match(changed.data.steps[2].error,/页面已切换/);
  assert.deepEqual(await evaluate("[location.pathname,field.value,after.value,hits]"),["/next","","",[["click","act"]]]);
  await guardedPlan.close(1);
  console.log("PASS a read inside a guarded plan cannot silently retarget remaining writes");
} finally {
  if (other && other!==tab) await web("close","--tab",other);
  await run("close");
  server.stop(true);
}
