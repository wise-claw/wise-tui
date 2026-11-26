import { explorerDirKey } from "./repositoryExplorerDirKey";
import type {
  ExplorerInlineCreateState,
  ExplorerInlineRenameState,
  RepositoryFileTreeNode,
} from "./types";

export type FlatRepositoryTreeRow =
  | {
      kind: "dir";
      key: string;
      node: RepositoryFileTreeNode;
      /**
       * Compact folder chain (VS Code / IntelliJ style): when a directory has only a single
       * child directory (e.g. `src -> main -> java -> com -> acme`), all segments are folded
       * into one row with `node` pointing to the leaf directory of the chain.
       */
      compactNodes?: readonly RepositoryFileTreeNode[];
      depth: number;
      isExpanded: boolean;
    }
  | {
      kind: "file";
      key: string;
      node: RepositoryFileTreeNode;
      depth: number;
    }
  | {
      kind: "loading";
      key: string;
      depth: number;
      parentPath: string;
    }
  | {
      kind: "empty-dir";
      key: string;
      depth: number;
      parentPath: string;
    }
  | {
      kind: "inline-create";
      key: string;
      depth: number;
      parentPath: string;
      inline: ExplorerInlineCreateState;
    }
  | {
      kind: "inline-rename";
      key: string;
      depth: number;
      parentPath: string;
      inline: ExplorerInlineRenameState;
    };

export function flattenRepositoryTreeRows(input: {
  nodes: readonly RepositoryFileTreeNode[];
  expandedDirs: ReadonlySet<string>;
  loadingDirKeys: ReadonlySet<string>;
  inlineCreate: ExplorerInlineCreateState | null;
  inlineRename?: ExplorerInlineRenameState | null;
  /** Fold single-child directory chains into a single row (default: true). */
  compactFolders?: boolean;
}): FlatRepositoryTreeRow[] {
  const rows: FlatRepositoryTreeRow[] = [];
  const inlineRename = input.inlineRename ?? null;
  const compactFolders = input.compactFolders ?? true;

  const walk = (nodes: readonly RepositoryFileTreeNode[], depth: number): void => {
    for (const node of nodes) {
      // 行内重命名命中：将原 dir/file row 替换为 inline-rename，避免与原节点同时存在造成重复 key。
      if (inlineRename && inlineRename.path === node.path) {
        const parentPath = node.path.includes("/")
          ? node.path.slice(0, node.path.lastIndexOf("/"))
          : "";
        rows.push({
          kind: "inline-rename",
          key: `${node.path}::rename`,
          depth,
          parentPath,
          inline: inlineRename,
        });
        continue;
      }

      if (!node.isDir) {
        rows.push({ kind: "file", key: node.path, node, depth });
        continue;
      }

      // Compact single-child directory chains (e.g. `src/main/java/com/acme`) into one row,
      // stopping before any directory targeted by inline-create or inline-rename.
      let tail = node;
      let compactNodes: RepositoryFileTreeNode[] | undefined;
      if (compactFolders) {
        while (
          tail.isDir &&
          Array.isArray(tail.children) &&
          tail.children.length === 1 &&
          tail.children[0]!.isDir &&
          input.inlineCreate?.parentDir !== tail.path &&
          inlineRename?.path !== tail.children[0]!.path
        ) {
          if (!compactNodes) {
            compactNodes = [tail];
          }
          tail = tail.children[0]!;
          compactNodes.push(tail);
        }
      }

      const tailDirKey = explorerDirKey(tail.path);
      const isExpanded = input.expandedDirs.has(tailDirKey);
      rows.push({
        kind: "dir",
        key: tail.path,
        node: tail,
        compactNodes,
        depth,
        isExpanded,
      });

      const showInlineHere = input.inlineCreate != null && input.inlineCreate.parentDir === tail.path;
      if (!isExpanded && !showInlineHere) {
        continue;
      }

      const childNodes = tail.children;
      const isLoadingChildren = input.loadingDirKeys.has(tailDirKey) && childNodes === undefined;
      if (isLoadingChildren) {
        rows.push({
          kind: "loading",
          key: `${tail.path}::loading`,
          depth: depth + 1,
          parentPath: tail.path,
        });
      } else if (isExpanded && Array.isArray(childNodes) && childNodes.length === 0) {
        rows.push({
          kind: "empty-dir",
          key: `${tail.path}::empty`,
          depth: depth + 1,
          parentPath: tail.path,
        });
      } else {
        walk(childNodes ?? [], depth + 1);
      }

      if (showInlineHere && input.inlineCreate) {
        rows.push({
          kind: "inline-create",
          key: `${tail.path}::inline`,
          depth: depth + 1,
          parentPath: tail.path,
          inline: input.inlineCreate,
        });
      }
    }
  };

  walk(input.nodes, 0);
  return rows;
}
