import { readProjectRelativeFile } from "./projectRelativeFiles";
import {
  searchRepositoryFileContents,
  searchRepositoryFiles,
  type RepositoryExplorerEntry,
  type RepositoryFileContentMatch,
} from "./repositoryFiles";
import {
  analyzeJavaSource,
  findJavaImportAtPosition,
  findJavaMethodCallAtPosition,
  findJavaMethodDeclAtPosition,
  findJavaMethodLineInSource,
  findJavaTypeDeclAtPosition,
  findJavaTypeLineInSource,
  findMyBatisXmlStatementLine,
  isPositionInRange,
  type JavaFileAnalysis,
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
  title: string;
  detail: string;
  kind: JavaNavigationTargetKind;
  preview?: string;
}

export interface JavaNavigationResolution {
  headerTitle: string;
  targets: JavaNavigationTarget[];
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

/** 简单文件读取缓存（TTL 15s），避免短时间内重复读取同一目标 Java 文件。 */
const fileReadCache = new Map<string, { content: string; expiresAt: number }>();
const FILE_CACHE_TTL_MS = 15_000;
const MAX_FILE_CACHE_ENTRIES = 80;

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
 * 将 Java 类型简单名（如 `CodegenService`）解析为仓库内 `.java` 相对路径。
 * 优先级：显式 import FQCN → 同包目录 → 通配符 import → 仓库文件名搜索（同模块优先）。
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

  // 1) 显式 import FQCN
  const importedFqcn = analysis.importBySimpleName.get(trimmed);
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
  if (exactHits.length === 1) return exactHits[0]!;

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
  },
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<JavaNavigationTarget[]> {
  const methodName = options?.methodName;
  const preferredParamCount = options?.preferredParamCount;
  const includeMapperXml =
    options?.includeMapperXml ?? /(?:Mapper|Dao)$/i.test(interfaceName);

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
 * 从实现类/子类跳转到父接口或父类（及对应方法声明行）。
 */
export async function findJavaSuperDeclarations(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: JavaFileAnalysis,
  typeDecl: JavaTypeDeclaration,
  methodName?: string,
  preferredParamCount?: number,
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<JavaNavigationTarget[]> {
  const superNames = Array.from(new Set([...typeDecl.implementsTypes, ...typeDecl.extendsTypes]));
  if (superNames.length === 0) return [];

  const resolved = await Promise.all(
    superNames.map(async (superName) => {
      const path = await resolveJavaTypeFilePath(
        repositoryPath,
        fromRelativePath,
        analysis,
        superName,
        io,
      );
      if (!path) return null;
      const content = await readFileCached(io, repositoryPath, path);
      if (!content) return null;
      const superAnalysis = analyzeJavaSource(content);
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
        }
      }
      const lines = content.split(/\r?\n/);
      return {
        path,
        line,
        title,
        detail: dirname(path),
        kind: (isInterface ? "interface" : "superclass") as JavaNavigationTargetKind,
        preview: lines[line - 1]?.trim(),
      } as JavaNavigationTarget;
    }),
  );

  return dedupeAndSortTargets(resolved.filter((item): item is JavaNavigationTarget => item !== null));
}

/**
 * 查找指定方法在仓库中的调用方（Controller / Service / ServiceImpl / Mapper 等）。
 */
export async function findJavaMethodUsages(
  repositoryPath: string,
  fromRelativePath: string,
  methodName: string,
  excludeLine?: number,
  io: JavaNavigationIo = DEFAULT_IO,
): Promise<JavaNavigationTarget[]> {
  const normalizedFrom = normalizeRelPath(fromRelativePath);
  const hits = await io.searchContents(repositoryPath, `.${methodName}(`);

  const targets: JavaNavigationTarget[] = [];
  for (const hit of hits) {
    if (!/\.(?:java|kt)$/i.test(hit.path)) continue;
    const norm = normalizeRelPath(hit.path);
    if (norm === normalizedFrom && excludeLine !== undefined && hit.line === excludeLine) {
      continue;
    }
    const trimmedPreview = hit.preview.trim();
    // 排除明显注释行
    if (trimmedPreview.startsWith("//") || trimmedPreview.startsWith("*")) continue;

    const kind = classifyPathKind(norm);
    targets.push({
      path: norm,
      line: hit.line,
      title: `${basename(norm).replace(/\.(?:java|kt)$/i, "")}:${hit.line}`,
      detail: dirname(norm),
      kind,
      preview: trimmedPreview,
    });
  }

  return dedupeAndSortTargets(targets).slice(0, 30);
}

/**
 * 统一解析 Java 编辑器中 Cmd/Ctrl+Click（或 Cmd/Ctrl+Alt+Click）的目标列表。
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

  // 1) 点击在 import 语句上 → 跳转到目标类声明行
  const hitImport = findJavaImportAtPosition(analysis, lineNumber, column);
  if (hitImport && !hitImport.isWildcard) {
    const fqcn = hitImport.isStatic
      ? hitImport.fqcn.split(".").slice(0, -1).join(".")
      : hitImport.fqcn;
    const candidates = resolveJvmImportCandidates(fromRelativePath, fqcn);
    for (const candidate of candidates) {
      const content = await readFileCached(io, repositoryPath, candidate);
      if (content !== null) {
        const line = findJavaTypeLineInSource(content, hitImport.simpleName) ?? 1;
        return {
          headerTitle: hitImport.simpleName,
          targets: [
            {
              path: normalizeRelPath(candidate),
              line,
              title: hitImport.simpleName,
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
      hitImport.simpleName,
      io,
    );
    if (fallbackPath) {
      const content = await readFileCached(io, repositoryPath, fallbackPath);
      const line = content ? (findJavaTypeLineInSource(content, hitImport.simpleName) ?? 1) : 1;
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
    return null;
  }

  // 2) 点击在方法调用上（如 `codegenService.createCodegenList(...)`、`codegenTableMapper.selectById(...)`、`this.validate(...)`）
  const hitCall = findJavaMethodCallAtPosition(analysis, lineNumber, column);
  if (hitCall) {
    // 2a) 当前文件内部方法调用
    if (
      hitCall.receiverName === null ||
      hitCall.receiverName === "this" ||
      hitCall.receiverTypeName === hitCall.ownerTypeName
    ) {
      const localMethod = analysis.methods.find(
        (m) =>
          m.name === hitCall.methodName &&
          (!hitCall.ownerTypeName || m.ownerTypeName === hitCall.ownerTypeName),
      );
      if (localMethod) {
        return {
          headerTitle: `${localMethod.ownerTypeName}.${localMethod.name}`,
          targets: [
            {
              path: normalizeRelPath(fromRelativePath),
              line: localMethod.lineNumber,
              title: `${localMethod.ownerTypeName}.${localMethod.name}`,
              detail: dirname(fromRelativePath),
              kind: "definition",
            },
          ],
        };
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
          undefined,
          io,
        );
        if (superTargets.length > 0) {
          return { headerTitle: hitCall.methodName, targets: superTargets };
        }
      }
    }

    // 2b) 跨类方法调用（Controller -> Service / ServiceImpl -> Mapper -> XML）
    if (hitCall.receiverTypeName) {
      const targetPath = await resolveJavaTypeFilePath(
        repositoryPath,
        fromRelativePath,
        analysis,
        hitCall.receiverTypeName,
        io,
      );
      if (targetPath) {
        const targetContent = await readFileCached(io, repositoryPath, targetPath);
        if (targetContent) {
          const targetAnalysis = analyzeJavaSource(targetContent);
          const targetType =
            targetAnalysis.types.find((t) => t.name === hitCall.receiverTypeName) ??
            targetAnalysis.types[0];
          const methodLine =
            findJavaMethodLineInSource(targetContent, hitCall.methodName) ??
            targetType?.lineNumber ??
            1;
          const lines = targetContent.split(/\r?\n/);

          const baseTarget: JavaNavigationTarget = {
            path: targetPath,
            line: methodLine,
            title: `${hitCall.receiverTypeName}.${hitCall.methodName}`,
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
                methodName: hitCall.methodName,
                includeMapperXml: targetType.role === "mapper",
              },
              io,
            );
            if (preferImplementation && implTargets.length > 0) {
              return {
                headerTitle: `${targetType.name}.${hitCall.methodName} 实现`,
                targets: implTargets,
              };
            }
            return {
              headerTitle: `${targetType.name}.${hitCall.methodName}`,
              targets: dedupeAndSortTargets([...implTargets, baseTarget]),
            };
          }

          return {
            headerTitle: `${hitCall.receiverTypeName}.${hitCall.methodName}`,
            targets: [baseTarget],
          };
        }
      }
    }
  }

  // 3) 点击在方法声明名上 → 自由跳转：实现类 / 接口 / Mapper XML / Controller 等调用方
  const hitMethodDecl = findJavaMethodDeclAtPosition(analysis, lineNumber, column);
  if (hitMethodDecl) {
    return resolveMethodDeclRelatedTargets(
      repositoryPath,
      fromRelativePath,
      analysis,
      hitMethodDecl,
      io,
    );
  }

  // 4) 点击在类/接口声明名上 → 接口找实现类，实现类找接口
  const hitTypeDecl = findJavaTypeDeclAtPosition(analysis, lineNumber, column);
  if (hitTypeDecl) {
    if (hitTypeDecl.kind === "interface") {
      const impls = await findJavaImplementations(
        repositoryPath,
        fromRelativePath,
        hitTypeDecl.name,
        { includeMapperXml: hitTypeDecl.role === "mapper" },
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
    return null;
  }

  // 5) 点击在当前文件的参数 / 字段引用上 → 跳到当前文件声明处
  const ident = extractIdentifierAtColumn(lineContent, column);
  const word = ident?.word ?? "";
  if (!word) return null;

  // 参数引用 -> 跳到方法签名参数声明
  const enclosingMethod = analysis.methods.find(
    (m) =>
      m.bodyStartOffset !== null &&
      m.bodyEndOffset !== null &&
      lineNumber >= m.lineNumber,
  );
  if (enclosingMethod) {
    const param = enclosingMethod.parameters.find((p) => p.name === word);
    if (param && !isPositionInRange(param.nameRange, lineNumber, column)) {
      return {
        headerTitle: param.name,
        targets: [
          {
            path: normalizeRelPath(fromRelativePath),
            line: param.nameRange.startLineNumber,
            title: `${param.typeName} ${param.name}`,
            detail: "方法参数",
            kind: "definition",
          },
        ],
      };
    }
  }

  // 字段引用 -> 跳到字段声明
  const field = analysis.fields.find((f) => f.name === word);
  if (field && !isPositionInRange(field.nameRange, lineNumber, column)) {
    return {
      headerTitle: field.name,
      targets: [
        {
          path: normalizeRelPath(fromRelativePath),
          line: field.lineNumber,
          title: `${field.typeName} ${field.name}`,
          detail: "类字段",
          kind: "definition",
        },
      ],
    };
  }

  // 6) 点击在任意 PascalCase 类型/接口名上 → 跳转到对应 `.java` 文件的类声明行
  if (isNavigableTypeIdentifier(word)) {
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
