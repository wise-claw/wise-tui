/** Runtime updates are staged separately; SDK users register before importing it. */
import { mkdir, readFile, writeFile, readdir, rm, mkdtemp, copyFile, rename } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { acquireProcessLock, isProcessAlive } from "./ipc.mjs";

const exec = promisify(execFile);
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const sdk = "node_modules/@browserbasehq/stagehand/package.json";
const readJson = async file => JSON.parse(await readFile(file, "utf8"));
export async function runtimeVersion(dir) {
  return (await readJson(path.join(dir, sdk)).catch(() => ({}))).version ?? null;
}

export async function installRuntimeUpdate(dir, { run = exec, validate = async cwd => {
  await exec(process.execPath, ["--input-type=module", "-e", "await import('@browserbasehq/stagehand'); await import('zod');"],
    { cwd, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
} } = {}) {
  const stage = await mkdtemp(path.join(dir, ".update-"));
  const modules = path.join(dir, "node_modules");
  const backup = path.join(stage, "previous_modules");
  let moved = false;
  let installed = false;
  try {
    await copyFile(path.join(dir, "package.json"), path.join(stage, "package.json"));
    const bun = !!process.versions.bun;
    await run(bun ? process.execPath : process.platform === "win32" ? "npm.cmd" : "npm",
      bun ? ["update", "@browserbasehq/stagehand", "zod"] : ["update", "@browserbasehq/stagehand", "zod", "--no-save", "--no-audit", "--no-fund"],
      { cwd: stage, timeout: 90_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
        shell: !bun && process.platform === "win32" });
    const version = await runtimeVersion(stage);
    if (!version) throw new Error("更新包缺少 Stagehand SDK");
    await validate(stage);
    if (version === await runtimeVersion(dir)) return { version, updated: false };
    try { await rename(modules, backup); moved = true; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    try { await rename(path.join(stage, "node_modules"), modules); }
    catch (error) { if (moved) { await rename(backup, modules); moved = false; } throw error; }
    installed = true;
    return { version, updated: true };
  } finally {
    // Preserve the backup if restoring the previous tree failed.
    if (!moved || installed) await rm(stage, { recursive: true, force: true });
  }
}

/** Called under a cross-process gate. Holders live for the lifetime of the SDK import. */
export async function prepareRuntime(dir, { enabled = true, force = false, register = false,
  now = Date.now(), install = installRuntimeUpdate } = {}) {
  const release = await acquireProcessLock(path.join(dir, ".runtime-update-lock"));
  try {
    const holders = path.join(dir, ".runtime-users");
    await mkdir(holders, { recursive: true });
    let active = false;
    for (const name of await readdir(holders)) {
      if (isProcessAlive(Number(name))) active = true;
      else await rm(path.join(holders, name), { force: true });
    }
    const statePath = path.join(dir, "update-state.json");
    const state = await readJson(statePath).catch(() => ({}));
    let result = { version: await runtimeVersion(dir), updated: false };
    if (force && active) throw new Error("浏览器运行时正在使用，请先停止浏览器后再更新");
    if (!active && (force || (enabled && (!Number.isFinite(state.checkedAt) || now < state.checkedAt || now - state.checkedAt >= UPDATE_INTERVAL_MS)))) {
      try {
        result = await install(dir);
        await writeFile(statePath, JSON.stringify({ checkedAt: now, ...result }), { mode: 0o600 });
      } catch (error) {
        await writeFile(statePath, JSON.stringify({ checkedAt: now, error: String(error.message ?? error) }), { mode: 0o600 });
        if (force) throw error;
      }
    }
    if (register) await writeFile(path.join(holders, String(process.pid)), "", { mode: 0o600 });
    return result;
  } finally { await release(); }
}

/**
 * Fast, non-blocking runtime registration for hot startup paths.
 * Registers the current PID immediately and returns whether an async update check is due.
 */
export async function registerRuntimeHolder(dir, { enabled = true, now = Date.now() } = {}) {
  const holders = path.join(dir, ".runtime-users");
  await mkdir(holders, { recursive: true });
  await writeFile(path.join(holders, String(process.pid)), "", { mode: 0o600 }).catch(() => {});
  if (!enabled) return { updateDue: false };
  const statePath = path.join(dir, "update-state.json");
  const state = await readJson(statePath).catch(() => ({}));
  const updateDue = !Number.isFinite(state.checkedAt)
    || now < state.checkedAt
    || now - state.checkedAt >= UPDATE_INTERVAL_MS;
  return { updateDue };
}
