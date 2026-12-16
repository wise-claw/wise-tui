// Run against an isolated Wise instance. Changes come from another caller
// between two independent commands. Observe real page events, not only replies.
import assert from "node:assert/strict";
import {web,webStream} from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length,0);
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response(
  '<!doctype html><meta charset="utf-8"><main></main><input id="after">'+
  '<script>window.events=[];for(const t of ["focusin","pointerdown","click","input","keydown","change"])'+
  'document.addEventListener(t,e=>events.push([t,e.target.id,e.target.closest("article")?.dataset.itemId||""]));</script>',
  {headers:{"Content-Type":"text/html; charset=utf-8"}})});
const {label:tab}=await web("open",server.url.href,"--snapshot");
const run=(...args)=>web(...args,"--tab",tab);
const evaluate=async expr=>(await run("eval",expr)).result;
const reset=()=>evaluate(`(()=>{
  document.activeElement?.blur();events.length=0;after.value="";
  document.querySelector("main").innerHTML=
    '<article data-item-id="first"><b>张三</b><i>南京</i><button>保存</button></article>'+
    '<article id="row" data-item-id="second"><b>张三</b><i>杭州</i><em>就绪</em>'+
    '<button id="save">保存</button><input id="name"><select id="pick"><option>A</option><option>B</option></select></article>';
  return true;
})()`);
const empty=async()=>assert.deepEqual(await evaluate("[events,after.value]"),[[],""]);
const row={within:"item=张三",also:"杭州"};
const button={...row,target:"#save"};
const wait={...button,state:"actionable",timeoutMs:900};
const later={fill:"#after",value:"wrong"};
const click={...button,noWait:true};
const request=async(action,args,expectSuccess=false)=>{
  const s=webStream();
  await s.send({id:1,action,args:{tab,...args}});
  const reply=await s.receive();
  assert.equal(reply.ok && reply.data?.ok!==false,expectSuccess,JSON.stringify(reply));
  await s.close(expectSuccess?0:1);
  return reply;
};
const tokenPattern=/^\d+:[a-z0-9./]+:w[0-9a-f]{32}$/;
try {
  for(const [name,change] of Object.entries({
    key:'row.dataset.itemId="other"', replace:'save.replaceWith(save.cloneNode(true))',
    anchor:'row.querySelector("i").outerHTML="<i>杭州</i>"',
    retarget:'save.id="previous",row.insertAdjacentHTML("beforeend",\'<button id="save">保存</button>\')',
    route:'history.pushState({},"","#next"),history.back()',
  })) {
    await reset();
    const s=webStream();
    await s.call("inspect",{tab});
    const {waitToken}=await s.call("wait",{tab,...wait});
    assert.match(waitToken,tokenPattern);
    await evaluate("("+change+",true)");
    await s.send({id:3,action:"click",args:{tab,...click}},
      {id:4,action:"fill",args:{tab,target:"#after",value:"wrong"}});
    const r=await s.receive();
    assert.equal(r.ok,false,JSON.stringify(r));
    assert.equal(r.error.details.stopRetry,true);
    await s.close(1);
    await empty();
    console.log("PASS stopped queued commands on",name);
  }
  for(const [action,target] of [["fill","#name"],["type","#name"],["paste","#name"],
    ["press","#name"],["key","#name"],["hover","#save"],["select","#pick"]]) {
    await reset();
    const s=webStream();
    await s.call("wait",{tab,...row,target});
    await evaluate(`(document.querySelector("${target}").replaceWith(document.querySelector("${target}").cloneNode(true)),true)`);
    await s.send({id:2,action,args:{tab,...row,target,value:"B",key:"x",text:"B"}});
    assert.equal((await s.receive()).error.details.stopBatch,true);
    await s.close(1);
    await empty();
    console.log("PASS replaced",action);
  }
  for(const [condition,step] of [
    [{...row,text:"就绪"},{click:"#save",...row,noWait:true}],
    [{...row,target:"#pending",state:"hidden"},{click,optional:true,retries:2}],
    [{target:"#save",state:"actionable"},{click:"#save",noWait:true}],
    [wait,{action:"click",...click}],
  ]) {
    await reset();
    const s=webStream();
    await s.call("wait",{tab,...condition});
    await evaluate(condition.within?'(row.dataset.itemId="other",true)':'(save.replaceWith(save.cloneNode(true)),true)');
    const result=await s.call("batch",{tab,steps:[step,later],continueOnError:true});
    assert.equal(result.ok,false);
    assert.equal(result.steps.length,1);
    await s.close(1);
    await empty();
  }
  console.log("PASS scoped text, hidden, unscoped actionable and coalesced batch stop before next write");
  await reset();
  const receipt=async()=>(await run("wait","#save","--within",row.within,"--also",row.also,"--actionable")).waitToken;
  const ifWait=await receipt();
  assert.match(ifWait,tokenPattern);
  await evaluate("(row.parentNode.prepend(row),true)");
  await run("click","#save","--within",row.within,"--also",row.also,"--if-wait",ifWait,"--no-wait");
  await request("click",{...click,ifWait});
  assert.deepEqual(await evaluate('events.filter(e=>e[0]==="click")'),[["click","save","second"]]);
  await reset();
  await request("click",{...click,target:"#name",ifWait:await receipt()});
  await request("click",{...click,also:"南京",ifWait:await receipt()});
  await request("click",{...click,ifWait:await receipt(),ifPage:"1:other"});
  await request("batch",{steps:[later,{...click,action:"click",ifWait:"1:private:2"}]});
  await empty();
  console.log("PASS CLI reorder, replay, mismatched selector, page and malformed plan");
  const found=await run("find","保存","--role","button","--within",row.within,"--also",row.also);
  assert.equal(found.matches.length,1);
  const ref=found.matches[0].ref;
  const byRef=await run("wait",ref,"--within",row.within,"--also",row.also,"--if-page",found.pageToken);
  await run("batch",JSON.stringify([{click:ref,...row,noWait:true},{fill:"#after",value:"ok"}]),
    "--if-page",found.pageToken,"--if-wait",byRef.waitToken);
  assert.deepEqual(await evaluate('[events.filter(e=>e[0]==="click"),after.value]'),
    [[["click","save","second"]],"ok"]);
  await reset();
  const sourceToken=await receipt();
  const {label:other}=await web("open",new URL("other",server.url).href,"--snapshot");
  try {
    await web("eval",'(document.querySelector("main").innerHTML=\'<article><b>张三</b><i>杭州</i><button id="save">保存</button></article>\',true)',"--tab",other);
    await request("click",{...click,tab:other,ifWait:sourceToken});
    assert.deepEqual((await web("eval","events","--tab",other)).result,[]);
  } finally { await web("close","--tab",other); }
  await empty();
  console.log("PASS scoped reference, combined page and batch guards, and isolation across tabs");
  const mcp=webStream("mcp");
  const tool=async(id,name,args)=>{
    await mcp.send({id,jsonrpc:"2.0",method:"tools/call",params:{name:"wise_web_"+name,arguments:{tab,...args}}});
    return (await mcp.receive()).result;
  };
  const token=(await tool(1,"wait",wait)).content[0].text.match(/waitToken=(\S+)/)?.[1];
  assert.match(token,tokenPattern);
  await evaluate('(row.dataset.itemId="recycled",true)');
  assert.equal((await tool(2,"click",{...click,ifWait:token})).isError,true);
  await mcp.close();
  await empty();
  console.log("PASS MCP wait to guarded click");
  for(const recycle of [false,true]) {
    await reset();
    const s=webStream();
    await s.call("wait",{tab,...row,target:"#name"});
    await evaluate(`(()=>{const field=row.querySelector("input");field.disabled=true;
      setTimeout(()=>{if(${recycle})row.dataset.itemId="other";field.disabled=false},120);return true})()`);
    const result=await s.call("batch",{tab,steps:[
      {fill:"#name",...row,value:"ok"},{fill:"#after",value:"ok"}]});
    assert.equal(result.ok,!recycle,JSON.stringify(result));
    await s.close(recycle?1:0);
    if (recycle) await empty();
    else assert.deepEqual(await evaluate('[events.filter(e=>e[0]==="input"),after.value]'),
      [[["input","name","second"],["input","after",""]],"ok"]);
  }
  console.log("PASS coalesced fallback resumes without replay");
  await reset();
  const old=await receipt();
  const fresh=webStream();
  for(let i=0;i<32;i++) await fresh.call("wait",{tab,...wait});
  await fresh.close();
  await request("click",{...click,ifWait:old});
  const stale=await receipt();
  await run("takeover");
  await request("click",{...click,ifWait:stale});
  await empty();
  console.log("PASS eviction and takeover");
} finally {
  await run("close");
  server.stop(true);
}
