import { createHash } from "node:crypto";
import { existsSync, statSync, lstatSync, readlinkSync, realpathSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

export function hashPaths(root, paths) {
  const hash = createHash("sha256");
  function visit(relative, entry) {
    const path = join(root, relative);
    hash.update(JSON.stringify(relative));
    // 目录遍历已经给出了文件类型。仅顶层输入和链接需要额外查询，避免逐文件触发 ENOTDIR。
    const info = !entry || entry.isSymbolicLink() ? statSync(path, { throwIfNoEntry: false }) : entry;
    if (!info) { hash.update("missing"); return; }
    if (info.isDirectory()) {
      hash.update("directory");
      const entries = readdirSync(path, { withFileTypes: true });
      entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const child of entries) visit(join(relative, child.name), child);
    } else { hash.update("file"); hash.update(readFileSync(path)); }
  }
  for (const path of [...paths].sort()) visit(path);
  return hash.digest("hex");
}
export function dependencyStamp(root) {
  const hash = createHash("sha256");
  const visited = new Set();
  function visit(path) {
    const stat = lstatSync(path);
    hash.update(JSON.stringify(stat.isDirectory() ? [path, "directory"] : [path, stat.size, stat.mtimeMs, stat.ctimeMs]));
    if (stat.isSymbolicLink()) {
      hash.update(readlinkSync(path));
      // Linked workspace packages can change without replacing their symlink.
      if (existsSync(path)) {
        const resolved = realpathSync(path);
        if (!visited.has(resolved)) visit(resolved);
      }
      return;
    }
    if (visited.has(path)) return;
    visited.add(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) {
        if (entry !== ".cache" && entry !== ".vite" && entry !== ".vite-temp") visit(join(path, entry));
      }
    }
  }
  visit(join(root, "node_modules"));
  return hash.digest("hex");
}
export function canReuseBuild(cache, inputHash, outputHash) {
  return cache?.inputHash === inputHash && cache?.outputHash === outputHash;
}

export function shouldUseBuildCache(env, args = []) {
  const ci = env.CI && env.CI !== "false" && env.CI !== "0";
  return !ci && env.WISE_BUILD_FORCE !== "1" && !args.includes("--force");
}

export function frontendBuildInputs(root) {
  return ["src", "public", "scripts", "index.html", "mascot.html", "hud.html", "island.html", "vite.config.js", "vite.config.ts", "tsconfig.app.json", "tsconfig.json", "tsconfig.node.json", "package.json", "bun.lock", "node_modules/vscode-material-icons/generated/icons", ...readdirSync(root).filter(name => name.startsWith(".env"))];
}

export async function buildFrontendStages(run) {
  // Both checks must finish before validation or cache publication, including on failure.
  const results = await Promise.allSettled([
    run("类型检查", ["x", "tsc", "-p", "tsconfig.app.json"]),
    run("前端打包", ["x", "vite", "build"]),
  ]);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  await run("启动资源检查", ["run", "scripts/check-build-performance.mjs"]);
}

function runCommand(root, label, args) {
  const started = performance.now();
  const childEnv = { ...process.env };
  if (!childEnv.NODE_OPTIONS || !childEnv.NODE_OPTIONS.includes("--max-old-space-size")) {
    childEnv.NODE_OPTIONS = [childEnv.NODE_OPTIONS, "--max-old-space-size=8192"]
      .filter(Boolean)
      .join(" ");
  }
  return new Promise((resolve, reject) => {
    const child = spawn("bun", args, { cwd: root, env: childEnv, stdio: "inherit", shell: process.platform === "win32" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      console.log(`[build] ${label} ${(performance.now() - started).toFixed(0)} ms`);
      if (code === 0) resolve();
      else reject(new Error(`${label}失败（${signal ?? code}）`));
    });
  });
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const cachePath = join(root, "node_modules/.cache/wise/frontend-build.json");
  const local = shouldUseBuildCache(process.env, process.argv.slice(2));
  const inputs = frontendBuildInputs(root);
  // Dependency metadata catches installs/patches without hashing every vendor file.
  const env = Object.entries(process.env).filter(([key]) => key.startsWith("VITE_") || key === "NODE_ENV").sort();
  const fingerprint = () => createHash("sha256").update(hashPaths(root, inputs)).update(dependencyStamp(root)).update(JSON.stringify(env)).update(process.version).update(process.versions.bun ?? "").digest("hex");
  const inputHash = local ? fingerprint() : null;
  let cache;
  try { cache = JSON.parse(readFileSync(cachePath, "utf8")); } catch {}
  const outputHash = local && cache?.inputHash === inputHash && existsSync(join(root, "dist/index.html"))
    ? hashPaths(root, ["dist"]) : null;
  if (local && outputHash && canReuseBuild(cache, inputHash, outputHash)) {
    console.log("[build] 前端输入与产物未变，复用已验证构建");
    return;
  }
  await buildFrontendStages((label, args) => runCommand(root, label, args));
  if (local && fingerprint() === inputHash) {
    mkdirSync(dirname(cachePath), { recursive: true });
    const temporary = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ inputHash, outputHash: hashPaths(root, ["dist"]) }));
    renameSync(temporary, cachePath);
  } else if (local) {
    console.log("[build] 构建期间输入发生变化，不缓存本次产物");
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(`[build] ${error.message}`); process.exitCode = 1; });
}
