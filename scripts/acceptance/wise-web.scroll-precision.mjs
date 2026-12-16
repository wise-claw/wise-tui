// bun scripts/acceptance/wise-web.scroll-precision.mjs against a visible, isolated Wise workspace.
// Check the page's last scroll event and both offsets before a dependent action runs.
import assert from "node:assert/strict";
import { web, webResult, webStream } from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length, 0);
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: () => new Response('<!doctype html><body style="margin:0"><main></main></body>', {
    headers: { "Content-Type": "text/html" },
  }),
});
const { label: tab } = await web("open", server.url.href, "--snapshot");
const read = async script => (await web("eval", script, "--tab", tab)).result;
const setup = (root, zoom, edit = "") => `(() => {
  document.documentElement.style.zoom = ${root ? zoom : 1};
  document.querySelector('main').innerHTML =
    '<div id="panel" style="width:250px;height:110px;overflow:auto;zoom:${root ? 1 : zoom}">' +
    '<div style="width:1800px;height:1800px"></div></div>' +
    '${root ? '<div style="width:8000px;height:8000px"></div>' : ''}';
  const pane = window.pane = ${root ? "document.scrollingElement" : "document.querySelector('#panel')"};
  pane.scrollTo({left:381, top:411, behavior:"instant"});
  const start = [pane.scrollLeft, pane.scrollTop];
  window.events = [];
  window.followup = 0;
  document.onscroll = null;
  ${root ? "document" : "pane"}.onscroll = () => {
    if (!pane.isConnected || (pane.scrollLeft===start[0] && pane.scrollTop===start[1])) return;
    events.push([pane.scrollLeft,pane.scrollTop,performance.now()]);
  };
  ${edit}
  return start;
})()`;
const state = "[pane.scrollLeft,pane.scrollTop,events,followup]";
const scroll = { action:"scroll", container:"#panel", direction:"down", amount:219, smooth:true, timeoutMs:560 };
const stream = webStream();
try {
  assert.ok(await read('!document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches'));
  for (const root of [false,true]) {
    for (const smooth of [false,true]) {
      const times = [];
      let maxError = 0;
      for (const zoom of [.4,.55,.67,.8,.95,1,1.25,1.5,2]) {
        for (const direction of ["down","right","up","left"]) {
          const axis = Number(direction==="down" || direction==="up");
          const sign = direction==="down" || direction==="right" ? 1 : -1;
          const result = await stream.call("batch", {tab,steps:[
            {eval:setup(root,zoom)},
            {...scroll,container:root ? undefined : "#panel",direction,smooth},
            {eval:state},
          ]});
          const context = JSON.stringify({root,smooth,zoom,direction,result});
          assert.ok(result.ok,context);
          const [before,step,after] = result.steps;
          const initial = before.data.result, actual = after.data.result;
          const error = Math.abs(actual[axis]-initial[axis]-sign*scroll.amount);
          assert.ok(error <= (root ? 0 : 1), context);
          assert.equal(actual[1-axis],initial[1-axis],context);
          assert.deepEqual([step.data.scrollX,step.data.scrollY],actual.slice(0,2).map(Math.round),context);
          if (smooth) {
            const events = actual[2];
            assert.ok(events.length>1,context);
            assert.deepEqual(events.at(-1).slice(0,2),actual.slice(0,2),context);
            for (let i=1;i<events.length;i++) {
              assert.ok((events[i][axis]-events[i-1][axis])*sign>0,context);
              assert.equal(events[i][1-axis],initial[1-axis],context);
            }
          }
          maxError = Math.max(error,maxError);
          times.push(step.elapsedMs);
        }
      }
      times.sort((a,b)=>a-b);
      console.log("PASS offsets",JSON.stringify({root,smooth,n:times.length,maxError,
        p50:times[Math.ceil(times.length*.5)-1],p95:times[Math.ceil(times.length*.95)-1]}));
    }
  }

  // At 85% an intermediate rounded sample used to reach 138 and reverse
  // to 137. Vary the starting phase relative to the next display frame.
  for (let i=0;i<12;i++) {
    await Bun.sleep(i);
    const result = await stream.call("batch",{tab,steps:[
      {eval:setup(false,.85,"pane.scrollTop=0;start[1]=pane.scrollTop;")},
      {...scroll,amount:137},{eval:state},
    ]});
    assert.ok(result.ok,JSON.stringify(result));
    const [,y,events] = result.steps[2].data.result;
    assert.ok(Math.abs(y-137)<=1 && events.length>1,JSON.stringify({y,events}));
    assert.ok(events.every((e,j)=>e[1]<=y && (!j || e[1]>events[j-1][1])),JSON.stringify(events));
    assert.equal(events.at(-1)[1],y);
  }
  console.log("PASS 12 monotonic strokes at 85% zoom");

  // Cancellation must be terminal even for an optional step with retries.
  for (const [name,edit,expected] of [
    // The initial scrollTo may still have a pending event between CLI steps.
    ["page jump","pane.onscroll=()=>{if(pane.scrollTop===start[1])return;pane.onscroll=null;pane.scrollTop=111}",111],
    ["near miss","pane.onscroll=()=>{if(pane.scrollTop===start[1])return;pane.onscroll=null;pane.scrollTop=628}",628],
    ["change zoom","pane.onscroll=()=>{if(pane.scrollTop===start[1])return;pane.onscroll=null;pane.style.zoom=.65}"],
    ["last event","pane.onscroll=()=>{if(pane.scrollTop===630)pane.scrollTop=111}",111],
    ["custom timeout",`
      const original=pane.scrollTo.bind(pane);
      window.calls=0;
      pane.scrollTo=options=>{
        if(options.behavior!=="smooth") return original(options);
        calls++;
        pane.scrollTop=123;
      };`,123],
  ]) {
    const result = await webResult("batch",JSON.stringify([
      {eval:setup(false,1,edit)}, {...scroll,optional:true,retries:2}, {eval:"++followup"},
    ]),"--tab",tab,"--continue-on-error","--no-error-snapshot");
    assert.equal(result.ok,false,JSON.stringify({name,result}));
    assert.equal(result.steps.length,2);
    assert.equal(result.steps[1].ok,false);
    const actual = await read(state);
    assert.equal(actual[3],0);
    if (expected!==undefined) assert.equal(actual[1],expected,name);
    if (name==="custom timeout") {
      assert.equal(await read("window.calls"),1);
      assert.match(result.steps[1].error,/限定时间/);
    }
    await Bun.sleep(240);
    assert.deepEqual(await read("[pane.scrollLeft,pane.scrollTop,followup]"),[actual[0],actual[1],0]);
    console.log("PASS stopped",name,result.steps[1].elapsedMs,result.steps[1].error);
  }
  // The page blocks after receiving the first movement. Check the actual
  // events after recovery, including the last one before the next command.
  for (const stall of [85,160]) {
    const result = await webResult("batch",JSON.stringify([
      {eval:setup(false,1,`
        pane.addEventListener("scroll",()=>{
          if(events.length!==1)return;
          const end=performance.now()+${stall};
          while(performance.now()<end){}
        });
      `)},
      {...scroll,amount:600},{eval:state},
    ]),"--tab",tab);
    assert.ok(result.ok,JSON.stringify(result));
    const [x,y,events] = result.steps[2].data.result;
    assert.deepEqual([x,y],[381,1011]);
    assert.equal(events.at(-1)[1],y);
    const deltas = events.map((e,i)=>e[1]-(i ? events[i-1][1] : 411));
    assert.ok(deltas.every(d=>d>0 && d<=200),JSON.stringify({stall,events}));
    console.log("PASS blocked frame",stall,"largest jump",Math.max(...deltas));
  }
} finally {
  await stream.close().catch(()=>{});
  await web("close","--tab",tab);
  server.stop(true);
}
