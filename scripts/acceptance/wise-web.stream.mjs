// Run with Bun against an isolated Wise instance with no existing tabs.
// Alternate transports against the same DOM and verify the page-side log.
import assert from "node:assert/strict";
import { cli, web, webStream } from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length, 0);
const server = Bun.serve({
  hostname:"127.0.0.1", port:0,
  fetch:()=>new Response(`<!doctype html><meta charset="utf-8"><input id="field">
    <button id="act" onclick="hits.push(field.value)">记录</button>
    <table><tr><td>张三</td><td>杭州</td><td><button>编辑</button></td></tr>
    <tr><td>张三</td><td>北京</td><td><button>编辑</button></td></tr></table>
    <script>window.hits=[]</script>`, {headers:{"Content-Type":"text/html"}}),
});
const {label:tab} = await web("open",server.url.href,"--snapshot");
assert.ok(tab);
const timed = async fn => {
  const start = performance.now();
  await fn();
  return +(performance.now()-start).toFixed(3);
};
const report = (name, values) => {
  values.sort((a,b)=>a-b);
  console.log(name,JSON.stringify({n:values.length,p50:values[Math.ceil(values.length*.5)-1],p95:values[Math.ceil(values.length*.95)-1]}));
};
const readHits = async ()=>(await web("eval","hits","--tab",tab)).result;
try {
  const payload = JSON.stringify({tab,script:"document.title || 42",padding:"测".repeat(400000)});
  const large = Bun.spawn([cli,"web","eval","-"],{
    env:{...process.env,WISE_WEB_FORMAT:"json"}, stdin:new Blob([payload]),stdout:"pipe",stderr:"inherit",
  });
  const raw = await new Response(large.stdout).json();
  assert.equal(await large.exited,0);
  assert.equal(raw.data.result,42);
  console.log("PASS large raw JSON via stdin",Buffer.byteLength(payload),"bytes");
  const expected = [];
  let stream;
  const first = await timed(async()=>{
    stream=webStream();
    assert.equal((await stream.call("tabs")).activeLabel,tab);
  });
  console.log("stream startup and first tabs ms",first);
  const cold=[], warm=[];
  for(let i=-5; i<100; i++) {
    for(const useStream of (i%2 ? [true,false] : [false,true])) {
      const value=String(i)+(useStream ? "常驻" : "独立")+'🦊 "a"\\b\t\n';
      const steps=[{fill:"#field",value},{click:"#act",noWait:true}];
      const elapsed=await timed(async()=>{
        const result=useStream ? await stream.call("batch",{tab,steps})
          : await web("batch",JSON.stringify(steps),"--tab",tab);
        assert.ok(result.ok && result.steps.every(s=>s.ok),JSON.stringify(result));
      });
      if (i>=0) (useStream ? warm : cold).push(elapsed);
      expected.push(value.replace(/[\r\n]/g,"")); // single-line HTML input
    }
  }
  assert.deepEqual(await readHits(),expected);
  report("CLI fill + click ms",cold);
  report("stream fill + click ms",warm);
  console.log("PASS", expected.length, "ordered page events including warmup");
  const matches = await stream.call("find",{tab,query:"编辑",role:"button",context:true});
  const choice = matches.matches.find(m=>m.context?.also==="北京");
  assert.ok(choice);
  const detail = await stream.call("find",{tab,role:"button",...choice.context});
  assert.deepEqual(detail.matches.map(m=>m.ref),[choice.ref]);
  console.log("PASS second command is based on the first response");
  const blocked={click:"role=button:编辑",within:"row=张三"};
  const unsafe={id:"unexpected",action:"click",args:{tab,target:"#act",noWait:true}};
  await stream.send({id:0,action:"batch",args:{tab,steps:[blocked]}},unsafe);
  const failed=await stream.receive();
  assert.equal(failed.id,0);
  assert.equal(failed.data.ok,false);
  assert.equal(failed.data.steps[0].suggestions.length,2);
  await stream.close(1);
  const direct=webStream();
  await direct.send({id:"ambiguous",action:"click",args:{tab,target:blocked.click}},unsafe);
  assert.equal((await direct.receive()).error.details.suggestions.length,2);
  await direct.close(1);
  assert.deepEqual(await readHits(),expected);
  console.log("PASS no queued write after either a batch failure or HTTP error");

  const mcp=webStream("mcp");
  const rpc=(id,method,params)=>({jsonrpc:"2.0",id,method,params});
  await mcp.send(rpc(1,"initialize"),rpc(undefined,"notifications/initialized"),
    rpc(2,"tools/call",{name:"wise_web_find",arguments:{tab,role:"button",context:true}}),
    rpc(3,"tools/call",{name:"wise_web_click",arguments:{tab,target:blocked.click}}),
    rpc(4,"ping"));
  for (let id=1;id<=4;id++) {
    const response=await mcp.receive();
    assert.equal(response.id,id);
    if (id===2) assert.match(response.result.content[0].text,/北京/);
    if (id===3) assert.equal(response.result.isError,true);
  }
  const mcptimes=[];
  for(let id=5;id<105;id++){
    mcptimes.push(await timed(async()=>{
      await mcp.send(rpc(id,"tools/call",{name:"wise_web_tabs",arguments:{}}));
      const reply=await mcp.receive();
      assert.equal(reply.id,id);
      assert.match(reply.result.content[0].text,/tabs/);
    }));
  }
  report("stdio MCP tabs ms",mcptimes);
  await mcp.close();
  console.log("PASS MCP ordered ID, silent notification, tool error and recovery");
} finally {
  await web("close","--tab",tab);
  server.stop(true);
}
