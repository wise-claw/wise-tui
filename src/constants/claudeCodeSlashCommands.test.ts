import { describe, expect, test } from "bun:test";
import {
  CLAUDE_BUILTIN_SLASH_COMMANDS,
  claudeSlashCommandTokens,
  findClaudeBuiltinCommand,
} from "./claudeCodeSlashCommands";

/**
 * 官方命令基线：https://code.claude.com/docs/en/commands.md
 * 该清单用于锁住「与 Claude 同步」的状态：新增/移除官方命令时同步更新此数组，
 * 否则下面的对比测试会失败——这是刻意的，避免补全目录静默漂移。
 */
const OFFICIAL_LABELS = [
  "add-dir",
  "advisor",
  "agents",
  "artifact-capabilities",
  "artifact-diagramming",
  "artifacts",
  "auto-mode-setup",
  "autocompact",
  "autofix-pr",
  "background",
  "batch",
  "branch",
  "btw",
  "bug",
  "cd",
  "chrome",
  "claude-api",
  "claude-in-chrome",
  "clear",
  "code-review",
  "color",
  "compact",
  "config",
  "context",
  "copy",
  "cost",
  "dataviz",
  "debug",
  "deep-research",
  "design",
  "design-consent",
  "design-login",
  "design-revoke",
  "design-sync",
  "desktop",
  "diff",
  "doctor",
  "effort",
  "exit",
  "export",
  "fast",
  "feedback",
  "fewer-permission-prompts",
  "focus",
  "fork",
  "goal",
  "heapdump",
  "help",
  "hooks",
  "ide",
  "import",
  "init",
  "insights",
  "install-github-app",
  "install-slack-app",
  "keybindings",
  "list-agents",
  "login",
  "logout",
  "loop",
  "mcp",
  "memory",
  "mobile",
  "model",
  "output-style",
  "passes",
  "permissions",
  "plan",
  "plugin",
  "plugin-authoring",
  "powerup",
  "privacy-settings",
  "radio",
  "rate-limit-options",
  "recap",
  "release-notes",
  "reload-plugins",
  "reload-skills",
  "remote-control",
  "remote-env",
  "rename",
  "restart",
  "resume",
  "review",
  "rewind",
  "run",
  "run-skill-generator",
  "sandbox",
  "schedule",
  "scroll-speed",
  "security-review",
  "setup-bedrock",
  "setup-vertex",
  "simplify",
  "skill-doctor",
  "skills",
  "slides",
  "stats",
  "status",
  "statusline",
  "stickers",
  "stop",
  "subtask",
  "tasks",
  "team-onboarding",
  "teleport",
  "terminal-setup",
  "theme",
  "tui",
  "ultrareview",
  "update-config",
  "upgrade",
  "usage",
  "usage-credits",
  "verify",
  "voice",
  "web-setup",
  "workflow-authoring",
  "workflows",
];

/** Wise 自有条目：不进官方基线，但必须保留（本地拦截 / 扩展入口）。 */
const WISE_LABELS = ["models", "new", "ultracode", "ultraplan"];

describe("claudeCodeSlashCommands", () => {
  test("covers the official Claude Code command set", () => {
    const labels = new Set(CLAUDE_BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.label));
    expect(OFFICIAL_LABELS.filter((label) => !labels.has(label))).toEqual([]);
  });

  test("keeps Wise-local entries", () => {
    const labels = new Set(CLAUDE_BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.label));
    for (const label of WISE_LABELS) {
      expect(labels.has(label)).toBe(true);
    }
  });

  test("has no labels outside official + Wise sets", () => {
    const known = new Set([...OFFICIAL_LABELS, ...WISE_LABELS]);
    const unknown = CLAUDE_BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.label).filter(
      (label) => !known.has(label),
    );
    expect(unknown).toEqual([]);
  });

  test("labels and aliases stay unique and lowercase slash tokens", () => {
    const tokens = new Map<string, string>();
    for (const cmd of CLAUDE_BUILTIN_SLASH_COMMANDS) {
      expect(cmd.label).toMatch(/^[a-z0-9][-a-z0-9]*$/);
      expect(cmd.description.trim().length).toBeGreaterThan(0);
      expect(tokens.has(cmd.label)).toBe(false);
      tokens.set(cmd.label, cmd.label);

      for (const alias of cmd.aliases ?? []) {
        expect(alias).toMatch(/^[a-z0-9][-a-z0-9]*$/);
        // 一个 token 只能指向一条命令：别名为独立命令时不应重复登记。
        expect(tokens.has(alias)).toBe(false);
        tokens.set(alias, cmd.label);
      }
    }
  });

  test("includes high-signal commands from recent CLI releases", () => {
    const labels = CLAUDE_BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.label);
    for (const label of [
      "goal",
      "workflows",
      "deep-research",
      "fork",
      "subtask",
      "code-review",
      "artifacts",
      "autocompact",
      "list-agents",
      "output-style",
      "rate-limit-options",
      "restart",
      "import",
      "cd",
    ]) {
      expect(labels).toContain(label);
    }
  });

  test("is sorted by label for stable diffs", () => {
    const labels = CLAUDE_BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.label);
    const sorted = [...labels].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(labels).toEqual(sorted);
  });

  test("resolves labels and aliases to the canonical command", () => {
    expect(findClaudeBuiltinCommand("bg")?.label).toBe("background");
    expect(findClaudeBuiltinCommand("rc")?.label).toBe("remote-control");
    expect(findClaudeBuiltinCommand("tp")?.label).toBe("teleport");
    expect(findClaudeBuiltinCommand("allowed-tools")?.label).toBe("permissions");
    expect(findClaudeBuiltinCommand("checkpoint")?.label).toBe("rewind");
    expect(findClaudeBuiltinCommand("Code-Review")?.label).toBe("code-review");
    expect(findClaudeBuiltinCommand("not-a-command")).toBeNull();
  });

  test("token set covers labels plus aliases", () => {
    const tokens = claudeSlashCommandTokens();
    const labelCount = CLAUDE_BUILTIN_SLASH_COMMANDS.length;
    expect(tokens.size).toBeGreaterThan(labelCount);
    expect(tokens.has("bg")).toBe(true);
    expect(tokens.has("feedback")).toBe(true);
  });
});
