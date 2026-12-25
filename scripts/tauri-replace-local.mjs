import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const positional = process.argv.slice(2).find((arg) => arg !== "--" && !arg.startsWith("-"));
const destination = resolve(positional ?? process.env.WISE_APP_DEST ?? "/Applications/Wise.app");

if (process.platform !== "darwin") {
  console.error("[wise] 本地应用替换命令仅支持 macOS");
  process.exit(1);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function findBuiltBundle() {
  const targetRoot = resolve(projectRoot, process.env.CARGO_TARGET_DIR || "src-tauri/target");
  const roots = [targetRoot];
  if (existsSync(targetRoot)) {
    for (const entry of readdirSync(targetRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(targetRoot, entry.name));
    }
  }
  const bundles = roots.map((root) => join(root, "release/bundle/macos/Wise.app")).filter(existsSync);
  if (bundles.length === 0) {
    console.error("[wise] 未找到构建产物 Wise.app，构建可能未生成 macOS 应用包");
    process.exit(1);
  }
  if (bundles.length === 1) return bundles[0];
  return bundles.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

function isRunningApp(destination) {
  const escaped = `${destination}/Contents/MacOS/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const result = spawnSync("pgrep", ["-f", escaped], { encoding: "utf8" });
  return result.status === 0 && result.stdout.trim().length > 0;
}

function quitRunningApp(destination) {
  if (!isRunningApp(destination)) return;
  console.log(`[wise] 正在退出运行中的 ${destination}…`);
  spawnSync("osascript", ["-e", 'tell application id "com.wise.desktop" to quit'], { stdio: "ignore" });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && isRunningApp(destination)) sleep(200);
  if (isRunningApp(destination)) {
    console.error(`[wise] ${destination} 仍在运行，请先手动退出后重试`);
    process.exit(1);
  }
}

function bumpPatchVersion() {
  const packagePath = resolve(projectRoot, "package.json");
  const tauriConfPath = resolve(projectRoot, "src-tauri/tauri.conf.json");
  const cargoPath = resolve(projectRoot, "src-tauri/Cargo.toml");
  const current = JSON.parse(readFileSync(packagePath, "utf8")).version;
  if (typeof current !== "string" || !/^\d+\.\d+\.\d+/.test(current)) {
    console.error(`[wise] 无法解析当前版本号：${current}`);
    process.exit(1);
  }
  const next = current.replace(/^(\d+\.\d+\.)(\d+)/, (_, prefix, patch) => `${prefix}${Number(patch) + 1}`);

  const replaceOnce = (filePath, pattern) => {
    const content = readFileSync(filePath, "utf8");
    if (!pattern.test(content)) {
      console.error(`[wise] 未在 ${filePath} 中找到版本号`);
      process.exit(1);
    }
    writeFileSync(
      filePath,
      content.replace(pattern, (_, before, _oldVersion, after) => `${before}${next}${after}`),
    );
  };

  replaceOnce(packagePath, /("version":\s*")([^"]+)(")/);
  replaceOnce(tauriConfPath, /("version":\s*")([^"]+)(")/);
  replaceOnce(cargoPath, /(^\[package\][\s\S]*?^version\s*=\s*")([^"]+)(")/m);

  console.log(`[wise] 版本号升级：${current} -> ${next}`);
  return next;
}

bumpPatchVersion();
console.log("[wise] 构建 Wise.app（仅 app 包，跳过 DMG）…");
const build = spawnSync(
  process.execPath,
  [fileURLToPath(new URL("./tauri-build-local.mjs", import.meta.url)), "--bundles", "app"],
  { cwd: projectRoot, stdio: "inherit", env: process.env },
);
if (build.error) {
  console.error(build.error.message);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const source = findBuiltBundle();
if (!existsSync(join(source, "Contents/MacOS/wise"))) {
  console.error(`[wise] 构建产物不完整：缺少 ${join(source, "Contents/MacOS/wise")}`);
  process.exit(1);
}

quitRunningApp(destination);

const parent = dirname(destination);
mkdirSync(parent, { recursive: true });
try {
  accessSync(parent, constants.W_OK);
} catch {
  console.error(`[wise] 没有写入 ${parent} 的权限，请使用有权限的账户或指定其他目标路径`);
  process.exit(1);
}

const staging = `${destination}.replacing-${process.pid}`;
const backup = `${destination}.backup-${process.pid}`;
rmSync(staging, { recursive: true, force: true });
rmSync(backup, { recursive: true, force: true });

console.log(`[wise] 复制到 ${destination}…`);
const copy = spawnSync("ditto", [source, staging], { stdio: "inherit" });
if (copy.error) {
  rmSync(staging, { recursive: true, force: true });
  console.error(copy.error.message);
  process.exit(1);
}
if (copy.status !== 0) {
  rmSync(staging, { recursive: true, force: true });
  process.exit(copy.status ?? 1);
}
spawnSync("xattr", ["-dr", "com.apple.quarantine", staging], { stdio: "ignore" });

const hadExisting = existsSync(destination);
try {
  if (hadExisting) renameSync(destination, backup);
  renameSync(staging, destination);
} catch (error) {
  rmSync(staging, { recursive: true, force: true });
  if (hadExisting && existsSync(backup) && !existsSync(destination)) {
    try {
      renameSync(backup, destination);
    } catch {
      console.error(`[wise] 替换失败，旧应用保留在 ${backup}`);
      process.exit(1);
    }
  }
  console.error(`[wise] 替换应用失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
if (hadExisting) rmSync(backup, { recursive: true, force: true });

console.log(`[wise] 已替换本地应用：${destination}`);
