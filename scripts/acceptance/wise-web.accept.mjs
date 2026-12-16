// bun scripts/acceptance/wise-web.accept.mjs with a running Wise development workspace.
// Pass --compare-stagehand to run the same workload in the project’s local, non-persistent Stagehand sidecar.
// Pass --tab-cycles (32) or --tab-cycles=100 for open/action/close cycles, including in-flight page loads.
// Report backend batch elapsedMs separately from CLI startup and page construction.
import assert from "node:assert/strict";
import { join } from "node:path";

import { cli, web, webResult } from "./wise-web-cli.mjs";

const cyclesArg = process.argv.find(s => s === "--tab-cycles" || s.startsWith("--tab-cycles="));
const tabCycles = !cyclesArg ? 0 : cyclesArg === "--tab-cycles" ? 32 : Number(cyclesArg.slice("--tab-cycles=".length));
assert.ok(Number.isSafeInteger(tabCycles) && tabCycles >= 0, "Invalid --tab-cycles count");

const dragStarted = Promise.withResolvers();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/cycle") {
      const slow = new URL(request.url).searchParams.has("slow");
      return new Response(`<!doctype html><title>Wise tab cycle</title>
        <style>.menu a {display:none} .menu:hover a {display:block}</style>
        <div class="menu"><button id="trigger">trigger</button><a href="#detail">profile</a></div>
        <input id="field" hidden><script>
        setTimeout(()=>field.hidden=false,40);
        window.cycleEvents=[];
        for (const name of ["pointermove","pointerdown","wheel","pagehide"]) {
          addEventListener(name,e=>{
            if (!e.isTrusted) return;
            cycleEvents.push([name,e.pointerType,!!(e.movementX||e.movementY),!!e.buttons]);
            if (cycleEvents.length>8) cycleEvents.shift();
          },true);
        }
        </script>
        ${slow ? '<img src="/deferred-image?slow">' : ''}`, {headers:{"Content-Type":"text/html"}});
    }
    if (path === "/deferred-image") {
      const delay = new URL(request.url).searchParams.has("slow") ? 1150 : 420;
      return Bun.sleep(delay).then(() => new Response('<svg xmlns="http://www.w3.org/2000/svg"/>',
        {headers:{"Content-Type":"image/svg+xml"}}));
    }
    if (path === "/deferred-widget") {
      return new Response(`<!doctype html><meta charset="utf-8">
        <button id="lazy-open" aria-haspopup="listbox" aria-controls="choices">省份</button>
        <div id="choices" role="listbox" hidden><div role="option">浙江</div></div>
        <img width="1" height="1" src="/deferred-image">
        <script>
          window.trace = [];
          const button = document.querySelector('button'), list = document.querySelector('#choices');
          button.addEventListener("click", () => trace.push(document.readyState));
          addEventListener("load", () => {
            button.addEventListener("click", () => list.hidden = false);
            list.onclick = e => {
              trace.push(e.target.textContent);
              e.target.setAttribute("aria-selected", "true");
              list.hidden = true;
            };
          });
        </script>`, {headers:{"Content-Type":"text/html; charset=utf-8"}});
    }
    if (path === "/start-drag") {
      dragStarted.resolve();
      return new Response("ok");
    }
    if (path === "/jump") return Response.redirect(new URL("/resolved?popup=one", request.url));
    return new Response(`<!doctype html><meta charset="utf-8"><title>Wise browser test</title>
    <button id="counter" onclick="this.dataset.n=Number(this.dataset.n||0)+1">计数</button>
    <input placeholder="名称">
    <button id="route" onclick="history.pushState({},'', '/next');this.textContent='已跳转'">路由</button>
    <a id="cancel" href="/jump?popup=cancel" target="_blank" onclick="event.preventDefault()">取消</a>
    <a href="/jump?popup=one" target="_blank" id="popup" onclick="this.dataset.clicks=Number(this.dataset.clicks||0)+1">新窗口</a>
    <div id="list" style="height:120px;overflow:auto"><div style="height:900px"></div></div>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
  },
});
function steps(i, noWait = false) {
  return [
    { click: "#counter", noWait },
    { fill: "input", value: "Wise" + i },
    { click: "#counter", noWait },
    { action: "snapshot", interactive: true },
  ];
}

function report(engine, samples) {
  samples.sort((a, b) => a - b);
  console.log({ engine, p50Ms: (samples[9] + samples[10]) / 2, p95Ms: samples[18] });
}

// Use the exact same CSSOM-only overlay and page-side event counters in both engines.
const revealDelays = Array.from({length:20}, (_, i) => 16 + ((i * 37) % 105));
const prepareMask = delay => `(() => {
  const sheet = document.createElement("style"), mask = document.createElement("div");
  mask.id = "mask";
  mask.style.cssText = "position:fixed;inset:0;z-index:20";
  document.body.append(sheet, mask);
  const trace = {hits:0, blocked:0, clicks:0};
  mask.onmousedown = () => trace.blocked++;
  const button = document.querySelector("#counter");
  const clicked = () => trace.clicks++;
  button.addEventListener("click", clicked);
  button.onmousedown = () => {
    trace.hits++;
    trace.latency = performance.now() - trace.revealed;
  };
  const timer = setTimeout(() => {
    sheet.sheet.insertRule("#mask{pointer-events:none}");
    trace.revealed = performance.now();
  }, ${delay});
  window.releaseMask = () => {
    clearTimeout(timer);
    button.removeEventListener("click", clicked);
    sheet.remove(); mask.remove();
    button.onmousedown = null;
    return trace;
  };
  return true;
})()`;
const installChoices = `(() => {
    const area = document.createElement("section");
    area.id = "choices";
    area.innerHTML = '<select id="cities">' + Array.from({length:5000}, (_,i) =>
      '<option value="city-' + i + '">城市' + i + '</option>').join("") + '</select>';
    document.body.prepend(area);
    window.choiceLog = [];
    area.onchange = e => choiceLog.push(e.target.selectedIndex);
    return true;
  })()`;
const choiceGroups = Array.from({length:20}, (_,n) =>
  Array.from({length:10}, (_,i) => 4999 - (i + n * 10)));
const choiceSteps = (group, mode) => group.map(i => ({
  select:"#cities", value:(mode === "label" ? "城市" : "city-") + i,
}));

async function compareStagehand() {
  const commands = [
    { method: "start", params: { env: "local", headed: false, persistAuth: false } },
    { method: "open", params: { url: server.url.href } },
    { method: "waitLoad", params: { state: "domcontentloaded", timeout: 5000 } },
    { method: "snapshot" },
    ...Array.from({ length: 20 }, (_, i) => ({ method: "batch", params: { steps: steps(i) } })),
    { method: "evaluate", params: { expression: 'document.querySelector("#counter").dataset.n' } },
    { method: "evaluate", params: { expression: 'document.querySelector("input").value' } },
    ...revealDelays.map(delay => [
      { method: "evaluate", params: { expression: prepareMask(delay) } },
      { method: "click", params: { target:"#counter" } },
      { method: "evaluate", params: { expression:"window.releaseMask()" } },
    ]).flat(),
    { method: "evaluate", params: { expression:installChoices } },
    ...choiceGroups.map(group => ({ method: "batch", params: { steps:choiceSteps(group, "value") } })),
    { method: "evaluate", params: { expression:"window.choiceLog" } },
    { method: "stop" },
  ];
  const input = commands.map((cmd, id) => JSON.stringify({ id, ...cmd })).join("\n") + "\n";
  const proc = Bun.spawn(["node", join(import.meta.dir, "../../stagehand-cli/cli.mjs")], {
    stdin: new Blob([input]), stdout: "pipe", stderr: "inherit", timeout: 60000,
  });
  const output = await new Response(proc.stdout).text();
  assert.equal(await proc.exited, 0);
  const results = output.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  assert.equal(results.length, commands.length);
  for (const reply of results) assert.ok(reply.ok && reply.result?.ok !== false, reply.error || reply.result?.error);
  const readings = results.filter(r => commands[r.id].method === "evaluate");
  assert.equal(readings[0].result, "40");
  assert.equal(readings[1].result, "Wise19");
  const traces = readings.filter(r => commands[r.id].params.expression === "window.releaseMask()").map(r => r.result);
  assert.equal(traces.length, 20);
  const valid = traces.filter(t => t.hits === 1 && t.clicks === 1 && !t.blocked && Number.isFinite(t.latency) && t.latency >= 0);
  console.log({stagehandRevealedHits:valid.length, stagehandMaskHits:traces.reduce((sum, t) => sum+t.blocked, 0)});
  if (valid.length === traces.length) report("Stagehand CSS reveal to pointer down", valid.map(t => t.latency));
  const batches = results.filter(r => commands[r.id].method === "batch");
  assert.deepEqual(readings.at(-1).result, choiceGroups.flat());
  for (const [title, select] of [["Stagehand", false], ["Stagehand 5000 options / 10 selects by value", true]]) {
    const samples = batches.filter(r => Boolean(commands[r.id].params.steps[0].select) === select);
    assert.equal(samples.length, 20);
    report(title, samples.map(r => r.result.durationMs));
  }
}

const created = [];
try {
  const before = await web("tabs");
  assert.ok(!before.tabs.some(t => t.active && t.url.startsWith("about:blank")), "Use a non-blank workspace tab");
  async function open(url) {
    const page = await web("open", url, "--snapshot");
    assert.equal(page.url, url);
    assert.equal(page.snapshot.url, url);
    assert.ok(page.label && !before.tabs.some(t => t.label === page.label));
    created.push(page.label);
    return page.label;
  }
  if (tabCycles) {
    for (let i=0; i<tabCycles; i++) {
      const label = await open(server.url.href + "cycle?n=" + i + (i%2 ? "&slow" : ""));
      if (i%4 < 2) {
        const result = await web("hover","#trigger","--snapshot","--tab",label);
        if (!/profile/.test(result.snapshot.tree)) {
          const menu = await web("eval", `(() => {
            const el = document.querySelector(".menu"), link = el.querySelector("a");
            return {events:window.cycleEvents,native:el.matches(":hover"), display:getComputedStyle(link).display,
              simulated:el.getAttributeNames().some(a=>a.startsWith("data-wise-hover-")),
              rect:link.getBoundingClientRect().toJSON(), viewport:[innerWidth,innerHeight]};
          })()`, "--tab", label);
          assert.fail(JSON.stringify({cycle:i,mode:result.hoverMode,tree:result.snapshot.tree,menu:menu.result}));
        }
      } else {
        await web("fill","#field","case"+i,"--wait","500","--tab",label);
        assert.equal((await web("eval",'document.querySelector("#field").value',"--tab",label)).result, "case"+i);
      }
      await web("close","--tab",label);
      created.pop();
    }
    assert.equal((await web("tabs")).count,before.count);
    console.log("PASS", tabCycles, "tab cycles");
  }
  const tab = await open(server.url.href);
  const run = (...args) => web(...args, "--tab", tab);
  const batch = steps => run("batch", JSON.stringify(steps));
  // The same button occupies the first position in two different documents.
  // A stale reference must never click the new page, even when names match.
  const firstButton = (await run("snapshot", "-i")).tree.match(/(@e\d+) \[button\] "计数"/)[1];
  const otherTab = await open(server.url.href + "?refs=second");
  const secondButton = (await web("snapshot","-i","--tab",otherTab)).tree.match(/(@e\d+) \[button\] "计数"/)[1];
  const stale = await web("batch", JSON.stringify([{click:firstButton,optional:true,noWait:true}]), "--tab",otherTab);
  const clicks = (await web("eval",'Number(document.querySelector("#counter").dataset.n||0)',"--tab",otherTab)).result;
  console.log({firstButton,secondButton,clicks});
  assert.notEqual(firstButton,secondButton);
  assert.equal(stale.steps[0].skipped,true);
  assert.equal(clicks,0);
  await web("close","--tab",otherTab);
  created.pop();
  await run("eval", `(() => {
    const host = document.createElement("section");
    host.id = "directory";
    host.innerHTML = Array.from({length:1400}, (_,i) => '<div><label for="contact' + i +
      '">联系人' + i + '</label><input id="contact' + i + '"></div>').join("");
    document.body.prepend(host);
    return true;
  })()`);
  const directory = "#directory";
  for (const [title, step] of [
    ["late labelled field", {action:"find",role:"textbox",query:"联系人1399"}],
    ["filtered snapshot", {action:"snapshot",selector:directory,filter:"联系人1399"}],
    ["300-field diff", {action:"snapshot",selector:directory,diff:true}],
  ]) {
    const samples = [];
    for (let n=0; n<20; n++) {
      const result = await batch([step]);
      const data = result.steps[0].data;
      if (step.action === "find") {
        assert.equal(data.count, 1);
        assert.equal(data.matches[0].name, "联系人1399");
      } else if (step.filter) {
        assert.equal(data.count, 1);
        assert.match(data.tree, /联系人1399/);
      } else {
        assert.equal(data.refCount, 300);
        if (n > 0) assert.equal(data.diff.unchanged,300);
      }
      samples.push(result.elapsedMs);
    }
    report("1400 labels / " + title, samples);
  }
  await run("eval", `(() => {
    const host = document.querySelector("#directory");
    host.innerHTML = '<div><span>状态</span><span>信息</span></div>'.repeat(6000) +
      '<button id="tail">尾部操作</button>';
    document.querySelector("#tail").scrollIntoView({block:"center"});
    return true;
  })()`);
  const viewSamples = [];
  for (let i=0; i<20; i++) {
    const result = await batch([{action:"snapshot",selector:directory,viewport:true}]);
    const data = result.steps[0].data;
    assert.match(data.tree,/尾部操作/);
    viewSamples.push(result.elapsedMs);
  }
  report("18k nodes / viewport",viewSamples);
  await run("eval", '(document.querySelector("#directory").remove(),scrollTo(0,0),true)');
  await run("eval", `(() => {
    const box = document.createElement("div");
    box.id = "clip-test";
    box.style.cssText = "position:fixed;top:10px;left:10px;height:50px;width:150px;overflow:auto";
    box.innerHTML = '<button>第一项</button><div style="height:100px"></div><button>第二项</button>';
    document.body.append(box);
    return true;
  })()`);
  const visibleButtons = () => run("find", "项", "--role", "button", "--within", "#clip-test", "--viewport");
  assert.deepEqual((await visibleButtons()).matches.map(item => item.name), ["第一项"]);
  await run("eval", '(document.querySelector("#clip-test").scrollTop=1000,true)');
  const visible = await visibleButtons();
  assert.deepEqual(visible.matches.map(item => item.name), ["第二项"]);
  const clipped = await run("snapshot", "--selector", "#clip-test", "--viewport");
  assert.match(clipped.tree, /第二项/);
  assert.doesNotMatch(clipped.tree, /第一项/);
  const request = {jsonrpc:"2.0",id:7,method:"tools/call",params:{name:"wise_web_find",
    arguments:{tab,within:"#clip-test",role:"button",query:"项",viewport:true}}};
  const mcp = Bun.spawn([cli, "web", "mcp"], {
    stdin:new Blob([JSON.stringify(request) + "\n"]),stdout:"pipe",stderr:"inherit",
  });
  const reply = await new Response(mcp.stdout).json();
  assert.equal(await mcp.exited, 0);
  assert.ok(!reply.result.isError, JSON.stringify(reply));
  const text = reply.result.content[0].text;
  assert.match(text, /第二项/);
  assert.doesNotMatch(text, /第一项/);
  assert.ok(text.includes(visible.matches[0].ref), text);
  await run("eval", `(() => {
    const box = document.querySelector("#clip-test");
    box.innerHTML = '<input placeholder="顶部字段"><div style="height:100px"></div><input placeholder="底部字段">';
    box.scrollTop = 1000;
    return true;
  })()`);
  const fields = await run("extract", "forms", "--viewport");
  assert.match(fields.tree, /底部字段/);
  assert.doesNotMatch(fields.tree, /顶部字段/);
  await run("eval", '(document.querySelector("#clip-test").remove(),true)');
  await run("eval", `(() => {
    const frame=document.createElement("iframe");
    frame.src="/deferred-widget";
    frame.id="slow-widget";
    document.body.prepend(frame);
    return true;
  })()`);
  const delayedChoice = await batch([
    {wait:{target:"#lazy-open",timeoutMs:1000}},
    {eval:'document.querySelector("#slow-widget").contentDocument.readyState'},
    {select:"#lazy-open",value:"浙江",waitMs:1600},
    {eval:'document.querySelector("#slow-widget").contentWindow.trace'},
  ]);
  assert.equal(delayedChoice.steps[1].data.result, "interactive");
  assert.deepEqual(delayedChoice.steps[3].data.result, ["complete","浙江"]);
  await run("eval", '(document.querySelector("#slow-widget").remove(),true)');
  await run("eval", `(() => {
    const host=document.createElement("section");
    host.id="hover-test";
    host.innerHTML='<style>.tile a {display:none} .tile:hover a {display:block}</style>' +
      ['一','二'].map((n,i) => '<div class="tile"><button id="tile'+i+'">头像'+n+'</button>' +
      '<a href="#profile'+i+'">资料'+n+'</a></div>').join('');
    host.style.cssText="position:fixed;left:50px;top:30px;z-index:999;display:flex;gap:24px";
    document.body.append(host);
    window.entered=[0,0];
    host.querySelectorAll('button').forEach((btn,i)=>btn.addEventListener('mouseenter',()=>entered[i]++));
    return true;
  })()`);
  const hoverTimes = [];
  for (let i=0;i<20;i++) {
    const hover = await batch([{hover:"#tile"+(i%2)}, {action:"find",within:"#hover-test",role:"link",viewport:true}]);
    assert.deepEqual(hover.steps[1].data.matches.map(item=>item.name), [i%2 ? "资料二" : "资料一"]);
    hoverTimes.push(hover.steps[0].elapsedMs);
  }
  assert.deepEqual((await run("eval","entered")).result,[10,10]);
  report("switch CSS hover menu", hoverTimes);
  await run("eval", '(document.querySelector("#hover-test").remove(),true)');
  for (const mode of ["label","value"]) {
    await run("eval", installChoices);
    const samples = [];
    for (const next of choiceGroups) {
      const result = await batch(choiceSteps(next, mode));
      assert.equal(result.count, 10);
      samples.push(result.elapsedMs);
    }
    report("Wise 5000 options / 10 selects by " + mode, samples);
    assert.deepEqual((await run("eval", "window.choiceLog")).result, choiceGroups.flat());
    await run("eval", '(document.querySelector("#choices").remove(),true)');
  }
  await run("eval", `(() => {
    const area = document.createElement("section");
    area.id = "choices";
    area.innerHTML = '<select id="same"><option value="s">甲</option><option value="s">乙</option></select>' +
      '<button role="combobox" aria-controls="country" aria-expanded="false">国家</button>' +
      '<form><input placeholder="姓名"><button>保存</button></form>';
    document.body.prepend(area);
    window.trace = {opened:0, picked:0, typed:0, commits:0};
    const trigger = area.querySelector('[role=combobox]');
    trigger.onclick = () => {
      trace.opened++;
      trigger.setAttribute("aria-expanded","true");
      setTimeout(() => {
        const panel = document.createElement("div");
        panel.id = "country";
        panel.setAttribute("role","listbox");
        panel.innerHTML = '<div role="option">中国</div>';
        panel.onclick = e => {
          trace.picked++;
          setTimeout(() => e.target.setAttribute("aria-selected","true"),25);
        };
        area.prepend(panel);
      },35);
    };
    const form = area.querySelector("form");
    form.onsubmit = e => {e.preventDefault(); trace.commits++;};
    form.querySelector("input").oninput = () => {
      trace.typed++;
      setTimeout(() => form.insertAdjacentHTML('beforeend','<input placeholder="地址">'),35);
    };
    return true;
  })()`);
  await run("select","#same","乙");
  const combo = await batch([{select:"[role=combobox]",value:"中国"}, {select:"#same", value:"乙"}]);
  assert.equal(combo.steps[0].data.custom, true);
  assert.equal(combo.steps[0].data.optionLabel, "中国");
  assert.equal((await run("eval", 'document.querySelector("#country [role=option]").ariaSelected')).result, "true");
  const linked = await batch([{action:"fill-form", fields:{姓名:"甲",地址:"乙"}, submit:true, waitMs:800, retries:2}]);
  assert.equal(linked.steps[0].data.submitted, true);
  assert.equal(linked.steps[0].data.filledCount, 2);
  const effects = (await run("eval", '({...window.trace, selected:document.querySelector("#same").selectedIndex})')).result;
  assert.deepEqual(effects, {opened:1, picked:1, typed:1, commits:1, selected:1});
  assert.equal((await run("eval", 'document.querySelector("#choices input[placeholder=地址]").value')).result, "乙");
  console.log({choiceEffects:effects});
  await run("eval", `(() => {
    const choices = document.querySelector("#choices");
    choices.innerHTML = '<select multiple id="areas"><option value="n">华北</option><option value="s">华南</option></select>' +
      '<div role="listbox"><div role="option" aria-selected="false">未确认</div></div>' +
      '<form><input id="search"><button>搜索</button></form>';
    window.actions = { changes:0, attempts:0, submits:0 };
    choices.querySelector("select").onchange = () => actions.changes++;
    choices.querySelector("[role=option]").onclick = () => actions.attempts++;
    choices.querySelector("form").onsubmit = e => { e.preventDefault(); actions.submits++; };
    choices.querySelector("input").onkeydown = e => { if(e.key === "Enter") e.target.form.requestSubmit(); };
    return true;
  })()`);
  const multiple = await run("select","#areas","--values",'["华南","华北"]',"--by","label");
  assert.deepEqual(multiple.value, ["n","s"]);
  assert.deepEqual(multiple.optionLabel, ["华北","华南"]);
  assert.equal(multiple.label, tab);
  const byIndex = await run("select","#areas","1","--by=index");
  assert.equal(byIndex.index, 1);
  const denied = await batch([{select:"[role=listbox]",value:"未确认",optional:true,waitMs:100,retries:2}]);
  assert.equal(denied.steps[0].skipped,true);
  await run("fill","#search","内容","--enter");
  assert.deepEqual((await run("eval","window.actions")).result,{changes:2,attempts:1,submits:1});
  // Simulate a human editing a previously completed field while the next
  // control mounts. Even with explicit retries the old job must not submit.
  await run("eval", `(() => {
    const form = document.querySelector("#choices form");
    const input = form.querySelector("input");
    input.placeholder = "客户";
    window.edits = 0;
    input.oninput = () => {
      edits++;
      setTimeout(() => {
        input.value = "人工修改";
        form.insertAdjacentHTML("beforeend", '<input placeholder="联系人">');
      }, 35);
    };
    return true;
  })()`);
  const stopped = await batch([{action:"fill-form",fields:{客户:"原值",联系人:"错误"},submit:true,
    optional:true,waitMs:600,retries:2}]);
  assert.equal(stopped.steps[0].skipped,true);
  assert.deepEqual((await run("eval", `[edits,actions.submits, ...Array.from(
    document.querySelectorAll("#choices form input"), el => el.value)]`)).result, [1,1,"人工修改",""]);
  await run("eval", '(document.querySelector("#choices").remove(),true)');
  for (const noWait of [false, true]) {
    const samples = [];
    for (let i = 0; i < 20; i++) {
      const result = await batch(steps(i, noWait));
      assert.equal(result.count, 4);
      assert.ok(result.steps[3].data.tree.includes('value="Wise' + i + '"'));
      samples.push(result.elapsedMs);
    }
    report(noWait ? "Wise noWait" : "Wise", samples);
    assert.equal(Number((await run("eval", 'document.querySelector("#counter").dataset.n')).result), noWait ? 80 : 40);
  }
  // Include the actual DOM delay. Both the wait and the click must observe
  // the new control, even when its only visible change is a disabled attribute.
  for (const mode of ["wait", "click"]) {
    const samples = [];
    for (let i = 0; i < 20; i++) {
      const setup = `(() => {
        document.querySelector("#late")?.remove();
        const button = document.createElement("button");
        button.id = "late";
        button.textContent = "延迟";
        button.onclick = () => window.lateClicks = (window.lateClicks || 0) + 1;
        const mounted = ${mode === "click"};
        if (mounted) { button.disabled = true; document.body.prepend(button); }
        setTimeout(() => {
          if (mounted) button.disabled = false;
          else document.body.prepend(button);
        }, 20);
        return true;
      })()`;
      const result = await batch([{ eval: setup }, mode === "wait"
        ? { wait: { target: "#late", timeoutMs: 800 } }
        : { click: "#late", noWait: false, waitMs: 800 }]);
      samples.push(result.steps[1].elapsedMs);
    }
    report("delayed " + mode, samples);
  }
  assert.equal((await run("eval", "window.lateClicks")).result, 20);
  // CSSOM changes do not post DOM mutation records or transitionend events.
  // Measure to the actual down event, excluding the subsequent navigation probe.
  const hitLatency = [];
  for (const delay of revealDelays) {
    const result = await batch([
      {eval:prepareMask(delay)},
      {click:"#counter", waitMs:800},
      {eval:"window.releaseMask()"},
    ]);
    const trace = result.steps[2].data.result;
    assert.deepEqual([trace.hits, trace.clicks, trace.blocked], [1, 1, 0]);
    assert.ok(Number.isFinite(trace.latency) && trace.latency >= 0);
    hitLatency.push(trace.latency);
  }
  report("CSS reveal to pointer down", hitLatency);
  // Keep layout stable but mutate data-n on every activation. Time the
  // complete batch in the host and verify that no activation was skipped.
  await run("eval", `(() => {
    const grid = document.createElement('section');
    grid.id = "grid";
    grid.innerHTML = '<div class="row"><span>普通行</span><span>状态</span></div>'.repeat(4000);
    document.body.append(grid);
    return true;
  })()`);
  const startCount = Number((await run("eval", 'document.querySelector("#counter").dataset.n')).result);
  const large = [];
  for (let i = 0; i < 20; i++) {
    const result = await batch(Array.from({length: 10}, (_, n) => ({
      click: n % 2 ? "text=计数" : "role=button:计数", noWait: true,
    })));
    assert.equal(result.count, 10);
    large.push(result.elapsedMs);
  }
  report("12k nodes / 10 semantic clicks", large);
  assert.equal(Number((await run("eval", 'document.querySelector("#counter").dataset.n')).result), startCount + 200);
  // Simulate a dashboard which changes a text node on every click.
  await run("eval", `(() => {
    const meter = document.createElement("output");
    meter.id = "tick";
    meter.textContent = "0";
    document.querySelector("#counter").after(meter);
    window.updateMeter = () => { meter.textContent = String(Number(meter.textContent) + 1); };
    document.querySelector("#counter").addEventListener("click", window.updateMeter);
    return true;
  })()`);
  const live = [];
  for (let i = 0; i < 20; i++) {
    const result = await batch(Array.from({length:10}, () => ({click:"text=计数", noWait:true})));
    assert.equal(result.count, 10);
    live.push(result.elapsedMs);
  }
  report("12k nodes / 10 live text clicks", live);
  assert.equal((await run("eval", 'document.querySelector("#tick").textContent')).result, "200");
  await run("eval", '(document.querySelector("#counter").removeEventListener("click", window.updateMeter), document.querySelector("#tick").remove(),true)');
  await run("eval", '(document.querySelector("#grid").remove(),true)');
  // Count actual page-side effects when rows look identical and one mounts late.
  await run("eval", `(() => {
    const panel = document.createElement("section");
    panel.id = "orders";
    panel.innerHTML = ["a", "b"].map(id => '<div class="order" id="order-' + id +
      '"><button>归档</button><input placeholder="评语"></div>').join("");
    window.orderEvents = [];
    panel.onclick = e => window.orderEvents.push(e.target.parentElement.id);
    document.body.prepend(panel);
    return true;
  })()`);
  const ambiguous = await batch([{click:"role=button:归档", optional:true, noWait:true}]);
  assert.equal(ambiguous.steps[0].skipped, true);
  await run("click", "role=button:归档", "--within", "#order-b", "--no-wait");
  await run("fill", "placeholder=评语", "指定记录", "--within=#order-b");
  const nested = await batch([
    {click:"text=归档", within:"#order-a", noWait:true},
    {fill:"input", within:"#order-a", value:"首条"},
  ]);
  assert.equal(nested.count, 2);
  await batch([
    {eval:`(() => {
      setTimeout(() => {
        const row = document.querySelector("#order-a").cloneNode(true);
        row.id = "order-c";
        document.querySelector("#orders").append(row);
      }, 25);
      return true;
    })()`},
    {click:"role=button:归档", within:"#order-c", waitMs:800},
  ]);
  const orderTrace = (await run("eval", `({
    actions: window.orderEvents,
    values: [...document.querySelectorAll("#orders input")].slice(0,2).map(el => el.value)
  })`)).result;
  assert.deepEqual(orderTrace, {actions:["order-b", "order-a", "order-c"], values:["首条","指定记录"]});
  console.log({orderTrace});
  // A handler may recycle the same DOM node between down and release.
  // Explicit retries must not apply to an already dispatched gesture.
  await run("eval", `(() => {
    window.downCount = 0;
    const row = document.querySelector("#order-b");
    row.dataset.rowKey = "before";
    row.querySelector("button").onmousedown = () => {
      window.downCount++;
      row.dataset.rowKey = "after";
    };
    return true;
  })()`);
  async function assertRecycledStop(action) {
    const result = await webResult("batch",JSON.stringify([
      {...action, within:"#order-b", optional:true, retries:2},
      {fill:"input",within:"#order-a",value:"不得继续"},
    ]),"--tab",tab,"--continue-on-error");
    assert.equal(result.ok,false);
    assert.equal(result.steps.length,1);
    assert.equal(result.steps[0].ok,false);
    assert.match(result.steps[0].error,/记录发生变化/);
    assert.equal((await run("eval",'document.querySelector("#order-a input").value')).result,"首条");
  }
  await assertRecycledStop({click:"button"});
  assert.equal((await run("eval", "window.downCount")).result, 1);
  assert.equal((await run("eval", "window.orderEvents.length")).result, 3);
  await run("eval", `(() => {
    const row = document.querySelector("#order-b");
    const field = row.querySelector("input");
    const focus = field.focus.bind(field);
    window.focusCount = 0;
    field.onfocus = () => {
      window.focusCount++;
      row.dataset.rowKey = "next";
    };
    field.focus = (...args) => {
      focus(...args);
      // Background WebViews may update activeElement without firing focus.
      if (!window.focusCount) field.dispatchEvent(new FocusEvent("focus"));
    };
    return true;
  })()`);
  await assertRecycledStop({fill:"input",value:"错误"});
  assert.deepEqual((await run("eval", '[window.focusCount, document.querySelector("#order-b input").value]')).result,
    [1, "指定记录"]);
  await run("eval", '(document.querySelector("#orders").remove(),true)');
  // Measure the real page, including the browser's first and last motion events.
  await run("eval", `(() => {
    const box = document.querySelector("#list");
    window.motion = [];
    window.scrollContext = [];
    for (const name of ['resize','visibilitychange','wheel','pointerdown','scrollend']) {
      window.addEventListener(name, e => scrollContext.push([name,performance.now(),box.scrollTop,
        innerWidth,innerHeight,document.visibilityState,e.isTrusted]),{capture:true,passive:true});
    }
    box.onscroll = () => motion.push([performance.now(), box.scrollTop]);
    return true;
  })()`);
  const edgeSamples = [];
  for (let i = 0; i < 20; i++) {
    const result = await batch([{action:"scroll", direction:"up", amount:220, container:"#list", smooth:true}]);
    assert.equal(result.steps[0].data.scrollY, 0);
    edgeSamples.push(result.elapsedMs);
  }
  report("smooth scroll at boundary", edgeSamples);
  assert.deepEqual((await run("eval", "window.motion")).result, []);
  const scrollSamples = [];
  for (let i = 0; i < 20; i++) {
    const direction = i % 2 ? "up" : "down";
    const result = await batch([{action:"scroll", direction, amount: 220, container:"#list", smooth:true}])
      .catch(async error => {
        console.error("Scroll failure",i,JSON.stringify((await run("eval",
          '[document.querySelector("#list").scrollTop,motion.slice(-16),scrollContext.slice(-8)]')).result));
        throw error;
      });
    assert.equal(result.steps[0].data.scrollY, i % 2 ? 0 : 220);
    scrollSamples.push(result.elapsedMs);
  }
  report("smooth scroll 220px", scrollSamples);
  const traceScroll = (await run("eval", "window.motion")).result;
  const strokes = [];
  for (const [time, y] of traceScroll) {
    const stroke = strokes.at(-1);
    if (!stroke || stroke.at(-1)[1] === (strokes.length % 2 ? 220 : 0)) strokes.push([]);
    strokes.at(-1).push([time, y]);
  }
  assert.equal(strokes.length, 20);
  const gaps = [];
  for (const [index, stroke] of strokes.entries()) {
    assert.equal(stroke.at(-1)[1], index % 2 ? 0 : 220);
    for (let j = 1; j < stroke.length; j++) {
      assert.ok((stroke[j][1] - stroke[j-1][1]) * (index % 2 ? -1 : 1) > 0);
      gaps.push(stroke[j][0] - stroke[j-1][0]);
    }
  }
  gaps.sort((a,b) => a-b);
  console.log({scrollEvents:traceScroll.length, p95EventGapMs:gaps[Math.ceil(gaps.length*.95)-1]});
  const scroll = await run("scroll", "down", "300", "--container", "#list", "--smooth", "--snapshot");
  assert.equal(scroll.scrollY, 300);
  assert.equal((await run("eval", 'document.querySelector("#list").scrollTop')).result, 300);
  if (gaps.length) {
    // Have the page interrupt the compositor on a real intermediate frame.
    // A late receipt must not consume the replacement scroll.
    const stale = (await run("eval", `(() => {
      const api = window.__wiseAuto;
      const box = document.querySelector("#list");
      const go = direction => api.scroll({container:"#list", direction, smooth:true, amount:260});
      const previous = go("up");
      const next = go("down");
      const result = api.scrollProgress({scrollId:previous.scrollId});
      window.stoppedAt = null;
      box.onscroll = () => {
        if (box.scrollTop <= 300) return;
        box.onscroll = null;
        api.fx.clear();
        window.stoppedAt = box.scrollTop;
      };
      return [result.ok, result.dispatched, previous.scrollId !== next.scrollId];
    })()`)).result;
    assert.deepEqual(stale, [false,true,true]);
    await Bun.sleep(350);
    const [stopped, actual] = (await run("eval", '[window.stoppedAt,document.querySelector("#list").scrollTop]')).result;
    assert.ok(stopped > 300 && stopped < 560);
    assert.equal(actual, stopped);
    console.log({cancelledScrollY:actual});
  }
  // Exercise positional shell arguments separately from the JSON batch path.
  await run("eval", `(() => {
    const pad = document.createElement("section");
    pad.id = "input-pad";
    pad.style.cssText = "position:fixed;inset:0 auto auto 0;width:320px;background:white;z-index:1000";
    pad.innerHTML = '<div id="grip" style="height:40px">A</div><div id="slot" style="height:40px">B</div><textarea id="paste-box"></textarea>';
    document.body.appendChild(pad);
    window.releases = [];
    pad.onmouseup = e => releases.push([e.target.id,e.clientY]);
    pad.ondragstart = pad.ondrop = e => releases.push(e.type);
    return true;
  })()`);
  const payload = "  缩进\n\t尾行  \n";
  await run("paste", "--target", "#paste-box", payload);
  assert.equal((await run("eval", 'document.querySelector("#paste-box").value')).result, payload);
  const relative = await run("drag", "#grip", "--pointer", "--dy", "40", "--instant");
  assert.equal(relative.to.y - relative.from.y, 40);
  const reorder = await run("drag", "#grip", "#slot", "--after", "--aim-only");
  assert.equal(reorder.mode, "pointer");
  assert.deepEqual((await run("eval", 'window.releases')).result, [["slot",60],["slot",70]]);
  await run("eval", '(document.querySelector("#slot").onmouseup=e=>e.target.after(document.querySelector("#grip")),true)');
  const verified = await run("drag","#grip","#slot","--after");
  assert.equal(verified.placementVerified,true);
  assert.equal((await run("eval",'document.querySelector("#slot").nextElementSibling.id')).result,"grip");
  await run("eval", '(document.querySelector("#input-pad").remove(),true)');
  console.log("PASS CLI exact paste, relative pointer and sibling placement");
  await run("eval", `(() => {
    const src = document.querySelector("#counter"), dst = document.querySelector("#route");
    window.dragTrace = { moves: 0, frames: 0, starts: 0, drops: 0, ends: 0 };
    let lastFrame = false;
    src.ondragstart = event => {
      dragTrace.starts++;
      event.dataTransfer.setData("text/plain", "目标");
    };
    document.addEventListener("pointermove", () => {
      dragTrace.moves++;
      if (!lastFrame) {
        dragTrace.frames++;
        lastFrame = true;
        requestAnimationFrame(() => lastFrame = false);
      }
    });
    dst.ondragover = event => event.preventDefault();
    dst.ondrop = event => {
      dragTrace.drops++;
      dragTrace.value = event.dataTransfer.getData("text/plain");
    };
    src.ondragend = () => dragTrace.ends++;
    return true;
  })()`);
  const drag = await run("drag", "#counter", "#route", "--smooth", "--steps", "8");
  const trace = (await run("eval", "window.dragTrace")).result;
  assert.equal(trace.starts, 1);
  assert.equal(trace.moves, 8);
  assert.equal(trace.drops, 1);
  assert.equal(trace.ends, 1);
  assert.equal(trace.value, "目标");
  if (drag.smooth) assert.ok(trace.frames >= 2 && trace.frames <= trace.moves, JSON.stringify(trace));
  console.log({ smoothDrag: drag.smooth, dragFrames: trace.frames });
  // Sample event bursts separately from the requested move count. A busy
  // event handler must not cause a queue of obsolete positions next frame.
  if (drag.smooth) {
    await run("eval", `(() => {
      const dst = document.querySelector("#route");
      window.dragTrace = { moves:0, frames:0, starts:0, drops:0, ends:0 };
      document.addEventListener("pointermove", () => {
        const until = performance.now() + 42;
        while (performance.now() < until) {}
      }, { once:true });
      dst.addEventListener("drop", e => dragTrace.dropX = e.clientX, { once:true });
      return true;
    })()`);
    const adaptive = await run("drag", "#counter", "#route", "--duration", "220");
    const samples = (await run("eval", "window.dragTrace")).result;
    console.log({adaptiveMoves:samples.moves, renderedFrames:samples.frames, durationMs:adaptive.durationMs});
    assert.equal(samples.drops, 1);
    assert.equal(samples.moves, adaptive.steps);
    assert.equal(samples.frames, samples.moves);
    assert.ok(samples.frames >= 2);
    await run("eval", `(() => {
      window.dragTrace = { moves:0, frames:0, starts:0, drops:0, ends:0 };
      const dst = document.querySelector("#route");
      document.addEventListener("pointermove", () => dst.style.transform = "translateX(100px)", {once:true});
      dst.addEventListener("drop", e => dragTrace.dropX = e.clientX, { once:true });
      return true;
    })()`);
    const shifted = await run("drag", "#counter", "#route", "--duration", "180");
    const moved = (await run("eval", "window.dragTrace")).result;
    assert.equal(moved.starts, 1);
    assert.equal(moved.drops, 1);
    assert.equal(moved.ends, 1);
    assert.ok(Math.abs(shifted.to.x - drag.to.x - 100) <= 1);
    assert.ok(Math.abs(moved.dropX - shifted.to.x) <= 1);
    await run("eval", `(() => {
      window.dragTrace = { moves:0, frames:0, starts:0, drops:0, ends:0 };
      const dst = document.querySelector("#route");
      dst.style.transform = "";
      dst.dataset.rowKey = "order-1";
      document.addEventListener("pointermove", () => dst.dataset.rowKey = "order-2", {once:true});
      return true;
    })()`);
    const replaced = await batch([{ action:"drag", from:"#counter", to:"#route", durationMs:180, optional:true, retries:2 }]);
    assert.equal(replaced.steps[0].skipped, true);
    const aborted = (await run("eval", "window.dragTrace")).result;
    assert.deepEqual([aborted.starts,aborted.drops,aborted.ends], [1,0,1]);
    console.log({shiftedDropX:moved.dropX, recycledDrops:aborted.drops});
  }
  // Cancel after the fixture receives dragstart, without guessing how long
  // process startup takes. Reduced-motion and hidden pages finish synchronously.
  if (drag.smooth) {
    await run("eval", `(() => {
      const src = document.querySelector("#counter"), dst = document.querySelector("#route");
      window.cancellation = {starts:0, drops:0, ends:0};
      src.ondragstart = () => { cancellation.starts++; fetch("/start-drag"); };
      src.ondragend = () => cancellation.ends++;
      dst.ondrop = () => cancellation.drops++;
      return true;
    })()`);
    const proc = Bun.spawn([cli, "web", "drag", "#counter", "#route", "--duration", "1200", "--tab", tab], {
      env: {...process.env, WISE_WEB_FORMAT: "json"}, stdout:"pipe", stderr:"pipe", timeout:5000,
    });
    await Promise.race([dragStarted.promise, Bun.sleep(2200).then(() => { throw new Error("no dragstart"); })]);
    const cancelResult = await run("cancel");
    assert.equal(cancelResult.cancelled, true);
    const receipt = await new Response(proc.stdout).json();
    assert.notEqual(await proc.exited, 0);
    assert.equal(receipt.ok, false);
    assert.match(receipt.error.message, /取消/);
    const events = (await run("eval", "window.cancellation")).result;
    assert.deepEqual(events, {starts:1, drops:0, ends:1});
    console.log({cancelledDrag:events});
  }
  // Exercise the real CLI transport and count page-side effects, including
  // a failed optional step with explicit retries after one input was written.
  await run("eval", `(() => {
    const section = document.createElement("section");
    section.id = "form-fixture";
    section.innerHTML = '<form><button>搜索</button></form><form><input placeholder="昵称"><button id="save">保存</button></form>';
    document.body.prepend(section);
    window.formTrace = {writes:0, submits:[]};
    section.oninput = () => formTrace.writes++;
    section.onsubmit = e => { e.preventDefault(); formTrace.submits.push(e.submitter.textContent); };
    return true;
  })()`);
  const form = await run("fill-form", JSON.stringify({昵称:"Wise"}), "--submit");
  assert.equal(form.submitted, true);
  const partial = await batch([{action:"fill-form", fields:{昵称:"更新", 未挂载:"x"}, optional:true, retries:2}]);
  assert.equal(partial.steps[0].skipped, true);
  const formTrace = (await run("eval", "window.formTrace")).result;
  assert.deepEqual(formTrace, {writes:2, submits:["保存"]});
  console.log({formTrace});
  await run("eval", '(document.querySelector("#form-fixture").remove(),true)');
  const route = await batch([{ click: "#route", snapshot: true }, { fill: "placeholder=名称", value: "done" }]);
  assert.match(route.steps[0].data.snapshot.tree, /已跳转/);
  assert.equal(route.steps[0].data.spaNavigated, true);
  console.log({ spaSnapshotFillMs: route.elapsedMs });
  const cancelled = await run("click", "#cancel");
  assert.equal(cancelled.openedNewTab, undefined);
  assert.equal((await web("tabs")).count, before.count + 1);
  const popup = await run("click", "#popup");
  if (popup.openedNewTab && popup.label !== tab && !before.tabs.some(t => t.label === popup.label)) {
    created.push(popup.label);
  }
  assert.equal(popup.openedNewTab, true, JSON.stringify(popup));
  assert.equal(popup.previousLabel, tab);
  assert.equal((await web("tabs")).count, before.count + 2);
  assert.equal((await run("eval", 'document.querySelector("#popup").dataset.clicks')).result, "1");
  assert.equal(popup.url, new URL("/resolved?popup=one", server.url).href);
  assert.notEqual(await open(server.url.href + "?variant=two"), tab);
  if (process.argv.includes("--compare-stagehand")) await compareStagehand();
} finally {
  for (const label of created.reverse()) await web("close", "--tab", label);
  server.stop(true);
}
