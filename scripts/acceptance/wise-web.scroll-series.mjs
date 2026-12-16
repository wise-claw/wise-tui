// bun scripts/acceptance/wise-web.scroll-series.mjs against a visible, isolated Wise workspace.
// Check every receipt, including repeated moves smaller than one painted pixel.
import assert from "node:assert/strict";
import { web, webStream } from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length, 0);
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: () => new Response("<!doctype html><main></main>", {
    headers: { "Content-Type":"text/html" },
  }),
});
const { label:tab } = await web("open", server.url.href, "--snapshot");
const stream = webStream();
const read = async script => (await stream.call("eval", {tab,script})).result;
const batch = async steps => {
  const result = await stream.call("batch", {tab,steps});
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.steps.length, steps.length);
  return result.steps.map(step=>step.data);
};
const install = zoom => read(`(() => {
  document.querySelector("main").innerHTML =
    '<div id="box" style="width:220px;height:140px;zoom:${zoom};overflow:auto" data-row-key="first">' +
    '<div style="width:5000px;height:5000px"></div></div>';
  box.scrollTo({left:381,top:411,behavior:"instant"});
  return [box.scrollLeft,box.scrollTop];
})()`);
const move = (direction,amount,smooth) => ({
  action:"scroll", container:"#box", direction, amount, smooth, timeoutMs:560,
});
try {
  assert.ok(await read('!document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches'));
  for (const smooth of [false,true]) {
    const zooms = smooth ? [.4,.67,.85] : [.4,.45,.5,.55,.6,.65,.67,.7,.75,.8,.85,.9,.95,1,1.25,1.5,2];
    const size = smooth ? 6 : 16;
    let runs=0, count=0, maxError=0;
    for (const zoom of zooms) {
      for (const amount of (smooth ? [1,3] : [1,2,3,7,13,24,47,64])) {
        for (const axis of [0,1]) {
          const origin = await install(zoom);
          const directions = axis ? ["down","up"] : ["right","left"];
          let expected=origin[axis], previous=expected;
          // Keep the reversal across two real CLI calls. Relative WebKit
          // writes can appear correct within one task and drift between calls.
          for (const [index,direction] of directions.entries()) {
            const sign = index ? -1 : 1;
            const steps = await batch(Array.from({length:size},()=>move(direction,amount,smooth)));
            for (const step of steps) {
              expected += sign*amount;
              const actual = [step.scrollX,step.scrollY];
              const error = Math.abs(actual[axis]-expected);
              const detail = JSON.stringify({smooth,zoom,amount,direction,origin,actual,previous,expected});
              assert.ok(error<=1 && (actual[axis]-previous)*sign>=0,detail);
              assert.equal(actual[1-axis],origin[1-axis],detail);
              previous=actual[axis];
              maxError=Math.max(error,maxError);
              count++;
            }
            const observed = await read("[box.scrollLeft,box.scrollTop]");
            assert.equal(observed[axis],previous);
            assert.equal(observed[1-axis],origin[1-axis]);
          }
          assert.equal(previous,origin[axis]);
          runs++;
        }
      }
    }
    console.log("PASS series",JSON.stringify({smooth,runs,count,maxError}));
  }

  // Even a single available step must process its scroll listener before
  // the next action. Longer requests should expose intermediate positions.
  const [x,y] = await install(1);
  await read(`(() => {
    window.positions=[];
    box.onscroll=()=>{ if(box.scrollTop!==${y})positions.push(box.scrollTop); };
    return true;
  })()`);
  for (const amount of [1,3,8,16,32,48,64,96]) {
    await read("(positions=[],true)");
    const [result,last] = await batch([move("down",amount,true),{eval:"[box.scrollLeft,box.scrollTop,positions]"}]);
    const [left,top,events] = last.result;
    assert.deepEqual([left,top],[x,y+amount]);
    assert.equal(result.scrollY,top);
    assert.equal(events.at(-1),top);
    assert.ok(events.length>=Math.min(2,amount) && events.every((p,i)=>p>(events[i-1]??y)));
    const [back] = await batch([move("up",amount,true)]);
    assert.equal(back.scrollY,y);
    console.log("PASS smooth",amount,"events",events.length);
  }
} finally {
  await stream.close().catch(()=>{});
  await web("close","--tab",tab);
  server.stop(true);
}
