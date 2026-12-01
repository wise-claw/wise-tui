import { useEffect, useMemo, useRef, useState } from "react";
import { searchRepositoryFiles } from "../services/repositoryFiles";
import type { FrontendDeclaration, FrontendFileAnalysis } from "../utils/frontendCodeAnalysis";

export type FrontendQuickPopupMode = "structure" | "go-to-file";

interface StructureItem {
  id: string;
  badgeLetter: string;
  badgeCls: string;
  name: string;
  detail: string;
  line: number;
  column: number;
  indented?: boolean;
}

interface RemoteFileHit {
  path: string;
  name: string;
  dir: string;
  badgeLetter: string;
  badgeCls: string;
}

interface MonacoFrontendQuickPopupProps {
  mode: FrontendQuickPopupMode | null;
  repositoryPath: string | null | undefined;
  relativePath: string;
  analysis: FrontendFileAnalysis | null;
  currentLine: number;
  onSelectLocalLine: (line: number, column?: number) => void;
  onSelectRemoteFile: (relativePath: string, line: number) => void;
  onClose: () => void;
}

function camelMatchScore(name: string, query: string): number {
  const q = query.trim();
  if (!q) return 100;
  const lowerName = name.toLowerCase();
  const lowerQ = q.toLowerCase();
  if (lowerName === lowerQ) return 1000;
  if (lowerName.startsWith(lowerQ)) return 850 - name.length;
  let qi = 0;
  let score = 600;
  for (let i = 0; i < name.length && qi < q.length; i++) {
    const ch = name[i]!;
    const isHead = i === 0 || (ch >= "A" && ch <= "Z") || name[i - 1] === "_" || name[i - 1] === "-";
    if (ch.toLowerCase() === lowerQ[qi] && (isHead || qi > 0)) {
      if (isHead) score += 20;
      qi += 1;
    }
  }
  if (qi === q.length) return score - name.length;
  if (lowerName.includes(lowerQ)) return 400 - name.length;
  return -1;
}

function badgeForDecl(kind: FrontendDeclaration["kind"]): { letter: string; cls: string } {
  switch (kind) {
    case "interface":
      return { letter: "I", cls: "interface" };
    case "type":
      return { letter: "T", cls: "interface" };
    case "enum":
      return { letter: "E", cls: "enum" };
    case "class":
    case "abstract-class":
      return { letter: "C", cls: "class" };
    case "component":
      return { letter: "C", cls: "interface" };
    case "hook":
      return { letter: "H", cls: "annotation" };
    case "function":
    case "method":
      return { letter: "f", cls: "method" };
    case "prop":
      return { letter: "P", cls: "record" };
    case "emit":
      return { letter: "@", cls: "annotation" };
    case "ref":
    case "computed":
      return { letter: "R", cls: "field" };
    case "style-class":
      return { letter: ".", cls: "enum" };
    default:
      return { letter: "v", cls: "field" };
  }
}

function badgeForFilePath(path: string): { letter: string; cls: string } {
  const lower = path.toLowerCase();
  if (lower.endsWith(".vue")) return { letter: "V", cls: "interface" };
  if (lower.endsWith(".tsx") || lower.endsWith(".jsx")) return { letter: "X", cls: "class" };
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return { letter: "T", cls: "method" };
  }
  if (lower.endsWith(".scss") || lower.endsWith(".less") || lower.endsWith(".css")) {
    return { letter: "S", cls: "enum" };
  }
  return { letter: "J", cls: "annotation" };
}

export function MonacoFrontendQuickPopup({
  mode,
  repositoryPath,
  relativePath,
  analysis,
  currentLine,
  onSelectLocalLine,
  onSelectRemoteFile,
  onClose,
}: MonacoFrontendQuickPopupProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [fileHits, setFileHits] = useState<RemoteFileHit[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const structureItems = useMemo<StructureItem[]>(() => {
    if (!analysis) return [];
    const items: StructureItem[] = [];

    // Vue SFC 区块入口（<template> / <script> / <style>）
    for (const block of analysis.sfcBlocks) {
      items.push({
        id: `sfc:${block.tag}:${block.startLine}`,
        badgeLetter: block.tag === "template" ? "T" : block.tag === "script" ? "S" : "#",
        badgeCls: block.tag === "template" ? "interface" : block.tag === "script" ? "class" : "enum",
        name: `<${block.tag}${block.isSetup ? " setup" : ""}${block.lang && block.lang !== "html" && block.lang !== "js" && block.lang !== "css" ? ` lang="${block.lang}"` : ""}>`,
        detail: `L${block.startLine}-L${block.endLine}`,
        line: block.startLine,
        column: 1,
      });
    }

    for (const decl of analysis.declarations) {
      const badge = badgeForDecl(decl.kind);
      const isNested = Boolean(decl.containerName);
      items.push({
        id: `decl:${decl.containerName ?? ""}:${decl.name}:${decl.lineNumber}`,
        badgeLetter: badge.letter,
        badgeCls: badge.cls,
        name:
          decl.kind === "style-class"
            ? `.${decl.name}`
            : decl.containerName && !decl.containerName.startsWith("$")
              ? `${decl.containerName}.${decl.name}`
              : decl.name,
        detail: decl.signature,
        line: decl.lineNumber,
        column: decl.nameRange.startColumn,
        indented: isNested && decl.kind !== "style-class",
      });
    }

    items.sort((a, b) => a.line - b.line);
    return items;
  }, [analysis]);

  const filteredStructure = useMemo(() => {
    const q = query.trim();
    if (!q) return structureItems;
    return structureItems
      .map((item) => ({ item, score: camelMatchScore(item.name, q) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score || a.item.line - b.item.line)
      .map((x) => x.item);
  }, [structureItems, query]);

  useEffect(() => {
    if (!mode) return;
    setQuery("");
    if (mode === "structure") {
      let bestIdx = 0;
      let bestDist = Number.POSITIVE_INFINITY;
      structureItems.forEach((item, idx) => {
        const dist = Math.abs(item.line - currentLine);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = idx;
        }
      });
      setActiveIndex(bestIdx);
    } else {
      setActiveIndex(0);
    }
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [mode, relativePath]); // eslint-disable-line react-hooks/exhaustive-deps

  // 转到文件 / 组件搜索
  useEffect(() => {
    if (mode !== "go-to-file" || !repositoryPath) {
      setFileHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoadingFiles(true);
      const q = query.trim() || ".";
      void searchRepositoryFiles(repositoryPath, q)
        .then((entries) => {
          if (cancelled) return;
          const frontendEntries = entries
            .filter(
              (e) =>
                !e.isDir &&
                /\.(?:vue|tsx|ts|jsx|js|mts|cts|mjs|cjs|scss|less|css)$/i.test(e.path),
            )
            .map((e) => {
              const norm = e.path.replace(/\\/g, "/").replace(/^\/+/, "");
              const idx = norm.lastIndexOf("/");
              const name = idx >= 0 ? norm.slice(idx + 1) : norm;
              const dir = idx >= 0 ? norm.slice(0, idx) : "";
              const badge = badgeForFilePath(norm);
              return {
                hit: {
                  path: norm,
                  name,
                  dir,
                  badgeLetter: badge.letter,
                  badgeCls: badge.cls,
                },
                score: query.trim() ? camelMatchScore(name, query) : 100,
              };
            })
            .sort((a, b) => b.score - a.score || a.hit.path.length - b.hit.path.length)
            .slice(0, 40)
            .map((x) => x.hit);
          setFileHits(frontendEntries);
          setActiveIndex(0);
        })
        .finally(() => {
          if (!cancelled) setLoadingFiles(false);
        });
    }, query.trim() ? 90 : 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mode, query, repositoryPath]);

  const itemCount = mode === "structure" ? filteredStructure.length : fileHits.length;

  useEffect(() => {
    if (activeIndex >= itemCount && itemCount > 0) {
      setActiveIndex(0);
    }
  }, [activeIndex, itemCount]);

  useEffect(() => {
    const el = listRef.current?.children[activeIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, mode]);

  useEffect(() => {
    if (!mode) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        if (itemCount > 0) setActiveIndex((prev) => (prev + 1) % itemCount);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        if (itemCount > 0) setActiveIndex((prev) => (prev - 1 + itemCount) % itemCount);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (mode === "structure") {
          const item = filteredStructure[activeIndex];
          if (item) {
            onSelectLocalLine(item.line, item.column);
            onClose();
          }
        } else {
          const hit = fileHits[activeIndex];
          if (hit) {
            onSelectRemoteFile(hit.path, 1);
            onClose();
          }
        }
      }
    };

    const handlePointerDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("mousedown", handlePointerDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("mousedown", handlePointerDown, true);
    };
  }, [
    mode,
    itemCount,
    activeIndex,
    filteredStructure,
    fileHits,
    onSelectLocalLine,
    onSelectRemoteFile,
    onClose,
  ]);

  if (!mode) return null;
  const isStructure = mode === "structure";

  return (
    <div
      ref={rootRef}
      className="wise-java-quick-popup"
      role="dialog"
      aria-label={isStructure ? "文件结构大纲" : "转到前端组件 / 文件"}
    >
      <div className="wise-java-quick-popup__header">
        <span className="wise-java-quick-popup__title">
          {isStructure ? "文件结构大纲" : "转到组件 / 模块文件"}
        </span>
        <span className="wise-java-quick-popup__shortcut">
          {isStructure ? "⌘F12 / Ctrl+F12" : "⌘O / Ctrl+N"}
        </span>
      </div>
      <div className="wise-java-quick-popup__search">
        <input
          ref={inputRef}
          type="text"
          className="wise-java-quick-popup__input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={
            isStructure
              ? "输入组件、Hook、函数、Prop、样式名筛选（支持驼峰）…"
              : "输入 .vue / .tsx / .ts 文件名或路径筛选…"
          }
        />
      </div>
      <div ref={listRef} className="wise-java-quick-popup__list" role="listbox">
        {isStructure ? (
          filteredStructure.length === 0 ? (
            <div className="wise-java-quick-popup__empty">未找到匹配符号</div>
          ) : (
            filteredStructure.map((item, idx) => {
              const active = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`wise-java-quick-popup__item${active ? " wise-java-quick-popup__item--active" : ""}${item.indented ? " wise-java-quick-popup__item--indented" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    onSelectLocalLine(item.line, item.column);
                    onClose();
                  }}
                >
                  <span className={`wise-java-sym-badge wise-java-sym-badge--${item.badgeCls}`}>
                    {item.badgeLetter}
                  </span>
                  <span className="wise-java-quick-popup__name">{item.name}</span>
                  {item.detail ? (
                    <span className="wise-java-quick-popup__detail">{item.detail}</span>
                  ) : null}
                  <span className="wise-java-quick-popup__line">:{item.line}</span>
                </button>
              );
            })
          )
        ) : loadingFiles && fileHits.length === 0 ? (
          <div className="wise-java-quick-popup__empty">正在搜索前端文件…</div>
        ) : fileHits.length === 0 ? (
          <div className="wise-java-quick-popup__empty">未找到匹配的前端文件</div>
        ) : (
          fileHits.map((hit, idx) => {
            const active = idx === activeIndex;
            return (
              <button
                key={hit.path}
                type="button"
                role="option"
                aria-selected={active}
                className={`wise-java-quick-popup__item${active ? " wise-java-quick-popup__item--active" : ""}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  onSelectRemoteFile(hit.path, 1);
                  onClose();
                }}
              >
                <span className={`wise-java-sym-badge wise-java-sym-badge--${hit.badgeCls}`}>
                  {hit.badgeLetter}
                </span>
                <span className="wise-java-quick-popup__name">{hit.name}</span>
                <span className="wise-java-quick-popup__pkg">{hit.dir}</span>
              </button>
            );
          })
        )}
      </div>
      <div className="wise-java-quick-popup__footer">
        ↑↓ 选择 · Enter 跳转 · Esc 关闭
      </div>
    </div>
  );
}
