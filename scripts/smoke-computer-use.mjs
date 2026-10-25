#!/usr/bin/env node
/** Opt-in macOS test. Operates only its own temporary native window. */
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm, copyFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("Computer-use smoke requires macOS, Swift and an authorized cua-driver daemon.");
const exec = promisify(execFile);
const driver = process.env.CUA_DRIVER_BIN || "cua-driver";
const run = (bin, args) => exec(bin, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
const permissions = JSON.parse((await run(driver, ["permissions", "status", "--json"])).stdout);
assert.equal(permissions.accessibility, true, "CuaDriver Accessibility permission is required");
assert.equal(permissions.screen_recording, true, "CuaDriver Screen Recording permission is required");
const dir = await mkdtemp(path.join(tmpdir(), "wise-computer-smoke-"));
let fixture;
const session = `wise-smoke-${process.pid}`;
async function call(tool, args) {
  const value = JSON.parse((await run(driver, ["call", tool, JSON.stringify({ ...args, session })])).stdout);
  if (value.isError || value.ok === false || value.error) throw new Error(`${tool}: ${JSON.stringify(value).slice(0, 1500)}`);
  return value.structuredContent ?? value;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  const bundle = path.join(dir, "Wise Automation Fixture.app");
  const macos = path.join(bundle, "Contents", "MacOS");
  await mkdir(macos, { recursive: true });
  await writeFile(path.join(bundle, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.wise.automation-fixture</string><key>CFBundleName</key><string>Wise Automation Fixture</string><key>CFBundleExecutable</key><string>WiseAutomationFixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`);
  const binary = path.join(macos, "WiseAutomationFixture");
  await run("/usr/bin/swiftc", [fileURLToPath(new URL("./fixtures/ComputerUseFixture.swift", import.meta.url)), "-o", binary]);
  await run("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
  fixture = spawn(binary, [], { stdio: "ignore" });
  let target;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const state = await call("list_windows", { pid: fixture.pid });
    target = state.windows?.find((window) => window.title === "Wise Automation Fixture");
    if (target) break;
    await sleep(100);
  }
  assert.ok(target, "fixture window was not discovered");
  const address = { pid: fixture.pid, window_id: target.window_id };
  const screenshot = path.join(dir, "fixture.png");
  const snapshot = (since) => call("get_window_state", { ...address, tree_format: "elements", screenshot_out_file: screenshot, ...(since ? { since } : {}) });
  let state = await snapshot();
  const elements = (value) => value.elements ?? value.accessibility_tree?.elements ?? [];
  const field = elements(state).find((element) => element.role?.includes("TextField") || element.label === "测试输入");
  assert.ok(field?.element_token, `input not found: ${JSON.stringify(state).slice(0, 2500)}`);
  const focused = field;
  const text = "Wise 桌面验证";
  await call("type_text", { ...address, element_token: focused.element_token, text });
  state = await snapshot();
  const button = elements(state).find((element) => element.label === "验证点击");
  assert.ok(button?.element_token, "submit button not found");
  await call("click", { ...address, element_token: button.element_token });
  state = await snapshot();
  assert.ok(JSON.stringify(state).includes(`已完成：${text}`), `click/input did not update native result: ${JSON.stringify(state).slice(0, 2500)}`);
  const png = await readFile(screenshot);
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  const report = { passed: true, pid: fixture.pid, windowId: target.window_id, permissionIdentity: permissions.source?.bundle_id, result: `已完成：${text}`, screenshotBytes: png.length };
  if (process.env.WISE_SMOKE_ARTIFACT_DIR) {
    const output = path.resolve(process.env.WISE_SMOKE_ARTIFACT_DIR);
    await mkdir(output, { recursive: true });
    await copyFile(screenshot, path.join(output, "computer-use.png"));
    await writeFile(path.join(output, "computer-use.json"), JSON.stringify(report, null, 2) + "\n");
    report.artifactDir = output;
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  // This process owns the disposable fixture. Never stop the shared Cua daemon.
  if (fixture && fixture.exitCode == null) {
    fixture.kill("SIGTERM");
    await new Promise((resolve) => fixture.once("close", resolve));
  }
  await rm(dir, { recursive: true, force: true });
}
