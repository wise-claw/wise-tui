// HOME=<isolated home> WISE_TEST_DATA_DIR=<isolated home>/.wise bun scripts/acceptance/wise-web.virtual.mjs [--baseline]
// The baseline knows the exact average height and uses the existing scroll + scoped click.
import assert from "node:assert/strict";
import { web, webResult, webStream } from "./wise-web-cli.mjs";

assert.equal(process.env.WISE_TEST_DATA_DIR,process.env.HOME+"/.wise","Use a dedicated test workspace");
assert.equal((await web("tabs")).tabs.length,0);
const server = Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch:()=>new Response('<!doctype html><main></main>',{headers:{"Content-Type":"text/html"}}),
});
const {label:tab}=await web("open",server.url.href,"--snapshot");
const stream=webStream();
const read=async script=>(await stream.call("eval",{tab,script})).result;
const write=script=>read("(() => {"+script+";return true})()");
const batch=steps=>webResult("batch",JSON.stringify(steps),"--tab",tab,"--no-error-snapshot");
const baseline=process.argv.includes("--baseline");
const seek=index=>({action:"scroll",container:"#grid",index});
const click=within=>({action:"click",target:"role=button:编辑",within,noWait:true,waitMs:100});
const setup=(variable=false,delay=0,list=false,zoom=1)=>read(`(() => {
  document.querySelector("main").innerHTML='<div id="grid" style="height:260px;width:360px;overflow:auto;border:1px solid;zoom:${zoom}"><div id="pool" style="position:relative"></div></div>';
  const box=grid, root=pool, list=${list};
  box.setAttribute("role",list?"listbox":"grid");
  if (!list) box.setAttribute("aria-rowcount","10000");
  window.events=[];
  const ys=[0];
  for (let i=0;i<10000;i++) ys.push(ys[i]+(${variable}===2
    ? 26+(i*31%11)+Math.floor(i/741)%4*15 : ${variable}?(i<5000?28:56):42));
  root.style.height=ys.at(-1)+"px";
  for (let j=0;j<18;j++) {
    const row=root.appendChild(document.createElement("div"));
    row.style.cssText="position:absolute;width:100%";
    row.setAttribute("role",list?"option":"row");
    if(list) row.setAttribute("aria-setsize","10000");
    row.innerHTML="<span></span><button>编辑</button>";
    row.lastChild.onclick=()=>events.push(row.firstChild.textContent);
  }
  const render=()=>{
    const base=Math.max(0,Math.min(9982,ys.findIndex(y=>y>box.scrollTop)-4));
    [...root.children].forEach((row,j)=>{
      const i=base+j;
      row.style.top=ys[i]+"px";
      row.style.height=(ys[i+1]-ys[i])+"px";
      row.setAttribute(list?"aria-posinset":"aria-rowindex",i+1);
      row.firstChild.textContent="订单 "+(i+1);
    });
  };
  render();
  box.onscroll=()=>${delay}?setTimeout(render,${delay}):render();
  return !document.hidden;
})()`);
try {
  for (const variable of [false,true]) {
    assert.ok(await setup(variable));
    const targets=[9876,37,4567,8001,5501,1,9999,3456,6789,1234,5000,10000];
    const times=[],moves=[];
    let correct=0;
    for (const index of targets) {
      const before=await read("[grid.scrollTop,events.length]");
      const delta=Math.max(0,(index-.5)*42-130)-before[0];
      const start=performance.now();
      const result=await batch(baseline?[
        {action:"scroll",container:"#grid",direction:delta<0?"up":"down",amount:Math.abs(delta)},
        {action:"wait",target:'[aria-rowindex="'+index+'"]',timeoutMs:180},
        click('[aria-rowindex="'+index+'"]'),
      ]:[seek(index),click("@row")]);
      times.push(performance.now()-start);
      const hits=await read("events.slice("+before[1]+")");
      if (result.ok) {
        assert.deepEqual(hits,["订单 "+index]);
        correct++;
      } else {
        assert.deepEqual(hits,[]);
        if (!baseline) assert.fail(JSON.stringify({index,result}));
      }
      if (!baseline) {
        const row=result.steps[0].data;
        assert.equal(row.rowIndex,index);
        assert.match(row.rowRef,/^@e\d+$/);
        assert.ok(row.rowText.includes("订单 "+index));
        moves.push(row.seekSteps);
      }
    }
    times.sort((a,b)=>a-b);
    console.log(JSON.stringify({baseline,variable,correct,total:targets.length,medianMs:times[5],maxMs:times.at(-1),moves}));
  }
  if (!baseline) {
    for (const zoom of [.5,1,1.5]) {
      await setup(2,0,false,zoom);
      if (zoom===1) await write('grid.setAttribute("aria-rowcount","-1")');
      const moves=[], times=[];
      for (let i=0;i<36;i++) {
        const index=1+((i*5701+7039)%10000);
        const start=performance.now();
        const result=await batch([seek(index),click("@row")]);
        times.push(performance.now()-start);
        assert.ok(result.ok,JSON.stringify({zoom,index,result}));
        assert.deepEqual(await read("events.splice(0)"),["订单 "+index]);
        moves.push(result.steps[0].data.seekSteps);
      }
      times.sort((a,b)=>a-b);
      console.log("PASS mixed heights",JSON.stringify({zoom,unknownSize:zoom===1,correct:moves.length,
        medianMs:times[17],p95Ms:times[34],maxSteps:Math.max(...moves)}));
    }
    assert.ok(await setup(true,32,true,.8));
    const receipt=await web("scroll","--container","#grid","--index=9654","--snapshot","--tab",tab);
    assert.equal(receipt.rowIndex,9654);
    assert.ok(receipt.snapshot);
    await web("click","role=button:编辑","--within",receipt.rowRef,"--no-wait","--tab",tab);
    assert.deepEqual(await read("events"),["订单 9654"]);
    const stop=async step=>{
      const plan=[{...step,optional:true,retries:2},{action:"eval",script:"events.push('unexpected')"}];
      const result=await webResult("batch",JSON.stringify(plan),"--tab",tab,"--continue-on-error");
      assert.ok(!result.ok && result.steps.length===1,JSON.stringify(result));
      assert.deepEqual(await read("events"),[]);
    };
    await write('events=[];document.querySelector(\'[aria-posinset="9654"]\').firstChild.textContent="新订单"');
    await stop(click(receipt.rowRef));
    await stop(seek(10001));
    await setup();
    await write('pool.children[1].setAttribute("aria-rowindex","1")');
    await stop(seek(1));
    await setup();
    await write('grid.onscroll=()=>grid.replaceWith(grid.cloneNode(true))');
    await stop(seek(9100));
    await setup();
    await write('grid.onscroll=()=>history.pushState({},"","#changed")');
    await stop(seek(8010));
    await setup();
    await write('grid.onscroll=()=>{grid.scrollTop=0}');
    await stop(seek(7410));
    await setup();
    const rebound=await batch([seek(9750),seek(14),click("@row")]);
    assert.ok(rebound.ok,JSON.stringify(rebound));
    assert.deepEqual(await read("events"),["订单 14"]);
    await read("events=[]");
    await stop(click(rebound.steps[0].data.rowRef));
    const mcp=webStream("mcp");
    try {
      await mcp.send({id:1,jsonrpc:"2.0",method:"tools/call",params:{
        name:"wise_web_scroll",arguments:{tab,container:"#grid",index:6254},
      }});
      const response=await mcp.receive();
      assert.match(response.result.content[0].text,/row=6254 @e\d+ 订单 6254/);
      assert.deepEqual(await read("events"),[]);
    } finally { await mcp.close(); }
    await write(`const header=document.createElement("div");
      header.setAttribute("role","row");
      header.setAttribute("aria-rowindex","1");
      header.style.cssText="position:sticky;top:0;background:white;z-index:2";
      header.innerHTML='<div role="columnheader">订单编号</div>';
      grid.prepend(header)`);
    const upward=await batch([{scroll:{container:"#grid",index:432}}, {click:"role=button:编辑",within:"@row"}]);
    assert.ok(upward.ok,JSON.stringify(upward));
    assert.deepEqual(await read("events.splice(0)"),["订单 432"]);
    await write('grid.setAttribute("aria-busy","true");setTimeout(()=>grid.removeAttribute("aria-busy"),120)');
    const ready=await batch([seek(7112),click("@row")]);
    assert.ok(ready.ok,JSON.stringify(ready));
    assert.deepEqual(await read("events.splice(0)"),["订单 7112"]);
    console.log("PASS MCP row receipt, sticky header, upward seek and busy handoff");
    console.log("PASS delayed listbox, zoom, snapshot receipt, row reuse, bounds, duplicate, container replacement, route and interruption");
  }
} finally {
  try { await stream.close(); } finally { await web("close","--tab",tab); }
  server.stop(true);
}
