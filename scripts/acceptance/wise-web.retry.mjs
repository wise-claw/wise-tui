// bun scripts/acceptance/wise-web.retry.mjs in an isolated running Wise workspace.
// Verify the record that actually received input, including after batch fallback.
import assert from "node:assert/strict";
import {cli,web,webResult} from "./wise-web-cli.mjs";

const server=Bun.serve({
  hostname:"127.0.0.1",port:0,
  fetch:()=>new Response('<!doctype html><meta charset="utf-8"><main></main>',{headers:{"Content-Type":"text/html"}}),
});
const before=await web("tabs");
assert.ok(!before.tabs.some(t=>t.active && t.url.startsWith("about:blank")));
const tab=(await web("open",server.url.href,"--snapshot")).label;
assert.ok(tab && !before.tabs.some(t=>t.label===tab));
const failures=[];
function prepare(mode) {
  const main=document.querySelector("main");
  main.innerHTML='<section data-row-key="a"><button id="save">保存</button><input id="field"><select id="pick"><option value="0">无</option></select></section><input id="after">';
  const row=main.firstElementChild;
  window.seen=[];
  for(const name of ["click","pointerdown","input","keydown","mouseover"]) main["on"+name]=e=>{
    if(row.contains(e.target)) seen.push([row.dataset.rowKey,e.type,e.target.id,e.isTrusted]);
  };
  const button=row.querySelector("button");
  if (mode==="moving" || mode==="same-motion") {
    button.animate([{transform:"translateX(80px)"},{transform:"translateX(0)"}],125);
  } else if(mode==="mask") {
    row.insertAdjacentHTML("afterend",'<div id="cover" style="position:fixed;inset:0;z-index:5"></div>');
  } else if(mode==="decorative") {
    button.animate([{transform:"translateX(0px)",opacity:1},{transform:"translateX(0px)",opacity:.9}],
      {duration:200,iterations:Infinity});
    return true;
  } else {
    field.disabled=true;
    button.disabled=true;
  }
  if(mode==="late") {
    button.remove();
    setTimeout(()=>row.append(button),35);
  }
  setTimeout(()=>{
    if(mode==="replace" || mode==="same-replace") button.replaceWith(button.cloneNode(true));
    if(mode==="rename") button.textContent="删除";
    else if (!mode.startsWith("same-")) row.dataset.rowKey="b";
    document.querySelector("#cover")?.remove();
    field.disabled=false;
    row.querySelector("button").disabled=false;
    pick.add(new Option("选项","1"));
  },85);
  return true;
}
try {
  // No record IDs or unique CSS attributes on the rows. Verify both the
  // result and the actual recipient of each event in a focused WebView.
  const byName = {within:"row=张三", also:"杭州"};
  const plainGrid = `(() => {
    const main = document.querySelector("main");
    main.innerHTML = '<table>'+["北京","杭州","杭州湾"].map(city =>
      '<tr><td>张三</td><td>'+city+'</td><td><input placeholder="备注"><button>编辑</button></td></tr>'
    ).join("")+'</table><input id="after">';
    window.edits = [];
    main.onclick = e=>edits.push(e.target.closest("tr").cells[1].textContent);
    window.record = document.querySelectorAll("tr")[1];
    return true;
  })()`;
  const run = (...args)=>web(...args,"--tab",tab);
  await run("eval",plainGrid);
  const choices=["北京","杭州","杭州湾"].map(also=>({within:"row=张三",also}));
  const identified=await run("find","编辑","--role","button","--context");
  assert.deepEqual(identified.matches.map(m=>m.context),choices);
  for (const steps of [
    [{click:"role=button:编辑",within:"row=张三",retries:2}],
    [{click:"role=button:编辑",noWait:true},{fill:"#after",value:"错误"}],
    [{click:"role=button:编辑",optional:true}],
  ]) {
    const result=await webResult("batch",JSON.stringify(steps),"--tab",tab);
    assert.equal(result.steps.length,1);
    assert.deepEqual(result.steps[0].suggestions,choices);
    assert.equal(result.ok,!!steps[0].optional);
  }
  assert.deepEqual((await run("eval","[edits,after.value]")).result,[[],""]);
  for (const format of ["json","text"]) {
    const proc=Bun.spawn([cli,"web","click","role=button:编辑","--tab",tab],{
      env:{...process.env,WISE_WEB_FORMAT:format},stdout:"pipe",stderr:"pipe",
    });
    const output=await new Response(proc.stdout).text();
    assert.notEqual(await proc.exited,0);
    if (format==="json") assert.deepEqual(JSON.parse(output).error.details.suggestions,choices);
    else assert.deepEqual(JSON.parse(output.split("请根据任务核对后选择 ")[1]),choices);
  }
  const request={jsonrpc:"2.0",id:1,method:"tools/call",params:{
    name:"wise_web_click",arguments:{tab,target:"role=button:编辑"},
  }};
  const bridge=Bun.spawn([cli,"web","mcp"],{
    stdin:new Blob([JSON.stringify(request)+"\n"]),stdout:"pipe",stderr:"inherit",
  });
  const reply=await new Response(bridge.stdout).json();
  assert.equal(await bridge.exited,0);
  assert.equal(reply.id,request.id);
  assert.equal(reply.result.isError,true);
  assert.deepEqual(JSON.parse(reply.result.content[0].text.split("请根据任务核对后选择 ")[1]),choices);
  assert.deepEqual((await run("eval","edits")).result,[]);
  console.log("PASS context in find, failed and optional batch steps, CLI and MCP errors");
  const details=await run("inspect","--within",byName.within,"--also",byName.also);
  assert.equal(details.refCount,2);
  assert.match(details.excerpt,/杭州/);
  assert.doesNotMatch(details.excerpt,/北京|杭州湾/);
  await run("click","role=button:编辑","--within",byName.within,"--also",byName.also);
  assert.deepEqual((await run("eval","edits")).result,["杭州"]);
  console.log("PASS inspect and click disambiguate two visible row labels");
  const args=["--target","placeholder=备注","--within",byName.within,"--also",byName.also];
  await run("paste"," 已检查 ",...args);
  await run("press","Backspace",...args);
  assert.deepEqual((await run("eval",'Array.from(document.querySelectorAll("input"),e=>e.value)')).result,
    [""," 已检查","",""]);
  console.log("PASS scoped paste and keyboard edit the same field");
  for (const phase of ["paste","keydown"]) {
    const step=phase==="paste"?{paste:"覆盖"}:{press:"Backspace"};
    const result=await webResult("batch",JSON.stringify([
      {eval:`(() => {
        ${plainGrid};
        const editor=record.querySelector("input");
        editor.value="abc";editor.setSelectionRange(3,3);
        editor.addEventListener("${phase}",()=>record.cells[1].textContent="福州");
        return true;
      })()`},
      {...step,...byName,target:"placeholder=备注",optional:true,retries:1},
      {fill:"#after",value:"继续"},
    ]),"--tab",tab,"--continue-on-error");
    assert.equal(result.ok,false);
    assert.equal(result.steps.length,2);
    assert.deepEqual((await run("eval",'Array.from(document.querySelectorAll("input"),e=>e.value)')).result,
      ["","abc","",""]);
    console.log("PASS scoped",phase,"stops when the second label changes");
  }
  for(const phase of ["focus","beforeinput","pointerdown","disabled","late","ready"]) {
    const input=phase==="focus" || phase==="beforeinput";
    const step=input?{fill:"placeholder=备注",value:"写入"}:{click:"role=button:编辑"};
    const setup=`(() => {
      ${plainGrid};
      const change = () => record.cells[1].textContent="南京";
      const button=record.querySelector("button");
      if("${phase}"==="late")button.remove();
      if (["late","disabled","ready"].includes("${phase}")) {
        button.disabled=true;
        setTimeout(()=>{
          if("${phase}"!=="ready")change();
          if(!button.isConnected)record.cells[2].append(button);
          button.disabled=false;
        },80);
      } else record.addEventListener("${phase}",change,true);
      return true;
    })()`;
    const result=await webResult("batch",JSON.stringify([
      {eval:setup},{...step,...byName,optional:true,waitMs:420,retries:1},{fill:"#after",value:"继续"},
    ]),"--tab",tab,"--continue-on-error");
    const state=(await run("eval",'[edits,...Array.from(document.querySelectorAll("input"),e=>e.value)]')).result;
    const ok=phase==="ready";
    assert.equal(result.ok,ok,JSON.stringify(result));
    assert.equal(result.steps.length,ok?3:2);
    assert.deepEqual(state,[ok?["杭州"]:[],"","","",ok?"继续":""]);
    console.log("PASS visible label",phase,JSON.stringify(state));
  }
  // Every customer and every branch repeats. Move each clicked row to
  // the top and validate what the page received after all the reorders.
  await run("eval",`(() => {
    const main=document.querySelector("main");
    main.innerHTML='<div style="height:240px;overflow:auto"><table>'+
      Array.from({length:2000},(_,i)=>'<tr><td>客户 '+(i%50)+'</td><td>分店 '+Math.floor(i/50)+
        '</td><td><button>编辑</button></td></tr>').join("")+'</table></div>';
    window.gridHits=[];
    main.onclick=e=>{
      const row=e.target.closest("tr");
      gridHits.push([row.cells[0].innerText,row.cells[1].innerText]);
      row.parentElement.prepend(row);
    };
    return true;
  })()`);
  const samples=[], expected=[];
  for(let i=0;i<20;i++){
    const steps=Array.from({length:5},(_,j)=>{
      const n=(1999+997*(i*5+j))%2000;
      const customer="客户 "+(n%50), branch="分店 "+Math.floor(n/50);
      expected.push([customer,branch]);
      return {click:"role=button:编辑",within:"row="+customer,also:branch,noWait:true};
    });
    samples.push((await run("batch",JSON.stringify(steps))).elapsedMs);
  }
  assert.deepEqual((await run("eval","gridHits")).result,expected);
  samples.sort((a,b)=>a-b);
  console.log("PASS 100/100 reordering 2000-row grid, 5 clicks per batch", {p50Ms:samples[9],p95Ms:samples[18]});
  const recovered=await run("find","编辑","--role","button","--context","--limit","6");
  const firstSix=expected.slice(-6).reverse();
  assert.deepEqual(recovered.matches.map(m=>m.context),
    firstSix.map(([customer,branch])=>({within:"row="+customer,also:branch})));
  await run("batch",JSON.stringify(recovered.matches.map(({context})=>({
    click:"role=button:编辑",...context,noWait:true,
  }))));
  assert.deepEqual((await run("eval","gridHits.slice(-6)")).result,firstSix);
  console.log("PASS 6/6 inferred contexts still reach the right rows after further reordering");
  for (const [mode,action,extra={}] of [
    ["moving","click"],["mask","click"],["disabled","click"],["replace","click"],
    ["rename","click"],["late","click"],["disabled","fill"],["disabled","select"],
    ["disabled","press"],["disabled","paste"],["mask","hover"],["disabled","fill",{coalesced:true}],
    ["disabled","click",{waitMs:0,retries:1}],["same-motion","click"],
    ["same-replace","click"],["same-enable","fill"],["same-option","select"],
    ["decorative","click"],
    ...(process.platform==="darwin"?[["moving","click",{native:true}],["same-motion","click",{native:true}]]:[]),
  ]) {
    const operation={
      click:{click:"#save"}, fill:{fill:"#field",value:"写入"},select:{select:"#pick",value:"1"},
      press:{press:"a",target:"#field"},paste:{paste:"写入",target:"#field"},hover:{hover:"#save"},
    }[action];
    const result=await webResult("batch",JSON.stringify([
      {eval:`(${prepare})("${mode}")`},
      extra.coalesced?operation:{...operation,optional:true,waitMs:380,...extra},
      {fill:"#after",value:"继续"},
    ]),"--tab",tab,"--continue-on-error");
    const state=(await web("eval","[seen,field.value,pick.value,after.value]","--tab",tab)).result;
    const [events,text,value,after]=state;
    const positive=mode.startsWith("same-") || mode==="decorative";
    const step=result.steps[1];
    const ok=positive ? result.ok && step.ok && after==="继续" && events.every(e=>e[0]==="a") &&
      (action==="fill" ? text==="写入" : action==="select" ? value==="1" :
        events.filter(e=>e[1]==="click" && (!extra.native || e[3])).length===1)
      : !result.ok && !step.ok && result.steps.length===2 && !events.length && text==="" &&
        value==="0" && after==="" && /记录|目标.*变化/.test(step.error);
    const label=[mode,action,JSON.stringify(extra)].join(" ");
    console.log(ok?"PASS":"FAIL",label,step.elapsedMs,JSON.stringify(state),step.error||"");
    if (!ok) failures.push(label);
  }
  for (const [action,phase] of [
    ["press","focus"],["press","keydown"],["press","beforeinput"],
    ["paste","focus"],["paste","paste"],["paste","beforeinput"],
    ["press","redirect"],["paste","redirect"],["fill","redirect"],["fill","beforeinput"],
    ["fill","focus"],["fill","input"],["fill","change"],
  ]) {
    const setup=`(() => {
      document.querySelector("main").innerHTML='<section data-row-key="a"><input id="field" value="abc"></section><input id="after">';
      window.writes=[];
      field.setSelectionRange(3,3);
      field.oninput=()=>writes.push(field.parentElement.dataset.rowKey);
      if ("${phase}"==="redirect") field.onfocus=()=>after.focus();
      else field.addEventListener("${phase}",()=>field.parentElement.dataset.rowKey="b");
      return true;
    })()`;
    const op=action==="press"?{press:"Backspace"}:action==="fill"?{fill:"#field",value:"写入"}:{paste:"写入"};
    const result=await webResult("batch",JSON.stringify([
      {eval:setup},{...op,target:"#field",optional:true,retries:1},{fill:"#after",value:"继续"},
    ]),"--tab",tab,"--continue-on-error");
    const state=(await web("eval","[field.value,after.value,writes]","--tab",tab)).result;
    const committed=phase==="input" || phase==="change";
    const ok=!result.ok && result.steps.length===2 && !result.steps[1].ok &&
      state[0]===(committed?"写入":"abc") && state[1]==="" &&
      JSON.stringify(state[2])===JSON.stringify(committed?["a"]:[]);
    console.log(ok?"PASS":"FAIL",action,phase,JSON.stringify(state),result.steps[1].error||"");
    if(!ok) failures.push(action+" "+phase);
  }
  for (const mode of ["focus","rekey","normal"]) {
    const setup=`(() => {
      document.querySelector("main").innerHTML='<section data-row-key="a"><div id="editor" contenteditable>原文</div></section><div id="other" contenteditable>其他</div><input id="after">';
      editor.onpaste=()=>{
        if ("${mode}"==="focus") other.focus();
        if ("${mode}"==="rekey") editor.parentElement.dataset.rowKey="b";
      };
      return true;
    })()`;
    const result=await webResult("batch",JSON.stringify([
      {eval:setup},{fill:"#editor",value:"<b>新内容</b>",html:true,optional:true,retries:1},
      {fill:"#after",value:"继续"},
    ]),"--tab",tab,"--continue-on-error");
    const state=(await web("eval","[editor.textContent,other.textContent,after.value]","--tab",tab)).result;
    const normal=mode==="normal";
    const ok=result.ok===normal && result.steps.length===(normal?3:2) &&
      JSON.stringify(state)===JSON.stringify([normal?"新内容":"原文","其他",normal?"继续":""]);
    console.log(ok?"PASS":"FAIL","rich text",mode,JSON.stringify(state),result.steps[1].error||"");
    if(!ok) failures.push("rich text "+mode);
  }
  assert.deepEqual(failures,[]);
} finally {
  await web("close","--tab",tab);
  server.stop(true);
}
