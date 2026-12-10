/**
 * 命令前缀智能审批与只读安全判定（对齐 Antigravity 前缀匹配安全模型）。
 *
 * 核心原则：
 * - 含链式/管道/重定向/命令替换/变量展开/提权包装的复杂 shell 语句一律拒绝泛化为前缀，
 *   防止 `git status && rm -rf /` 借用 `git status` 前缀绕过审批。
 * - 仅对单条清晰命令提取 `binary` 或 `binary subcommand` 前缀（如 `bun test`、`git diff`）。
 */

/** 禁用前缀泛化的危险/复合 shell 语法字符。 */
const UNSAFE_SHELL_CONSTRUCT_RE = /[;&|`$<>(){\n\r\\]/;

/** 包装器或提权命令：不允许把包装器本身泛化为前缀。 */
const WRAPPER_OR_DANGEROUS_BINARIES = new Set([
  "sudo",
  "su",
  "doas",
  "env",
  "eval",
  "exec",
  "xargs",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "rm",
  "rmdir",
  "dd",
  "mkfs",
  "chmod",
  "chown",
  "kill",
  "killall",
  "pkill",
  "shutdown",
  "reboot",
  "curl",
  "wget",
]);

/** 常见带二级子命令的 CLI：提取两段（`binary subcommand`）作为精准前缀。 */
const TWO_TOKEN_BINARIES = new Set([
  "git",
  "bun",
  "bunx",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "cargo",
  "rustup",
  "go",
  "python",
  "python3",
  "pip",
  "pip3",
  "uv",
  "docker",
  "kubectl",
  "gh",
  "make",
  "cmake",
  "brew",
  "tauri",
  "wise",
]);

/** 严格只读的单段命令。 */
const READ_ONLY_SINGLE_BINARIES = new Set([
  "ls",
  "ll",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "which",
  "whereis",
  "whoami",
  "uname",
  "date",
  "stat",
  "file",
  "tree",
]);

/** 严格只读的二级子命令白名单。 */
const READ_ONLY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set([
    "status",
    "diff",
    "log",
    "show",
    "branch",
    "rev-parse",
    "ls-files",
    "blame",
    "grep",
    "describe",
    "tag",
  ]),
  bun: new Set(["--version", "-v"]),
  node: new Set(["--version", "-v"]),
  cargo: new Set(["metadata", "--version"]),
  docker: new Set(["ps", "images", "inspect", "logs"]),
  kubectl: new Set(["get", "describe", "logs"]),
};

function tokenizeSimpleCommand(command: string): string[] | null {
  const trimmed = command.trim();
  if (!trimmed || UNSAFE_SHELL_CONSTRUCT_RE.test(trimmed)) return null;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  // 拒绝环境变量前缀赋值（如 `FOO=1 cmd`），避免绕过 binary 检查
  if (parts[0]!.includes("=")) return null;
  return parts;
}

function normalizeBinaryToken(raw: string): string {
  const base = raw.replace(/^.*\//, "").toLowerCase();
  return base;
}

/**
 * 从单条命令中提取安全的可复用审批前缀（如 `"bun test"`、`"git diff"`、`"rg"`）。
 * 含管道/链式/命令替换/危险命令时返回 `null`。
 */
export function extractCommandApprovalPrefix(command: string | null | undefined): string | null {
  if (typeof command !== "string") return null;
  const tokens = tokenizeSimpleCommand(command);
  if (!tokens) return null;

  const firstRaw = tokens[0]!;
  const bin = normalizeBinaryToken(firstRaw);
  if (!bin || WRAPPER_OR_DANGEROUS_BINARIES.has(bin)) return null;

  if (TWO_TOKEN_BINARIES.has(bin) && tokens.length >= 2) {
    const second = tokens[1]!;
    if (!second.startsWith("-") && /^[A-Za-z0-9_:-]+$/.test(second)) {
      // git push / git reset / git clean / npm publish 等高危子命令不泛化
      if (
        (bin === "git" && /^(?:push|reset|clean|rebase|checkout|branch)$/i.test(second)) ||
        ((bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "cargo") &&
          /^(?:publish|login|adduser)$/i.test(second))
      ) {
        return null;
      }
      return `${bin} ${second}`;
    }
  }

  return bin;
}

/**
 * 判定命令是否为严格只读的安全探测命令（无管道/链式/写文件重定向）。
 */
export function isReadOnlySafeCommand(command: string | null | undefined): boolean {
  if (typeof command !== "string") return false;
  const tokens = tokenizeSimpleCommand(command);
  if (!tokens) return false;

  const bin = normalizeBinaryToken(tokens[0]!);
  if (READ_ONLY_SINGLE_BINARIES.has(bin)) {
    return true;
  }
  const allowedSubs = READ_ONLY_SUBCOMMANDS[bin];
  if (allowedSubs && tokens.length >= 2) {
    const sub = tokens[1]!;
    if (allowedSubs.has(sub)) {
      // git branch -D / -d / -m 等写操作排除
      if (bin === "git" && sub === "branch") {
        return !tokens.slice(2).some((arg) => /^-(?:[dDmM]|delete|move|copy)/.test(arg));
      }
      return true;
    }
  }
  return false;
}

/**
 * 检查命令是否命中任一用户已批准的命令前缀（必须本身是安全单条命令，且词边界匹配）。
 */
export function matchesApprovedCommandPrefix(
  command: string | null | undefined,
  approvedPrefixes: readonly string[] | null | undefined,
): boolean {
  if (typeof command !== "string" || !approvedPrefixes || approvedPrefixes.length === 0) {
    return false;
  }
  const tokens = tokenizeSimpleCommand(command);
  if (!tokens) return false;

  const normalizedTokens = [normalizeBinaryToken(tokens[0]!), ...tokens.slice(1)];
  for (const rawPrefix of approvedPrefixes) {
    const prefixTokens = tokenizeSimpleCommand(rawPrefix);
    if (!prefixTokens) continue;
    const normPrefix = [normalizeBinaryToken(prefixTokens[0]!), ...prefixTokens.slice(1)];
    if (normalizedTokens.length < normPrefix.length) continue;
    let matched = true;
    for (let i = 0; i < normPrefix.length; i += 1) {
      if (normalizedTokens[i] !== normPrefix[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** 归一化持久化存储中的命令前缀数组（去重、裁剪、过滤非法值）。 */
export function normalizeApprovedCommandPrefixes(raw: unknown): string[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return [];
    }
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const prefix = extractCommandApprovalPrefix(item);
    if (!prefix || seen.has(prefix)) continue;
    seen.add(prefix);
    result.push(prefix);
  }
  return result;
}
