import type { IRange } from "monaco-editor";
import { readProjectRelativeFile } from "./projectRelativeFiles";
import {
  searchRepositoryFileContents,
  searchRepositoryFiles,
  type RepositoryExplorerEntry,
  type RepositoryFileContentMatch,
} from "./repositoryFiles";
import {
  findJavaImplementationsFromIndex,
  findJavaUsagesFromIndex,
  isJavaIndexTauriAvailable,
  resolveJavaTypeFromIndex,
  type JavaIndexedTarget,
} from "./javaWorkspaceIndex";
import {
  analyzeJavaSource,
  findJavaAnnotationAtPosition,
  findJavaEnclosingContext,
  findJavaImportAtPosition,
  findJavaMemberAccessAtPosition,
  findJavaMemberLineInSource,
  findJavaMethodCallAtPosition,
  findJavaMethodDeclAtPosition,
  findJavaMethodLineInSource,
  findJavaTypeDeclAtPosition,
  findJavaTypeLineInSource,
  findMyBatisXmlStatementLine,
  isPositionInRange,
  type JavaFileAnalysis,
  type JavaMethodCall,
  type JavaMethodDeclaration,
  type JavaTypeDeclaration,
} from "../utils/javaCodeAnalysis";
import { extractIdentifierAtColumn, isNavigableTypeIdentifier } from "../utils/monacoImportAiResolve";
import { resolveJvmImportCandidates } from "../utils/monacoImportNavigation";

export type JavaNavigationTargetKind =
  | "implementation"
  | "interface"
  | "superclass"
  | "controller"
  | "service"
  | "mapper"
  | "mapper-xml"
  | "definition"
  | "usage";

export interface JavaNavigationTarget {
  path: string;
  line: number;
  column?: number;
  title: string;
  detail: string;
  kind: JavaNavigationTargetKind;
  preview?: string;
}

export interface JavaExternalSymbolInfo {
  symbol: string;
  fqcn: string;
  isJdk: boolean;
}

export interface JavaNavigationResolution {
  headerTitle: string;
  targets: JavaNavigationTarget[];
  /** 明确识别为 JDK / 第三方 JAR 外部依赖，不应触发 AI 路径兜底。 */
  externalSymbol?: JavaExternalSymbolInfo;
}

export interface JavaHoverInfo {
  range: IRange;
  markdown: string;
}

export interface JavaNavigationIo {
  readFile: (repositoryPath: string, relativePath: string) => Promise<string>;
  searchFiles: (repositoryPath: string, query: string) => Promise<RepositoryExplorerEntry[]>;
  searchContents: (repositoryPath: string, query: string) => Promise<RepositoryFileContentMatch[]>;
}

const DEFAULT_IO: JavaNavigationIo = {
  readFile: readProjectRelativeFile,
  searchFiles: searchRepositoryFiles,
  searchContents: searchRepositoryFileContents,
};

/** 常见 JDK `java.lang.*` 与高频外部注解/类型（未显式 import 时也属于外部依赖）。 */
const JDK_LANG_TYPES = new Set([
  "Object",
  "String",
  "StringBuilder",
  "StringBuffer",
  "CharSequence",
  "Number",
  "Byte",
  "Short",
  "Integer",
  "Long",
  "Float",
  "Double",
  "Boolean",
  "Character",
  "Void",
  "Class",
  "Enum",
  "Record",
  "System",
  "Math",
  "Thread",
  "Runnable",
  "Comparable",
  "Iterable",
  "AutoCloseable",
  "Cloneable",
  "Throwable",
  "Exception",
  "RuntimeException",
  "Error",
  "IllegalArgumentException",
  "IllegalStateException",
  "NullPointerException",
  "UnsupportedOperationException",
  "IndexOutOfBoundsException",
  "Override",
  "Deprecated",
  "SuppressWarnings",
  "FunctionalInterface",
  "SafeVarargs",
]);

const EXTERNAL_PACKAGE_PREFIXES = [
  "java.",
  "javax.",
  "jakarta.",
  "sun.",
  "com.sun.",
  "jdk.",
  "org.springframework.",
  "org.apache.",
  "org.slf4j.",
  "org.junit.",
  "org.mockito.",
  "org.hibernate.",
  "org.aspectj.",
  "org.mapstruct.",
  "org.quartz.",
  "org.redisson.",
  "org.flowable.",
  "lombok.",
  "cn.hutool.",
  "com.baomidou.",
  "com.fasterxml.",
  "com.google.",
  "com.alibaba.",
  "com.github.",
  "io.swagger.",
  "io.netty.",
  "io.micrometer.",
  "io.lettuce.",
  "reactor.",
  "kotlin.",
  "kotlinx.",
];

export function isKnownExternalJavaFqcn(fqcn: string): boolean {
  const trimmed = fqcn.trim();
  return EXTERNAL_PACKAGE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function isJdkFqcn(fqcn: string): boolean {
  return (
    fqcn.startsWith("java.") ||
    fqcn.startsWith("javax.") ||
    fqcn.startsWith("jakarta.") ||
    fqcn.startsWith("jdk.")
  );
}

/** 文件读取与解析缓存（TTL 15s），避免短时间内重复 IO 与重复 AST 解析。 */
const fileReadCache = new Map<string, { content: string; analysis?: JavaFileAnalysis; expiresAt: number }>();
const FILE_CACHE_TTL_MS = 15_000;
const MAX_FILE_CACHE_ENTRIES = 120;

export function clearJavaNavigationFileCache(): void {
  fileReadCache.clear();
}

async function readFileCached(
  io: JavaNavigationIo,
  repositoryPath: string,
  relativePath: string,
): Promise<string | null> {
  const normalized = normalizeRelPath(relativePath);
  if (!normalized) return null;
  if (io === DEFAULT_IO) {
    const key = `${repositoryPath}::${normalized}`;
    const hit = fileReadCache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.content;
    }
    try {
      const content = await io.readFile(repositoryPath, normalized);
      if (fileReadCache.size >= MAX_FILE_CACHE_ENTRIES) {
        const firstKey = fileReadCache.keys().next().value;
        if (firstKey) fileReadCache.delete(firstKey);
      }
      fileReadCache.set(key, { content, expiresAt: Date.now() + FILE_CACHE_TTL_MS });
      return content;
    } catch {
      return null;
    }
  }
  try {
    return await io.readFile(repositoryPath, normalized);
  } catch {
    return null;
  }
}

async function readAndAnalyzeCached(
  io: JavaNavigationIo,
  repositoryPath: string,
  relativePath: string,
): Promise<{ content: string; analysis: JavaFileAnalysis } | null> {
  const normalized = normalizeRelPath(relativePath);
  if (!normalized) return null;
  if (io === DEFAULT_IO) {
    const key = `${repositoryPath}::${normalized}`;
    const hit = fileReadCache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      if (!hit.analysis) {
        hit.analysis = analyzeJavaSource(hit.content);
      }
      return { content: hit.content, analysis: hit.analysis };
    }
  }
  const content = await readFileCached(io, repositoryPath, normalized);
  if (content === null) return null;
  const analysis = analyzeJavaSource(content);
  if (io === DEFAULT_IO) {
    const entry = fileReadCache.get(`${repositoryPath}::${normalized}`);
    if (entry) entry.analysis = analysis;
  }
  return { content, analysis };
}

function canUseRustIndex(io: JavaNavigationIo): boolean {
  return io === DEFAULT_IO && isJavaIndexTauriAvailable();
}

function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "").trim();
}

function basename(path: string): string {
  const norm = normalizeRelPath(path);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function dirname(path: string): string {
  const norm = normalizeRelPath(path);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(0, idx) : "";
}

function modulePrefixOf(path: string): string {
  const norm = normalizeRelPath(path);
  const match = norm.match(/^(.*?)\/src\/(?:main|test)\//);
  return match?.[1] ?? "";
}

function classifyPathKind(path: string): JavaNavigationTargetKind {
  const base = basename(path);
  if (/\.xml$/i.test(base)) return "mapper-xml";
  if (/Controller\.(?:java|kt)$/i.test(base)) return "controller";
  if (/ServiceImpl\.(?:java|kt)$/i.test(base)) return "implementation";
  if (/Service\.(?:java|kt)$/i.test(base)) return "service";
  if (/(?:Mapper|Dao)\.(?:java|kt)$/i.test(base)) return "mapper";
  return "usage";
}

function normalizeTargetKind(kind: string): JavaNavigationTargetKind {
  switch (kind) {
    case "implementation":
    case "interface":
    case "superclass":
    case "controller":
    case "service":
    case "mapper":
    case "mapper-xml":
    case "definition":
    case "usage":
      return kind;
    default:
      return "usage";
  }
}

function mapIndexedTargets(items: JavaIndexedTarget[]): JavaNavigationTarget[] {
  return items.map((item) => ({
    path: normalizeRelPath(item.path),
    line: item.line,
    title: item.title,
    detail: item.detail,
    kind: normalizeTargetKind(item.kind),
    preview: item.preview ?? undefined,
  }));
}

function kindSortRank(kind: JavaNavigationTargetKind, path: string): number {
  const isTest = /(?:^|\/)src\/test\/|Test\.(?:java|kt)$/i.test(path);
  const testPenalty = isTest ? 50 : 0;
  switch (kind) {
    case "implementation":
      return 1 + testPenalty;
    case "interface":
      return 2 + testPenalty;
    case "superclass":
      return 3 + testPenalty;
    case "mapper-xml":
      return 4 + testPenalty;
    case "definition":
      return 5 + testPenalty;
    case "controller":
      return 10 + testPenalty;
    case "service":
      return 11 + testPenalty;
    case "mapper":
      return 12 + testPenalty;
    case "usage":
      return 20 + testPenalty;
  }
}

function dedupeAndSortTargets(targets: JavaNavigationTarget[]): JavaNavigationTarget[] {
  const seen = new Set<string>();
  const out: JavaNavigationTarget[] = [];
  for (const t of targets) {
    const key = `${normalizeRelPath(t.path)}:${t.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...t, path: normalizeRelPath(t.path) });
  }
  out.sort((a, b) => {
    const rankDiff = kindSortRank(a.kind, a.path) - kindSortRank(b.kind, b.path);
    if (rankDiff !== 0) return rankDiff;
    const pathDiff = a.path.localeCompare(b.path);
    if (pathDiff !== 0) return pathDiff;
    return a.line - b.line;
  });
  return out;
}

/**
 * 检查某个简单类型名是否明确对应外部 JAR / JDK 依赖（无法在当前仓库找到源码）。
 */
export function detectExternalSymbol(
  analysis: JavaFileAnalysis,
  typeName: string,
): JavaExternalSymbolInfo | null {
  const importedFqcn = analysis.importBySimpleName.get(typeName);
  if (importedFqcn && isKnownExternalJavaFqcn(importedFqcn)) {
    return {
      symbol: typeName,
      fqcn: importedFqcn,
      isJdk: isJdkFqcn(importedFqcn),
    };
  }
  if (!importedFqcn && JDK_LANG_TYPES.has(typeName)) {
    return {
      symbol: typeName,
      fqcn: `java.lang.${typeName}`,
      isJdk: true,
    };
  }
  return null;
}

/**
 * 将 Java 类型简单名（如 `CodegenService`）解析为仓库内 `.java` 相对路径。
 * 优先级：Rust 工作区索引 O(1) → 显式 import FQCN → 同包目录 → 通配符 import → 仓库文件名搜索（同模块优先）。
 */
export async function resolveJavaTypeFilePath(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: JavaFileAnalysis,
  typeName: string,
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<string | null> {
  const trimmed = typeName.trim();
  if (!trimmed) return null;

  // 若在当前文件内已声明该类型（如嵌套类），直接返回当前文件
  if (analysis.types.some((t) => t.name === trimmed)) {
    return normalizeRelPath(fromRelativePath);
  }

  const importedFqcn = analysis.importBySimpleName.get(trimmed);
  if (importedFqcn && isKnownExternalJavaFqcn(importedFqcn)) {
    return null;
  }
  if (!importedFqcn && JDK_LANG_TYPES.has(trimmed)) {
    return null;
  }

  // 0) Rust 内存工作区索引（O(1)，跨 Maven/Gradle 多模块秒级解析）
  if (canUseRustIndex(io)) {
    const indexed = await resolveJavaTypeFromIndex({
      root: repositoryPath,
      simpleName: trimmed,
      fqcnHint: importedFqcn ?? null,
      fromRelativePath: normalizeRelPath(fromRelativePath),
      wildcardPackages: analysis.wildcardImportPackages,
    });
    if (indexed?.path) {
      return normalizeRelPath(indexed.path);
    }
    // 若显式 import 了非本仓库 FQCN，避免误匹配其他无关同名类
    if (importedFqcn) {
      return null;
    }
  }

  // 1) 显式 import FQCN
  if (importedFqcn) {
    const candidates = resolveJvmImportCandidates(fromRelativePath, importedFqcn);
    for (const candidate of candidates) {
      if ((await readFileCached(io, repositoryPath, candidate)) !== null) {
        return normalizeRelPath(candidate);
      }
    }
  }

  // 2) 同包（同目录）
  const fromDir = dirname(fromRelativePath);
  if (fromDir) {
    const samePkg = `${fromDir}/${trimmed}.java`;
    if ((await readFileCached(io, repositoryPath, samePkg)) !== null) {
      return normalizeRelPath(samePkg);
    }
  }

  // 3) 通配符 import（import com.foo.*;）
  for (const pkg of analysis.wildcardImportPackages) {
    if (isKnownExternalJavaFqcn(`${pkg}.${trimmed}`)) continue;
    const candidates = resolveJvmImportCandidates(fromRelativePath, `${pkg}.${trimmed}`);
    for (const candidate of candidates) {
      if ((await readFileCached(io, repositoryPath, candidate)) !== null) {
        return normalizeRelPath(candidate);
      }
    }
  }

  // 4) 仓库文件名搜索（优先同模块、src/main）
  const hits = await io.searchFiles(repositoryPath, `${trimmed}.java`);
  const exactHits = hits
    .filter((h) => !h.isDir && basename(h.path).toLowerCase() === `${trimmed}.java`.toLowerCase())
    .map((h) => normalizeRelPath(h.path));

  if (exactHits.length === 0) return null;
  if (exactHits.length === 1) {
    const only = exactHits[0]!;
    // 若显式 import 了 FQCN 但路径完全不匹配该包，则属于外部依赖，不要误跳
    if (importedFqcn) {
      const fqcnSlash = `${importedFqcn.replace(/\./g, "/")}.java`;
      if (!only.endsWith(fqcnSlash)) return null;
    }
    return only;
  }

  const fromModule = modulePrefixOf(fromRelativePath);
  const scored = exactHits.map((path) => {
    let score = 0;
    if (fromModule && modulePrefixOf(path) === fromModule) score -= 10;
    if (importedFqcn) {
      const fqcnSlash = `${importedFqcn.replace(/\./g, "/")}.java`;
      if (path.endsWith(fqcnSlash)) score -= 50;
    }
    if (path.includes("/src/main/")) score -= 5;
    if (path.includes("/src/test/")) score += 10;
    return { path, score };
  });
  scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length);
  if (importedFqcn) {
    const fqcnSlash = `${importedFqcn.replace(/\./g, "/")}.java`;
    if (!scored[0]!.path.endsWith(fqcnSlash)) return null;
  }
  return scored[0]!.path;
}

/**
 * 查找接口/父类的实现类（以及可选的实现方法行号）+ MyBatis Mapper XML 语句。
 */
export async function findJavaImplementations(
  repositoryPath: string,
  fromRelativePath: string,
  interfaceName: string,
  options?: {
    methodName?: string;
    preferredParamCount?: number;
    includeMapperXml?: boolean;
    fqcnHint?: string | null;
  },
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<JavaNavigationTarget[]> {
  const methodName = options?.methodName;
  const preferredParamCount = options?.preferredParamCount;
  const includeMapperXml =
    options?.includeMapperXml ?? /(?:Mapper|Dao)$/i.test(interfaceName);

  // 优先走 Rust 内存继承图索引（支持多接口、多行声明、传递继承、MyBatis namespace 精确匹配）
  if (canUseRustIndex(io)) {
    const indexed = await findJavaImplementationsFromIndex({
      root: repositoryPath,
      typeName: interfaceName,
      fqcnHint: options?.fqcnHint ?? null,
      fromRelativePath: normalizeRelPath(fromRelativePath),
      methodName: methodName ?? null,
      preferredParamCount: preferredParamCount ?? null,
      includeMapperXml,
    });
    if (indexed !== null) {
      return dedupeAndSortTargets(mapIndexedTargets(indexed));
    }
  }

  const [implFileHits, implementsMatches, extendsMatches, xmlFileHits] = await Promise.all([
    io.searchFiles(repositoryPath, `${interfaceName}Impl.java`),
    io.searchContents(repositoryPath, `implements ${interfaceName}`),
    io.searchContents(repositoryPath, `extends ${interfaceName}`),
    includeMapperXml ? io.searchFiles(repositoryPath, `${interfaceName}.xml`) : Promise.resolve([]),
  ]);

  const candidatePaths = new Set<string>();
  const normalizedFrom = normalizeRelPath(fromRelativePath);

  for (const hit of implFileHits) {
    if (!hit.isDir && /\.java$/i.test(hit.path)) {
      const norm = normalizeRelPath(hit.path);
      if (norm !== normalizedFrom) candidatePaths.add(norm);
    }
  }
  for (const m of [...implementsMatches, ...extendsMatches]) {
    if (/\.java$/i.test(m.path)) {
      const norm = normalizeRelPath(m.path);
      if (norm !== normalizedFrom) candidatePaths.add(norm);
    }
  }

  const targets: JavaNavigationTarget[] = [];

  // 并行校验候选实现类（最多读取前 12 个）
  const candidateList = Array.from(candidatePaths).slice(0, 12);
  const loadedFiles = await Promise.all(
    candidateList.map(async (path) => ({
      path,
      content: await readFileCached(io, repositoryPath, path),
    })),
  );

  for (const { path, content } of loadedFiles) {
    if (!content) continue;
    const targetAnalysis = analyzeJavaSource(content);
    const matchingType = targetAnalysis.types.find(
      (t) =>
        t.implementsTypes.includes(interfaceName) ||
        t.extendsTypes.includes(interfaceName),
    );
    if (!matchingType) continue;

    let line = matchingType.lineNumber;
    let title = matchingType.name;
    if (methodName) {
      const methodLine = findJavaMethodLineInSource(content, methodName, preferredParamCount);
      if (methodLine !== null) {
        line = methodLine;
        title = `${matchingType.name}.${methodName}`;
      } else {
        title = `${matchingType.name} (继承/未覆写 ${methodName})`;
      }
    }

    const lines = content.split(/\r?\n/);
    targets.push({
      path,
      line,
      title,
      detail: dirname(path),
      kind: matchingType.kind === "interface" ? "interface" : "implementation",
      preview: lines[line - 1]?.trim(),
    });
  }

  // MyBatis Mapper XML 定位
  if (includeMapperXml) {
    const xmlCandidates = xmlFileHits
      .filter((h) => !h.isDir && /\.xml$/i.test(h.path))
      .map((h) => normalizeRelPath(h.path))
      .slice(0, 6);

    const xmlLoaded = await Promise.all(
      xmlCandidates.map(async (path) => ({
        path,
        content: await readFileCached(io, repositoryPath, path),
      })),
    );
    for (const { path, content } of xmlLoaded) {
      if (!content) continue;
      const line = methodName
        ? findMyBatisXmlStatementLine(content, methodName) ?? 1
        : 1;
      const lines = content.split(/\r?\n/);
      targets.push({
        path,
        line,
        title: methodName ? `${basename(path)} #${methodName}` : basename(path),
        detail: dirname(path),
        kind: "mapper-xml",
        preview: lines[line - 1]?.trim(),
      });
    }
  }

  return dedupeAndSortTargets(targets);
}

/**
 * 从实现类/子类跳转到父接口或父类（及对应方法声明行，支持向上递归查找继承链）。
 */
export async function findJavaSuperDeclarations(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: JavaFileAnalysis,
  typeDecl: JavaTypeDeclaration,
  methodName?: string,
  preferredParamCount?: number,
  io: JavaNavigationIo = DEFAULT_IO,
  depth = 0,
): Promise<JavaNavigationTarget[]> {
  if (depth > 3) return [];
  const superNames = Array.from(new Set([...typeDecl.implementsTypes, ...typeDecl.extendsTypes]));
  if (superNames.length === 0) return [];

  const resolved = await Promise.all(
    superNames.map(async (superName): Promise<JavaNavigationTarget[]> => {
      const path = await resolveJavaTypeFilePath(
        repositoryPath,
        fromRelativePath,
        analysis,
        superName,
        io,
      );
      if (!path) return [];
      const loaded = await readAndAnalyzeCached(io, repositoryPath, path);
      if (!loaded) return [];
      const { content, analysis: superAnalysis } = loaded;
      const superType =
        superAnalysis.types.find((t) => t.name === superName) ?? superAnalysis.types[0];
      const isInterface = superType?.kind === "interface";

      let line = superType?.lineNumber ?? 1;
      let title = superName;
      if (methodName) {
        const methodLine = findJavaMethodLineInSource(content, methodName, preferredParamCount);
        if (methodLine !== null) {
          line = methodLine;
          title = `${superName}.${methodName}`;
        } else if (superType && (superType.extendsTypes.length > 0 || superType.implementsTypes.length > 0)) {
          // 递归向上查找父类/父接口（例如 BaseMapperX -> BaseMapper）
          const ancestorTargets = await findJavaSuperDeclarations(
            repositoryPath,
            path,
            superAnalysis,
            superType,
            methodName,
            preferredParamCount,
            io,
            depth + 1,
          );
          if (ancestorTargets.length > 0) return ancestorTargets;
        }
      }
      const lines = content.split(/\r?\n/);
      return [
        {
          path,
          line,
          title,
          detail: dirname(path),
          kind: (isInterface ? "interface" : "superclass") as JavaNavigationTargetKind,
          preview: lines[line - 1]?.trim(),
        },
      ];
    }),
  );

  return dedupeAndSortTargets(resolved.flat());
}

/**
 * 查找指定方法 / 类型 / 字段在仓库中的引用位置。
 */
export async function findJavaSymbolUsages(
  repositoryPath: string,
  fromRelativePath: string,
  symbolName: string,
  kind: "method" | "type" | "field",
  excludeLine?: number,
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<JavaNavigationTarget[]> {
  const normalizedFrom = normalizeRelPath(fromRelativePath);

  if (canUseRustIndex(io)) {
    const indexed = await findJavaUsagesFromIndex({
      root: repositoryPath,
      symbolName,
      kind,
      fromRelativePath: normalizedFrom,
      excludeLine: excludeLine ?? null,
    });
    if (indexed !== null) {
      return dedupeAndSortTargets(mapIndexedTargets(indexed));
    }
  }

  const query =
    kind === "method" ? `.${symbolName}(` : kind === "field" ? `.${symbolName}` : symbolName;
  const hits = await io.searchContents(repositoryPath, query);

  const targets: JavaNavigationTarget[] = [];
  for (const hit of hits) {
    if (!/\.(?:java|kt|xml)$/i.test(hit.path)) continue;
    const norm = normalizeRelPath(hit.path);
    if (norm === normalizedFrom && excludeLine !== undefined && hit.line === excludeLine) {
      continue;
    }
    const trimmedPreview = hit.preview.trim();
    if (
      trimmedPreview.startsWith("//") ||
      trimmedPreview.startsWith("*") ||
      trimmedPreview.startsWith("import ") ||
      trimmedPreview.startsWith("package ")
    ) {
      continue;
    }

    const pathKind = classifyPathKind(norm);
    targets.push({
      path: norm,
      line: hit.line,
      title: `${basename(norm).replace(/\.(?:java|kt)$/i, "")}:${hit.line}`,
      detail: dirname(norm),
      kind: pathKind,
      preview: trimmedPreview,
    });
  }

  return dedupeAndSortTargets(targets).slice(0, 40);
}

/**
 * 兼容旧导出：查找指定方法在仓库中的调用方。
 */
export async function findJavaMethodUsages(
  repositoryPath: string,
  fromRelativePath: string,
  methodName: string,
  excludeLine?: number,
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<JavaNavigationTarget[]> {
  return findJavaSymbolUsages(repositoryPath, fromRelativePath, methodName, "method", excludeLine, io);
}

/**
 * 解析链式调用的接收者类型（例如 `loginLogService.getLoginLog(id).getUserId()` → 推断 `getLoginLog` 的返回类型 `LoginLogDO`）。
 */
async function resolveEffectiveCallReceiverType(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: JavaFileAnalysis,
  call: JavaMethodCall,
  io: JavaNavigationIo,
): Promise<string | null> {
  if (call.receiverTypeName) return call.receiverTypeName;
  const chain = call.chainedReceiverCall;
  if (!chain || !chain.baseReceiverTypeName) return null;

  // 先检查当前文件内的方法返回类型
  if (chain.baseReceiverName === "this" || chain.baseReceiverTypeName === call.ownerTypeName) {
    const localMethod = analysis.methods.find((m) => m.name === chain.baseMethodName);
    if (localMethod?.returnTypeName && localMethod.returnTypeName !== "void") {
      return localMethod.returnTypeName;
    }
  }

  // 跨文件查找前驱方法的返回类型
  const basePath = await resolveJavaTypeFilePath(
    repositoryPath,
    fromRelativePath,
    analysis,
    chain.baseReceiverTypeName,
    io,
  );
  if (!basePath) return null;
  const loaded = await readAndAnalyzeCached(io, repositoryPath, basePath);
  if (!loaded) return null;
  const baseMethod = loaded.analysis.methods.find((m) => m.name === chain.baseMethodName);
  if (baseMethod?.returnTypeName && baseMethod.returnTypeName !== "void") {
    return baseMethod.returnTypeName;
  }
  return null;
}

/**
 * 在目标类/接口中定位方法声明行；若未直接声明则自动向上沿继承链查找。
 */
async function resolveMethodInTargetType(args: {
  repositoryPath: string;
  targetPath: string;
  targetContent: string;
  targetAnalysis: JavaFileAnalysis;
  targetType: JavaTypeDeclaration | undefined;
  receiverTypeName: string;
  methodName: string;
  argCount?: number;
  preferImplementation: boolean;
  io: JavaNavigationIo;
}): Promise<JavaNavigationResolution> {
  const {
    repositoryPath,
    targetPath,
    targetContent,
    targetAnalysis,
    targetType,
    receiverTypeName,
    methodName,
    argCount,
    preferImplementation,
    io,
  } = args;

  const directLine = findJavaMethodLineInSource(targetContent, methodName, argCount);
  const fqcnHint =
    targetAnalysis.packageName && targetType
      ? `${targetAnalysis.packageName}.${targetType.name}`
      : null;

  // 如果目标类型本身没声明该方法（例如 MyBatis Plus 的 `BaseMapperX.selectById`），沿继承链向上找
  if (directLine === null && targetType && (targetType.extendsTypes.length > 0 || targetType.implementsTypes.length > 0)) {
    const superMethodTargets = await findJavaSuperDeclarations(
      repositoryPath,
      targetPath,
      targetAnalysis,
      targetType,
      methodName,
      argCount,
      io,
    );
    // 也检查 MyBatis XML 中是否有该 statement（Mapper XML 可能直接定义语句）
    const implTargets =
      targetType.kind === "interface"
        ? await findJavaImplementations(
            repositoryPath,
            targetPath,
            targetType.name,
            {
              methodName,
              preferredParamCount: argCount,
              includeMapperXml: targetType.role === "mapper",
              fqcnHint,
            },
            io,
          )
        : [];
    const combined = dedupeAndSortTargets([...implTargets, ...superMethodTargets]);
    if (combined.length > 0) {
      return {
        headerTitle: `${receiverTypeName}.${methodName}`,
        targets: combined,
      };
    }
  }

  const methodLine = directLine ?? targetType?.lineNumber ?? 1;
  const lines = targetContent.split(/\r?\n/);

  const baseTarget: JavaNavigationTarget = {
    path: targetPath,
    line: methodLine,
    title: `${receiverTypeName}.${methodName}`,
    detail: dirname(targetPath),
    kind: targetType?.kind === "interface" ? "interface" : "definition",
    preview: lines[methodLine - 1]?.trim(),
  };

  if (targetType?.kind === "interface") {
    const implTargets = await findJavaImplementations(
      repositoryPath,
      targetPath,
      targetType.name,
      {
        methodName,
        preferredParamCount: argCount,
        includeMapperXml: targetType.role === "mapper",
        fqcnHint,
      },
      io,
    );
    if (preferImplementation && implTargets.length > 0) {
      return {
        headerTitle: `${targetType.name}.${methodName} 实现`,
        targets: implTargets,
      };
    }
    return {
      headerTitle: `${targetType.name}.${methodName}`,
      targets: dedupeAndSortTargets([...implTargets, baseTarget]),
    };
  }

  // 非接口类但有子类（如抽象基类），Cmd+Opt+Click 可直达子类实现
  if (preferImplementation && targetType) {
    const subImpls = await findJavaImplementations(
      repositoryPath,
      targetPath,
      targetType.name,
      { methodName, preferredParamCount: argCount, fqcnHint },
      io,
    );
    if (subImpls.length > 0) {
      return {
        headerTitle: `${targetType.name}.${methodName} 子类实现`,
        targets: subImpls,
      };
    }
  }

  return {
    headerTitle: `${receiverTypeName}.${methodName}`,
    targets: [baseTarget],
  };
}

/**
 * 统一解析 Java 编辑器中 Cmd/Ctrl+Click（或 Cmd/Ctrl+Alt+Click / ⌘B / ⌘⌥B）的目标列表。
 */
export async function resolveJavaNavigationAtPosition(args: {
  repositoryPath: string;
  fromRelativePath: string;
  analysis: JavaFileAnalysis;
  lineContent: string;
  lineNumber: number;
  column: number;
  preferImplementation?: boolean;
  io?: JavaNavigationIo;
}): Promise<JavaNavigationResolution | null> {
  const {
    repositoryPath,
    fromRelativePath,
    analysis,
    lineContent,
    lineNumber,
    column,
    preferImplementation = false,
    io = DEFAULT_IO,
  } = args;

  // 1) 点击在 import 语句上 → 跳转到目标类或静态成员声明行
  const hitImport = findJavaImportAtPosition(analysis, lineNumber, column);
  if (hitImport && !hitImport.isWildcard) {
    const fqcn = hitImport.isStatic
      ? hitImport.fqcn.split(".").slice(0, -1).join(".")
      : hitImport.fqcn;
    const targetTypeName = hitImport.isStatic
      ? (hitImport.fqcn.split(".").slice(-2, -1)[0] ?? hitImport.simpleName)
      : hitImport.simpleName;

    if (isKnownExternalJavaFqcn(hitImport.fqcn)) {
      return {
        headerTitle: hitImport.simpleName,
        targets: [],
        externalSymbol: {
          symbol: hitImport.simpleName,
          fqcn: hitImport.fqcn,
          isJdk: isJdkFqcn(hitImport.fqcn),
        },
      };
    }

    // 优先用 Rust 索引解析（跨 Maven 模块秒跳）
    if (canUseRustIndex(io)) {
      const indexed = await resolveJavaTypeFromIndex({
        root: repositoryPath,
        simpleName: targetTypeName,
        fqcnHint: fqcn,
        fromRelativePath: normalizeRelPath(fromRelativePath),
      });
      if (indexed?.path) {
        const loaded = await readAndAnalyzeCached(io, repositoryPath, indexed.path);
        const line = loaded
          ? hitImport.isStatic
            ? (findJavaMemberLineInSource(loaded.content, hitImport.simpleName) ?? indexed.line)
            : (findJavaTypeLineInSource(loaded.content, targetTypeName) ?? indexed.line)
          : indexed.line;
        return {
          headerTitle: hitImport.simpleName,
          targets: [
            {
              path: normalizeRelPath(indexed.path),
              line,
              title: hitImport.isStatic ? `${targetTypeName}.${hitImport.simpleName}` : targetTypeName,
              detail: dirname(indexed.path),
              kind: "definition",
            },
          ],
        };
      }
      return {
        headerTitle: hitImport.simpleName,
        targets: [],
        externalSymbol: {
          symbol: hitImport.simpleName,
          fqcn: hitImport.fqcn,
          isJdk: isJdkFqcn(hitImport.fqcn),
        },
      };
    }

    const candidates = resolveJvmImportCandidates(fromRelativePath, fqcn);
    for (const candidate of candidates) {
      const content = await readFileCached(io, repositoryPath, candidate);
      if (content !== null) {
        const line = hitImport.isStatic
          ? (findJavaMemberLineInSource(content, hitImport.simpleName) ?? 1)
          : (findJavaTypeLineInSource(content, targetTypeName) ?? 1);
        return {
          headerTitle: hitImport.simpleName,
          targets: [
            {
              path: normalizeRelPath(candidate),
              line,
              title: hitImport.isStatic ? `${targetTypeName}.${hitImport.simpleName}` : targetTypeName,
              detail: dirname(candidate),
              kind: "definition",
            },
          ],
        };
      }
    }
    const fallbackPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      targetTypeName,
      io,
    );
    if (fallbackPath) {
      const content = await readFileCached(io, repositoryPath, fallbackPath);
      const line = content
        ? hitImport.isStatic
          ? (findJavaMemberLineInSource(content, hitImport.simpleName) ?? 1)
          : (findJavaTypeLineInSource(content, targetTypeName) ?? 1)
        : 1;
      return {
        headerTitle: hitImport.simpleName,
        targets: [
          {
            path: fallbackPath,
            line,
            title: hitImport.simpleName,
            detail: dirname(fallbackPath),
            kind: "definition",
          },
        ],
      };
    }
    return {
      headerTitle: hitImport.simpleName,
      targets: [],
      externalSymbol: {
        symbol: hitImport.simpleName,
        fqcn: hitImport.fqcn,
        isJdk: isJdkFqcn(hitImport.fqcn),
      },
    };
  }

  // 2) 点击在注解上（`@MyCustomAnnotation` / `@Service`）
  const hitAnno = findJavaAnnotationAtPosition(analysis, lineNumber, column);
  if (hitAnno) {
    const ext = detectExternalSymbol(analysis, hitAnno.simpleName);
    if (ext) {
      return { headerTitle: hitAnno.rawName, targets: [], externalSymbol: ext };
    }
    const annoPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitAnno.simpleName,
      io,
    );
    if (annoPath) {
      const content = await readFileCached(io, repositoryPath, annoPath);
      const line = content ? (findJavaTypeLineInSource(content, hitAnno.simpleName) ?? 1) : 1;
      const lines = content ? content.split(/\r?\n/) : [];
      return {
        headerTitle: hitAnno.rawName,
        targets: [
          {
            path: annoPath,
            line,
            title: hitAnno.simpleName,
            detail: dirname(annoPath),
            kind: "definition",
            preview: lines[line - 1]?.trim(),
          },
        ],
      };
    }
    const importedFqcn = analysis.importBySimpleName.get(hitAnno.simpleName);
    if (importedFqcn) {
      return {
        headerTitle: hitAnno.rawName,
        targets: [],
        externalSymbol: { symbol: hitAnno.simpleName, fqcn: importedFqcn, isJdk: isJdkFqcn(importedFqcn) },
      };
    }
    return null;
  }

  // 3) 点击在方法调用 / 方法引用上（含链式调用 `a.getB().doC()` 与静态导入方法）
  const hitCall = findJavaMethodCallAtPosition(analysis, lineNumber, column);
  if (hitCall) {
    // 3a) 当前文件内部方法调用
    if (
      !hitCall.chainedReceiverCall &&
      (hitCall.receiverName === null ||
        hitCall.receiverName === "this" ||
        hitCall.receiverTypeName === hitCall.ownerTypeName)
    ) {
      const matchingLocals = analysis.methods.filter(
        (m) =>
          m.name === hitCall.methodName &&
          (!hitCall.ownerTypeName || m.ownerTypeName === hitCall.ownerTypeName),
      );
      const localMethod =
        (hitCall.argCount !== undefined
          ? matchingLocals.find((m) => m.parameters.length === hitCall.argCount)
          : undefined) ?? matchingLocals[0];

      if (localMethod) {
        return {
          headerTitle: `${localMethod.ownerTypeName}.${localMethod.name}`,
          targets: [
            {
              path: normalizeRelPath(fromRelativePath),
              line: localMethod.lineNumber,
              column: localMethod.nameRange.startColumn,
              title: `${localMethod.ownerTypeName}.${localMethod.name}`,
              detail: dirname(fromRelativePath),
              kind: "definition",
            },
          ],
        };
      }

      // 检查静态导入方法 `import static com.foo.Utils.helper;`
      const staticImp = analysis.staticImports.find((si) => si.memberName === hitCall.methodName);
      if (staticImp) {
        if (isKnownExternalJavaFqcn(staticImp.ownerFqcn)) {
          return {
            headerTitle: `${staticImp.ownerSimpleName}.${staticImp.memberName}`,
            targets: [],
            externalSymbol: {
              symbol: staticImp.memberName,
              fqcn: `${staticImp.ownerFqcn}.${staticImp.memberName}`,
              isJdk: isJdkFqcn(staticImp.ownerFqcn),
            },
          };
        }
        const staticOwnerPath = await resolveJavaTypeFilePath(
          repositoryPath,
          fromRelativePath,
          analysis,
          staticImp.ownerSimpleName,
          io,
        );
        if (staticOwnerPath) {
          const loaded = await readAndAnalyzeCached(io, repositoryPath, staticOwnerPath);
          if (loaded) {
            const line =
              findJavaMemberLineInSource(loaded.content, hitCall.methodName, hitCall.argCount) ?? 1;
            const lines = loaded.content.split(/\r?\n/);
            return {
              headerTitle: `${staticImp.ownerSimpleName}.${hitCall.methodName}`,
              targets: [
                {
                  path: staticOwnerPath,
                  line,
                  title: `${staticImp.ownerSimpleName}.${hitCall.methodName}`,
                  detail: dirname(staticOwnerPath),
                  kind: "definition",
                  preview: lines[line - 1]?.trim(),
                },
              ],
            };
          }
        }
      }

      // 本地找不到 → 尝试父类/接口
      const ownerType = analysis.types.find((t) => t.name === hitCall.ownerTypeName);
      if (ownerType) {
        const superTargets = await findJavaSuperDeclarations(
          repositoryPath,
          fromRelativePath,
          analysis,
          ownerType,
          hitCall.methodName,
          hitCall.argCount,
          io,
        );
        if (superTargets.length > 0) {
          return { headerTitle: hitCall.methodName, targets: superTargets };
        }
      }
    }

    // 3b) 跨类方法调用（含链式调用推断）
    const effectiveReceiverType = await resolveEffectiveCallReceiverType(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitCall,
      io,
    );
    if (effectiveReceiverType) {
      const ext = detectExternalSymbol(analysis, effectiveReceiverType);
      if (ext) {
        return {
          headerTitle: `${effectiveReceiverType}.${hitCall.methodName}`,
          targets: [],
          externalSymbol: {
            symbol: `${effectiveReceiverType}.${hitCall.methodName}`,
            fqcn: `${ext.fqcn}#${hitCall.methodName}`,
            isJdk: ext.isJdk,
          },
        };
      }
      const targetPath = await resolveJavaTypeFilePath(
        repositoryPath,
        fromRelativePath,
        analysis,
        effectiveReceiverType,
        io,
      );
      if (targetPath) {
        const loaded = await readAndAnalyzeCached(io, repositoryPath, targetPath);
        if (loaded) {
          const targetType =
            loaded.analysis.types.find((t) => t.name === effectiveReceiverType) ??
            loaded.analysis.types[0];
          return resolveMethodInTargetType({
            repositoryPath,
            targetPath,
            targetContent: loaded.content,
            targetAnalysis: loaded.analysis,
            targetType,
            receiverTypeName: effectiveReceiverType,
            methodName: hitCall.methodName,
            argCount: hitCall.argCount,
            preferImplementation,
            io,
          });
        }
      }
    }
  }

  // 4) 点击在静态/成员常量访问上（如 `UserTypeEnum.ADMIN`、`Constants.KEY`、`dto.userId`）
  const hitMember = findJavaMemberAccessAtPosition(analysis, lineNumber, column);
  if (hitMember && hitMember.receiverTypeName) {
    const ext = detectExternalSymbol(analysis, hitMember.receiverTypeName);
    if (ext) {
      return {
        headerTitle: `${hitMember.receiverTypeName}.${hitMember.memberName}`,
        targets: [],
        externalSymbol: {
          symbol: `${hitMember.receiverTypeName}.${hitMember.memberName}`,
          fqcn: `${ext.fqcn}.${hitMember.memberName}`,
          isJdk: ext.isJdk,
        },
      };
    }
    const targetPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitMember.receiverTypeName,
      io,
    );
    if (targetPath) {
      const content = await readFileCached(io, repositoryPath, targetPath);
      if (content) {
        const memberLine =
          findJavaMemberLineInSource(content, hitMember.memberName) ??
          findJavaTypeLineInSource(content, hitMember.receiverTypeName) ??
          1;
        const lines = content.split(/\r?\n/);
        return {
          headerTitle: `${hitMember.receiverTypeName}.${hitMember.memberName}`,
          targets: [
            {
              path: targetPath,
              line: memberLine,
              title: `${hitMember.receiverTypeName}.${hitMember.memberName}`,
              detail: dirname(targetPath),
              kind: "definition",
              preview: lines[memberLine - 1]?.trim(),
            },
          ],
        };
      }
    }
  }

  // 5) 点击在方法声明名上 → 自由跳转：实现类 / 接口 / Mapper XML / Controller 等调用方
  const hitMethodDecl = findJavaMethodDeclAtPosition(analysis, lineNumber, column);
  if (hitMethodDecl) {
    if (preferImplementation && hitMethodDecl.ownerTypeKind === "interface") {
      const fqcnHint = analysis.packageName
        ? `${analysis.packageName}.${hitMethodDecl.ownerTypeName}`
        : null;
      const impls = await findJavaImplementations(
        repositoryPath,
        fromRelativePath,
        hitMethodDecl.ownerTypeName,
        {
          methodName: hitMethodDecl.name,
          preferredParamCount: hitMethodDecl.parameters.length,
          includeMapperXml: hitMethodDecl.ownerRole === "mapper",
          fqcnHint,
        },
        io,
      );
      if (impls.length > 0) {
        return { headerTitle: `${hitMethodDecl.ownerTypeName}.${hitMethodDecl.name} 实现`, targets: impls };
      }
    }
    return resolveMethodDeclRelatedTargets(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitMethodDecl,
      io,
    );
  }

  // 6) 点击在类/接口声明名上 → 接口找实现类，实现类找接口，同时在 Cmd+Click 时补齐子类/引用
  const hitTypeDecl = findJavaTypeDeclAtPosition(analysis, lineNumber, column);
  if (hitTypeDecl) {
    const fqcnHint = analysis.packageName ? `${analysis.packageName}.${hitTypeDecl.name}` : null;
    if (preferImplementation) {
      const impls = await findJavaImplementations(
        repositoryPath,
        fromRelativePath,
        hitTypeDecl.name,
        { includeMapperXml: hitTypeDecl.role === "mapper", fqcnHint },
        io,
      );
      if (impls.length > 0) {
        return { headerTitle: `${hitTypeDecl.name} 实现类 / 子类`, targets: impls };
      }
      return null;
    }

    if (hitTypeDecl.kind === "interface") {
      const impls = await findJavaImplementations(
        repositoryPath,
        fromRelativePath,
        hitTypeDecl.name,
        { includeMapperXml: hitTypeDecl.role === "mapper", fqcnHint },
        io,
      );
      if (impls.length > 0) {
        return { headerTitle: `${hitTypeDecl.name} 实现类`, targets: impls };
      }
    } else if (hitTypeDecl.implementsTypes.length > 0 || hitTypeDecl.extendsTypes.length > 0) {
      const supers = await findJavaSuperDeclarations(
        repositoryPath,
        fromRelativePath,
        analysis,
        hitTypeDecl,
        undefined,
        undefined,
        io,
      );
      if (supers.length > 0) {
        return { headerTitle: `${hitTypeDecl.name} 接口 / 父类`, targets: supers };
      }
    }
    // 普通类 / DTO / Enum：点击声明名时像 IDEA 一样展示所有引用位置
    const usages = await findJavaSymbolUsages(
      repositoryPath,
      fromRelativePath,
      hitTypeDecl.name,
      "type",
      hitTypeDecl.lineNumber,
      io,
    );
    if (usages.length > 0) {
      return { headerTitle: `${hitTypeDecl.name} 引用位置`, targets: usages };
    }
    return null;
  }

  // 7) 点击在当前文件的参数 / 局部变量 / 字段 / 静态导入 / 类型引用上
  const ident = extractIdentifierAtColumn(lineContent, column);
  const word = ident?.word ?? "";
  if (!word) return null;

  const { enclosingMethod } = findJavaEnclosingContext(analysis, lineNumber);

  // 7a) 参数引用 -> 跳到方法签名参数声明
  if (enclosingMethod) {
    const param = enclosingMethod.parameters.find((p) => p.name === word);
    if (param && !isPositionInRange(param.nameRange, lineNumber, column)) {
      return {
        headerTitle: param.name,
        targets: [
          {
            path: normalizeRelPath(fromRelativePath),
            line: param.nameRange.startLineNumber,
            column: param.nameRange.startColumn,
            title: `${param.typeName} ${param.name}`,
            detail: "方法参数",
            kind: "definition",
          },
        ],
      };
    }

    // 7b) 局部变量引用 -> 跳到局部变量声明行
    const localVar = analysis.localVars.find(
      (v) =>
        v.name === word &&
        lineNumber >= v.scopeStartLineNumber &&
        lineNumber <= v.scopeEndLineNumber &&
        !isPositionInRange(v.nameRange, lineNumber, column),
    );
    if (localVar) {
      return {
        headerTitle: localVar.name,
        targets: [
          {
            path: normalizeRelPath(fromRelativePath),
            line: localVar.lineNumber,
            column: localVar.nameRange.startColumn,
            title: `${localVar.typeName} ${localVar.name}`,
            detail: "局部变量",
            kind: "definition",
          },
        ],
      };
    }
  }

  // 7c) 字段引用 / 字段声明
  const field = analysis.fields.find((f) => f.name === word);
  if (field) {
    if (!isPositionInRange(field.nameRange, lineNumber, column)) {
      return {
        headerTitle: field.name,
        targets: [
          {
            path: normalizeRelPath(fromRelativePath),
            line: field.lineNumber,
            column: field.nameRange.startColumn,
            title: `${field.typeName} ${field.name}`,
            detail: "类字段",
            kind: "definition",
          },
        ],
      };
    }
    // 点击在字段声明名上 → 查找本文件/仓库内该字段的引用
    const usages = await findJavaSymbolUsages(
      repositoryPath,
      fromRelativePath,
      field.name,
      "field",
      field.lineNumber,
      io,
    );
    if (usages.length > 0) {
      return { headerTitle: `${field.name} 引用位置`, targets: usages };
    }
  }

  // 7d) 静态导入常量/成员（`import static com.foo.Constants.BAR;`）
  const staticImp = analysis.staticImports.find((si) => si.memberName === word);
  if (staticImp) {
    if (isKnownExternalJavaFqcn(staticImp.ownerFqcn)) {
      return {
        headerTitle: word,
        targets: [],
        externalSymbol: {
          symbol: word,
          fqcn: `${staticImp.ownerFqcn}.${word}`,
          isJdk: isJdkFqcn(staticImp.ownerFqcn),
        },
      };
    }
    const ownerPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      staticImp.ownerSimpleName,
      io,
    );
    if (ownerPath) {
      const content = await readFileCached(io, repositoryPath, ownerPath);
      const line = content ? (findJavaMemberLineInSource(content, word) ?? 1) : 1;
      const lines = content ? content.split(/\r?\n/) : [];
      return {
        headerTitle: `${staticImp.ownerSimpleName}.${word}`,
        targets: [
          {
            path: ownerPath,
            line,
            title: `${staticImp.ownerSimpleName}.${word}`,
            detail: dirname(ownerPath),
            kind: "definition",
            preview: lines[line - 1]?.trim(),
          },
        ],
      };
    }
  }

  // 8) 点击在任意 PascalCase 类型/接口名上 → 跳转到对应 `.java` 文件的类声明行（Cmd+Opt+Click 可直达实现类）
  if (isNavigableTypeIdentifier(word)) {
    const ext = detectExternalSymbol(analysis, word);
    if (ext) {
      return { headerTitle: word, targets: [], externalSymbol: ext };
    }

    if (preferImplementation) {
      const fqcnHint = analysis.importBySimpleName.get(word) ?? null;
      const impls = await findJavaImplementations(
        repositoryPath,
        fromRelativePath,
        word,
        { fqcnHint },
        io,
      );
      if (impls.length > 0) {
        return { headerTitle: `${word} 实现类`, targets: impls };
      }
    }

    const targetPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      word,
      io,
    );
    if (targetPath) {
      const content = await readFileCached(io, repositoryPath, targetPath);
      const line = content ? (findJavaTypeLineInSource(content, word) ?? 1) : 1;
      const lines = content ? content.split(/\r?\n/) : [];
      return {
        headerTitle: word,
        targets: [
          {
            path: targetPath,
            line,
            title: word,
            detail: dirname(targetPath),
            kind: "definition",
            preview: lines[line - 1]?.trim(),
          },
        ],
      };
    }

    const importedFqcn = analysis.importBySimpleName.get(word);
    if (importedFqcn) {
      return {
        headerTitle: word,
        targets: [],
        externalSymbol: { symbol: word, fqcn: importedFqcn, isJdk: isJdkFqcn(importedFqcn) },
      };
    }
  }

  return null;
}

/**
 * IDEA ⌘U / Ctrl+U：从当前光标所在方法或类跳转到父接口 / 父类声明。
 */
export async function resolveJavaSuperAtPosition(args: {
  repositoryPath: string;
  fromRelativePath: string;
  analysis: JavaFileAnalysis;
  lineNumber: number;
  io?: JavaNavigationIo;
}): Promise<JavaNavigationResolution | null> {
  const { repositoryPath, fromRelativePath, analysis, lineNumber, io = DEFAULT_IO } = args;
  const { enclosingType, enclosingMethod } = findJavaEnclosingContext(analysis, lineNumber);
  const targetType = enclosingType ?? analysis.types[0];
  if (!targetType) return null;

  if (enclosingMethod && enclosingMethod.ownerTypeName === targetType.name) {
    const supers = await findJavaSuperDeclarations(
      repositoryPath,
      fromRelativePath,
      analysis,
      targetType,
      enclosingMethod.name,
      enclosingMethod.parameters.length,
      io,
    );
    if (supers.length > 0) {
      return {
        headerTitle: `${targetType.name}.${enclosingMethod.name} 父声明`,
        targets: supers,
      };
    }
  }

  const typeSupers = await findJavaSuperDeclarations(
    repositoryPath,
    fromRelativePath,
    analysis,
    targetType,
    undefined,
    undefined,
    io,
  );
  if (typeSupers.length > 0) {
    return {
      headerTitle: `${targetType.name} 接口 / 父类`,
      targets: typeSupers,
    };
  }
  return null;
}

/**
 * IDEA ⌥F7 / Alt+F7：查找光标所在方法、类型或字段在全仓库的引用位置。
 */
export async function resolveJavaUsagesAtPosition(args: {
  repositoryPath: string;
  fromRelativePath: string;
  analysis: JavaFileAnalysis;
  lineContent: string;
  lineNumber: number;
  column: number;
  io?: JavaNavigationIo;
}): Promise<JavaNavigationResolution | null> {
  const { repositoryPath, fromRelativePath, analysis, lineContent, lineNumber, column, io = DEFAULT_IO } = args;

  const hitMethodDecl = findJavaMethodDeclAtPosition(analysis, lineNumber, column);
  if (hitMethodDecl) {
    const usages = await findJavaSymbolUsages(
      repositoryPath,
      fromRelativePath,
      hitMethodDecl.name,
      "method",
      hitMethodDecl.lineNumber,
      io,
    );
    return { headerTitle: `${hitMethodDecl.ownerTypeName}.${hitMethodDecl.name} 引用`, targets: usages };
  }

  const hitCall = findJavaMethodCallAtPosition(analysis, lineNumber, column);
  if (hitCall) {
    const usages = await findJavaSymbolUsages(
      repositoryPath,
      fromRelativePath,
      hitCall.methodName,
      "method",
      undefined,
      io,
    );
    return { headerTitle: `${hitCall.methodName} 引用`, targets: usages };
  }

  const hitTypeDecl = findJavaTypeDeclAtPosition(analysis, lineNumber, column);
  if (hitTypeDecl) {
    const usages = await findJavaSymbolUsages(
      repositoryPath,
      fromRelativePath,
      hitTypeDecl.name,
      "type",
      hitTypeDecl.lineNumber,
      io,
    );
    return { headerTitle: `${hitTypeDecl.name} 引用`, targets: usages };
  }

  const ident = extractIdentifierAtColumn(lineContent, column);
  const word = ident?.word ?? "";
  if (!word) return null;

  const field = analysis.fields.find((f) => f.name === word);
  if (field) {
    const usages = await findJavaSymbolUsages(
      repositoryPath,
      fromRelativePath,
      field.name,
      "field",
      field.lineNumber,
      io,
    );
    return { headerTitle: `${field.name} 引用`, targets: usages };
  }

  if (isNavigableTypeIdentifier(word)) {
    const usages = await findJavaSymbolUsages(
      repositoryPath,
      fromRelativePath,
      word,
      "type",
      undefined,
      io,
    );
    return { headerTitle: `${word} 引用`, targets: usages };
  }

  return null;
}

/**
 * IDEA 风格快速悬停文档（HoverProvider）：展示符号签名、包路径、Javadoc 摘要与快捷键提示。
 */
export async function resolveJavaHoverAtPosition(args: {
  repositoryPath: string;
  fromRelativePath: string;
  analysis: JavaFileAnalysis;
  lineContent: string;
  lineNumber: number;
  column: number;
  isMac?: boolean;
  io?: JavaNavigationIo;
}): Promise<JavaHoverInfo | null> {
  const {
    repositoryPath,
    fromRelativePath,
    analysis,
    lineContent,
    lineNumber,
    column,
    isMac = true,
    io = DEFAULT_IO,
  } = args;

  const modKey = isMac ? "⌘" : "Ctrl";
  const implKey = isMac ? "⌘⌥" : "Ctrl+Alt";

  // 1) import 悬停
  const hitImport = findJavaImportAtPosition(analysis, lineNumber, column);
  if (hitImport && !hitImport.isWildcard) {
    if (isKnownExternalJavaFqcn(hitImport.fqcn)) {
      const label = isJdkFqcn(hitImport.fqcn) ? "JDK 标准库" : "外部依赖";
      return {
        range: hitImport.range,
        markdown: `\`\`\`java\n${hitImport.fqcn}\n\`\`\`\n*${label}（非当前仓库源码）*`,
      };
    }
    const targetPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitImport.simpleName,
      io,
    );
    if (targetPath) {
      const loaded = await readAndAnalyzeCached(io, repositoryPath, targetPath);
      const t = loaded?.analysis.types.find((x) => x.name === hitImport.simpleName) ?? loaded?.analysis.types[0];
      const sig = t?.headerSignature ?? hitImport.fqcn;
      const doc = t?.javadoc ? `\n\n${t.javadoc}` : "";
      return {
        range: hitImport.range,
        markdown: `\`\`\`java\n${sig}\n\`\`\`\n\`${hitImport.fqcn}\`${doc}\n\n*${modKey}+点击 跳转定义*`,
      };
    }
    return {
      range: hitImport.range,
      markdown: `\`\`\`java\n${hitImport.fqcn}\n\`\`\`\n*外部依赖（非当前仓库源码）*`,
    };
  }

  // 2) 方法调用悬停
  const hitCall = findJavaMethodCallAtPosition(analysis, lineNumber, column);
  if (hitCall) {
    const receiverType = await resolveEffectiveCallReceiverType(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitCall,
      io,
    );
    if (receiverType) {
      const ext = detectExternalSymbol(analysis, receiverType);
      if (ext) {
        return {
          range: hitCall.nameRange,
          markdown: `\`\`\`java\n${receiverType}.${hitCall.methodName}(...)\n\`\`\`\n\`${ext.fqcn}\` · *${ext.isJdk ? "JDK 标准库" : "外部依赖"}*`,
        };
      }
      const targetPath = await resolveJavaTypeFilePath(
        repositoryPath,
        fromRelativePath,
        analysis,
        receiverType,
        io,
      );
      if (targetPath) {
        const loaded = await readAndAnalyzeCached(io, repositoryPath, targetPath);
        if (loaded) {
          const matches = loaded.analysis.methods.filter((m) => m.name === hitCall.methodName);
          const matched =
            (hitCall.argCount !== undefined
              ? matches.find((m) => m.parameters.length === hitCall.argCount)
              : undefined) ?? matches[0];
          const targetType =
            loaded.analysis.types.find((t) => t.name === receiverType) ?? loaded.analysis.types[0];
          const sig = matched?.signature ?? `${receiverType}.${hitCall.methodName}(...)`;
          const doc = matched?.javadoc ? `\n\n${matched.javadoc}` : "";
          const pkgPrefix = loaded.analysis.packageName ? `${loaded.analysis.packageName}.` : "";
          const actionHint =
            targetType?.kind === "interface"
              ? `${modKey}+点击 跳转定义/实现 · ${implKey}+点击 直达实现`
              : `${modKey}+点击 跳转定义`;
          return {
            range: hitCall.nameRange,
            markdown: `\`\`\`java\n${sig}\n\`\`\`\n\`${pkgPrefix}${receiverType}\`${doc}\n\n*${actionHint}*`,
          };
        }
      }
    }
    return null;
  }

  // 3) 方法声明悬停
  const hitMethodDecl = findJavaMethodDeclAtPosition(analysis, lineNumber, column);
  if (hitMethodDecl) {
    const doc = hitMethodDecl.javadoc ? `\n\n${hitMethodDecl.javadoc}` : "";
    const hint =
      hitMethodDecl.ownerTypeKind === "interface"
        ? `${modKey}+点击 查看实现与调用 · ${implKey}+点击 直达实现 · ${isMac ? "⌥F7" : "Alt+F7"} 查找引用`
        : `${modKey}+点击 查看接口与调用 · ${modKey}U 跳转父方法 · ${isMac ? "⌥F7" : "Alt+F7"} 查找引用`;
    return {
      range: hitMethodDecl.nameRange,
      markdown: `\`\`\`java\n${hitMethodDecl.signature}\n\`\`\`${doc}\n\n*${hint}*`,
    };
  }

  // 4) 类型声明悬停
  const hitTypeDecl = findJavaTypeDeclAtPosition(analysis, lineNumber, column);
  if (hitTypeDecl) {
    const pkg = analysis.packageName ? `\`${analysis.packageName}.${hitTypeDecl.name}\`` : `\`${hitTypeDecl.name}\``;
    const doc = hitTypeDecl.javadoc ? `\n\n${hitTypeDecl.javadoc}` : "";
    const hint =
      hitTypeDecl.kind === "interface"
        ? `${modKey}+点击 查看实现类 · ${isMac ? "⌥F7" : "Alt+F7"} 查找引用`
        : `${modKey}+点击 查看接口/引用 · ${modKey}U 跳转父类`;
    return {
      range: hitTypeDecl.nameRange,
      markdown: `\`\`\`java\n${hitTypeDecl.headerSignature ?? `${hitTypeDecl.kind} ${hitTypeDecl.name}`}\n\`\`\`\n${pkg}${doc}\n\n*${hint}*`,
    };
  }

  // 5) 注解悬停
  const hitAnno = findJavaAnnotationAtPosition(analysis, lineNumber, column);
  if (hitAnno) {
    const ext = detectExternalSymbol(analysis, hitAnno.simpleName);
    if (ext) {
      return {
        range: hitAnno.range,
        markdown: `\`\`\`java\n${hitAnno.rawName}\n\`\`\`\n\`${ext.fqcn}\` · *${ext.isJdk ? "JDK 注解" : "外部依赖注解"}*`,
      };
    }
    const targetPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitAnno.simpleName,
      io,
    );
    if (targetPath) {
      const loaded = await readAndAnalyzeCached(io, repositoryPath, targetPath);
      const t = loaded?.analysis.types.find((x) => x.name === hitAnno.simpleName);
      const doc = t?.javadoc ? `\n\n${t.javadoc}` : "";
      return {
        range: hitAnno.range,
        markdown: `\`\`\`java\n${t?.headerSignature ?? `@interface ${hitAnno.simpleName}`}\n\`\`\`${doc}\n\n*${modKey}+点击 跳转注解定义*`,
      };
    }
    return null;
  }

  // 6) 字段 / 参数 / 局部变量 / 类型引用
  const ident = extractIdentifierAtColumn(lineContent, column);
  const word = ident?.word ?? "";
  if (!word) return null;
  const wordRange: IRange = {
    startLineNumber: lineNumber,
    startColumn: ident!.start + 1,
    endLineNumber: lineNumber,
    endColumn: ident!.end + 1,
  };

  const { enclosingMethod } = findJavaEnclosingContext(analysis, lineNumber);
  if (enclosingMethod) {
    const param = enclosingMethod.parameters.find((p) => p.name === word);
    if (param) {
      return {
        range: wordRange,
        markdown: `\`\`\`java\n(parameter) ${param.typeName} ${param.name}\n\`\`\`\n方法 \`${enclosingMethod.name}\` 参数 · *${modKey}+点击 定位声明*`,
      };
    }
    const localVar = analysis.localVars.find(
      (v) =>
        v.name === word &&
        lineNumber >= v.scopeStartLineNumber &&
        lineNumber <= v.scopeEndLineNumber,
    );
    if (localVar) {
      return {
        range: wordRange,
        markdown: `\`\`\`java\n(local) ${localVar.typeName} ${localVar.name}\n\`\`\`\n第 ${localVar.lineNumber} 行声明 · *${modKey}+点击 定位声明*`,
      };
    }
  }

  const field = analysis.fields.find((f) => f.name === word);
  if (field) {
    const annos = field.annotations.length > 0 ? field.annotations.map((a) => `@${a}`).join(" ") + " " : "";
    const doc = field.javadoc ? `\n\n${field.javadoc}` : "";
    return {
      range: wordRange,
      markdown: `\`\`\`java\n${annos}${field.signature}\n\`\`\`\n\`${field.ownerTypeName}\` 字段（第 ${field.lineNumber} 行）${doc}`,
    };
  }

  if (isNavigableTypeIdentifier(word)) {
    const ext = detectExternalSymbol(analysis, word);
    if (ext) {
      return {
        range: wordRange,
        markdown: `\`\`\`java\n${ext.fqcn}\n\`\`\`\n*${ext.isJdk ? "JDK 标准库" : "外部依赖"}*`,
      };
    }
    const targetPath = await resolveJavaTypeFilePath(
      repositoryPath,
      fromRelativePath,
      analysis,
      word,
      io,
    );
    if (targetPath) {
      const loaded = await readAndAnalyzeCached(io, repositoryPath, targetPath);
      const t = loaded?.analysis.types.find((x) => x.name === word) ?? loaded?.analysis.types[0];
      const pkg = loaded?.analysis.packageName ? `${loaded.analysis.packageName}.${word}` : word;
      const doc = t?.javadoc ? `\n\n${t.javadoc}` : "";
      const actionHint =
        t?.kind === "interface"
          ? `${modKey}+点击 跳转接口 · ${implKey}+点击 直达实现`
          : `${modKey}+点击 跳转定义`;
      return {
        range: wordRange,
        markdown: `\`\`\`java\n${t?.headerSignature ?? word}\n\`\`\`\n\`${pkg}\`${doc}\n\n*${actionHint}*`,
      };
    }
  }

  return null;
}

/**
 * 查找方法声明对应的关联目标（实现方法、接口方法、Mapper XML、Controller/Service 调用方）。
 */
export async function resolveMethodDeclRelatedTargets(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: JavaFileAnalysis,
  method: JavaMethodDeclaration,
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<JavaNavigationResolution | null> {
  const ownerType = analysis.types.find((t) => t.name === method.ownerTypeName);
  const fqcnHint = analysis.packageName ? `${analysis.packageName}.${method.ownerTypeName}` : null;

  const [impls, supers, usages] = await Promise.all([
    method.ownerTypeKind === "interface"
      ? findJavaImplementations(
          repositoryPath,
          fromRelativePath,
          method.ownerTypeName,
          {
            methodName: method.name,
            preferredParamCount: method.parameters.length,
            includeMapperXml: method.ownerRole === "mapper",
            fqcnHint,
          },
          io,
        )
      : Promise.resolve([]),
    method.ownerTypeKind !== "interface" && ownerType
      ? findJavaSuperDeclarations(
          repositoryPath,
          fromRelativePath,
          analysis,
          ownerType,
          method.name,
          method.parameters.length,
          io,
        )
      : Promise.resolve([]),
    findJavaMethodUsages(repositoryPath, fromRelativePath, method.name, method.lineNumber, io),
  ]);

  const targets = dedupeAndSortTargets([...impls, ...supers, ...usages]);
  if (targets.length === 0) return null;
  return {
    headerTitle: `${method.ownerTypeName}.${method.name}`,
    targets,
  };
}
