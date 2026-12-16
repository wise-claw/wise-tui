// In a dedicated visible Wise test workspace with HOME and WISE_TEST_DATA_DIR set:
// bun scripts/acceptance/wise-web.cells.mjs [--baseline]
import assert from "node:assert/strict";
import { web, webResult, webStream } from "./wise-web-cli.mjs";

assert.equal(process.env.WISE_TEST_DATA_DIR,process.env.HOME+"/.wise","Use a dedicated test workspace");
assert.equal((await web("tabs")).tabs.length,0);
const server=Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch:()=>new Response('<!doctype html><main></main>',{headers:{"Content-Type":"text/html"}}),
});
const {label:tab}=await web("open",server.url.href,"--snapshot");
const stream=webStream();
const read=async script=>(await stream.call("eval",{tab,script})).result;
const write=script=>read("(() => {"+script+";return true})()");
const batch=steps=>webResult("batch",JSON.stringify(steps),"--tab",tab,"--no-error-snapshot");
const baseline=process.argv.includes("--baseline");
const seek=(index,column)=>({action:"scroll",container:"#grid",index,column});
const click=within=>({action:"click",target:"role=button:编辑",within,noWait:true,waitMs:100});

// A million coordinates, only 120 live cells. Every action looks the same.
// Record the actual DOM occupant when input arrives, independently of the receipt.
function install({variable=false,rtl=false,zoom=1,delay=0,split,plain=false,frozen=false}) {
  document.querySelector("main").innerHTML='<div role="grid" id="grid" aria-rowcount="2000" aria-colcount="500" style="height:210px;width:375px;overflow:auto;border:1px solid"><div id="pool" style="position:relative"></div></div>';
  const box=grid,root=pool, ys=[0],xs=[0];
  box.style.zoom=zoom;
  box.dir=rtl?"rtl":"ltr";
  for(let i=0;i<2000;i++) ys.push(ys[i]+(variable?(i<1000?32:56):44));
  for(let i=0;i<500;i++) xs.push(xs[i]+(variable?(i<250?80:160):120));
  root.style.width=xs.at(-1)+"px";
  root.style.height=ys.at(-1)+"px";
  window.hits=[];
  window.positions=[];
  for(let i=0;i<12;i++) {
    const row=root.appendChild(document.createElement("div"));
    row.style.cssText="position:absolute;width:100%";
    row.setAttribute("role","row");
    for(let j=0;j<10;j++) {
      const cell=row.appendChild(document.createElement("div"));
      cell.setAttribute("role","gridcell");
      cell.style.cssText="position:absolute;height:100%";
      if (!plain) cell.innerHTML="<button>编辑</button>";
      for(const type of ["pointerdown","click"]) (plain?cell:cell.firstChild).addEventListener(type,()=>{
        hits.push([type,Number(row.dataset.rowKey),Number(cell.dataset.col)]);
      });
    }
  }
  const render=axis=>{
    const y=Math.max(0,Math.min(1988,ys.findIndex(v=>v>box.scrollTop)-3));
    const x=Math.max(frozen?1:0,Math.min(490,xs.findIndex(v=>v>Math.abs(box.scrollLeft))-3));
    [...root.children].forEach((row,r)=>{
      const i=y+r;
      if(axis!=="x") {
        row.style.top=ys[i]+"px";
        row.style.height=(ys[i+1]-ys[i])+"px";
        row.setAttribute("aria-rowindex",i+1);
        row.dataset.rowKey=i+1;
      }
      if(axis==="y") return;
      [...row.querySelectorAll('[role="gridcell"]')].forEach((cell,c)=>{
        const j=x+c;
        cell.style.insetInlineStart=xs[j]+"px";
        cell.style.width=(xs[j+1]-xs[j])+"px";
        cell.setAttribute("aria-colindex",j+1);
        cell.dataset.col=j+1;
      });
    });
  };
  render();
  box.onscroll=()=>{
    positions.push([box.scrollLeft,box.scrollTop]);
    if(split) {
      render(split);
      setTimeout(()=>render(split==="x"?"y":"x"),45);
    }
    else if(delay) setTimeout(render,delay);
    else render();
  };
  return !document.hidden;
}
const setup=options=>read("("+install.toString()+")("+JSON.stringify(options)+")");
const expected=(i,j)=>[["pointerdown",i,j],["click",i,j]];
const targets=[[1987,486],[30,19],[780,415],[1515,90],[1,500],[2000,1],[488,212],[1737,269],[1154,111],[999,250],[555,318],[1200,443]];
try {
  for (const variable of [false,true]) {
    assert.ok(await setup({variable}));
    const times=[],writes=[],events=[];
    let correct=0;
    for(const [index,column] of targets) {
      const x=await read("(()=>{positions=[];return grid.scrollLeft})()");
      // Previous primitives get the exact average width and the initial offset.
      const dx=Math.max(0,(column-.5)*120-187)-x;
      const css='[aria-rowindex="'+index+'"] [aria-colindex="'+column+'"]';
      const start=performance.now();
      const result=await batch(baseline?[
        seek(index),
        {action:"scroll",container:"#grid",direction:dx>0?"right":"left",amount:Math.abs(dx)},
        {action:"wait",target:css,timeoutMs:180},click(css),
      ]:[seek(index,column),click("@cell")]);
      times.push(performance.now()-start);
      const observed=await read("[hits.splice(0),positions.length]");
      events.push(observed[1]);
      if (!result.ok) {
        assert.deepEqual(observed[0],[]);
        if (!baseline) assert.fail(JSON.stringify({index,column,result}));
        continue;
      }
      assert.deepEqual(observed[0],expected(index,column));
      correct++;
      if(!baseline) {
        const receipt=result.steps[0].data;
        assert.equal(receipt.rowIndex,index);
        assert.equal(receipt.columnIndex,column);
        assert.match(receipt.cellRef,/^@e\d+$/);
        writes.push(receipt.seekSteps);
      }
    }
    times.sort((a,b)=>a-b);
    console.log(JSON.stringify({baseline,variable,correct,total:targets.length,p50:times[5],max:times.at(-1),writes,events}));
  }
  if(!baseline) {
    for(const split of ["x","y"]) {
      await setup({split,variable:true});
      for(const [i,j] of targets.slice(0,6)) {
        const r=await batch([seek(i,j),click("@cell")]);
        assert.ok(r.ok,JSON.stringify({i,j,split,r}));
        assert.deepEqual(await read("hits.splice(0)"),expected(i,j));
      }
      console.log("PASS split rendering",split,"first");
    }
    for(const rtl of [false,true]) for(const zoom of [.67,1,1.5]) {
      await setup({variable:true,rtl,zoom,delay:zoom===1?25:0});
      const writes=[];
      for(const [index,column] of targets) {
        const result=await batch([seek(index,column),click("@cell")]);
        assert.ok(result.ok,JSON.stringify({rtl,zoom,index,column,result}));
        assert.deepEqual(await read("hits.splice(0)"),expected(index,column));
        writes.push(result.steps[0].data.seekSteps);
      }
      console.log("PASS two axes",JSON.stringify({rtl,zoom,correct:writes.length,maxSteps:Math.max(...writes)}));
    }
    await setup({variable:true});
    await write(`grid.setAttribute("aria-colcount","-1");
      grid.setAttribute("aria-rowcount","-1")`);
    for(const [i,j] of targets.slice(0,6)) {
      const r=await batch([seek(i,j),click("@cell")]);
      assert.ok(r.ok,JSON.stringify({i,j,r}));
      assert.deepEqual(await read("hits.splice(0)"),expected(i,j));
    }
    await setup({frozen:true});
    await write(`for(const row of pool.children) {
      const heading=document.createElement("div");
      heading.setAttribute("role","rowheader");
      heading.setAttribute("aria-colindex","1");
      heading.style.cssText="position:sticky;left:0;z-index:1;width:48px;height:100%;background:white";
      heading.textContent="行号";
      row.appendChild(heading);
    }`);
    for(const [i,j] of [[1800,411],[1800,201],[19,201]]) {
      const r=await batch([seek(i,j),click("@cell")]);
      assert.ok(r.ok,JSON.stringify({i,j,r}));
      assert.deepEqual(await read("hits.splice(0)"),expected(i,j));
    }
    console.log("PASS unknown extents, frozen column, horizontal-only and vertical-only moves");
    await setup({});
    const cell=await web("scroll","--container","#grid","--index=1840","--column","420","--snapshot","--tab",tab);
    assert.equal(cell.columnIndex,420);
    assert.ok(cell.snapshot);
    await web("click","role=button:编辑","--within",cell.cellRef,"--no-wait","--tab",tab);
    assert.deepEqual(await read("hits.splice(0)"),expected(1840,420));
    const stop=async step=>{
      const plan=[{...step,optional:true,retries:2},{action:"eval",script:"hits.push('unexpected')"}];
      const result=await webResult("batch",JSON.stringify(plan),"--tab",tab,"--continue-on-error");
      assert.ok(!result.ok && result.steps.length===1,JSON.stringify(result));
      assert.deepEqual(await read("hits"),[]);
    };
    await write('document.querySelector(\'[aria-rowindex="1840"] [aria-colindex="420"]\').setAttribute("aria-colindex","421")');
    await stop(click(cell.cellRef));
    await stop(seek(400,501));
    await setup({});
    await write('pool.firstChild.lastChild.setAttribute("aria-colindex","1")');
    await stop(seek(1,1));
    await setup({});
    await write('grid.onscroll=()=>{grid.scrollLeft=0}');
    await stop(seek(246,103));
    await setup({});
    await write('grid.onscroll=()=>grid.replaceWith(grid.cloneNode(true))');
    await stop(seek(246,103));
    await setup({plain:true});
    const direct=await batch([{scroll:{container:"#grid",index:800,column:390}},{click:"@cell",noWait:true}]);
    assert.ok(direct.ok,JSON.stringify(direct));
    assert.deepEqual(await read("hits.splice(0)"),expected(800,390));
    await write('document.querySelector(\'[aria-rowindex="800"] [aria-colindex="390"]\').dataset.col=391');
    await stop({action:"click",target:direct.steps[0].data.cellRef,noWait:true});
    const mcp=webStream("mcp");
    try {
      await mcp.send({id:1,jsonrpc:"2.0",method:"tools/call",params:{
        name:"wise_web_scroll",arguments:{tab,container:"#grid",index:1777,column:103},
      }});
      const response=await mcp.receive();
      assert.match(response.result.content[0].text,/cell=1777,103 @e\d+/);
      assert.deepEqual(await read("hits"),[]);
      const position=await read("[grid.scrollTop,grid.scrollLeft]");
      let id=1;
      for (const steps of [
        [seek(48,36),click("@row")],
        [seek(48),click("@cell")],
        [seek(48,36),{wait:1},click("@cell")],
        [seek(48,36),{...click("@cell"),tab}],
      ]) {
        await mcp.send({id:++id,jsonrpc:"2.0",method:"tools/call",params:{
          name:"wise_web_batch",arguments:{tab,steps},
        }});
        const invalid=await mcp.receive();
        assert.equal(invalid.result.isError,true,JSON.stringify(invalid));
        assert.match(invalid.result.content[0].text,/@cell/);
        assert.deepEqual(await read("[grid.scrollTop,grid.scrollLeft]"),position);
        assert.deepEqual(await read("hits"),[]);
      }
    } finally {await mcp.close();}
    console.log("PASS direct cell click, rebound field, MCP cell receipt and preflight rejection");
    console.log("PASS shell snapshot, recycled cell, bounds, duplicate, horizontal interruption and replaced grid");
  }
} finally {
  try {await stream.close();} finally {await web("close","--tab",tab);server.stop(true);}
}
