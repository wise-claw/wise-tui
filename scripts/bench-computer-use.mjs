#!/usr/bin/env node
/**
 * Wise Computer Use Local Golden Benchmark Harness (macOS).
 *
 * Uses a persistent `cua-driver mcp` JSON-RPC 2.0 stdio pipe (mirroring Wise's real
 * `mcp_client.rs` production path) against a disposable native macOS Swift fixture window
 * without stealing foreground focus or touching user applications:
 *   1. Window discovery & foreground focus-steal guard
 *   2. Targeted `query` AX read vs. full AX read (latency & payload/token savings)
 *   3. Single-round-trip compiled `run_steps` batch (type + click + wait_for + observe)
 *   4. Incremental diff read (`since: "latest"`) after UI mutation
 *   5. High-DPI cropped `zoom` image verification on the persistent MCP connection
 *
 * Usage:
 *   node scripts/bench-computer-use.mjs
 */
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.error("Benchmark requires macOS with an authorized cua-driver.");
  process.exit(1);
}

const exec = promisify(execFile);
const driver = process.env.CUA_DRIVER_BIN || "cua-driver";
const run = (bin, args) =>
  exec(bin, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 12 * 1024 * 1024 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowMs = () => Number(process.hrtime.bigint() / 1_000_000n);

async function frontmostProcess() {
  // A locally built GUI can lack a bundle identifier. Compare process IDs
  // rather than treating AppleScript's "missing value" as an application.
  const { stdout } = await run("/usr/bin/osascript", [
    "-l", "JavaScript", "-e",
    'ObjC.import("AppKit"); const a = $.NSWorkspace.sharedWorkspace.frontmostApplication; JSON.stringify({pid:a.processIdentifier, bundle:ObjC.unwrap(a.bundleIdentifier) || null})',
  ]);
  const app = JSON.parse(stdout);
  assert.ok(Number.isInteger(app.pid) && app.pid > 0, "Could not verify foreground application");
  return app;
}

class PersistentCuaMcp {
  constructor(bin, session) {
    this.session = session;
    this.nextId = 1;
    this.pending = new Map();
    this.proc = spawn(bin, ["mcp"], { stdio: ["pipe", "pipe", "ignore"] });
    this.rl = createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.method === "ping" && msg.id != null) {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        return;
      }
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`MCP ${method} timed out`));
      }, 25_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async init() {
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "wise-cu-bench", version: "1.0.0" },
    });
    this.proc.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
    );
  }

  async call(tool, args) {
    const t0 = nowMs();
    const res = await this.request("tools/call", {
      name: tool,
      arguments: { ...args, session: this.session },
    });
    const elapsedMs = nowMs() - t0;
    const rawStr = JSON.stringify(res);
    if (res.isError) {
      throw new Error(`${tool} failed (${elapsedMs}ms): ${rawStr.slice(0, 1200)}`);
    }
    const content = Array.isArray(res.content) ? res.content : [];
    const imageBlock = content.find((c) => c.type === "image" && c.data);
    let data = res.structuredContent;
    if (!data) {
      const textBlock = content.find((c) => c.type === "text" && c.text);
      if (textBlock) {
        try {
          data = JSON.parse(textBlock.text);
        } catch {
          data = { text: textBlock.text };
        }
      } else {
        data = res;
      }
    }
    return { data, imageBase64: imageBlock?.data ?? null, elapsedMs, rawChars: rawStr.length };
  }

  close() {
    this.rl.close();
    if (this.proc.exitCode == null) this.proc.kill("SIGTERM");
  }
}

const permissions = JSON.parse((await run(driver, ["permissions", "status", "--json"])).stdout);
assert.equal(permissions.accessibility, true, "CuaDriver Accessibility permission is required");
assert.equal(permissions.screen_recording, true, "CuaDriver Screen Recording permission is required");

const dir = await mkdtemp(path.join(tmpdir(), "wise-cu-bench-"));
const session = `wise-bench-${process.pid}`;
const mcp = new PersistentCuaMcp(driver, session);
let fixture;

const results = [];


try {
  await mcp.init();

  // Compile & launch disposable LSUIElement fixture window in background
  const bundle = path.join(dir, "Wise Automation Fixture.app");
  const macos = path.join(bundle, "Contents", "MacOS");
  await mkdir(macos, { recursive: true });
  await writeFile(
    path.join(bundle, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.wise.automation-fixture</string><key>CFBundleName</key><string>Wise Automation Fixture</string><key>CFBundleExecutable</key><string>WiseAutomationFixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`,
  );
  const binary = path.join(macos, "WiseAutomationFixture");
  await run("/usr/bin/swiftc", [
    fileURLToPath(new URL("./fixtures/ComputerUseFixture.swift", import.meta.url)),
    "-o",
    binary,
  ]);
  await run("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
  const activationLog = path.join(dir, "activation");
  await writeFile(activationLog, "");
  const frontBefore = await frontmostProcess();
  fixture = spawn(binary, [], {
    stdio: "ignore",
    env: { ...process.env, WISE_FIXTURE_ACTIVATION_LOG: activationLog },
  });

  // 1. Window discovery
  let target;
  let discoverMs = 0;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const res = await mcp.call("list_windows", { pid: fixture.pid });
    discoverMs = res.elapsedMs;
    target = res.data.windows?.find((w) => w.title === "Wise Automation Fixture");
    if (target) break;
    await sleep(100);
  }
  assert.ok(target, "fixture window was not discovered");
  results.push({ case: "1_window_discovery", ok: true, latencyMs: discoverMs });

  const addr = { pid: fixture.pid, window_id: target.window_id };

  // 2. Full AX read vs Targeted `query` AX read
  const fullSnap = await mcp.call("get_window_state", {
    ...addr,
    include_screenshot: false,
    tree_format: "markdown",
  });
  const querySnap = await mcp.call("get_window_state", {
    ...addr,
    query: "验证点击",
    include_screenshot: false,
    tree_format: "markdown",
  });
  assert.match(fullSnap.data.tree_markdown, /测试输入/);
  assert.match(querySnap.data.tree_markdown, /验证点击/);
  assert.equal(querySnap.imageBase64, null);
  const tokenSavingsPct =
    fullSnap.rawChars > 0
      ? Math.max(0, Math.round(((fullSnap.rawChars - querySnap.rawChars) / fullSnap.rawChars) * 100))
      : 0;
  results.push({
    case: "2_targeted_query_read",
    ok: true,
    fullLatencyMs: fullSnap.elapsedMs,
    queryLatencyMs: querySnap.elapsedMs,
    fullChars: fullSnap.rawChars,
    queryChars: querySnap.rawChars,
    payloadSavingsPct: tokenSavingsPct,
  });

  // 3. Compiled single-round-trip `run_steps` batch (semantic role+name targeting + observe diff)
  const payloadText = "Wise 黄金基准测试";
  const batchRes = await mcp.call("run_steps", {
    ...addr,
    steps: [
      { tool: "type_text", args: { role: "textfield", name: "测试输入", text: payloadText } },
      { tool: "click", args: { role: "button", name: "验证点击" } },
      { wait_for: { text: `已完成：${payloadText}`, timeout_ms: 3000 } },
    ],
    observe: { include_screenshot: false, since: "latest" },
  });
  assert.equal(batchRes.data.ok, true);
  assert.equal(batchRes.data.executed, 3);
  assert.equal(batchRes.data.observation?.state?.window_title, `已完成：${payloadText}`);
  results.push({
    case: "3_compiled_run_steps_batch",
    ok: true,
    latencyMs: batchRes.elapsedMs,
    llmRoundTrips: 1,
  });

  // 4. Incremental `since: "latest"` diff read
  const diffRes = await mcp.call("get_window_state", {
    ...addr,
    since: "latest",
    include_screenshot: false,
  });
  assert.equal(diffRes.data.window_title, `已完成：${payloadText}`);
  assert.ok(diffRes.data.since && diffRes.data.snapshot_id);
  results.push({
    case: "4_incremental_diff_read",
    ok: true,
    latencyMs: diffRes.elapsedMs,
    diffChars: diffRes.rawChars,
  });

  // 5. High-DPI `zoom` crop capture on persistent MCP connection
  const shotRes = await mcp.call("get_window_state", {
    ...addr,
    include_screenshot: true,
    max_dimension: 1280,
  });
  const zoomRes = await mcp.call("zoom", {
    ...addr,
    x1: 10,
    y1: 10,
    x2: 260,
    y2: 180,
  });
  assert.ok(shotRes.data.capture_id && shotRes.imageBase64);
  assert.ok(zoomRes.imageBase64, "zoom must return its own image");
  const crop = path.join(dir, "crop.img");
  await writeFile(crop, Buffer.from(zoomRes.imageBase64, "base64"));
  const { stdout: info } = await run("/usr/bin/sips", [
    "-g", "format", "-g", "pixelWidth", "-g", "pixelHeight", crop,
  ]);
  const format = info.match(/format: (\w+)/)?.[1];
  const width = Number(info.match(/pixelWidth: (\d+)/)?.[1]);
  const height = Number(info.match(/pixelHeight: (\d+)/)?.[1]);
  assert.ok(width > 0 && height > 0 && ["jpeg", "png"].includes(format), info);
  results.push({
    case: "5_retina_zoom_crop",
    ok: true,
    captureLatencyMs: shotRes.elapsedMs,
    zoomLatencyMs: zoomRes.elapsedMs,
    hasInlineImage: Boolean(zoomRes.imageBase64),
    format, width, height,
  });

  const frontAfter = await frontmostProcess();
  // Catch transient activation even if focus was restored before sampling.
  const focusStolen = frontAfter.pid === fixture.pid || (await readFile(activationLog, "utf8")) !== "";
  assert.equal(focusStolen, false, "The fixture became active during background operations");
  const stableForeground = frontBefore.pid === frontAfter.pid;
  if (!stableForeground) {
    // This measurement was interrupted by another app. Never count it as a pass.
    console.error("External foreground change. Discarding this sample.");
    process.exitCode = 75;
  }

  const summary = {
    passed: stableForeground,
    transport: "persistent_mcp_stdio",
    passedCases: results.filter((r) => r.ok).length,
    totalCases: results.length,
    focusStolen,
    stableForeground,
    frontmostApp: frontAfter.bundle,
    frontmostPid: frontAfter.pid,
    permissionIdentity: permissions.source?.bundle_id ?? null,
    results,
  };
  console.log(JSON.stringify(summary, null, 2));
} finally {
  mcp.close();
  if (fixture && fixture.exitCode == null) {
    fixture.kill("SIGTERM");
    await new Promise((resolve) => fixture.once("close", resolve));
  }
  await rm(dir, { recursive: true, force: true });
}
