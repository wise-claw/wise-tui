// bun scripts/acceptance/wise-web.motion.mjs [--zoom-sweep | --zoom-wide] against a running, isolated Wise workspace.
import assert from "node:assert/strict";
import { cli, web, webResult } from "./wise-web-cli.mjs";

const started = Promise.withResolvers();
const server = Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch(request) {
    if (new URL(request.url).pathname === "/started") {
      started.resolve();
      return new Response("ok");
    }
    return new Response('<!doctype html><meta charset="utf-8"><title>Motion</title><main></main>',
      {headers:{"Content-Type":"text/html; charset=utf-8"}});
  },
});
const before = await web("tabs");
assert.ok(!before.tabs.some(t=>t.active && t.url.startsWith("about:blank")));
const tab = (await web("open",server.url.href,"--snapshot")).label;
assert.ok(tab && !before.tabs.some(t=>t.label===tab));
const command = (...args)=>web(...args,"--tab",tab);
const failures = [];
try {
  const animated = (await command("eval",'!document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches')).result;
  assert.ok(animated,"Run in a visible Wise tab with motion enabled");
  // Mouse-driven widgets commit the last movement, not the mouseup
  // coordinates. Queue a competing movement between the last sample and
  // release, as can happen while the host checks for cancellation.
  const releaseCycles=process.argv.includes("--stress-release")?24:1;
  for (let cycle=0;cycle<releaseCycles;cycle++) for (const steps of [undefined,6]) {
    const setup=`(() => {
      window.releaseListeners?.abort();
      document.querySelector("main").innerHTML='<button id="handle" style="width:60px">拖动</button>';
      const listeners=window.releaseListeners=new AbortController(), options={signal:listeners.signal};
      let x, pressed=false;
      window.dragLog={down:0,up:0,moves:0};
      handle.onmousedown=()=>{pressed=true;dragLog.down++};
      document.addEventListener("mousemove",e=>{
        if (!pressed || e.isTrusted) return;
        x=e.clientX;
        if (e.buttons) {
          dragLog.moves++;
          queueMicrotask(()=>document.dispatchEvent(new MouseEvent("mousemove",{clientX:1})));
        }
      },options);
      document.addEventListener("mouseup",e=>{
        if (!pressed || e.isTrusted) return;
        dragLog.up++;dragLog.last=x;dragLog.released=e.clientX;
        pressed=false;listeners.abort();
      },options);
      return true;
    })()`;
    const result=await webResult("batch",JSON.stringify([{eval:setup},
      {drag:"#handle",mode:"pointer",dx:120,dy:0,steps,durationMs:90},{eval:"window.dragLog"}]),"--tab",tab);
    const log=result.steps[2]?.data?.result;
    console.log("pointer release",steps || "adaptive",JSON.stringify(log));
    if (!result.ok || !log || log.down!==1 || log.up!==1 || log.last!==log.released ||
        log.released<120 || log.moves!==result.steps[1].data.steps || (steps && log.moves!==steps)) {
      console.error("FAIL pointer release",cycle,JSON.stringify(result.steps.map(({action,ok,error,elapsedMs})=>({action,ok,error,elapsedMs}))));
      failures.push("pointer release "+(steps || "adaptive"));
    }
  }
  for (const [name,mutation,opts,goal] of [
    ["shrink",'item.style.height="360px"',{},"edge"],
    ["resize",'box.style.height="500px"',{},"edge"],
    ["shrink-x",'item.style.width="550px"',{direction:"right"},"edge"],
    ["recycle",'item.dataset.rowKey="other"',{target:"#end",optional:true,retries:2},null],
    ["detach",'item.remove()',{target:"#end"},null],
    ["hide",'box.style.display="none"',{target:"#end"},null],
    ["shift",'item.style.height="1100px"',{target:"#end"},"visible"],
    ["route",'history.pushState({},"","/other")',{optional:true,retries:1},null],
    ["normal","",{},600],
    ["zoom","",{amount:301},301],
    ["zoom-small","",{amount:219},219],
    ["zoom-replaced","box.scrollTop=111",{optional:true,retries:2},null],
    ["zoom-x","",{direction:"right",amount:320},320],
  ]) {
    const setup = `(() => {
      history.replaceState({},"","/");
      document.querySelector("main").innerHTML =
        '<div id="box" style="width:300px;height:120px;overflow:auto;overflow-anchor:none;zoom:${name==="zoom-replaced" ? 2 : name==="zoom" ? 0.8 : name==="zoom-small" ? 0.4 : name==="zoom-x" ? 1.25 : 1}">' +
        '<div id="item" style="height:900px;width:960px;position:relative" data-row-key="origin">' +
        '<button id="end" style="position:absolute;bottom:10px">记录</button></div></div>';
      const box=document.querySelector("#box"),item=document.querySelector("#item");
      window.trace=[];window.mutated=false;window.after=0;
      box.addEventListener("scroll",()=>{
        if (!box.isConnected) return;
        trace.push([Math.round(performance.now()),box.scrollTop,box.scrollLeft]);
        if(!mutated){mutated=true;${mutation}}
      });
      return true;
    })()`;
    const steps=[{eval:setup},{action:"scroll",smooth:true,timeoutMs:800,container:"#box",direction:"down",
      amount:600,...opts},{eval:"++window.after"}];
    const result=await webResult("batch",JSON.stringify(steps),"--tab",tab);
    const step=result.steps[1];
    const state=(await command("eval",`(() => {
      const box=document.querySelector("#box"),el=document.querySelector("#end");
      const b=box.getBoundingClientRect(),e=el?.getBoundingClientRect();
      return {pos:box.${opts.direction==="right"?"scrollLeft":"scrollTop"},visible:!!e&&e.width>0&&e.top>=b.top&&e.bottom<=b.bottom,
        extent:[box.scrollWidth-box.clientWidth,box.scrollHeight-box.clientHeight],
        after,mutated,frames:trace.length,record:document.querySelector("#item")?.dataset.rowKey};
    })()`)).result;
    await Bun.sleep(235);
    const final=(await command("eval",'[box.scrollLeft,box.scrollTop,trace.length]')).result;
    const expected = goal==="edge" ? state.extent[opts.direction==="right"?0:1] : goal;
    const ok = state.mutated && (goal===null ? !step.ok && !state.after : step.ok && state.after===1 &&
      (goal==="visible" ? state.visible : Math.abs(state.pos-expected)<=1)) &&
      (name!=="zoom-replaced" || state.pos===111) &&
      state.pos===final[opts.direction==="right"?0:1] &&
      (goal!=="edge" || final[2]<=state.frames+1);
    if(!ok)failures.push(name);
    console.log(ok?"PASS":"FAIL",name,step.elapsedMs,JSON.stringify(state),JSON.stringify(final),step.error||"");
    if (!ok) console.log("trace", JSON.stringify((await command("eval","trace")).result));
  }
  const wide=process.argv.includes("--zoom-wide");
  if (wide || process.argv.includes("--zoom-sweep")) {
    const errors=[],elapsed=[],gaps=[],frameGaps=[];
    const zooms=wide?[.4,.45,.5,.55,.6,.65,.67,.7,.75,.8,.85,.9,.95,1,1.05,1.2,1.25,1.5,1.75,2]:[.4,.5,.6,.67,.75,.8,1,1.25,1.5,2];
    const amounts=wide?[219,317,303,451,569,137,242,369,513,657]:[219,317,303,451,569];
    for (const zoom of zooms) {
      for (const amount of amounts) {
        const result=await webResult("batch",JSON.stringify([
          {eval:`(() => {
            box.style.zoom=${zoom};
            box.scrollTo({left:173,top:0,behavior:"instant"});
            const left=box.scrollLeft, frames=[];
            trace.length=0;
            let id=requestAnimationFrame(sample);
            function sample(t) { frames.push(t); id=requestAnimationFrame(sample); }
            window.endSample=()=>{cancelAnimationFrame(id);return [box.scrollTop,trace,frames,left,box.scrollLeft]};
            return true;
          })()`},
          {action:"scroll",container:"#box",direction:"down",smooth:true,timeoutMs:560,amount},
          {eval:"endSample()"},
        ]),"--tab",tab);
        if (!result.ok) {
          const state=(await command("eval","[endSample(),box.currentCSSZoom,document.visibilityState]")).result;
          failures.push("zoom "+zoom+" amount "+amount);
          console.log("FAIL zoom",zoom,amount,JSON.stringify(state),result.steps.at(-1).error);
          continue;
        }
        const [actual,events,frames,left,finalLeft]=result.steps[2].data.result;
        assert.equal(finalLeft,left,JSON.stringify({zoom,amount,left,finalLeft}));
        assert.ok(frames.length>1,JSON.stringify({zoom,amount,frames}));
        for(let i=1;i<frames.length;i++) frameGaps.push(frames[i]-frames[i-1]);
        const stroke=events.filter(([,y])=>y>0);
        elapsed.push(result.steps[1].elapsedMs);
        for (let i=1;i<stroke.length;i++) {
          assert.ok(stroke[i][1]>=stroke[i-1][1],JSON.stringify({zoom,amount,events}));
          gaps.push(stroke[i][0]-stroke[i-1][0]);
        }
        assert.equal(result.steps[1].data.scrollY,Math.round(actual));
        if (Math.abs(actual-amount)>1) {
          failures.push("zoom drift "+zoom+" amount "+amount);
          console.log("FAIL drift",zoom,amount,actual);
        }
        errors.push(Math.abs(actual-amount));
      }
    }
    const p95=values=>values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1];
    console.log(errors.length===zooms.length*amounts.length?"PASS":"FAIL","zoom sweep",errors.length,"max error",Math.max(...errors),
      "p95 action ms",p95(elapsed),"p95 scroll event gap ms",p95(gaps),
      "p95 animation frame gap ms",p95(frameGaps).toFixed(2));
  }
  await command("eval",`(() => {
    document.querySelector("main").innerHTML =
      '<div id="outerPane" style="height:150px;overflow:auto"><div style="height:500px"></div>' +
      '<div id="innerPane" style="height:100px;overflow:auto"><div style="height:800px"></div>' +
      '<button id="deep" style="display:block">嵌套记录</button></div></div>';
    return true;
  })()`);
  const nested=await command("scroll","#deep","--smooth","--snapshot");
  assert.ok(nested.snapshot.tree.includes("嵌套记录"));
  assert.ok((await command("eval",`[innerPane,outerPane].every(box=>{
    const rect=box.getBoundingClientRect(),button=deep.getBoundingClientRect();
    return box.scrollTop>0 && button.top>=rect.top && button.bottom<=rect.bottom;
  })`)).result);
  console.log("PASS nested scroll and snapshot");
  await command("eval",`(() => {
    document.querySelector('main').innerHTML = ['first','second'].map(id =>
      '<section id="'+id+'"><div class="pane" style="height:100px;overflow:auto">' +
      '<div style="height:820px"></div><button>查看</button></div></section>').join('');
    return true;
  })()`);
  await command("scroll","role=button:查看","--within","#second","--strict","--smooth");
  const positions = () => command("eval",'Array.from(document.querySelectorAll(".pane"),e=>e.scrollTop)').then(v=>v.result);
  const [a,b] = await positions();
  assert.ok(a===0 && b>=720,JSON.stringify([a,b]));
  await command("scroll","down","120","--container",".pane","--within=#first","--smooth");
  assert.deepEqual(await positions(),[120,b]);
  console.log("PASS scoped target and container via CLI");
  // Replay the captured listener, since dispatchEvent cannot set isTrusted.
  const inputs=await command("eval",`(() => {
    const api=window.__wiseAuto, original=document.addEventListener, listeners=new Map();
    const types=['wheel','keydown','touchstart','pointerdown'];
    document.addEventListener=function(type,fn,options) {
      if (types.includes(type)) listeners.set(type,{fn,signal:options?.signal});
      return original.call(this,type,fn,options);
    };
    try {
      return types.map(type=>{
        const receipt=api.scroll({container:'#first .pane',direction:'down',amount:100,smooth:true});
        const {fn,signal}=listeners.get(type);
        fn({type,isTrusted:false,key:'ArrowDown'});
        listeners.get('keydown').fn({type:'keydown',isTrusted:true,key:'Shift'});
        if (!receipt.scrolling || signal.aborted) return false;
        fn({type,isTrusted:true,key:'ArrowDown'});
        return signal.aborted && api.scrollProgress(receipt).stopBatch;
      });
    } finally {
      delete document.addEventListener;
      api.fx.clear();
    }
  })()`);
  assert.deepEqual(inputs.result,[true,true,true,true]);
  console.log("PASS takeover listener replay, modifier and synthetic input");
  // A real CLI takeover must release the tab, stop the compositor and
  // leave the next command in control, including when the action was optional.
  await command("eval",`(() => {
    const el=document.querySelector('#first .pane');
    el.addEventListener('scroll',()=>fetch('/started'),{once:true});
    window.followup=0;
    return true;
  })()`);
  const steps=[{action:"scroll",container:"#first .pane",amount:500,optional:true,smooth:true},
    {eval:"++window.followup"}];
  const proc = Bun.spawn([cli,"web","batch",JSON.stringify(steps),"--tab",tab],{
    env:{...process.env,WISE_WEB_FORMAT:"json"},stdout:"pipe",stderr:"pipe",timeout:5000,
  });
  await Promise.race([started.promise,Bun.sleep(2000).then(()=>{throw new Error('missing scroll event')})]);
  assert.equal((await command("cancel")).cancelled,true);
  const receipt=await new Response(proc.stdout).json();
  await proc.exited;
  assert.ok(receipt.ok===false || receipt.data.ok===false,JSON.stringify(receipt));
  const stopped=await positions();
  await Bun.sleep(280);
  assert.deepEqual(await positions(),stopped);
  assert.ok(stopped[0]>120 && stopped[0]<620,JSON.stringify(stopped));
  assert.equal((await command("eval","window.followup")).result,0);
  console.log("PASS CLI takeover stops optional scroll",stopped[0]);
  assert.deepEqual(failures,[]);
} finally {
  await command("close");
  server.stop(true);
}
