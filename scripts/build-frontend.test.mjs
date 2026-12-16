import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPaths, canReuseBuild, dependencyStamp, shouldUseBuildCache, frontendBuildInputs, buildFrontendStages } from "./build-frontend.mjs";

test("cache rejects changed source, deleted output, and patched dependencies", () => {
  const root = mkdtempSync(join(tmpdir(), "wise-build-cache-"));
  try {
    mkdirSync(join(root, "node_modules/vendor"), { recursive: true });
    writeFileSync(join(root, "node_modules/vendor/index.js"), "original");
    writeFileSync(join(root, "source.ts"), "first");
    writeFileSync(join(root, "output.js"), "built");
    const input = hashPaths(root, ["source.ts"]);
    const output = hashPaths(root, ["output.js"]);
    const cache = { inputHash: input, outputHash: output };
    expect(canReuseBuild(cache, input, output)).toBe(true);
    writeFileSync(join(root, "source.ts"), "changed");
    expect(canReuseBuild(cache, hashPaths(root, ["source.ts"]), output)).toBe(false);
    rmSync(join(root, "output.js"));
    expect(canReuseBuild(cache, input, hashPaths(root, ["output.js"]))).toBe(false);
    const deps = dependencyStamp(root);
    mkdirSync(join(root, "node_modules/.vite-temp"));
    writeFileSync(join(root, "node_modules/.vite-temp/config.js"), "temporary");
    expect(dependencyStamp(root)).toBe(deps);
    writeFileSync(join(root, "node_modules/vendor/index.js"), "patched dependency");
    expect(dependencyStamp(root)).not.toBe(deps);
    expect(canReuseBuild(null, input, output)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("local builds cache by default; CI and explicit rebuilds always run checks", () => {
  expect(shouldUseBuildCache({})).toBe(true);
  expect(shouldUseBuildCache({ CI: "false" })).toBe(true);
  expect(shouldUseBuildCache({ CI: "true", WISE_LOCAL_BUILD: "1" })).toBe(false);
  expect(shouldUseBuildCache({ WISE_BUILD_FORCE: "1" })).toBe(false);
  expect(shouldUseBuildCache({}, ["--force"])).toBe(false);
});

test("all HTML entries and script dependencies invalidate the cached build", () => {
  const root = mkdtempSync(join(tmpdir(), "wise-build-inputs-"));
  try {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "island.html"), "first");
    writeFileSync(join(root, "scripts/runtime.mjs"), "first");
    const inputs = frontendBuildInputs(root);
    const initial = hashPaths(root, inputs);
    writeFileSync(join(root, "island.html"), "changed");
    const changedEntry = hashPaths(root, inputs);
    expect(changedEntry).not.toBe(initial);
    writeFileSync(join(root, "scripts/runtime.mjs"), "changed");
    expect(hashPaths(root, inputs)).not.toBe(changedEntry);
    writeFileSync(join(root, ".env.local"), "VITE_FEATURE=1");
    expect(frontendBuildInputs(root)).toContain(".env.local");
    expect(inputs).toContain("vite.config.js");
    expect(inputs).toContain("vite.config.ts");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("linked package edits invalidate dependencies without following cycles", () => {
  const root = mkdtempSync(join(tmpdir(), "wise-build-links-"));
  try {
    mkdirSync(join(root, "node_modules"));
    mkdirSync(join(root, "linked"));
    writeFileSync(join(root, "linked/index.js"), "first");
    symlinkSync(join(root, "linked"), join(root, "node_modules/vendor"), "junction");
    symlinkSync(join(root, "node_modules"), join(root, "linked/back"), "junction");
    const initial = dependencyStamp(root);
    writeFileSync(join(root, "linked/index.js"), "changed");
    expect(dependencyStamp(root)).not.toBe(initial);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("type check and bundling overlap, validation waits for both", async () => {
  const calls = [];
  const complete = [];
  const stages = buildFrontendStages((label) => {
    calls.push(label);
    if (calls.length <= 2) return new Promise(resolve => complete.push(resolve));
    return Promise.resolve();
  });
  expect(calls).toEqual(["类型检查", "前端打包"]);
  complete[0]();
  await Promise.resolve();
  expect(calls).toHaveLength(2);
  complete[1]();
  await stages;
  expect(calls).toEqual(["类型检查", "前端打包", "启动资源检查"]);
});

test("failed type checking waits for bundling and never validates successful artifacts", async () => {
  const calls = [];
  let finishBundle;
  let settled = false;
  const stages = buildFrontendStages((label) => {
    calls.push(label);
    if (label === "类型检查") return Promise.reject(new Error("invalid types"));
    return new Promise(resolve => { finishBundle = resolve; });
  }).finally(() => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  finishBundle();
  await expect(stages).rejects.toThrow("invalid types");
  expect(calls).toEqual(["类型检查", "前端打包"]);
});

test("source hashing follows linked directories and detects missing link targets", () => {
  const root = mkdtempSync(join(tmpdir(), "wise-build-source-links-"));
  try {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "shared"));
    const file = join(root, "shared/value.ts");
    symlinkSync(join(root, "shared"), join(root, "src/linked"), "junction");
    writeFileSync(file, "one");
    const first = hashPaths(root, ["src"]);
    writeFileSync(file, "two");
    const second = hashPaths(root, ["src"]);
    expect(second).not.toBe(first);
    rmSync(join(root, "shared"), { recursive: true });
    expect(hashPaths(root, ["src"])).not.toBe(second);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
