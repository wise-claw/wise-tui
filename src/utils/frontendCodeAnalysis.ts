import type { IRange } from "monaco-editor";

export type FrontendFileKind = "vue" | "tsx" | "ts" | "jsx" | "js";

export type FrontendDeclarationKind =
  | "component"
  | "hook"
  | "function"
  | "interface"
  | "type"
  | "class"
  | "abstract-class"
  | "enum"
  | "method"
  | "variable"
  | "ref"
  | "computed"
  | "prop"
  | "emit"
  | "style-class";

export type FrontendHighlightKind =
  | "interface-decl"
  | "type-decl"
  | "class-decl"
  | "enum-decl"
  | "type-ref"
  | "component-tag"
  | "hook-decl"
  | "hook-call"
  | "function-decl"
  | "function-call"
  | "method-call"
  | "parameter"
  | "decorator"
  | "vue-directive"
  | "vue-macro"
  | "namespace-ref";

export interface VueSfcBlock {
  tag: "template" | "script" | "style";
  lang: string;
  isSetup: boolean;
  isScoped: boolean;
  openTagEndOffset: number;
  closeTagStartOffset: number;
  startLine: number;
  endLine: number;
  content: string;
}

export interface FrontendImportBinding {
  localName: string;
  importedName: string;
  specifier: string;
  isDefault: boolean;
  isNamespace: boolean;
  isTypeOnly: boolean;
  range: IRange;
  specifierRange: IRange;
  lineNumber: number;
}

export interface FrontendImportEntry {
  kind: "import" | "export-from" | "dynamic-import" | "require" | "style-import";
  specifier: string;
  specifierRange: IRange;
  isExportAll: boolean;
  bindings: FrontendImportBinding[];
  lineNumber: number;
}

export interface FrontendDeclaration {
  name: string;
  kind: FrontendDeclarationKind;
  nameRange: IRange;
  lineNumber: number;
  isExported: boolean;
  isDefaultExport: boolean;
  containerName?: string;
  extendsTypes: string[];
  implementsTypes: string[];
  /** 如 `const userStore = useUserStore()` 中的 `useUserStore`，用于推导成员调用目标。 */
  initializerCallName?: string;
  /** 如 `const formRef = ref<InstanceType<typeof UserForm>>()` 中的 `UserForm`。 */
  typeAnnotationName?: string;
  /** 简洁的声明行预览（用于 Hover / Picker）。 */
  signature: string;
}

export interface FrontendMemberAccess {
  receiverName: string;
  memberName: string;
  receiverRange: IRange;
  memberRange: IRange;
  isCall: boolean;
}

export interface FrontendCallReference {
  name: string;
  range: IRange;
  isHook: boolean;
}

export interface FrontendTemplateTagRef {
  tagName: string;
  pascalName: string;
  isComponent: boolean;
  isClosing: boolean;
  range: IRange;
}

export interface FrontendTemplateAttrRef {
  ownerTagName: string;
  ownerPascalName: string;
  ownerIsComponent: boolean;
  kind: "prop" | "event" | "directive" | "class";
  rawName: string;
  normalizedName: string;
  attrRange: IRange;
}

export interface FrontendIdentifierRef {
  name: string;
  range: IRange;
  context: "script" | "template-expr" | "template-class" | "jsx-tag" | "jsx-prop" | "type";
  ownerTagName?: string;
}

export interface FrontendHighlightToken {
  kind: FrontendHighlightKind;
  range: IRange;
}

export interface FrontendFileAnalysis {
  fileKind: FrontendFileKind;
  sfcBlocks: VueSfcBlock[];
  imports: FrontendImportEntry[];
  importByLocalName: Map<string, FrontendImportBinding>;
  declarations: FrontendDeclaration[];
  declarationByName: Map<string, FrontendDeclaration>;
  /** 导出对象成员（如 `UserApi.getUserPage`）或类成员。 */
  membersByContainer: Map<string, FrontendDeclaration[]>;
  memberAccesses: FrontendMemberAccess[];
  calls: FrontendCallReference[];
  templateTags: FrontendTemplateTagRef[];
  templateAttrs: FrontendTemplateAttrRef[];
  identifierRefs: FrontendIdentifierRef[];
  /** Vue `defineProps<Props>()` 引用的外部/内部类型名。 */
  vuePropsTypeName: string | null;
  /** Vue `defineEmits<Emits>()` 引用的外部/内部类型名。 */
  vueEmitsTypeName: string | null;
  /** Vue `<script>` 首行（用于跳转默认组件入口定位）。 */
  scriptStartLine: number | null;
  highlights: FrontendHighlightToken[];
}

const FRONTEND_EXT_MAP: Record<string, FrontendFileKind> = {
  vue: "vue",
  tsx: "tsx",
  ts: "ts",
  mts: "ts",
  cts: "ts",
  jsx: "jsx",
  js: "js",
  mjs: "js",
  cjs: "js",
};

const JS_TS_KEYWORDS = new Set([
  "abstract",
  "any",
  "as",
  "asserts",
  "async",
  "await",
  "bigint",
  "boolean",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "constructor",
  "continue",
  "debugger",
  "declare",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "get",
  "if",
  "implements",
  "import",
  "in",
  "infer",
  "instanceof",
  "interface",
  "is",
  "keyof",
  "let",
  "module",
  "namespace",
  "never",
  "new",
  "null",
  "number",
  "object",
  "of",
  "override",
  "package",
  "private",
  "protected",
  "public",
  "readonly",
  "require",
  "return",
  "satisfies",
  "set",
  "static",
  "string",
  "super",
  "switch",
  "symbol",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "unique",
  "unknown",
  "using",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const BUILTIN_TYPE_NAMES = new Set([
  "Array",
  "ReadonlyArray",
  "Record",
  "Partial",
  "Required",
  "Readonly",
  "Pick",
  "Omit",
  "Exclude",
  "Extract",
  "NonNullable",
  "ReturnType",
  "Parameters",
  "InstanceType",
  "Awaited",
  "Promise",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Date",
  "RegExp",
  "Error",
  "Function",
  "Object",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "BigInt",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLInputElement",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "Node",
  "Element",
  "Window",
  "Document",
  "JSX",
  "ReactNode",
  "ReactElement",
  "CSSProperties",
  "Ref",
  "ComputedRef",
  "PropType",
  "DefineComponent",
  "ComponentPublicInstance",
]);

const VUE_MACROS = new Set([
  "defineProps",
  "defineEmits",
  "defineExpose",
  "defineModel",
  "defineOptions",
  "defineSlots",
  "withDefaults",
  "defineComponent",
  "defineAsyncComponent",
  "defineStore",
]);

const VUE_REACTIVITY_REFS = new Set([
  "ref",
  "shallowRef",
  "reactive",
  "shallowReactive",
  "toRef",
  "toRefs",
  "customRef",
  "defineModel",
]);

const VUE_BUILTIN_TAGS = new Set([
  "template",
  "slot",
  "component",
  "transition",
  "transition-group",
  "keep-alive",
  "teleport",
  "suspense",
]);

const HTML_NATIVE_TAGS = new Set([
  "a", "abbr", "address", "area", "article", "aside", "audio", "b", "base", "bdi", "bdo",
  "blockquote", "body", "br", "button", "canvas", "caption", "cite", "code", "col", "colgroup",
  "data", "datalist", "dd", "del", "details", "dfn", "dialog", "div", "dl", "dt", "em", "embed",
  "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
  "head", "header", "hgroup", "hr", "html", "i", "iframe", "img", "input", "ins", "kbd", "label",
  "legend", "li", "link", "main", "map", "mark", "menu", "meta", "meter", "nav", "noscript",
  "object", "ol", "optgroup", "option", "output", "p", "param", "picture", "pre", "progress",
  "q", "rp", "rt", "ruby", "s", "samp", "script", "search", "section", "select", "slot", "small",
  "source", "span", "strong", "style", "sub", "summary", "sup", "svg", "path", "g", "circle",
  "rect", "line", "polyline", "polygon", "defs", "use", "table", "tbody", "td", "template",
  "textarea", "tfoot", "th", "thead", "time", "title", "tr", "track", "u", "ul", "var", "video",
  "wbr",
]);

export function getFrontendFileKind(relativePath: string | null | undefined): FrontendFileKind | null {
  if (!relativePath) return null;
  const fileName = relativePath.split(/[\\/]/).pop() ?? "";
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return FRONTEND_EXT_MAP[ext] ?? null;
}

export function isFrontendSupportedPath(relativePath: string | null | undefined): boolean {
  return getFrontendFileKind(relativePath) !== null;
}

export function isVueFilePath(relativePath: string | null | undefined): boolean {
  return getFrontendFileKind(relativePath) === "vue";
}

export function toCamelCase(input: string): string {
  return input.replace(/-([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

export function toPascalCase(input: string): string {
  const camel = toCamelCase(input);
  return camel ? `${camel[0]!.toUpperCase()}${camel.slice(1)}` : "";
}

export function toKebabCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

export function isPositionInRange(
  lineNumber: number,
  column: number,
  range: IRange,
): boolean {
  if (lineNumber < range.startLineNumber || lineNumber > range.endLineNumber) return false;
  if (lineNumber === range.startLineNumber && column < range.startColumn) return false;
  if (lineNumber === range.endLineNumber && column > range.endColumn) return false;
  return true;
}

interface LineIndex {
  lineStarts: number[];
  lines: string[];
  rangeFromOffsets(start: number, end: number): IRange;
  lineNumberAt(offset: number): number;
  lineContent(lineNumber: number): string;
}

function buildLineIndex(text: string): LineIndex {
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lineStarts.push(i + 1);
    }
  }
  const lines = text.split(/\r?\n/);

  const posAt = (offset: number): { lineNumber: number; column: number } => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= clamped) lo = mid;
      else hi = mid - 1;
    }
    return {
      lineNumber: lo + 1,
      column: clamped - lineStarts[lo]! + 1,
    };
  };

  return {
    lineStarts,
    lines,
    rangeFromOffsets(start: number, end: number): IRange {
      const s = posAt(start);
      const e = posAt(end);
      return {
        startLineNumber: s.lineNumber,
        startColumn: s.column,
        endLineNumber: e.lineNumber,
        endColumn: e.column,
      };
    },
    lineNumberAt(offset: number): number {
      return posAt(offset).lineNumber;
    },
    lineContent(lineNumber: number): string {
      return lines[lineNumber - 1] ?? "";
    },
  };
}

/** 提取 `.vue` SFC 顶层 `<template>`、`<script>`、`<style>` 块（支持嵌套 `<template>`）。 */
export function parseVueSfcBlocks(source: string, lineIndex?: LineIndex): VueSfcBlock[] {
  const idx = lineIndex ?? buildLineIndex(source);
  const blocks: VueSfcBlock[] = [];
  let pos = 0;
  const len = source.length;

  while (pos < len) {
    // 跳过 HTML 注释
    if (source.startsWith("<!--", pos)) {
      const endComment = source.indexOf("-->", pos + 4);
      pos = endComment >= 0 ? endComment + 3 : len;
      continue;
    }

    const match = source.slice(pos).match(/^<(template|script|style)(?=[\s/>])([^>]*)>/i);
    if (!match) {
      const nextLt = source.indexOf("<", pos + 1);
      pos = nextLt >= 0 ? nextLt : len;
      continue;
    }

    const tag = match[1]!.toLowerCase() as "template" | "script" | "style";
    const attrs = match[2] ?? "";
    const openEnd = pos + match[0].length;
    if (match[0].endsWith("/>")) {
      pos = openEnd;
      continue;
    }

    const langMatch = attrs.match(/\blang\s*=\s*["']([^"']+)["']/i);
    const lang = (langMatch?.[1] ?? (tag === "script" ? "js" : tag === "style" ? "css" : "html")).toLowerCase();
    const isSetup = /\bsetup\b/i.test(attrs);
    const isScoped = /\bscoped\b/i.test(attrs);

    let closeStart = -1;
    let nextPos = len;

    if (tag === "template") {
      // `<template>` 内可能包含嵌套的 `<template #header>`，按深度匹配
      let depth = 1;
      let cursor = openEnd;
      const tagRe = /<!--[\s\S]*?-->|<\/?template(?=[\s/>])[^>]*>/gi;
      tagRe.lastIndex = cursor;
      let m: RegExpExecArray | null;
      while ((m = tagRe.exec(source)) !== null) {
        const token = m[0];
        if (token.startsWith("<!--")) continue;
        if (/^<\/template/i.test(token)) {
          depth -= 1;
          if (depth === 0) {
            closeStart = m.index;
            nextPos = m.index + token.length;
            break;
          }
        } else if (!token.endsWith("/>")) {
          depth += 1;
        }
      }
    } else {
      const closeRe = new RegExp(`<\\/${tag}\\s*>`, "gi");
      closeRe.lastIndex = openEnd;
      const closeMatch = closeRe.exec(source);
      if (closeMatch) {
        closeStart = closeMatch.index;
        nextPos = closeMatch.index + closeMatch[0].length;
      }
    }

    if (closeStart < 0) {
      closeStart = len;
      nextPos = len;
    }

    blocks.push({
      tag,
      lang,
      isSetup,
      isScoped,
      openTagEndOffset: openEnd,
      closeTagStartOffset: closeStart,
      startLine: idx.lineNumberAt(openEnd),
      endLine: idx.lineNumberAt(closeStart),
      content: source.slice(openEnd, closeStart),
    });
    pos = nextPos;
  }

  return blocks;
}

interface JsToken {
  type: "word" | "string" | "number" | "punct" | "decorator";
  value: string;
  start: number;
  end: number;
}

/** 轻量 JS/TS 词法器：跳过注释与字符串内部，正确处理模板字符串 `${...}` 插值与正则字面量。 */
function tokenizeJsTs(source: string, baseOffset: number): JsToken[] {
  const tokens: JsToken[] = [];
  const len = source.length;
  let i = 0;

  const isIdentStart = (c: number) =>
    (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  const isIdentPart = (c: number) => isIdentStart(c) || (c >= 48 && c <= 57);

  const canStartRegex = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.type === "punct") {
      return !["]", ")", "}", "++", "--"].includes(prev.value);
    }
    if (prev.type === "word") {
      return [
        "return", "case", "throw", "typeof", "void", "delete", "in", "instanceof", "of", "new",
        "else", "do", "yield", "await",
      ].includes(prev.value);
    }
    return false;
  };

  while (i < len) {
    const ch = source.charCodeAt(i);
    // whitespace
    if (ch <= 32) {
      i++;
      continue;
    }

    // line comment
    if (ch === 47 && source.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < len && source.charCodeAt(i) !== 10) i++;
      continue;
    }

    // block comment
    if (ch === 47 && source.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < len && !(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)) i++;
      i = Math.min(len, i + 2);
      continue;
    }

    // regex literal
    if (ch === 47 && canStartRegex()) {
      let j = i + 1;
      let inClass = false;
      let valid = false;
      while (j < len) {
        const rc = source.charCodeAt(j);
        if (rc === 10 || rc === 13) break;
        if (rc === 92) {
          j += 2;
          continue;
        }
        if (rc === 91) inClass = true;
        else if (rc === 93) inClass = false;
        else if (rc === 47 && !inClass) {
          j++;
          while (j < len && isIdentPart(source.charCodeAt(j))) j++;
          valid = true;
          break;
        }
        j++;
      }
      if (valid) {
        tokens.push({
          type: "string",
          value: source.slice(i, j),
          start: baseOffset + i,
          end: baseOffset + j,
        });
        i = j;
        continue;
      }
    }

    // single / double string
    if (ch === 34 || ch === 39) {
      const quote = ch;
      const start = i;
      i++;
      while (i < len) {
        const sc = source.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === quote || sc === 10) {
          if (sc === quote) i++;
          break;
        }
        i++;
      }
      tokens.push({
        type: "string",
        value: source.slice(start, i),
        start: baseOffset + start,
        end: baseOffset + i,
      });
      continue;
    }

    // template literal (extract ${ ... } expressions by pushing inner tokens)
    if (ch === 96) {
      const start = i;
      i++;
      let chunkStart = start;
      while (i < len) {
        const tc = source.charCodeAt(i);
        if (tc === 92) {
          i += 2;
          continue;
        }
        if (tc === 36 && source.charCodeAt(i + 1) === 123) {
          // `${`
          i += 2;
          const exprStart = i;
          let braceDepth = 1;
          while (i < len && braceDepth > 0) {
            const ec = source.charCodeAt(i);
            if (ec === 34 || ec === 39 || ec === 96) {
              const q = ec;
              i++;
              while (i < len && source.charCodeAt(i) !== q) {
                if (source.charCodeAt(i) === 92) i++;
                i++;
              }
              i++;
              continue;
            }
            if (ec === 123) braceDepth++;
            else if (ec === 125) braceDepth--;
            if (braceDepth > 0) i++;
          }
          const inner = tokenizeJsTs(source.slice(exprStart, i), baseOffset + exprStart);
          tokens.push(...inner);
          if (i < len) i++; // consume `}`
          chunkStart = i;
          continue;
        }
        if (tc === 96) {
          i++;
          break;
        }
        i++;
      }
      if (chunkStart === start) {
        tokens.push({
          type: "string",
          value: source.slice(start, i),
          start: baseOffset + start,
          end: baseOffset + i,
        });
      }
      continue;
    }

    // decorator @Ident
    if (ch === 64 && i + 1 < len && isIdentStart(source.charCodeAt(i + 1))) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      tokens.push({
        type: "decorator",
        value: source.slice(start, i),
        start: baseOffset + start,
        end: baseOffset + i,
      });
      continue;
    }

    // identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source.charCodeAt(i))) i++;
      tokens.push({
        type: "word",
        value: source.slice(start, i),
        start: baseOffset + start,
        end: baseOffset + i,
      });
      continue;
    }

    // number
    if (ch >= 48 && ch <= 57) {
      const start = i;
      i++;
      while (i < len && /[0-9a-fA-FxXoObB._eE]/.test(source[i]!)) i++;
      tokens.push({
        type: "number",
        value: source.slice(start, i),
        start: baseOffset + start,
        end: baseOffset + i,
      });
      continue;
    }

    // multi-char punctuators
    const two = source.slice(i, i + 2);
    if (two === "=>" || two === "?." || two === "::" || two === "++" || two === "--" || two === "</" || two === "/>") {
      tokens.push({
        type: "punct",
        value: two,
        start: baseOffset + i,
        end: baseOffset + i + 2,
      });
      i += 2;
      continue;
    }

    tokens.push({
      type: "punct",
      value: source[i]!,
      start: baseOffset + i,
      end: baseOffset + i + 1,
    });
    i++;
  }

  return tokens;
}

function unquoteString(token: JsToken): { value: string; innerStart: number; innerEnd: number } | null {
  if (token.type !== "string" || token.value.length < 2) return null;
  const first = token.value[0];
  const last = token.value[token.value.length - 1];
  if ((first === "'" || first === '"') && last === first) {
    return {
      value: token.value.slice(1, -1),
      innerStart: token.start + 1,
      innerEnd: token.end - 1,
    };
  }
  return null;
}

function isPascalIdent(name: string): boolean {
  return /^[A-Z][A-Za-z0-9_$]*$/.test(name) && name.length >= 2 && !/^[A-Z0-9_]+$/.test(name);
}

function isHookName(name: string): boolean {
  return /^use[A-Z][A-Za-z0-9_$]*$/.test(name);
}

function findMatchingToken(
  tokens: JsToken[],
  openIndex: number,
  openVal: string,
  closeVal: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    const v = tokens[i]!.value;
    if (v === openVal) depth++;
    else if (v === closeVal) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 扫描脚本块（TS/TSX/JS/JSX 或 Vue `<script>`）的 imports、declarations、calls、JSX 与语义高亮。 */
function analyzeScriptSection(args: {
  source: string;
  baseOffset: number;
  lineIndex: LineIndex;
  isJsx: boolean;
  isVueScript: boolean;
  isVueSetup: boolean;
  out: FrontendFileAnalysis;
}): void {
  const { source, baseOffset, lineIndex, isJsx, isVueScript, isVueSetup, out } = args;
  const tokens = tokenizeJsTs(source, baseOffset);
  const n = tokens.length;

  const addHighlight = (kind: FrontendHighlightKind, start: number, end: number) => {
    out.highlights.push({
      kind,
      range: lineIndex.rangeFromOffsets(start, end),
    });
  };

  const addDeclaration = (decl: FrontendDeclaration) => {
    out.declarations.push(decl);
    if (!decl.containerName) {
      if (!out.declarationByName.has(decl.name)) {
        out.declarationByName.set(decl.name, decl);
      }
    } else {
      const list = out.membersByContainer.get(decl.containerName) ?? [];
      list.push(decl);
      out.membersByContainer.set(decl.containerName, list);
      if (isVueScript && !out.declarationByName.has(decl.name)) {
        out.declarationByName.set(decl.name, decl);
      }
    }
  };

  const signatureAt = (offset: number): string => {
    const line = lineIndex.lineNumberAt(offset);
    return lineIndex.lineContent(line).trim().slice(0, 140);
  };

  // ── Pass 1: Decorators, Imports/Exports, Declarations ──
  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;

    if (tok.type === "decorator") {
      addHighlight("decorator", tok.start, tok.end);
      continue;
    }

    // 1) Dynamic import('...') / require('...')
    if (
      tok.type === "word" &&
      (tok.value === "import" || tok.value === "require") &&
      tokens[i + 1]?.value === "("
    ) {
      const strTok = tokens[i + 2];
      const unq = strTok ? unquoteString(strTok) : null;
      if (unq && unq.value.trim()) {
        out.imports.push({
          kind: tok.value === "import" ? "dynamic-import" : "require",
          specifier: unq.value.trim(),
          specifierRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
          isExportAll: false,
          bindings: [],
          lineNumber: lineIndex.lineNumberAt(tok.start),
        });
      }
      continue;
    }

    // 2) Static import ... from '...'  /  import '...'
    if (tok.type === "word" && tok.value === "import") {
      const prev = tokens[i - 1];
      if (prev && (prev.value === "." || prev.value === "?.")) continue;

      let j = i + 1;
      let statementTypeOnly = false;
      if (tokens[j]?.type === "word" && tokens[j]!.value === "type") {
        statementTypeOnly = true;
        j++;
      }

      // Side-effect import: import './foo.css'
      if (tokens[j]?.type === "string") {
        const unq = unquoteString(tokens[j]!);
        if (unq && unq.value.trim()) {
          out.imports.push({
            kind: "import",
            specifier: unq.value.trim(),
            specifierRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
            isExportAll: false,
            bindings: [],
            lineNumber: lineIndex.lineNumberAt(tok.start),
          });
        }
        i = j;
        continue;
      }

      // Collect clause until `from`
      const clauseStart = j;
      let fromIdx = -1;
      let braceDepth = 0;
      for (let k = j; k < Math.min(n, j + 160); k++) {
        const tk = tokens[k]!;
        if (tk.value === "{") braceDepth++;
        else if (tk.value === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && tk.type === "word" && tk.value === "from") {
          fromIdx = k;
          break;
        } else if (braceDepth === 0 && tk.value === ";") {
          break;
        }
      }

      const specTok = fromIdx >= 0 ? tokens[fromIdx + 1] : undefined;
      const unq = specTok ? unquoteString(specTok) : null;
      if (fromIdx >= 0 && unq && unq.value.trim()) {
        const specifier = unq.value.trim();
        const specifierRange = lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd);
        const bindings: FrontendImportBinding[] = [];

        let c = clauseStart;
        // Default import or namespace import before `{` or `from`
        while (c < fromIdx) {
          const ct = tokens[c]!;
          if (ct.value === "*") {
            if (tokens[c + 1]?.value === "as" && tokens[c + 2]?.type === "word") {
              const nsTok = tokens[c + 2]!;
              const b: FrontendImportBinding = {
                localName: nsTok.value,
                importedName: "*",
                specifier,
                isDefault: false,
                isNamespace: true,
                isTypeOnly: statementTypeOnly,
                range: lineIndex.rangeFromOffsets(nsTok.start, nsTok.end),
                specifierRange,
                lineNumber: lineIndex.lineNumberAt(nsTok.start),
              };
              bindings.push(b);
              out.importByLocalName.set(b.localName, b);
              c += 3;
              continue;
            }
          } else if (ct.value === "{") {
            const closeBrace = findMatchingToken(tokens, c, "{", "}");
            const endBrace = closeBrace >= 0 && closeBrace < fromIdx ? closeBrace : fromIdx;
            let bIdx = c + 1;
            while (bIdx < endBrace) {
              let itemTypeOnly = statementTypeOnly;
              if (
                tokens[bIdx]?.type === "word" &&
                tokens[bIdx]!.value === "type" &&
                tokens[bIdx + 1]?.type === "word" &&
                tokens[bIdx + 1]!.value !== "as"
              ) {
                itemTypeOnly = true;
                bIdx++;
              }
              const origTok = tokens[bIdx];
              if (!origTok || origTok.type !== "word") {
                bIdx++;
                continue;
              }
              let localTok = origTok;
              if (tokens[bIdx + 1]?.value === "as" && tokens[bIdx + 2]?.type === "word") {
                localTok = tokens[bIdx + 2]!;
                bIdx += 3;
              } else {
                bIdx += 1;
              }
              const binding: FrontendImportBinding = {
                localName: localTok.value,
                importedName: origTok.value,
                specifier,
                isDefault: origTok.value === "default",
                isNamespace: false,
                isTypeOnly: itemTypeOnly,
                range: lineIndex.rangeFromOffsets(localTok.start, localTok.end),
                specifierRange,
                lineNumber: lineIndex.lineNumberAt(localTok.start),
              };
              bindings.push(binding);
              out.importByLocalName.set(binding.localName, binding);
              if (tokens[bIdx]?.value === ",") bIdx++;
            }
            c = endBrace + 1;
            continue;
          } else if (ct.type === "word" && ct.value !== "type") {
            const binding: FrontendImportBinding = {
              localName: ct.value,
              importedName: "default",
              specifier,
              isDefault: true,
              isNamespace: false,
              isTypeOnly: statementTypeOnly,
              range: lineIndex.rangeFromOffsets(ct.start, ct.end),
              specifierRange,
              lineNumber: lineIndex.lineNumberAt(ct.start),
            };
            bindings.push(binding);
            out.importByLocalName.set(binding.localName, binding);
          }
          c++;
        }

        out.imports.push({
          kind: "import",
          specifier,
          specifierRange,
          isExportAll: false,
          bindings,
          lineNumber: lineIndex.lineNumberAt(tok.start),
        });
        i = fromIdx + 1;
        continue;
      }
    }

    // 3) Re-exports: export { A, B as C } from '...' / export * from '...'
    if (tok.type === "word" && tok.value === "export") {
      let j = i + 1;
      if (tokens[j]?.value === "type") j++;

      if (tokens[j]?.value === "*") {
        let fromIdx = j + 1;
        if (tokens[fromIdx]?.value === "as" && tokens[fromIdx + 1]?.type === "word") {
          fromIdx += 2;
        }
        if (tokens[fromIdx]?.value === "from") {
          const specTok = tokens[fromIdx + 1];
          const unq = specTok ? unquoteString(specTok) : null;
          if (unq && unq.value.trim()) {
            out.imports.push({
              kind: "export-from",
              specifier: unq.value.trim(),
              specifierRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
              isExportAll: true,
              bindings: [],
              lineNumber: lineIndex.lineNumberAt(tok.start),
            });
            i = fromIdx + 1;
            continue;
          }
        }
      } else if (tokens[j]?.value === "{") {
        const closeBrace = findMatchingToken(tokens, j, "{", "}");
        if (closeBrace >= 0 && tokens[closeBrace + 1]?.value === "from") {
          const specTok = tokens[closeBrace + 2];
          const unq = specTok ? unquoteString(specTok) : null;
          if (unq && unq.value.trim()) {
            const specifier = unq.value.trim();
            const specifierRange = lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd);
            const bindings: FrontendImportBinding[] = [];
            let bIdx = j + 1;
            while (bIdx < closeBrace) {
              let itemTypeOnly = false;
              if (tokens[bIdx]?.value === "type" && tokens[bIdx + 1]?.type === "word") {
                itemTypeOnly = true;
                bIdx++;
              }
              const origTok = tokens[bIdx];
              if (!origTok || origTok.type !== "word") {
                bIdx++;
                continue;
              }
              let exportedTok = origTok;
              if (tokens[bIdx + 1]?.value === "as" && tokens[bIdx + 2]?.type === "word") {
                exportedTok = tokens[bIdx + 2]!;
                bIdx += 3;
              } else {
                bIdx += 1;
              }
              bindings.push({
                localName: exportedTok.value,
                importedName: origTok.value,
                specifier,
                isDefault: origTok.value === "default",
                isNamespace: false,
                isTypeOnly: itemTypeOnly,
                range: lineIndex.rangeFromOffsets(origTok.start, origTok.end),
                specifierRange,
                lineNumber: lineIndex.lineNumberAt(origTok.start),
              });
              if (tokens[bIdx]?.value === ",") bIdx++;
            }
            out.imports.push({
              kind: "export-from",
              specifier,
              specifierRange,
              isExportAll: false,
              bindings,
              lineNumber: lineIndex.lineNumberAt(tok.start),
            });
            i = closeBrace + 2;
            continue;
          }
        }
      }
    }

    // 4) interface / type / enum / class declarations
    const isExportedPrefix = (idx: number): { isExported: boolean; isDefault: boolean } => {
      const p1 = tokens[idx - 1]?.value;
      const p2 = tokens[idx - 2]?.value;
      const p3 = tokens[idx - 3]?.value;
      if (p1 === "export" || p2 === "export" || p3 === "export") {
        const isDefault = p1 === "default" || p2 === "default";
        return { isExported: true, isDefault };
      }
      return { isExported: false, isDefault: false };
    };

    if (tok.type === "word" && tok.value === "interface" && tokens[i + 1]?.type === "word") {
      const nameTok = tokens[i + 1]!;
      if (tokens[i - 1]?.value === "." || tokens[i - 1]?.value === "?.") continue;
      const { isExported, isDefault } = isExportedPrefix(i);
      const extendsTypes: string[] = [];
      let k = i + 2;
      if (tokens[k]?.value === "<") {
        const gt = findMatchingToken(tokens, k, "<", ">");
        if (gt >= 0) k = gt + 1;
      }
      if (tokens[k]?.value === "extends") {
        k++;
        while (k < n && tokens[k]!.value !== "{") {
          if (tokens[k]!.type === "word" && isPascalIdent(tokens[k]!.value)) {
            extendsTypes.push(tokens[k]!.value);
            addHighlight("type-ref", tokens[k]!.start, tokens[k]!.end);
          }
          k++;
        }
      }
      addHighlight("interface-decl", nameTok.start, nameTok.end);
      addDeclaration({
        name: nameTok.value,
        kind: "interface",
        nameRange: lineIndex.rangeFromOffsets(nameTok.start, nameTok.end),
        lineNumber: lineIndex.lineNumberAt(nameTok.start),
        isExported,
        isDefaultExport: isDefault,
        extendsTypes,
        implementsTypes: [],
        signature: signatureAt(nameTok.start),
      });
      // 提取接口成员属性（便于 Props 跳转）
      if (tokens[k]?.value === "{") {
        const bodyEnd = findMatchingToken(tokens, k, "{", "}");
        if (bodyEnd > k) {
          extractInterfaceMembers(tokens, k + 1, bodyEnd, nameTok.value, lineIndex, addDeclaration);
        }
      }
      continue;
    }

    if (tok.type === "word" && tok.value === "type" && tokens[i + 1]?.type === "word") {
      const prevVal = tokens[i - 1]?.value;
      if (prevVal === "import" || prevVal === "{" || prevVal === "," || prevVal === ".") continue;
      const nameTok = tokens[i + 1]!;
      let k = i + 2;
      if (tokens[k]?.value === "<") {
        const gt = findMatchingToken(tokens, k, "<", ">");
        if (gt >= 0) k = gt + 1;
      }
      if (tokens[k]?.value === "=") {
        const { isExported, isDefault } = isExportedPrefix(i);
        addHighlight("type-decl", nameTok.start, nameTok.end);
        addDeclaration({
          name: nameTok.value,
          kind: "type",
          nameRange: lineIndex.rangeFromOffsets(nameTok.start, nameTok.end),
          lineNumber: lineIndex.lineNumberAt(nameTok.start),
          isExported,
          isDefaultExport: isDefault,
          extendsTypes: [],
          implementsTypes: [],
          signature: signatureAt(nameTok.start),
        });
        if (tokens[k + 1]?.value === "{") {
          const bodyEnd = findMatchingToken(tokens, k + 1, "{", "}");
          if (bodyEnd > k + 1) {
            extractInterfaceMembers(tokens, k + 2, bodyEnd, nameTok.value, lineIndex, addDeclaration);
          }
        }
      }
      continue;
    }

    if (tok.type === "word" && tok.value === "enum" && tokens[i + 1]?.type === "word") {
      const nameTok = tokens[i + 1]!;
      const { isExported, isDefault } = isExportedPrefix(i);
      addHighlight("enum-decl", nameTok.start, nameTok.end);
      addDeclaration({
        name: nameTok.value,
        kind: "enum",
        nameRange: lineIndex.rangeFromOffsets(nameTok.start, nameTok.end),
        lineNumber: lineIndex.lineNumberAt(nameTok.start),
        isExported,
        isDefaultExport: isDefault,
        extendsTypes: [],
        implementsTypes: [],
        signature: signatureAt(nameTok.start),
      });
      continue;
    }

    if (tok.type === "word" && tok.value === "class" && tokens[i + 1]?.type === "word") {
      if (tokens[i - 1]?.value === ".") continue;
      const nameTok = tokens[i + 1]!;
      const isAbstract = tokens[i - 1]?.value === "abstract";
      const { isExported, isDefault } = isExportedPrefix(isAbstract ? i - 1 : i);
      const extendsTypes: string[] = [];
      const implementsTypes: string[] = [];
      let k = i + 2;
      if (tokens[k]?.value === "<") {
        const gt = findMatchingToken(tokens, k, "<", ">");
        if (gt >= 0) k = gt + 1;
      }
      let mode: "none" | "extends" | "implements" = "none";
      while (k < n && tokens[k]!.value !== "{") {
        const tv = tokens[k]!.value;
        if (tv === "extends") mode = "extends";
        else if (tv === "implements") mode = "implements";
        else if (tokens[k]!.type === "word" && isPascalIdent(tv)) {
          if (mode === "extends") extendsTypes.push(tv);
          else if (mode === "implements") implementsTypes.push(tv);
          addHighlight("type-ref", tokens[k]!.start, tokens[k]!.end);
        }
        k++;
      }
      addHighlight("class-decl", nameTok.start, nameTok.end);
      addDeclaration({
        name: nameTok.value,
        kind: isAbstract ? "abstract-class" : "class",
        nameRange: lineIndex.rangeFromOffsets(nameTok.start, nameTok.end),
        lineNumber: lineIndex.lineNumberAt(nameTok.start),
        isExported,
        isDefaultExport: isDefault,
        extendsTypes,
        implementsTypes,
        signature: signatureAt(nameTok.start),
      });

      // Extract class methods & fields
      if (tokens[k]?.value === "{") {
        const bodyEnd = findMatchingToken(tokens, k, "{", "}");
        if (bodyEnd > k) {
          extractClassMembers(tokens, k + 1, bodyEnd, nameTok.value, lineIndex, addDeclaration, addHighlight);
        }
      }
      continue;
    }

    // 5) function declarations
    if (tok.type === "word" && tok.value === "function" && tokens[i + 1]?.type === "word") {
      if (tokens[i - 1]?.value === ".") continue;
      const nameTok = tokens[i + 1]!;
      const isAsync = tokens[i - 1]?.value === "async";
      const { isExported, isDefault } = isExportedPrefix(isAsync ? i - 1 : i);
      const kind: FrontendDeclarationKind = isHookName(nameTok.value)
        ? "hook"
        : isJsx && isPascalIdent(nameTok.value)
          ? "component"
          : "function";
      addHighlight(kind === "hook" ? "hook-decl" : "function-decl", nameTok.start, nameTok.end);
      addDeclaration({
        name: nameTok.value,
        kind,
        nameRange: lineIndex.rangeFromOffsets(nameTok.start, nameTok.end),
        lineNumber: lineIndex.lineNumberAt(nameTok.start),
        isExported,
        isDefaultExport: isDefault,
        extendsTypes: [],
        implementsTypes: [],
        signature: signatureAt(nameTok.start),
      });
      // Highlight parameter names inside (...)
      let pIdx = i + 2;
      if (tokens[pIdx]?.value === "<") {
        const gt = findMatchingToken(tokens, pIdx, "<", ">");
        if (gt >= 0) pIdx = gt + 1;
      }
      if (tokens[pIdx]?.value === "(") {
        const closeParen = findMatchingToken(tokens, pIdx, "(", ")");
        if (closeParen > pIdx) {
          highlightFunctionParams(tokens, pIdx + 1, closeParen, addHighlight);
        }
      }
      continue;
    }

    // 6) const / let / var declarations (including destructuring, hooks, Vue refs, API objects)
    if (tok.type === "word" && (tok.value === "const" || tok.value === "let" || tok.value === "var")) {
      const prevVal = tokens[i - 1]?.value;
      if (prevVal === "." || prevVal === "as") continue;
      const { isExported } = isExportedPrefix(i);
      const next = tokens[i + 1];
      if (!next) continue;

      // 6a) Destructuring: const { a, b: c } = useFoo() / const [x, setX] = useState()
      if (next.value === "{" || next.value === "[") {
        const closeChar = next.value === "{" ? "}" : "]";
        const closeIdx = findMatchingToken(tokens, i + 1, next.value, closeChar);
        if (closeIdx > i + 1) {
          let eqIdx = closeIdx + 1;
          if (tokens[eqIdx]?.value === ":") {
            while (eqIdx < n && tokens[eqIdx]!.value !== "=" && tokens[eqIdx]!.value !== ";") eqIdx++;
          }
          let initCallName: string | undefined;
          if (tokens[eqIdx]?.value === "=") {
            let rhs = eqIdx + 1;
            if (tokens[rhs]?.value === "await") rhs++;
            if (tokens[rhs]?.type === "word" && tokens[rhs + 1]?.value === "(") {
              initCallName = tokens[rhs]!.value;
            }
          }
          extractDestructuredBindings(
            tokens,
            i + 2,
            closeIdx,
            next.value === "{",
            isExported,
            initCallName,
            lineIndex,
            addDeclaration,
          );
        }
        continue;
      }

      // 6b) Simple binding: const foo[: Type] = ...
      if (next.type === "word" && !JS_TS_KEYWORDS.has(next.value)) {
        let eqIdx = i + 2;
        let typeAnnotationName: string | undefined;
        if (tokens[eqIdx]?.value === ":") {
          // scan type annotation up to `=`
          let depth = 0;
          eqIdx++;
          const typeStart = eqIdx;
          while (eqIdx < n) {
            const tv = tokens[eqIdx]!.value;
            if (tv === "<" || tv === "(" || tv === "{" || tv === "[") depth++;
            else if (tv === ">" || tv === ")" || tv === "}" || tv === "]") depth = Math.max(0, depth - 1);
            else if (depth === 0 && (tv === "=" || tv === ";" || tv === ",")) break;
            eqIdx++;
          }
          for (let t = typeStart; t < eqIdx; t++) {
            const tt = tokens[t]!;
            if (tt.type === "word" && isPascalIdent(tt.value) && !BUILTIN_TYPE_NAMES.has(tt.value)) {
              typeAnnotationName = tt.value;
              break;
            }
          }
        }

        let kind: FrontendDeclarationKind = "variable";
        let initCallName: string | undefined;

        if (tokens[eqIdx]?.value === "=") {
          let rhs = eqIdx + 1;
          if (tokens[rhs]?.value === "await") rhs++;
          const rhsTok = tokens[rhs];
          if (rhsTok) {
            // Arrow function / function expression
            if (
              rhsTok.value === "async" ||
              rhsTok.value === "function" ||
              rhsTok.value === "(" ||
              (rhsTok.value === "<" && tokens[rhs + 1]?.type === "word")
            ) {
              let checkArrow = rhs;
              if (tokens[checkArrow]?.value === "async") checkArrow++;
              if (tokens[checkArrow]?.value === "function") {
                kind = isHookName(next.value) ? "hook" : isJsx && isPascalIdent(next.value) ? "component" : "function";
              } else {
                if (tokens[checkArrow]?.value === "<") {
                  const gt = findMatchingToken(tokens, checkArrow, "<", ">");
                  if (gt >= 0) checkArrow = gt + 1;
                }
                if (tokens[checkArrow]?.value === "(") {
                  const closeP = findMatchingToken(tokens, checkArrow, "(", ")");
                  if (closeP >= 0) {
                    // Find `=>` after optional return type annotation
                    let arrowProbe = closeP + 1;
                    let foundArrow = false;
                    let d = 0;
                    for (let p = arrowProbe; p < Math.min(n, arrowProbe + 40); p++) {
                      const pv = tokens[p]!.value;
                      if (pv === "(" || pv === "{" || pv === "[" || pv === "<") d++;
                      else if (pv === ")" || pv === "}" || pv === "]" || pv === ">") d = Math.max(0, d - 1);
                      else if (d === 0 && pv === "=>") {
                        foundArrow = true;
                        break;
                      } else if (d === 0 && pv === ";") {
                        break;
                      }
                    }
                    if (foundArrow) {
                      kind = isHookName(next.value)
                        ? "hook"
                        : isJsx && isPascalIdent(next.value)
                          ? "component"
                          : "function";
                      highlightFunctionParams(tokens, checkArrow + 1, closeP, addHighlight);
                    }
                  }
                }
              }
            } else if (rhsTok.type === "word") {
              // Single-param arrow: const fn = x => ...
              if (tokens[rhs + 1]?.value === "=>") {
                kind = isHookName(next.value) ? "hook" : "function";
              } else {
                // Call expression: ref<Type>(...), computed(...), memo(...), useUserStore(), defineProps(...)
                let callParenIdx = rhs + 1;
                if (tokens[callParenIdx]?.value === "<") {
                  const gt = findMatchingToken(tokens, callParenIdx, "<", ">");
                  if (gt >= 0) {
                    // Extract inner type arg e.g. ref<InstanceType<typeof UserForm>>() or ref<UserVO>()
                    for (let tg = callParenIdx + 1; tg < gt; tg++) {
                      const ttok = tokens[tg]!;
                      if (
                        ttok.type === "word" &&
                        isPascalIdent(ttok.value) &&
                        !BUILTIN_TYPE_NAMES.has(ttok.value)
                      ) {
                        typeAnnotationName = ttok.value;
                      }
                    }
                    callParenIdx = gt + 1;
                  }
                }
                if (tokens[callParenIdx]?.value === "(") {
                  initCallName = rhsTok.value;
                  if (VUE_REACTIVITY_REFS.has(rhsTok.value)) {
                    kind = "ref";
                  } else if (rhsTok.value === "computed") {
                    kind = "computed";
                  } else if (
                    rhsTok.value === "memo" ||
                    rhsTok.value === "forwardRef" ||
                    rhsTok.value === "defineComponent" ||
                    rhsTok.value === "defineAsyncComponent"
                  ) {
                    kind = "component";
                  } else if (rhsTok.value === "useCallback") {
                    kind = "function";
                  } else if (rhsTok.value === "useMemo") {
                    kind = "computed";
                  }
                }
              }
            } else if (rhsTok.value === "{") {
              // Object literal (e.g. `export const UserApi = { getUserPage: ..., deleteUser(id) {} }`)
              const objEnd = findMatchingToken(tokens, rhs, "{", "}");
              if (objEnd > rhs) {
                extractObjectMembers(tokens, rhs + 1, objEnd, next.value, lineIndex, addDeclaration);
              }
            }
          }
        }

        if (kind === "hook") {
          addHighlight("hook-decl", next.start, next.end);
        } else if (kind === "function") {
          addHighlight("function-decl", next.start, next.end);
        } else if (kind === "component") {
          addHighlight("class-decl", next.start, next.end);
        }

        addDeclaration({
          name: next.value,
          kind,
          nameRange: lineIndex.rangeFromOffsets(next.start, next.end),
          lineNumber: lineIndex.lineNumberAt(next.start),
          isExported,
          isDefaultExport: false,
          initializerCallName: initCallName,
          typeAnnotationName,
          extendsTypes: [],
          implementsTypes: [],
          signature: signatureAt(next.start),
        });
      }
      continue;
    }

    // 7) Vue 3 `<script setup>` macros: defineProps / defineEmits / defineModel
    if (isVueScript && tok.type === "word" && VUE_MACROS.has(tok.value)) {
      addHighlight("vue-macro", tok.start, tok.end);
      if (tok.value === "defineProps" || tok.value === "withDefaults") {
        parseVueDefineProps(tokens, i, lineIndex, out, addDeclaration);
      } else if (tok.value === "defineEmits") {
        parseVueDefineEmits(tokens, i, lineIndex, out, addDeclaration);
      } else if (tok.value === "defineModel") {
        parseVueDefineModel(tokens, i, lineIndex, addDeclaration);
      }
    }

    // 8) Vue Options API (`export default defineComponent({ ... })` or `export default { ... }`)
    if (isVueScript && !isVueSetup && tok.type === "word" && tok.value === "export" && tokens[i + 1]?.value === "default") {
      let objIdx = i + 2;
      if (tokens[objIdx]?.value === "defineComponent" && tokens[objIdx + 1]?.value === "(") {
        objIdx += 2;
      }
      if (tokens[objIdx]?.value === "{") {
        const objEnd = findMatchingToken(tokens, objIdx, "{", "}");
        if (objEnd > objIdx) {
          extractVueOptionsApiMembers(tokens, objIdx + 1, objEnd, lineIndex, addDeclaration);
        }
      }
    }
  }

  // ── Pass 2: Calls, Member Accesses, JSX Tags/Props, Type Refs & Identifier Refs ──
  const importedNames = out.importByLocalName;
  const declaredNames = out.declarationByName;

  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    if (tok.type !== "word") continue;

    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // Skip import/export path lines already handled
    if (JS_TS_KEYWORDS.has(tok.value)) continue;

    // A) Member access: `receiver.member` or `receiver?.member`
    if (prev && (prev.value === "." || prev.value === "?.")) {
      const receiverTok = tokens[i - 2];
      if (receiverTok && receiverTok.type === "word") {
        const isCall = next?.value === "(" || (next?.value === "<" && isLikelyGenericCall(tokens, i + 1));
        out.memberAccesses.push({
          receiverName: receiverTok.value,
          memberName: tok.value,
          receiverRange: lineIndex.rangeFromOffsets(receiverTok.start, receiverTok.end),
          memberRange: lineIndex.rangeFromOffsets(tok.start, tok.end),
          isCall,
        });
        if (isCall) {
          addHighlight("method-call", tok.start, tok.end);
        }
      }
      continue;
    }

    // B) JSX component tag: `<MyComponent` or `</MyComponent>`
    if (isJsx && prev && (prev.value === "<" || prev.value === "</")) {
      if (isPascalIdent(tok.value)) {
        addHighlight("component-tag", tok.start, tok.end);
        out.identifierRefs.push({
          name: tok.value,
          range: lineIndex.rangeFromOffsets(tok.start, tok.end),
          context: "jsx-tag",
        });
        // Scan JSX props on opening tag
        if (prev.value === "<") {
          scanJsxOpeningTagProps(tokens, i + 1, tok.value, lineIndex, out);
        }
        continue;
      }
    }

    // C) Function / Hook call: `foo(...)` or `foo<T>(...)`
    if (next && (next.value === "(" || (next.value === "<" && isLikelyGenericCall(tokens, i + 1)))) {
      const prevVal = prev?.value;
      if (prevVal !== "function" && prevVal !== "class" && prevVal !== "interface" && prevVal !== "type") {
        const hook = isHookName(tok.value);
        out.calls.push({
          name: tok.value,
          range: lineIndex.rangeFromOffsets(tok.start, tok.end),
          isHook: hook,
        });
        if (VUE_MACROS.has(tok.value)) {
          addHighlight("vue-macro", tok.start, tok.end);
        } else if (hook) {
          addHighlight("hook-call", tok.start, tok.end);
        } else if (!isPascalIdent(tok.value)) {
          addHighlight("function-call", tok.start, tok.end);
        } else {
          addHighlight("type-ref", tok.start, tok.end);
        }
        out.identifierRefs.push({
          name: tok.value,
          range: lineIndex.rangeFromOffsets(tok.start, tok.end),
          context: "script",
        });
        continue;
      }
    }

    // D) Namespace object ref: `UserApi.getList` (the `UserApi` part)
    if (next && (next.value === "." || next.value === "?.")) {
      const imp = importedNames.get(tok.value);
      if (imp?.isNamespace || (imp && isPascalIdent(tok.value))) {
        addHighlight("namespace-ref", tok.start, tok.end);
      }
      if (imp || declaredNames.has(tok.value)) {
        out.identifierRefs.push({
          name: tok.value,
          range: lineIndex.rangeFromOffsets(tok.start, tok.end),
          context: "script",
        });
      }
      continue;
    }

    // E) Type reference in annotation / generic / as / satisfies
    if (
      isPascalIdent(tok.value) &&
      !BUILTIN_TYPE_NAMES.has(tok.value) &&
      prev &&
      [":", "<", ",", "|", "&", "as", "satisfies", "extends", "implements", "typeof"].includes(prev.value)
    ) {
      addHighlight("type-ref", tok.start, tok.end);
      out.identifierRefs.push({
        name: tok.value,
        range: lineIndex.rangeFromOffsets(tok.start, tok.end),
        context: "type",
      });
      continue;
    }

    // F) General identifier referencing an import or local declaration
    if (importedNames.has(tok.value) || declaredNames.has(tok.value)) {
      if (isPascalIdent(tok.value) && !BUILTIN_TYPE_NAMES.has(tok.value)) {
        addHighlight("type-ref", tok.start, tok.end);
      }
      out.identifierRefs.push({
        name: tok.value,
        range: lineIndex.rangeFromOffsets(tok.start, tok.end),
        context: "script",
      });
    }
  }
}

function isLikelyGenericCall(tokens: JsToken[], ltIdx: number): boolean {
  if (tokens[ltIdx]?.value !== "<") return false;
  let depth = 0;
  for (let k = ltIdx; k < Math.min(tokens.length, ltIdx + 40); k++) {
    const v = tokens[k]!.value;
    if (v === "<") depth++;
    else if (v === ">") {
      depth--;
      if (depth === 0) {
        return tokens[k + 1]?.value === "(";
      }
    } else if (v === ";" || v === "{") {
      return false;
    }
  }
  return false;
}

function highlightFunctionParams(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  addHighlight: (kind: FrontendHighlightKind, start: number, end: number) => void,
): void {
  let depth = 0;
  let expectParam = true;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]!;
    const v = tok.value;
    if (v === "(" || v === "[" || v === "{" || v === "<") {
      if (v === "{" && depth === 0 && expectParam) {
        // Destructured props param: ({ foo, bar }: Props)
        const closeB = findMatchingToken(tokens, i, "{", "}");
        if (closeB > i && closeB < endIdx) {
          let k = i + 1;
          while (k < closeB) {
            if (tokens[k]!.type === "word" && !JS_TS_KEYWORDS.has(tokens[k]!.value)) {
              const nameTok = tokens[k]!;
              if (tokens[k + 1]?.value === ":" && tokens[k + 2]?.type === "word") {
                addHighlight("parameter", tokens[k + 2]!.start, tokens[k + 2]!.end);
                k += 3;
              } else {
                addHighlight("parameter", nameTok.start, nameTok.end);
                k += 1;
              }
              while (k < closeB && tokens[k]!.value !== ",") k++;
            }
            k++;
          }
          i = closeB;
          expectParam = false;
          continue;
        }
      }
      depth++;
      continue;
    }
    if (v === ")" || v === "]" || v === "}" || v === ">") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) {
      if (v === ",") {
        expectParam = true;
        continue;
      }
      if (expectParam && tok.type === "word" && !JS_TS_KEYWORDS.has(v)) {
        addHighlight("parameter", tok.start, tok.end);
        expectParam = false;
      }
    }
  }
}

function extractDestructuredBindings(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  isObject: boolean,
  isExported: boolean,
  initCallName: string | undefined,
  lineIndex: LineIndex,
  addDeclaration: (decl: FrontendDeclaration) => void,
): void {
  let depth = 0;
  let expectItem = true;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]!;
    const v = tok.value;
    if (v === "{" || v === "[" || v === "(") {
      depth++;
      continue;
    }
    if (v === "}" || v === "]" || v === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (v === ",") {
      expectItem = true;
      continue;
    }
    if (!expectItem) continue;
    if (v === "...") continue;
    if (tok.type === "word" && !JS_TS_KEYWORDS.has(v)) {
      let localTok = tok;
      if (isObject && tokens[i + 1]?.value === ":" && tokens[i + 2]?.type === "word") {
        localTok = tokens[i + 2]!;
        i += 2;
      }
      const line = lineIndex.lineNumberAt(localTok.start);
      addDeclaration({
        name: localTok.value,
        kind: "variable",
        nameRange: lineIndex.rangeFromOffsets(localTok.start, localTok.end),
        lineNumber: line,
        isExported,
        isDefaultExport: false,
        initializerCallName: initCallName,
        extendsTypes: [],
        implementsTypes: [],
        signature: lineIndex.lineContent(line).trim().slice(0, 140),
      });
      expectItem = false;
    }
  }
}

function extractInterfaceMembers(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  containerName: string,
  lineIndex: LineIndex,
  addDeclaration: (decl: FrontendDeclaration) => void,
): void {
  let depth = 0;
  let atMemberStart = true;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]!;
    const v = tok.value;
    if (v === "{" || v === "(" || v === "[" || v === "<") {
      depth++;
      atMemberStart = false;
      continue;
    }
    if (v === "}" || v === ")" || v === "]" || v === ">") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (v === ";" || v === ",") {
      atMemberStart = true;
      continue;
    }
    if (
      atMemberStart &&
      tok.type === "word" &&
      v !== "readonly" &&
      !JS_TS_KEYWORDS.has(v) &&
      (tokens[i + 1]?.value === ":" ||
        tokens[i + 1]?.value === "?" ||
        tokens[i + 1]?.value === "(")
    ) {
      const line = lineIndex.lineNumberAt(tok.start);
      addDeclaration({
        name: tok.value,
        kind: tokens[i + 1]?.value === "(" ? "method" : "prop",
        nameRange: lineIndex.rangeFromOffsets(tok.start, tok.end),
        lineNumber: line,
        isExported: false,
        isDefaultExport: false,
        containerName,
        extendsTypes: [],
        implementsTypes: [],
        signature: lineIndex.lineContent(line).trim().slice(0, 140),
      });
      atMemberStart = false;
    } else if (i > startIdx && lineIndex.lineNumberAt(tok.start) !== lineIndex.lineNumberAt(tokens[i - 1]!.end)) {
      // Newline without trailing semicolon in TS interface
      if (
        tok.type === "word" &&
        v !== "readonly" &&
        !JS_TS_KEYWORDS.has(v) &&
        (tokens[i + 1]?.value === ":" ||
          tokens[i + 1]?.value === "?" ||
          tokens[i + 1]?.value === "(")
      ) {
        const line = lineIndex.lineNumberAt(tok.start);
        addDeclaration({
          name: tok.value,
          kind: tokens[i + 1]?.value === "(" ? "method" : "prop",
          nameRange: lineIndex.rangeFromOffsets(tok.start, tok.end),
          lineNumber: line,
          isExported: false,
          isDefaultExport: false,
          containerName,
          extendsTypes: [],
          implementsTypes: [],
          signature: lineIndex.lineContent(line).trim().slice(0, 140),
        });
      }
    }
  }
}

function extractClassMembers(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  className: string,
  lineIndex: LineIndex,
  addDeclaration: (decl: FrontendDeclaration) => void,
  addHighlight: (kind: FrontendHighlightKind, start: number, end: number) => void,
): void {
  let depth = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]!;
    const v = tok.value;
    if (v === "{" || v === "(" || v === "[") {
      depth++;
      continue;
    }
    if (v === "}" || v === ")" || v === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (tok.type !== "word" || JS_TS_KEYWORDS.has(v)) continue;
    const next = tokens[i + 1];
    if (next?.value === "(" || next?.value === "<") {
      const line = lineIndex.lineNumberAt(tok.start);
      addHighlight("function-decl", tok.start, tok.end);
      addDeclaration({
        name: tok.value,
        kind: "method",
        nameRange: lineIndex.rangeFromOffsets(tok.start, tok.end),
        lineNumber: line,
        isExported: false,
        isDefaultExport: false,
        containerName: className,
        extendsTypes: [],
        implementsTypes: [],
        signature: lineIndex.lineContent(line).trim().slice(0, 140),
      });
    } else if (next?.value === ":" || next?.value === "=" || next?.value === "?") {
      const line = lineIndex.lineNumberAt(tok.start);
      addDeclaration({
        name: tok.value,
        kind: "variable",
        nameRange: lineIndex.rangeFromOffsets(tok.start, tok.end),
        lineNumber: line,
        isExported: false,
        isDefaultExport: false,
        containerName: className,
        extendsTypes: [],
        implementsTypes: [],
        signature: lineIndex.lineContent(line).trim().slice(0, 140),
      });
    }
  }
}

function extractObjectMembers(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  containerName: string,
  lineIndex: LineIndex,
  addDeclaration: (decl: FrontendDeclaration) => void,
  memberKindOverride?: FrontendDeclarationKind,
): void {
  let depth = 0;
  let atKey = true;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]!;
    const v = tok.value;
    if (v === "{" || v === "(" || v === "[") {
      depth++;
      atKey = false;
      continue;
    }
    if (v === "}" || v === ")" || v === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;
    if (v === ",") {
      atKey = true;
      continue;
    }
    if (!atKey) continue;
    if (v === "async" || v === "get" || v === "set") continue;
    if (tok.type === "word" && !JS_TS_KEYWORDS.has(v)) {
      const next = tokens[i + 1];
      if (next?.value === ":" || next?.value === "(" || next?.value === "," || i + 1 === endIdx) {
        const line = lineIndex.lineNumberAt(tok.start);
        const kind: FrontendDeclarationKind =
          memberKindOverride ?? (next?.value === "(" ? "method" : "function");
        addDeclaration({
          name: tok.value,
          kind,
          nameRange: lineIndex.rangeFromOffsets(tok.start, tok.end),
          lineNumber: line,
          isExported: false,
          isDefaultExport: false,
          containerName,
          extendsTypes: [],
          implementsTypes: [],
          signature: lineIndex.lineContent(line).trim().slice(0, 140),
        });
        atKey = false;
      }
    }
  }
}

function parseVueDefineProps(
  tokens: JsToken[],
  macroIdx: number,
  lineIndex: LineIndex,
  out: FrontendFileAnalysis,
  addDeclaration: (decl: FrontendDeclaration) => void,
): void {
  let idx = macroIdx;
  if (tokens[idx]?.value === "withDefaults") {
    // withDefaults(defineProps<...>(), { ... })
    if (tokens[idx + 1]?.value === "(" && tokens[idx + 2]?.value === "defineProps") {
      idx = idx + 2;
    } else {
      return;
    }
  }
  const next = tokens[idx + 1];
  if (next?.value === "<") {
    const gt = findMatchingToken(tokens, idx + 1, "<", ">");
    if (gt > idx + 1) {
      if (tokens[idx + 2]?.value === "{") {
        const closeB = findMatchingToken(tokens, idx + 2, "{", "}");
        if (closeB > idx + 2) {
          extractInterfaceMembers(tokens, idx + 3, closeB, "$props", lineIndex, addDeclaration);
        }
      } else if (tokens[idx + 2]?.type === "word") {
        out.vuePropsTypeName = tokens[idx + 2]!.value;
      }
    }
  } else if (next?.value === "(") {
    const arg = tokens[idx + 2];
    if (arg?.value === "{") {
      const closeB = findMatchingToken(tokens, idx + 2, "{", "}");
      if (closeB > idx + 2) {
        extractObjectMembers(tokens, idx + 3, closeB, "$props", lineIndex, addDeclaration, "prop");
      }
    } else if (arg?.value === "[") {
      const closeArr = findMatchingToken(tokens, idx + 2, "[", "]");
      if (closeArr > idx + 2) {
        for (let k = idx + 3; k < closeArr; k++) {
          const unq = unquoteString(tokens[k]!);
          if (unq && unq.value.trim()) {
            const line = lineIndex.lineNumberAt(unq.innerStart);
            addDeclaration({
              name: unq.value.trim(),
              kind: "prop",
              nameRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
              lineNumber: line,
              isExported: false,
              isDefaultExport: false,
              containerName: "$props",
              extendsTypes: [],
              implementsTypes: [],
              signature: lineIndex.lineContent(line).trim().slice(0, 140),
            });
          }
        }
      }
    }
  }
}

function parseVueDefineEmits(
  tokens: JsToken[],
  macroIdx: number,
  lineIndex: LineIndex,
  out: FrontendFileAnalysis,
  addDeclaration: (decl: FrontendDeclaration) => void,
): void {
  const next = tokens[macroIdx + 1];
  if (next?.value === "<") {
    const gt = findMatchingToken(tokens, macroIdx + 1, "<", ">");
    if (gt > macroIdx + 1) {
      if (tokens[macroIdx + 2]?.value === "{") {
        // 支持 `(e: 'success', ...): void` 与 Vue 3.3 `{ success: [val: number] }`
        for (let k = macroIdx + 3; k < gt; k++) {
          const tk = tokens[k]!;
          const unq = unquoteString(tk);
          if (unq && unq.value.trim() && tokens[k - 1]?.value === ":") {
            const line = lineIndex.lineNumberAt(unq.innerStart);
            addDeclaration({
              name: unq.value.trim(),
              kind: "emit",
              nameRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
              lineNumber: line,
              isExported: false,
              isDefaultExport: false,
              containerName: "$emits",
              extendsTypes: [],
              implementsTypes: [],
              signature: lineIndex.lineContent(line).trim().slice(0, 140),
            });
          } else if (
            tk.type === "word" &&
            !JS_TS_KEYWORDS.has(tk.value) &&
            tokens[k + 1]?.value === ":" &&
            tokens[k + 2]?.value === "["
          ) {
            const line = lineIndex.lineNumberAt(tk.start);
            addDeclaration({
              name: tk.value,
              kind: "emit",
              nameRange: lineIndex.rangeFromOffsets(tk.start, tk.end),
              lineNumber: line,
              isExported: false,
              isDefaultExport: false,
              containerName: "$emits",
              extendsTypes: [],
              implementsTypes: [],
              signature: lineIndex.lineContent(line).trim().slice(0, 140),
            });
          }
        }
      } else if (tokens[macroIdx + 2]?.type === "word") {
        out.vueEmitsTypeName = tokens[macroIdx + 2]!.value;
      }
    }
  } else if (next?.value === "(") {
    const arg = tokens[macroIdx + 2];
    if (arg?.value === "[") {
      const closeArr = findMatchingToken(tokens, macroIdx + 2, "[", "]");
      if (closeArr > macroIdx + 2) {
        for (let k = macroIdx + 3; k < closeArr; k++) {
          const unq = unquoteString(tokens[k]!);
          if (unq && unq.value.trim()) {
            const line = lineIndex.lineNumberAt(unq.innerStart);
            addDeclaration({
              name: unq.value.trim(),
              kind: "emit",
              nameRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
              lineNumber: line,
              isExported: false,
              isDefaultExport: false,
              containerName: "$emits",
              extendsTypes: [],
              implementsTypes: [],
              signature: lineIndex.lineContent(line).trim().slice(0, 140),
            });
          }
        }
      }
    } else if (arg?.value === "{") {
      const closeB = findMatchingToken(tokens, macroIdx + 2, "{", "}");
      if (closeB > macroIdx + 2) {
        extractObjectMembers(tokens, macroIdx + 3, closeB, "$emits", lineIndex, addDeclaration, "emit");
      }
    }
  }
}

function parseVueDefineModel(
  tokens: JsToken[],
  macroIdx: number,
  lineIndex: LineIndex,
  addDeclaration: (decl: FrontendDeclaration) => void,
): void {
  let parenIdx = macroIdx + 1;
  if (tokens[parenIdx]?.value === "<") {
    const gt = findMatchingToken(tokens, parenIdx, "<", ">");
    if (gt >= 0) parenIdx = gt + 1;
  }
  if (tokens[parenIdx]?.value !== "(") return;
  const firstArg = tokens[parenIdx + 1];
  const unq = firstArg ? unquoteString(firstArg) : null;
  const modelName = unq && unq.value.trim() ? unq.value.trim() : "modelValue";
  const start = unq ? unq.innerStart : tokens[macroIdx]!.start;
  const end = unq ? unq.innerEnd : tokens[macroIdx]!.end;
  const line = lineIndex.lineNumberAt(start);
  addDeclaration({
    name: modelName,
    kind: "prop",
    nameRange: lineIndex.rangeFromOffsets(start, end),
    lineNumber: line,
    isExported: false,
    isDefaultExport: false,
    containerName: "$props",
    extendsTypes: [],
    implementsTypes: [],
    signature: lineIndex.lineContent(line).trim().slice(0, 140),
  });
}

function extractVueOptionsApiMembers(
  tokens: JsToken[],
  startIdx: number,
  endIdx: number,
  lineIndex: LineIndex,
  addDeclaration: (decl: FrontendDeclaration) => void,
): void {
  let depth = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i]!;
    const v = tok.value;
    if (v === "{" || v === "(" || v === "[") {
      depth++;
      continue;
    }
    if (v === "}" || v === ")" || v === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0 || tok.type !== "word") continue;

    if (v === "props" && tokens[i + 1]?.value === ":") {
      if (tokens[i + 2]?.value === "{") {
        const closeB = findMatchingToken(tokens, i + 2, "{", "}");
        if (closeB > i + 2) {
          extractObjectMembers(tokens, i + 3, closeB, "$props", lineIndex, addDeclaration, "prop");
        }
      } else if (tokens[i + 2]?.value === "[") {
        const closeArr = findMatchingToken(tokens, i + 2, "[", "]");
        if (closeArr > i + 2) {
          for (let k = i + 3; k < closeArr; k++) {
            const unq = unquoteString(tokens[k]!);
            if (unq && unq.value.trim()) {
              const line = lineIndex.lineNumberAt(unq.innerStart);
              addDeclaration({
                name: unq.value.trim(),
                kind: "prop",
                nameRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
                lineNumber: line,
                isExported: false,
                isDefaultExport: false,
                containerName: "$props",
                extendsTypes: [],
                implementsTypes: [],
                signature: lineIndex.lineContent(line).trim().slice(0, 140),
              });
            }
          }
        }
      }
    } else if (v === "emits" && tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === "[") {
      const closeArr = findMatchingToken(tokens, i + 2, "[", "]");
      if (closeArr > i + 2) {
        for (let k = i + 3; k < closeArr; k++) {
          const unq = unquoteString(tokens[k]!);
          if (unq && unq.value.trim()) {
            const line = lineIndex.lineNumberAt(unq.innerStart);
            addDeclaration({
              name: unq.value.trim(),
              kind: "emit",
              nameRange: lineIndex.rangeFromOffsets(unq.innerStart, unq.innerEnd),
              lineNumber: line,
              isExported: false,
              isDefaultExport: false,
              containerName: "$emits",
              extendsTypes: [],
              implementsTypes: [],
              signature: lineIndex.lineContent(line).trim().slice(0, 140),
            });
          }
        }
      }
    } else if (v === "methods" && tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === "{") {
      const closeB = findMatchingToken(tokens, i + 2, "{", "}");
      if (closeB > i + 2) {
        extractObjectMembers(tokens, i + 3, closeB, "$methods", lineIndex, addDeclaration, "method");
      }
    } else if (v === "computed" && tokens[i + 1]?.value === ":" && tokens[i + 2]?.value === "{") {
      const closeB = findMatchingToken(tokens, i + 2, "{", "}");
      if (closeB > i + 2) {
        extractObjectMembers(tokens, i + 3, closeB, "$computed", lineIndex, addDeclaration, "computed");
      }
    } else if (v === "data" && (tokens[i + 1]?.value === "(" || tokens[i + 1]?.value === ":")) {
      // data() { return { foo: 1, bar: '' } }
      let k = i + 1;
      const limit = Math.min(endIdx, i + 30);
      while (k < limit && tokens[k]!.value !== "return") k++;
      if (tokens[k]?.value === "return" && tokens[k + 1]?.value === "{") {
        const closeB = findMatchingToken(tokens, k + 1, "{", "}");
        if (closeB > k + 1) {
          extractObjectMembers(tokens, k + 2, closeB, "$data", lineIndex, addDeclaration, "variable");
        }
      }
    }
  }
}

function scanJsxOpeningTagProps(
  tokens: JsToken[],
  startIdx: number,
  tagName: string,
  lineIndex: LineIndex,
  out: FrontendFileAnalysis,
): void {
  let braceDepth = 0;
  for (let i = startIdx; i < Math.min(tokens.length, startIdx + 120); i++) {
    const tok = tokens[i]!;
    if (braceDepth === 0 && (tok.value === ">" || tok.value === "/>")) break;
    if (tok.value === "{") {
      braceDepth++;
      continue;
    }
    if (tok.value === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (
      braceDepth === 0 &&
      tok.type === "word" &&
      !JS_TS_KEYWORDS.has(tok.value) &&
      (tokens[i + 1]?.value === "=" || tokens[i + 1]?.value === ">" || tokens[i + 1]?.value === "/>" || tokens[i + 1]?.type === "word")
    ) {
      out.identifierRefs.push({
        name: tok.value,
        range: lineIndex.rangeFromOffsets(tok.start, tok.end),
        context: "jsx-prop",
        ownerTagName: tagName,
      });
    }
  }
}

/** 扫描 Vue `<template>` 块的组件标签、指令属性、表达式标识符与静态 class。 */
function analyzeVueTemplateBlock(
  block: VueSfcBlock,
  lineIndex: LineIndex,
  out: FrontendFileAnalysis,
): void {
  const tpl = block.content;
  const base = block.openTagEndOffset;
  const len = tpl.length;
  let pos = 0;

  const pushExprIdentifiers = (expr: string, exprBaseOffset: number, skipLocals?: Set<string>) => {
    const exprTokens = tokenizeJsTs(expr, exprBaseOffset);
    for (let i = 0; i < exprTokens.length; i++) {
      const et = exprTokens[i]!;
      if (et.type !== "word" || JS_TS_KEYWORDS.has(et.value)) continue;
      if (skipLocals?.has(et.value)) continue;
      const prev = exprTokens[i - 1];
      const next = exprTokens[i + 1];
      // 成员访问 `obj.prop`
      if (prev && (prev.value === "." || prev.value === "?.")) {
        const recv = exprTokens[i - 2];
        if (recv && recv.type === "word") {
          out.memberAccesses.push({
            receiverName: recv.value,
            memberName: et.value,
            receiverRange: lineIndex.rangeFromOffsets(recv.start, recv.end),
            memberRange: lineIndex.rangeFromOffsets(et.start, et.end),
            isCall: next?.value === "(",
          });
        }
        continue;
      }
      // 跳过对象字面量键 `{ foo: bar }`
      if (next?.value === ":" && prev && (prev.value === "{" || prev.value === ",")) {
        continue;
      }
      out.identifierRefs.push({
        name: et.value,
        range: lineIndex.rangeFromOffsets(et.start, et.end),
        context: "template-expr",
      });
    }
  };

  while (pos < len) {
    // 跳过注释
    if (tpl.startsWith("<!--", pos)) {
      const end = tpl.indexOf("-->", pos + 4);
      pos = end >= 0 ? end + 3 : len;
      continue;
    }

    // Mustache 插值 `{{ expr }}`
    if (tpl.startsWith("{{", pos)) {
      const end = tpl.indexOf("}}", pos + 2);
      if (end >= 0) {
        const expr = tpl.slice(pos + 2, end);
        pushExprIdentifiers(expr, base + pos + 2);
        pos = end + 2;
        continue;
      }
    }

    // 标签 `<Tag ...>` / `</Tag>`
    if (tpl[pos] === "<") {
      const isClosing = tpl[pos + 1] === "/";
      const nameStart = isClosing ? pos + 2 : pos + 1;
      const nameMatch = tpl.slice(nameStart).match(/^([A-Za-z][\w.-]*)/);
      if (!nameMatch) {
        pos++;
        continue;
      }
      const tagName = nameMatch[1]!;
      const nameEnd = nameStart + tagName.length;
      const lowerTag = tagName.toLowerCase();
      const isComponent =
        !VUE_BUILTIN_TAGS.has(lowerTag) &&
        !HTML_NATIVE_TAGS.has(lowerTag) &&
        (/^[A-Z]/.test(tagName) || tagName.includes("-"));
      const pascalName = toPascalCase(tagName);

      out.templateTags.push({
        tagName,
        pascalName,
        isComponent,
        isClosing,
        range: lineIndex.rangeFromOffsets(base + nameStart, base + nameEnd),
      });

      if (isComponent) {
        out.highlights.push({
          kind: "component-tag",
          range: lineIndex.rangeFromOffsets(base + nameStart, base + nameEnd),
        });
      }

      // 扫描标签属性直至 `>` 或 `/>`
      let cursor = nameEnd;
      let inQuote: "'" | '"' | null = null;
      while (cursor < len) {
        const ch = tpl[cursor]!;
        if (inQuote) {
          if (ch === inQuote) inQuote = null;
          cursor++;
          continue;
        }
        if (ch === "'" || ch === '"') {
          inQuote = ch;
          cursor++;
          continue;
        }
        if (ch === ">") {
          cursor++;
          break;
        }
        if (ch === "/" && tpl[cursor + 1] === ">") {
          cursor += 2;
          break;
        }
        if (/\s/.test(ch)) {
          cursor++;
          continue;
        }

        // 读取属性名
        const attrStart = cursor;
        while (cursor < len && !/[\s=/>]/.test(tpl[cursor]!)) cursor++;
        const rawAttr = tpl.slice(attrStart, cursor);
        const attrEnd = cursor;
        if (!rawAttr) {
          cursor++;
          continue;
        }

        // 跳过空白与可选 `="..."`
        let valStart = -1;
        let valEnd = -1;
        let probe = cursor;
        while (probe < len && /\s/.test(tpl[probe]!)) probe++;
        if (tpl[probe] === "=") {
          probe++;
          while (probe < len && /\s/.test(tpl[probe]!)) probe++;
          const q = tpl[probe];
          if (q === '"' || q === "'") {
            valStart = probe + 1;
            let qEnd = valStart;
            while (qEnd < len && tpl[qEnd] !== q) qEnd++;
            valEnd = qEnd;
            cursor = Math.min(len, qEnd + 1);
          } else {
            cursor = probe;
          }
        }

        if (isClosing) continue;

        const attrVal = valStart >= 0 && valEnd >= valStart ? tpl.slice(valStart, valEnd) : null;

        // 1) Event binding: `@success.stop` / `v-on:success`
        if (rawAttr.startsWith("@") || rawAttr.startsWith("v-on:")) {
          const stripped = rawAttr.startsWith("@") ? rawAttr.slice(1) : rawAttr.slice(5);
          const eventName = stripped.split(".")[0] ?? "";
          if (eventName) {
            out.templateAttrs.push({
              ownerTagName: tagName,
              ownerPascalName: pascalName,
              ownerIsComponent: isComponent,
              kind: "event",
              rawName: rawAttr,
              normalizedName: eventName,
              attrRange: lineIndex.rangeFromOffsets(base + attrStart, base + attrEnd),
            });
          }
          if (attrVal && valStart >= 0) {
            pushExprIdentifiers(attrVal, base + valStart);
          }
          continue;
        }

        // 2) Prop binding: `:user-id` / `v-bind:user-id`
        if (rawAttr.startsWith(":") || rawAttr.startsWith("v-bind:")) {
          const stripped = rawAttr.startsWith(":") ? rawAttr.slice(1) : rawAttr.slice(7);
          const propName = stripped.split(".")[0] ?? "";
          if (propName) {
            out.templateAttrs.push({
              ownerTagName: tagName,
              ownerPascalName: pascalName,
              ownerIsComponent: isComponent,
              kind: "prop",
              rawName: rawAttr,
              normalizedName: toCamelCase(propName),
              attrRange: lineIndex.rangeFromOffsets(base + attrStart, base + attrEnd),
            });
          }
          if (attrVal && valStart >= 0) {
            pushExprIdentifiers(attrVal, base + valStart);
          }
          continue;
        }

        // 3) Vue directives: v-if / v-for / v-model / v-show / ...
        if (rawAttr.startsWith("v-") || rawAttr.startsWith("#")) {
          if (rawAttr.startsWith("v-model")) {
            const argPart = rawAttr.includes(":") ? rawAttr.slice(rawAttr.indexOf(":") + 1).split(".")[0] : "modelValue";
            out.templateAttrs.push({
              ownerTagName: tagName,
              ownerPascalName: pascalName,
              ownerIsComponent: isComponent,
              kind: "prop",
              rawName: rawAttr,
              normalizedName: toCamelCase(argPart || "modelValue"),
              attrRange: lineIndex.rangeFromOffsets(base + attrStart, base + attrEnd),
            });
          } else {
            out.templateAttrs.push({
              ownerTagName: tagName,
              ownerPascalName: pascalName,
              ownerIsComponent: isComponent,
              kind: "directive",
              rawName: rawAttr,
              normalizedName: rawAttr,
              attrRange: lineIndex.rangeFromOffsets(base + attrStart, base + attrEnd),
            });
          }

          if (attrVal && valStart >= 0) {
            if (rawAttr === "v-for") {
              // `(item, index) in list` → 只解析 `in` / `of` 右侧集合表达式
              const inMatch = attrVal.match(/\b(?:in|of)\b/);
              if (inMatch && inMatch.index !== undefined) {
                const rhsOffset = inMatch.index + inMatch[0].length;
                pushExprIdentifiers(attrVal.slice(rhsOffset), base + valStart + rhsOffset);
              }
            } else if (!rawAttr.startsWith("#") && !rawAttr.startsWith("v-slot")) {
              pushExprIdentifiers(attrVal, base + valStart);
            }
          }
          continue;
        }

        // 4) Static `class="foo bar-baz"`
        if (rawAttr === "class" && attrVal && valStart >= 0) {
          const classRe = /[A-Za-z_-][A-Za-z0-9_-]*/g;
          let cm: RegExpExecArray | null;
          while ((cm = classRe.exec(attrVal)) !== null) {
            out.identifierRefs.push({
              name: cm[0],
              range: lineIndex.rangeFromOffsets(
                base + valStart + cm.index,
                base + valStart + cm.index + cm[0].length,
              ),
              context: "template-class",
            });
          }
          continue;
        }

        // 5) Plain static prop on custom component (`<UserForm title="新建" />`)
        if (isComponent && !["id", "style", "ref", "key", "is"].includes(rawAttr)) {
          out.templateAttrs.push({
            ownerTagName: tagName,
            ownerPascalName: pascalName,
            ownerIsComponent: true,
            kind: "prop",
            rawName: rawAttr,
            normalizedName: toCamelCase(rawAttr),
            attrRange: lineIndex.rangeFromOffsets(base + attrStart, base + attrEnd),
          });
        } else if (rawAttr === "ref" && attrVal && valStart >= 0 && /^[A-Za-z_$][\w$]*$/.test(attrVal.trim())) {
          const trimmed = attrVal.trim();
          const offsetInVal = attrVal.indexOf(trimmed);
          out.identifierRefs.push({
            name: trimmed,
            range: lineIndex.rangeFromOffsets(
              base + valStart + offsetInVal,
              base + valStart + offsetInVal + trimmed.length,
            ),
            context: "template-expr",
          });
        }
      }

      pos = cursor;
      continue;
    }

    pos++;
  }
}

/** 扫描 Vue `<style>` 块内的 `@import` / `@use` 与 `.class-name` 选择器。 */
function analyzeVueStyleBlock(
  block: VueSfcBlock,
  lineIndex: LineIndex,
  out: FrontendFileAnalysis,
): void {
  const css = block.content;
  const base = block.openTagEndOffset;

  // @import / @use / @forward '...'
  const importRe = /@(?:import|use|forward)\s+(?:url\(\s*)?(["'])([^"']+)\1/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(css)) !== null) {
    const spec = m[2]!.trim();
    if (!spec) continue;
    const specInMatch = m[0].indexOf(m[1]! + spec + m[1]!);
    if (specInMatch < 0) continue;
    const start = base + m.index + specInMatch + 1;
    const end = start + spec.length;
    out.imports.push({
      kind: "style-import",
      specifier: spec,
      specifierRange: lineIndex.rangeFromOffsets(start, end),
      isExportAll: false,
      bindings: [],
      lineNumber: lineIndex.lineNumberAt(start),
    });
  }

  // .class-name 选择器（跳过注释）
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (s) => " ".repeat(s.length));
  const classRe = /(?:^|[\s,>+~(])\.([A-Za-z_-][A-Za-z0-9_-]*)/gm;
  while ((m = classRe.exec(stripped)) !== null) {
    const className = m[1]!;
    const dotOffset = m.index + m[0].lastIndexOf(".") + 1;
    const start = base + dotOffset;
    const end = start + className.length;
    const line = lineIndex.lineNumberAt(start);
    out.declarations.push({
      name: className,
      kind: "style-class",
      nameRange: lineIndex.rangeFromOffsets(start, end),
      lineNumber: line,
      isExported: false,
      isDefaultExport: false,
      containerName: "$style",
      extendsTypes: [],
      implementsTypes: [],
      signature: lineIndex.lineContent(line).trim().slice(0, 140),
    });
  }
}

/** 统一分析 Vue / TSX / TS / JSX / JS 源文件，产出导入、声明、引用、模板绑定与语义高亮。 */
export function analyzeFrontendSource(
  source: string,
  relativePath: string,
): FrontendFileAnalysis {
  const fileKind = getFrontendFileKind(relativePath) ?? "ts";
  const lineIndex = buildLineIndex(source);
  const out: FrontendFileAnalysis = {
    fileKind,
    sfcBlocks: [],
    imports: [],
    importByLocalName: new Map(),
    declarations: [],
    declarationByName: new Map(),
    membersByContainer: new Map(),
    memberAccesses: [],
    calls: [],
    templateTags: [],
    templateAttrs: [],
    identifierRefs: [],
    vuePropsTypeName: null,
    vueEmitsTypeName: null,
    scriptStartLine: null,
    highlights: [],
  };

  if (fileKind === "vue") {
    const blocks = parseVueSfcBlocks(source, lineIndex);
    out.sfcBlocks = blocks;

    // 先解析 <script> 块，让 import/declaration map 就绪
    for (const block of blocks) {
      if (block.tag !== "script") continue;
      if (out.scriptStartLine === null) {
        out.scriptStartLine = block.startLine;
      }
      analyzeScriptSection({
        source: block.content,
        baseOffset: block.openTagEndOffset,
        lineIndex,
        isJsx: block.lang === "tsx" || block.lang === "jsx",
        isVueScript: true,
        isVueSetup: block.isSetup,
        out,
      });
    }

    // 再解析 <template> 与 <style>
    for (const block of blocks) {
      if (block.tag === "template") {
        analyzeVueTemplateBlock(block, lineIndex, out);
      } else if (block.tag === "style") {
        analyzeVueStyleBlock(block, lineIndex, out);
      }
    }
  } else {
    analyzeScriptSection({
      source,
      baseOffset: 0,
      lineIndex,
      isJsx: fileKind === "tsx" || fileKind === "jsx",
      isVueScript: false,
      isVueSetup: false,
      out,
    });
  }

  return out;
}

/** 在目标文件源码中精准定位符号、属性、事件、对象成员或样式类的 1-based 行号。 */
export function findFrontendSymbolInSource(
  source: string,
  filePath: string,
  symbolName: string,
  options?: {
    kind?: "any" | "prop" | "emit" | "style-class" | "member";
    containerName?: string;
  },
): {
  line: number;
  kind: FrontendDeclarationKind;
  preview: string;
  reexportFrom?: { specifier: string; importedName: string };
} | null {
  const analysis = analyzeFrontendSource(source, filePath);
  const kindFilter = options?.kind ?? "any";
  const normalizedTarget = symbolName.trim();
  if (!normalizedTarget) return null;

  // 1) 样式类定位
  if (kindFilter === "style-class") {
    const styleDecl = analysis.declarations.find(
      (d) => d.kind === "style-class" && d.name === normalizedTarget,
    );
    if (styleDecl) {
      return { line: styleDecl.lineNumber, kind: styleDecl.kind, preview: styleDecl.signature };
    }
    return null;
  }

  // 2) Vue / React Prop 定位
  if (kindFilter === "prop") {
    const camel = toCamelCase(normalizedTarget);
    const kebab = toKebabCase(normalizedTarget);
    const propDecl = analysis.declarations.find(
      (d) =>
        (d.kind === "prop" || d.containerName === "$props") &&
        (d.name === normalizedTarget || d.name === camel || d.name === kebab),
    );
    if (propDecl) {
      return { line: propDecl.lineNumber, kind: "prop", preview: propDecl.signature };
    }
    // Vue `defineProps<PropsType>()` → 查同文件内的 PropsType 接口成员
    if (analysis.vuePropsTypeName) {
      const members = analysis.membersByContainer.get(analysis.vuePropsTypeName) ?? [];
      const hit = members.find((m) => m.name === normalizedTarget || m.name === camel);
      if (hit) {
        return { line: hit.lineNumber, kind: "prop", preview: hit.signature };
      }
    }
    // React 组件的 `*Props` 接口成员
    for (const [container, members] of analysis.membersByContainer.entries()) {
      if (/Props$/i.test(container)) {
        const hit = members.find((m) => m.name === normalizedTarget || m.name === camel);
        if (hit) {
          return { line: hit.lineNumber, kind: "prop", preview: hit.signature };
        }
      }
    }
    return null;
  }

  // 3) Vue Emit 事件定位
  if (kindFilter === "emit") {
    const camel = toCamelCase(normalizedTarget);
    const kebab = toKebabCase(normalizedTarget);
    const emitDecl = analysis.declarations.find(
      (d) =>
        (d.kind === "emit" || d.containerName === "$emits") &&
        (d.name === normalizedTarget || d.name === camel || d.name === kebab),
    );
    if (emitDecl) {
      return { line: emitDecl.lineNumber, kind: "emit", preview: emitDecl.signature };
    }
    // 兜底查找 `emit('eventName'` 或 `$emit('eventName'`
    const lines = source.split(/\r?\n/);
    const emitCallRe = new RegExp(`\\b\\$?emit\\s*\\(\\s*["'](?:${escapeRegExp(normalizedTarget)}|${escapeRegExp(kebab)}|${escapeRegExp(camel)})["']`);
    for (let i = 0; i < lines.length; i++) {
      if (emitCallRe.test(lines[i]!)) {
        return { line: i + 1, kind: "emit", preview: lines[i]!.trim().slice(0, 140) };
      }
    }
    return null;
  }

  // 4) 指定容器的成员（如 `UserApi.getUserPage`）
  if (options?.containerName) {
    const members = analysis.membersByContainer.get(options.containerName);
    const memberHit = members?.find((m) => m.name === normalizedTarget);
    if (memberHit) {
      return { line: memberHit.lineNumber, kind: memberHit.kind, preview: memberHit.signature };
    }
  }

  // 5) 顶层精确声明（优先导出项）
  const exportedExact = analysis.declarations.find(
    (d) => !d.containerName && d.isExported && d.name === normalizedTarget,
  );
  if (exportedExact) {
    return {
      line: exportedExact.lineNumber,
      kind: exportedExact.kind,
      preview: exportedExact.signature,
    };
  }

  const anyExact = analysis.declarations.find(
    (d) => !d.containerName && d.name === normalizedTarget,
  );
  if (anyExact) {
    return { line: anyExact.lineNumber, kind: anyExact.kind, preview: anyExact.signature };
  }

  // 6) 对象 / 类成员（适用于 `export const UserApi = { getUserPage }` 或 `export default { getUserPage }`）
  const memberExact = analysis.declarations.find(
    (d) => d.containerName && d.name === normalizedTarget,
  );
  if (memberExact) {
    return { line: memberExact.lineNumber, kind: memberExact.kind, preview: memberExact.signature };
  }

  // 7) 精确 barrel 重导出：`export { Foo } from './sub'`
  for (const imp of analysis.imports) {
    if (imp.kind !== "export-from") continue;
    const binding = imp.bindings.find((b) => b.localName === normalizedTarget);
    if (binding) {
      return {
        line: binding.lineNumber,
        kind: "function",
        preview: source.split(/\r?\n/)[binding.lineNumber - 1]?.trim().slice(0, 140) ?? "",
        reexportFrom: {
          specifier: imp.specifier,
          importedName: binding.importedName,
        },
      };
    }
  }

  // 8) default 导出定位（当请求 `default` 时）
  if (normalizedTarget === "default") {
    const defDecl = analysis.declarations.find((d) => d.isDefaultExport);
    if (defDecl) {
      return { line: defDecl.lineNumber, kind: defDecl.kind, preview: defDecl.signature };
    }
    const lines = source.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/\bexport\s+default\b/.test(lines[i]!)) {
        return { line: i + 1, kind: "component", preview: lines[i]!.trim().slice(0, 140) };
      }
    }
    if (analysis.scriptStartLine) {
      return {
        line: analysis.scriptStartLine,
        kind: "component",
        preview: lines[analysis.scriptStartLine - 1]?.trim().slice(0, 140) ?? "",
      };
    }
  }

  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
