// bun scripts/acceptance/wise-web.navigation.mjs in an isolated running Wise workspace.
// The destination deliberately reuses the same selectors as the outgoing page.
import assert from "node:assert/strict";
import { web, webResult } from "./wise-web-cli.mjs";

const fixture = '<button id="save" onclick="this.dataset.n=Number(this.dataset.n||0)+1">保存</button><input id="email">';
const server = Bun.serve({
  hostname:"127.0.0.1", port:0,
  fetch(request) {
    const ready = new URL(request.url).pathname === "/b";
    return new Response(`<!doctype html><meta charset="utf-8"><title>Route</title>
      <main>${ready ? fixture : "准备"}</main>
      <script>
        if (sessionStorage.getItem("insert")) {
          sessionStorage.removeItem("insert");
          document.querySelector("main").innerHTML = ${JSON.stringify(fixture)};
        }
      </script>`, {headers:{"Content-Type":"text/html; charset=utf-8"}});
  },
});
const before = await web("tabs");
assert.ok(!before.tabs.some(t=>t.active && t.url.startsWith("about:blank")));
const tab = (await web("open", server.url.href, "--snapshot")).label;
assert.ok(tab && !before.tabs.some(t=>t.label===tab));
const run = (...args) => web(...args,"--tab",tab);
try {
  for (const [mode, operation, waitMs=850, retries=0] of [
    ["spa","click"], ["spa","fill"], ["navigate","click"], ["reload","fill"],
    ["spa","click",0,1], ["back-to-original","fill"], ["coalesced","fill"],
    ["same-route","click"], ["same-route","fill"],
  ]) {
    const same = mode === "same-route";
    const insert = 'document.querySelector("main").innerHTML=' + JSON.stringify(fixture);
    const swap = {
      navigate:'location.href="/b"',
      reload:'sessionStorage.setItem("insert","1");location.reload()',
      "back-to-original":'history.pushState({},"","/b");history.replaceState({},"","/a");' + insert,
      "same-route":'history.replaceState({loaded:true},"","/a");' + insert,
    }[mode] ?? 'history.pushState({},"","/b");' + insert;
    const setup = `(() => {
      history.replaceState({}, "", "/a");
      document.querySelector("main").innerHTML = "准备";
      setTimeout(() => { ${swap} }, 70);
      return true;
    })()`;
    const target = operation === "click" ? {click:"#save"} : {fill:"#email", value:"仅原页面"};
    const steps = [{eval:setup}, mode === "coalesced" ? target : {...target,optional:true,waitMs,retries},
      {fill:"#email",value:"后续写入"}];
    if (same) steps.pop();
    const result = await webResult("batch", JSON.stringify(steps), "--tab", tab);
    assert.equal(result.ok, same, JSON.stringify(result));
    assert.equal(result.steps.length, 2);
    if (!same) assert.match(result.steps[1].error, /页面已切换/);
    const state = await run("eval", `[location.pathname,Number(document.querySelector("#save").dataset.n||0),
      document.querySelector("#email").value]`);
    assert.deepEqual(state.result, [
      same || mode === "reload" || mode === "back-to-original" ? "/a" : "/b",
      Number(same && operation === "click"), same && operation === "fill" ? "仅原页面" : "",
    ]);
    console.log("PASS", mode, operation, retries ? "with explicit retry" : "");
  }
  for (const event of ["focus","beforeinput","input","change"]) {
    const setup = `(() => {
      history.replaceState({}, "", "/a");
      document.querySelector("main").innerHTML =
        '<form><input id="email"><button>保存</button></form><input id="after">';
      const field = document.querySelector("#email");
      field.form.onsubmit = e => { e.preventDefault(); field.dataset.submitted = "1" };
      field.addEventListener("${event}", () => history.pushState({}, "", "/b"), {once:true});
      return true;
    })()`;
    const result = await webResult("batch", JSON.stringify([
      {eval:setup},
      {fill:"#email",value:"仅原页面",enter:true,optional:true,retries:1},
      {fill:"#after",value:"不应写入"},
    ]), "--tab", tab);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.steps.length, 2);
    assert.match(result.steps[1].error, /页面已切换/);
    const state = await run("eval", `[location.pathname,document.querySelector("#email").value,
      Boolean(document.querySelector("#email").dataset.submitted),document.querySelector("#after").value]`);
    assert.deepEqual(state.result, ["/b",["input","change"].includes(event) ? "仅原页面" : "",false,""]);
    console.log("PASS reused input", event);
  }
} finally {
  await run("close");
  server.stop(true);
}
