import { useCallback, useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";
import { message } from "antd";
import type { MonacoJavaNavPickerState } from "../components/MonacoJavaNavPicker";
import {
  findJavaImplementations,
  findJavaSuperDeclarations,
  resolveJavaNavigationAtPosition,
  resolveMethodDeclRelatedTargets,
  type JavaNavigationTarget,
} from "../services/monacoJavaNavigation";
import { resolveImportPathWithAiFallbackUi } from "../services/monacoImportAiResolve";
import {
  analyzeJavaSource,
  type JavaFileAnalysis,
  type JavaHighlightToken,
  type JavaMethodDeclaration,
  type JavaTypeDeclaration,
} from "../utils/javaCodeAnalysis";
import { extractIdentifierAtColumn, isNavigableTypeIdentifier } from "../utils/monacoImportAiResolve";

const MONACO_GUTTER_GLYPH_MARGIN = 2;
const MONACO_CONTENT_TEXT = 6;
const MONACO_CONTENT_EMPTY = 7;

interface GutterActionEntry {
  lineNumber: number;
  kind: "interface-type" | "interface-method" | "mapper-method" | "impl-type" | "impl-method";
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

function computePickerAnchor(
  editor: MonacoEditorNamespace.IStandaloneCodeEditor,
  lineNumber: number,
  column: number,
): { top: number; left: number } {
  const dom = editor.getDomNode();
  const scrolled = editor.getScrolledVisiblePosition({ lineNumber, column });
  const containerWidth = dom?.clientWidth ?? 640;
  const containerHeight = dom?.clientHeight ?? 480;
  const pickerWidth = 380;
  const pickerHeight = 260;

  let top = scrolled ? scrolled.top + scrolled.height + 4 : 40;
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
  editor: MonacoEditorNamespace.IStandaloneCodeEditor | null;
  monaco: typeof Monaco | null;
  repositoryPath: string | null | undefined;
  relativePath: string;
  enabled: boolean;
  onNavigateToTarget: (relativePath: string, line?: number | null) => void;
}

export function useMonacoJavaSupport({
  editor,
  monaco,
  repositoryPath,
  relativePath,
  enabled,
  onNavigateToTarget,
}: UseMonacoJavaSupportOptions): {
  pickerState: MonacoJavaNavPickerState | null;
  handlePickerSelect: (target: JavaNavigationTarget) => void;
  closePicker: () => void;
} {
  const [pickerState, setPickerState] = useState<MonacoJavaNavPickerState | null>(null);
  const analysisRef = useRef<JavaFileAnalysis | null>(null);
  const gutterActionsRef = useRef<Map<number, GutterActionEntry>>(new Map());
  const highlightDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(
    null,
  );
  const gutterDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(
    null,
  );
  const navInFlightRef = useRef(false);

  const closePicker = useCallback(() => {
    setPickerState(null);
  }, []);

  const jumpToTarget = useCallback(
    (target: JavaNavigationTarget) => {
      setPickerState(null);
      const normalizedCurrent = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
      const normalizedTarget = target.path.replace(/\\/g, "/").replace(/^\/+/, "");
      if (normalizedTarget === normalizedCurrent && editor) {
        const lineCount = Math.max(1, editor.getModel()?.getLineCount() ?? 1);
        const line = Math.min(Math.max(1, target.line), lineCount);
        editor.setPosition({ lineNumber: line, column: 1 });
        const maxCol = Math.max(1, editor.getModel()?.getLineMaxColumn(line) ?? 1);
        editor.setSelection({
          startLineNumber: line,
          startColumn: 1,
          endLineNumber: line,
          endColumn: maxCol,
        });
        editor.revealLineInCenter(line);
        editor.focus();
        return;
      }
      onNavigateToTarget(normalizedTarget, target.line);
    },
    [editor, onNavigateToTarget, relativePath],
  );

  const handlePickerSelect = useCallback(
    (target: JavaNavigationTarget) => {
      jumpToTarget(target);
    },
    [jumpToTarget],
  );

  // 切换文件或失活时关闭悬浮选择器
  useEffect(() => {
    setPickerState(null);
  }, [relativePath, enabled]);

  // ── 1) 实时语法/语义高亮装饰 + 左侧装订线跳转图标（I↓ / I↑ / M↓） ──
  useEffect(() => {
    highlightDecorationsRef.current?.clear();
    highlightDecorationsRef.current = null;
    gutterDecorationsRef.current?.clear();
    gutterDecorationsRef.current = null;
    gutterActionsRef.current.clear();
    analysisRef.current = null;

    if (!enabled || !editor || !monaco) return;
    const model = editor.getModel();
    if (!model) return;

    const applyDecorations = () => {
      const text = model.getValue();
      const analysis = analyzeJavaSource(text);
      analysisRef.current = analysis;

      // 高亮装饰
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

      // 左侧装订线导航图标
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
        } else if (
          m.isOverride ||
          (owner && (owner.implementsTypes.length > 0 || owner.extendsTypes.length > 0))
        ) {
          // 实现类中的 @Override 方法显示蓝色向上箭头，可跳回接口/查看调用方
          if (m.isOverride) {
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
                  value: `**${m.name}** · 点击跳转到接口声明或调用位置`,
                },
              },
            });
          }
        }
      }

      gutterActionsRef.current = gutterMap;
      gutterDecorationsRef.current?.clear();
      gutterDecorationsRef.current = editor.createDecorationsCollection(gutterDecorations);
    };

    applyDecorations();

    let timer: ReturnType<typeof setTimeout> | null = null;
    const changeSub = model.onDidChangeContent(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        applyDecorations();
      }, 140);
    });

    return () => {
      if (timer) clearTimeout(timer);
      changeSub.dispose();
      highlightDecorationsRef.current?.clear();
      highlightDecorationsRef.current = null;
      gutterDecorationsRef.current?.clear();
      gutterDecorationsRef.current = null;
      gutterActionsRef.current.clear();
    };
  }, [editor, monaco, enabled, relativePath]);

  // ── 2) LinkProvider（按住 Cmd/Ctrl 悬停在方法名、接口名、类型名、import 上显示下划线） ──
  useEffect(() => {
    if (!enabled || !editor || !monaco) return;

    const disposable = monaco.languages.registerLinkProvider("java", {
      provideLinks: (model) => {
        const currentUri = editor.getModel()?.uri;
        if (!currentUri || model.uri.toString() !== currentUri.toString()) {
          return { links: [] };
        }
        const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());
        const links: Array<{ range: Monaco.IRange }> = [];

        for (const imp of analysis.imports) {
          if (!imp.isWildcard) links.push({ range: imp.range });
        }
        for (const call of analysis.methodCalls) {
          links.push({ range: call.nameRange });
        }
        for (const m of analysis.methods) {
          links.push({ range: m.nameRange });
        }
        for (const h of analysis.highlights) {
          if (
            h.kind === "interface-decl" ||
            h.kind === "class-decl" ||
            h.kind === "type-ref" ||
            h.kind === "field-ref"
          ) {
            links.push({ range: h.range });
          }
        }
        return { links };
      },
    });

    return () => disposable.dispose();
  }, [editor, monaco, enabled, relativePath]);

  // ── 3) 点击左侧装订线图标 & Cmd/Ctrl+Click 自由跳转 ──
  useEffect(() => {
    if (!enabled || !editor || !monaco || !repositoryPath) return;

    const glyphMarginType =
      monaco.editor.MouseTargetType?.GUTTER_GLYPH_MARGIN ?? MONACO_GUTTER_GLYPH_MARGIN;
    const contentTextType =
      monaco.editor.MouseTargetType?.CONTENT_TEXT ?? MONACO_CONTENT_TEXT;
    const contentEmptyType =
      monaco.editor.MouseTargetType?.CONTENT_EMPTY ?? MONACO_CONTENT_EMPTY;

    const presentTargets = (
      headerTitle: string,
      targets: JavaNavigationTarget[],
      lineNumber: number,
      column: number,
    ) => {
      if (targets.length === 0) {
        message.info(`未找到 ${headerTitle} 的跳转目标`);
        return;
      }
      if (targets.length === 1) {
        jumpToTarget(targets[0]!);
        return;
      }
      const anchor = computePickerAnchor(editor, lineNumber, column);
      setPickerState({
        headerTitle,
        targets,
        top: anchor.top,
        left: anchor.left,
      });
    };

    const mouseDownSub = editor.onMouseDown((event) => {
      if (!event.event.leftButton) return;
      const model = editor.getModel();
      if (!model) return;

      // A) 点击左侧装订线图标（I↓ / I↑ / M↓）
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
            if (entry.kind === "interface-type" && entry.typeDecl) {
              const targets = await findJavaImplementations(
                repositoryPath,
                relativePath,
                entry.typeDecl.name,
                { includeMapperXml: entry.typeDecl.role === "mapper" },
              );
              presentTargets(`${entry.typeDecl.name} 实现类`, targets, lineNumber, 1);
            } else if (
              (entry.kind === "interface-method" || entry.kind === "mapper-method") &&
              entry.methodDecl
            ) {
              const impls = await findJavaImplementations(
                repositoryPath,
                relativePath,
                entry.methodDecl.ownerTypeName,
                {
                  methodName: entry.methodDecl.name,
                  preferredParamCount: entry.methodDecl.parameters.length,
                  includeMapperXml: entry.kind === "mapper-method",
                },
              );
              if (impls.length > 0) {
                presentTargets(
                  `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                  impls,
                  lineNumber,
                  1,
                );
              } else {
                // 没有实现类时（例如仅被调用的 Mapper），退化为展示调用方
                const related = await resolveMethodDeclRelatedTargets(
                  repositoryPath,
                  relativePath,
                  analysis,
                  entry.methodDecl,
                );
                presentTargets(
                  `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                  related?.targets ?? [],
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
              presentTargets(`${entry.typeDecl.name} 接口 / 父类`, supers, lineNumber, 1);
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
                presentTargets(
                  `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                  supers,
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
                presentTargets(
                  `${entry.methodDecl.ownerTypeName}.${entry.methodDecl.name}`,
                  related?.targets ?? [],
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

      if (navInFlightRef.current) return;
      navInFlightRef.current = true;
      const preferImplementation = Boolean(event.event.altKey);
      const lineContent = model.getLineContent(position.lineNumber);
      const analysis = analysisRef.current ?? analyzeJavaSource(model.getValue());

      void (async () => {
        try {
          const resolved = await resolveJavaNavigationAtPosition({
            repositoryPath,
            fromRelativePath: relativePath,
            analysis,
            lineContent,
            lineNumber: position.lineNumber,
            column: position.column,
            preferImplementation,
          });
          if (resolved && resolved.targets.length > 0) {
            presentTargets(
              resolved.headerTitle,
              resolved.targets,
              position.lineNumber,
              position.column,
            );
            return;
          }

          // 规则解析未命中时：对 PascalCase 类型名走仓库搜索 + AI 兜底
          const ident = extractIdentifierAtColumn(lineContent, position.column);
          const word = ident?.word ?? "";
          if (word && isNavigableTypeIdentifier(word)) {
            const fallbackPath = await resolveImportPathWithAiFallbackUi({
              repositoryPath,
              fromRelativePath: relativePath,
              specifier: word,
              kind: "symbol",
              lineContext: lineContent,
            });
            if (fallbackPath) {
              onNavigateToTarget(fallbackPath, null);
            }
          }
        } finally {
          navInFlightRef.current = false;
        }
      })();
    });

    return () => {
      mouseDownSub.dispose();
    };
  }, [editor, monaco, enabled, repositoryPath, relativePath, jumpToTarget, onNavigateToTarget]);

  return { pickerState, handlePickerSelect, closePicker };
}
