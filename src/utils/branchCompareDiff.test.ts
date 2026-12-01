import { describe, expect, test } from "bun:test";
import {
  applyGapExpandAction,
  applyInlineMarksToHighlightedHtml,
  buildCompactCompareFileTree,
  buildRenderedDiffModel,
  collectCompareTreeDirPaths,
  computeDiffOps,
  computeInlineDiffRanges,
  flattenCompareTreeFileOrder,
  inferHighlightLanguage,
} from "./branchCompareDiff";
import type { GitBranchCompareFile } from "../types";

describe("buildCompactCompareFileTree", () => {
  test("compacts single-child directory chains and aggregates stats/viewed counts", () => {
    const files: GitBranchCompareFile[] = [
      { path: "shared/src/main/java/com/App.java", status: "M", additions: 10, deletions: 2, isBinary: false },
      { path: "shared/src/main/java/com/Util.java", status: "A", additions: 25, deletions: 0, isBinary: false },
      { path: "README.md", status: "M", additions: 1, deletions: 1, isBinary: false },
    ];
    const viewed = new Set(["shared/src/main/java/com/App.java"]);
    const tree = buildCompactCompareFileTree(files, viewed);

    // Directories first, then root files
    expect(tree.length).toBe(2);
    expect(tree[0]!.isDir).toBe(true);
    expect(tree[0]!.name).toBe("shared/src/main/java/com");
    expect(tree[0]!.fileCount).toBe(2);
    expect(tree[0]!.viewedCount).toBe(1);
    expect(tree[0]!.additions).toBe(35);
    expect(tree[0]!.deletions).toBe(2);
    expect(tree[1]!.name).toBe("README.md");

    expect(collectCompareTreeDirPaths(tree)).toEqual(["shared/src/main/java/com"]);
    expect(flattenCompareTreeFileOrder(tree).map((f) => f.path)).toEqual([
      "shared/src/main/java/com/App.java",
      "shared/src/main/java/com/Util.java",
      "README.md",
    ]);
  });
});

describe("branchCompareDiff rendering model", () => {
  test("computes hunks with expandable top/middle/bottom context gaps", () => {
    const oldLines = Array.from({ length: 100 }, (_, i) => `const line${i + 1} = ${i + 1};`);
    const newLines = [...oldLines];
    newLines[29] = `const line30 = 999;`;
    newLines[79] = `const line80 = 888;`;

    const parsed = computeDiffOps(oldLines.join("\n") + "\n", newLines.join("\n") + "\n");
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(2);

    const initial = buildRenderedDiffModel({
      ops: parsed.ops,
      filePath: "src/example.ts",
      contextLines: 3,
    });
    const gaps = initial.splitItems.filter((item) => item.type === "gap");
    expect(gaps.length).toBe(3);
    // Top gap: only expand up + all
    expect(gaps[0]!.canExpandUp).toBe(true);
    expect(gaps[0]!.canExpandDown).toBe(false);
    // Middle gap: both expand up and expand down + all
    expect(gaps[1]!.canExpandUp).toBe(true);
    expect(gaps[1]!.canExpandDown).toBe(true);
    // Bottom gap: only expand down + all
    expect(gaps[2]!.canExpandUp).toBe(false);
    expect(gaps[2]!.canExpandDown).toBe(true);

    // Expanding middle gap by 20 lines upward reduces hiddenCount by 20
    const middleGap = gaps[1]!;
    const expandedState = applyGapExpandAction({}, middleGap.gapId, "up");
    const afterUp = buildRenderedDiffModel({
      ops: parsed.ops,
      filePath: "src/example.ts",
      contextLines: 3,
      gapExpansions: expandedState,
    });
    const nextMiddleGap = afterUp.splitItems.find((item) => item.type === "gap" && item.gapId === middleGap.gapId);
    expect(nextMiddleGap?.type).toBe("gap");
    if (nextMiddleGap?.type === "gap") {
      expect(nextMiddleGap.hiddenCount).toBe(middleGap.hiddenCount - 20);
    }

    // Expanding all removes the gap completely
    const allExpanded = applyGapExpandAction(expandedState, middleGap.gapId, "all");
    const afterAll = buildRenderedDiffModel({
      ops: parsed.ops,
      filePath: "src/example.ts",
      contextLines: 3,
      gapExpansions: allExpanded,
    });
    expect(afterAll.splitItems.some((item) => item.type === "gap" && item.gapId === middleGap.gapId)).toBe(false);
  });

  test("overlays inline word diff marks onto highlighted HTML without breaking tags or entities", () => {
    const html = '<span class="hljs-keyword">const</span> x = a &lt; b;';
    const marked = applyInlineMarksToHighlightedHtml(html, [{ start: 6, end: 13 }], "bc-inline-add");
    expect(marked).toContain('<mark class="bc-inline-add">x = a &lt;</mark>');
    expect(marked).toContain('<span class="hljs-keyword">const</span>');
  });

  test("computeInlineDiffRanges highlights changed tokens on modified lines", () => {
    const { oldRanges, newRanges } = computeInlineDiffRanges(
      'List<Member> listByActivityCode(@Param("code") String code);',
      'List<Member> listByActivityCodeAndWorkNos(@Param("code") String code);',
    );
    expect(oldRanges.length).toBeGreaterThan(0);
    expect(newRanges.length).toBeGreaterThan(0);

    // Also highlights word edits inside long Markdown paragraphs (> 600 chars)
    const longPrefix = "Note that different model families differ greatly in how they handle historical reasoning. ".repeat(10);
    const longRes = computeInlineDiffRanges(
      `${longPrefix}In V3 the policy was old.`,
      `${longPrefix}In V4 the policy was reversed.`,
    );
    expect(longRes.oldRanges.length).toBeGreaterThan(0);
    expect(longRes.newRanges.length).toBeGreaterThan(0);
  });

  test("inferHighlightLanguage maps common languages", () => {
    expect(inferHighlightLanguage("src/App.tsx")).toBe("typescript");
    expect(inferHighlightLanguage("app/Mapper.xml")).toBe("xml");
    expect(inferHighlightLanguage("Main.java")).toBe("java");
    expect(inferHighlightLanguage("Dockerfile")).toBe("dockerfile");
  });
});
