import { useEffect, useMemo, useRef, useState } from "react";
import { searchJavaSymbolsFromIndex, type JavaSymbolSearchHit } from "../services/javaWorkspaceIndex";
import type { JavaFileAnalysis } from "../utils/javaCodeAnalysis";

export type JavaQuickPopupMode = "structure" | "go-to-class";

interface StructureMemberItem {
  id: string;
  kind: "interface" | "class" | "enum" | "record" | "annotation" | "method" | "field" | "enum-const";
  name: string;
  detail: string;
  line: number;
  column: number;
  isOverride?: boolean;
  ownerName?: string;
}

interface MonacoJavaQuickPopupProps {
  mode: JavaQuickPopupMode | null;
  repositoryPath: string | null | undefined;
  relativePath: string;
  analysis: JavaFileAnalysis | null;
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
  // CamelCase matching (e.g. `cLL` -> `createLoginLog`)
  let qi = 0;
  let score = 600;
  for (let i = 0; i < name.length && qi < q.length; i++) {
    const ch = name[i]!;
    const isHead = i === 0 || (ch >= "A" && ch <= "Z") || name[i - 1] === "_";
    if (ch.toLowerCase() === lowerQ[qi] && (isHead || qi > 0)) {
      if (isHead) score += 20;
      qi += 1;
    }
  }
  if (qi === q.length) return score - name.length;
  if (lowerName.includes(lowerQ)) return 400 - name.length;
  return -1;
}

function badgeMeta(kind: string): { letter: string; cls: string } {
  switch (kind) {
    case "interface":
      return { letter: "I", cls: "interface" };
    case "enum":
      return { letter: "E", cls: "enum" };
    case "record":
      return { letter: "R", cls: "record" };
    case "annotation":
      return { letter: "@", cls: "annotation" };
    case "method":
      return { letter: "m", cls: "method" };
    case "field":
      return { letter: "f", cls: "field" };
    case "enum-const":
      return { letter: "e", cls: "enum" };
    default:
      return { letter: "C", cls: "class" };
  }
}

export function MonacoJavaQuickPopup({
  mode,
  repositoryPath,
  relativePath,
  analysis,
  currentLine,
  onSelectLocalLine,
  onSelectRemoteFile,
  onClose,
}: MonacoJavaQuickPopupProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [classHits, setClassHits] = useState<JavaSymbolSearchHit[]>([]);
  const [loadingClasses, setLoadingClasses] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const structureItems = useMemo<StructureMemberItem[]>(() => {
    if (mode !== "structure" || !analysis) return [];
    const items: StructureMemberItem[] = [];
    for (const t of analysis.types) {
      const extParts = [
        ...(t.extendsTypes.length ? [`extends ${t.extendsTypes.join(", ")}`] : []),
        ...(t.implementsTypes.length ? [`implements ${t.implementsTypes.join(", ")}`] : []),
      ];
      items.push({
        id: `type:${t.name}:${t.lineNumber}`,
        kind: t.kind,
        name: t.name,
        detail: extParts.join(" "),
        line: t.lineNumber,
        column: t.nameRange.startColumn,
      });
    }
    for (const ec of analysis.enumConstants) {
      items.push({
        id: `enum:${ec.ownerTypeName}:${ec.name}:${ec.lineNumber}`,
        kind: "enum-const",
        name: ec.name,
        detail: ec.ownerTypeName,
        line: ec.lineNumber,
        column: ec.nameRange.startColumn,
        ownerName: ec.ownerTypeName,
      });
    }
    for (const f of analysis.fields) {
      items.push({
        id: `field:${f.ownerTypeName}:${f.name}:${f.lineNumber}`,
        kind: "field",
        name: f.name,
        detail: f.typeText || f.typeName,
        line: f.lineNumber,
        column: f.nameRange.startColumn,
        ownerName: f.ownerTypeName,
      });
    }
    for (const m of analysis.methods) {
      const paramStr = m.parameters.map((p) => `${p.typeName} ${p.name}`).join(", ");
      const retStr = m.returnTypeText || m.returnTypeName || "void";
      items.push({
        id: `method:${m.ownerTypeName}:${m.name}:${m.lineNumber}`,
        kind: "method",
        name: `${m.name}(${paramStr})`,
        detail: retStr,
        line: m.lineNumber,
        column: m.nameRange.startColumn,
        isOverride: m.isOverride,
        ownerName: m.ownerTypeName,
      });
    }
    items.sort((a, b) => a.line - b.line);
    return items;
  }, [mode, analysis]);

  const filteredStructure = useMemo(() => {
    if (mode !== "structure") return [];
    const q = query.trim();
    if (!q) return structureItems;
    return structureItems
      .map((item) => ({ item, score: camelMatchScore(item.name, q) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score || a.item.line - b.item.line)
      .map((x) => x.item);
  }, [mode, query, structureItems]);

  // Reset on open / mode change
  useEffect(() => {
    if (!mode) return;
    setQuery("");
    if (mode === "structure") {
      // 自动高亮当前光标所在成员
      let nearestIdx = 0;
      for (let i = 0; i < structureItems.length; i++) {
        if (structureItems[i]!.line <= currentLine) nearestIdx = i;
      }
      setActiveIndex(nearestIdx);
    } else {
      setActiveIndex(0);
    }
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [mode]);

  // Query Rust index in Go-to-Class mode
  useEffect(() => {
    if (mode !== "go-to-class" || !repositoryPath) return;
    let cancelled = false;
    setLoadingClasses(true);
    const timer = window.setTimeout(() => {
      void searchJavaSymbolsFromIndex({
        root: repositoryPath,
        query,
        fromRelativePath: relativePath,
        limit: 40,
      }).then((hits) => {
        if (cancelled) return;
        setClassHits(hits);
        setActiveIndex(0);
        setLoadingClasses(false);
      });
    }, query ? 35 : 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, query, repositoryPath, relativePath]);

  const itemCount = mode === "structure" ? filteredStructure.length : classHits.length;

  useEffect(() => {
    if (mode === "structure") setActiveIndex(0);
  }, [query, mode]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const activeEl = list.querySelector<HTMLElement>(".wise-java-quick-popup__item--active");
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, itemCount]);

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
          const hit = classHits[activeIndex];
          if (hit) {
            onSelectRemoteFile(hit.path, hit.line);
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
    classHits,
    onSelectLocalLine,
    onSelectRemoteFile,
    onClose,
  ]);

  if (!mode) return null;

  const isStructure = mode === "structure";

  return (
    <div ref={rootRef} className="wise-java-quick-popup" role="dialog" aria-label={isStructure ? "文件结构大纲" : "转到 Java 类"}>
      <div className="wise-java-quick-popup__header">
        <span className="wise-java-quick-popup__title">
          {isStructure ? "文件结构大纲" : "转到 Java 类"}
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
              ? "输入方法/字段名筛选（支持驼峰如 cLL）…"
              : "输入类名或驼峰首字母（如 LLAI、LoginService）…"
          }
        />
      </div>
      <div ref={listRef} className="wise-java-quick-popup__list" role="listbox">
        {isStructure ? (
          filteredStructure.length === 0 ? (
            <div className="wise-java-quick-popup__empty">未找到匹配成员</div>
          ) : (
            filteredStructure.map((item, idx) => {
              const active = idx === activeIndex;
              const badge = badgeMeta(item.kind);
              const isMember = item.kind === "method" || item.kind === "field" || item.kind === "enum-const";
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`wise-java-quick-popup__item${active ? " wise-java-quick-popup__item--active" : ""}${isMember ? " wise-java-quick-popup__item--indented" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    onSelectLocalLine(item.line, item.column);
                    onClose();
                  }}
                >
                  <span className={`wise-java-sym-badge wise-java-sym-badge--${badge.cls}`}>
                    {badge.letter}
                  </span>
                  <span className="wise-java-quick-popup__name">{item.name}</span>
                  {item.isOverride ? (
                    <span className="wise-java-quick-popup__override" title="覆写父类/接口方法">↑</span>
                  ) : null}
                  {item.detail ? (
                    <span className="wise-java-quick-popup__detail">{item.detail}</span>
                  ) : null}
                  <span className="wise-java-quick-popup__line">:{item.line}</span>
                </button>
              );
            })
          )
        ) : loadingClasses && classHits.length === 0 ? (
          <div className="wise-java-quick-popup__empty">正在索引工作区 Java 类型…</div>
        ) : classHits.length === 0 ? (
          <div className="wise-java-quick-popup__empty">未找到匹配的 Java 类型</div>
        ) : (
          classHits.map((hit, idx) => {
            const active = idx === activeIndex;
            const badge = badgeMeta(hit.kind);
            return (
              <button
                key={`${hit.path}:${hit.line}:${hit.fqcn}`}
                type="button"
                role="option"
                aria-selected={active}
                className={`wise-java-quick-popup__item${active ? " wise-java-quick-popup__item--active" : ""}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  onSelectRemoteFile(hit.path, hit.line);
                  onClose();
                }}
              >
                <span className={`wise-java-sym-badge wise-java-sym-badge--${badge.cls}`}>
                  {badge.letter}
                </span>
                <span className="wise-java-quick-popup__name">{hit.name}</span>
                <span className="wise-java-quick-popup__pkg">{hit.packageName}</span>
                {hit.modulePrefix ? (
                  <span className="wise-java-quick-popup__module">
                    {hit.modulePrefix.split("/").pop()}
                  </span>
                ) : null}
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
