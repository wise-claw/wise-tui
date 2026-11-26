import { describe, expect, test } from "bun:test";
import { flattenRepositoryTreeRows } from "./repositoryTreeFlatten";
import type { RepositoryFileTreeNode } from "./types";

describe("flattenRepositoryTreeRows", () => {
  test("includes only expanded directory descendants", () => {
    const nodes: RepositoryFileTreeNode[] = [
      {
        name: "src",
        path: "src",
        isDir: true,
        children: [
          { name: "a.ts", path: "src/a.ts", isDir: false },
          {
            name: "lib",
            path: "src/lib",
            isDir: true,
            children: [{ name: "b.ts", path: "src/lib/b.ts", isDir: false }],
          },
        ],
      },
      { name: "README.md", path: "README.md", isDir: false },
    ];

    const rows = flattenRepositoryTreeRows({
      nodes,
      expandedDirs: new Set(["src"]),
      loadingDirKeys: new Set(),
      inlineCreate: null,
    });

    expect(rows.map((row) => row.kind)).toEqual(["dir", "file", "dir", "file"]);
    expect(rows.find((row) => row.kind === "file" && row.node.path === "src/lib/b.ts")).toBeUndefined();
  });

  test("emits loading and inline-create rows under expanded parent", () => {
    const nodes: RepositoryFileTreeNode[] = [
      { name: "pkg", path: "pkg", isDir: true, children: undefined },
    ];

    const rows = flattenRepositoryTreeRows({
      nodes,
      expandedDirs: new Set(["pkg"]),
      loadingDirKeys: new Set(["pkg"]),
      inlineCreate: { type: "file", parentDir: "pkg", value: "new.ts" },
    });

    expect(rows.map((row) => row.kind)).toEqual(["dir", "loading", "inline-create"]);
  });

  test("compacts single-child directory chains into one row for deep Java packages", () => {
    const nodes: RepositoryFileTreeNode[] = [
      {
        name: "src",
        path: "src",
        isDir: true,
        children: [
          {
            name: "main",
            path: "src/main",
            isDir: true,
            children: [
              {
                name: "java",
                path: "src/main/java",
                isDir: true,
                children: [
                  {
                    name: "com",
                    path: "src/main/java/com",
                    isDir: true,
                    children: [
                      { name: "App.java", path: "src/main/java/com/App.java", isDir: false },
                      { name: "Order.java", path: "src/main/java/com/Order.java", isDir: false },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];

    const collapsed = flattenRepositoryTreeRows({
      nodes,
      expandedDirs: new Set(),
      loadingDirKeys: new Set(),
      inlineCreate: null,
    });
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.kind).toBe("dir");
    if (collapsed[0]?.kind === "dir") {
      expect(collapsed[0].node.path).toBe("src/main/java/com");
      expect(collapsed[0].depth).toBe(0);
      expect(collapsed[0].compactNodes?.map((n) => n.name)).toEqual(["src", "main", "java", "com"]);
    }

    const expanded = flattenRepositoryTreeRows({
      nodes,
      expandedDirs: new Set(["src/main/java/com"]),
      loadingDirKeys: new Set(),
      inlineCreate: null,
    });
    expect(expanded.map((r) => (r.kind === "dir" || r.kind === "file" ? `${r.depth}:${r.node.path}` : r.kind))).toEqual([
      "0:src/main/java/com",
      "1:src/main/java/com/App.java",
      "1:src/main/java/com/Order.java",
    ]);
  });

  test("stops compacting before a directory targeted by inline-create", () => {
    const nodes: RepositoryFileTreeNode[] = [
      {
        name: "src",
        path: "src",
        isDir: true,
        children: [
          {
            name: "main",
            path: "src/main",
            isDir: true,
            children: [{ name: "java", path: "src/main/java", isDir: true, children: [] }],
          },
        ],
      },
    ];

    const rows = flattenRepositoryTreeRows({
      nodes,
      expandedDirs: new Set(["src/main"]),
      loadingDirKeys: new Set(),
      inlineCreate: { type: "folder", parentDir: "src/main", value: "resources" },
    });
    expect(rows.map((r) => r.kind)).toEqual(["dir", "dir", "inline-create"]);
    if (rows[0]?.kind === "dir") {
      expect(rows[0].node.path).toBe("src/main");
    }
  });
});
