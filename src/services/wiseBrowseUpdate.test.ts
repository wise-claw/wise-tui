import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareRuntime, installRuntimeUpdate, runtimeVersion, UPDATE_INTERVAL_MS } from "../../stagehand-cli/updater.mjs";

async function fixture(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wise-update-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ dependencies: { "@browserbasehq/stagehand": "^4", zod: "^4" } }));
    await sdk(dir, "4.0.0");
    await run(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
async function sdk(dir: string, version: string) {
  const target = path.join(dir, "node_modules/@browserbasehq/stagehand");
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, "package.json"), JSON.stringify({ version }));
}

test("auto updates obey the preference and persisted 24h throttle, manual update bypasses both", () => fixture(async dir => {
  let calls = 0;
  const install = async () => { calls++; return { version: "4.1.0", updated: true }; };
  await prepareRuntime(dir, { enabled: false, install, now: 100 });
  expect(calls).toBe(0);
  await prepareRuntime(dir, { install, now: 100 });
  await prepareRuntime(dir, { install, now: 200 });
  expect(calls).toBe(1);
  await prepareRuntime(dir, { install, now: 100 + UPDATE_INTERVAL_MS });
  await prepareRuntime(dir, { enabled: false, force: true, install });
  expect(calls).toBe(3);
}));

test("active SDK users defer updates across processes and manual updates fail visibly", () => fixture(async dir => {
  let calls = 0;
  const install = async () => { calls++; return { version: "4.1.0", updated: true }; };
  await prepareRuntime(dir, { enabled: false, register: true });
  await prepareRuntime(dir, { install });
  expect(calls).toBe(0);
  await expect(prepareRuntime(dir, { force: true, install })).rejects.toThrow("正在使用");
}));

test("failed automatic updates retain the installed SDK and throttle retries", () => fixture(async dir => {
  let calls = 0;
  const install = async () => { calls++; throw new Error("offline"); };
  await prepareRuntime(dir, { install, now: 100 });
  await prepareRuntime(dir, { install, now: 200 });
  expect(calls).toBe(1);
  expect(await runtimeVersion(dir)).toBe("4.0.0");
  expect(JSON.parse(await readFile(path.join(dir, "update-state.json"), "utf8")).error).toBe("offline");
  await expect(prepareRuntime(dir, { force: true, install })).rejects.toThrow("offline");
}));

test("staged installer swaps only complete updates and preserves the manifest range", () => fixture(async dir => {
  await expect(installRuntimeUpdate(dir, { run: async () => { throw new Error("network"); } })).rejects.toThrow("network");
  expect(await runtimeVersion(dir)).toBe("4.0.0");
  const result = await installRuntimeUpdate(dir, { validate: async () => {}, run: async (_bin: string, args: string[], options: { cwd: string }) => {
    expect(args).toContain("@browserbasehq/stagehand");
    expect(args).not.toContain("--latest");
    await sdk(options.cwd, "4.2.0");
  } });
  expect(result).toEqual({ version: "4.2.0", updated: true });
  expect(await runtimeVersion(dir)).toBe("4.2.0");
  expect(JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")).dependencies["@browserbasehq/stagehand"]).toBe("^4");
}));


test("an SDK import validation failure never replaces working dependencies", () => fixture(async dir => {
  await expect(installRuntimeUpdate(dir, {
    run: async (_bin: string, _args: string[], options: { cwd: string }) => { await sdk(options.cwd, "4.3.0"); },
    validate: async () => { throw new Error("invalid SDK import"); },
  })).rejects.toThrow("invalid SDK import");
  expect(await runtimeVersion(dir)).toBe("4.0.0");
}));
