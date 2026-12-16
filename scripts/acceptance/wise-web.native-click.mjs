// bun scripts/acceptance/wise-web.native-click.mjs on an isolated macOS Wise instance.
// AppKit sends real events. Verify the page's own window-capture log and effects.
import assert from "node:assert/strict";
import {web,webResult,webStream} from "./wise-web-cli.mjs";

assert.equal(process.platform,"darwin");
assert.equal((await web("tabs")).tabs.length,0);
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:req=>new Response(
  new URL(req.url).pathname==="/done" ? '<!doctype html><title>Done</title><button id="next">完成</button>' :
  `<!doctype html><meta charset="utf-8"><main></main><input id="after">
  <script>
    window.events=[];
    for(const type of ['pointerdown','mousedown','pointerup','mouseup','click','dblclick']){
      window.addEventListener(type,e=>{
        const control=e.composedPath().find(node=>node.localName==='button')||e.target;
        events.push([type,control.id,e.isTrusted,control.closest('article')?.dataset.itemId||""]);
      },true);
    }
  </script>`,{headers:{"Content-Type":"text/html; charset=utf-8"}})});
const {label:tab}=await web("open",server.url.href,"--snapshot");
const run=(...args)=>web(...args,"--tab",tab);
const read=async expr=>(await run("eval",expr)).result;
const setup=(phase,edit)=>`(()=>{
  document.activeElement?.blur();events.length=0;after.value="";window.hits=[];
  document.querySelector("main").innerHTML='<article data-item-id="old" id="row"><span>项目</span><button id="save" style="width:100px;height:42px"><span id="icon">保存</span></button></article>';
  save.onclick=()=>hits.push(row.dataset.itemId);
  save.addEventListener("${phase}",()=>{${edit}},{once:true});return true;
})()`;
const click={click:"#save",within:"item=项目",native:true,noWait:true};
const audit=async()=>read("[events,hits,after.value]");
const later={fill:"#after",value:"later"};
try {
  await read(`(()=>{
    document.querySelector("main").innerHTML='<article id="row" data-item-id="old"><input id="field"></article>';
    field.onfocus=()=>field.blur();
    return true;
  })()`);
  const transient=await run("click","#field","--focus-only","--no-wait");
  assert.ok(transient.focusOnly && transient.focusReceived && !transient.focused && !transient.native);
  assert.deepEqual(await read("events"),[]);
  await read("(field.onfocus=null,true)");
  const focused=await run("click","#field","--focus-only");
  assert.ok(focused.focused && focused.focusReceived);
  assert.equal((await run("click","#field","--focus-only")).focusReceived,false);
  for(const handler of ['after.focus()','row.dataset.itemId="new"']) {
    await read(`(document.activeElement.blur(),field.onfocus=()=>{${handler}},true)`);
    const status=await webResult("batch",JSON.stringify([
      {click:"#field",focusOnly:true,noWait:true,optional:true,retries:2},later,
    ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
    assert.equal(status.ok,false);
    assert.equal(status.steps.length,1);
    assert.deepEqual(await read("[events,after.value]"),[[],""]);
  }
  console.log("PASS focus without mouse, immediate blur, redirection and record recycling");
  // A reused selector already points to the new record before dispatch.
  // Request the specific record observed in the previous snapshot.
  await read(setup("none",""));
  const ref=(await run("snapshot")).tree.match(/@e\d+(?=[^\n]*保存)/)?.[0];
  assert.ok(ref);
  await read('(row.dataset.itemId="new",true)');
  const recycled=await webResult("batch",JSON.stringify([{click:ref,native:true,noWait:true},later]),
    "--tab",tab,"--no-error-snapshot");
  assert.equal(recycled.ok,false);
  assert.equal(recycled.steps.length,1);
  assert.deepEqual(await audit(),[[],[],""]);
  console.log("PASS stale snapshot blocked before native dispatch");
  for(const [phase,edit] of [
    ...["pointerdown","mousedown","pointerup","mouseup","click"].map(p=>[p,'row.dataset.itemId="new"']),
    ["pointerdown",'save.replaceWith(save.cloneNode(true))'],
    ["pointerup",'save.firstChild.textContent="删除"'],
    ["mousedown",'row.querySelector("span").textContent="其他"'],
    ["pointerdown",'history.pushState({},"","#other")'],
    ["mouseup",'save.style.transform="translateX(260px)"'],
    ["pointerdown",'row.dataset.itemId="new";const end=performance.now()+410;while(performance.now()<end){}'],
    ["mousedown",'row.dataset.itemId="new";const end=performance.now()+710;while(performance.now()<end){}'],
  ]) {
    const double=phase==="click";
    const result=await webResult("batch",JSON.stringify([
      {eval:setup(phase,edit)},{...click,double,optional:true,retries:2},later,
    ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
    const [events,hits,after]=await audit();
    assert.equal(result.ok,false,JSON.stringify({phase,edit,result,events}));
    assert.equal(result.steps.length,2);
    assert.equal(after,"");
    assert.deepEqual(hits,double?["old"]:[],JSON.stringify({phase,edit,events,hits}));
    assert.ok(!events.some(e=>e[3]==="new" || e[0]==="dblclick"));
    assert.equal(events.filter(e=>e[0]==="pointerdown").length,1);
    assert.equal(events.filter(e=>e[0]==="click").length,double?1:0);
    console.log("PASS interrupted",phase,edit,result.steps[1].error);
  }
  await read(setup("pointerdown",'const end=performance.now()+710;while(performance.now()<end){}'));
  const slow=await run("click","#save","--native","--no-wait");
  assert.equal(slow.nativeVerified,true);
  assert.deepEqual((await audit())[1],["old"]);
  console.log("PASS slow handler keeps exactly one verified click");
  // Simulate a lost pointerdown at the observer boundary. Subsequent real
  // AppKit events must never be accepted in isolation or cause a retry.
  await read(`(()=>{
    window.savedGuard=window.__wiseProbe.guardClick;
    window.__wiseProbe.guardClick=fn=>savedGuard(e=>{if(e.type!=="pointerdown")fn(e)});
    return true;
  })()`);
  const incomplete=await webResult("batch",JSON.stringify([
    {eval:setup("none","")},{...click,retries:2,optional:true},later,
  ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
  await read('(window.__wiseProbe.guardClick=savedGuard,true)');
  assert.equal(incomplete.ok,false);
  assert.equal(incomplete.steps.length,2);
  assert.deepEqual(await audit(),[[["pointerdown","save",true,"old"]],[],""]);
  console.log("PASS incomplete event sequence stops without replay");
  for(const double of [false,true]) {
    await read(setup("none",""));
    const status=await run("click","#icon","--native","--no-wait",...(double?["--double"]:[]));
    assert.ok(status.native && status.nativeVerified && !("nativeReceipt" in status));
    const [events,hits]=await audit();
    const cycle=["pointerdown","mousedown","pointerup","mouseup","click"];
    assert.deepEqual(events.map(e=>e[0]),double?[...cycle,...cycle,"dblclick"]:cycle);
    assert.ok(events.every(([,id,trusted,key])=>trusted && id==="save" && key==="old"));
    assert.deepEqual(hits,double?["old","old"]:["old"]);
    console.log("PASS trusted",double?"double":"single","via promoted icon");
  }
  await read(`(()=>{
    document.querySelector("main").innerHTML='<input type="checkbox" id="toggle">' +
      '<button id="busy">更新</button><form><button type="button" id="formAction">预览</button></form>';
    busy.onclick=()=>{busy.dataset.count="2";busy.setAttribute("aria-busy","true")};
    formAction.onclick=()=>formAction.dataset.count="2";
    return true;
  })()`);
  for(const checked of [true,false]) {
    const toggle=await run("click","#toggle","--native");
    assert.ok(toggle.nativeVerified && toggle.localChange);
    assert.equal(await read("toggle.checked"),checked);
  }
  for(const id of ["busy","formAction"]) {
    const res=await run("click","#"+id,"--native");
    assert.ok(res.nativeVerified && !res.localChange);
    assert.equal(await read(id+".dataset.count"),"2");
  }
  console.log("PASS native checkbox fast path excludes busy controls and forms");
  await read(`(()=>{
    document.querySelector("main").innerHTML='<input id="editor"><button id="increment">+</button>';
    editor.value="0";
    increment.onmousedown=e=>{e.preventDefault();editor.focus();editor.value=Number(editor.value)+1};
    events.length=0;
    editor.focus();
    return true;
  })()`);
  const edits=await run("batch",JSON.stringify(Array.from({length:40},
    ()=>({click:"#increment",native:true,noWait:true}))));
  assert.ok(edits.steps.length===40 && edits.steps.every(s=>s.data.nativeVerified && !("waitDown" in s.data)));
  assert.deepEqual(await read('[editor.value,events.map(e=>e[0])]'),
    ["40",Array(40).fill(["pointerdown","mousedown","pointerup","mouseup","click"]).flat()]);
  console.log("PASS 40 ordered clicks with an active text editor");
  await read(setup("none",""));
  await read('(save.dataset.count="0",save.onclick=()=>save.dataset.count=Number(save.dataset.count)+1,true)');
  const s=webStream();
  try {
    for(const noWait of [true,false]) {
      const ms=[];
      for(let i=-5;i<100;i++) {
        const t=performance.now();
        const r=await s.call("click",{tab,target:"#save",native:true,noWait});
        if(i>=0) ms.push(performance.now()-t);
        assert.ok(r.nativeVerified && !("nativeReceipt" in r));
        if(!noWait) assert.equal(r.localChange,true);
      }
      const recorded=(await s.call("eval",{tab,script:'[Number(save.dataset.count),events.splice(0)]'})).result;
      assert.equal(recorded[0],noWait?105:210);
      assert.equal(recorded[1].length,525);
      assert.ok(recorded[1].every(([type,id,trusted],i)=>trusted && id==="save" &&
        type===["pointerdown","mousedown","pointerup","mouseup","click"][i%5]));
      ms.sort((a,b)=>a-b);
      console.log("PASS rapid",JSON.stringify({noWait,n:ms.length,p50:ms[49],p95:ms[94]}));
    }
  } catch (err) {
    await s.close(1).catch(()=>{});
    throw err;
  }
  await s.close();
  await read(`(()=>{
    window.actual=[];
    document.querySelector('main').innerHTML='<div id="mount"></div><iframe id="frame" style="transform-origin:top left;transform:scale(.8)"></iframe>';
    const shadow=mount.attachShadow({mode:"open"});
    shadow.innerHTML='<button id="shadowButton">保存</button>';
    frame.contentDocument.body.innerHTML='<button id="frameButton">保存</button>';
    shadow.firstChild.onclick=e=>actual.push(["shadow",e.isTrusted]);
    frame.contentDocument.querySelector("button").onclick=e=>actual.push(["frame",e.isTrusted]);
    return true;
  })()`);
  for (const target of ["#shadowButton","#frameButton"]) {
    assert.equal((await run("click",target,"--native","--no-wait")).nativeVerified,true);
  }
  assert.deepEqual(await read("actual"),[["shadow",true],["frame",true]]);
  console.log("PASS shadow DOM and scaled same-origin frame");
  await read(`(document.querySelector("main").innerHTML='<a id="dest" href="/done">查看</a>',true)`);
  const nav=await run("click","#dest","--native","--snapshot");
  assert.ok(nav.snapshot.tree.includes("完成"),JSON.stringify(nav));
  console.log("PASS full navigation and destination snapshot");
} finally {
  await run("close");
  server.stop(true);
}
