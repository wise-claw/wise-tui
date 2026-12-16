// bun scripts/acceptance/wise-web.reorder.mjs against an isolated Wise instance.
// Check actual order and independent page-side event counts, including failures
// marked optional with retries and continue-on-error.
import assert from "node:assert/strict";
import { web, webResult } from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length, 0);
const server = Bun.serve({
  hostname:"127.0.0.1", port:0,
  fetch:()=>new Response('<!doctype html><meta charset="utf-8"><main></main>', {
    headers:{"Content-Type":"text/html; charset=utf-8"},
  }),
});
const {label:tab} = await web("open",server.url.href,"--snapshot");
const read = async expr => (await web("eval",expr,"--tab",tab)).result;
const fixture = edit => `(()=>{
  document.querySelector("main").innerHTML='<ol><li id="a" data-item-id="one">甲</li><li id="b">乙</li><li id="c">丙</li></ol><button id="send">保存</button>';
  window.log=[];
  const list=document.querySelector("ol"),[a,b,c]=list.children;
  for(const type of ["mousedown","pointerup","mouseup","pointercancel"])
    list.addEventListener(type,()=>log.push(type),true);
  document.querySelector("#send").onclick=()=>log.push("save:"+list.innerText.replace(/\\s/g,""));
  ${edit}
  return true;
})()`;
const order = () => read('[Array.from(document.querySelectorAll("li"),n=>n.textContent).join(""),log]');
const drag = {drag:"#a",to:"#c",placement:"before",optional:true,retries:2};
const move = async (edit,options={}) => webResult("batch",JSON.stringify([
  {eval:fixture(edit)},{...drag,...options},{click:"#send",noWait:true},
]),"--tab",tab,"--continue-on-error","--no-error-snapshot");

try {
  for (const [name,edit] of [
    ["ignored",""],
    ["wrong side","list.onmouseup=()=>c.after(a)"],
    ["record reused","list.onmouseup=()=>{c.before(a);a.dataset.itemId='two'}"],
    ["same id new text","list.onmouseup=()=>{c.before(a);c.textContent='丁'}"],
    ["replacement","list.onmouseup=()=>{a.remove();c.before(a.cloneNode(true))}"],
    ["delayed wrong order","list.onmouseup=()=>setTimeout(()=>c.after(a),30)"],
    ["rolled back in microtask","list.onmouseup=()=>{c.before(a);queueMicrotask(()=>c.after(a))}"],
    ["release changes route","list.onmouseup=()=>history.pushState({},'',location.pathname+'#route')"],
    ["release changes source","list.onpointerup=()=>{a.dataset.itemId='two'}"],
  ]) {
    const result=await move(edit);
    const [actual,log]=await order();
    assert.equal(result.ok,false,JSON.stringify({name,actual,log,result}));
    assert.equal(result.steps.length,2);
    assert.equal(result.steps[1].ok,false);
    assert.deepEqual(log,name==="release changes source"?["mousedown","pointerup"]:["mousedown","pointerup","mouseup"]);
    console.log("PASS stopped",name,actual,log.join(","),result.steps[1].error);
  }
  for (const [name,edit,options] of [
    ["sync","list.onmouseup=()=>c.before(a)",{}],
    ["microtask","list.onmouseup=()=>queueMicrotask(()=>c.before(a))",{smooth:false}],
    ["delayed","list.onmouseup=()=>setTimeout(()=>c.before(a),65)",{}],
    ["instant delayed","list.onmouseup=()=>setTimeout(()=>c.before(a),35)",{smooth:false}],
    ["horizontal animation",`
      list.style.display="flex";
      for(const item of list.children) item.style.width="100px";
      list.onmouseup=()=>{
        c.before(a);
        a.animate([{transform:"translateX(150px)"},{transform:"translateX(0px)"}],80)
          .finished.then(()=>log.push("settled"));
      }`,{placement:"left"}],
  ]) {
    const result=await move(edit,options);
    assert.ok(result.ok && result.steps[1].data.placementVerified,JSON.stringify(result));
    const motion=options.placement==="left"?["settled"]:[];
    assert.deepEqual(await order(),["乙甲丙",["mousedown","pointerup","mouseup",...motion,"save:乙甲丙"]]);
    console.log("PASS commit",name,result.steps[1].elapsedMs);
  }
  await read(fixture(""));
  const raw=await web("drag","#a","#c","--after","--aim-only","--instant","--tab",tab);
  assert.equal(raw.placementVerified,false);
  assert.deepEqual(await order(),["甲乙丙",["mousedown","pointerup","mouseup"]]);
  console.log("PASS aim-only preserves raw placement");
} finally {
  await web("close","--tab",tab);
  server.stop(true);
}
