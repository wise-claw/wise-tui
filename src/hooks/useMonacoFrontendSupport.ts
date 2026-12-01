import { useCallback, useEffect, useRef, useState } from "react";
import type * as Monaco from "monaco-editor";
import type { editor as MonacoEditorNamespace } from "monaco-editor";
import { message } from "antd";
import type { MonacoCodeNavPickerState } from "../components/MonacoJavaNavPicker";
import type { FrontendQuickPopupMode } from "../components/MonacoFrontendQuickPopup";
import {
  findFrontendImplementations,
  findFrontendSuperDeclarations,
  findFrontendSymbolUsages,
  listFrontendImportCompletions,
  resolveFrontendComponentInfo,
  resolveFrontendNavigationAtPosition,
  type CodeNavigationTarget,
} from "../services/monacoFrontendNavigation";
import { resolveImportPathWithAiFallbackUi } from "../services/monacoImportAiResolve";
import { parseRepositoryRelativePathFromMonacoUri } from "../services/monacoTypeScriptEnvironment";
import {
  analyzeFrontendSource,
  isPositionInRange,
  toKebabCase,
  type FrontendDeclaration,
  type FrontendFileAnalysis,
  type FrontendHighlightKind,
  type VueSfcBlock,
} from "../utils/frontendCodeAnalysis";
import { extractIdentifierAtColumn, isNavigableTypeIdentifier } from "../utils/monacoImportAiResolve";
import {
  recordEditorNavJump,
  stepEditorNavHistoryBack,
  stepEditorNavHistoryForward,
} from "../stores/editorNavigationHistoryStore";

const MONACO_GUTTER_GLYPH_MARGIN = 2;
const MONACO_CONTENT_TEXT = 6;
const MONACO_CONTENT_EMPTY = 7;

interface FrontendGutterAction {
  lineNumber: number;
  kind: "interface-or-abstract" | "impl-or-subclass" | "component-usages";
  decl?: FrontendDeclaration;
  componentName?: string;
}

const HIGHLIGHT_CLASS_MAP: Record<FrontendHighlightKind, string> = {
  "interface-decl": "wise-fe-tok-interface-decl",
  "type-decl": "wise-fe-tok-type-decl",
  "class-decl": "wise-fe-tok-class-decl",
  "enum-decl": "wise-fe-tok-enum-decl",
  "type-ref": "wise-fe-tok-type-ref",
  "component-tag": "wise-fe-tok-component-tag",
  "hook-decl": "wise-fe-tok-hook-decl",
  "hook-call": "wise-fe-tok-hook-call",
  "function-decl": "wise-fe-tok-function-decl",
  "function-call": "wise-fe-tok-function-call",
  "method-call": "wise-fe-tok-method-call",
  parameter: "wise-fe-tok-parameter",
  decorator: "wise-fe-tok-decorator",
  "vue-directive": "wise-fe-tok-vue-directive",
  "vue-macro": "wise-fe-tok-vue-macro",
  "namespace-ref": "wise-fe-tok-namespace-ref",
};

const VUE_DIRECTIVE_COMPLETIONS = [
  { label: "v-if", insertText: 'v-if="$1"', detail: "条件渲染" },
  { label: "v-else-if", insertText: 'v-else-if="$1"', detail: "条件分支" },
  { label: "v-else", insertText: "v-else", detail: "条件兜底" },
  { label: "v-show", insertText: 'v-show="$1"', detail: "切换显示（CSS display）" },
  { label: "v-for", insertText: 'v-for="($1, index) in $2" :key="index"', detail: "列表渲染" },
  { label: "v-model", insertText: 'v-model="$1"', detail: "双向绑定" },
  { label: "v-slot", insertText: 'v-slot:$1="$2"', detail: "具名 / 作用域插槽" },
  { label: "v-bind", insertText: 'v-bind="$1"', detail: "批量属性绑定" },
  { label: "v-on", insertText: 'v-on="$1"', detail: "事件监听" },
  { label: "v-html", insertText: 'v-html="$1"', detail: "渲染 HTML" },
  { label: "v-text", insertText: 'v-text="$1"', detail: "更新文本内容" },
  { label: "v-once", insertText: "v-once", detail: "仅渲染一次" },
  { label: "v-memo", insertText: 'v-memo="[$1]"', detail: "缓存模板子树" },
];

const VUE_SCRIPT_API_COMPLETIONS = [
  { label: "ref", insertText: "ref($1)", detail: "Vue 响应式引用" },
  { label: "reactive", insertText: "reactive({$1})", detail: "Vue 响应式对象" },
  { label: "computed", insertText: "computed(() => $1)", detail: "Vue 计算属性" },
  { label: "watch", insertText: "watch($1, (newVal, oldVal) => {\n  $2\n})", detail: "Vue 侦听器" },
  { label: "watchEffect", insertText: "watchEffect(() => {\n  $1\n})", detail: "Vue 自动依赖侦听" },
  { label: "onMounted", insertText: "onMounted(() => {\n  $1\n})", detail: "Vue 挂载生命周期" },
  { label: "onUnmounted", insertText: "onUnmounted(() => {\n  $1\n})", detail: "Vue 卸载生命周期" },
  { label: "nextTick", insertText: "await nextTick()", detail: "等待下一次 DOM 更新" },
  { label: "defineProps", insertText: "defineProps<{\n  $1\n}>()", detail: "Vue SFC Props 宏" },
  { label: "defineEmits", insertText: "defineEmits<{\n  (e: '$1'): void\n}>()", detail: "Vue SFC Emits 宏" },
  { label: "defineModel", insertText: "defineModel<$1>('$2')", detail: "Vue 3.4 双向绑定宏" },
  { label: "defineExpose", insertText: "defineExpose({ $1 })", detail: "Vue SFC 对外暴露成员" },
  { label: "defineOptions", insertText: "defineOptions({ name: '$1' })", detail: "Vue SFC 组件选项宏" },
  { label: "withDefaults", insertText: "withDefaults(defineProps<{\n  $1\n}>(), {\n  $2\n})", detail: "Vue Props 默认值宏" },
];

function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
}

function isNavModifierPressed(ev: { metaKey?: boolean; ctrlKey?: boolean }): boolean {
  return isMacPlatform() ? Boolean(ev.metaKey) : Boolean(ev.ctrlKey || ev.metaKey);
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
  const pickerWidth = 390;
  const pickerHeight = 280;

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

function componentStemFromPath(relativePath: string): string {
  const base = relativePath.split(/[\\/]/).pop() ?? "";
  const stem = base.replace(/\.(?:vue|tsx|jsx)$/i, "");
  if (stem.toLowerCase() === "index") {
    const parts = relativePath.replace(/\\/g, "/").split("/");
    return parts[parts.length - 2] ?? stem;
  }
  return stem;
}

function declKindLabel(kind: FrontendDeclaration["kind"]): string {
  switch (kind) {
    case "component":
      return "组件";
    case "hook":
      return "Hook";
    case "function":
      return "函数";
    case "interface":
      return "接口";
    case "type":
      return "类型";
    case "class":
      return "类";
    case "abstract-class":
      return "抽象类";
    case "enum":
      return "枚举";
    case "method":
      return "方法";
    case "ref":
      return "响应式 Ref";
    case "computed":
      return "计算属性";
    case "prop":
      return "Prop";
    case "emit":
      return "Emit 事件";
    case "style-class":
      return "样式类";
    default:
      return "变量";
  }
}

/** 找出光标所在位置的可跳转区间（用于 Cmd/Ctrl 悬停单符号激活下划线，绝无常驻下划线噪音）。 */
function findFrontendNavigableRangeAtPosition(
  analysis: FrontendFileAnalysis,
  lineNumber: number,
  column: number,
): Monaco.IRange | null {
  for (const imp of analysis.imports) {
    if (isPositionInRange(lineNumber, column, imp.specifierRange)) {
      return imp.specifierRange;
    }
    for (const b of imp.bindings) {
      if (isPositionInRange(lineNumber, column, b.range)) {
        return b.range;
      }
    }
  }
  for (const tag of analysis.templateTags) {
    if (tag.isComponent && isPositionInRange(lineNumber, column, tag.range)) {
      return tag.range;
    }
  }
  for (const attr of analysis.templateAttrs) {
    if (
      attr.ownerIsComponent &&
      (attr.kind === "prop" || attr.kind === "event") &&
      isPositionInRange(lineNumber, column, attr.attrRange)
    ) {
      return attr.attrRange;
    }
  }
  for (const access of analysis.memberAccesses) {
    if (isPositionInRange(lineNumber, column, access.memberRange)) {
      return access.memberRange;
    }
  }
  for (const decl of analysis.declarations) {
    if ((!decl.containerName || decl.kind === "method") && isPositionInRange(lineNumber, column, decl.nameRange)) {
      return decl.nameRange;
    }
  }
  for (const ref of analysis.identifierRefs) {
    if (isPositionInRange(lineNumber, column, ref.range)) {
      return ref.range;
    }
  }
  return null;
}

function findEnclosingFrontendContext(
  analysis: FrontendFileAnalysis,
  lineNumber: number,
): { block: VueSfcBlock | null; decl: FrontendDeclaration | null } {
  const block =
    analysis.sfcBlocks.find((b) => lineNumber >= b.startLine && lineNumber <= b.endLine) ?? null;

  let decl: FrontendDeclaration | null = null;
  for (const d of analysis.declarations) {
    if (d.lineNumber <= lineNumber && d.kind !== "style-class") {
      if (!decl || d.lineNumber >= decl.lineNumber) {
        decl = d;
      }
    }
  }
  if (block && decl && (decl.lineNumber < block.startLine || decl.lineNumber > block.endLine)) {
    decl = null;
  }
  return { block, decl };
}

export interface UseMonacoFrontendSupportOptions {
  paneIndex?: number;
  editor: MonacoEditorNamespace.IStandaloneCodeEditor | null;
  monaco: typeof Monaco | null;
  repositoryPath: string | null | undefined;
  relativePath: string;
  enabled: boolean;
  onNavigateToTarget: (relativePath: string, line?: number | null, column?: number | null) => void;
}

export function useMonacoFrontendSupport({
  paneIndex = 0,
  editor,
  monaco,
  repositoryPath,
  relativePath,
  enabled,
  onNavigateToTarget,
}: UseMonacoFrontendSupportOptions): {
  pickerState: MonacoCodeNavPickerState | null;
  handlePickerSelect: (target: CodeNavigationTarget) => void;
  closePicker: () => void;
  quickPopupMode: FrontendQuickPopupMode | null;
  openQuickPopup: (mode: FrontendQuickPopupMode) => void;
  closeQuickPopup: () => void;
  analysis: FrontendFileAnalysis | null;
  enclosingBlock: VueSfcBlock | null;
  enclosingDecl: FrontendDeclaration | null;
  currentLine: number;
  jumpToLocalLine: (line: number, column?: number) => void;
  jumpToRemoteFile: (targetRelativePath: string, line: number) => void;
  navigateBack: () => void;
  navigateForward: () => void;
} {
  const [pickerState, setPickerState] = useState<MonacoCodeNavPickerState | null>(null);
  const [quickPopupMode, setQuickPopupMode] = useState<FrontendQuickPopupMode | null>(null);
  const [analysisState, setAnalysisState] = useState<FrontendFileAnalysis | null>(null);
  const [currentLine, setCurrentLine] = useState(1);
  const [enclosing, setEnclosing] = useState<{
    block: VueSfcBlock | null;
    decl: FrontendDeclaration | null;
  }>({ block: null, decl: null });

  const analysisRef = useRef<FrontendFileAnalysis | null>(null);
  const gutterActionsRef = useRef<Map<number, FrontendGutterAction>>(new Map());
  const highlightDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(
    null,
  );
  const gutterDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(
    null,
  );
  const cmdHoverDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(
    null,
  );
  const flashDecorationsRef = useRef<MonacoEditorNamespace.IEditorDecorationsCollection | null>(
    null,
  );
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modifierStateRef = useRef<{ navMod: boolean; alt: boolean }>({ navMod: false, alt: false });
  const lastMousePosRef = useRef<Monaco.IPosition | null>(null);
  const navInFlightRef = useRef(false);

  const closePicker = useCallback(() => {
    setPickerState(null);
  }, []);

  const openQuickPopup = useCallback((mode: FrontendQuickPopupMode) => {
    setPickerState(null);
    setQuickPopupMode(mode);
  }, []);

  const closeQuickPopup = useCallback(() => {
    setQuickPopupMode(null);
    editor?.focus();
  }, [editor]);

  const flashLine = useCallback(
    (targetLine: number) => {
      if (!editor || !monaco) return;
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashDecorationsRef.current?.clear();
      flashDecorationsRef.current = editor.createDecorationsCollection([
        {
          range: new monaco.Range(targetLine, 1, targetLine, 1),
          options: {
            isWholeLine: true,
            className: "wise-java-jump-flash-line",
          },
        },
      ]);
      flashTimerRef.current = setTimeout(() => {
        flashTimerRef.current = null;
        flashDecorationsRef.current?.clear();
        flashDecorationsRef.current = null;
      }, 850);
    },
    [editor, monaco],
  );

  const jumpToTarget = useCallback(
    (target: CodeNavigationTarget, options?: { recordHistory?: boolean; column?: number }) => {
      setPickerState(null);
      const normalizedCurrent = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
      const normalizedTarget = target.path.replace(/\\/g, "/").replace(/^\/+/, "");
      const targetColumn = options?.column ?? 1;

      if (options?.recordHistory !== false && repositoryPath) {
        const pos = editor?.getPosition();
        recordEditorNavJump(
          paneIndex,
          {
            rootPath: repositoryPath,
            relativePath: normalizedCurrent,
            line: pos?.lineNumber ?? 1,
            column: pos?.column ?? 1,
          },
          {
            rootPath: repositoryPath,
            relativePath: normalizedTarget,
            line: target.line,
            column: targetColumn,
            label: target.title,
          },
        );
      }

      if (normalizedTarget === normalizedCurrent && editor) {
        const lineCount = Math.max(1, editor.getModel()?.getLineCount() ?? 1);
        const line = Math.min(Math.max(1, target.line), lineCount);
        editor.setPosition({ lineNumber: line, column: Math.max(1, targetColumn) });
        editor.revealLineInCenter(line);
        editor.focus();
        flashLine(line);
        return;
      }
      onNavigateToTarget(normalizedTarget, target.line, targetColumn);
    },
    [editor, flashLine, onNavigateToTarget, paneIndex, relativePath, repositoryPath],
  );

  const jumpToLocalLine = useCallback(
    (line: number, column = 1) => {
      jumpToTarget(
        {
          path: relativePath,
          line,
          title: relativePath.split("/").pop() ?? relativePath,
          detail: "",
          kind: "definition",
        },
        { column },
      );
    },
    [jumpToTarget, relativePath],
  );

  const jumpToRemoteFile = useCallback(
    (targetRelativePath: string, line: number) => {
      jumpToTarget({
        path: targetRelativePath,
        line,
        title: targetRelativePath.split("/").pop() ?? targetRelativePath,
        detail: "",
        kind: "file",
      });
    },
    [jumpToTarget],
  );

  const navigateBack = useCallback(() => {
    if (!repositoryPath) return;
    const pos = editor?.getPosition();
    const target = stepEditorNavHistoryBack(paneIndex, {
      rootPath: repositoryPath,
      relativePath,
      line: pos?.lineNumber ?? 1,
      column: pos?.column ?? 1,
    });
    if (!target) return;
    jumpToTarget(
      {
        path: target.relativePath,
        line: target.line,
        title: target.relativePath.split("/").pop() ?? target.relativePath,
        detail: "",
        kind: "file",
      },
      { recordHistory: false, column: target.column },
    );
  }, [editor, jumpToTarget, paneIndex, relativePath, repositoryPath]);

  const navigateForward = useCallback(() => {
    const target = stepEditorNavHistoryForward(paneIndex);
    if (!target) return;
    jumpToTarget(
      {
        path: target.relativePath,
        line: target.line,
        title: target.relativePath.split("/").pop() ?? target.relativePath,
        detail: "",
        kind: "file",
      },
      { recordHistory: false, column: target.column },
    );
  }, [jumpToTarget, paneIndex]);

  const handlePickerSelect = useCallback(
    (target: CodeNavigationTarget) => {
      jumpToTarget(target);
    },
    [jumpToTarget],
  );

  useEffect(() => {
    setPickerState(null);
    setQuickPopupMode(null);
  }, [relativePath, enabled]);

  useEffect(
    () => () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashDecorationsRef.current?.clear();
    },
    [],
  );

  // ── 1) 实时语义高亮装饰 + 左侧装订线图标（I↓ / I↑ / C↑）+ 面包屑上下文 ──
  useEffect(() => {
    highlightDecorationsRef.current?.clear();
    highlightDecorationsRef.current = null;
    gutterDecorationsRef.current?.clear();
    gutterDecorationsRef.current = null;
    gutterActionsRef.current.clear();
    analysisRef.current = null;
    setAnalysisState(null);
    setEnclosing({ block: null, decl: null });

    if (!enabled || !editor || !monaco) return;
    const model = editor.getModel();
    if (!model) return;

    const applyDecorations = () => {
      const text = model.getValue();
      const analysis = analyzeFrontendSource(text, relativePath);
      analysisRef.current = analysis;
      setAnalysisState(analysis);

      const line = editor.getPosition()?.lineNumber ?? 1;
      setCurrentLine(line);
      setEnclosing(findEnclosingFrontendContext(analysis, line));

      // 语义高亮装饰
      const seenRange = new Set<string>();
      const hlDecorations: MonacoEditorNamespace.IModelDeltaDecoration[] = [];
      for (const tok of analysis.highlights) {
        const key = `${tok.range.startLineNumber}:${tok.range.startColumn}:${tok.range.endLineNumber}:${tok.range.endColumn}`;
        if (seenRange.has(key)) continue;
        seenRange.add(key);
        hlDecorations.push({
          range: new monaco.Range(
            tok.range.startLineNumber,
            tok.range.startColumn,
            tok.range.endLineNumber,
            tok.range.endColumn,
          ),
          options: {
            inlineClassName: HIGHLIGHT_CLASS_MAP[tok.kind],
          },
        });
      }
      highlightDecorationsRef.current?.clear();
      highlightDecorationsRef.current = editor.createDecorationsCollection(hlDecorations);

      // 左侧装订线图标
      const gutterMap = new Map<number, FrontendGutterAction>();
      const gutterDecorations: MonacoEditorNamespace.IModelDeltaDecoration[] = [];

      if (analysis.fileKind === "vue" && analysis.scriptStartLine) {
        const compName = componentStemFromPath(relativePath);
        if (compName) {
          gutterMap.set(analysis.scriptStartLine, {
            lineNumber: analysis.scriptStartLine,
            kind: "component-usages",
            componentName: compName,
          });
          gutterDecorations.push({
            range: new monaco.Range(analysis.scriptStartLine, 1, analysis.scriptStartLine, 1),
            options: {
              glyphMarginClassName: "wise-java-glyph wise-fe-glyph--component",
              glyphMarginHoverMessage: {
                value: `**${compName}** · 点击查看引用此组件的位置`,
              },
            },
          });
        }
      }

      for (const decl of analysis.declarations) {
        if (decl.containerName || gutterMap.has(decl.lineNumber)) continue;

        if (decl.kind === "interface" || decl.kind === "abstract-class") {
          gutterMap.set(decl.lineNumber, {
            lineNumber: decl.lineNumber,
            kind: "interface-or-abstract",
            decl,
          });
          gutterDecorations.push({
            range: new monaco.Range(decl.lineNumber, 1, decl.lineNumber, 1),
            options: {
              glyphMarginClassName: "wise-java-glyph wise-java-glyph--impl",
              glyphMarginHoverMessage: {
                value: `**${decl.name}** · 点击跳转到实现类或引用位置`,
              },
            },
          });
        } else if (decl.implementsTypes.length > 0 || decl.extendsTypes.length > 0) {
          gutterMap.set(decl.lineNumber, {
            lineNumber: decl.lineNumber,
            kind: "impl-or-subclass",
            decl,
          });
          const supers = [...decl.implementsTypes, ...decl.extendsTypes].join(", ");
          gutterDecorations.push({
            range: new monaco.Range(decl.lineNumber, 1, decl.lineNumber, 1),
            options: {
              glyphMarginClassName: "wise-java-glyph wise-java-glyph--super",
              glyphMarginHoverMessage: {
                value: `**${decl.name}** · 点击跳转到父接口 / 父类（${supers}）`,
              },
            },
          });
        } else if (decl.kind === "component" && decl.isExported && analysis.fileKind !== "vue") {
          gutterMap.set(decl.lineNumber, {
            lineNumber: decl.lineNumber,
            kind: "component-usages",
            decl,
            componentName: decl.name,
          });
          gutterDecorations.push({
            range: new monaco.Range(decl.lineNumber, 1, decl.lineNumber, 1),
            options: {
              glyphMarginClassName: "wise-java-glyph wise-fe-glyph--component",
              glyphMarginHoverMessage: {
                value: `**${decl.name}** · 点击查看引用此组件的位置`,
              },
            },
          });
        }
      }

      gutterActionsRef.current = gutterMap;
      gutterDecorationsRef.current?.clear();
      gutterDecorationsRef.current = editor.createDecorationsCollection(gutterDecorations);
    };

    applyDecorations();

    const cursorSub = editor.onDidChangeCursorPosition((ev) => {
      const line = ev.position.lineNumber;
      setCurrentLine(line);
      if (analysisRef.current) {
        setEnclosing(findEnclosingFrontendContext(analysisRef.current, line));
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
      if (timer) clearTimeout(timer);
      cursorSub.dispose();
      changeSub.dispose();
      highlightDecorationsRef.current?.clear();
      highlightDecorationsRef.current = null;
      gutterDecorationsRef.current?.clear();
      gutterDecorationsRef.current = null;
      gutterActionsRef.current.clear();
    };
  }, [editor, monaco, enabled, relativePath]);

  // ── 2) VS Code / WebStorm 风格：按住 Cmd/Ctrl 悬停单符号下划线（绝无常驻下划线噪音） ──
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
      if (position.lineNumber < 1 || position.lineNumber > model.getLineCount()) {
        clearCmdHover();
        return;
      }
      const analysis = analysisRef.current ?? analyzeFrontendSource(model.getValue(), relativePath);
      const range = findFrontendNavigableRangeAtPosition(
        analysis,
        position.lineNumber,
        position.column,
      );
      if (!range) {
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
            range.startLineNumber,
            range.startColumn,
            range.endLineNumber,
            range.endColumn,
          ),
          options: { inlineClassName: cls },
        },
      ]);
      editor.getDomNode()?.classList.add("wise-java-cmd-hover-active");
    };

    const contentText = monaco.editor.MouseTargetType?.CONTENT_TEXT ?? MONACO_CONTENT_TEXT;
    const mouseMoveSub = editor.onMouseMove((ev) => {
      modifierStateRef.current = {
        navMod: isNavModifierPressed(ev.event),
        alt: Boolean(ev.event.altKey),
      };
      if (ev.target.type === contentText && ev.target.position) {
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

    const syncModifiers = (ev: KeyboardEvent) => {
      const nextNav = isNavModifierPressed(ev);
      const nextAlt = Boolean(ev.altKey);
      if (nextNav !== modifierStateRef.current.navMod || nextAlt !== modifierStateRef.current.alt) {
        modifierStateRef.current = { navMod: nextNav, alt: nextAlt };
        updateCmdHover(lastMousePosRef.current);
      }
    };
    const handleBlur = () => {
      modifierStateRef.current = { navMod: false, alt: false };
      clearCmdHover();
    };

    window.addEventListener("keydown", syncModifiers, true);
    window.addEventListener("keyup", syncModifiers, true);
    window.addEventListener("blur", handleBlur);

    return () => {
      mouseMoveSub.dispose();
      mouseLeaveSub.dispose();
      window.removeEventListener("keydown", syncModifiers, true);
      window.removeEventListener("keyup", syncModifiers, true);
      window.removeEventListener("blur", handleBlur);
      clearCmdHover();
    };
  }, [editor, monaco, enabled, relativePath]);

  // ── 3) HoverProvider（Vue 模板/脚本与 TS/TSX 即时签名提示卡片） ──
  useEffect(() => {
    if (!enabled || !editor || !monaco || !repositoryPath) return;
    const languageId = editor.getModel()?.getLanguageId() ?? "typescript";
    const languageIds = Array.from(new Set([languageId, "vue", "typescript", "javascript"]));

    const disposable = monaco.languages.registerHoverProvider(languageIds, {
      provideHover: async (model, position) => {
        const currentUri = editor.getModel()?.uri;
        if (!currentUri || model.uri.toString() !== currentUri.toString()) return null;
        const analysis = analysisRef.current ?? analyzeFrontendSource(model.getValue(), relativePath);
        const { lineNumber, column } = position;

        // A) Vue `<template>` 组件标签 Hover → 展示路径、Props、Emits
        for (const tag of analysis.templateTags) {
          if (!tag.isComponent || !isPositionInRange(lineNumber, column, tag.range)) continue;
          const info = await resolveFrontendComponentInfo(
            repositoryPath,
            relativePath,
            analysis,
            tag.tagName,
          );
          if (!info) return null;
          const lines: string[] = [`**组件** \`<${tag.pascalName}>\``, `\`${info.path}\``];
          if (info.props.length > 0) {
            lines.push(
              `**Props**: ${info.props
                .slice(0, 10)
                .map((p) => `\`${p.name}\``)
                .join(" · ")}`,
            );
          }
          if (info.emits.length > 0) {
            lines.push(
              `**Emits**: ${info.emits
                .slice(0, 10)
                .map((e) => `\`@${e.name}\``)
                .join(" · ")}`,
            );
          }
          return {
            range: tag.range,
            contents: [{ value: lines.join("\n\n") }],
          };
        }

        // B) Vue `<template>` 表达式 / class / 本地声明 Hover
        const hitRef = analysis.identifierRefs.find((r) =>
          isPositionInRange(lineNumber, column, r.range),
        );
        if (hitRef) {
          if (hitRef.context === "template-class") {
            const styleDecl = analysis.declarations.find(
              (d) => d.kind === "style-class" && d.name === hitRef.name,
            );
            if (styleDecl) {
              return {
                range: hitRef.range,
                contents: [
                  {
                    value: `**样式类** \`.${styleDecl.name}\`（第 ${styleDecl.lineNumber} 行）\n\n\`\`\`css\n${styleDecl.signature}\n\`\`\``,
                  },
                ],
              };
            }
          }

          const localDecl = analysis.declarationByName.get(hitRef.name);
          if (localDecl && (analysis.fileKind === "vue" || hitRef.context === "template-expr")) {
            return {
              range: hitRef.range,
              contents: [
                {
                  value: `**${declKindLabel(localDecl.kind)}** \`${localDecl.name}\`（第 ${localDecl.lineNumber} 行）\n\n\`\`\`ts\n${localDecl.signature}\n\`\`\``,
                },
              ],
            };
          }

          const imp = analysis.importByLocalName.get(hitRef.name);
          if (imp && analysis.fileKind === "vue") {
            return {
              range: hitRef.range,
              contents: [
                {
                  value: `**导入符号** \`${imp.localName}\`\n\n来自 \`${imp.specifier}\`（⌘/Ctrl+点击直达定义）`,
                },
              ],
            };
          }
        }

        return null;
      },
    });

    return () => disposable.dispose();
  }, [editor, monaco, enabled, repositoryPath, relativePath]);

  // ── 4) CompletionItemProvider（Import 路径补全 + Vue 模板/脚本智能补全） ──
  useEffect(() => {
    if (!enabled || !editor || !monaco || !repositoryPath) return;
    const languageId = editor.getModel()?.getLanguageId() ?? "typescript";
    const languageIds = Array.from(new Set([languageId, "vue", "typescript", "javascript"]));

    const disposable = monaco.languages.registerCompletionItemProvider(languageIds, {
      triggerCharacters: [".", "/", '"', "'", "<", ":", "@", "-"],
      provideCompletionItems: async (model, position) => {
        const currentUri = editor.getModel()?.uri;
        if (!currentUri || model.uri.toString() !== currentUri.toString()) {
          return { suggestions: [] };
        }
        const lineText = model.getLineContent(position.lineNumber);
        const beforeCursor = lineText.slice(0, position.column - 1);
        const wordInfo = model.getWordUntilPosition(position);
        const replaceRange: Monaco.IRange = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: wordInfo.startColumn,
          endColumn: wordInfo.endColumn,
        };

        // 4a) Import / @import 路径补全
        const importPathMatch = beforeCursor.match(
          /(?:\bfrom\s*|import\s*\(\s*|require\s*\(\s*|@(?:import|use|forward)\s+(?:url\(\s*)?)["']((?:\.\.?|[@~#])\/[^"']*)$/,
        );
        if (importPathMatch?.[1]) {
          const partial = importPathMatch[1];
          const entries = await listFrontendImportCompletions(
            repositoryPath,
            relativePath,
            partial,
          );
          const lastSlashOffset = partial.lastIndexOf("/");
          const segmentStartCol = position.column - (partial.length - lastSlashOffset - 1);
          const pathRange: Monaco.IRange = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: Math.max(1, segmentStartCol),
            endColumn: position.column,
          };
          return {
            suggestions: entries.map((entry) => ({
              label: entry.label,
              kind: entry.isFile
                ? monaco.languages.CompletionItemKind.File
                : monaco.languages.CompletionItemKind.Folder,
              insertText: entry.insertText,
              detail: entry.isFile ? "文件" : "目录",
              range: pathRange,
            })),
          };
        }

        const analysis = analysisRef.current ?? analyzeFrontendSource(model.getValue(), relativePath);
        if (analysis.fileKind !== "vue") {
          return { suggestions: [] };
        }

        const offset = model.getOffsetAt(position);
        const inTemplate = analysis.sfcBlocks.some(
          (b) =>
            b.tag === "template" &&
            offset >= b.openTagEndOffset &&
            offset <= b.closeTagStartOffset,
        );
        const inScript = analysis.sfcBlocks.some(
          (b) =>
            b.tag === "script" &&
            offset >= b.openTagEndOffset &&
            offset <= b.closeTagStartOffset,
        );

        const suggestions: Monaco.languages.CompletionItem[] = [];

        if (inTemplate) {
          if (/<[A-Za-z0-9_-]*$/.test(beforeCursor)) {
            for (const imp of analysis.importByLocalName.values()) {
              if (!/^[A-Z]/.test(imp.localName)) continue;
              const kebab = toKebabCase(imp.localName);
              suggestions.push({
                label: imp.localName,
                kind: monaco.languages.CompletionItemKind.Class,
                insertText: `${imp.localName} $1 />`,
                insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                detail: `组件 · ${imp.specifier}`,
                range: replaceRange,
              });
              if (kebab !== imp.localName.toLowerCase()) {
                suggestions.push({
                  label: kebab,
                  kind: monaco.languages.CompletionItemKind.Class,
                  insertText: `${kebab} $1 />`,
                  insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                  detail: `组件 (${imp.localName}) · ${imp.specifier}`,
                  range: replaceRange,
                });
              }
            }
            return { suggestions };
          }

          const insideMustache = /\{\{[^}]*$/.test(beforeCursor);
          const insideAttrValue = /(?:v-[\w:-]+|[@:][\w.:-]+)\s*=\s*["'][^"']*$/.test(beforeCursor);
          if (insideMustache || insideAttrValue) {
            const seen = new Set<string>();
            for (const decl of analysis.declarations) {
              if (decl.kind === "style-class" || decl.kind === "emit" || seen.has(decl.name)) continue;
              seen.add(decl.name);
              suggestions.push({
                label: decl.name,
                kind:
                  decl.kind === "function" || decl.kind === "method"
                    ? monaco.languages.CompletionItemKind.Function
                    : monaco.languages.CompletionItemKind.Variable,
                insertText: decl.name,
                detail: `${declKindLabel(decl.kind)} · L${decl.lineNumber}`,
                documentation: decl.signature,
                range: replaceRange,
              });
            }
            for (const imp of analysis.importByLocalName.values()) {
              if (seen.has(imp.localName)) continue;
              seen.add(imp.localName);
              suggestions.push({
                label: imp.localName,
                kind: monaco.languages.CompletionItemKind.Reference,
                insertText: imp.localName,
                detail: `导入 · ${imp.specifier}`,
                range: replaceRange,
              });
            }
            return { suggestions };
          }

          const openTagMatch = beforeCursor.match(/<([A-Za-z][\w.-]*)\s+[^>]*$/);
          if (openTagMatch?.[1]) {
            const tagName = openTagMatch[1];
            if (/^[A-Z]/.test(tagName) || tagName.includes("-")) {
              const info = await resolveFrontendComponentInfo(
                repositoryPath,
                relativePath,
                analysis,
                tagName,
              );
              if (info) {
                for (const p of info.props) {
                  suggestions.push({
                    label: `:${toKebabCase(p.name)}`,
                    kind: monaco.languages.CompletionItemKind.Property,
                    insertText: `:${toKebabCase(p.name)}="$1"`,
                    insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                    detail: `Prop · ${p.signature}`,
                    range: replaceRange,
                  });
                }
                for (const e of info.emits) {
                  suggestions.push({
                    label: `@${e.name}`,
                    kind: monaco.languages.CompletionItemKind.Event,
                    insertText: `@${e.name}="$1"`,
                    insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                    detail: `Emit · ${e.signature}`,
                    range: replaceRange,
                  });
                }
              }
            }
            for (const dir of VUE_DIRECTIVE_COMPLETIONS) {
              suggestions.push({
                label: dir.label,
                kind: monaco.languages.CompletionItemKind.Keyword,
                insertText: dir.insertText,
                insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                detail: dir.detail,
                range: replaceRange,
              });
            }
          }
          return { suggestions };
        }

        if (inScript) {
          const seen = new Set<string>();
          for (const api of VUE_SCRIPT_API_COMPLETIONS) {
            seen.add(api.label);
            suggestions.push({
              label: api.label,
              kind: monaco.languages.CompletionItemKind.Function,
              insertText: api.insertText,
              insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
              detail: api.detail,
              range: replaceRange,
            });
          }
          for (const decl of analysis.declarations) {
            if (decl.kind === "style-class" || seen.has(decl.name)) continue;
            seen.add(decl.name);
            suggestions.push({
              label: decl.name,
              kind:
                decl.kind === "function" || decl.kind === "method" || decl.kind === "hook"
                  ? monaco.languages.CompletionItemKind.Function
                  : monaco.languages.CompletionItemKind.Variable,
              insertText: decl.name,
              detail: `${declKindLabel(decl.kind)} · L${decl.lineNumber}`,
              range: replaceRange,
            });
          }
          for (const imp of analysis.importByLocalName.values()) {
            if (seen.has(imp.localName)) continue;
            seen.add(imp.localName);
            suggestions.push({
              label: imp.localName,
              kind: monaco.languages.CompletionItemKind.Module,
              insertText: imp.localName,
              detail: `导入 · ${imp.specifier}`,
              range: replaceRange,
            });
          }
          return { suggestions };
        }

        return { suggestions };
      },
    });

    return () => disposable.dispose();
  }, [editor, monaco, enabled, repositoryPath, relativePath]);

  // ── 5) 注册 Monaco EditorOpener（桥接 TS worker 原生 Go-to-Definition 到多文件 Tab） ──
  useEffect(() => {
    if (!enabled || !editor || !monaco || !repositoryPath) return;
    const registerOpener = (
      monaco.editor as unknown as {
        registerEditorOpener?: (opener: {
          openCodeEditor: (
            source: MonacoEditorNamespace.ICodeEditor,
            resource: Monaco.Uri,
            selectionOrPosition?: Monaco.IRange | Monaco.IPosition,
          ) => boolean | Promise<boolean>;
        }) => Monaco.IDisposable;
      }
    ).registerEditorOpener;
    if (typeof registerOpener !== "function") return;

    const disposable = registerOpener({
      openCodeEditor: (source, resource, selectionOrPosition) => {
        if (source !== editor) return false;
        const targetRel = parseRepositoryRelativePathFromMonacoUri(
          resource.toString(),
          repositoryPath,
        );
        if (!targetRel) return false;
        const line =
          selectionOrPosition && "startLineNumber" in selectionOrPosition
            ? selectionOrPosition.startLineNumber
            : selectionOrPosition && "lineNumber" in selectionOrPosition
              ? selectionOrPosition.lineNumber
              : 1;
        const column =
          selectionOrPosition && "startColumn" in selectionOrPosition
            ? selectionOrPosition.startColumn
            : selectionOrPosition && "column" in selectionOrPosition
              ? selectionOrPosition.column
              : 1;
        jumpToTarget(
          {
            path: targetRel,
            line,
            title: targetRel.split("/").pop() ?? targetRel,
            detail: "",
            kind: "definition",
          },
          { column },
        );
        return true;
      },
    });

    return () => disposable.dispose();
  }, [editor, monaco, enabled, repositoryPath, jumpToTarget]);

  // ── 6) 装订线点击、Cmd/Ctrl+Click、F12/Shift+F12、⌘F12/⌘O 与历史前进后退 ──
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
      targets: CodeNavigationTarget[],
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

    const runNavigationAt = async (
      lineNumber: number,
      column: number,
      preferImplementation: boolean,
    ) => {
      if (navInFlightRef.current) return;
      const model = editor.getModel();
      if (!model) return;
      navInFlightRef.current = true;
      try {
        const lineContent = model.getLineContent(lineNumber);
        const analysis = analysisRef.current ?? analyzeFrontendSource(model.getValue(), relativePath);
        const resolved = await resolveFrontendNavigationAtPosition({
          repositoryPath,
          fromRelativePath: relativePath,
          analysis,
          lineNumber,
          column,
          preferImplementation,
        });
        if (resolved && resolved.targets.length > 0) {
          presentTargets(resolved.headerTitle, resolved.targets, lineNumber, column);
          return;
        }

        // 兜底：仅对 PascalCase 类型名触发仓库搜索 / AI 兜底
        const ident = extractIdentifierAtColumn(lineContent, column);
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
            jumpToTarget({
              path: fallbackPath,
              line: 1,
              title: word,
              detail: "",
              kind: "file",
            });
          }
        }
      } finally {
        navInFlightRef.current = false;
      }
    };

    const runFindUsagesAt = async (lineNumber: number, column: number) => {
      if (navInFlightRef.current) return;
      const model = editor.getModel();
      if (!model) return;
      const lineContent = model.getLineContent(lineNumber);
      const ident = extractIdentifierAtColumn(lineContent, column);
      const word = ident?.word ?? "";
      if (!word) return;

      navInFlightRef.current = true;
      try {
        const analysis = analysisRef.current ?? analyzeFrontendSource(model.getValue(), relativePath);
        const decl = analysis.declarationByName.get(word);
        const usages = await findFrontendSymbolUsages(repositoryPath, relativePath, word, {
          excludeLine: decl?.lineNumber,
          includeKebabTag: decl?.kind === "component" || /^[A-Z]/.test(word),
        });
        presentTargets(`${word} 引用`, usages, lineNumber, column);
      } finally {
        navInFlightRef.current = false;
      }
    };

    const mouseDownSub = editor.onMouseDown((event) => {
      if (!event.event.leftButton) return;
      const model = editor.getModel();
      if (!model) return;

      // A) 左侧装订线图标点击
      if (event.target.type === glyphMarginType) {
        const lineNumber = event.target.position?.lineNumber;
        if (!lineNumber) return;
        const entry = gutterActionsRef.current.get(lineNumber);
        if (!entry) return;

        event.event.preventDefault();
        event.event.stopPropagation();

        if (navInFlightRef.current) return;
        navInFlightRef.current = true;
        const analysis = analysisRef.current ?? analyzeFrontendSource(model.getValue(), relativePath);

        void (async () => {
          try {
            if (entry.kind === "interface-or-abstract" && entry.decl) {
              const impls = await findFrontendImplementations(
                repositoryPath,
                relativePath,
                entry.decl.name,
              );
              if (impls.length > 0) {
                presentTargets(`${entry.decl.name} 实现`, impls, lineNumber, 1);
              } else {
                const usages = await findFrontendSymbolUsages(
                  repositoryPath,
                  relativePath,
                  entry.decl.name,
                  { excludeLine: entry.decl.lineNumber },
                );
                presentTargets(`${entry.decl.name} 引用`, usages, lineNumber, 1);
              }
            } else if (entry.kind === "impl-or-subclass" && entry.decl) {
              const supers = await findFrontendSuperDeclarations(
                repositoryPath,
                relativePath,
                analysis,
                entry.decl,
              );
              presentTargets(`${entry.decl.name} 接口 / 父类`, supers, lineNumber, 1);
            } else if (entry.kind === "component-usages" && entry.componentName) {
              const usages = await findFrontendSymbolUsages(
                repositoryPath,
                relativePath,
                entry.componentName,
                { includeKebabTag: true },
              );
              presentTargets(`${entry.componentName} 组件引用`, usages, lineNumber, 1);
            }
          } finally {
            navInFlightRef.current = false;
          }
        })();
        return;
      }

      // B) Cmd/Ctrl+Click（含 Cmd/Ctrl+Alt+Click 直达实现）
      if (!isNavModifierPressed(event.event)) return;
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

    const disposables: Monaco.IDisposable[] = [
      mouseDownSub,
      editor.addAction({
        id: "wise.frontend.gotoDefinition",
        label: "转到定义 (Wise)",
        keybindings: [monaco.KeyCode.F12],
        run: () => {
          const pos = editor.getPosition();
          if (pos) void runNavigationAt(pos.lineNumber, pos.column, false);
        },
      }),
      editor.addAction({
        id: "wise.frontend.findReferences",
        label: "查找所有引用 (Wise)",
        keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12],
        run: () => {
          const pos = editor.getPosition();
          if (pos) void runFindUsagesAt(pos.lineNumber, pos.column);
        },
      }),
      editor.addAction({
        id: "wise.frontend.fileStructure",
        label: "文件结构大纲 (Wise)",
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.F12],
        run: () => openQuickPopup("structure"),
      }),
      editor.addAction({
        id: "wise.frontend.gotoFile",
        label: "转到组件 / 模块文件 (Wise)",
        keybindings: [
          isMacPlatform()
            ? monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyO
            : monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyN,
        ],
        run: () => openQuickPopup("go-to-file"),
      }),
      editor.addAction({
        id: "wise.frontend.navigateBack",
        label: "返回上一个跳转位置",
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.BracketLeft,
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow,
          monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow,
          monaco.KeyMod.WinCtrl | monaco.KeyCode.Minus,
        ],
        run: () => navigateBack(),
      }),
      editor.addAction({
        id: "wise.frontend.navigateForward",
        label: "前进到下一个跳转位置",
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.BracketRight,
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.RightArrow,
          monaco.KeyMod.Alt | monaco.KeyCode.RightArrow,
          monaco.KeyMod.WinCtrl | monaco.KeyMod.Shift | monaco.KeyCode.Minus,
        ],
        run: () => navigateForward(),
      }),
    ];

    const domNode = editor.getDomNode();
    const handleAuxMouseUp = (e: MouseEvent) => {
      if (e.button === 3) {
        e.preventDefault();
        navigateBack();
      } else if (e.button === 4) {
        e.preventDefault();
        navigateForward();
      }
    };
    domNode?.addEventListener("mouseup", handleAuxMouseUp);

    return () => {
      for (const d of disposables) d.dispose();
      domNode?.removeEventListener("mouseup", handleAuxMouseUp);
    };
  }, [
    editor,
    monaco,
    enabled,
    repositoryPath,
    relativePath,
    jumpToTarget,
    navigateBack,
    navigateForward,
    openQuickPopup,
  ]);

  return {
    pickerState,
    handlePickerSelect,
    closePicker,
    quickPopupMode,
    openQuickPopup,
    closeQuickPopup,
    analysis: analysisState,
    enclosingBlock: enclosing.block,
    enclosingDecl: enclosing.decl,
    currentLine,
    jumpToLocalLine,
    jumpToRemoteFile,
    navigateBack,
    navigateForward,
  };
}
