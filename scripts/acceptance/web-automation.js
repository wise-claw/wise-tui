// Executed as the body of WKWebView.callAsyncJavaScript after the shipped runtime.
const api = window.__wiseAuto;
const report = [];
const reset = html => {
  document.body.innerHTML = html;
  window.scrollTo(0, 0);
};
function check(name, condition) {
  report.push((condition ? "PASS " : "FAIL ") + name);
}
function measure(name, run, count = 35) {
  const samples = [];
  for (let i = -5; i < count; i++) {
    const start = performance.now();
    // Group operations because WKWebView can quantize performance.now() to 1 ms.
    for (let j = 0; j < 5; j++) {
      const result = run();
      if (!result.ok) throw new Error(name + ": " + JSON.stringify(result));
    }
    if (i >= 0) samples.push((performance.now() - start) / 5);
  }
  samples.sort((a, b) => a - b);
  const percentile = p => samples[Math.ceil(p * count) - 1].toFixed(2);
  report.push(name + " (" + count + ") p50=" + percentile(.5) + "ms p95=" + percentile(.95) + "ms");
}

const noise = '<div><span>ordinary item</span></div>'.repeat(1500);
const fields = Object.fromEntries(Array.from({length: 12}, (_, i) => ["field" + i, "值" + i]));
reset('<button id="save">保存</button>' + Object.keys(fields).map(key =>
  '<input placeholder="' + key + '">').join('') + noise);
measure("3k nodes / text click", () => api.click({target: "text=保存"}));
measure("3k nodes / role click", () => api.click({target: "role=button:保存"}));
const fastButtons = Array.from({length:10}, () => ({action:"click",args:{target:"#save",noWait:true}}));
measure("3k nodes / 10 ready clicks", () => api.runDomBatch({steps:fastButtons}));
measure("3k nodes / fill 12", () => api.fillForm({fields}));
measure("3k nodes / viewport", () => api.snapshot({viewport: true}));
check("all fields filled", [...document.querySelectorAll("input")].every(el => el.value === fields[el.placeholder]));

reset('<button id="save" style="width:180px;height:64px">保存</button><div id="cover" style="position:fixed;inset:0;z-index:10"></div>');
let clicks = 0;
const save = document.querySelector("#save");
save.onclick = () => clicks++;
const blocked = api.click({target: "#save"});
check("overlay prevents dispatch", !blocked.ok && blocked.notFound && blocked.obscuredBy && !clicks);
check("overlay blocks native and hover", !api.click({target: "#save", dryRun: true}).ok && !api.hover({target: "#save"}).ok);
document.querySelector("#cover").style.inset = "0 auto 0 80px";
document.querySelector("#cover").style.width = "40px";
const exposed = api.click({target: "#save"});
check("partial cover hits exposed part", exposed.ok && document.elementFromPoint(exposed.x, exposed.y) === save && clicks === 1);
reset('<button>保存</button>');
const savedRef = api.snapshot().tree.split(" ")[0];
reset('<button>删除</button><button>保存</button>');
check("rerender preserves identity", api.click({target: savedRef}).name === "保存");
reset('<button>保存</button><button>保存</button>');
check("ambiguous stale ref rejected", !api.click({target: savedRef}).ok);
reset('<input id="a" readonly><fieldset disabled><button>确认</button></fieldset>');
check("readonly and disabled fieldset", !api.fill({target:"#a", value:"x"}).ok &&
  !document.querySelector("#a").value && !api.click({target:"button"}).ok);
reset('<button hidden>隐藏</button><input placeholder="姓名"><button type="submit" disabled>提交</button>');
check("hidden target rejected", !api.click({target:"button"}).ok);
check("failed submit reported", !api.fillForm({fields:{"姓名":"张三"}, submit:true}).ok);
reset(noise + noise + '<button>末尾</button>');
check("late role lookup", api.click({target:"role=button:末尾"}).ok);
check("late find", api.find({role:"button", query:"末尾"}).count === 1);
reset('<div style="height:80px;overflow:auto"><div style="height:500px"></div><button>内层</button></div>');
const nested = api.click({target:"text=内层"});
check("overflow container scrolled", nested.ok && document.elementFromPoint(nested.x, nested.y)?.tagName === "BUTTON");
reset('<button id="target">切换</button><input type="checkbox" id="agree">');
const events = [];
const target = document.querySelector("#target");
for (const name of ["mousedown","mouseup","click","dblclick"]) {
  target.addEventListener(name, e => events.push([name,e.detail,e.clientX,e.clientY]));
}
const dbl = api.click({target:"#target",double:true});
check("double click count and coordinates", dbl.ok &&
  events.map(([name, count]) => name + count).join(" ") === "mousedown1 mouseup1 click1 mousedown2 mouseup2 click2 dblclick2" &&
  events.every(([, , x, y]) => Math.abs(x - dbl.x) < 1 && Math.abs(y - dbl.y) < 1));
check("checkbox activation", api.click({target:"#agree"}).ok && document.querySelector("#agree").checked);
reset('<div id="host"></div>');
const shadow = document.querySelector("#host").attachShadow({mode:"open"});
shadow.innerHTML = '<label for="field">别名</label><input id="field"><button id="go">内部</button>';
check("shadow label", api.fill({target:"label=别名", value:"影子"}).ok && shadow.querySelector("input").value === "影子");
check("shadow hit", api.click({target:"role=button:内部"}).ok);
reset('<iframe style="border:12px solid black; transform:scale(1.3); transform-origin:0 0"></iframe>');
const frame = document.querySelector("iframe");
const inner = frame.contentDocument;
inner.body.innerHTML = '<button style="width:90px;height:40px">子页面</button>';
let frameEvent;
inner.querySelector("button").onclick = e => { frameEvent = e; };
const framed = api.click({target:"role=button:子页面"});
check("scaled iframe with border", framed.ok && frameEvent &&
  Math.abs(framed.x - (frame.getBoundingClientRect().left + (12 + frameEvent.clientX) * 1.3)) < 2);
check("inverse frame mapping", api.click({x:framed.x,y:framed.y}).name === "子页面");
document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;z-index:9"></div>');
check("outer overlay blocks iframe", !api.click({target:"role=button:子页面"}).ok);
reset('<input placeholder="first"><input placeholder="second">');
document.querySelector("input").oninput = () => {
  document.querySelector("input:last-child").outerHTML = '<div id="newHost"></div>';
  document.querySelector("#newHost").attachShadow({mode:"open"}).innerHTML = '<input placeholder="second">';
};
const form = api.fillForm({fields:{first:"A",second:"B"}});
check("form handles synchronous rerender", form.ok && document.querySelector("#newHost").shadowRoot.querySelector("input").value === "B");
reset('<button id="same">编辑</button>');
const recycledRef = api.snapshot().tree.split(" ")[0];
document.querySelector("button").textContent = "删除";
check("recycled button rejected", !api.click({target:recycledRef}).ok);
reset('<button id="animate">移动</button>');
const animation = document.querySelector("button").animate([{transform:"translateX(0)"},{transform:"translateX(300px)"}],1000);
check("moving target waits", api.click({target:"#animate"}).notFound === true);
animation.finish();
check("stationary target resumes", api.click({target:"#animate"}).ok);
reset('<button>计数</button><input placeholder="输入">');
let count = 0;
document.querySelector("button").onclick = () => count++;
const batch = api.runDomBatch({steps:[
  {action:"click",args:{target:"button",noWait:true}},
  {action:"fill",args:{target:"input",value:"一次"}},
  {action:"click",args:{target:"#missing",noWait:true}},
  {action:"click",args:{target:"button",noWait:true}},
]});
check("batch stops without replaying clicks", !batch.ok && batch.results.length === 3 &&
  count === 1 && document.querySelector("input").value === "一次");
check("no scroll fallback on missing container", api.scroll({container:"#missing"}).notFound);
{
  reset('<div id="rows" role="grid" aria-rowcount="12" style="height:88px;overflow:auto">' +
    '<div role="row" aria-rowindex="8"><span>订单八</span><button>编辑</button></div>' +
    '<div role="row" aria-rowindex="9"><span>订单九</span><button>编辑</button></div>' +
    '<div style="height:500px"></div></div>');
  const box=document.querySelector("#rows"), row=box.firstChild;
  const request={container:"#rows",index:8};
  for(const bad of [{index:0},{index:"8"},{index:8.5},{index:13},{direction:"down"},
    {target:"button"},{amount:3},{strict:false},{smooth:true},{container:null}]) {
    const r=api.scroll({...request,...bad});
    check("indexed scroll rejects "+JSON.stringify(bad), !r.ok && r.stopBatch && !box.scrollTop);
  }
  const found=api.scroll(request);
  check("visible indexed scroll returns immediately",found.ok && found.rowIndex===8 &&
    found.rowText.includes("订单八") && found.seekSteps===0 && !found.scrolling);
  api.snapshot({interactive:true});
  let hits=0;
  row.lastChild.onclick=()=>hits++;
  const choose=()=>api.click({target:"role=button:编辑",within:found.rowRef});
  check("post snapshot preserves indexed scope",choose().ok && hits===1);
  row.nextSibling.setAttribute("aria-rowindex","8");
  check("duplicate index invalidates receipt",!api.scroll(request).ok && !choose().ok && hits===1);
  row.nextSibling.setAttribute("aria-rowindex","9");
  row.firstChild.textContent="新订单";
  check("stable index with different content stops",choose().stopBatch && hits===1);
  const ref=api.scroll(request).rowRef;
  row.lastChild.onpointerdown=()=>row.setAttribute("aria-rowindex","10");
  check("row recycled during pointerdown",!api.click({target:"button",within:ref}).ok && hits===1);
}
{
  reset('<div id="sheet" role="grid" aria-colcount="50" style="overflow:auto;width:280px;height:100px">'+
    '<div role="row" aria-rowindex="9" style="display:flex;width:5000px">'+
    [1,2].map(n=>'<div style="width:100px" role="gridcell" aria-colindex="'+n+'"><button>编辑</button></div>').join('')+
    '</div></div>');
  const box=document.querySelector("#sheet"),row=box.firstChild,cell=row.lastChild;
  const locate={container:"#sheet",index:9,column:2};
  const found=api.scroll(locate), choose=()=>api.click({within:found.cellRef,target:"role=button:编辑"});
  let picked=0;
  cell.firstChild.onclick=()=>picked++;
  check("visible column returns only a cell reference",found.ok && !found.rowRef && found.cellRef &&
    found.columnIndex===2 && !found.seekSteps && choose().ok && picked===1);
  for(const bad of [{column:0},{column:51},{column:null},{column:"2"},{column:2.5}]) {
    check("reject column "+JSON.stringify(bad),api.scroll({...locate,...bad}).stopBatch && !box.scrollLeft);
  }
  check("column needs an index",api.scroll({container:"#sheet",column:2}).stopBatch && !box.scrollTop);
  row.firstChild.setAttribute("aria-colindex","2");
  check("ambiguous column stops before click",api.scroll(locate).stopBatch && choose().stopBatch && picked===1);
  row.firstChild.setAttribute("aria-colindex","1");
  cell.setAttribute("data-field","other");
  check("cell rebound to a new field",choose().stopBatch && picked===1);
  cell.removeAttribute("data-field");
  cell.firstChild.onpointerdown=()=>cell.setAttribute("aria-colindex","3");
  check("cell recycled on press stops before click",!choose().ok && picked===1);
}
reset('<div id="list" style="height:80px;overflow:auto"><div style="height:500px"></div></div>');
let scrollResult = api.scroll({container:"#list",direction:"down",amount:220,smooth:true});
for (let i = 0; scrollResult.scrolling && i < 50; i++) {
  await new Promise(resolve => setTimeout(resolve, 25));
  scrollResult = api.scrollProgress();
}
check("smooth scroll reports final position", scrollResult.ok && scrollResult.scrollY === 220 &&
  document.querySelector("#list").scrollTop === 220);
{
  reset(['a','b'].map(id=>'<section id="'+id+'"><div class="pane" style="height:90px;overflow:auto">' +
    '<div style="height:450px"></div><button>复核</button></div></section>').join(''));
  const [one,two] = document.querySelectorAll('.pane');
  check('scroll rejects ambiguous buttons', api.scroll({target:'role=button:复核'}).ambiguous &&
    !one.scrollTop && !two.scrollTop);
  check('scroll container honors strict CSS and region', api.scroll({container:'.pane',strict:true}).ambiguous &&
    api.scroll({container:'.pane',within:'#b',direction:'down',amount:60}).ok && two.scrollTop===60 && !one.scrollTop);
  check('scoped scroll targets the correct card', api.scroll({within:'#a',target:'role=button:复核'}).ok &&
    one.scrollTop>300 && two.scrollTop===60);
  check('empty scroll scope never falls back to the page', !api.scroll({within:'#b',direction:'down'}).ok);
}
reset('<button aria-pressed="false">切换</button>');
const toggle = document.querySelector("button");
toggle.onclick = () => toggle.setAttribute("aria-pressed", String(toggle.getAttribute("aria-pressed") !== "true"));
check("synchronous control signals a local update", api.click({target:"button"}).localChange === true);
toggle.setAttribute("aria-busy", "true");
check("busy control keeps navigation wait", !api.click({target:"button"}).localChange);
reset('<form onsubmit="return false"><button type="submit">提交</button></form>');
document.querySelector("button").onclick = e => { e.currentTarget.dataset.state = "on"; };
check("submit never takes the local shortcut", !api.click({target:"button"}).localChange);
reset('<button>异步</button>');
document.querySelector("button").onclick = e => { e.currentTarget.className = "loading"; };
check("style change alone keeps navigation wait", !api.click({target:"button"}).localChange);
{
  reset('<button id="count">按钮</button>');
  const btn=document.querySelector('#count');
  btn.onclick=()=>btn.dataset.analyticsId="713";
  check("numeric tracking attribute does not suppress navigation detection",!api.click({target:'#count'}).localChange);
  btn.onclick=()=>btn.dataset.count="2";
  check("numeric counter keeps the local fast path",api.click({target:'#count'}).localChange);
  reset('<button id="toggle" aria-controls="area" aria-expanded="false">展开</button><div id="area" hidden>详情</div>');
  const trigger=document.querySelector('#toggle'), panel=document.querySelector('#area');
  trigger.onclick=()=>trigger.setAttribute("aria-expanded","true");
  const first=api.click({target:'#toggle'});
  const probe=api.click({target:'#toggle',dryRun:true});
  check("stale activation cannot consume newer native observation",await api.waitForActivation(first.activation,10,25)==='stale');
  trigger.setAttribute('aria-expanded','false');
  check("native close observes existing hidden state",await api.waitForActivation(probe.activation,10,25)==='ready');
  const opened=api.click({target:'#toggle'});
  const pending=api.waitForActivation(opened.activation,15,100);
  panel.hidden=false;
  panel.setAttribute("aria-busy","true");
  await Promise.resolve();
  panel.removeAttribute('aria-busy');
  check("linked panel becomes ready after busy state ends",!opened.localChange && await pending==='ready');
  trigger.setAttribute('aria-expanded','false');
  panel.hidden=true;
  const abandoned=api.click({target:'#toggle'});
  check("missing linked panel wait is bounded",await api.waitForActivation(abandoned.activation,10,30)==='pending');
  trigger.setAttribute('aria-expanded','false');
  const cancelled=api.click({target:'#toggle'});
  const signal=api.waitForActivation(cancelled.activation,10,500);
  api.fx.clear();
  check("manual takeover releases linked panel observer",await signal==='interrupted');
  check("noWait skips linked panel observation",!api.click({target:'#toggle',noWait:true}).activation);
}
reset('<button id="save">保存</button><button>返回</button>');
const first = api.snapshot().tree.split(" ")[0];
document.body.insertAdjacentHTML("afterbegin", "<button>删除</button>");
const delta = api.snapshot({diff:true});
check("insertion produces one diff and retains refs", delta.diff.added === 1 && delta.diff.removed === 0 &&
  api.click({target:first}).name === "保存");
api.snapshot({filter:"删除"});
check("filtered snapshot never reassigns an old ref", !api.click({target:first}).ok);
check("find and snapshot share a stable id", api.find({query:"保存",role:"button"}).matches[0].ref === first);
document.querySelector("#save").textContent = "取消";
const replacement = api.find({query:"取消", role:"button"}).matches[0].ref;
check("recycled action receives a fresh id", replacement !== first && !api.click({target:first}).ok &&
  api.click({target:replacement}).name === "取消");
reset("<button>确认</button><button>确认</button>");
const removed = api.snapshot().tree.split(" ")[0];
document.querySelector("button").remove();
check("remaining duplicate is not a replacement", !api.click({target:removed}).ok);
reset('<div id="editor"></div>');
const editor = document.querySelector("#editor").attachShadow({mode:"open"});
editor.innerHTML = '<input id="search"><button tabindex="-1">跳过</button><button disabled>禁用</button><button>下一项</button>';
const field = editor.querySelector("input");
const emoji = "👩🏽‍💻";
field.value = "中" + emoji + "文";
field.focus();
field.setSelectionRange(1 + emoji.length, 1 + emoji.length);
const keyEvents = [];
for (const type of ["keydown","keypress","beforeinput","input","keyup"]) {
  document.querySelector("#editor").addEventListener(type, () => keyEvents.push(type));
}
api.press({key:"backspace"});
check("shadow focus and grapheme backspace", field.value === "中文" && field.selectionStart === 1);
check("composed editing event order", keyEvents.join() === "keydown,beforeinput,input,keyup");
field.value = "e\u0301文";
field.setSelectionRange(0, 0);
api.press({key:"Delete"});
check("forward delete combining mark", field.value === "文" && field.selectionStart === 0);
field.onbeforeinput = e => e.preventDefault();
api.press({key:"Delete"});
check("cancelled beforeinput prevents deletion", field.value === "文");
field.onbeforeinput = null;
field.onkeydown = e => e.preventDefault();
api.press({key:"Delete"});
api.press({key:"Tab"});
check("cancelled keydown prevents both defaults", field.value === "文" && editor.activeElement === field);
field.onkeydown = null;
field.readOnly = true;
api.press({key:"Delete"});
check("read-only field unchanged", !api.paste({text:"X"}).ok && field.value === "文");
field.readOnly = false;
api.paste({text:"中"});
check("paste uses shadow caret", field.value === "中文" && field.selectionStart === 1);
api.press({key:"tab"});
check("tab skips negative tabindex and disabled", editor.activeElement === editor.lastChild);
api.press({key:"Shift+Tab"});
check("shift-tab restores deep focus", editor.activeElement === field);
reset('<iframe></iframe>');
const frameDoc = document.querySelector("iframe").contentDocument;
frameDoc.body.innerHTML = '<input value="A中B">';
const childField = frameDoc.querySelector("input");
childField.focus();
childField.setSelectionRange(1, 2);
api.press({key:"Backspace"});
check("iframe selection and caret", childField.value === "AB" && childField.selectionStart === 1);
reset('<form><textarea>记录</textarea></form>');
let submits = 0;
document.querySelector("form").onsubmit = e => { submits++; e.preventDefault(); };
api.press({target:"textarea",key:"Enter"});
check("textarea enter does not submit", submits === 0);
reset('<div id="boundary"></div>');
const boundary = document.querySelector("#boundary").attachShadow({mode:"open"});
const signal = api.waitForSignal({target:"#appear", ms:1000});
boundary.innerHTML = '<button id="appear">出现</button>';
const quick = promise => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(false), 200))]);
check("shadow mutation wakes wait", await quick(signal));
check("subscribe race closed", await quick(api.waitForSignal({target:"#appear", ms:1000})));
const hiddenWait = api.waitForSignal({target:"#appear",hidden:true,ms:1000});
boundary.firstChild.style.display = "none";
check("hidden transition wakes wait", await quick(hiddenWait));
const cancelled = api.waitForSignal({target:"#never", ms:1000});
api.fx.clear();
check("observer releases on cancellation", await quick(cancelled));
{
  reset('<div hidden>机密</div><button hidden>完成</button><button>完成</button>' +
    '<div style="opacity:0"><span>未显示</span><input id="invisible"></div>' +
    '<div id="shadow"></div><iframe id="nested"></iframe>');
  const waiter = (opts) => api.checkWait(opts).done;
  check("wait any visible CSS match and all hidden", waiter({target:"button"}) &&
    !waiter({target:"button",state:"hidden"}));
  check("wait rejects invalid CSS even in hidden mode", !!api.checkWait({target:'[',state:'hidden'}).invalid);
  check("transparent ancestors hide targets and text", !waiter({target:"#invisible"}) &&
    !waiter({text:"未显示"}) && !waiter({text:"机密"}));
  const shadow = document.querySelector('#shadow').attachShadow({mode:'open'});
  shadow.innerHTML = '<span>状态<strong>就绪</strong></span>';
  check("shadow text across inline nodes", waiter({text:"状态就绪"}));
  const nested = document.querySelector('#nested');
  nested.contentDocument.body.innerHTML = '<button id="inside">框架内容</button>';
  check("frame wait sees rendered text and targets", waiter({text:"框架内容"}) && waiter({target:'#inside'}));
  nested.hidden = true;
  check("hidden frame cannot satisfy any visible wait", !waiter({text:"框架内容"}) &&
    !waiter({target:'#inside'}) && !waiter({target:'role=button:框架内容'}));
  reset('<style>#box{display:none}</style><div id="box">完成</div>');
  const shown = api.waitForSignal({target:"#box",ms:800});
  document.querySelector('style').sheet.cssRules[0].style.display='block';
  check("CSSOM reveal wakes a target wait", await quick(shown));
  const faded = api.waitForSignal({text:"完成",hidden:true,ms:800});
  document.querySelector('style').sheet.cssRules[0].style.opacity='0';
  check("CSSOM opacity wakes a hidden text wait", await quick(faded));
  reset('<div>查询</div><div>结果</div>');
  check("text cannot join separate rows into a single word",
    !waiter({text:"查询结果"}) && waiter({text:"查询 结果"}));
  reset('<input type="button" value="显示新输入框"><input type="submit" value="确认">' +
    '<input type="reset" value="清空" hidden><input type="text" value="手填内容">' +
    '<input type="password" value="敏感内容"><input type="hidden" value="隐藏内容">');
  check("native button values supply visible captions", waiter({text:"显示新输入框"}) && waiter({text:"确认"}));
  check("text wait excludes hidden controls and private values",
    !["清空","手填内容","敏感内容","隐藏内容"].some(text => waiter({text})));
  const route = api.waitForSignal({url:'#route-ready',ms:800});
  history.pushState({},'','#route-ready');
  check("pushState wakes URL wait", await quick(route));
  reset('<section></section>');
  const mounted = api.waitForSignal({text:'延迟组件',ms:800});
  const el = document.createElement('div');
  el.attachShadow({mode:'open'});
  document.querySelector('section').append(el);
  await new Promise(resolve=>setTimeout(resolve,12));
  el.shadowRoot.innerHTML='<span>延迟组件</span>';
  check("newly mounted shadow content wakes text wait", await quick(mounted));
  window.waitCalls=0;
  const spec = {conditionId:"one",fn:"() => (++window.waitCalls,new Promise(resolve=>window.releaseFirst=resolve))"};
  check("pending predicate cannot pass or be invoked twice", api.checkWait(spec).pending &&
    api.checkWait(spec).pending && window.waitCalls===1);
  const second = {conditionId:"two",fn:"new Promise(resolve=>window.releaseSecond=resolve)"};
  api.checkWait(second);
  const done = api.waitForSignal({conditionId:"two",ms:800});
  window.releaseFirst(true);
  await Promise.resolve();
  check("old async completion cannot settle a new wait", api.checkWait(second).pending);
  window.releaseSecond(true);
  check("promise resolution wakes host without replay", await quick(done) && waiter(second));
  check("false arrow predicate is invoked", !waiter({fn:'() => false'}));
  check("invalid predicate returns a diagnostic", !!api.checkWait({fn:'() => ('}).invalid);
  reset('<div>ordinary item</div>'.repeat(8000)+'<span>other status</span>');
  measure('8k nodes / late visible text wait', () => ({ok:waiter({text:'other status'})}), 5);
}
reset('<div style="height:1px"></div>'.repeat(6000) + '<button id="tail">尾部操作</button>');
window.scrollTo(0, document.documentElement.scrollHeight);
check("default snapshot reports scan cap", api.snapshot().truncated);
check("viewport includes actions beyond scan cap", api.snapshot({viewport:true}).tree.includes("尾部操作"));
check("filtered snapshot reaches end of long page", api.snapshot({filter:"尾部操作"}).tree.includes("尾部操作"));
reset('<button id="a">复核</button><button id="b">修改</button>');
const a = document.querySelector("#a"), b = document.querySelector("#b");
let actionLog = [];
a.onclick = b.onclick = e => actionLog.push(e.currentTarget.id);
api.click({target:"text=复核"});
a.firstChild.data = "取消";
b.firstChild.data = "复核";
api.click({target:"text=复核"});
check("same-turn text mutation invalidates matches", actionLog.join() === "a,b");
b.setAttribute("aria-label", "修改");
a.setAttribute("aria-label", "复核");
api.click({target:"text=复核"});
check("accessible name invalidated", actionLog.join() === "a,b,a");
a.outerHTML = '<button id="replacement" aria-label="复核">新按钮</button>';
const newer = document.querySelector("#replacement");
newer.onclick = e => actionLog.push(e.currentTarget.id);
api.click({target:"text=复核"});
check("replacement invalidates matches", actionLog.at(-1) === "replacement");
reset('<div id="dynamic"></div>');
check("cached negative match", api.click({target:"text=新增按钮"}).notFound);
const lateRoot = document.querySelector("#dynamic").attachShadow({mode:"open"});
lateRoot.innerHTML = "<button>新增按钮</button>";
check("attachShadow without host mutation", api.click({target:"text=新增按钮"}).ok);
lateRoot.querySelector("button").textContent = "隐藏按钮";
check("shadow mutation drops stale name", !api.click({target:"text=新增按钮"}).ok);
reset('<button id="primary">同名</button><button id="secondary" class="off">同名</button><style>.off{display:none}</style>');
const primary = document.querySelector("#primary");
const secondary = document.querySelector("#secondary");
primary.onclick = secondary.onclick = e => actionLog.push(e.currentTarget.id);
api.click({target:"text=同名"});
primary.className = "off";
secondary.className = "";
api.click({target:"text=同名"});
check("visibility recalculated on cache hit", actionLog.slice(-2).join() === "primary,secondary");
reset('<div id="shield" inert><div id="nested"></div></div>');
const inside = document.querySelector("#nested").attachShadow({mode:"open"});
inside.innerHTML = '<input name="guarded">';
check("inert shadow ancestor blocks fill", !api.fill({target:"input",value:"误写"}).ok && !inside.firstChild.value);
document.querySelector("#shield").inert = false;
document.querySelector("#shield").setAttribute("aria-disabled", "true");
check("disabled shadow ancestor blocks fill", !api.fill({target:"input",value:"误写"}).ok && !inside.firstChild.value);
reset('<button id="edge" style="position:fixed;left:0;top:0;width:200px;height:64px">边缘</button>' +
  '<div style="position:fixed;inset:0 0 0 7px;z-index:2"></div>');
const edge = document.querySelector("#edge");
let edgeCount = 0;
edge.onclick = () => edgeCount++;
const edgeHit = api.click({target:"#edge"});
check("narrow exposed strip hit once", edgeHit.ok && edgeHit.x < 7 && edgeCount === 1 &&
  document.elementFromPoint(edgeHit.x, edgeHit.y) === edge);
document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0 0 5px 0;z-index:3"></div>');
check("multiple occluders fully block activation", !api.click({target:"#edge"}).ok && edgeCount === 1);
{
  const pin = '<div class="port" style="height:180px;width:240px;overflow:auto">' +
    '<div style="position:sticky;top:0;height:130px;background:#eee;z-index:1"><span>工具</span></div>' +
    '<div style="height:400px"></div><button id="pinned" style="display:block;height:32px">详情</button>' +
    '<div style="height:400px"></div></div>';
  reset('<div id="shadow"></div>');
  const root = document.querySelector('#shadow').attachShadow({mode:'open'});
  root.innerHTML = pin;
  const pane = root.querySelector('.port'), btn = root.querySelector('button');
  let hits = 0;
  btn.onclick = () => hits++;
  btn.scrollIntoView({block:'center'});
  const hover = api.hover({target:'#pinned'});
  check('hover beside a shadow sticky header', hover.ok && root.elementFromPoint(hover.x,hover.y) === btn);
  api.fx.clear();
  btn.scrollIntoView({block:'center'});
  const point = api.click({target:'#pinned'});
  check('click beside a shadow sticky header', point.ok && hits===1 && root.elementFromPoint(point.x,point.y) === btn);
  btn.scrollIntoView({block:'center'});
  const offset = pane.scrollTop;
  const signal = api.waitForSignal({action:'click',geometry:true,target:'#pinned',ms:45});
  await signal;
  check('passive actionability probes never adjust scroll', pane.scrollTop === offset && hits===1);
  reset('<iframe style="width:360px;height:260px;transform-origin:top left;transform:scale(.8)"></iframe>');
  const frame=document.querySelector('iframe');
  const doc=frame.contentDocument;
  doc.body.innerHTML=pin;
  const framed=doc.querySelector('button');
  let local;
  framed.onclick=e=>local=doc.elementFromPoint(e.clientX,e.clientY);
  framed.scrollIntoView({block:'center'});
  const frameHit=api.click({target:'#pinned'});
  check('scaled frame toolbar preserves local event coordinates', frameHit.ok && local===framed &&
    document.elementFromPoint(frameHit.x,frameHit.y)===frame);
  reset('<div style="height:130vh"></div><button id="rootPin" style="display:block;height:32px">查看</button>' +
    '<div style="height:130vh"></div><div style="position:fixed;inset:0 0 35vh 0;z-index:10"></div>');
  const rootButton=document.querySelector('#rootPin');
  const rootHit=api.click({target:'#rootPin'});
  check('document scroll clears a fixed toolbar', rootHit.ok && rootHit.y>=innerHeight*.65 &&
    document.elementFromPoint(rootHit.x,rootHit.y)===rootButton);
  reset('<section id="row">'+pin+'</section><section id="other"></section><input id="after">');
  const list=document.querySelector('.port');
  document.querySelector('#pinned').scrollIntoView({block:'center'});
  const scroll=list.scrollTo;
  list.scrollTo=function(...args) {
    scroll.apply(this,args);
    document.querySelector('#other').append(this);
  };
  const escape=api.runDomBatch({continueOnError:true,steps:[
    {action:'click',args:{within:'#row',target:'#pinned',noWait:true}},
    {action:'fill',args:{target:'#after',value:'错误'}},
  ]});
  check('scrolling out of scope stops even a continuing DOM batch', escape.results[0]?.stopBatch &&
    escape.results.length===1 && !document.querySelector('#after').value);
}
{
  for (const style of ['direction:rtl','flex-direction:row-reverse']) {
    reset('<div style="display:flex;overflow:auto;width:200px;height:70px;'+style+'">' +
      '<div style="position:fixed;left:65px;top:0;z-index:2;width:148px;height:100px">冻结</div>' +
      '<div style="flex:none;width:400px"></div><button style="flex:none;width:40px">查看</button>' +
      '<div style="flex:none;width:400px"></div></div>');
    const btn=document.querySelector('button');
    btn.scrollIntoView({inline:'center'});
    const before=btn.parentElement.scrollLeft;
    const rect=btn.getBoundingClientRect();
    const blocked=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)!==btn;
    const result=api.click({target:'button'});
    check('negative scroll offset clears pinned column '+style, blocked && before<0 && result.ok &&
      document.elementFromPoint(result.x,result.y)===btn && btn.parentElement.scrollLeft<0);
  }
}
{
  const split = '<div id="doublePane" style="overflow:auto;width:240px;height:200px">' +
    '<div style="position:sticky;top:0;height:135px;background:#aaa;z-index:4">顶部</div>' +
    '<div style="height:460px"></div><button id="middle" style="display:block;height:40px">详情</button>' +
    '<div style="height:460px"></div><div id="foot" style="position:sticky;bottom:0;height:65px;background:#bbb;z-index:5">底部</div></div>';
  reset(split);
  const pane=document.querySelector('#doublePane'), button=document.querySelector('#middle');
  button.scrollIntoView({block:'center'});
  const start = pane.scrollTop;
  let clicks=0;
  button.onclick=()=>clicks++;
  const offsets = Array.from({length:4},()=>[api.click({target:'#middle'}).ok,pane.scrollTop]);
  check('opposing docks never oscillate when the entire pane is blocked',
    !clicks && offsets.every(([ok,y])=>!ok && y===start));
  document.querySelector('#foot').style.height='59px';
  pane.scrollTop=start;
  const narrow=api.click({target:'#middle'});
  check('find a six-pixel gap between opposing docks',narrow.ok && document.elementFromPoint(narrow.x,narrow.y)===button && clicks===1);
}
reset('<div id="scroller" style="height:100px;overflow:auto"><div style="height:900px"></div></div>');
let movement = api.scroll({container:"#scroller", direction:"down", amount:310, smooth:true});
for (let i = 0; movement.scrolling && i < 10; i++) {
  await api.waitForSignal({ms:240,scroll:true});
  movement = api.scrollProgress();
}
check("in-page scroll signal observes final offset", movement.ok && movement.scrollY === 310);
{
  reset('<div id="panel" style="overflow:auto;width:230px;height:110px"><div style="width:1800px;height:1800px"></div></div>');
  const box = document.querySelector('#panel');
  for (const zoom of [.4,.55,.67,.8,.95,1,1.25,1.5,2]) {
    box.style.zoom=zoom;
    for (const direction of ['down','up','left','right']) {
      box.scrollTo({top:411,left:381,behavior:'instant'});
      const vertical=direction==='down'||direction==='up';
      const amount=['up','left'].includes(direction)?-219:219;
      const x=box.scrollLeft, y=box.scrollTop;
      const result=api.scroll({container:'#panel',direction,amount:219});
      check('instant scroll preserves perpendicular axis '+zoom+' '+direction,
        result.ok && result.scrollY===Math.round(box.scrollTop) && result.scrollX===Math.round(box.scrollLeft) &&
        (vertical ? x===box.scrollLeft && Math.abs(box.scrollTop-y-amount)<=1
                  : y===box.scrollTop && Math.abs(box.scrollLeft-x-amount)<=1));
    }
  }
}
{
  const panel = () => {
    reset('<div id="fine" data-row-key="one" style="overflow:auto;zoom:.5;width:230px;height:110px"><div style="width:1800px;height:1800px"></div></div>');
    return document.querySelector('#fine');
  };
  const move = (direction,amount=1) => api.scroll({container:'#fine',direction,amount});
  for (const zoom of [.4,.45,.5,.55,.6,.65,.67,.7,.75,.8,.85,.9,.95]) {
    const box=panel();
    box.style.zoom=zoom;
    box.scrollTo({top:411,left:381,behavior:'instant'});
    const x=box.scrollLeft, y=box.scrollTop;
    let accurate=true;
    for(const sign of [1,-1]) {
      for(let i=1;i<=16;i++) {
        const n=sign>0 ? i : 16-i;
        const before=box.scrollLeft;
        const a=move(sign>0?'right':'left'), b=move(sign>0?'down':'up',3);
        accurate &&= a.ok && b.ok && a.scrollX===b.scrollX && (a.scrollX-before)*sign>=0 &&
          Math.abs(b.scrollX-x-n)<=1 && Math.abs(b.scrollY-y-3*n)<=1;
      }
    }
    check('alternating scaled steps return to origin '+zoom,accurate && box.scrollLeft===x && box.scrollTop===y);
  }
  for(const reason of ['record','extent','takeover','position','other action','replacement','absolute']) {
    const box=panel();
    const first=move('down');
    if(reason==='record') box.dataset.rowKey='two';
    if(reason==='extent') box.firstElementChild.style.height='2500px';
    if(reason==='takeover') api.takeover();
    if(reason==='position') box.scrollTop=40;
    if(reason==='other action') api.runAction({method:'highlight',args:{target:'#fine'}});
    if(reason==='replacement') panel().scrollTop=first.scrollY;
    if(reason==='absolute') move('top');
    const start=document.querySelector('#fine').scrollTop;
    check('discard rounded scroll residue on '+reason,first.scrollY===2 && move('down').scrollY===start+2);
  }
  const box=panel();
  for(let i=0;i<8;i++) move('up');
  check('edge contact cannot build up reverse scroll debt',move('down',4).scrollY===4);
}
// Endpoints must be checked both before the first event and after the last move.
{
  const markup = '<button id="source" draggable="true" style="width:90px;height:48px">起点</button>' +
    '<button id="dest" style="margin-left:180px;width:90px;height:48px">终点</button>';
  const gesture = { from: '#source', to: '#dest', steps: 12, durationMs: 0 };
  reset(markup);
  const log = [];
  const guard = new AbortController();
  for (const type of ['pointerdown','mousedown','dragstart','pointermove','dragenter','dragleave','dragover','drop','pointerup','mouseup','dragend']) {
    document.body.addEventListener(type, event => {
      if (type === 'dragstart' && event.target.id === 'source') event.dataTransfer.setData('text/plain','wise');
      if (type === 'dragover') event.preventDefault();
      log.push([type,event.target.id,event.clientX,event.buttons,type === 'drop' && event.dataTransfer?.getData('text/plain')]);
    }, {signal:guard.signal});
  }
  const earlyProbe=window.__wiseProbe;
  try {
    window.__wiseProbe={viewportChanging:()=>true};
    const paused=api.runAction({method:"drag",args:gesture});
    check("provisional viewport waits before any drag input",paused.awaitingViewport && paused.retryScope && !log.length);
    document.querySelector("#source").dataset.rowKey="new";
    window.__wiseProbe.viewportChanging=()=>false;
    const resumed=api.runAction({method:"drag",args:gesture,scope:paused.retryScope});
    check("recycled source during viewport wait blocks the drag",resumed.stopBatch && !log.length);
    delete document.querySelector("#source").dataset.rowKey;
  } finally {
    window.__wiseProbe=earlyProbe;
  }
  const dragged = api.drag(gesture);
  const moves = log.filter(row=>row[0]==='pointermove');
  check("drag delivers 12 ordered moves with the left button down", dragged.ok && moves.length===12 &&
    moves.every((row,i)=>row[3]===1 && (!i || row[2]>=moves[i-1][2])));
  check("drag enters target, transfers data and releases exactly once", log.filter(r=>r[0]==='drop').length===1 &&
    log.some(r=>r[0]==='dragenter' && r[1]==='dest') && log.some(r=>r[0]==='drop' && r[1]==='dest' && r[4]==='wise') &&
    log.slice(-3).map(r=>r[0]).join() === 'pointerup,mouseup,dragend');
  log.length=0;
  document.querySelector('#dest').disabled=true;
  check("drag rejects disabled destination before pressing", !api.drag(gesture).ok && !log.length);
  reset(markup + '<div style="position:fixed;inset:0;z-index:5"></div>');
  check("drag rejects covered endpoints before pressing", !api.drag(gesture).ok && !log.length);
  reset(markup);
  check("drag rejects missing endpoint and invalid coordinates", !api.drag({from:'#source'}).ok &&
    !api.drag({x1:-2,y1:2,x2:12,y2:22}).ok && !api.drag({...gesture,steps:Infinity}).ok && !log.length);
  document.querySelector('#source').ondragstart = e=>e.preventDefault();
  const prevented = api.drag(gesture);
  check("cancelled dragstart is never retried", !prevented.ok && !prevented.notFound && !log.some(r=>r[0]==='drop'));
  reset(markup);
  log.length=0;
  document.querySelector('#dest').ondragover = () => {
    document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;z-index:10"></div>');
  };
  const masked = api.drag(gesture);
  check("drag rejects a new overlay before drop", !masked.ok && masked.dispatched && !log.some(r=>r[0]==='drop'));
  reset(markup);
  log.length=0;
  const recycle = document.querySelector('#dest');
  recycle.dataset.rowKey='A';
  recycle.ondragover=()=>recycle.dataset.rowKey='B';
  check("drag rejects recycled rows at release", !api.drag(gesture).ok && !log.some(r=>r[0]==='drop'));
  reset(markup);
  log.length=0;
  document.querySelector('#dest').ondragenter=()=>api.fx.clear();
  const interrupted=api.drag(gesture);
  check("no dragover after cancellation during dragenter", !interrupted.ok &&
    !log.some(r=>r[0]==='dragover' && r[1]==='dest'));
  reset('<div id="drag-host"></div>');
  const root=document.querySelector('#drag-host').attachShadow({mode:'open'});
  root.innerHTML=markup;
  let shadowDrops=0;
  root.querySelector('#dest').ondrop=()=>shadowDrops++;
  check("shadow drag hits the inner control", api.drag(gesture).ok && shadowDrops===1);
  reset('<iframe style="width:420px;height:120px;border:8px solid;transform:scale(1.25);transform-origin:top left"></iframe>');
  const doc=document.querySelector('iframe').contentDocument;
  doc.body.innerHTML=markup;
  let inside=false;
  doc.querySelector('#dest').ondrop=e=>{
    const rect=e.target.getBoundingClientRect();
    inside=e.view===doc.defaultView && Math.abs(e.clientX-rect.left-rect.width/2)<1.5;
  };
  check("scaled iframe receives local drag coordinates", api.drag(gesture).ok && inside);
  guard.abort();
}
{
  reset('<div id="pad" style="width:450px;height:90px"><b id="handle" style="display:block;width:20px;height:20px;background:red"></b></div>');
  const el = document.querySelector('#handle');
  const seen=[], abort = new AbortController();
  const opts={signal:abort.signal};
  for (const type of ['mousedown','dragstart','dragover','drop','dragend','pointerup','mouseup']) {
    document.addEventListener(type,e=>seen.push([type,e.target.id,e.buttons]),opts);
  }
  const start=el.getBoundingClientRect();
  document.addEventListener('mousemove',e=>{
    el.style.transform='translateX('+(e.clientX-start.left-10)+'px)';
  },opts);
  const drag={mode:'pointer',from:'#handle',dx:210,steps:12,smooth:false};
  const moved=api.drag(drag);
  check("relative pointer drag carries the source and releases exactly once", moved.ok &&
    moved.mode==='pointer' && moved.steps===12 && el.getBoundingClientRect().left-start.left===210 &&
    JSON.stringify(seen)===JSON.stringify([['mousedown','handle',1],['pointerup','handle',0],['mouseup','handle',0]]));
  seen.length=0;
  check("invalid modes and conflicting displacement fail before pressing",
    !api.drag({...drag,mode:'bogus'}).ok && !api.drag({...drag,to:'#pad'}).ok && !seen.length);
  abort.abort();
}
{
  reset('<div style="display:flex"><div id="item" style="width:80px;height:60px">起点</div>' +
    '<div id="dest" style="width:120px;height:80px">终点</div></div>');
  const row=document.querySelector('#item'), dest=document.querySelector('#dest');
  const rect=dest.getBoundingClientRect();
  const drag={from:'#item',to:'#dest',smooth:false};
  for (const [placement,x,y] of [['before',60,20],['after',60,60],['left',30,40],['right',90,40]]) {
    const result=api.drag({...drag,placement,aimOnly:true});
    check('sortable '+placement+' aims inside the requested half',result.ok && result.mode==='pointer' &&
      result.to.x===rect.left+x && result.to.y===rect.top+y);
  }
  let starts=0;
  row.onmousedown=()=>starts++;
  const cover=document.createElement('div');
  cover.style.cssText='position:fixed;left:'+rect.left+'px;top:'+rect.top+'px;width:120px;height:32px;z-index:1000';
  document.body.appendChild(cover);
  check('blocked insertion never falls back to the opposite side',
    !api.drag({...drag,placement:'before'}).ok && !starts);
  cover.remove();
  let releases=0, cancels=0;
  const guard=new AbortController();
  for (const type of ['pointerup','mouseup','drop']) {
    document.addEventListener(type,()=>releases++,{signal:guard.signal});
  }
  row.onpointercancel=()=>cancels++;
  dest.onmousemove=e=>{
    if(e.clientX>=rect.left+60) document.body.appendChild(cover);
  };
  const blocked=api.drag({...drag,placement:'before'});
  check('overlay appearing on the final move cancels release without retry',
    !blocked.ok && blocked.dispatched && starts===1 && !releases && cancels===1);
  guard.abort();
  cover.remove();
  starts=0;
  const other=document.createElement('div');
  document.body.appendChild(other);
  other.appendChild(dest);
  check('sortable requires siblings before pressing',!api.drag({...drag,placement:'after'}).ok && !starts);
}
{
  const fixture = () => {
    reset('<ol id="sort" style="list-style:none;padding:0"><li data-item-id="a" id="a">甲</li><li id="b">乙</li><li id="c">丙</li></ol>');
    return Array.from(document.querySelectorAll('#sort li'));
  };
  const opts = {from:"#a",to:"#c",placement:"before",smooth:false};
  async function settle(result) {
    for(let i=0;result.dragging && i<8;i++) {
      await api.waitForSignal({ms:90,dragId:result.dragId});
      result=api.dragProgress({dragId:result.dragId});
    }
    return result;
  }
  for (const delay of [0,35]) {
    const [a,b,c]=fixture();
    let presses=0,releases=0;
    a.onmousedown=()=>presses++;
    c.onmouseup=()=>{
      releases++;
      if (delay) setTimeout(()=>c.before(a),delay);
      else c.before(a);
    };
    const result=await settle(api.drag(opts));
    check("verified sibling commit "+delay+"ms",result.placementVerified && result.placement==="before" &&
      b.nextElementSibling===a && a.nextElementSibling===c && presses===1 && releases===1);
  }
  for (const change of ["noop","wrong","rekey","replace","label","rollback","cancel"]) {
    const [a,b,c]=fixture();
    let releases=0,cancels=0;
    a.onpointercancel=()=>cancels++;
    c.onmouseup=()=>{
      releases++;
      if (change==="wrong") c.after(a);
      if (change==="replace") c.before(a.cloneNode(true));
      if (change==="rekey") { c.before(a); a.dataset.itemId="other"; }
      if (change==="label") { c.before(a); c.textContent="新记录"; }
      if (change==="rollback") { c.before(a); queueMicrotask(()=>c.after(a)); }
    };
    const pending=api.drag(opts);
    if(change==="cancel") api.fx.clear();
    const result=await settle(pending);
    check('unverified placement stops after one release '+change,
      !result.ok && result.stopBatch && result.dispatched && releases===1 && !cancels);
  }
  for(const dir of ['ltr','rtl']) {
    const [a,b,c]=fixture();
    a.parentElement.style.cssText='display:flex;direction:'+dir;
    for(const node of [a,b,c]) node.style.width='100px';
    c.onmouseup=()=>c.before(a);
    const result=await settle(api.drag({...opts,placement:dir==='rtl'?'right':'left'}));
    check('verified horizontal placement '+dir,result.placementVerified && a.nextElementSibling===c);
  }
  {
    const [a,b,c]=fixture();
    a.parentElement.style.display='flex';
    for(const node of [a,b,c]) node.style.width='100px';
    c.onmouseup=()=>{
      c.before(a);
      const motion=a.animate([{transform:'translateX(150px)'},{transform:'translateX(0)'}],80);
      // The unattached test WebView has a suspended animation timeline.
      if(document.hidden) setTimeout(()=>motion.finish(),40);
    };
    const result=await settle(api.drag({...opts,placement:'left'}));
    check('horizontal placement waits for visual order without more DOM edits',
      result.placementVerified && a.getBoundingClientRect().right<=c.getBoundingClientRect().left);
  }
  check('aim-only requires a placement',!api.drag({from:'#a',to:'#c',aimOnly:true}).ok);
}
{
  reset('<button id="keys">导航</button>');
  const el=document.querySelector('#keys'), seen=[];
  el.onkeydown=e=>seen.push([e.key,e.code,e.keyCode,e.which]);
  el.onkeyup=el.onkeydown;
  for (const [name,key,n] of [['up','ArrowUp',38],['ArrowDown','ArrowDown',40],['Home','Home',36],['PageDown','PageDown',34]]) {
    seen.length=0;
    const press=api.press({key:name,target:'#keys'});
    check('keyboard navigation codes for '+key,press.ok && seen.length===2 &&
      seen.every(row=>JSON.stringify(row)===JSON.stringify([key,key,n,n])));
  }
}
reset('<button id="src" draggable="true">拖动</button><button id="dst" style="margin-left:250px">放置</button>');
const src = document.querySelector("#src"), dst = document.querySelector("#dst");
let starts = 0, drops = 0, ends = 0, cancels = 0, moves = 0, payload;
src.ondragstart = e => { starts++; e.dataTransfer.setData("text/plain","测试内容"); };
src.ondragend = () => ends++;
src.onpointercancel = () => cancels++;
dst.ondragover = e => e.preventDefault();
dst.ondrop = e => { drops++; payload = e.dataTransfer.getData("text/plain"); };
const onMove = () => moves++;
document.addEventListener("pointermove", onMove);
const dragged = api.drag({durationMs:0,from:"#src",to:"#dst", steps:8});
check("drag transfers payload once", dragged.ok && starts === 1 && ends === 1 && drops === 1 && moves === 8 && payload === "测试内容");
dst.disabled = true;
check("disabled drop target blocks press", api.drag({durationMs:0,from:"#src",to:"#dst"}).notFound && starts === 1);
dst.disabled = false;
dst.ondragover = () => document.body.insertAdjacentHTML("beforeend", '<div id="mask" style="position:fixed;inset:0;z-index:10"></div>');
const covered = api.drag({durationMs:0,from:"#src",to:"#dst"});
check("new blocker prevents drop and retry", !covered.ok && !covered.notFound && drops === 1 && starts === 2 && cancels === 1 && ends === 2);
document.querySelectorAll("#mask").forEach(el => el.remove());
dst.ondragover = () => dst.remove();
const removedDrag = api.drag({durationMs:0,from:"#src",to:"#dst"});
check("removed drop target cancels without replay", !removedDrag.ok && !removedDrag.notFound && drops === 1 && starts === 3 && ends === 3);
document.body.append(dst);
dst.ondragover = null;
src.ondragstart = e => e.preventDefault();
check("prevented dragstart cancels drop", !api.drag({durationMs:0,from:"#src",to:"#dst"}).ok && drops === 1);
src.ondragstart = null;
src.onmousedown = () => api.fx.clear();
check("takeover during drag prevents drop", !api.drag({durationMs:0,from:"#src",to:"#dst"}).ok && drops === 1);
document.removeEventListener("pointermove", onMove);
reset('<iframe style="border:8px solid black;transform:scale(1.1);transform-origin:0 0"></iframe>');
const dragDoc = document.querySelector("iframe").contentDocument;
dragDoc.body.innerHTML = '<button id="from">起点</button><button id="to" style="margin-left:80px">终点</button>';
let droppedAt;
dragDoc.querySelector("#to").ondrop = e => { droppedAt = dragDoc.elementFromPoint(e.clientX,e.clientY); };
check("drag uses frame-local event coordinates", api.drag({durationMs:0,from:"#from",to:"#to"}).ok && droppedAt === dragDoc.querySelector("#to"));
reset('<span id="timer">0</span><button id="ready" disabled>等待</button>');
let woke = false;
const waiting = api.waitForSignal({ms:1000, action:"click",target:"#ready"}).then(() => { woke = true; });
for (let i = 0; i < 12; i++) {
  document.querySelector("#timer").textContent = String(i);
  await Promise.resolve();
}
check("unrelated updates do not wake the host", !woke);
document.querySelector("#ready").disabled = false;
await quick(waiting);
check("ready control wakes through mutation burst", woke);
// Batch-scoped indexing must preserve exact field identity as the DOM changes.
{
  const formHTML = Array.from({length:160}, (_,i) =>
    '<label for="f' + i + '">字段-' + i + '</label><input id="f' + i + '" name="entry' + i + '">').join('');
  const formValues=Object.fromEntries(Array.from({length:12},(_,i)=>['字段-'+(i*13),'值'+i]));
  reset('<form>' + formHTML + '</form>');
  measure('160 labelled controls / fill 12',()=>api.fillForm({fields:formValues}),7);
  check('large form writes exact labels',Object.values(formValues).every((v,i)=>
    document.querySelector('#f'+(i*13)).value===v));
  reset('<form onsubmit="return false"><button type="submit">搜索</button></form>'+
    '<form onsubmit="return false"><input placeholder="昵称"><button type="submit">保存</button></form>');
  const submits=[];
  for(const el of document.forms) el.onsubmit=e=>{e.preventDefault();submits.push(e.submitter.textContent)};
  const saved=api.fillForm({fields:{昵称:'Wise'},submit:true});
  check('implicit submit stays with filled form',saved.ok && saved.submitted && submits.join()==='保存');
  reset('<input placeholder="备用邮箱"><label for="exact">邮箱</label><input id="exact">');
  check('exact label beats substring placeholder',api.fillForm({fields:{邮箱:'a'}}).ok &&
    document.querySelector('#exact').value==='a' && document.querySelector('input').value==='');
  reset('<form><input placeholder="城市"><input placeholder="城市"></form>');
  const ambiguous=api.fillForm({fields:{城市:'北京'}});
  check('ambiguous form never picks the first field',!ambiguous.ok && !ambiguous.notFound &&
    [...document.querySelectorAll('input')].every(el=>!el.value));
  reset('<input placeholder="城市"><input placeholder="旧名称">');
  document.querySelector('input').oninput=()=>document.querySelectorAll('input')[1].placeholder='区县';
  check('field index invalidates synchronously on attribute mutation',
    api.fillForm({fields:{城市:'北京',区县:'海淀'}}).ok && document.querySelectorAll('input')[1].value==='海淀');
  reset('<form><input placeholder="账户"><button type="submit">A</button></form>'+
    '<form><input placeholder="备注"><button type="submit">B</button></form>');
  let sent=0;
  for(const form of document.forms) form.onsubmit=e=>{e.preventDefault();sent++};
  const mixed=api.fillForm({fields:{账户:'x',备注:'y'},submit:true});
  check('cross-form auto-submit blocked without retry',!mixed.ok && mixed.filledCount===2 && !mixed.notFound && !sent);
  reset('<input placeholder="备用邮箱"><input placeholder="工作邮箱">');
  check('ambiguous fuzzy field rejected', !api.fillForm({fields:{邮箱:'x'}}).ok &&
    [...document.querySelectorAll('input')].every(el=>!el.value));
  reset('<input hidden placeholder="邮箱"><input placeholder="备用邮箱">');
  check('hidden exact field never redirects a write', !api.fillForm({fields:{邮箱:'x'}}).ok &&
    !document.querySelector('input:last-child').value);
  reset('<form id="edit"><input name="nickname"></form><button form="edit">保存</button>');
  document.forms[0].onsubmit=e=>{e.preventDefault();sent++};
  check('external form button supported',api.fillForm({fields:{nickname:'w'},submit:true}).submitted && sent===1);
  reset('<form><input name="nick"><button>预览</button><button id="save">保存</button></form>');
  document.forms[0].onsubmit=e=>{e.preventDefault();if(e.submitter.id==='save')sent++};
  check('multiple submit buttons require explicit target',!api.fillForm({fields:{nick:'w'},submit:true}).ok && sent===1);
  check('explicit submit selects requested button',api.fillForm({fields:{nick:'w'},submit:'#save'}).submitted && sent===2);
  reset('<form id="x"><input name="nick"><button>A</button></form><form id="y"><button>B</button></form>');
  for(const form of document.forms) form.onsubmit=e=>{e.preventDefault();sent++};
  document.querySelector('input').oninput=e=>e.target.setAttribute('form','y');
  check('owner change during input blocks implicit submit',!api.fillForm({fields:{nick:'w'},submit:true}).ok && sent===2);
  reset('<div data-row-key="record-a"><button>归档</button></div>');
  let archived=0;
  document.querySelector('button').onclick=()=>archived++;
  const ref=api.snapshot().tree.split(' ')[0];
  document.querySelector('div').dataset.rowKey='record-b';
  check('virtual row reuse invalidates old ref',!api.click({target:ref}).ok && !archived);
  const fresh=api.snapshot().tree.split(' ')[0];
  check('recycled row gets new ref',fresh!==ref && api.click({target:fresh}).ok && archived===1);
}

// Control identity and scoping must hold for both direct and batched actions.
{
  reset('<section id="one" class="row"><button>归档</button><input placeholder="备注"></section>' +
        '<section id="two" class="row"><button>归档</button><input placeholder="备注"></section>');
  const log = [];
  for (const button of document.querySelectorAll('button')) {
    button.onclick = () => log.push(button.parentElement.id);
  }
  const ambiguous = api.click({target:'role=button:归档'});
  check('equally ranked actions require disambiguation', !ambiguous.ok && !ambiguous.notFound && !log.length);
  const selected = api.click({target:'text=归档', within:'#two'});
  check('scope selects second matching action', selected.ok && log.join() === 'two');
  const scoped = api.runDomBatch({steps:[
    {action:'fill', args:{target:'placeholder=备注',within:'#two',value:'B'}},
    {action:'click',args:{target:'button',within:'#two',noWait:true}},
  ]});
  check('scoped DOM batch keeps reads and writes in one row', scoped.ok && log.join() === 'two,two' &&
    !document.querySelector('#one input').value && document.querySelector('#two input').value === 'B');
  check('ambiguous field does not receive a write', !api.fill({target:'placeholder=备注',value:'wrong'}).ok &&
    document.querySelector('#one input').value === '');
  const count = log.length;
  const ref = api.snapshot().tree.split(" ")[0];
  check('wrong-scope refs are rejected', !api.click({target:ref,within:'#two'}).ok && log.length === count);
  check('missing scope cannot fall back to the page', api.click({target:'button',within:'#absent'}).notFound && log.length === count);
  check('ambiguous scope is not retryable', api.click({target:'button',within:'.row'}).ambiguous && log.length === count);
  check('explicit first-match compatibility', api.click({target:'text=归档',strict:false}).ok && log.at(-1) === 'one');
  reset('<button>确认</button><div role="dialog"><button id="confirm">确认</button></div>');
  let confirmed = false;
  document.querySelector('#confirm').onclick = () => { confirmed = true; };
  check('modal priority remains deterministic', api.click({target:'role=button:确认'}).ok && confirmed);
  reset('<button>下载</button><div id="panel"></div><iframe id="inner"></iframe>');
  const panel = document.querySelector('#panel').attachShadow({mode:'open'});
  panel.innerHTML = '<button>下载</button>';
  let downloads = 0;
  panel.querySelector('button').onclick = () => downloads++;
  check('scoped semantic search crosses shadow host', api.click({within:'#panel',target:'text=下载'}).ok && downloads === 1);
  const doc = document.querySelector('#inner').contentDocument;
  doc.body.innerHTML = '<button>下载</button>';
  doc.querySelector('button').onclick = () => downloads++;
  check('scoped CSS crosses same-origin iframe', api.click({within:'#inner',target:'button'}).ok && downloads === 2);
  reset('<span id="name">运行</span><button aria-labelledby="name"></button>');
  const named = document.querySelector('button');
  named.onclick = () => downloads++;
  api.click({target:'text=运行'});
  const before = downloads;
  document.querySelector('#name').firstChild.data = '停止';
  check('labelledby dependencies follow text updates', !api.click({target:'text=运行'}).ok &&
    api.click({target:'text=停止'}).ok && downloads === before+1);
  reset('<button id="left">甲</button><button id="right">乙</button>');
  api.click({target:'text=甲'});
  document.querySelector('#right').textContent = '甲';
  check('new match after a text update becomes ambiguous', api.click({target:'text=甲'}).ambiguous);
  document.querySelector('#left').textContent = '丙';
  check('old match disappears in the same task', api.click({target:'text=甲'}).ok);
  reset('<button>运行</button><output>0</output>' + noise.repeat(4));
  const meter = document.querySelector('output');
  document.querySelector('button').onclick = () => { meter.textContent = String(Number(meter.textContent)+1); };
  measure('12k nodes / live text click', () => api.click({target:'text=运行'}), 15);
  check('dashboard never loses or duplicates a click', meter.textContent === '100');
}
{
  reset('<section data-row-key="alpha"><button id="recycle">归档</button></section>');
  let activated = 0;
  const control = document.querySelector("#recycle");
  control.onmousedown = () => control.parentElement.dataset.rowKey = "beta";
  control.onclick = () => activated++;
  const stale = api.click({target:"#recycle"});
  check("row reassignment on mousedown stops activation", !stale.ok && stale.dispatched && !stale.notFound && !activated);
  control.onmousedown = () => control.textContent = "删除";
  check("renamed action after down is not activated", !api.click({target:"#recycle"}).ok && !activated);
  control.onmousedown = () => document.body.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;z-index:99"></div>');
  check("overlay arriving on down blocks click", !api.click({target:"#recycle"}).ok && !activated);
  reset('<div data-item-id="1"><input id="edit" placeholder="客户"></div>');
  const field = document.querySelector("#edit");
  // Offscreen WKWebView changes activeElement without delivering a focus event.
  const focusField = field.focus.bind(field);
  field.focus = (...args) => {
    focusField(...args);
    field.parentElement.dataset.itemId = "2";
  };
  const wrongWrite = api.fill({target:"#edit",value:"错误"});
  check("recycled field rejected after focus", !wrongWrite.ok && wrongWrite.dispatched && !field.value);
  reset('<div id="area"><input></div><button>搜索</button>');
  document.querySelector("button").onclick = () => activated++;
  api.fill({target:"input",within:"#area",value:"查询",enter:true});
  check("scoped enter does not search for an outside button", !activated);
  reset('<div id="a"><select><option>A</option><option>B</option></select><button>菜单</button></div>' +
        '<div id="b"><select><option>A</option><option>B</option></select><button>菜单</button></div>');
  document.querySelector("#b button").onmouseover = () => activated++;
  check("scope applies to hover", api.hover({target:"role=button:菜单",within:"#b"}).ok && activated === 1);
  check("scope applies to select", api.select({target:"select",within:"#b",value:"B"}).ok &&
    document.querySelector("#a select").value === "A" && document.querySelector("#b select").value === "B");
  check("strict CSS refuses duplicates", api.click({target:"button",strict:true}).ambiguous);
  const area = api.find({query:"",tag:"div"}).matches.find(m => m.name.includes("菜单"));
  check("scope accepts a container ref", !!area && api.click({target:"button",within:area.ref}).ok);
  reset('<button>订单</button><output>其他</output>');
  api.click({target:"text=订单"});
  document.querySelector("output").outerHTML = "<button>订单</button>";
  await Promise.resolve();
  check("async structural replacement invalidates cached results", api.click({target:"text=订单"}).ambiguous);
  reset('<button>新的订单</button><button>订单</button><button>旧的订单</button>');
  check("exact match beats two fuzzy matches", api.click({target:"text=订单"}).name === "订单");
  reset('<div id="read">' + '<span>  文本    </span>'.repeat(120) + '</div>');
  const text = document.querySelector("#read").textContent.replace(/\s+/g,' ').trim();
  check("large-container name truncation retains normalized text", api.find({tag:"div"}).matches[0].name === text.slice(0,139) + "…");
}
{
  reset('<div id="list" style="overflow:auto;width:160px;height:90px"><div style="width:520px;height:650px"></div></div>');
  const box = document.querySelector('#list');
  const go = direction => api.scroll({container:'#list', direction, amount:120, smooth:true});
  check("no wait at top or left edge", go("up").scrollY === 0 && go("left").scrollX === 0);
  // Classic scrollbars reduce both axes, unlike overlay scrollbars.
  const maxX=box.scrollWidth-box.clientWidth, maxY=box.scrollHeight-box.clientHeight;
  box.scrollTop = maxY;
  box.scrollLeft = maxX;
  check("no wait at bottom or right edge", go("bottom").atBottom && go("right").scrollX === maxX);
  const left = go('left');
  if (left.scrolling) {
    const up = go('up');
    const stale = api.scrollProgress({scrollId:left.scrollId});
    check("stale scroll receipt cannot consume next scroll", up.scrolling && !stale.ok && stale.dispatched);
    api.fx.clear();
    check("cleared scroll cannot report success", !api.scrollProgress({scrollId:up.scrollId}).ok);
  }
  box.style.direction = 'rtl';
  box.scrollLeft = 0;
  const rtl = go('left');
  check("RTL is not clamped to an LTR boundary", rtl.scrolling || rtl.scrollX < 0);
  api.fx.clear();
}
{
  const markup = '<button id="source">拖动</button><button id="dest" style="margin-left:120px">放下</button>';
  const gesture = { durationMs:0, steps:8, from:'#source', to:'#dest' };
  reset(markup + '<button>放下</button>');
  let starts=0, drops=0;
  document.querySelector('#source').ondragstart = () => starts++;
  const duplicate = api.drag({...gesture,to:'role=button:放下'});
  check("ambiguous drop target blocked before press", duplicate.ambiguous && !starts);
  reset(markup);
  const dest = document.querySelector('#dest');
  const before = dest.getBoundingClientRect();
  document.querySelector('#source').ondragstart = () => dest.style.transform = "translateX(125px)";
  dest.ondrop = () => drops++;
  const shifted = api.drag(gesture);
  check("drag follows reflow of same target", shifted.ok && drops === 1 &&
    Math.abs(shifted.to.x - before.left - before.width / 2 - 125) <= 1);
  dest.style.transform = "";
  const fixed = api.drag({...gesture, x2:before.left + before.width / 2, y2:before.top + before.height / 2});
  check("explicit drag coordinates stay fixed", !fixed.ok && fixed.dispatched && drops === 1);
  dest.style.transform = "";
  document.querySelector('#source').ondragstart = () => dest.textContent = "删除";
  const renamed = api.drag(gesture);
  check("changed drop action aborts without release", !renamed.ok && renamed.dispatched && drops === 1);
}
{
  reset('<div id="boundary"><button>显示</button></div><button>显示</button>' +
    '<div id="mask" style="position:fixed;inset:0;z-index:90"></div><span id="ticks"></span>');
  let awakened = false;
  const hit = api.waitForSignal({target:'role=button:显示',within:'#boundary',
    action:'click',geometry:true,ms:1000}).then(() => awakened = true);
  document.querySelector('#ticks').textContent = '1';
  await new Promise(resolve => setTimeout(resolve, 15));
  check("covered target ignores unrelated updates", !awakened);
  document.querySelector('#mask').remove();
  check("exposed control wakes scoped hit check", await quick(hit));
  reset('<div style="height:2200px"></div><button id="far">远处</button>');
  let pressed = false;
  document.querySelector('#far').onmousedown = () => pressed = true;
  await api.waitForSignal({target:'#far',action:'hover',geometry:true,ms:20});
  check("hit probe never scrolls or presses", !pressed && scrollY === 0);
}
{
  reset('<select id="city">' + Array.from({length:5000},(_,i) =>
    '<option value="city-' + i + '">城市' + i + '</option>').join('') + '</select>');
  const el = document.querySelector('#city');
  let seq = 0;
  measure("5k native options / select by label", () =>
    api.select({target:'#city', value:'城市' + (4999 - seq++ % 150)}), 15);
  el.options[4999].textContent = '新城区';
  const removed = api.select({target:'#city',value:'城市4999'});
  const fresh = api.select({target:'#city',value:'新城区'});
  check('option cache refreshes on same-task text edits', !removed.ok && fresh.ok && el.selectedIndex === 4999);
  el.options[4999].disabled = true;
  check('cached disabled option cannot be selected', !api.select({target:'#city',value:'新城区'}).ok);
  el.options[4999].remove();
  el.add(new Option('新城区','edited'), 1);
  check('reordered options select the new node', api.select({target:'#city',value:'新城区'}).ok &&
    el.selectedIndex === 1 && el.value === 'edited');
}
{
  reset('<select id="set"><option value="">请选择</option><option value="x">甲</option><option value="x">乙</option>' +
    '<option value="乙" label="标签丙">旧文字</option><optgroup disabled><option>不可选</option></optgroup></select>');
  const el = document.querySelector('#set');
  const choose = (value,by) => api.select({target:'#set', value, by});
  let events = [];
  el.oninput = () => events.push('input');
  el.onchange = () => events.push('change');
  check('conflicting value and label is ambiguous', !choose('乙').ok && el.selectedIndex === 0 && !events.length);
  check('repeated values do not silently select first', !choose('x').ok && !events.length);
  check('explicit label selects second identical value', choose('乙','label').ok && el.selectedIndex === 2 &&
    events.join() === 'input,change');
  check('option label attribute wins over raw text', choose('标签丙').ok && el.selectedIndex === 3);
  check('disabled optgroup cannot be selected', !choose('不可选').ok && el.selectedIndex === 3);
  check('index and explicit empty value supported', choose('2','index').ok && el.selectedIndex === 2 &&
    choose('','value').ok && el.selectedIndex === 0);
  el.multiple = true;
  events = [];
  const multi = choose(['标签丙','甲','甲'],'label');
  check('multi-select emits one input and change in DOM order', multi.ok && multi.value.join() === 'x,乙' &&
    events.join() === 'input,change' && [...el.selectedOptions].map(o=>o.index).join() === '1,3');
  check('unavailable option makes multi-select atomic', !choose(['乙','无效'],'label').ok &&
    events.length === 2 && [...el.selectedOptions].map(o=>o.index).join() === '1,3');
  check('empty array clears multiple selection', choose([]).ok && !el.selectedOptions.length);
  el.oninput = () => el.selectedIndex = 0;
  events = [];
  const rejected = choose('标签丙');
  check('selection overwritten by input is not reported as a success', !rejected.ok && rejected.dispatched && !events.length);
  reset('<button>支付</button>');
  let paid = false;
  document.querySelector('button').onclick = () => paid = true;
  check('unrelated button never clicked by select', !api.select({target:'button', value:'支付'}).ok && !paid);
}
{
  reset('<div data-row-key="a"><button role="combobox" aria-controls="countries">国家</button></div>' +
    '<div role="listbox" id="other"><div role="option">德国</div></div>');
  const trigger = document.querySelector('button');
  const args = {target:'button', value:'德国'};
  let opens=0, picks=0, wrong=0;
  document.querySelector('#other').onclick=()=>wrong++;
  trigger.onclick=()=>opens++;
  check('invalid menu choice never opens a popup', !api.select({...args,by:'index',value:'-1'}).ok && !opens);
  const initial = api.select(args);
  check('opening alone is not a successful choice', !initial.ok && initial.resumeId && opens === 1 && !wrong);
  if (initial.resumeId) {
    const pending = api.resumeInput({id:initial.resumeId,args});
    document.body.insertAdjacentHTML('beforeend','<div id="countries" role="listbox"><div role="option" data-value="de">德国</div></div>');
    document.querySelector('#countries').onclick=e=>{picks++; e.target.setAttribute('aria-selected','true');};
    const actual = api.resumeInput({id:pending.resumeId,args});
    check('deferred combo opens once and chooses only its own option', actual.ok && actual.value === 'de' &&
      opens === 1 && picks === 1 && !wrong);
    check('spent combo receipt cannot replay click', !api.resumeInput({id:pending.resumeId,args}).ok && picks === 1);
    document.querySelector('#countries').remove();
    const another = api.select(args);
    trigger.parentElement.dataset.rowKey = 'b';
    const stale = api.resumeInput({id:another.resumeId,args});
    check('popup on recycled row is rejected', !stale.ok && stale.dispatched && !stale.resumeId && picks === 1);
  }
}
{
  reset('<form data-row-key="first"><input placeholder="姓名"><button>保存</button></form>');
  const form = document.forms[0];
  let writes=0, commits=0;
  form.oninput=()=>writes++;
  form.onsubmit=e=>{ e.preventDefault(); commits++; };
  const args = {fields:{姓名:'甲',地址:'乙'},submit:true};
  const initial = api.fillForm(args);
  check('partially populated form has a continuation', initial.resumeId && writes === 1 && !commits);
  if (initial.resumeId) {
    const again = api.resumeInput({id:initial.resumeId,args});
    form.insertAdjacentHTML('beforeend','<input placeholder="地址">');
    const final = api.resumeInput({id:again.resumeId,args});
    check('resumed form fills only remaining field then submits once', final.ok && final.filledCount === 2 &&
      writes === 2 && commits === 1 && form.lastChild.value === '乙');
    form.lastChild.remove();
    const replacement = api.fillForm(args);
    form.dataset.rowKey='second';
    form.insertAdjacentHTML('beforeend','<input placeholder="地址">');
    const stopped = api.resumeInput({id:replacement.resumeId,args});
    check('resumed form will not write across reused records', !stopped.ok && stopped.dispatched &&
      writes === 3 && !form.lastChild.value && commits === 1);
  }
  reset('<input placeholder="重复"><input placeholder="重复">');
  check('explicit form locator checks equal matches', !api.fillForm({fields:{'placeholder=重复':'错误'}}).ok &&
    [...document.querySelectorAll('input')].every(el => !el.value));
}
{
  const markup = Array.from({length:600}, (_,i) =>
    '<label for="f'+i+'">字段'+i+'</label><input id="f'+i+'">').join('');
  reset('<form>'+markup+'<output>0</output></form>');
  const meter = document.querySelector('output');
  let changes = 0;
  document.forms[0].oninput = () => meter.textContent = String(++changes);
  const fields = Object.fromEntries(Array.from({length:12},(_,i) => ['字段'+(i*47),'填入'+i]));
  measure('600 controls / 12 inputs with live validation',()=>api.fillForm({fields}),5);
  check('live validation receives each write once', changes === 600 &&
    document.querySelector('#f517').value === '填入11');
  reset('<span id="a">旧字段</span><input placeholder="开始"><input aria-labelledby="a">');
  document.querySelector('input').oninput = () => document.querySelector('#a').textContent = '新字段';
  check('live ARIA field name invalidates index', api.fillForm({fields:{开始:'A',新字段:'B'}}).ok &&
    document.querySelector('input:last-child').value === 'B');
}
{
  reset('<form><input value="原值"><button>保存</button></form>');
  const form = document.forms[0], el = form.querySelector('input');
  let submits=0, writes=0, changes=0;
  form.onsubmit=e=>{e.preventDefault();submits++;};
  el.oninput=()=>writes++;
  el.onchange=()=>changes++;
  el.onbeforeinput=e=>e.preventDefault();
  const canceled = api.fill({target:'input',value:'拒绝',enter:true});
  check('beforeinput cancellation blocks write, change and submission', !canceled.ok && canceled.dispatched &&
    !writes && !changes && !submits && el.value === '原值');
  el.onbeforeinput = null;
  el.onkeydown = e => { if (e.key === 'Enter') form.requestSubmit(); };
  const handled = api.fill({target:'input',value:'成功',enter:true});
  check('keydown requesting submit does not submit twice', handled.ok && writes===1 && changes===1 && submits===1);
  reset('<form id="other"><button>保存</button></form><input form="other">');
  document.forms[0].onsubmit=e=>{e.preventDefault();submits++;};
  check('enter finds external form owner', api.fill({target:'input',value:'填写',enter:true}).ok && submits===2);
  reset('<input type="number" value="42">');
  check('invalid numeric fill preserves previous value', !api.fill({target:'input',value:'无效'}).ok &&
    document.querySelector('input').value === '42');
  reset('<input><button>搜索</button><button>查询</button>');
  let hits=0;
  for (const b of document.querySelectorAll('button')) b.onclick=()=>hits++;
  check('ambiguous search fallback never clicks the first button', !api.fill({target:'input',value:'内容',enter:true}).ok && !hits);
  reset('<form><input placeholder="原始"><button>保存</button></form>');
  const args={fields:{原始:'甲',补充:'乙'},submit:true};
  const partial=api.fillForm(args);
  document.querySelector('input').value='用户修改';
  document.forms[0].insertAdjacentHTML('beforeend','<input placeholder="补充">');
  const interrupted=partial.resumeId && api.resumeInput({id:partial.resumeId,args});
  check('resumed form respects edits to completed fields', interrupted && !interrupted.ok && interrupted.dispatched &&
    !document.forms[0].lastChild.value);
}
{
  reset('<div role="listbox"><div role="option" aria-selected="false">尚未确认</div></div>');
  const item = document.querySelector('[role=option]');
  let tries = 0;
  item.onclick=()=>tries++;
  const args={target:'[role=listbox]', value:'尚未确认'};
  const start = api.select(args);
  const pending = start.resumeId && api.resumeInput({id:start.resumeId,args});
  check('popup does not replay while awaiting confirmation', pending?.resumeId && tries === 1);
  item.setAttribute('aria-selected','true');
  check('popup reports success after confirmation', pending && api.resumeInput({id:pending.resumeId,args}).ok && tries === 1);
  reset('<button aria-haspopup="listbox" aria-controls="country">国家</button><div id="country" role="listbox"><div role="option">新加坡</div></div>');
  document.querySelector('#country').onclick=e=>{
    document.querySelector('button').textContent=e.target.textContent;
    e.currentTarget.remove();
  };
  check('menu button label can reflect confirmed selection', api.select({target:'button',value:'新加坡'}).ok);
  reset('<div id="panel"><button aria-haspopup="listbox" aria-controls="outside">国家</button></div>' +
    '<div id="outside" role="listbox"><div role="option">新加坡</div></div>');
  document.querySelector('#outside').onclick=()=>tries++;
  check('popup cannot escape an explicit boundary', !api.select({target:'button',within:'#panel',value:'新加坡'}).ok && tries === 1);
}
{
  reset('<form id="a"><input id="contact" placeholder="联系人"></form><form id="b"></form>');
  const field = document.querySelector('#contact');
  const ref = api.snapshot().tree.split(' ')[0];
  field.placeholder = '收款人';
  check("ref rejects relabelled input", !api.fill({target:ref,value:'错误'}).ok && !field.value);
  const renamed = api.snapshot().tree.split(' ')[0];
  check("changed label gets a fresh field ref", renamed !== ref && api.fill({target:renamed,value:'正确'}).ok);
  document.querySelector('#b').append(field);
  check("ref rejects a changed form owner", !api.fill({target:renamed,value:'错误'}).ok && field.value === '正确');
  const moved = api.snapshot().tree.split(' ')[0];
  field.type = 'password';
  check("ref rejects a reused field with changed input type", !api.fill({target:moved,value:'错误'}).ok);
  reset('<input type="password" value="secretMarker"><input autocomplete="one-time-code" value="otpMarker">' +
    '<input autocomplete="cc-number" value="cardMarker"><input value="ordinaryMarker">');
  for (const [name,result] of [['snapshot',api.snapshot()],['extract',api.extract({kind:'forms'})]]) {
    check(name + ' hides secret field previews', !/secretMarker|otpMarker|cardMarker/.test(result.tree) &&
      result.tree.includes('ordinaryMarker'));
  }
  reset('<div id="host" data-row-key="A"></div>');
  const host = document.querySelector('#host');
  const shadow = host.attachShadow({mode:'open'});
  shadow.innerHTML = '<button>保存</button>';
  const save = api.snapshot().tree.split(' ')[0];
  let activations=0;
  shadow.querySelector('button').onclick=()=>activations++;
  host.dataset.rowKey='B';
  check('ref honors keyed ancestor across shadow boundary', !api.click({target:save}).ok && !activations);
  reset('<div data-row-key="one"><iframe></iframe></div>');
  const frame = document.querySelector('iframe');
  frame.contentDocument.body.innerHTML = '<button>保存</button>';
  const inFrame = api.snapshot().tree.split(' ')[0];
  frame.contentDocument.querySelector('button').onclick=()=>activations++;
  frame.parentElement.dataset.rowKey='two';
  check('ref honors keyed ancestor across frame boundary', !api.click({target:inFrame}).ok && !activations);
}
{
  reset('<section id="panel"><button>复核</button><button>提交</button></section>');
  const full = api.snapshot();
  const filtered = api.snapshot({filter:'提交',diff:true});
  const again = api.snapshot({diff:true});
  check("filtered reads preserve independent diff baselines", !filtered.diff && again.diff?.unchanged===2 &&
    !again.diff.added && !again.diff.removed && again.tree === '(无变化)');
  const area = document.querySelector('#panel');
  area.prepend(area.lastChild);
  const changed = api.snapshot({diff:true});
  check("reordered buttons report current order with the same ids", changed.diff?.reordered &&
    changed.tree === full.tree.split('\n').reverse().join('\n'));
  const cutoff = api.snapshot({maxChars:3});
  check("truncated lines do not issue hidden refs", cutoff.truncated && !cutoff.count && !cutoff.refCount &&
    !api.click({target:full.tree.split(' ')[0]}).ok);
  reset('<section id="rows"><p>相同</p><p>相同</p></section>');
  const opts = {selector:'#rows', interactive:false};
  api.snapshot(opts);
  document.querySelector('p').remove();
  const delta = api.snapshot({...opts,diff:true});
  check("diff preserves repeated text multiplicity", delta.tree.includes('- [p]') && delta.diff.removed === 2);
  reset('<label for="name">外部姓名</label><input id="name"><div id="shell"></div><iframe></iframe>');
  const shadow = document.querySelector('#shell').attachShadow({mode:'open'});
  shadow.innerHTML='<label for="name">内部姓名</label><input id="name">';
  const doc = document.querySelector('iframe').contentDocument;
  doc.body.innerHTML='<label for="name">框架姓名</label><input id="name">';
  const names = () => api.find({role:'textbox',query:'姓名'}).matches.map(item=>item.name);
  check("label indexes are local to each document and shadow tree", names().sort().join() ===
    ['内部姓名','外部姓名','框架姓名'].sort().join());
  shadow.querySelector('label').textContent='新的姓名';
  check("name index refreshes on same-task label updates", names().includes('新的姓名') &&
    api.snapshot({filter:'新的姓名'}).count === 1);
}
{
  reset('<button>区外</button><div id="box" class="row" style="height:50px;width:140px;overflow:auto">' +
    '<button style="display:block;height:30px;width:110px">第一项</button><div style="height:80px"></div>' +
    '<button style="display:block;height:32px;width:110px">第二项</button></div><div class="row"><button>区外</button></div>');
  const box = document.querySelector('#box');
  const view = () => api.find({role:"button",within:"#box",viewport:true}).matches;
  check("find intersects unique container and viewport", view().length === 1 && view()[0]?.name === "第一项");
  check("viewport snapshot omits clipped controls", !api.snapshot({viewport:true}).tree.includes("第二项"));
  check("find rejects ambiguous or missing boundaries", api.find({within:".row",role:"button"}).ambiguous &&
    api.find({within:"#missing",role:"button"}).notFound);
  box.scrollTop = 15;
  check("find returns only the visible slice of a scrolled control", view()[0]?.rect.height === 15 &&
    view()[0]?.rect.y === Math.round(box.getBoundingClientRect().top));
  api.som({show:true});
  const boxes = document.querySelector('#__wise-auto-som-root').shadowRoot.querySelectorAll('.box');
  check("overlay clips to the same visible slice", boxes.length === 3 && [...boxes].some(b => b.style.height === "15px"));
  api.som({show:false});
  box.scrollTop = 1000;
  check("scroll changes visible targets immediately", view().length === 1 && view()[0]?.name === "第二项");
  box.style.opacity = "0";
  check("transparent ancestors hide controls from viewport", view().length === 0);
}
{
  reset('<div id="host" style="height:30px;overflow:hidden"></div>' +
    '<iframe style="height:60px;width:220px;border:5px solid;transform:scale(.8);transform-origin:0 0"></iframe>');
  const shadow = document.querySelector('#host').attachShadow({mode:'open'});
  shadow.innerHTML = '<button>影子可见</button><div style="height:40px"></div><button>影子隐藏</button>';
  const doc = document.querySelector('iframe').contentDocument;
  doc.body.innerHTML = '<button>框架可见</button><div style="height:90px"></div><button>框架隐藏</button>';
  const inside = api.find({role:'button',viewport:true}).matches;
  check("viewport clips shadow hosts and scaled frame contents", inside.length === 2 &&
    inside.every(item => item.name.endsWith("可见")));
  doc.body.style.margin = '0';
  doc.body.innerHTML = '<iframe style="width:180px;height:45px;border:2px solid"></iframe>';
  const nested = doc.querySelector('iframe');
  nested.contentDocument.body.innerHTML = '<button>嵌套可见</button><div style="height:60px"></div><button>嵌套隐藏</button>';
  const hits = api.find({role:'button',query:'嵌套',viewport:true}).matches;
  check("nested frame clipping uses top-level coordinates", hits.length === 1 && hits[0].name === '嵌套可见');
  const oldRef = hits[0]?.ref;
  nested.remove();
  check("detached frame references are invalid", oldRef && !api.click({target:oldRef}).ok);
}
{
  reset('<div id="tree"><input value="初始"><button id="b">原名</button><div id="late"></div>' +
    '<span></span>'.repeat(620) + '</div>');
  const tree = () => api.snapshot({selector:'#tree',viewport:true}).tree;
  check("large viewport indexes initial controls", tree().includes("原名"));
  document.querySelector('#b').textContent = "新名";
  document.querySelector('input').value = "新值";
  check("cached traversal reads live names and values", tree().includes("新名") && tree().includes("新值"));
  document.querySelector('#b').hidden = true;
  document.querySelector('#tree').insertAdjacentHTML('afterbegin','<button>新增</button>');
  check("synchronous mutations refresh viewport traversal", !tree().includes("新名") && tree().includes("新增"));
  document.querySelector('#late').attachShadow({mode:'open'}).innerHTML = '<button>影子新增</button>';
  check("new shadow root invalidates cached traversal without a mutation record", tree().includes("影子新增"));
}
{
  const section = n => '<section style="height:165px"><input placeholder="字段' + n + '">' +
    '<a style="display:block;width:130px;height:36px" href="https://example.org/' + n + '">商品详细信息' + n + '</a>' +
    '<button>下单' + n + '</button><table><tr><td>价格' + n + '</td></tr></table></section>';
  reset('<main><div id="clip" style="overflow:auto;height:165px">' +
    '<span></span>'.repeat(4600) + section(1) + section(2) + '</div></main>');
  const clip = document.querySelector('#clip');
  for (const n of [1, 2]) {
    clip.scrollTop = (n - 1) * 165;
    for (const kind of ['forms','links','cards','detail','tables']) {
      const data = api.extract({kind,viewport:true});
      const body = data.tree ?? data.content;
      const expected = ({forms:'字段',links:'商品详细信息',cards:'商品详细信息',detail:'下单',tables:'价格'})[kind];
      check(kind + " viewport extraction after scan budget, page " + n,
        data.count === 1 && body.includes(expected + n));
    }
  }
}
{
  reset('<label><span>地区</span><span aria-hidden="true">*</span><select><option>广东</option><option>北京</option></select></label>' +
    '<label>说明<textarea>历史内容</textarea></label>' +
    '<div style="height:120px;width:300px"><a href="/help">帮助</a> <a href="/login">登录</a> 详细使用手册</div>');
  const snap = api.snapshot().tree;
  check("field names exclude wrapped controls and decoration", api.find({role:'combobox'}).matches[0]?.name === '地区' &&
    api.find({tag:'textarea'}).matches[0]?.name === '说明');
  check("adjacent links retain distinct labels", snap.includes('[link] "帮助"') && snap.includes('[link] "登录"'));
}
{
  reset('<div id="card" role="button" aria-label="查看" style="width:220px;height:60px;position:relative">' +
    '<button style="position:absolute;inset:0 50px">删除</button></div>');
  const card = document.querySelector('#card'), del = card.querySelector('button');
  const dry = api.click({target:'#card',dryRun:true});
  check("native click point avoids nested actions", dry.ok && document.elementFromPoint(dry.x,dry.y) === card);
  del.style.inset='0';
  check("covered parent does not target a different action", !api.click({target:'#card',dryRun:true}).ok);
  reset('<div style="height:1500px"></div><button style="display:block;height:70px;width:180px">定位</button><div style="height:1500px"></div>');
  const target = document.querySelector('button');
  window.scrollTo(0,target.offsetTop+43);
  const before = scrollY;
  const point = api.click({target:'button'});
  check("partially visible target does not recenter page", point.ok && scrollY === before && point.y > 0 && point.y < 27);
  reset('<div style="height:50px;overflow:auto"><button style="width:130px;height:200px">滚动</button></div>');
  const panel = document.querySelector('div');
  panel.scrollTop = 149;
  const inside = api.click({target:'button'});
  check("nested scrollport preserves current scroll position", inside.ok && panel.scrollTop === 149 &&
    inside.y >= panel.offsetTop && inside.y < panel.offsetTop + 50);
}
{
  for (const [phase,forbidden] of [
    ['pointerover','mouseover'],['mousedown','focus'],['focus','pointerup'],['pointerup','mouseup'],['mouseup','click'],
  ]) {
    reset('<section data-row-key="before"><button>保存</button></section>');
    const el = document.querySelector('button');
    const events = [];
    // Offscreen WebKit can set activeElement without firing focus.
    const focus = el.focus.bind(el);
    el.focus = (...args) => {
      focus(...args);
      if (!events.includes('focus')) el.dispatchEvent(new FocusEvent('focus'));
    };
    for (const name of ['pointerover','mouseover','mousedown','focus','pointerup','mouseup','click']) {
      el.addEventListener(name,()=>{
        events.push(name);
        if (phase===name) el.parentElement.dataset.rowKey='after';
      });
    }
    const result=api.click({target:'button'});
    check(phase+' changes row before '+forbidden, result.stopBatch && result.dispatched &&
      events.includes(phase) && !events.includes(forbidden) && !events.includes('click'));
  }
  for (const phase of ['mouseover','pointerdown','click']) {
    reset('<div data-row-key="original"><button>确认</button></div>');
    const el = document.querySelector('button');
    let down = 0, press = 0, click = 0, cancel = 0;
    el.addEventListener('pointerdown', () => down++);
    el.addEventListener('mousedown', () => press++);
    el.addEventListener('click', () => click++);
    el.addEventListener('pointercancel', () => cancel++);
    el.addEventListener(phase, () => el.parentElement.dataset.rowKey = 'next');
    const result = api.click({target:'button',double:true});
    check(phase + " cannot dispatch to a recycled row", !result.ok && result.dispatched &&
      down === Number(phase !== 'mouseover') && press === Number(phase === 'click') &&
      click === Number(phase === 'click') && cancel === Number(phase === 'pointerdown'));
  }
  reset('<button>取消鼠标兼容事件</button>');
  const btn = document.querySelector('button');
  const log = [];
  btn.onpointerdown = e => e.preventDefault();
  for (const event of ['mousedown','mouseup','pointerup','click']) btn.addEventListener(event,()=>log.push(event));
  check("cancelled pointerdown suppresses compatibility mouse events", api.click({target:'button'}).ok &&
    log.join() === 'pointerup,click');
}
{
  reset('<style>.panel a {display:none} @media (min-width:1px) { .panel:hover a {display:block} }' +
    '[title=":hover"] {color:red}</style><div class="panel"><button id="a">甲</button><a href="#a">详情甲</a></div>' +
    '<div class="panel"><button id="b">乙</button><a href="#b">详情乙</a></div>');
  const sheet = document.querySelector("style").sheet;
  const rules = () => [...sheet.cssRules].map(r=>r.cssText).join();
  const before = rules();
  const a = document.querySelector("#a");
  const events = [];
  for (const kind of ['pointerenter','mouseenter','mousemove','mouseout','mouseleave']) {
    a.addEventListener(kind,e=>events.push([kind,e.relatedTarget?.id]));
  }
  const prep = api.hover({target:'#a',nativeProbe:true});
  check("hover probe has no JS side effects", prep.ok && events.length === 0 && rules() === before);
  const first = api.finishHover?.({id:prep.id});
  check("hover fallback reveals only the active menu", first?.hoverMode === 'simulated-css' && !first.nativeHover &&
    api.find({role:'link'}).matches.map(m=>m.name).join() === '详情甲');
  check("hover cannot finalize twice", api.finishHover?.({id:prep.id})?.ok === false);
  api.hover({target:'#a'});
  api.hover({target:'#b'});
  check("repeated hover moves without duplicate enter, then leaves", events.map(e=>e[0]).join() ===
    'pointerenter,mouseenter,mousemove,mousemove,mouseout,mouseleave' && events.at(-1)[1] === 'b');
  check("second menu replaces first and quoted selectors are untouched",
    api.find({role:'link'}).matches.map(m=>m.name).join() === '详情乙' && sheet.cssRules[2].selectorText === '[title=":hover"]');
  api.fx.clear();
  check("takeover restores exact authored hover rules", rules() === before && !api.find({role:'link'}).count &&
    ![...document.querySelectorAll('*')].some(node=>node.getAttributeNames().some(k=>k.startsWith('data-wise-hover-'))));
  // Offscreen WebKit has no native cursor. Replay the listener inputs from
  // resizing a live tab, then a physical move, a press and a wheel event.
  const listen = document.addEventListener, handlers = new Map();
  document.addEventListener = function(type, fn, options) {
    if (['pointermove','pointerdown','wheel'].includes(type)) handlers.set(type,fn);
    return listen.call(this,type,fn,options);
  };
  try {
    const stationary = {type:'pointermove',isTrusted:true,pointerType:'mouse',buttons:0,movementX:0,movementY:0};
    api.hover({target:'#a'});
    handlers.get('pointermove')?.({...stationary,clientX:509,clientY:812});
    handlers.get('pointermove')?.({...stationary,clientX:198,clientY:404});
    check('stationary pointer during tab resize preserves hover', api.find({role:'link'}).count === 1);
    for (const type of ['pointermove','pointerdown','wheel']) {
      api.hover({target:'#a'});
      handlers.get(type)?.({...stationary,type,movementX:type === 'pointermove' ? 1 : 0});
      check('manual takeover clears hover on ' + type, rules() === before && !api.find({role:'link'}).count);
    }
  } finally {
    delete document.addEventListener;
    api.fx.clear();
  }
  const stale = api.hover({target:'#a',nativeProbe:true});
  a.textContent = '改名';
  check("hover verification rejects a recycled target", api.finishHover?.({id:stale.id})?.ok === false);
  api.hover({target:'#a'});
  const liveRule = sheet.cssRules[1].cssRules[0];
  liveRule.selectorText = '.page-update a';
  api.fx.clear();
  check("hover cleanup preserves page CSS updates", liveRule.selectorText === '.page-update a');
}
{
  reset('<div data-row-key="a"><button id="over" aria-controls="linked">更多</button>' +
    '<a id="linked" href="#view" hidden>查看详情</a></div>');
  const el=document.querySelector('#over'),panel=document.querySelector('#linked');
  const hover=()=>api.hover({target:'#over',snapshot:true});
  const pending=hover();
  check("hover observes the linked panel before the snapshot",pending.hoverStatus==="pending");
  panel.hidden=false;
  panel.setAttribute('aria-busy','true');
  const busy=api.hoverSnapshot({hoverId:pending.hoverId});
  check("busy hover remains pending with an observation token",busy.panelPending && !!busy.pageToken);
  check("hover snapshot receipt is single-use",api.hoverSnapshot({hoverId:pending.hoverId}).stopBatch);
  panel.removeAttribute('aria-busy');
  const ready=hover();
  check("visible linked panel reads immediately",ready.hoverStatus==="ready" &&
    api.hoverSnapshot({hoverId:ready.hoverId}).tree.includes('查看详情'));
  const rebound=hover();
  el.parentElement.dataset.rowKey='b';
  check("new occupant cannot satisfy a pending hover read",api.hoverSnapshot({hoverId:rebound.hoverId}).stopBatch);
  const relink=hover();
  el.setAttribute('aria-controls','other');
  check("relinked control stops a pending hover read",api.hoverSnapshot({hoverId:relink.hoverId}).stopBatch);
  api.fx.clear();
  let mouseEvents=0;
  el.onpointerover=()=>el.parentElement.dataset.rowKey='c';
  el.onmouseover=el.onmousemove=()=>mouseEvents++;
  const aborted=hover();
  check("hover rebind before compatibility events stops immediately",aborted.stopBatch && !mouseEvents);
  el.onpointerover=null;
  const cancelled=hover();
  api.fx.clear();
  check("clearing a simulated hover cancels its snapshot",api.hoverSnapshot({hoverId:cancelled.hoverId}).stopBatch);
}
{
  reset('<style>#outer:hover { outline:1px solid blue }</style><div id="outer"></div>');
  const outer = document.querySelector('#outer');
  const inner = outer.attachShadow({mode:'open'});
  inner.innerHTML = '<style>.menu span { display:none } .menu:hover span {display:block}</style>' +
    '<div class="menu"><button>菜单</button><span>明细</span></div>';
  const outerRule = document.querySelector('style').sheet.cssRules[0];
  const original = outerRule.selectorText;
  const inside = inner.querySelector('span');
  check('simulated hover crosses open shadow roots', api.hover({target:'role=button:菜单'}).ok &&
    inside.getClientRects().length === 1 && getComputedStyle(outer).outlineStyle === 'solid');
  inner.querySelector('button').remove();
  await Promise.resolve();
  check('removing a hovered control releases both style scopes', !inside.getClientRects().length &&
    outerRule.selectorText === original && !outer.getAttributeNames().some(n=>n.startsWith('data-wise-hover-')));
  reset('<iframe style="width:300px;height:100px"></iframe>');
  const doc = document.querySelector('iframe').contentDocument;
  doc.body.innerHTML = '<style>span {display:none} div:hover span {display:block}</style>' +
    '<div><button>框架菜单</button><span>选项</span></div>';
  const hover = api.hover({target:'role=button:框架菜单'});
  check('frame hover uses its own stylesheet', hover.ok && doc.querySelector('span').getClientRects().length === 1);
  const probe = api.hover({target:'role=button:框架菜单',nativeProbe:true});
  api.fx.clear();
  check('takeover cancels pending probe and restores frame styles', !api.finishHover?.({id:probe.id})?.ok &&
    !doc.querySelector('span').getClientRects().length);
}
{
  reset('<button id="save">保存</button><input id="next">');
  const original = api.snapshot().tree.split(' ')[0];
  const press = () => api.click({target:original});
  const save = document.querySelector('#save');
  let hits = 0;
  save.onclick = () => hits++;
  history.replaceState({metadata:true}, '', location.href);
  check('history metadata does not invalidate live refs', press().ok && hits === 1);
  const job = api.runAction({method:'click', args:{target:'#late'}});
  history.pushState({}, '', '#order-two');
  check('SPA navigation expires refs even when a row is reused', !press().ok && hits === 1);
  check('SPA navigation resets snapshot baseline', !api.snapshot({diff:true}).diff);
  history.replaceState({}, '', '#order-three');
  save.id = 'late';
  const rejected = api.runAction({method:'click',args:{target:'#late'},scope:job.retryScope});
  check('retry checks route before dispatch', rejected.pageChanged && rejected.stopRetry && hits === 1);
  save.onpointerdown = () => history.replaceState({}, '', '#order-four');
  check('route change on down stops activation', api.click({target:'#late'}).pageChanged && hits === 1);
  save.onpointerdown = null;
  save.onclick = () => history.pushState({}, '', '#order-five');
  const group = api.runDomBatch({steps:[
    {action:'click',args:{target:'#late',noWait:true}},
    {action:'fill',args:{target:'#next',value:'不应写入'}},
  ]});
  check('coalesced actions stop on unexpected navigation', !group.ok && group.results[0].ok &&
    group.results[1].pageChanged && !document.querySelector('#next').value);
}
{
  reset('<form><input placeholder="用户"><input placeholder="地址"><button>提交</button></form>');
  const [first,last] = document.querySelectorAll('input');
  let submitted = 0;
  document.querySelector('form').onsubmit = e => {e.preventDefault(); submitted++};
  first.oninput = () => history.pushState({}, '', '#different-user');
  const form = api.fillForm({fields:{用户:'小王',地址:'不应写入'},submit:true});
  check('sync route changes prevent remaining form writes and submit', form.pageChanged &&
    first.value === '小王' && !last.value && !submitted);
  first.oninput = null;
  last.remove();
  const args = {fields:{用户:'小李',地址:'不应写入'},submit:true};
  const waiting = api.runAction({method:'fillForm',args});
  history.pushState({}, '', '#new-user');
  first.after(last);
  const resume = api.runAction({method:'resumeInput',args:{id:waiting.resumeId,args},scope:waiting.retryScope});
  check('route change invalidates partial form continuation', waiting.resumeId &&
    resume.pageChanged && !last.value && !submitted);
}
{
  for (const event of ['focus','beforeinput','input','change']) {
    reset('<form><input id="reuse"><button>提交</button></form>');
    const field = document.querySelector('#reuse');
    let submits = 0, changes = 0;
    field.form.onsubmit = e => { e.preventDefault(); submits++; };
    field.addEventListener('change', () => changes++);
    const switchRecord = () => history.pushState({}, '', '#reuse-' + event);
    // Offscreen WKWebView can focus an element without sending a focus event.
    if (event === 'focus') field.focus = () => {
      HTMLInputElement.prototype.focus.call(field);
      switchRecord();
    };
    else field.addEventListener(event, switchRecord);
    const res = api.fill({target:'#reuse',value:'原记录',enter:true});
    const written = event === 'input' || event === 'change';
    check('route change during ' + event + ' prevents writes or submit on reused field',
      res.pageChanged && !submits && changes === Number(event === 'change') &&
      field.value === (written ? '原记录' : ''));
  }
  reset('<form><input placeholder="收件人"><button>发送</button></form>');
  const button = document.querySelector('button');
  button.onpointerdown = () => history.replaceState({}, '', '#reused-button');
  const partial = api.fillForm({fields:{收件人:'小王'},submit:true});
  check('interrupted submit retains page change and write count',
    partial.pageChanged && partial.filledCount === 1 && !partial.submitted);
  reset('<input id="key" value="A">');
  const field = document.querySelector('#key');
  field.setSelectionRange(1,1);
  field.onbeforeinput = () => history.pushState({}, '', '#key-route');
  const key = api.press({target:'#key',key:'Backspace'});
  check('key default edit stops when beforeinput changes route', key.pageChanged && field.value === 'A');
}
{
  reset('<section data-row-key="private-record"><button id="blocked" disabled>保存</button></section>');
  const button = document.querySelector('button');
  const args = {target:'#blocked'};
  const miss = api.runAction({method:'click',args});
  check('retry token keeps record identity in the page', miss.notFound && !!miss.retryScope &&
    !JSON.stringify(miss).includes('private-record'));
  let clicks = 0;
  button.onclick=()=>clicks++;
  button.disabled=false;
  check('same control can resume once',api.runAction({method:'click',args,scope:miss.retryScope}).ok &&
    api.runAction({method:'click',args,scope:miss.retryScope}).stopBatch && clicks===1);
  button.disabled=true;
  const pending = api.runAction({method:'click',args});
  for (let n=0;n<40;n++) api.runAction({method:'click',args});
  button.disabled=false;
  check('evicted retry cannot silently rediscover a control',
    api.runAction({method:'click',args,scope:pending.retryScope}).stopBatch && clicks===1);
  reset('<form><input id="edit" disabled></form><form></form>');
  const edit = document.querySelector('input');
  const fill = {method:'fill',args:{target:'#edit',value:'写入'}};
  const initial=api.runAction(fill);
  document.forms[1].append(edit);
  edit.disabled=false;
  check('retry detects a new form owner even when identity attributes stay the same',
    api.runAction({...fill,scope:initial.retryScope}).stopBatch && !edit.value);
  reset('<section data-row-key="one"><div id="box" hidden style="height:40px;overflow:auto"><div style="height:500px"></div></div></section>');
  const scroll = {method:'scroll',args:{container:'#box',amount:50}};
  const waiting = api.runAction(scroll);
  const box = document.querySelector('#box');
  box.parentElement.dataset.rowKey='two';
  box.hidden=false;
  check('hidden scroll container is pinned while waiting',
    api.runAction({...scroll,scope:waiting.retryScope}).stopBatch && box.scrollTop===0);
  reset('<div data-record-id="1"><button id="src">起点</button></div>');
  const drag = {method:'drag',args:{from:'#src',to:'#missing',durationMs:0}};
  const start = api.runAction(drag);
  document.querySelector('#src').parentElement.dataset.recordId='2';
  document.body.insertAdjacentHTML('beforeend','<button id="missing">终点</button>');
  check('drag source cannot switch records while destination mounts',
    api.runAction({...drag,scope:start.retryScope}).stopBatch);
  reset('<form><section data-row-key="one"><input id="first" placeholder="甲"><input placeholder="乙"></section></form>');
  const first = document.querySelector('#first');
  first.oninput=()=>first.parentElement.dataset.rowKey='two';
  const partial=api.fillForm({fields:{甲:'一',乙:'二'}});
  check('form halts and counts a committed edit before a row change',
    partial.stopBatch && partial.filledCount===1 && first.value==='一' && !first.nextElementSibling.value);
}
{
  const table = '<table><tbody>' +
    '<tr><td><span>A-1</span>0</td><td><button>编辑</button></td></tr>' +
    '<tr><td><span>A-</span><b>1</b></td><td><button>编辑</button><input placeholder="备注"></td></tr>' +
    '<tr style="opacity:0"><td>A-1</td><td><button>编辑</button></td></tr>' +
    '<tr><td><span style="opacity:0">A-1</span></td><td><button>编辑</button></td></tr></tbody></table>';
  reset(table);
  const row=document.querySelectorAll('tr')[1], label=row.cells[0], button=row.querySelector('button');
  let log=[];
  document.querySelectorAll('tr button').forEach((el,i)=>el.onclick=()=>log.push(i));
  const within='row=A-1', target='role=button:编辑';
  check("visible whole-cell identifier selects one exact row", api.click({within,target}).ok && log.join()==='1');
  check("row scope preserves case and never broadens empty text",
    api.click({within:'row=a-1',target}).notFound && !api.click({within:'row=',target}).ok && log.length===1);
  const snap=api.snapshot({within,summary:true});
  check("row snapshot has local excerpt and only local refs",snap.ok && snap.refCount===2 &&
    !snap.excerpt.includes('A-10') && snap.excerpt.includes('A-1'));
  check("different region snapshots have independent deltas",!api.snapshot({within:'row=A-10',diff:true}).diff &&
    api.snapshot({within,diff:true}).tree==='(无变化)');
  check("two simultaneous region specifications rejected", !api.snapshot({within,selector:'body'}).ok);
  const match=api.find({within,role:'button'});
  check("scoped find pins the actual row", match.ok && match.count===1);
  const ref=match.matches?.[0]?.ref;
  label.textContent='A-2';
  check("unkeyed row replacement invalidates scoped ref", !api.click({target:ref}).ok && log.length===1);
  label.textContent='A-1';
  button.onpointerdown=()=>label.textContent='B';
  const aborted=api.click({within,target});
  check("row relabel during pointerdown suppresses click", aborted.stopBatch && log.length===1);
  label.textContent='A-1';
  const edit=row.querySelector('input');
  edit.onfocus=()=>label.textContent='B';
  // Offscreen WebKit may change activeElement without emitting focus.
  const focus=edit.focus.bind(edit);
  edit.focus=(...args)=>{
    focus(...args);
    if (label.textContent==='A-1') edit.dispatchEvent(new FocusEvent('focus'));
  };
  check("focus cannot retarget a scoped write", !api.fill({within,target:'input',value:'错误'}).ok && !edit.value);
  label.textContent='A-1';
  row.after(row.cloneNode(true));
  check("duplicate record blocked even with first-match requested",api.click({within,target,strict:false}).ambiguous &&
    api.find({within,role:'button'}).ambiguous && api.snapshot({within}).ambiguous && log.length===1);
  row.insertCell().textContent='西湖区';
  row.nextElementSibling.insertCell().textContent='江干区';
  button.onpointerdown=null;
  check("two visible labels select one record",api.click({within,also:'西湖区',target}).ok && log.join()==='1,1');
  check("wrong or empty secondary evidence never broadens the search",
    !api.click({within,also:'西湖',target}).ok && !api.click({within,also:'',target}).ok &&
    !api.click({also:'西湖区',target,strict:false}).ok && log.length===2);
  const pinned=api.find({within,also:'西湖区',role:'button'}).matches[0].ref;
  row.cells[2].textContent='变更';
  check("a ref requires the second label to remain valid",!api.click({target:pinned}).ok && log.length===2);
  row.cells[2].textContent='西湖区';
  button.onpointerdown=()=>row.cells[2].textContent='变更';
  check("secondary label changes block activation",api.click({within,also:'西湖区',target}).stopBatch && log.length===2);
  reset('<ul><li><span>上级</span><button>详情</button><ul><li><span>下级</span><button>详情</button></li></ul></li>' +
    '<li>直接标签<button>详情</button></li></ul><section><h2>发货地址</h2><input></section>' +
    '<div role="dialog"><h2>复核申请</h2><button>确定</button></div>');
  const nested=[];
  document.querySelectorAll('button').forEach((el,i)=>el.onclick=()=>nested.push(i));
  check("nested items never steal an outer action",api.click({within:'item=上级',target:'button'}).ok &&
    api.click({within:'item=下级',target:'text=详情'}).ok && nested.join()==='0,1');
  check("item recognizes direct text beside controls",api.click({within:'item=直接标签',target:'button'}).ok &&
    nested.join()==='0,1,2');
  check("group and dialog use their visible titles",api.fill({within:'group=发货地址',target:'input',value:'西湖'}).ok &&
    api.click({within:'dialog=复核申请',target:'button'}).ok && nested.join()==='0,1,2,3');
  reset('<div id="host"></div><iframe></iframe>');
  const shadow=document.querySelector('#host').attachShadow({mode:'open'});
  shadow.innerHTML='<article><span>引号 &quot;] #1 &gt;&gt; text=x</span><button>详情</button></article>';
  const frame=document.querySelector('iframe').contentDocument;
  frame.body.innerHTML='<div class="card"><span>张三</span><button>查看</button></div>';
  const actions=[];
  shadow.querySelector('button').onclick=()=>actions.push('shadow');
  frame.querySelector('button').onclick=()=>actions.push('frame');
  check("literal names tolerate selector punctuation in shadow DOM",
    api.click({within:'item=引号 "] #1 >> text=x',target:'button'}).ok && actions.join()==='shadow');
  check("custom regions cross same-origin frame boundaries",
    api.click({within:'css=.card >> text=张三',target:'button'}).ok && actions.join()==='shadow,frame');
  reset('<article><span>可选方案</span><button disabled>加入</button></article>');
  const args={within:'item=可选方案',target:'button'};
  const wait=api.runAction({method:'click',args});
  const old=document.querySelector('article');
  old.firstChild.textContent='其他方案';
  old.insertAdjacentHTML('afterend','<article><span>可选方案</span><button>加入</button></article>');
  check('retry never transfers to another record with the same label',
    wait.notFound && api.runAction({method:'click',args,scope:wait.retryScope}).stopBatch);
  reset('<table>'+Array.from({length:2000},(_,i)=>'<tr><td>订单 '+i+'</td><td><button>编辑</button></td></tr>').join('')+'</table>');
  measure("2k rows / exact visible record",()=>api.find({within:"row=订单 1999",role:"button"}),5);
}
{
  reset('<table>'+['杭州','上海','杭州湾'].map(city =>
    '<tr><td>张三</td><td>'+city+'</td><td><button>编辑</button></td></tr>').join('')+'</table>');
  let hits=[];
  for (const el of document.querySelectorAll('button')) el.onclick=()=>hits.push(el.closest('tr').cells[1].innerText);
  const target='role=button:编辑', within='row=张三';
  const expected=['杭州','上海','杭州湾'].map(also=>({within,also}));
  const duplicate=api.click({target,within});
  check('ambiguous region returns verified second labels without activation',duplicate.ambiguous &&
    JSON.stringify(duplicate.suggestions)===JSON.stringify(expected) && !hits.length);
  const ambiguous=api.click({target});
  check('identical buttons expose their row evidence', ambiguous.ambiguous &&
    JSON.stringify(ambiguous.suggestions)===JSON.stringify(expected) && !hits.length);
  const found=api.find({role:'button',query:'编辑',context:true});
  check('contextual find carries reusable selectors', found.count===3 &&
    JSON.stringify(found.matches.map(m=>m.context))===JSON.stringify(expected));
  for(const context of duplicate.suggestions || []) api.click({target,...context});
  check('each suggested context selects the exact requested record', hits.join()==='杭州,上海,杭州湾');
  const rows=document.querySelectorAll('tr');
  rows[1].cells[1].textContent='深圳';
  check('a contextual reference refuses a recycled row', !api.click({target:found.matches[1].ref}).ok && hits.length===3);
  rows[1].cells[1].textContent='杭州';
  check('indistinguishable records cannot be guessed', !api.click({target,within,also:'杭州'}).suggestions &&
    !api.click({target,within,also:'杭州'}).ok && hits.length===3);
  const privacy = '<input type="password" value="secret-pass"><textarea>secret-note</textarea>'+
    '<input value="secret-field"><span contenteditable>secret-doc</span>'+
    '<span aria-hidden="true">secret-aria</span><span style="opacity:0">secret-fade</span>'+
    '<span hidden>secret-hidden</span><script type="text/plain">secret-code</script>';
  reset(['蓝色','红色'].map((color,index)=>'<article><span>方块</span>'+
    privacy.replaceAll('secret','secret'+index)+'<span>'+color+'</span><button>打开</button></article>').join(''));
  const suggestions=api.click({target:'button',within:'item=方块'}).suggestions;
  check('private, hidden and editable data never become context labels',
    suggestions?.map(s=>s.also).join()==='蓝色,红色' && !JSON.stringify(suggestions).includes('secret'));
  reset('<article><span>甲</span><button>重复</button><button>重复</button></article>');
  check('a region with two matching controls is not a suggested refinement',
    !api.click({target:'role=button:重复'}).suggestions);
  reset('<section id="area"><article><span>商品甲</span><button>编辑</button></article></section>');
  const scoped=api.find({role:'button',context:true}).matches[0];
  const edit=document.querySelector('button');
  edit.onpointerdown=()=>document.querySelector('span').textContent='商品乙';
  edit.onclick=()=>hits.push('wrong');
  check('an explicit CSS scope preserves the contextual reference guard during dispatch',
    scoped.context?.within==='item=商品甲' && !api.click({target:scoped.ref,within:'#area'}).ok &&
    document.querySelector('span').innerText==='商品乙' && hits.length===3);
  reset('<div id="host"></div><iframe></iframe>');
  document.querySelector('#host').attachShadow({mode:'open'}).innerHTML=
    '<article><span>甲</span><button>查看</button></article>';
  document.querySelector('iframe').contentDocument.body.innerHTML=
    '<article><span>乙</span><button>查看</button></article>';
  const across=api.find({query:'查看',role:'button',context:true});
  check('context search includes frames and open shadow roots', across.matches.map(m=>m.context?.within).sort().join()===
    ['item=甲','item=乙'].sort().join());
  reset('<table>'+Array.from({length:2000},(_,i)=>'<tr><td>客户 '+(i%50)+'</td><td>分店 '+Math.floor(i/50)+'</td><td><button>编辑</button></td></tr>').join('')+'</table>');
  const options={role:'button',query:'编辑',limit:6,context:true};
  const info=api.find(options);
  check('large grid results checked against all records',info.matches.length===6 &&
    info.matches.every(m=>m.context?.within==='row=分店 0' || m.context?.within?.startsWith('row=客户 ')) &&
    info.matches.every(m=>m.context?.also));
  measure('2k rows / six contextual results',()=>api.find(options));
  const more=api.find({...options,limit:24}).matches;
  check('find keeps all results and bounds inferred context to the first twenty',
    more.length===24 && more.slice(0,20).every(m=>m.context?.also) && more.slice(20).every(m=>!m.context));
  // An off-screen duplicate rendered from multiple child spans must defeat
  // uniqueness even though its markup is different from the first row.
  document.querySelector('tbody').insertAdjacentHTML('beforeend',
    '<tr><td>客户 <span>0</span></td><td>分店 <span>0</span></td><td><button>编辑</button></td></tr>');
  const repeated=api.find(options).matches;
  check('rendered cell index rejects off-screen duplicates with nested markup',
    !repeated[0].context && repeated.slice(1).every(m=>m.context?.also));
  reset('<table><tr><td>张三</td><td>杭州</td><td><button>编辑</button></td></tr>'+
    '<tr><td>张三</td><td>区域 <span role="gridcell">杭州</span></td><td><button>编辑</button></td></tr></table>');
  check('mixed ARIA cells use the same collision rules as action resolution',
    !api.find(options).matches[0].context && api.click({target,within,also:'杭州'}).ambiguous);
}

{
  reset('<button id="go">保存</button><input id="text">');
  const observe=()=>api.find({role:'button'});
  const {pageToken:origin,matches}=observe();
  const button=document.querySelector('#go');
  let hits=0;
  button.onclick=()=>hits++;
  const click=(scope,target='#go')=>api.runAction({method:'click',args:{target},scope});
  check('page observations match for find, snapshot and extract',
    !!origin && origin===api.snapshot().pageToken && origin===api.extract({kind:'forms'}).pageToken);
  history.pushState({},'', '#changed');
  history.replaceState({},'', '#original');
  check('a guarded action cannot cross a route even with identical DOM',
    click(origin).pageChanged && !hits && !origin.includes('#'));
  const fresh=observe();
  check('a fresh page token authorizes the same control',click(fresh.pageToken).ok && hits===1);
  const batch=api.runDomBatch({steps:[
    {action:'click',scope:origin,args:{target:'#go',noWait:true}},
    {action:'fill',args:{target:'#text',value:'wrong'}},
  ],continueOnError:true});
  check('merged batch stops on stale page regardless of error policy',!batch.ok &&
    batch.results.length===1 && batch.results[0].pageChanged && hits===1 && !document.querySelector('#text').value);
  api.takeover();
  const after=observe();
  check('takeover revokes tokens, old refs and cached snapshots',
    click(fresh.pageToken).pageChanged && click(undefined,fresh.matches[0].ref).stopBatch &&
    after.pageToken!==fresh.pageToken && after.matches[0].ref!==fresh.matches[0].ref &&
    after.matches[0].ref!==matches[0].ref && hits===1);
  check('newly observed references still activate',click(after.pageToken,after.matches[0].ref).ok && hits===2);
}

{
  reset('<button id="ready">完成</button>');
  const scope=()=>api.find({role:'button'}).pageToken;
  const waitScope=scope();
  window.probes=0;
  const job={waitScope,conditionId:'guard',fn:'(++probes,new Promise(resolve=>window.finishWait=resolve))'};
  check('guarded wait starts only one pending predicate',api.checkWait(job).pending && api.checkWait(job).pending && probes===1);
  const observed=api.waitForSignal({waitScope,conditionId:job.conditionId,ms:1000});
  history.pushState({},'','#waiting');
  history.replaceState({},'','#original');
  check('route round trip wakes a pending predicate',await quick(observed));
  window.finishWait(true);
  await Promise.resolve();
  check('old completion and visible destination cannot satisfy the source wait',
    api.checkWait(job).pageChanged && api.checkWait({waitScope,target:'#ready'}).pageChanged);
  check('stale scope rejects predicates before evaluation',
    api.checkWait({waitScope,fn:'(++probes,true)'}).pageChanged && probes===1);
  check('late signal registration catches page changes',await quick(api.waitForSignal({waitScope,scopeOnly:true,ms:1000})));
  check('self-navigation cannot return a successful wait',api.checkWait({
    waitScope:scope(),fn:'(history.pushState({},"","#next"),true)'
  }).pageChanged);
  const current=scope();
  const pause=api.waitForSignal({waitScope:current,scopeOnly:true,ms:1000});
  api.takeover();
  check('takeover interrupts guarded delay',await quick(pause) && api.checkWait({waitScope:current,idle:true}).pageChanged);
}

{
  reset('<article data-item-id="a"><b>张三</b><b>南京</b><button class="ready">完成</button></article>'+
    '<article data-item-id="b"><b>张三</b><b>杭州</b><button disabled>处理</button>'+
    '<article><b>明细</b><button class="ready">完成</button></article></article>');
  const scope = {within:"item=张三",also:"杭州"};
  const row = document.querySelector('[data-item-id="b"]');
  const button = row.querySelector('button');
  const wait = opts=>api.checkWait({...scope,...opts});
  const firstRef = api.find({role:'button',query:'完成',within:'item=张三',also:'南京'}).matches[0].ref;
  check('other and nested items cannot satisfy a scoped wait',
    !wait({target:'.ready'}).done && !wait({target:'role=button:完成'}).done &&
    !wait({text:'完成'}).done && wait({target:'.ready',state:'hidden'}).done);
  check('out-of-bound ref and duplicate records fail closed',
    wait({target:firstRef}).stopBatch && api.checkWait({target:'button',within:scope.within}).ambiguous);
  check('missing region cannot acknowledge disappearance',!api.checkWait({within:'row=缺失',target:'button',state:'hidden'}).done);
  const pending = wait({target:'.ready'});
  document.body.prepend(row);
  check('same record can reorder during wait',!wait({target:'.ready',waitScope:pending.retryScope}).done);
  button.className='ready';
  check('late match in the pinned record satisfies wait',wait({target:'.ready',waitScope:pending.retryScope}).done);
  const blocked = wait({target:'button',state:'actionable'});
  check('actionable waiting distinguishes disabled from visible',!blocked.done && wait({target:'button'}).done);
  button.disabled=false;
  const cover=document.createElement('div');
  cover.style='position:fixed;inset:0;background:red;z-index:999';
  document.body.append(cover);
  const opts={target:'button',state:'actionable',waitScope:blocked.retryScope};
  check('mask blocks actionable wait without scrolling or pressing',!wait(opts).done && !window.scrollY && document.activeElement!==button);
  const notification=api.waitForSignal({...scope,target:'button',actionable:true,waitScope:blocked.retryScope,ms:900});
  cover.remove();
  check('unmask wakes actionable wait',await quick(notification) && wait(opts).done);
  button.innerHTML='<span id="icon">确认</span>';
  button.disabled=true;
  check('a disabled button cannot be activated through its icon',
    !wait({target:'#icon',state:'actionable'}).done);
  check('actionable rejects invalid CSS',!!wait({target:'[',state:'actionable'}).invalid);
  const pinnedRef=api.find({...scope,role:'button'}).matches[0].ref;
  const pendingRef=wait({target:pinnedRef,state:'actionable'});
  const wakeRef=api.waitForSignal({...scope,target:pinnedRef,actionable:true,ms:800,waitScope:pendingRef.retryScope});
  // A stale subscription would settle synchronously on every probe.
  // A later scrollend from another fixture is a legitimate notification.
  const premature=await Promise.race([wakeRef,Promise.resolve(false)]);
  button.disabled=false;
  check('scoped ref avoids immediate wake loops and detects re-enable',!premature && await quick(wakeRef) &&
    wait({target:pinnedRef,state:'actionable',waitScope:pendingRef.retryScope}).done);
  const pinned=wait({text:'稍后'});
  row.dataset.itemId='c';
  check('recycled key stops pending record wait',wait({text:'稍后',waitScope:pinned.retryScope}).stopBatch);
  const byCss=api.checkWait({within:'article[data-item-id="c"]',target:'.absent'});
  row.replaceWith(row.cloneNode(true));
  check('replaced CSS boundary stops pending wait',api.checkWait({within:'article[data-item-id="c"]',target:'button',waitScope:byCss.retryScope}).stopBatch);
  reset('<section id="host"><b>目标</b><iframe></iframe></section><button>外部</button>');
  document.querySelector('iframe').contentDocument.body.innerHTML='<button>框架就绪</button>';
  const host=document.querySelector('#host');
  const part=document.createElement('div');
  host.append(part);
  part.attachShadow({mode:'open'}).innerHTML='<button>阴影就绪</button>';
  check('scoped waits traverse same-origin frames and open shadows',
    api.checkWait({within:'#host',text:'框架就绪'}).done && api.checkWait({within:'#host',text:'阴影就绪'}).done &&
    api.checkWait({within:'#host',target:'role=button:阴影就绪'}).done && !api.checkWait({within:'#host',text:'外部'}).done);
  reset('<table>'+Array.from({length:2000},(_,i)=>'<tr><td>记录 '+i+'</td><td><button>详情</button></td></tr>').join('')+'</table>');
  measure('2k rows / scoped text wait',()=>({ok:api.checkWait({within:'row=记录 1999',text:'详情'}).done}),5);
}

{
  const grid=Array.from({length:600},(_,i)=>'<tr data-row-key="'+i+'"><td>客户 '+i%50+
    '</td><td>分店 '+Math.floor(i/50)+'</td><td>订单 '+i+'</td><td><button>编辑</button></td></tr>').join('');
  reset('<style></style><div id="shadow"></div><iframe></iframe><table>'+grid+'</table>');
  const rows=document.querySelector('table').rows, original=rows[51], peer=rows[52];
  const args={within:'row=客户 1',also:'分店 1',target:'button'};
  const probe=()=>api.checkWait(args);
  const clicks=[];
  for (const el of [original,peer]) el.onclick=()=>clicks.push(el.dataset.rowKey);
  check('indexed grid resolves whole cells despite repeated digits',probe().done && probe().done);
  peer.cells[0].firstChild.data='客户 1';
  check('same-turn characterData edit adds a second exact match',probe().ambiguous &&
    api.click(args).ambiguous && !clicks.length);
  peer.cells[0].textContent='客户 12';
  check('same-turn text replacement restores uniqueness',probe().done);
  const sheet=document.querySelector('body style').sheet;
  sheet.insertRule('tr[data-row-key="51"] { opacity:0 }',0);
  check('CSSOM-only visibility changes bypass the text index',!probe().done);
  sheet.deleteRule(0);
  check('stylesheet removal makes the same row visible',probe().done);
  peer.cells[0].innerHTML='<span>客户 </span><b>1</b>';
  check('split inline spans contribute one complete cell',probe().ambiguous);
  peer.cells[0].lastChild.textContent='10';
  check('a changed inline suffix cannot match its prefix',probe().done);
  peer.remove();
  await Promise.resolve();
  peer.cells[0].textContent='客户 1';
  original.after(peer);
  check('detached edits and row reinsertion invalidate old text',probe().ambiguous);
  peer.cells[0].textContent='客户 2';
  const shadow=document.getElementById('shadow').attachShadow({mode:'open'});
  const other='<table>'+original.outerHTML+'</table>';
  shadow.innerHTML=other;
  check('new shadow tree contributes duplicates immediately',probe().ambiguous);
  shadow.querySelector('td').textContent='客户 2';
  check('shadow text stays live without a light DOM mutation',probe().done);
  const frame=document.querySelector('iframe').contentDocument;
  frame.body.innerHTML=other;
  check('frame-only insertion prevents activation',api.click(args).ambiguous && !clicks.length);
  frame.querySelector('td').firstChild.data='客户 11';
  check('frame-only text change removes duplicate',probe().done);
  const pinned=api.find({...args,role:'button'}).matches[0].ref;
  original.cells[0].firstChild.data='客户 2';
  peer.cells[0].firstChild.data='客户 1';
  check('old ref cannot move to another row after label swap',!api.click({target:pinned}).ok && !clicks.length);
  check('fresh query resolves only the new record',api.click(args).ok && clicks.join()==='52');
  peer.cells[0].textContent='Abe';
  peer.cells[2].textContent='ABE 42';
  const uppercase=()=>api.checkWait({...args,within:'row=ABE'});
  check('rendered cell text must match exactly',!uppercase().done && !uppercase().done);
  sheet.insertRule('tr[data-row-key="52"] td:first-child {text-transform:uppercase}',0);
  check('cached misses re-read CSS-transformed cell text',uppercase().done);
  sheet.deleteRule(0);
  check('transformed matches expire without mutations',!uppercase().done);
  reset('<table>'+grid.repeat(3)+'</table>');
  const last=document.querySelector('table').rows[1799];
  last.cells[1].textContent='唯一分店 1';
  const opts={within:'row=客户 49',also:'唯一分店 1',target:'button'};
  measure('1.8k rows / compound record',()=>({ok:api.checkWait(opts).done}),8);
}
{
  reset('<div role="grid">'+Array.from({length:400},(_,i)=>
    '<div role="row"><div role="gridcell"><span>编号 '+i+'</span><i> 副</i></div>'+
    '<div role="gridcell"><span>线路 '+(i%10)+'</span></div><button>查看</button></div>').join('')+'</div>');
  const cells=document.querySelectorAll('[role="gridcell"]');
  const args={within:'row=编号 1',also:'线路 1',target:'button'};
  const probe=()=>api.checkWait(args);
  check('ARIA cell suffix rejects partial labels on cold and repeated reads',!probe().done && !probe().done);
  const nested=cells[2].firstElementChild;
  nested.setAttribute('role','gridcell');
  check('role-only mutation can introduce a nested exact cell',probe().done && probe().done);
  nested.removeAttribute('role');
  check('removing an inner role restores the whole outer label',!probe().done);
  cells[2].removeAttribute('role');
  check('removing a cached outer role permits a standalone label',probe().done);
  cells[2].setAttribute('role','columnheader');
  check('adding a header role restores complete-cell matching',!probe().done);
  cells[2].innerHTML='<span>编</span><span>号 1</span>';
  check('multiple inline text nodes still match one ARIA cell',probe().done);
  const second=cells[22];
  second.innerHTML='<span>编号 10</span><span role="gridcell">编号 1</span>';
  check('a second matching inner cell is never hidden by a cached miss',probe().ambiguous && probe().ambiguous);
  second.lastChild.textContent='编号 11';
  check('editing the nested duplicate releases the unique record',probe().done);
  for(let i=0;i<160;i+=2) cells[i].textContent='重建 '+i;
  check('large synchronous mutation bursts cannot reuse prior matches',!probe().done &&
    api.checkWait({...args,within:'row=重建 2'}).done);
}

{
  // Independent record model. Every edit is followed by a read in the same
  // task, before observer callbacks can run, and another after a microtask.
  const model=Array.from({length:320},(_,id)=>({id,customer:id%32,shop:Math.floor(id/32),visible:true}));
  reset('<table>'+model.map(r=>'<tr><td>客户 '+r.customer+'</td><td>分店 '+r.shop+
    '</td><td><button>操作 '+r.id+'</button></td></tr>').join('')+'</table>');
  const table=document.querySelector('table'), nodes=Array.from(table.rows);
  let seed=264371;
  function pick(n) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    return Math.floor(seed*n/4294967296);
  }
  const counts=[0,0,0];
  function verify(customer,shop) {
    const matches=model.filter(r=>r.visible && r.customer===customer && r.shop===shop);
    const found=api.find({role:'button',within:'row=客户 '+customer,also:'分店 '+shop});
    counts[Math.min(matches.length,2)]++;
    return matches.length===0 ? found.notFound : matches.length>1 ? found.ambiguous :
      found.count===1 && found.matches[0].name==='操作 '+matches[0].id;
  }
  let valid=true;
  for (let i=0;i<240 && valid;i++) {
    const r=model[pick(model.length)], row=nodes[r.id];
    const {customer,shop}=r;
    switch(i%6) {
      case 0: r.customer=pick(32); row.cells[0].firstChild.data='客户 '+r.customer; break;
      case 1: r.shop=pick(10); row.cells[1].textContent='分店 '+r.shop; break;
      case 2: r.visible=!r.visible; row.hidden=!r.visible; break;
      case 3: table.tBodies[0].prepend(row); break;
      case 4: {
        const peer=model[(r.id+1)%model.length];
        r.customer=peer.customer; r.shop=peer.shop;
        row.cells[0].textContent='客户 '+r.customer;
        row.cells[1].textContent='分店 '+r.shop;
        break;
      }
      case 5: {
        const node=row.cells[0].firstChild;
        node.splitText(2);
        row.cells[0].normalize();
        break;
      }
    }
    valid=verify(customer,shop) && verify(r.customer,r.shop);
    await Promise.resolve();
    valid=valid && verify(customer,shop) && verify(r.customer,r.shop);
  }
  check('960 live record decisions match independent missing/unique/ambiguous model '+counts.join('/'),
    valid && counts.every(n=>n>0) && counts.reduce((a,b)=>a+b,0)===960);
}

{
  reset('<button id="receipt">保存</button>');
  const options = {target:"#receipt",dryRun:true,nativeProbe:true};
  const arm = () => api.click(options).nativeReceipt;
  const first = arm();
  const waiting = api.finishNativeClick(first);
  const next = arm();
  check("new native probe retires the previous waiter", Number.isInteger(first) &&
    next > first && await waiting === "stale");
  api.discardNativeClick(first);
  document.getElementById("receipt").click();
  check("synthetic activation cannot confirm native delivery", await api.finishNativeClick(next) === "incomplete");
  check("expired native receipt is consumed", api.finishNativeClick(next) === "stale");
  const cancelled = arm();
  api.discardNativeClick(cancelled);
  check("cancelled native probe is released", api.finishNativeClick(cancelled) === "stale");
  check("right click does not arm a left click probe", !api.click({...options,right:true}).nativeReceipt);
}

{
  reset('<article data-item-id="a"><input id="field"><input id="other"><span id="plain">plain</span></article>');
  const field = document.getElementById("field");
  const opts = {target:"#field",focusOnly:true};
  const seen = [];
  for (const type of ["focus","pointerdown","mousedown","mouseup","click"]) field.addEventListener(type,()=>seen.push(type));
  // The isolated Swift fixture has no window. WebKit can set activeElement
  // and emit focusin without ever dispatching focus. Never invent a receipt.
  const result = api.click(opts);
  const first = result.pendingFocus ? await api.finishFocus(result.pendingFocus) : result;
  const repeated = api.click(opts);
  check("focus-only is idempotent without mouse events", first.focused && repeated.focused &&
    !repeated.focusReceived && seen.join() === (first.focusReceived ? "focus" : ""));
  check("late focus receipt cannot be reused", api.finishFocus(result.pendingFocus || -1).stopBatch);
  field.blur();
  field.onfocusin = () => document.getElementById("other").focus();
  check("redirected focus stops batch", api.click(opts).stopBatch);
  field.onfocusin = () => field.parentElement.dataset.itemId="b";
  const recycled = api.click(opts);
  check("recycled record on focus stops batch",
    (recycled.pendingFocus ? await api.finishFocus(recycled.pendingFocus) : recycled).stopBatch);
  check("nonfocusable text and incompatible click modes fail", !api.click({...opts,target:"#plain"}).ok &&
    ["right","double","force","native"].every(k=>!api.click({...opts,[k]:true}).ok));
}

{
  reset('<span id="actions" style="cursor:pointer"><ul><li>分享</li><li id="mute">静音 @林</li><li>隐藏</li></ul></span>');
  let active;
  document.getElementById("actions").addEventListener("click",e=>active=e.target.id);
  check("partial menu label targets the entry rather than its pointer wrapper",
    api.click({target:"text=静音"}).ok && active==="mute");
  document.querySelector("ul").insertAdjacentHTML("beforeend","<li>静音 @张</li>");
  check("multiple matching menu actions still require disambiguation", api.click({target:"text=静音"}).ambiguous);
}

{
  const probe=window.__wiseProbe;
  const state=()=>probe.openState().routeStatus;
  const settle=()=>new Promise(resolve=>setTimeout(resolve,30));
  reset('<header></header><main><button>Next</button><div data-row-key="1">Order</div></main>');
  const root=document.querySelector("main"),row=root.lastElementChild;
  probe.armRoute();
  history.pushState({}, "", "#order-2");
  root.firstElementChild.textContent="Opening";
  document.querySelector("header").textContent="Clock";
  await settle();
  check("header and trigger changes cannot acknowledge old keyed records", state()==="waiting");
  root.setAttribute("aria-busy","true");
  row.dataset.rowKey="2";
  await settle();
  check("visible busy marker holds a changed row",state()==="waiting");
  const signal=probe.waitRoute(300);
  root.removeAttribute("aria-busy");
  await signal;
  check("busy removal wakes an observed route",state()==="ready");
  history.replaceState({updated:1},"",location.href);
  check("same-URL history metadata does not invalidate a settled route",state()==="ready");
  history.replaceState({}, "", "#order-3");
  check("a second route cannot satisfy the first wait",state()==="changed");
  probe.armRoute();
  row.id="details";
  history.pushState({}, "", "#details");
  await probe.waitRoute(300);
  check("ordinary anchors need no record change",state()==="ready");

  reset('<main><button id="go">Next</button><div data-row-key="side"><button>Quote</button></div>' +
    '<article data-record-id="A"><button id="save">Save</button></article></main>');
  const editor=document.querySelector("article"),side=document.querySelector("[data-row-key]");
  let reads=0;
  for(const el of [side,editor]) {
    const rects=el.getClientRects.bind(el);
    el.getClientRects=()=>{reads++;return rects()};
  }
  probe.armRoute();
  check("arming a local action avoids measuring keyed rows",reads===0);
  history.replaceState({},"","#/records/A");
  const go=document.getElementById("go");
  go.onclick=()=>{
    history.pushState({},"","#/records/B");
    side.textContent="Updated";
    editor.dataset.recordId="b";
  };
  const result=api.runAction({method:"click",args:{target:"#go"},routeTarget:{target:"#save"}});
  await settle();
  check("record keys remain case sensitive across hash routes",result.ok && state()==="waiting");
  editor.dataset.recordId="B";
  await settle();
  const confirmed=probe.openState();
  check("matching record yields a private action scope",confirmed.routeStatus==="ready" && !!confirmed.routeScope);
  editor.dataset.recordId="C";
  let writes=0;
  document.getElementById("save").onclick=()=>writes++;
  const stale=api.runAction({method:"click",args:{target:"#save",noWait:true},scope:confirmed.routeScope});
  check("a recycled route target stops before dispatch",stale.stopBatch && stale.stopRetry && !writes);
}

return report.join("\n");
