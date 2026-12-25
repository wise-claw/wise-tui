import { spawnSync } from "node:child_process";

// ad-hoc 签名的 designated requirement 绑定 CDHash，每次重建都会变化，导致 macOS 重装后
// 麦克风 / 语音识别 / 屏幕录制等 TCC 授权失效。本地构建优先使用钥匙串中稳定的签名身份。
function resolveMacSigningIdentity() {
  if (process.platform !== "darwin") return undefined;
  const override = process.env.APPLE_SIGNING_IDENTITY?.trim();
  if (override && override !== "-") return override;
  const listed = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  if (listed.error || listed.status !== 0) return undefined;
  const identities = [...listed.stdout.matchAll(/\d+\)\s+[0-9A-F]+\s+"([^"]+)"/g)].map((m) => m[1]);
  if (identities.length === 0) return undefined;
  return identities.includes("Wise Local Signing") ? "Wise Local Signing" : identities[0];
}

const macSigningIdentity = resolveMacSigningIdentity();
if (macSigningIdentity && !process.env.APPLE_SIGNING_IDENTITY?.trim()) {
  console.log(`[wise] 本地构建使用稳定代码签名身份：${macSigningIdentity}（可用 APPLE_SIGNING_IDENTITY 覆盖）`);
}

// Local packages keep release optimization and panic unwinding, while allowing
// parallel code generation and reuse after edits. CI uses the release profile.
const result = spawnSync("bun", ["tauri", "build", ...process.argv.slice(2)], {
  env: {
    ...process.env,
    ...(macSigningIdentity ? { APPLE_SIGNING_IDENTITY: macSigningIdentity } : {}),
    WISE_LOCAL_BUILD: "1",
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: process.env.CARGO_PROFILE_RELEASE_CODEGEN_UNITS ?? "16",
    CARGO_PROFILE_RELEASE_LTO: process.env.CARGO_PROFILE_RELEASE_LTO ?? "false",
    CARGO_PROFILE_RELEASE_INCREMENTAL: process.env.CARGO_PROFILE_RELEASE_INCREMENTAL ?? "true",
  },
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
