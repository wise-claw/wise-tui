import { useCallback, useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";
import { message } from "antd";
import type { MonacoJavaNavPickerState } from "../components/MonacoJavaNavPicker";
import type { JavaQuickPopupMode } from "../components/MonacoJavaQuickPopup";
import {
  probeJavaSubtypeCounts,
  warmupJavaWorkspaceIndex,
} from "../services/javaWorkspaceIndex";
import {
  findJavaImplementations,
  findJavaSuperDeclarations,
  resolveJavaHoverAtPosition,
  resolveJavaNavigationAtPosition,
  resolveJavaSuperAtPosition,
  resolveJavaUsagesAtPosition,
  resolveMethodDeclRelatedTargets,
  type JavaNavigationResolution,
  type JavaNavigationTarget,
} from "../services/monacoJavaNavigation";
import {
  recordEditorNavJump,
  stepEditorNavHistoryBack,
  stepEditorNavHistoryForward,
} from "../stores/editorNavigationHistoryStore";
import {
  analyzeJavaSource,
  findJavaEnclosingContext,
  findJavaNavigableSpanAtPosition,
  type JavaFileAnalysis,
  type JavaHighlightToken,
  type JavaMethodDeclaration,
  type JavaTypeDeclaration,
} from "../utils/javaCodeAnalysis";

const MONACO_GUTTER_GLYPH_MARGIN = 2;
const MONACO_CONTENT_TEXT = 6;
const MONACO_CONTENT_EMPTY = 7;

interface GutterActionEntry {
  lineNumber: number;
  kind:
    | "interface-type"
    | "interface-method"
    | "mapper-method"
    | "impl-type"
    | "impl-method"
    | "base-class";
  typeDecl?: JavaTypeDeclaration;
  methodDecl?: JavaMethodDeclaration;
}

const HIGHLIGHT_CLASS_MAP: Record<JavaHighlightToken["kind"], string> = {
  "interface-decl": "wise-java-tok-interface-decl",
  "class-decl": "wise-java-tok-class-decl",
  "type-ref": "wise-java-tok-type-ref",
  "method-decl": "wise-java-tok-method-decl",
  "method-call": "wise-java-tok-method-call",
  parameter: "wise-java-tok-parameter",
  annotation: "wise-java-tok-annotation",
  "field-ref": "wise-java-tok-field-ref",
};

function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
}

function isNavModifierPressed(ev: { metaKey?: boolean; ctrlKey?: boolean }): boolean {
  return isMacPlatform() ? Boolean(ev.metaKey) : Boolean(ev.ctrlKey);
}

function computePickerAnchor(
  editor: MonacoEditorNamespace.IStandaloneCodeEditor,
  lineNumber: number,
  column: number,
): { top: number; left: number } {
  const dom = editor.getDomNode();
  const scrolled = editor.getScrolledVisiblePosition({ lineNumber, column });
  const containerWidth = dom?.clientWidth ?? 640;
  const containerHeight = dom?.clientHeight ?? 480;
  const pickerWidth = 420;
  const pickerHeight = 300;

  let top = scrolled ? scrolled.top + scrolled.height + 6 : 44;
  let left = scrolled ? scrolled.left : 48;

  if (left + pickerWidth > containerWidth - 12) {
    left = Math.max(12, containerWidth - pickerWidth - 12);
  }
  if (top + pickerHeight > containerHeight - 12) {
    top = Math.max(12, (scrolled?.top ?? 120) - pickerHeight - 6);
  }
  return { top, left };
}

export interface UseMonacoJavaSupportOptions {
  paneIndex?: number;
  editor: MonacoEditorNamespace.IStandaloneCodeEditor | null;
  monaco: typeof Monaco | null;
  repositoryPath: string | null | undefined;
  relativePath: string;
  enabled: boolean;
  onNavigateToTarget: (relativePath: string, line?: number | null, column?: number | null) => void;
}

export interface UseMonacoJavaSupportResult {
  pickerState: MonacoJavaNavPickerState | null;
  handlePickerSelect: (target: JavaNavigationTarget) => void;
  closePicker: () => void;
  quickPopupMode: JavaQuickPopupMode | null;
  openQuickPopup: (mode: JavaQuickPopupMode) => void;
  closeQuickPopup: () => void;
  analysis: JavaFileAnalysis | null;
  enclosingType: JavaTypeDeclaration | null;
  enclosingMethod: JavaMethodDeclaration | null;
  currentLine: number;
  jumpToLocalLine: (line: number, column?: number) => void;
  jumpToRemoteFile: (targetPath: string, line: number) => void;
  navigateBack: () => void;
  navigateForward: () => void;
}

export function useMonacoJavaSupport({
  paneIndex = 0,
  editor,
  monaco,
  repositoryPath,
  relativePath,
  enabled,
  onNavigateToTarget,
}: UseMonacoJavaSupportOptions): UseMonacoJavaSupportResult {
  const [pickerState, setPickerState] = useState<MonacoJavaNavPickerState | null>(null);
  const [quickPopupMode, setQuickPopupMode] = useState<JavaQuickPopupMode | null>(null);
  const [analysisSnapshot, setAnalysisSnapshot] = useState<JavaFileAnalysis | null>(null);
  const [currentLine, setCurrentLine] = useState<number>(1);
  const [enclosingContext, setEnclosingContext] = useState<{
    enclosingType: JavaTypeDeclaration | null;
    enclosingMethod: JavaMethodDeclaration | null;
  }>({ enclosingType: null, enclosingMethod: null });

  const analysisRef = useRef<JavaFileAnalysis | null>(null);
  const gutterActionsRef = useRef<Map<number, GutterActionEntry>>(new Map());
  const highlightDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(null);
  const gutterDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(null);
  const cmdHoverDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(null);
  const flashDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const navInFlightRef = useRef(false);
  const lastMousePosRef = useRef<Monaco.IPosition | null>(null);
  const modifierStateRef = useRef<{ navMod: boolean; alt: boolean }>({ navMod: false, alt: false });

  const closePicker = useCallback(() => {
    setPickerState(null);
  }, []);

  const openQuickPopup = useCallback((mode: JavaQuickPopupMode) => {
    setPickerState(null);
    setQuickPopupMode(mode);
  }, []);

  const closeQuickPopup = useCallback(() => {
    setQuickPopupMode(null);
    editor?.focus();
  }, [editor]);

  const flashTargetLine = useCallback(
    (line: number) => {
      if (!editor || !monaco) return;
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      flashDecorationsRef.current?.clear();
      flashDecorationsRef.current = editor.createDecorationsCollection([
        {
          range: new monaco.Range(line, 1, line, 1),
          options: {
            isWholeLine: true,
            className: "wise-java-jump-flash-line",
          },
        },
      ]);
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null;
        flashDecorationsRef.current?.clear();
        flashDecorationsRef.current = null;
      }, 750);
    },
    [editor, monaco],
  );

  const revealLocalLine = useCallback(
    (lineNumber: number, column?: number | null) => {
      if (!editor) return;
      const model = editor.getModel();
      const lineCount = Math.max(1, model?.getLineCount() ?? 1);
      const line = Math.min(Math.max(1, lineNumber), lineCount);
      const col =
        column && column > 0
          ? column
          : Math.max(1, model?.getLineFirstNonWhitespaceColumn(line) ?? 1);
      editor.setPosition({ lineNumber: line, column: col });
      editor.revealLineInCenter(line);
      editor.focus();
      flashTargetLine(line);
    },
    [editor, flashTargetLine],
  );

  const recordJumpAndNavigate = useCallback(
    (targetPath: string, targetLine: number, targetColumn?: number | null, recordHistory = true) => {
      const normalizedCurrent = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
      const normalizedTarget = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const curPos = editor?.getPosition();

      if (recordHistory && repositoryPath) {
        recordEditorNavJump(
          paneIndex,
          {
            rootPath: repositoryPath,
            relativePath: normalizedCurrent,
            line: curPos?.lineNumber ?? currentLine,
            column: curPos?.column ?? 1,
          },
          {
            rootPath: repositoryPath,
            relativePath: normalizedTarget,
            line: targetLine,
            column: targetColumn ?? 1,
          },
        );
      }

      if (normalizedTarget === normalizedCurrent && editor) {
        revealLocalLine(targetLine, targetColumn);
        return;
      }
      onNavigateToTarget(normalizedTarget, targetLine, targetColumn ?? null);
    },
    [editor, repositoryPath, paneIndex, relativePath, currentLine, revealLocalLine, onNavigateToTarget],
  );

  const jumpToTarget = useCallback(
    (target: JavaNavigationTarget) => {
      setPickerState(null);
      recordJumpAndNavigate(target.path, target.line, target.column ?? null, true);
    },
    [recordJumpAndNavigate],
  );

  const jumpToLocalLine = useCallback(
    (line: number, column?: number) => {
      recordJumpAndNavigate(relativePath, line, column ?? null, true);
    },
    [recordJumpAndNavigate, relativePath],
  );

  const jumpToRemoteFile = useCallback(
    (targetPath: string, line: number) => {
      recordJumpAndNavigate(targetPath, line, 1, true);
    },
    [recordJumpAndNavigate],
  );

  const navigateBack = useCallback(() => {
    const curPos = editor?.getPosition();
    const target = stepEditorNavHistoryBack(
      paneIndex,
      repositoryPath
        ? {
            rootPath: repositoryPath,
            relativePath,
            line: curPos?.lineNumber ?? currentLine,
            column: curPos?.column ?? 1,
          }
        : null,
    );
    if (!target) return;
    recordJumpAndNavigate(target.relativePath, target.line, target.column, false);
  }, [editor, paneIndex, repositoryPath, relativePath, currentLine, recordJumpAndNavigate]);

  const navigateForward = useCallback(() => {
    const target = stepEditorNavHistoryForward(paneIndex);
    if (!target) return;
    recordJumpAndNavigate(target.relativePath, target.line, target.column, false);
  }, [paneIndex, recordJumpAndNavigate]);

  const handlePickerSelect = useCallback(
    (target: JavaNavigationTarget) => {
      jumpToTarget(target);
    },
    [jumpToTarget],
  );

  // 切换文件或失活时关闭悬浮选择器
  useEffect(() => {
    setPickerState(null);
    setQuickPopupMode(null);
  }, [relativePath, enabled]);

  // ── 0) 后台预热 Rust Java 工作区索引（打开 Java 文件立即预热，首次跳转 <1ms） ──
  useEffect(() => {
    if (!enabled || !repositoryPath) return;
    void warmupJavaWorkspaceIndex(repositoryPath);
  }, [enabled, repositoryPath]);

  // ── 1) 实时语法/语义高亮装饰 + 左侧装订线跳转图标（I↓ / I↑ / M↓ / C↓） ──
  useEffect(() => {
    highlightDecorationsRef.current?.clear();
    highlightDecorationsRef.current = null;
    gutterDecorationsRef.current?.clear();
    gutterDecorationsRef.current = null;
    gutterActionsRef.current.clear();
    analysisRef.current = null;
    setAnalysisSnapshot(null);

    if (!enabled || !editor || !monaco) return;
    const model = editor.getModel();
    if (!model) return;

    let disposed = false;

    const buildGutterDecorations = (
      analysis: JavaFileAnalysis,
      subtypeCounts: Record<string, number>,
    ) => {
      const gutterMap = new Map<number, GutterActionEntry>();
      const gutterDecorations: MonacoEditorNamespace.IModelDeltaDecoration[] = [];

      const typeByName = new Map<string, JavaTypeDeclaration>();
      for (const t of analysis.types) {
        typeByName.set(t.name, t);
        if (t.kind === "interface") {
          gutterMap.set(t.lineNumber, {
            lineNumber: t.lineNumber,
            kind: "interface-type",
            typeDecl: t,
          });
          gutterDecorations.push({
            range: new monaco.Range(t.lineNumber, 1, t.lineNumber, 1),
            options: {
              glyphMarginClassName:
                t.role === "mapper"
                  ? "wise-java-glyph wise-java-glyph--mapper"
                  : "wise-java-glyph wise-java-glyph--impl",
              glyphMarginHoverMessage: {
                value:
                  t.role === "mapper"
                    ? `**${t.name}** · 点击跳转到 Mapper XML 或实现类`
                    : `**${t.name}** · 点击跳转到实现类`,
              },
            },
          });
        } else if (t.implementsTypes.length > 0 || t.extendsTypes.length > 0) {
          gutterMap.set(t.lineNumber, {
            lineNumber: t.lineNumber,
            kind: "impl-type",
            typeDecl: t,
          });
          const supers = [...t.implementsTypes, ...t.extendsTypes].join(", ");
          gutterDecorations.push({
            range: new monaco.Range(t.lineNumber, 1, t.lineNumber, 1),
            options: {
              glyphMarginClassName: "wise-java-glyph wise-java-glyph--super",
              glyphMarginHoverMessage: {
                value: `**${t.name}** · 点击跳转到接口 / 父类（${supers}）`,
              },
            },
          });
        } else if ((subtypeCounts[t.name] ?? 0) > 0) {
          gutterMap.set(t.lineNumber, {
            lineNumber: t.lineNumber,
            kind: "base-class",
            typeDecl: t,
          });
          gutterDecorations.push({
            range: new monaco.Range(t.lineNumber, 1, t.lineNumber, 1),
            options: {
              glyphMarginClassName: "wise-java-glyph wise-java-glyph--subclass",
              glyphMarginHoverMessage: {
                value: `**${t.name}** · 存在 ${subtypeCounts[t.name]} 个子类，点击跳转`,
              },
            },
          });
        }
      }

      for (const m of analysis.methods) {
        if (gutterMap.has(m.lineNumber)) continue;
        const owner = typeByName.get(m.ownerTypeName);

        if (m.ownerTypeKind === "interface") {
          const isMapper = m.ownerRole === "mapper";
          gutterMap.set(m.lineNumber, {
            lineNumber: m.lineNumber,
            kind: isMapper ? "mapper-method" : "interface-method",
            methodDecl: m,
            typeDecl: owner,
          });
          gutterDecorations.push({
            range: new monaco.Range(m.lineNumber, 1, m.lineNumber, 1),
            options: {
              glyphMarginClassName: isMapper
                ? "wise-java-glyph wise-java-glyph--mapper"
                : "wise-java-glyph wise-java-glyph--impl",
              glyphMarginHoverMessage: {
                value: isMapper
                  ? `**${m.name}** · 点击跳转到 Mapper XML 或调用位置`
                  : `**${m.name}** · 点击跳转到实现方法或调用位置`,
              },
            },
          });
        } else if (m.isOverride) {
          gutterMap.set(m.lineNumber, {
            lineNumber: m.lineNumber,
            kind: "impl-method",
            methodDecl: m,
            typeDecl: owner,
          });
          gutterDecorations.push({
            range: new monaco.Range(m.lineNumber, 1, m.lineNumber, 1),
            options: {
              glyphMarginClassName: "wise-java-glyph wise-java-glyph--super",
              glyphMarginHoverMessage: {
                value: `**${m.name}** · 点击跳转到接口 / 父类声明（⌘U）`,
              },
            },
          });
        }
      }

      gutterActionsRef.current = gutterMap;
      gutterDecorationsRef.current?.clear();
      gutterDecorationsRef.current = editor.createDecorationsCollection(gutterDecorations);
    };

    const applyDecorations = () => {
      const text = model.getValue();
      const analysis = analyzeJavaSource(text);
      analysisRef.current = analysis;
      setAnalysisSnapshot(analysis);

      const pos = editor.getPosition();
      const line = pos?.lineNumber ?? 1;
      setCurrentLine(line);
      setEnclosingContext(findJavaEnclosingContext(analysis, line));

      // 语义高亮装饰
      const hlDecorations: MonacoEditorNamespace.IModelDeltaDecoration[] = analysis.highlights.map(
        (tok) => ({
          range: new monaco.Range(
            tok.range.startLineNumber,
            tok.range.startColumn,
            tok.range.endLineNumber,
            tok.range.endColumn,
          ),
          options: {
            inlineClassName: HIGHLIGHT_CLASS_MAP[tok.kind],
          },
        }),
      );
      highlightDecorationsRef.current?.clear();
      highlightDecorationsRef.current = editor.createDecorationsCollection(hlDecorations);

      buildGutterDecorations(analysis, {});

      // 异步探测基类是否有子类（供非接口基类显示 C↓ 装订线图标）
      if (repositoryPath) {
        const classNames = analysis.types
          .filter((t) => t.kind === "class" && t.implementsTypes.length === 0 && t.extendsTypes.length === 0)
          .map((t) => t.name);
        if (classNames.length > 0) {
          void probeJavaSubtypeCounts(repositoryPath, classNames).then((counts) => {
            if (disposed || analysisRef.current !== analysis) return;
            const hasAny = Object.values(counts).some((c) => c > 0);
            if (hasAny) {
              buildGutterDecorations(analysis, counts);
            }
          });
        }
      }
    };

    applyDecorations();

    const cursorSub = editor.onDidChangeCursorPosition((ev) => {
      const line = ev.position.lineNumber;
      setCurrentLine(line);
      if (analysisRef.current) {
        setEnclosingContext(findJavaEnclosingContext(analysisRef.current, line));
      }
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    const changeSub = model.onDidChangeContent(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        applyDecorations();
      }, 140);
    });

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      cursorSub.dispose();
      changeSub.dispose();
      highlightDecorationsRef.current?.clear();
      highlightDecorationsRef.current = null;
      gutterDecorationsRef.current?.clear();
      gutterDecorationsRef.current = null;
      gutterActionsRef.current.clear();
    };
  }, [editor, monaco, enabled, relativePath, repositoryPath]);

  // ── 2) IDEA 风格按住 Cmd/Ctrl 悬停单符号下划线（绝无常驻下划线污染） ──
  useEffect(() => {
    cmdHoverDecorationsRef.current?.clear();
    cmdHoverDecorationsRef.current = null;

    if (!enabled || !editor || !monaco) return;

    const clearCmdHover = () => {
      cmdHoverDecorationsRef.current?.clear();
      cmdHoverDecorationsRef.current = null;
      editor.getDomNode()?.classList.remove("wise-java-cmd-hover-active");
    };

    const updateCmdHover = (position: Monaco.IPosition | null) => {
      if (!modifierStateRef.current.navMod || !position) {
        clearCmdHover();
        return;
      }
      const model = editor.getModel();
      if (!model) {
        clearCmdHover();
        return;
      }
      const lineCount = model.getLineCount();
      if (position.lineNumber < 1 || position.lineNumber > lineCount) {
        clearCmdHover();
        return;
      }
      const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());
      const lineContent = model.getLineContent(position.lineNumber);
      const span = findJavaNavigableSpanAtPosition(
        analysis,
        lineContent,
        position.lineNumber,
        position.column,
      );
      if (!span) {
        clearCmdHover();
        return;
      }
      const cls = modifierStateRef.current.alt
        ? "wise-java-cmd-hover-link wise-java-cmd-hover-link--impl"
        : "wise-java-cmd-hover-link";
      cmdHoverDecorationsRef.current?.clear();
      cmdHoverDecorationsRef.current = editor.createDecorationsCollection([
        {
          range: new monaco.Range(
            span.range.startLineNumber,
            span.range.startColumn,
            span.range.endLineNumber,
            span.range.endColumn,
          ),
          options: {
            inlineClassName: cls,
          },
        },
      ]);
      editor.getDomNode()?.classList.add("wise-java-cmd-hover-active");
    };

    const mouseMoveSub = editor.onMouseMove((ev) => {
      const targetType = ev.target.type;
      const contentText = monaco.editor.MouseTargetType?.CONTENT_TEXT ?? MONACO_CONTENT_TEXT;
      modifierStateRef.current = {
        navMod: isNavModifierPressed(ev.event),
        alt: Boolean(ev.event.altKey),
      };
      if (targetType === contentText && ev.target.position) {
        lastMousePosRef.current = ev.target.position;
        updateCmdHover(ev.target.position);
      } else {
        lastMousePosRef.current = null;
        clearCmdHover();
      }
    });

    const mouseLeaveSub = editor.onMouseLeave(() => {
      lastMousePosRef.current = null;
      clearCmdHover();
    });

    const handleKeyDown = (ev: KeyboardEvent) => {
      const nextNav = isNavModifierPressed(ev);
      const nextAlt = Boolean(ev.altKey);
      if (nextNav !== modifierStateRef.current.navMod || nextAlt !== modifierStateRef.current.alt) {
        modifierStateRef.current = { navMod: nextNav, alt: nextAlt };
        updateCmdHover(lastMousePosRef.current);
      }
    };

    const handleKeyUp = (ev: KeyboardEvent) => {
      const nextNav = isNavModifierPressed(ev);
      const nextAlt = Boolean(ev.altKey);
      if (nextNav !== modifierStateRef.current.navMod || nextAlt !== modifierStateRef.current.alt) {
        modifierStateRef.current = { navMod: nextNav, alt: nextAlt };
        updateCmdHover(lastMousePosRef.current);
      }
    };

    const handleWindowBlur = () => {
      modifierStateRef.current = { navMod: false, alt: false };
      clearCmdHover();
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", handleWindowBlur);

    return () => {
      mouseMoveSub.dispose();
      mouseLeaveSub.dispose();
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", handleWindowBlur);
      clearCmdHover();
    };
  }, [editor, monaco, enabled, relativePath]);

  // ── 3) IDEA 风格快速悬停文档（HoverProvider：签名 / 包名 / Javadoc / 快捷键提示） ──
  useEffect(() => {
    if (!enabled || !editor || !monaco || !repositoryPath) return;

    const disposable = monaco.languages.registerHoverProvider("java", {
      provideHover: async (model, position) => {
        const currentUri = editor.getModel()?.uri;
        if (!currentUri || model.uri.toString() !== currentUri.toString()) {
          return null;
        }
        const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());
        const lineContent = model.getLineContent(position.lineNumber);
        const hover = await resolveJavaHoverAtPosition({
          repositoryPath,
          fromRelativePath: relativePath,
          analysis,
          lineContent,
          lineNumber: position.lineNumber,
          column: position.column,
          isMac: isMacPlatform(),
        });
        if (!hover) return null;
        return {
          range: new monaco.Range(
            hover.range.startLineNumber,
            hover.range.startColumn,
            hover.range.endLineNumber,
            hover.range.endColumn,
          ),
          contents: [{ value: hover.markdown }],
        };
      },
    });

    return () => disposable.dispose();
  }, [editor, monaco, enabled, repositoryPath, relativePath]);

  // ── 4) 统一跳转展示与 IDEA 快捷键 / 右键菜单 / 装订线点击 / Cmd+Click ──
  useEffect(() => {
    if (!enabled || !editor || !monaco || !repositoryPath) return;

    const glyphMarginType =
      monaco.editor.MouseTargetType?.GUTTER_GLYPH_MARGIN ?? MONACO_GUTTER_GLYPH_MARGIN;
    const contentTextType =
      monaco.editor.MouseTargetType?.CONTENT_TEXT ?? MONACO_CONTENT_TEXT;
    const contentEmptyType =
      monaco.editor.MouseTargetType?.CONTENT_EMPTY ?? MONACO_CONTENT_EMPTY;

    const presentResolution = (
      resolved: JavaNavigationResolution | null,
      fallbackLabel: string,
      lineNumber: number,
      column: number,
    ) => {
      if (!resolved) {
        message.info(`未找到 ${fallbackLabel} 的跳转目标`);
        return;
      }
      if (resolved.externalSymbol && resolved.targets.length === 0) {
        const kindTag = resolved.externalSymbol.isJdk ? "JDK 标准库" : "外部依赖";
        message.info(`${kindTag}：${resolved.externalSymbol.fqcn}（非当前仓库源码）`);
        return;
      }
      if (resolved.targets.length === 0) {
        message.info(`未找到 ${resolved.headerTitle || fallbackLabel} 的跳转目标`);
        return;
      }
      if (resolved.targets.length === 1) {
        jumpToTarget(resolved.targets[0]!);
        return;
      }
      const anchor = computePickerAnchor(editor, lineNumber, column);
      setPickerState({
        headerTitle: resolved.headerTitle,
        targets: resolved.targets,
        top: anchor.top,
        left: anchor.left,
      });
    };

    const runNavigationAt = async (
      lineNumber: number,
      column: number,
      preferImplementation: boolean,
    ) => {
      if (navInFlightRef.current) return;
      const model = editor.getModel();
      if (!model) return;
      navInFlightRef.current = true;
      const lineContent = model.getLineContent(lineNumber);
      const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());

      try {
        const resolved = await resolveJavaNavigationAtPosition({
          repositoryPath,
          fromRelativePath: relativePath,
          analysis,
          lineContent,
          lineNumber,
          column,
          preferImplementation,
        });
        presentResolution(resolved, "当前符号", lineNumber, column);
      } finally {
        navInFlightRef.current = false;
      }
    };

    const runGoToSuper = async () => {
      if (navInFlightRef.current) return;
      const model = editor.getModel();
      const pos = editor.getPosition();
      if (!model || !pos) return;
      navInFlightRef.current = true;
      const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());
      try {
        const resolved = await resolveJavaSuperAtPosition({
          repositoryPath,
          fromRelativePath: relativePath,
          analysis,
          lineNumber: pos.lineNumber,
        });
        presentResolution(resolved, "父接口 / 父类", pos.lineNumber, pos.column);
      } finally {
        navInFlightRef.current = false;
      }
    };

    const runFindUsages = async () => {
      if (navInFlightRef.current) return;
      const model = editor.getModel();
      const pos = editor.getPosition();
      if (!model || !pos) return;
      navInFlightRef.current = true;
      const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());
      const lineContent = model.getLineContent(pos.lineNumber);
      try {
        const resolved = await resolveJavaUsagesAtPosition({
          repositoryPath,
          fromRelativePath: relativePath,
          analysis,
          lineContent,
          lineNumber: pos.lineNumber,
          column: pos.column,
        });
        presentResolution(resolved, "当前符号引用", pos.lineNumber, pos.column);
      } finally {
        navInFlightRef.current = false;
      }
    };

    // 注册 IDEA 风格右键菜单与快捷键 Action
    const actionDisposables: Monaco.IDisposable[] = [];
    const registerAction = (desc: MonacoEditorNamespace.IActionDescriptor) => {
      try {
        actionDisposables.push(editor.addAction(desc));
      } catch {
        // 忽略重复注册
      }
    };

    registerAction({
      id: "wise.java.gotoDeclaration",
      label: "Java：转到声明或用法",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyB, monaco.KeyCode.F12],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.1,
      run: (ed) => {
        const pos = ed.getPosition();
        if (pos) void runNavigationAt(pos.lineNumber, pos.column, false);
      },
    });
    registerAction({
      id: "wise.java.gotoImplementation",
      label: "Java：转到实现类 / 实现方法",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyB],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.2,
      run: (ed) => {
        const pos = ed.getPosition();
        if (pos) void runNavigationAt(pos.lineNumber, pos.column, true);
      },
    });
    registerAction({
      id: "wise.java.gotoSuper",
      label: "Java：转到父接口 / 父方法",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyU],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.3,
      run: () => {
        void runGoToSuper();
      },
    });
    registerAction({
      id: "wise.java.findUsages",
      label: "Java：查找所有引用",
      keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.F7],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.4,
      run: () => {
        void runFindUsages();
      },
    });
    registerAction({
      id: "wise.java.fileStructure",
      label: "Java：文件结构大纲",
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.F12],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.5,
      run: () => {
        openQuickPopup("structure");
      },
    });
    registerAction({
      id: "wise.java.gotoClass",
      label: "Java：转到类",
      keybindings: [
        isMacPlatform()
          ? monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyO
          : monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyN,
      ],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.6,
      run: () => {
        openQuickPopup("go-to-class");
      },
    });
    registerAction({
      id: "wise.java.navigateBack",
      label: "Java：导航后退",
      keybindings: [
        monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow,
        monaco.KeyMod.CtrlCmd | monaco.KeyCode.BracketLeft,
      ],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.7,
      run: () => {
        navigateBack();
      },
    });
    registerAction({
      id: "wise.java.navigateForward",
      label: "Java：导航前进",
      keybindings: [
        monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.RightArrow,
        monaco.KeyMod.CtrlCmd | monaco.KeyCode.BracketRight,
      ],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1.8,
      run: () => {
        navigateForward();
      },
    });

    // 鼠标侧键（后退 button=3 / 前进 button=4）
    const domNode = editor.getDomNode();
    const handleAuxMouseDown = (ev: MouseEvent) => {
      if (ev.button === 3) {
        ev.preventDefault();
        ev.stopPropagation();
        navigateBack();
      } else if (ev.button === 4) {
        ev.preventDefault();
        ev.stopPropagation();
        navigateForward();
      }
    };
    domNode?.addEventListener("mousedown", handleAuxMouseDown, true);

    const mouseDownSub = editor.onMouseDown((event) => {
      if (!event.event.leftButton) return;
      const model = editor.getModel();
      if (!model) return;

      // A) 点击左侧装订线图标（I↓ / I↑ / M↓ / C↓）
      if (event.target.type === glyphMarginType) {
        const lineNumber = event.target.position?.lineNumber;
        if (!lineNumber) return;
        const entry = gutterActionsRef.current.get(lineNumber);
        if (!entry) return;

        event.event.preventDefault();
        event.event.stopPropagation();

        if (navInFlightRef.current) return;
        navInFlightRef.current = true;
        const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());

        void (async () => {
          try {
            if ((entry.kind === "interface-type" || entry.kind === "base-class") && entry.typeDecl) {
              const fqcnHint = analysis.packageName
                ? `${analysis.packageName}.${entry.typeDecl.name}`
                : null;
              const targets = await findJavaImplementations(
                repositoryPath,
                relativePath,
                entry.typeDecl.name,
                { includeMapperXml: entry.typeDecl.role === "mapper", fqcnHint },
              );
              presentResolution(
                {
                  headerTitle:
                    entry.kind === "base-class"
                      ? `${entry.typeDecl.name} 子类`
                      : `${entry.typeDecl.name} 实现类`,
                  targets,
                },
                entry.typeDecl.name,
                lineNumber,
                1,
              );
            } else if (
              (entry.kind === "interface-method" || entry.kind === "mapper-method") &&
              entry.methodDecl
            ) {
              const fqcnHint = analysis.packageName
                ? `${analysis.packageName}.${entry.methodDecl.ownerTypeName}`
                : null;
              const impls = await findJavaImplementations(
                repositoryPath,
                relativePath,
                entry.methodDecl.ownerTypeName,
                {
                  methodName: entry.methodDecl.name,
                  preferredParamCount: entry.methodDecl.parameters.length,
                  includeMapperXml: entry.kind === "mapper-method",
                  fqcnHint,
                },
              );
              if (impls.length > 0) {
                presentResolution(
                  {
                    headerTitle: `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                    targets: impls,
                  },
                  entry.methodDecl.name,
                  lineNumber,
                  1,
                );
              } else {
                const related = await resolveMethodDeclRelatedTargets(
                  repositoryPath,
                  relativePath,
                  analysis,
                  entry.methodDecl,
                );
                presentResolution(
                  related,
                  `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                  lineNumber,
                  1,
                );
              }
            } else if (entry.kind === "impl-type" && entry.typeDecl) {
              const supers = await findJavaSuperDeclarations(
                repositoryPath,
                relativePath,
                analysis,
                entry.typeDecl,
              );
              presentResolution(
                { headerTitle: `${entry.typeDecl.name} 接口 / 父类`, targets: supers },
                entry.typeDecl.name,
                lineNumber,
                1,
              );
            } else if (entry.kind === "impl-method" && entry.methodDecl && entry.typeDecl) {
              const supers = await findJavaSuperDeclarations(
                repositoryPath,
                relativePath,
                analysis,
                entry.typeDecl,
                entry.methodDecl.name,
                entry.methodDecl.parameters.length,
              );
              if (supers.length > 0) {
                presentResolution(
                  {
                    headerTitle: `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                    targets: supers,
                  },
                  entry.methodDecl.name,
                  lineNumber,
                  1,
                );
              } else {
                const related = await resolveMethodDeclRelatedTargets(
                  repositoryPath,
                  relativePath,
                  analysis,
                  entry.methodDecl,
                );
                presentResolution(
                  related,
                  `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                  lineNumber,
                  1,
                );
              }
            }
          } finally {
            navInFlightRef.current = false;
          }
        })();
        return;
      }

      // B) Cmd/Ctrl+Click（含 Cmd/Ctrl+Alt+Click 直达实现）
      if (!event.event.ctrlKey && !event.event.metaKey) return;
      if (event.target.type !== contentTextType && event.target.type !== contentEmptyType) return;

      const target = event.target as {
        position?: Monaco.IPosition | null;
        range?: Monaco.IRange | null;
      };
      const position =
        target.position ??
        (target.range
          ? {
              lineNumber: target.range.startLineNumber,
              column: target.range.startColumn,
            }
          : null);
      if (!position) return;

      event.event.preventDefault();
      event.event.stopPropagation();

      void runNavigationAt(position.lineNumber, position.column, Boolean(event.event.altKey));
    });

    return () => {
      mouseDownSub.dispose();
      domNode?.removeEventListener("mousedown", handleAuxMouseDown, true);
      for (const d of actionDisposables) d.dispose();
    };
  }, [
    editor,
    monaco,
    enabled,
    repositoryPath,
    relativePath,
    jumpToTarget,
    openQuickPopup,
    navigateBack,
    navigateForward,
  ]);

  // 清理闪光定时器
  useEffect(
    () => () => {
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
      flashDecorationsRef.current?.clear();
    },
    [],
  );

  return {
    pickerState,
    handlePickerSelect,
    closePicker,
    quickPopupMode,
    openQuickPopup,
    closeQuickPopup,
    analysis: analysisSnapshot,
    enclosingType: enclosingContext.enclosingType,
    enclosingMethod: enclosingContext.enclosingMethod,
    currentLine,
    jumpToLocalLine,
    jumpToRemoteFile,
    navigateBack,
    navigateForward,
  };
}
