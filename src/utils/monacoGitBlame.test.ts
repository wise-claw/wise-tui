import { describe, expect, test, beforeEach } from "bun:test";
import {
  buildBlameGutterRows,
  buildBlameLineMap,
  clearGitBlameCache,
  formatBlameInlineText,
  formatBlameRelativeTime,
  formatBlameTooltip,
  getCachedGitBlame,
  getOrLoadGitBlame,
  gitBlameCacheKey,
  resolveBlameLineAnnotation,
  setCachedGitBlame,
  truncateBlameSummary,
  GIT_BLAME_CACHE_MAX_ENTRIES,
  GIT_BLAME_INLINE_SUMMARY_MAX_CHARS,
  GIT_BLAME_UNCOMMITTED_TEXT,
} from "./monacoGitBlame";
import type { GitBlameLineEntry } from "../types";

const NOW_MS = 1_700_000_000_000;
const NOW_S = NOW_MS / 1000;

function entry(patch: Partial<GitBlameLineEntry> = {}): GitBlameLineEntry {
  return {
    line: 1,
    sha: "abc1234567890",
    author: "申蛟隆",
    summary: "feat: 支持浏览器",
    timestamp: NOW_S - 4 * 30 * 86400,
    content: "ensureMainThreadCongestionProbe();",
    ...patch,
  };
}

describe("formatBlameRelativeTime", () => {
  test("各时间档位", () => {
    expect(formatBlameRelativeTime(NOW_S - 10, NOW_MS)).toBe("刚刚");
    expect(formatBlameRelativeTime(NOW_S - 120, NOW_MS)).toBe("2 分钟前");
    expect(formatBlameRelativeTime(NOW_S - 7200, NOW_MS)).toBe("2 小时前");
    expect(formatBlameRelativeTime(NOW_S - 3 * 86400, NOW_MS)).toBe("3 天前");
    expect(formatBlameRelativeTime(NOW_S - 4 * 30 * 86400, NOW_MS)).toBe("4 个月前");
    expect(formatBlameRelativeTime(NOW_S - 2 * 365 * 86400, NOW_MS)).toBe("2 年前");
  });

  test("未来时间戳按刚刚处理", () => {
    expect(formatBlameRelativeTime(NOW_S + 500, NOW_MS)).toBe("刚刚");
  });
});

describe("truncateBlameSummary / formatBlameInlineText", () => {
  test("短摘要原样保留", () => {
    expect(truncateBlameSummary("feat: 支持浏览器")).toBe("feat: 支持浏览器");
  });

  test("超长摘要截断加省略号", () => {
    const long = "x".repeat(200);
    const out = truncateBlameSummary(long);
    expect(out.length).toBe(GIT_BLAME_INLINE_SUMMARY_MAX_CHARS);
    expect(out.endsWith("…")).toBe(true);
  });

  test("行内文本格式：作者, 相对时间 • 摘要", () => {
    expect(formatBlameInlineText(entry(), NOW_MS)).toBe("申蛟隆, 4 个月前 • feat: 支持浏览器");
  });

  test("空摘要只显示作者与时间", () => {
    expect(formatBlameInlineText(entry({ summary: "" }), NOW_MS)).toBe("申蛟隆, 4 个月前");
  });
});

describe("formatBlameTooltip", () => {
  test("四行：作者 · 绝对时间 / 摘要 / 短 sha · 操作提示", () => {
    expect(formatBlameTooltip({ entry: entry(), absoluteTime: "2026年6月11日 17:38" })).toBe(
      ["申蛟隆 · 2026年6月11日 17:38", "feat: 支持浏览器", "abc12345 · 点击查看提交详情"].join("\n"),
    );
  });

  test("空摘要回退为「无提交说明」", () => {
    expect(formatBlameTooltip({ entry: entry({ summary: "  " }), absoluteTime: "t" })).toContain(
      "\n无提交说明\n",
    );
  });
});

describe("buildBlameLineMap / resolveBlameLineAnnotation", () => {
  const lines = [entry({ line: 1 }), entry({ line: 2, content: "bootstrapAppTheme();" })];
  const map = buildBlameLineMap(lines);

  test("按行号索引", () => {
    expect(map.get(2)?.content).toBe("bootstrapAppTheme();");
  });

  test("行内容一致 → commit 注解", () => {
    const out = resolveBlameLineAnnotation({
      entry: map.get(1),
      lineContent: "ensureMainThreadCongestionProbe();",
      fileDirty: false,
      nowMs: NOW_MS,
    });
    expect(out?.kind).toBe("commit");
    if (out?.kind === "commit") {
      expect(out.entry.sha).toBe("abc1234567890");
    }
  });

  test("行内容被改动 → 未提交的更改", () => {
    const out = resolveBlameLineAnnotation({
      entry: map.get(1),
      lineContent: "changed();",
      fileDirty: true,
      nowMs: NOW_MS,
    });
    expect(out).toEqual({ kind: "uncommitted", text: GIT_BLAME_UNCOMMITTED_TEXT });
  });

  test("脏文件新增行（无 blame 条目）→ 未提交的更改", () => {
    const out = resolveBlameLineAnnotation({
      entry: undefined,
      lineContent: "newLine();",
      fileDirty: true,
      nowMs: NOW_MS,
    });
    expect(out?.kind).toBe("uncommitted");
  });

  test("干净文件无 blame 条目 → 不展示", () => {
    expect(
      resolveBlameLineAnnotation({
        entry: undefined,
        lineContent: "x",
        fileDirty: false,
        nowMs: NOW_MS,
      }),
    ).toBeNull();
  });
});

describe("blame 缓存", () => {  beforeEach(() => clearGitBlameCache());

  test("写入后可命中", () => {
    const key = gitBlameCacheKey("/repo", "a.ts", "HEAD");
    setCachedGitBlame(key, [entry()]);
    expect(getCachedGitBlame(key)?.length).toBe(1);
    expect(getCachedGitBlame("missing")).toBeUndefined();
  });

  test("超过上限逐出最久未用", () => {
    const first = gitBlameCacheKey("/repo", "first.ts", "HEAD");
    setCachedGitBlame(first, [entry()]);
    const half = Math.floor(GIT_BLAME_CACHE_MAX_ENTRIES / 2);
    for (let i = 0; i < half; i++) {
      setCachedGitBlame(gitBlameCacheKey("/repo", `f${i}.ts`, "HEAD"), [entry()]);
    }
    // 命中 first 提升热度，再灌入另一半条目触发逐出。
    getCachedGitBlame(first);
    for (let i = half; i < GIT_BLAME_CACHE_MAX_ENTRIES; i++) {
      setCachedGitBlame(gitBlameCacheKey("/repo", `f${i}.ts`, "HEAD"), [entry()]);
    }
    expect(getCachedGitBlame(first)).toBeDefined();
    expect(getCachedGitBlame(gitBlameCacheKey("/repo", "f0.ts", "HEAD"))).toBeUndefined();
  });
});

describe("getOrLoadGitBlame", () => {
  beforeEach(() => clearGitBlameCache());

  test("同一 key 的并发请求共用一次加载", async () => {
    let calls = 0;
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const load = async () => {
      calls += 1;
      await gate;
      return [entry()];
    };
    const key = gitBlameCacheKey("/repo", "a.ts", "HEAD@0");
    const first = getOrLoadGitBlame(key, load);
    const second = getOrLoadGitBlame(key, load);
    release?.();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    // 结果落缓存：后续请求直接命中，不再调 load。
    expect(getCachedGitBlame(key)).toBeDefined();
    await getOrLoadGitBlame(key, load);
    expect(calls).toBe(1);
  });

  test("加载失败不缓存，下次可重试", async () => {
    const key = gitBlameCacheKey("/repo", "b.ts", "HEAD@0");
    let attempts = 0;
    const load = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("boom");
      return [entry()];
    };
    await expect(getOrLoadGitBlame(key, load)).rejects.toThrow("boom");
    expect(getCachedGitBlame(key)).toBeUndefined();
    await expect(getOrLoadGitBlame(key, load)).resolves.toHaveLength(1);
    expect(attempts).toBe(2);
  });
});

describe("buildBlameGutterRows", () => {
  test("连续同一提交只在块首产出一行", () => {
    const lines = [
      entry({ line: 1, sha: "aaa", author: "申蛟隆", summary: "feat: 初始功能" }),
      entry({ line: 2, sha: "aaa" }),
      entry({ line: 3, sha: "bbb" }),
      entry({ line: 4, sha: "bbb" }),
      entry({ line: 5, sha: "bbb" }),
      entry({ line: 6, sha: "ccc" }),
    ];
    const rows = buildBlameGutterRows(lines, NOW_MS);
    expect(rows.map((row) => row.line)).toEqual([1, 3, 6]);
    expect(rows[0]?.text).toBe("申蛟隆, 4 个月前 • feat: 初始功能");
    expect(rows[0]?.sha).toBe("aaa");
  });

  test("入参乱序也按行号升序折叠", () => {
    const rows = buildBlameGutterRows(
      [
        entry({ line: 3, sha: "bbb" }),
        entry({ line: 1, sha: "aaa" }),
        entry({ line: 2, sha: "aaa" }),
      ],
      NOW_MS,
    );
    expect(rows.map((row) => row.line)).toEqual([1, 3]);
  });

  test("空 blame 返回空数组", () => {
    expect(buildBlameGutterRows([], NOW_MS)).toEqual([]);
  });
});