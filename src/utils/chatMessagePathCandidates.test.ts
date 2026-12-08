import { afterEach, describe, expect, test } from "bun:test";
import {
  clearChatMessagePathProbeCache,
  extractChatPathTokens,
  extractUniqueProbePathsFromMarkdown,
  parseInlineCodePathToken,
  resolveExistingChatPaths,
} from "./chatMessagePathCandidates";

afterEach(() => {
  clearChatMessagePathProbeCache();
});

describe("extractChatPathTokens", () => {
  test("提取目录、文件与带行号的路径并剥离周围中英文标点", () => {
    const text =
      "依据：design/command-surface/README.md，目录 src/components/GitPanel/、README.md:54-75，以及 (configNavigation.ts:2)。";
    const tokens = extractChatPathTokens(text);
    expect(
      tokens.map((t) => ({
        displayText: t.displayText,
        probePath: t.probePath,
        line: t.line,
      })),
    ).toEqual([
      {
        displayText: "design/command-surface/README.md",
        probePath: "design/command-surface/README.md",
        line: null,
      },
      {
        displayText: "src/components/GitPanel/",
        probePath: "src/components/GitPanel/",
        line: null,
      },
      {
        displayText: "README.md:54-75",
        probePath: "README.md",
        line: 54,
      },
      {
        displayText: "configNavigation.ts:2",
        probePath: "configNavigation.ts",
        line: 2,
      },
    ]);
  });

  test("跳过 URL、花括号 glob 与纯数字分数", () => {
    const text =
      "访问 https://example.com/a/b.ts，检查 src-tauri/src/{skills,mcp,extensions,a2a}/，Phase 1/2 已完成，版本 v1.2。";
    const tokens = extractChatPathTokens(text);
    expect(tokens).toEqual([]);
  });

  test("支持解析单条行内代码路径", () => {
    expect(parseInlineCodePathToken("src/components/BotWorkbench/")).toMatchObject({
      displayText: "src/components/BotWorkbench/",
      probePath: "src/components/BotWorkbench/",
      line: null,
    });
    expect(parseInlineCodePathToken("design/digital-employee/requirements-implementation.md:24")).toMatchObject({
      probePath: "design/digital-employee/requirements-implementation.md",
      line: 24,
    });
    expect(parseInlineCodePathToken("npm run test")).toBeNull();
  });
});

describe("extractUniqueProbePathsFromMarkdown", () => {
  test("跳过围栏代码块并去重提取正文与表格候选路径", () => {
    const md = [
      "| 模块 | 路径 |",
      "| --- | --- |",
      "| Git | src/components/GitPanel/、README.md:54-75 |",
      "| 规划 | `design/command-surface/README.md` |",
      "",
      "```ts",
      'import x from "ignored/in/fence.ts";',
      "```",
    ].join("\n");

    const paths = extractUniqueProbePathsFromMarkdown(md);
    expect(paths).toContain("src/components/GitPanel/");
    expect(paths).toContain("README.md");
    expect(paths).toContain("design/command-surface/README.md");
    expect(paths).not.toContain("ignored/in/fence.ts");
  });
});

describe("resolveExistingChatPaths", () => {
  test("仅返回存在路径并复用短时缓存避免重复探测", async () => {
    let calls = 0;
    const probeFn = async (_repo: string | null | undefined, paths: string[]) => {
      calls += 1;
      return paths
        .filter((p) => p === "src/components/GitPanel/" || p === "design/command-surface/README.md")
        .map((p) => ({
          path: p,
          kind: p.endsWith("/") ? ("dir" as const) : ("file" as const),
        }));
    };

    const candidates = [
      "src/components/GitPanel/",
      "design/command-surface/README.md",
      "non/existent/path.ts",
    ];
    const first = await resolveExistingChatPaths("/repo", candidates, probeFn);
    expect(first.get("src/components/GitPanel/")).toBe("dir");
    expect(first.get("design/command-surface/README.md")).toBe("file");
    expect(first.has("non/existent/path.ts")).toBe(false);
    expect(calls).toBe(1);

    const second = await resolveExistingChatPaths("/repo", candidates, probeFn);
    expect(second.get("src/components/GitPanel/")).toBe("dir");
    expect(calls).toBe(1);
  });
});
