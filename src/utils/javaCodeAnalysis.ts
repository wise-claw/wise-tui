import type { IRange } from "monaco-editor";

export type JavaTypeKind = "interface" | "class" | "enum" | "record" | "annotation";

export type JavaComponentRole =
  | "controller"
  | "service"
  | "service-impl"
  | "mapper"
  | "interface"
  | "class"
  | "enum"
  | "record"
  | "annotation";

export interface JavaImportEntry {
  fqcn: string;
  simpleName: string;
  isStatic: boolean;
  isWildcard: boolean;
  range: IRange;
}

export interface JavaTypeDeclaration {
  kind: JavaTypeKind;
  role: JavaComponentRole;
  name: string;
  nameRange: IRange;
  lineNumber: number;
  extendsTypes: string[];
  implementsTypes: string[];
  annotations: string[];
  bodyStartOffset: number;
  bodyEndOffset: number;
}

export interface JavaFieldDeclaration {
  ownerTypeName: string;
  name: string;
  typeName: string;
  nameRange: IRange;
  typeRange: IRange;
  lineNumber: number;
}

export interface JavaMethodParameter {
  name: string;
  typeName: string;
  nameRange: IRange;
  typeRange: IRange;
}

export interface JavaMethodDeclaration {
  ownerTypeName: string;
  ownerTypeKind: JavaTypeKind;
  ownerRole: JavaComponentRole;
  name: string;
  nameRange: IRange;
  lineNumber: number;
  isOverride: boolean;
  parameters: JavaMethodParameter[];
  bodyStartOffset: number | null;
  bodyEndOffset: number | null;
}

export interface JavaMethodCall {
  methodName: string;
  nameRange: IRange;
  receiverName: string | null;
  receiverTypeName: string | null;
  ownerTypeName: string | null;
  ownerMethodName: string | null;
}

export interface JavaLocalVarDeclaration {
  name: string;
  typeName: string;
  nameRange: IRange;
  scopeStartOffset: number;
  scopeEndOffset: number;
}

export interface JavaHighlightToken {
  kind:
    | "interface-decl"
    | "class-decl"
    | "type-ref"
    | "method-decl"
    | "method-call"
    | "parameter"
    | "annotation"
    | "field-ref";
  range: IRange;
}

export interface JavaFileAnalysis {
  packageName: string | null;
  imports: JavaImportEntry[];
  importBySimpleName: Map<string, string>;
  wildcardImportPackages: string[];
  types: JavaTypeDeclaration[];
  fields: JavaFieldDeclaration[];
  methods: JavaMethodDeclaration[];
  methodCalls: JavaMethodCall[];
  localVars: JavaLocalVarDeclaration[];
  highlights: JavaHighlightToken[];
}

interface RawToken {
  type: "word" | "symbol" | "string" | "number" | "annotation";
  value: string;
  start: number;
  end: number;
}

const JAVA_KEYWORDS = new Set([
  "abstract",
  "assert",
  "boolean",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "double",
  "else",
  "enum",
  "extends",
  "false",
  "final",
  "finally",
  "float",
  "for",
  "goto",
  "if",
  "implements",
  "import",
  "instanceof",
  "int",
  "interface",
  "long",
  "native",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "record",
  "return",
  "sealed",
  "short",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "true",
  "try",
  "var",
  "void",
  "volatile",
  "while",
  "yield",
  "permits",
  "non-sealed",
]);

const CONTROL_FLOW_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "synchronized",
  "return",
  "throw",
  "assert",
  "new",
  "super",
  "this",
  "try",
  "else",
  "do",
  "case",
  "yield",
  "when",
]);

const MODIFIER_KEYWORDS = new Set([
  "public",
  "protected",
  "private",
  "static",
  "final",
  "abstract",
  "synchronized",
  "native",
  "strictfp",
  "transient",
  "volatile",
  "default",
  "sealed",
  "non-sealed",
]);

const PRIMITIVE_TYPES = new Set([
  "boolean",
  "byte",
  "char",
  "short",
  "int",
  "long",
  "float",
  "double",
  "void",
]);

/** 常见不可作为业务跳转目标的 JDK 基础类型（仍参与高亮，仅影响角色判断）。 */
const PASCAL_TYPE_RE = /^[A-Z][A-Za-z0-9_$]*$/;

/** 快速行偏移表：O(log N) 将字符 offset 转为 Monaco 1-based 行列。 */
class LineIndex {
  private readonly lineStarts: number[];

  constructor(text: string) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        starts.push(i + 1);
      }
    }
    this.lineStarts = starts;
  }

  offsetToPos(offset: number): { lineNumber: number; column: number } {
    const starts = this.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid]! <= offset) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const lineIdx = Math.max(0, hi);
    return {
      lineNumber: lineIdx + 1,
      column: offset - starts[lineIdx]! + 1,
    };
  }

  range(start: number, end: number): IRange {
    const s = this.offsetToPos(start);
    const e = this.offsetToPos(end);
    return {
      startLineNumber: s.lineNumber,
      startColumn: s.column,
      endLineNumber: e.lineNumber,
      endColumn: e.column,
    };
  }
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    isIdentStart(ch) ||
    (code >= 48 && code <= 57)
  );
}

/**
 * 词法扫描：跳过注释与字符串字面量，同时收集 Javadoc 中的 `@param <name>` 位置供参数高亮。
 */
function tokenizeJava(
  text: string,
  lineIndex: LineIndex,
): { tokens: RawToken[]; javadocParams: Array<{ name: string; range: IRange }> } {
  const tokens: RawToken[] = [];
  const javadocParams: Array<{ name: string; range: IRange }> = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i]!;

    // 空白
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }

    // 单行注释
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") i += 1;
      continue;
    }

    // 多行注释 / Javadoc
    if (ch === "/" && text[i + 1] === "*") {
      const commentStart = i;
      const isJavadoc = text[i + 2] === "*" && text[i + 3] !== "/";
      i += 2;
      while (i < len && !(text[i] === "*" && text[i + 1] === "/")) {
        i += 1;
      }
      const commentEnd = Math.min(len, i + 2);
      if (isJavadoc) {
        const block = text.slice(commentStart, commentEnd);
        const paramRe = /@param[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)/g;
        let m: RegExpExecArray | null;
        while ((m = paramRe.exec(block)) !== null) {
          const paramName = m[1]!;
          const relOffset = m.index + m[0].lastIndexOf(paramName);
          const absStart = commentStart + relOffset;
          javadocParams.push({
            name: paramName,
            range: lineIndex.range(absStart, absStart + paramName.length),
          });
        }
      }
      i = commentEnd;
      continue;
    }

    // Java Text Block """..."""
    if (ch === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
      const start = i;
      i += 3;
      while (i < len) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"') {
          i += 3;
          break;
        }
        i += 1;
      }
      tokens.push({ type: "string", value: text.slice(start, i), start, end: i });
      continue;
    }

    // 字符串或字符字面量
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len && text[i] !== quote && text[i] !== "\n") {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (i < len && text[i] === quote) i += 1;
      tokens.push({ type: "string", value: text.slice(start, i), start, end: i });
      continue;
    }

    // 注解 @Foo（跳过 @interface）
    if (ch === "@") {
      const start = i;
      let j = i + 1;
      while (j < len && (text[j] === " " || text[j] === "\t")) j += 1;
      const nameStart = j;
      while (j < len && isIdentPart(text[j]!)) j += 1;
      const word = text.slice(nameStart, j);
      if (word === "interface") {
        tokens.push({ type: "symbol", value: "@", start, end: start + 1 });
        i = start + 1;
        continue;
      }
      if (word.length > 0) {
        // 支持限定名注解如 @org.springframework.stereotype.Service
        while (j < len && text[j] === ".") {
          let k = j + 1;
          while (k < len && isIdentPart(text[k]!)) k += 1;
          if (k === j + 1) break;
          j = k;
        }
        tokens.push({ type: "annotation", value: text.slice(start, j), start, end: j });
        i = j;
        continue;
      }
      tokens.push({ type: "symbol", value: "@", start, end: start + 1 });
      i += 1;
      continue;
    }

    // 数字
    if (ch >= "0" && ch <= "9") {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z_.]/.test(text[i]!)) i += 1;
      tokens.push({ type: "number", value: text.slice(start, i), start, end: i });
      continue;
    }

    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(text[i]!)) i += 1;
      tokens.push({ type: "word", value: text.slice(start, i), start, end: i });
      continue;
    }

    // 符号
    if (ch === "." && text[i + 1] === "." && text[i + 2] === ".") {
      tokens.push({ type: "symbol", value: "...", start: i, end: i + 3 });
      i += 3;
      continue;
    }
    if ((ch === ":" && text[i + 1] === ":") || (ch === "-" && text[i + 1] === ">")) {
      tokens.push({ type: "symbol", value: text.slice(i, i + 2), start: i, end: i + 2 });
      i += 2;
      continue;
    }
    tokens.push({ type: "symbol", value: ch, start: i, end: i + 1 });
    i += 1;
  }

  return { tokens, javadocParams };
}

/** 跳过匹配括号 `(...)` / `<...>` / `[...]` / `{...}`，返回右括号索引，找不到返回 -1。 */
function findMatchingClose(
  tokens: readonly RawToken[],
  openIdx: number,
  openSym: string,
  closeSym: string,
): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.type === "symbol") {
      if (tok.value === openSym) {
        depth += 1;
      } else if (tok.value === closeSym) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

/**
 * 跳过注解及其可选参数 `(...)`，返回注解之后的第一个 token 索引。
 */
function skipAnnotation(tokens: readonly RawToken[], idx: number): number {
  let next = idx + 1;
  if (tokens[next]?.type === "symbol" && tokens[next]?.value === "(") {
    const close = findMatchingClose(tokens, next, "(", ")");
    if (close >= 0) next = close + 1;
  }
  return next;
}

function simpleAnnotationName(raw: string): string {
  const withoutAt = raw.startsWith("@") ? raw.slice(1).trim() : raw.trim();
  const dot = withoutAt.lastIndexOf(".");
  return dot >= 0 ? withoutAt.slice(dot + 1) : withoutAt;
}

function inferJavaRole(
  kind: JavaTypeKind,
  name: string,
  annotations: readonly string[],
  extendsTypes: readonly string[],
  implementsTypes: readonly string[],
): JavaComponentRole {
  const annoSet = new Set(annotations);
  if (annoSet.has("RestController") || annoSet.has("Controller") || /Controller$/i.test(name)) {
    return "controller";
  }
  if (
    annoSet.has("Mapper") ||
    annoSet.has("Repository") ||
    /(?:Mapper|Dao)$/i.test(name) ||
    extendsTypes.some((t) => /Mapper|Dao|Repository/i.test(t))
  ) {
    return "mapper";
  }
  if (kind === "class" && (annoSet.has("Service") || (/ServiceImpl$/i.test(name) && implementsTypes.length > 0))) {
    return "service-impl";
  }
  if (kind === "interface" && /Service$/i.test(name)) {
    return "service";
  }
  return kind;
}

/**
 * 解析 `extends A, B` 或 `implements C, D` 列表（忽略泛型参数 `<...>`）。
 */
function parseTypeList(
  tokens: readonly RawToken[],
  startIdx: number,
  endIdx: number,
): { types: string[]; typeTokens: RawToken[] } {
  const types: string[] = [];
  const typeTokens: RawToken[] = [];
  let i = startIdx;
  while (i < endIdx) {
    const tok = tokens[i]!;
    if (tok.type === "symbol" && tok.value === "<") {
      const close = findMatchingClose(tokens, i, "<", ">");
      if (close < 0 || close >= endIdx) break;
      // 泛型内部的类型引用
      for (let g = i + 1; g < close; g++) {
        const gt = tokens[g]!;
        if (gt.type === "word" && PASCAL_TYPE_RE.test(gt.value) && !JAVA_KEYWORDS.has(gt.value)) {
          typeTokens.push(gt);
        }
      }
      i = close + 1;
      continue;
    }
    if (tok.type === "word" && !JAVA_KEYWORDS.has(tok.value)) {
      // 处理限定名 com.foo.Bar -> 取最后一段 Bar
      let lastWord = tok;
      let j = i;
      while (
        j + 2 < endIdx &&
        tokens[j + 1]?.type === "symbol" &&
        tokens[j + 1]?.value === "." &&
        tokens[j + 2]?.type === "word"
      ) {
        j += 2;
        lastWord = tokens[j]!;
      }
      types.push(lastWord.value);
      typeTokens.push(lastWord);
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return { types, typeTokens };
}

/**
 * 解析方法参数列表 `(...)` 中的每个参数（支持注解、`final`、泛型、数组、可变参数 `...`）。
 */
function parseParameterList(
  tokens: readonly RawToken[],
  openParenIdx: number,
  closeParenIdx: number,
  lineIndex: LineIndex,
): { params: JavaMethodParameter[]; extraTypeTokens: RawToken[] } {
  const params: JavaMethodParameter[] = [];
  const extraTypeTokens: RawToken[] = [];
  if (closeParenIdx <= openParenIdx + 1) return { params, extraTypeTokens };

  // 按顶层逗号切分参数段
  const segments: Array<[number, number]> = [];
  let segStart = openParenIdx + 1;
  let angleDepth = 0;
  let parenDepth = 0;
  for (let i = openParenIdx + 1; i < closeParenIdx; i++) {
    const tok = tokens[i]!;
    if (tok.type === "symbol") {
      if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (parenDepth === 0 && tok.value === "<") angleDepth += 1;
      else if (parenDepth === 0 && tok.value === ">") angleDepth = Math.max(0, angleDepth - 1);
      else if (parenDepth === 0 && angleDepth === 0 && tok.value === ",") {
        segments.push([segStart, i]);
        segStart = i + 1;
      }
    }
  }
  segments.push([segStart, closeParenIdx]);

  for (const [s, e] of segments) {
    if (s >= e) continue;
    // 跳过前导注解和修饰符（final）
    let cur = s;
    while (cur < e) {
      const tok = tokens[cur]!;
      if (tok.type === "annotation") {
        cur = skipAnnotation(tokens, cur);
        continue;
      }
      if (tok.type === "word" && tok.value === "final") {
        cur += 1;
        continue;
      }
      break;
    }
    if (cur >= e) continue;

    // 参数名是最后一个 word（排除尾随 `[]`）
    let nameIdx = e - 1;
    while (
      nameIdx >= cur &&
      tokens[nameIdx]?.type === "symbol" &&
      (tokens[nameIdx]?.value === "[" || tokens[nameIdx]?.value === "]")
    ) {
      nameIdx -= 1;
    }
    const nameTok = tokens[nameIdx];
    if (!nameTok || nameTok.type !== "word" || JAVA_KEYWORDS.has(nameTok.value)) continue;
    if (nameIdx <= cur) continue;

    // 类型位于 [cur, nameIdx)
    let baseTypeTok: RawToken | null = null;
    let j = cur;
    while (j < nameIdx) {
      const tok = tokens[j]!;
      if (tok.type === "annotation") {
        j = skipAnnotation(tokens, j);
        continue;
      }
      if (tok.type === "symbol" && tok.value === "<") {
        const close = findMatchingClose(tokens, j, "<", ">");
        if (close > j && close < nameIdx) {
          for (let g = j + 1; g < close; g++) {
            const gt = tokens[g]!;
            if (gt.type === "word" && PASCAL_TYPE_RE.test(gt.value) && !JAVA_KEYWORDS.has(gt.value)) {
              extraTypeTokens.push(gt);
            }
          }
          j = close + 1;
          continue;
        }
      }
      if (tok.type === "word") {
        baseTypeTok = tok;
      }
      j += 1;
    }
    if (!baseTypeTok) continue;

    params.push({
      name: nameTok.value,
      typeName: baseTypeTok.value,
      nameRange: lineIndex.range(nameTok.start, nameTok.end),
      typeRange: lineIndex.range(baseTypeTok.start, baseTypeTok.end),
    });
    if (PASCAL_TYPE_RE.test(baseTypeTok.value) && !JAVA_KEYWORDS.has(baseTypeTok.value)) {
      extraTypeTokens.push(baseTypeTok);
    }
  }

  return { params, extraTypeTokens };
}

/**
 * 解析单份 Java 源码：提取 package、imports、类/接口、字段、方法、参数、方法调用与高亮范围。
 */
export function analyzeJavaSource(text: string): JavaFileAnalysis {
  const lineIndex = new LineIndex(text);
  const { tokens, javadocParams } = tokenizeJava(text, lineIndex);

  let packageName: string | null = null;
  const imports: JavaImportEntry[] = [];
  const importBySimpleName = new Map<string, string>();
  const wildcardImportPackages: string[] = [];
  const types: JavaTypeDeclaration[] = [];
  const fields: JavaFieldDeclaration[] = [];
  const methods: JavaMethodDeclaration[] = [];
  const methodCalls: JavaMethodCall[] = [];
  const localVars: JavaLocalVarDeclaration[] = [];
  const highlights: JavaHighlightToken[] = [];

  // 1) 收集所有注解高亮 + package / import
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.type === "annotation") {
      highlights.push({
        kind: "annotation",
        range: lineIndex.range(tok.start, tok.end),
      });
      continue;
    }

    if (tok.type === "word" && tok.value === "package" && packageName === null) {
      let j = i + 1;
      const parts: string[] = [];
      while (j < tokens.length) {
        const t = tokens[j]!;
        if (t.type === "symbol" && t.value === ";") break;
        if (t.type === "word") parts.push(t.value);
        j += 1;
      }
      if (parts.length > 0) packageName = parts.join(".");
      i = j;
      continue;
    }

    if (tok.type === "word" && tok.value === "import") {
      let j = i + 1;
      let isStatic = false;
      if (tokens[j]?.type === "word" && tokens[j]?.value === "static") {
        isStatic = true;
        j += 1;
      }
      const startTok = tokens[j];
      const parts: string[] = [];
      let isWildcard = false;
      let endOffset = startTok?.end ?? tok.end;
      while (j < tokens.length) {
        const t = tokens[j]!;
        if (t.type === "symbol" && t.value === ";") break;
        if (t.type === "symbol" && t.value === "*") {
          isWildcard = true;
          endOffset = t.end;
        } else if (t.type === "word") {
          parts.push(t.value);
          endOffset = t.end;
        }
        j += 1;
      }
      if (startTok && parts.length > 0) {
        const fqcn = parts.join(".");
        const simpleName = parts[parts.length - 1]!;
        imports.push({
          fqcn,
          simpleName,
          isStatic,
          isWildcard,
          range: lineIndex.range(startTok.start, endOffset),
        });
        if (isWildcard) {
          wildcardImportPackages.push(fqcn);
        } else if (!isStatic) {
          importBySimpleName.set(simpleName, fqcn);
        } else if (parts.length >= 2) {
          // import static com.foo.Bar.baz -> 记录 Bar
          const ownerSimple = parts[parts.length - 2]!;
          if (PASCAL_TYPE_RE.test(ownerSimple)) {
            importBySimpleName.set(ownerSimple, parts.slice(0, -1).join("."));
          }
        }
      }
      i = j;
      continue;
    }
  }

  // 2) 扫描类型声明（支持顶层及嵌套类/接口）
  interface TypeScope {
    decl: JavaTypeDeclaration;
    openBraceTokenIdx: number;
    closeBraceTokenIdx: number;
  }
  const typeScopes: TypeScope[] = [];
  const typeDeclNameOffsets = new Set<number>();

  let pendingAnnotations: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.type === "annotation") {
      pendingAnnotations.push(simpleAnnotationName(tok.value));
      i = skipAnnotation(tokens, i) - 1;
      continue;
    }
    if (tok.type === "word" && MODIFIER_KEYWORDS.has(tok.value)) {
      continue;
    }
    if (
      tok.type === "symbol" &&
      tok.value === "@" &&
      tokens[i + 1]?.type === "word" &&
      tokens[i + 1]?.value === "interface"
    ) {
      const nameTok = tokens[i + 2];
      if (nameTok?.type === "word") {
        let braceIdx = i + 3;
        while (braceIdx < tokens.length && !(tokens[braceIdx]?.type === "symbol" && tokens[braceIdx]?.value === "{")) {
          braceIdx += 1;
        }
        const closeBraceIdx = braceIdx < tokens.length ? findMatchingClose(tokens, braceIdx, "{", "}") : -1;
        if (closeBraceIdx > braceIdx) {
          const nameRange = lineIndex.range(nameTok.start, nameTok.end);
          const decl: JavaTypeDeclaration = {
            kind: "annotation",
            role: "annotation",
            name: nameTok.value,
            nameRange,
            lineNumber: nameRange.startLineNumber,
            extendsTypes: [],
            implementsTypes: [],
            annotations: [...pendingAnnotations],
            bodyStartOffset: tokens[braceIdx]!.start,
            bodyEndOffset: tokens[closeBraceIdx]!.end,
          };
          types.push(decl);
          typeScopes.push({ decl, openBraceTokenIdx: braceIdx, closeBraceTokenIdx: closeBraceIdx });
          typeDeclNameOffsets.add(nameTok.start);
          highlights.push({ kind: "interface-decl", range: nameRange });
        }
      }
      pendingAnnotations = [];
      continue;
    }

    if (
      tok.type === "word" &&
      (tok.value === "interface" ||
        tok.value === "class" ||
        tok.value === "enum" ||
        tok.value === "record")
    ) {
      // 排除 `Foo.class`
      if (tok.value === "class" && tokens[i - 1]?.type === "symbol" && tokens[i - 1]?.value === ".") {
        pendingAnnotations = [];
        continue;
      }
      const kind = tok.value as JavaTypeKind;
      const nameTok = tokens[i + 1];
      if (!nameTok || nameTok.type !== "word" || JAVA_KEYWORDS.has(nameTok.value)) {
        pendingAnnotations = [];
        continue;
      }
      let cursor = i + 2;
      // 跳过类型泛型 `<T>`
      if (tokens[cursor]?.type === "symbol" && tokens[cursor]?.value === "<") {
        const close = findMatchingClose(tokens, cursor, "<", ">");
        if (close > cursor) cursor = close + 1;
      }
      // 跳过 record header `(...)`
      if (kind === "record" && tokens[cursor]?.type === "symbol" && tokens[cursor]?.value === "(") {
        const close = findMatchingClose(tokens, cursor, "(", ")");
        if (close > cursor) cursor = close + 1;
      }
      let braceIdx = cursor;
      while (braceIdx < tokens.length && !(tokens[braceIdx]?.type === "symbol" && tokens[braceIdx]?.value === "{")) {
        if (tokens[braceIdx]?.type === "symbol" && tokens[braceIdx]?.value === ";") {
          braceIdx = -1;
          break;
        }
        braceIdx += 1;
      }
      if (braceIdx < 0 || braceIdx >= tokens.length) {
        pendingAnnotations = [];
        continue;
      }
      const closeBraceIdx = findMatchingClose(tokens, braceIdx, "{", "}");
      if (closeBraceIdx < 0) {
        pendingAnnotations = [];
        continue;
      }

      // 解析 header 中的 extends / implements
      const extendsTypes: string[] = [];
      const implementsTypes: string[] = [];
      let h = cursor;
      while (h < braceIdx) {
        const ht = tokens[h]!;
        if (ht.type === "word" && (ht.value === "extends" || ht.value === "implements")) {
          const clauseKind = ht.value;
          let clauseEnd = h + 1;
          let angle = 0;
          while (clauseEnd < braceIdx) {
            const ct = tokens[clauseEnd]!;
            if (ct.type === "symbol" && ct.value === "<") angle += 1;
            else if (ct.type === "symbol" && ct.value === ">") angle = Math.max(0, angle - 1);
            else if (
              angle === 0 &&
              ct.type === "word" &&
              (ct.value === "extends" || ct.value === "implements" || ct.value === "permits")
            ) {
              break;
            }
            clauseEnd += 1;
          }
          const parsed = parseTypeList(tokens, h + 1, clauseEnd);
          if (clauseKind === "extends") extendsTypes.push(...parsed.types);
          else implementsTypes.push(...parsed.types);
          for (const tt of parsed.typeTokens) {
            highlights.push({ kind: "type-ref", range: lineIndex.range(tt.start, tt.end) });
          }
          h = clauseEnd;
          continue;
        }
        h += 1;
      }

      const nameRange = lineIndex.range(nameTok.start, nameTok.end);
      const role = inferJavaRole(kind, nameTok.value, pendingAnnotations, extendsTypes, implementsTypes);
      const decl: JavaTypeDeclaration = {
        kind,
        role,
        name: nameTok.value,
        nameRange,
        lineNumber: nameRange.startLineNumber,
        extendsTypes,
        implementsTypes,
        annotations: [...pendingAnnotations],
        bodyStartOffset: tokens[braceIdx]!.start,
        bodyEndOffset: tokens[closeBraceIdx]!.end,
      };
      types.push(decl);
      typeScopes.push({ decl, openBraceTokenIdx: braceIdx, closeBraceTokenIdx: closeBraceIdx });
      typeDeclNameOffsets.add(nameTok.start);
      highlights.push({
        kind: kind === "interface" ? "interface-decl" : "class-decl",
        range: nameRange,
      });
      pendingAnnotations = [];
      continue;
    }

    if (tok.type === "symbol" && (tok.value === ";" || tok.value === "{" || tok.value === "}")) {
      pendingAnnotations = [];
    }
  }

  // 3) 扫描每个类型体顶层成员：字段 & 方法声明
  const methodDeclNameOffsets = new Set<number>();
  const paramDeclNameOffsets = new Set<number>();
  const fieldsByOwner = new Map<string, Map<string, string>>();

  for (const scope of typeScopes) {
    const owner = scope.decl;
    const ownerFieldMap = new Map<string, string>();
    fieldsByOwner.set(owner.name, ownerFieldMap);

    let i = scope.openBraceTokenIdx + 1;
    const endIdx = scope.closeBraceTokenIdx;
    let memberAnnotations: string[] = [];

    while (i < endIdx) {
      const tok = tokens[i]!;

      // 跳过空分号
      if (tok.type === "symbol" && tok.value === ";") {
        memberAnnotations = [];
        i += 1;
        continue;
      }

      // 跳过嵌套类/接口/枚举体
      if (
        tok.type === "word" &&
        (tok.value === "interface" ||
          tok.value === "class" ||
          tok.value === "enum" ||
          tok.value === "record")
      ) {
        const nested = typeScopes.find(
          (s) => s !== scope && s.openBraceTokenIdx > i && s.openBraceTokenIdx < endIdx,
        );
        if (nested) {
          i = nested.closeBraceTokenIdx + 1;
          memberAnnotations = [];
          continue;
        }
      }

      // 跳过静态/实例初始化块 `{ ... }`
      if (tok.type === "symbol" && tok.value === "{") {
        const close = findMatchingClose(tokens, i, "{", "}");
        i = close > i ? close + 1 : i + 1;
        memberAnnotations = [];
        continue;
      }

      // 收集成员注解
      if (tok.type === "annotation") {
        memberAnnotations.push(simpleAnnotationName(tok.value));
        i = skipAnnotation(tokens, i);
        continue;
      }

      // 跳过修饰符
      if (tok.type === "word" && MODIFIER_KEYWORDS.has(tok.value)) {
        i += 1;
        continue;
      }

      // 跳过方法泛型声明 `<T, R>`
      if (tok.type === "symbol" && tok.value === "<") {
        const close = findMatchingClose(tokens, i, "<", ">");
        if (close > i && close < endIdx) {
          i = close + 1;
          continue;
        }
      }

      // 从当前位置读取一个成员声明头（直到 `(`, `;`, `=`, `,`, `{`）
      const memberStart = i;
      let cursor = i;
      let lastTypeTok: RawToken | null = null;
      let prevWordTok: RawToken | null = null;
      let parenIdx = -1;
      let fieldEndIdx = -1;

      while (cursor < endIdx) {
        const ct = tokens[cursor]!;
        if (ct.type === "annotation") {
          cursor = skipAnnotation(tokens, cursor);
          continue;
        }
        if (ct.type === "symbol" && ct.value === "<") {
          const close = findMatchingClose(tokens, cursor, "<", ">");
          if (close > cursor && close < endIdx) {
            for (let g = cursor + 1; g < close; g++) {
              const gt = tokens[g]!;
              if (gt.type === "word" && PASCAL_TYPE_RE.test(gt.value) && !JAVA_KEYWORDS.has(gt.value)) {
                highlights.push({ kind: "type-ref", range: lineIndex.range(gt.start, gt.end) });
              }
            }
            cursor = close + 1;
            continue;
          }
        }
        if (ct.type === "symbol" && ct.value === "(") {
          parenIdx = cursor;
          break;
        }
        if (ct.type === "symbol" && (ct.value === ";" || ct.value === "=")) {
          fieldEndIdx = cursor;
          break;
        }
        if (ct.type === "symbol" && ct.value === "{") {
          // 异常结构，跳过块
          const close = findMatchingClose(tokens, cursor, "{", "}");
          cursor = close > cursor ? close + 1 : cursor + 1;
          break;
        }
        if (ct.type === "word") {
          if (
            !MODIFIER_KEYWORDS.has(ct.value) &&
            ct.value !== "class" &&
            ct.value !== "interface" &&
            ct.value !== "enum" &&
            ct.value !== "record"
          ) {
            if (prevWordTok) lastTypeTok = prevWordTok;
            prevWordTok = ct;
          }
        }
        cursor += 1;
      }

      // A) 方法声明：`... methodName ( ... ) [throws ...] ({...} | ;)`
      if (parenIdx >= 0 && prevWordTok) {
        const closeParen = findMatchingClose(tokens, parenIdx, "(", ")");
        if (closeParen > parenIdx && closeParen < endIdx) {
          const isConstructor = prevWordTok.value === owner.name && lastTypeTok === null;
          const isMethod =
            !JAVA_KEYWORDS.has(prevWordTok.value) &&
            (lastTypeTok !== null || isConstructor);

          if (isMethod) {
            if (lastTypeTok && PASCAL_TYPE_RE.test(lastTypeTok.value) && !JAVA_KEYWORDS.has(lastTypeTok.value)) {
              highlights.push({
                kind: "type-ref",
                range: lineIndex.range(lastTypeTok.start, lastTypeTok.end),
              });
            }

            const { params, extraTypeTokens } = parseParameterList(
              tokens,
              parenIdx,
              closeParen,
              lineIndex,
            );
            for (const tt of extraTypeTokens) {
              highlights.push({ kind: "type-ref", range: lineIndex.range(tt.start, tt.end) });
            }
            for (const p of params) {
              highlights.push({ kind: "parameter", range: p.nameRange });
              // 记录偏移防重复
              paramDeclNameOffsets.add(p.nameRange.startLineNumber * 100000 + p.nameRange.startColumn);
            }

            // 找方法体 `{...}` 或 `;`（跳过 throws 子句）
            let afterParen = closeParen + 1;
            while (afterParen < endIdx) {
              const at = tokens[afterParen]!;
              if (at.type === "symbol" && (at.value === "{" || at.value === ";")) break;
              if (at.type === "word" && PASCAL_TYPE_RE.test(at.value) && !JAVA_KEYWORDS.has(at.value)) {
                highlights.push({ kind: "type-ref", range: lineIndex.range(at.start, at.end) });
              }
              afterParen += 1;
            }

            let bodyStartOffset: number | null = null;
            let bodyEndOffset: number | null = null;
            let nextIdx = afterParen + 1;

            if (tokens[afterParen]?.type === "symbol" && tokens[afterParen]?.value === "{") {
              const bodyClose = findMatchingClose(tokens, afterParen, "{", "}");
              if (bodyClose > afterParen && bodyClose < endIdx) {
                bodyStartOffset = tokens[afterParen]!.start;
                bodyEndOffset = tokens[bodyClose]!.end;
                nextIdx = bodyClose + 1;
              }
            }

            const nameRange = lineIndex.range(prevWordTok.start, prevWordTok.end);
            if (!isConstructor) {
              methods.push({
                ownerTypeName: owner.name,
                ownerTypeKind: owner.kind,
                ownerRole: owner.role,
                name: prevWordTok.value,
                nameRange,
                lineNumber: nameRange.startLineNumber,
                isOverride: memberAnnotations.includes("Override"),
                parameters: params,
                bodyStartOffset,
                bodyEndOffset,
              });
              methodDeclNameOffsets.add(prevWordTok.start);
              highlights.push({ kind: "method-decl", range: nameRange });
            }

            memberAnnotations = [];
            i = nextIdx;
            continue;
          }
        }
      }

      // B) 字段声明：`private CodegenService codegenService;`
      if (fieldEndIdx >= 0 && lastTypeTok && prevWordTok && !JAVA_KEYWORDS.has(prevWordTok.value)) {
        const typeName = lastTypeTok.value;
        const fieldName = prevWordTok.value;
        const nameRange = lineIndex.range(prevWordTok.start, prevWordTok.end);
        const typeRange = lineIndex.range(lastTypeTok.start, lastTypeTok.end);
        fields.push({
          ownerTypeName: owner.name,
          name: fieldName,
          typeName,
          nameRange,
          typeRange,
          lineNumber: nameRange.startLineNumber,
        });
        ownerFieldMap.set(fieldName, typeName);
        if (PASCAL_TYPE_RE.test(typeName) && !JAVA_KEYWORDS.has(typeName)) {
          highlights.push({ kind: "type-ref", range: typeRange });
        }
        // 跳到本语句分号末尾
        let semi = fieldEndIdx;
        while (semi < endIdx) {
          const st = tokens[semi]!;
          if (st.type === "symbol" && st.value === "{") {
            const close = findMatchingClose(tokens, semi, "{", "}");
            semi = close > semi ? close + 1 : semi + 1;
            continue;
          }
          if (st.type === "symbol" && st.value === ";") {
            semi += 1;
            break;
          }
          semi += 1;
        }
        memberAnnotations = [];
        i = semi;
        continue;
      }

      // 兜底推进，防止死循环
      i = Math.max(memberStart + 1, cursor + 1);
      memberAnnotations = [];
    }
  }

  // 4) Javadoc `@param <name>` 高亮
  for (const jp of javadocParams) {
    highlights.push({ kind: "parameter", range: jp.range });
  }

  // 5) 扫描方法体内部：局部变量声明、参数引用高亮、字段引用高亮、方法调用、类型引用
  for (const method of methods) {
    if (method.bodyStartOffset === null || method.bodyEndOffset === null) continue;
    const bodyStart = method.bodyStartOffset;
    const bodyEnd = method.bodyEndOffset;

    const paramMap = new Map<string, string>();
    for (const p of method.parameters) {
      paramMap.set(p.name, p.typeName);
    }
    const localVarMap = new Map<string, string>();
    const ownerFields = fieldsByOwner.get(method.ownerTypeName) ?? new Map<string, string>();

    // 找到方法体对应的 token 区间
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.start <= bodyStart) continue;
      if (tok.end >= bodyEnd) break;

      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      const isAfterDot = prev?.type === "symbol" && prev.value === ".";

      // 局部变量声明模式：`TypeName varName =` 或 `TypeName<...> varName =` 或 `for (TypeName varName :`
      if (
        tok.type === "word" &&
        !isAfterDot &&
        !JAVA_KEYWORDS.has(tok.value) &&
        (PASCAL_TYPE_RE.test(tok.value) || PRIMITIVE_TYPES.has(tok.value))
      ) {
        let afterType = i + 1;
        if (tokens[afterType]?.type === "symbol" && tokens[afterType]?.value === "<") {
          const close = findMatchingClose(tokens, afterType, "<", ">");
          if (close > afterType && tokens[close]!.end < bodyEnd) {
            afterType = close + 1;
          }
        }
        while (
          tokens[afterType]?.type === "symbol" &&
          (tokens[afterType]?.value === "[" || tokens[afterType]?.value === "]")
        ) {
          afterType += 1;
        }
        const varTok = tokens[afterType];
        const afterVar = tokens[afterType + 1];
        if (
          varTok?.type === "word" &&
          !JAVA_KEYWORDS.has(varTok.value) &&
          !PASCAL_TYPE_RE.test(varTok.value) &&
          afterVar?.type === "symbol" &&
          (afterVar.value === "=" || afterVar.value === ";" || afterVar.value === ":")
        ) {
          localVarMap.set(varTok.value, tok.value);
          localVars.push({
            name: varTok.value,
            typeName: tok.value,
            nameRange: lineIndex.range(varTok.start, varTok.end),
            scopeStartOffset: bodyStart,
            scopeEndOffset: bodyEnd,
          });
        }
      }

      // 方法调用：`receiver.foo(...)` 或 `foo(...)`
      if (
        tok.type === "word" &&
        !CONTROL_FLOW_KEYWORDS.has(tok.value) &&
        !JAVA_KEYWORDS.has(tok.value) &&
        next?.type === "symbol" &&
        next.value === "(" &&
        !methodDeclNameOffsets.has(tok.start) &&
        !(prev?.type === "word" && prev.value === "new")
      ) {
        let receiverName: string | null = null;
        let receiverTypeName: string | null = null;

        if (isAfterDot) {
          const recvTok = tokens[i - 2];
          if (recvTok?.type === "word") {
            receiverName = recvTok.value;
            if (receiverName === "this") {
              receiverTypeName = method.ownerTypeName;
            } else if (receiverName === "super") {
              const ownerDecl = types.find((t) => t.name === method.ownerTypeName);
              receiverTypeName = ownerDecl?.extendsTypes[0] ?? null;
            } else if (paramMap.has(receiverName)) {
              receiverTypeName = paramMap.get(receiverName)!;
            } else if (localVarMap.has(receiverName)) {
              receiverTypeName = localVarMap.get(receiverName)!;
            } else if (ownerFields.has(receiverName)) {
              receiverTypeName = ownerFields.get(receiverName)!;
            } else if (PASCAL_TYPE_RE.test(receiverName)) {
              receiverTypeName = receiverName;
            } else if (receiverName === "INSTANCE") {
              // MapStruct 常见模式：CodegenConvert.INSTANCE.convert(...)
              const dotBefore = tokens[i - 3];
              const classBefore = tokens[i - 4];
              if (
                dotBefore?.type === "symbol" &&
                dotBefore.value === "." &&
                classBefore?.type === "word" &&
                PASCAL_TYPE_RE.test(classBefore.value)
              ) {
                receiverName = `${classBefore.value}.INSTANCE`;
                receiverTypeName = classBefore.value;
              }
            }
          }
        } else {
          receiverTypeName = method.ownerTypeName;
        }

        const callRange = lineIndex.range(tok.start, tok.end);
        methodCalls.push({
          methodName: tok.value,
          nameRange: callRange,
          receiverName,
          receiverTypeName,
          ownerTypeName: method.ownerTypeName,
          ownerMethodName: method.name,
        });
        highlights.push({ kind: "method-call", range: callRange });
        continue;
      }

      // 参数引用高亮（排除 `.paramName` 属性访问与方法调用名）
      if (
        tok.type === "word" &&
        !isAfterDot &&
        paramMap.has(tok.value) &&
        !(next?.type === "symbol" && next.value === "(")
      ) {
        highlights.push({
          kind: "parameter",
          range: lineIndex.range(tok.start, tok.end),
        });
        continue;
      }

      // 类字段引用高亮（如 `codegenService` / `codegenTableMapper`）
      if (
        tok.type === "word" &&
        (!isAfterDot || (tokens[i - 2]?.type === "word" && tokens[i - 2]?.value === "this")) &&
        ownerFields.has(tok.value) &&
        !paramMap.has(tok.value) &&
        !localVarMap.has(tok.value) &&
        !(next?.type === "symbol" && next.value === "(")
      ) {
        highlights.push({
          kind: "field-ref",
          range: lineIndex.range(tok.start, tok.end),
        });
        continue;
      }

      // 方法体内的类型引用（PascalCase，排除全大写常量如 `MAX_VALUE`、`INSTANCE`）
      if (
        tok.type === "word" &&
        PASCAL_TYPE_RE.test(tok.value) &&
        !/^[A-Z0-9_$]+$/.test(tok.value) &&
        !JAVA_KEYWORDS.has(tok.value) &&
        !typeDeclNameOffsets.has(tok.start) &&
        !(next?.type === "symbol" && next.value === "(" && prev?.value !== "new")
      ) {
        highlights.push({
          kind: "type-ref",
          range: lineIndex.range(tok.start, tok.end),
        });
      }
    }
  }

  // 去重 highlights（同一 range + kind 只保留一份）
  const dedupedHighlights: JavaHighlightToken[] = [];
  const seenHighlightKeys = new Set<string>();
  for (const h of highlights) {
    const key = `${h.kind}:${h.range.startLineNumber}:${h.range.startColumn}:${h.range.endLineNumber}:${h.range.endColumn}`;
    if (seenHighlightKeys.has(key)) continue;
    seenHighlightKeys.add(key);
    dedupedHighlights.push(h);
  }

  return {
    packageName,
    imports,
    importBySimpleName,
    wildcardImportPackages,
    types,
    fields,
    methods,
    methodCalls,
    localVars,
    highlights: dedupedHighlights,
  };
}

/**
 * 在解析结果中按行列查找命中的方法调用。
 */
export function findJavaMethodCallAtPosition(
  analysis: JavaFileAnalysis,
  lineNumber: number,
  column: number,
): JavaMethodCall | undefined {
  return analysis.methodCalls.find((call) => isPositionInRange(call.nameRange, lineNumber, column));
}

/**
 * 在解析结果中按行列查找命中的方法声明。
 */
export function findJavaMethodDeclAtPosition(
  analysis: JavaFileAnalysis,
  lineNumber: number,
  column: number,
): JavaMethodDeclaration | undefined {
  return analysis.methods.find((m) => isPositionInRange(m.nameRange, lineNumber, column));
}

/**
 * 在解析结果中按行列查找命中的类型声明。
 */
export function findJavaTypeDeclAtPosition(
  analysis: JavaFileAnalysis,
  lineNumber: number,
  column: number,
): JavaTypeDeclaration | undefined {
  return analysis.types.find((t) => isPositionInRange(t.nameRange, lineNumber, column));
}

/**
 * 在解析结果中按行列查找命中的 import。
 */
export function findJavaImportAtPosition(
  analysis: JavaFileAnalysis,
  lineNumber: number,
  column: number,
): JavaImportEntry | undefined {
  return analysis.imports.find((imp) => isPositionInRange(imp.range, lineNumber, column));
}

/**
 * 判断 (lineNumber, column) 是否落在 range 内（含右端点，对齐 Monaco 点击语义）。
 */
export function isPositionInRange(range: IRange, lineNumber: number, column: number): boolean {
  if (lineNumber < range.startLineNumber || lineNumber > range.endLineNumber) return false;
  if (lineNumber === range.startLineNumber && column < range.startColumn) return false;
  if (lineNumber === range.endLineNumber && column > range.endColumn) return false;
  return true;
}

/**
 * 在给定 Java 文件内容中定位指定方法名（可选参数数量优先匹配）的声明行号。
 */
export function findJavaMethodLineInSource(
  source: string,
  methodName: string,
  preferredParamCount?: number,
): number | null {
  const analysis = analyzeJavaSource(source);
  const matches = analysis.methods.filter((m) => m.name === methodName);
  if (matches.length === 0) return null;
  if (preferredParamCount !== undefined) {
    const exact = matches.find((m) => m.parameters.length === preferredParamCount);
    if (exact) return exact.lineNumber;
  }
  return matches[0]!.lineNumber;
}

/**
 * 在给定 Java 文件内容中定位指定类型名（或首个顶层类型）的声明行号。
 */
export function findJavaTypeLineInSource(source: string, typeName?: string): number | null {
  const analysis = analyzeJavaSource(source);
  if (analysis.types.length === 0) return null;
  if (typeName) {
    const exact = analysis.types.find((t) => t.name === typeName);
    if (exact) return exact.lineNumber;
  }
  return analysis.types[0]!.lineNumber;
}

/**
 * 在 MyBatis Mapper XML 内容中定位 `<select|insert|update|delete id="methodName">` 行号。
 */
export function findMyBatisXmlStatementLine(xmlContent: string, methodName: string): number | null {
  if (!xmlContent || !methodName) return null;
  const escaped = methodName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `<(?:select|insert|update|delete|sql|resultMap)\\b[^>]*\\bid\\s*=\\s*["']${escaped}["']`,
    "i",
  );
  const lines = xmlContent.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i]!)) return i + 1;
  }
  return null;
}
