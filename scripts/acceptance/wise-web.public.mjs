// Opt-in smoke test with a running, isolated Wise development workspace.
// bun scripts/acceptance/wise-web.public.mjs
// Public component demos only. Do not submit forms or use existing tabs.
import assert from "node:assert/strict";
import { web } from "./wise-web-cli.mjs";

async function demo(url, test) {
  const before = await web("tabs");
  assert.ok(!before.tabs.some(t => t.url === url), "Demo already open, use an isolated workspace");
  const page = await web("open", url, "--snapshot");
  assert.ok(page.label && !before.tabs.some(t => t.label === page.label));
  const run = (...args) => web(...args,"--tab",page.label);
  try {
    assert.equal(page.url, url);
    await test(run, page.snapshot);
    console.log("PASS", url);
  } finally {
    await run("close");
  }
}

await demo("https://www.selenium.dev/selenium/web/web-form.html", async (run, snapshot) => {
  const choices = await run("find", "--role", "combobox");
  assert.deepEqual(choices.matches.map(m=>m.name), ["Dropdown (select)"]);
  assert.match(snapshot.tree, /\[link\] "Return to index"/);
  await run("select", choices.matches[0].ref, "Two");
  await run("fill", "label=Text input", "Wise");
  const result = await run("eval", '[document.querySelector("select").value,document.querySelector("#my-text-id").value]');
  assert.deepEqual(result.result, ["2","Wise"]);
});
await demo("https://www.selenium.dev/selenium/web/dynamic.html", async (run, snapshot) => {
  assert.ok(snapshot.pageToken);
  assert.equal((await run("wait", "--text", "Reveal a new input", "--timeout", "2500")).settled, true);
  assert.equal((await run("wait", "#revealed", "--hidden", "--timeout", "1200")).settled, true);
  const result = await run("batch", JSON.stringify([
    {click:"role=button:Reveal a new input"}, {wait:{target:"#revealed",timeoutMs:3500}},
    {fill:"#revealed",value:"就绪",waitMs:3500},
  ]), "--if-page", snapshot.pageToken);
  assert.equal(result.steps[1].data.settled, true);
  assert.equal((await run("eval",'document.querySelector("#revealed").value')).result, "就绪");
});
await demo("https://www.w3.org/WAI/ARIA/apg/patterns/combobox/examples/combobox-autocomplete-list/", async run => {
  const tree = (await run("snapshot", "-i")).tree;
  for (const label of ["Read This First", "About This Example", "Keyboard Support"]) {
    assert.ok(tree.includes('[link] "' + label + '"'), label);
  }
  await run("select", "role=combobox:State", "California", "--wait", "2500");
  assert.equal((await run("eval", 'document.querySelector("[role=combobox]").value')).result, "California");
});
await demo("https://www.w3.org/WAI/ARIA/apg/patterns/grid/examples/data-grids/", async run => {
  // No CSS, row indexes or DOM evaluation to choose the target. The grid
  // repeats the same category on different dates, below the scrollport.
  const region = ["--within","row=Dining Out","--also","14-Jan-16"];
  const automatic = await run("find","Hungry Folks Place","--role","link","--context");
  assert.equal(automatic.matches.length,1);
  assert.equal(automatic.matches[0].context.within,"row=14-Jan-16");
  const inferred = await run("find","--role","link","--within",automatic.matches[0].context.within);
  assert.deepEqual(inferred.matches.map(m=>m.ref),[automatic.matches[0].ref]);
  const records = await run("find","--role","link",...region);
  assert.deepEqual(records.matches.map(m=>m.name),["Hungry Folks Place"]);
  await run("scroll",records.matches[0].ref,...region,"--instant");
  assert.equal((await run("wait","--text","Hungry Folks Place",...region,"--timeout","1500")).settled,true);
  assert.equal((await run("wait",records.matches[0].ref,...region,"--actionable","--timeout","1500")).settled,true);
  const visible = await run("find","--role","link","--viewport",...region);
  assert.deepEqual(visible.matches.map(m=>m.ref),[records.matches[0].ref]);
});
await demo("https://the-internet.herokuapp.com/hovers", async run => {
  const modes = [];
  for (const index of [1,2,3,1]) {
    const target = ".figure:nth-of-type(" + index + ") img";
    const response = await run("hover",target,"--wait","1000");
    modes.push(response.hoverMode);
    const visible = await run("find", "View profile", "--role", "link", "--viewport");
    assert.equal(visible.count, 1);
    const state = (await run("eval", 'Array.from(document.querySelectorAll(".figure"),n=>[n.matches(":hover"),!!n.querySelector(".figcaption").getClientRects().length])')).result;
    assert.deepEqual(state.map(pair=>pair[1]), [1,2,3].map(n=>n===index));
    assert.equal(response.nativeHover,state[index-1][0]);
  }
  console.log("Hover modes",modes);
});
