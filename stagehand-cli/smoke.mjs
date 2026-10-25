#!/usr/bin/env node
/** Opt-in real-browser regression: local fixture only, no model or login profile. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const dir = await mkdtemp(path.join(tmpdir(), "wise-browser-smoke-"));
const server = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const name = req.url === "/second" ? "第二页" : "第一页";
  res.end(`<!doctype html><title>${name}</title><style>body{height:3000px}#drag{width:80px;height:60px;background:blue;position:absolute;top:200px;left:20px}#drop{width:160px;height:100px;background:#ddd;position:absolute;top:200px;left:300px}</style><h1>${name}</h1><input id="name"><button onclick="document.querySelector('#result').textContent=document.querySelector('#name').value">提交</button><p id="result"></p><div id="drag" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','ok')">drag</div><div id="drop" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='dropped'">drop</div>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const cli = spawn(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url))], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, STAGEHAND_SCREENSHOT_DIR: dir },
});
let stderr = "";
cli.stderr.on("data", (chunk) => { stderr += chunk; });
const waiting = new Map();
let counter = 0;
createInterface({ input: cli.stdout }).on("line", (line) => {
  let value;
  try { value = JSON.parse(line); } catch { return; }
  const pending = waiting.get(value.id);
  if (!pending) return;
  waiting.delete(value.id);
  clearTimeout(pending.timer);
  value.ok ? pending.resolve(value.result) : pending.reject(new Error(value.error));
});
cli.on("exit", () => {
  for (const pending of waiting.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(`sidecar exited: ${stderr.slice(-2000)}`));
  }
  waiting.clear();
});
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++counter;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timeout`)); }, 60_000);
    waiting.set(id, { resolve, reject, timer });
    cli.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
}
try {
  await call("start", { env: "local", headed: false, persistAuth: false });
  await call("open", { url: base });
  assert.equal((await call("status")).url, `${base}/`);
  await call("viewport", { width: 1024, height: 768 });
  await call("waitLoad", { state: "domcontentloaded", timeout: 5000 });
  await call("fill", { target: "#name", value: "Wise 自动化" });
  await call("click", { target: "button" });
  assert.equal((await call("get", { field: "text", target: "#result" })).value, "Wise 自动化");
  const first = (await call("tabList")).find((tab) => tab.active);
  const second = await call("tabNew", { url: `${base}/second` });
  assert.equal((await call("get", { field: "title" })).value, "第二页");
  const firstTarget = first.pageId ?? first.index;
  const secondTarget = second.pageId ?? second.index;
  const titles = await Promise.all([
    call("get", { field: "title", targetTab: firstTarget }),
    call("get", { field: "title", targetTab: secondTarget }),
    call("get", { field: "title", targetTab: firstTarget }),
  ]);
  assert.deepEqual(titles.map((result) => result.value), ["第一页", "第二页", "第一页"]);
  await Promise.all([
    call("fill", { target: "#name", value: "窗口一", targetTab: firstTarget }),
    call("fill", { target: "#name", value: "窗口二", targetTab: secondTarget }),
  ]);
  assert.equal((await call("get", { field: "value", target: "#name", targetTab: firstTarget })).value, "窗口一");
  assert.equal((await call("get", { field: "value", target: "#name", targetTab: secondTarget })).value, "窗口二");
  await call("tabSwitch", { targetId: first.pageId ?? first.index });
  assert.equal((await call("get", { field: "title" })).value, "第一页");
  await call("tabSwitch", { targetId: second.pageId ?? second.index });
  await call("tabClose", { targetId: first.pageId ?? first.index });
  assert.equal((await call("get", { field: "title" })).value, "第二页");
  await call("mouseHover", { x: 40, y: 220 });
  await call("mouseDrag", { x1: 40, y1: 220, x2: 340, y2: 230 });
  assert.equal((await call("get", { field: "text", target: "#drop" })).value, "dropped");
  await call("mouseScroll", { dx: 0, dy: 400 });
  // Browser input dispatch can complete before the animation frame applies scroll.
  await call("waitTimeout", { ms: 200 });
  assert.ok(await call("evaluate", { expression: "window.scrollY > 0" }));
  const image = await call("screenshot", { path: path.join(dir, "nested", "result.png"), fullPage: true });
  assert.ok((await stat(image.path)).size > 0);
  assert.ok(JSON.stringify(image).length < 500, "screenshot result must not inline binary bytes");
  const state = await call("snapshot");
  assert.ok(state);
  await call("stop");
  assert.equal((await call("status")).running, false);
  console.log("Browser smoke passed: navigation, URL, viewport, wait, fill/click, concurrent commands with tab targets, tab identity/close, hover/drag/scroll, screenshot, snapshot, stop.");
} finally {
  if (cli.exitCode == null && !cli.killed) {
    await call("stop").catch(() => {});
    cli.stdin.end();
    const timer = setTimeout(() => cli.kill("SIGTERM"), 3000);
    await new Promise((resolve) => cli.once("close", resolve));
    clearTimeout(timer);
  }
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
