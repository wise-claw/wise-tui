import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Repository } from "../../types";
import {
  matchExecutionEngineToken,
  matchRepositoryToken,
  parseBotChatConfigCommand,
} from "./botChatConfigCommand";
import { BotChatConfigNoticeCard } from "./BotChatConfigNoticeCard";

const REPOS: Repository[] = [
  {
    id: 1,
    name: "wise-tui",
    displayName: "Wise TUI",
    path: "/Users/sjl/Documents/github/wise-tui",
    repositoryType: "frontend",
    createdAt: "",
    updatedAt: "",
  },
  {
    id: 2,
    name: "wise-api",
    path: "/Users/sjl/Documents/github/wise-api",
    repositoryType: "backend",
    createdAt: "",
    updatedAt: "",
  },
];

describe("botChatConfigCommand", () => {
  test("matches execution engine aliases", () => {
    expect(matchExecutionEngineToken("Claude Code")).toEqual({ kind: "matched", engineId: "claude" });
    expect(matchExecutionEngineToken("codex")).toEqual({ kind: "matched", engineId: "codex-rpc" });
    expect(matchExecutionEngineToken("Antigravity")).toEqual({
      kind: "matched",
      engineId: "antigravity",
    });
    expect(matchExecutionEngineToken("agy")).toEqual({ kind: "matched", engineId: "antigravity" });
    expect(matchExecutionEngineToken("Cursor")).toEqual({ kind: "matched", engineId: "cursor" });
    expect(matchExecutionEngineToken("DeepSeek")).toEqual({ kind: "matched", engineId: "deepseek" });
    expect(matchExecutionEngineToken("unknown-ai")).toEqual({
      kind: "not_found",
      query: "unknown-ai",
    });
  });

  test("matches repositories by name, displayName, path, ambiguity, and unbind keywords", () => {
    expect(matchRepositoryToken("wise-tui", REPOS)).toEqual({
      kind: "matched",
      repository: REPOS[0]!,
    });
    expect(matchRepositoryToken("Wise TUI", REPOS)).toEqual({
      kind: "matched",
      repository: REPOS[0]!,
    });
    expect(matchRepositoryToken("/Users/sjl/Documents/github/wise-api/", REPOS)).toEqual({
      kind: "matched",
      repository: REPOS[1]!,
    });
    expect(matchRepositoryToken("wise", REPOS)).toEqual({
      kind: "ambiguous",
      query: "wise",
      candidates: REPOS,
    });
    expect(matchRepositoryToken("独立工作区", REPOS)).toEqual({ kind: "unbind" });
    expect(matchRepositoryToken("clear", REPOS)).toEqual({ kind: "unbind" });
  });

  test("parses slash commands for engine and repository", () => {
    const envCmd = parseBotChatConfigCommand("/env codex", { repositories: REPOS });
    expect(envCmd?.engineIntent).toEqual({ kind: "set", engineId: "codex-rpc" });

    const envPicker = parseBotChatConfigCommand("/环境", { repositories: REPOS });
    expect(envPicker?.engineIntent).toEqual({ kind: "pick" });

    const repoCmd = parseBotChatConfigCommand("/repo wise-tui", { repositories: REPOS });
    expect(repoCmd?.repoIntent).toEqual({ kind: "bind", repository: REPOS[0]! });

    const repoUnbind = parseBotChatConfigCommand("/目录 clear", { repositories: REPOS });
    expect(repoUnbind?.repoIntent).toEqual({ kind: "unbind" });
  });

  test("parses natural language single and combined directives", () => {
    const engineOnly = parseBotChatConfigCommand("把执行环境改成 Antigravity", {
      repositories: REPOS,
    });
    expect(engineOnly?.engineIntent).toEqual({ kind: "set", engineId: "antigravity" });
    expect(engineOnly?.repoIntent).toBeUndefined();

    const shortEngine = parseBotChatConfigCommand("改用 Codex", { repositories: REPOS });
    expect(shortEngine?.engineIntent).toEqual({ kind: "set", engineId: "codex-rpc" });

    const repoOnly = parseBotChatConfigCommand("关联仓库 wise-tui", { repositories: REPOS });
    expect(repoOnly?.repoIntent).toEqual({ kind: "bind", repository: REPOS[0]! });

    const unbind = parseBotChatConfigCommand("解绑仓库目录", { repositories: REPOS });
    expect(unbind?.repoIntent).toEqual({ kind: "unbind" });

    const combined = parseBotChatConfigCommand("把执行环境改成 Codex，仓库目录切到 wise-api", {
      repositories: REPOS,
    });
    expect(combined?.engineIntent).toEqual({ kind: "set", engineId: "codex-rpc" });
    expect(combined?.repoIntent).toEqual({ kind: "bind", repository: REPOS[1]! });

    const bothPickers = parseBotChatConfigCommand("调整执行环境和仓库目录", {
      repositories: REPOS,
    });
    expect(bothPickers?.engineIntent).toEqual({ kind: "pick" });
    expect(bothPickers?.repoIntent).toEqual({ kind: "pick" });
  });

  test("extracts target member mention in team chat", () => {
    const teamCmd = parseBotChatConfigCommand("@总管协调员 把执行环境改成 Cursor", {
      repositories: REPOS,
      knownMemberNames: ["总管协调员", "开发实现搭档"],
    });
    expect(teamCmd?.targetMemberNames).toEqual(["总管协调员"]);
    expect(teamCmd?.engineIntent).toEqual({ kind: "set", engineId: "cursor" });
  });

  test("does NOT hijack normal task prompts or questions", () => {
    expect(
      parseBotChatConfigCommand("帮我对比一下 Claude Code 和 Codex 的差异", { repositories: REPOS }),
    ).toBeNull();
    expect(
      parseBotChatConfigCommand("用 Codex 帮我写一个登录接口测试", { repositories: REPOS }),
    ).toBeNull();
    expect(
      parseBotChatConfigCommand("请检查 wise-tui 仓库里的报错日志", { repositories: REPOS }),
    ).toBeNull();
    expect(
      parseBotChatConfigCommand("切换到 Codex，然后帮我重构整个登录模块", { repositories: REPOS }),
    ).toBeNull();
    expect(
      parseBotChatConfigCommand("当前执行环境是什么？", { repositories: REPOS }),
    ).toBeNull();
  });

  test("BotChatConfigNoticeCard renders applied changes and interactive pickers", () => {
    const html = renderToStaticMarkup(
      <BotChatConfigNoticeCard
        notice={{
          id: "n-1",
          userPrompt: "调整执行环境和仓库目录",
          createdAt: Date.now(),
          appliedLines: ["执行环境：Claude Code → Codex"],
          showEnginePicker: true,
          showRepoPicker: true,
          unbindRepoLabel: "独立工作区",
        }}
        currentEngineId="codex-rpc"
        currentRepositoryId={1}
        availableEngines={["claude", "codex-rpc", "antigravity"]}
        repositories={REPOS}
        onPickEngine={() => {}}
        onPickRepository={() => {}}
      />,
    );
    expect(html).toContain("调整执行环境和仓库目录");
    expect(html).toContain("执行环境：Claude Code → Codex");
    expect(html).toContain("选择执行环境");
    expect(html).toContain("Antigravity");
    expect(html).toContain("选择作用仓库目录");
    expect(html).toContain("Wise TUI");
    expect(html).toContain("独立工作区");
  });
});
