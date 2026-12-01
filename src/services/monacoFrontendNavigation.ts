import {
  listProjectRelativeDirectory,
  readProjectRelativeFile,
} from "./projectRelativeFiles";
import { loadRepositoryTypeScriptProfile } from "./monacoRepositoryTypeScriptConfig";
import {
  searchRepositoryFileContents,
  searchRepositoryFiles,
  type RepositoryExplorerEntry,
  type RepositoryFileContentMatch,
} from "./repositoryFiles";
import {
  isScopePackageSpecifier,
  resolveMonacoRepositoryRelativeImportCandidates,
  resolveScopePackageCandidates,
} from "./monacoTypeScriptEnvironment";
import {
  analyzeFrontendSource,
  findFrontendSymbolInSource,
  isPositionInRange,
  toCamelCase,
  toKebabCase,
  toPascalCase,
  type FrontendDeclaration,
  type FrontendFileAnalysis,
} from "../utils/frontendCodeAnalysis";
import {
  applyTsconfigPathMappings,
  expandAliasPathCandidates,
  isTsPathAliasSpecifier,
  resolveDefaultPathAliasBases,
} from "../utils/monacoPathAliasResolve";

export type CodeNavigationTargetKind =
  | "implementation"
  | "interface"
  | "superclass"
  | "controller"
  | "service"
  | "mapper"
  | "mapper-xml"
  | "definition"
  | "usage"
  | "component"
  | "hook"
  | "function"
  | "type"
  | "prop"
  | "emit"
  | "style"
  | "file";

export interface CodeNavigationTarget {
  path: string;
  line: number;
  title: string;
  detail: string;
  kind: CodeNavigationTargetKind;
  preview?: string;
}

export interface CodeNavigationResolution {
  headerTitle: string;
  targets: CodeNavigationTarget[];
}

export interface FrontendNavigationIo {
  readFile: (repositoryPath: string, relativePath: string) => Promise<string>;
  searchFiles: (repositoryPath: string, query: string) => Promise<RepositoryExplorerEntry[]>;
  searchContents: (
    repositoryPath: string,
    query: string,
  ) => Promise<RepositoryFileContentMatch[]>;
  listDir?: (repositoryPath: string, relativeDir: string) => Promise<string[]>;
  loadTsProfile?: (
    repositoryPath: string,
    subProjectDir?: string,
  ) => Promise<{ compilerOptions?: Record<string, unknown> }>;
}

const DEFAULT_IO: FrontendNavigationIo = {
  readFile: readProjectRelativeFile,
  searchFiles: searchRepositoryFiles,
  searchContents: searchRepositoryFileContents,
  listDir: listProjectRelativeDirectory,
  loadTsProfile: loadRepositoryTypeScriptProfile,
};

const FILE_CACHE_TTL_MS = 15_000;
const MAX_FILE_CACHE_ENTRIES = 100;
const fileReadCache = new Map<string, { content: string; expiresAt: number }>();

async function readFileCached(
  io: FrontendNavigationIo,
  repositoryPath: string,
  relativePath: string,
): Promise<string | null> {
  const normalized = normalizeRelPath(relativePath);
  if (!normalized) return null;
  if (io === DEFAULT_IO) {
    const key = `${repositoryPath}::${normalized}`;
    const hit = fileReadCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.content;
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
  const out: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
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

/**
 * 推断多模块 / Monorepo 仓库中当前前端文件所属子项目根路径。
 * 例：`yudao-ui/yudao-ui-admin-vue3/src/views/user/index.vue` → `yudao-ui/yudao-ui-admin-vue3`
 * 例：`src/components/App.tsx` → `""`
 */
export function inferFrontendProjectRoot(fromRelativePath: string): string {
  const norm = normalizeRelPath(fromRelativePath);
  const idx = norm.indexOf("/src/");
  if (idx > 0) return norm.slice(0, idx);
  return "";
}

function declKindToTargetKind(kind: FrontendDeclaration["kind"]): CodeNavigationTargetKind {
  switch (kind) {
    case "component":
      return "component";
    case "hook":
      return "hook";
    case "interface":
      return "interface";
    case "type":
    case "enum":
      return "type";
    case "prop":
      return "prop";
    case "emit":
      return "emit";
    case "style-class":
      return "style";
    case "function":
    case "method":
      return "function";
    default:
      return "definition";
  }
}

function kindSortRank(kind: CodeNavigationTargetKind, path: string): number {
  const isTest = /\.(?:test|spec)\.[jt]sx?$/i.test(path) || /(?:^|\/)__tests__\//.test(path);
  const penalty = isTest ? 50 : 0;
  switch (kind) {
    case "definition":
      return 1 + penalty;
    case "component":
      return 2 + penalty;
    case "implementation":
      return 3 + penalty;
    case "interface":
      return 4 + penalty;
    case "superclass":
      return 5 + penalty;
    case "hook":
      return 6 + penalty;
    case "function":
      return 7 + penalty;
    case "type":
      return 8 + penalty;
    case "prop":
    case "emit":
    case "style":
      return 9 + penalty;
    case "file":
      return 10 + penalty;
    default:
      return 20 + penalty;
  }
}

function dedupeAndSortTargets(targets: CodeNavigationTarget[]): CodeNavigationTarget[] {
  const seen = new Set<string>();
  const out: CodeNavigationTarget[] = [];
  for (const t of targets) {
    const norm = normalizeRelPath(t.path);
    const key = `${norm}:${t.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...t, path: norm });
  }
  out.sort((a, b) => {
    const diff = kindSortRank(a.kind, a.path) - kindSortRank(b.kind, b.path);
    if (diff !== 0) return diff;
    const pDiff = a.path.localeCompare(b.path);
    if (pDiff !== 0) return pDiff;
    return a.line - b.line;
  });
  return out;
}

/** 生成某模块 specifier 的全部仓库候选路径（同时兼容单仓与 monorepo 子项目根、SCSS partial）。 */
async function buildModuleCandidates(
  repositoryPath: string,
  fromRelativePath: string,
  specifier: string,
  io: FrontendNavigationIo,
): Promise<string[]> {
  const token = specifier.trim().replace(/[?#].*$/, "");
  if (!token) return [];

  const subProjectRoot = inferFrontendProjectRoot(fromRelativePath);
  const candidates: string[] = [];

  // 1) 相对路径 ./ ../
  if (token.startsWith("./") || token.startsWith("../")) {
    candidates.push(...resolveMonacoRepositoryRelativeImportCandidates(fromRelativePath, token));
    // SCSS / Sass partial 约定：`@import './variables'` → `./_variables.scss`
    const fromDir = dirname(fromRelativePath);
    const rel = normalizeRelPath(`${fromDir}/${token}`);
    const base = basename(rel);
    const dir = dirname(rel);
    if (base && !base.startsWith("_")) {
      const partialBase = dir ? `${dir}/_${base}` : `_${base}`;
      if (/\.(?:scss|sass|less|css)$/i.test(base)) {
        candidates.push(partialBase);
      } else {
        candidates.push(`${partialBase}.scss`, `${partialBase}.sass`, `${partialBase}.less`);
      }
    }
    return Array.from(new Set(candidates));
  }

  // 2) tsconfig / vite.config 别名（先查子项目根，再查仓库根）
  const rootsToCheck = subProjectRoot ? [subProjectRoot, ""] : [""];
  const loadProfile = io.loadTsProfile;
  if (loadProfile) {
    for (const root of rootsToCheck) {
      try {
        const profile = await loadProfile(repositoryPath, root);
        const co = profile.compilerOptions ?? {};
        const pathsRaw = co.paths;
        const paths =
          pathsRaw && typeof pathsRaw === "object" && !Array.isArray(pathsRaw)
            ? (pathsRaw as Record<string, string[] | undefined>)
            : null;
        const baseUrl =
          typeof co.baseUrl === "string" && co.baseUrl.trim() ? co.baseUrl.trim() : ".";
        if (paths) {
          const mappedBases = applyTsconfigPathMappings(token, paths, baseUrl).map((p) =>
            root ? normalizeRelPath(`${root}/${p}`) : p,
          );
          candidates.push(...expandAliasPathCandidates(mappedBases));
        }
      } catch {
        // ignore
      }
    }
  }

  // 3) 默认 `@/`、`~/`、`#/` 别名兜底（子项目 `src/` 优先于仓库根 `src/`）
  if (isTsPathAliasSpecifier(token)) {
    const defaultBases = resolveDefaultPathAliasBases(token);
    const prefixedBases = subProjectRoot
      ? [
          ...defaultBases.map((b) => normalizeRelPath(`${subProjectRoot}/${b}`)),
          ...defaultBases,
        ]
      : defaultBases;
    candidates.push(...expandAliasPathCandidates(prefixedBases));
  }

  // 4) npm scope 包（`@scope/pkg`）
  if (isScopePackageSpecifier(token)) {
    candidates.push(...resolveScopePackageCandidates(token));
  }

  // 5) 裸路径（如 `src/api/user` 或子项目内 `api/user`）
  if (!isTsPathAliasSpecifier(token) && !token.startsWith("@")) {
    const extraBases = subProjectRoot
      ? [
          normalizeRelPath(`${subProjectRoot}/src/${token}`),
          normalizeRelPath(`${subProjectRoot}/${token}`),
          normalizeRelPath(`src/${token}`),
          normalizeRelPath(token),
        ]
      : [normalizeRelPath(`src/${token}`), normalizeRelPath(token)];
    candidates.push(...expandAliasPathCandidates(extraBases));
  }

  return Array.from(new Set(candidates));
}

/** 将 import/export specifier 解析为仓库内真实存在的文件路径。 */
export async function resolveFrontendModulePath(
  repositoryPath: string,
  fromRelativePath: string,
  specifier: string,
  io: FrontendNavigationIo = DEFAULT_IO,
): Promise<string | null> {
  const candidates = await buildModuleCandidates(repositoryPath, fromRelativePath, specifier, io);
  for (const candidate of candidates) {
    if ((await readFileCached(io, repositoryPath, candidate)) !== null) {
      return normalizeRelPath(candidate);
    }
  }
  return null;
}

/**
 * 解析目标模块内的具体符号定义位置，支持沿着 barrel (`index.ts`) 重导出自动追踪（最多 3 层）。
 */
async function resolveSymbolInModule(args: {
  repositoryPath: string;
  fromRelativePath: string;
  specifier: string;
  symbolName: string;
  kind?: "any" | "prop" | "emit" | "style-class" | "member";
  containerName?: string;
  depth?: number;
  visited?: Set<string>;
  io: FrontendNavigationIo;
}): Promise<CodeNavigationTarget | null> {
  const {
    repositoryPath,
    fromRelativePath,
    specifier,
    symbolName,
    kind = "any",
    containerName,
    depth = 0,
    visited = new Set<string>(),
    io,
  } = args;
  if (depth > 3) return null;

  const targetPath = await resolveFrontendModulePath(repositoryPath, fromRelativePath, specifier, io);
  if (!targetPath || visited.has(targetPath)) return null;
  visited.add(targetPath);

  const content = await readFileCached(io, repositoryPath, targetPath);
  if (content === null) return null;

  if (symbolName && symbolName !== "*") {
    const found = findFrontendSymbolInSource(content, targetPath, symbolName, {
      kind,
      containerName,
    });
    if (found?.reexportFrom && depth < 3) {
      const traced = await resolveSymbolInModule({
        repositoryPath,
        fromRelativePath: targetPath,
        specifier: found.reexportFrom.specifier,
        symbolName: found.reexportFrom.importedName,
        kind,
        containerName,
        depth: depth + 1,
        visited,
        io,
      });
      if (traced) return traced;
    }
    if (found) {
      return {
        path: targetPath,
        line: found.line,
        title: symbolName === "default" ? basename(targetPath) : symbolName,
        detail: dirname(targetPath),
        kind: declKindToTargetKind(found.kind),
        preview: found.preview,
      };
    }

    // 追踪 `export * from './sub'`（barrel 导出）
    if (depth < 3) {
      const targetAnalysis = analyzeFrontendSource(content, targetPath);
      const exportAlls = targetAnalysis.imports.filter(
        (imp) => imp.kind === "export-from" && imp.isExportAll,
      );
      for (const reexp of exportAlls.slice(0, 8)) {
        const traced = await resolveSymbolInModule({
          repositoryPath,
          fromRelativePath: targetPath,
          specifier: reexp.specifier,
          symbolName,
          kind,
          containerName,
          depth: depth + 1,
          visited,
          io,
        });
        if (traced) return traced;
      }
    }
  }

  // 兜底：定位到目标文件（.vue 优先定位到 `<script>` 或第 1 行）
  const lines = content.split(/\r?\n/);
  const targetAnalysis = analyzeFrontendSource(content, targetPath);
  const fallbackLine =
    symbolName === "default" && targetAnalysis.scriptStartLine
      ? targetAnalysis.scriptStartLine
      : 1;
  return {
    path: targetPath,
    line: fallbackLine,
    title: basename(targetPath),
    detail: dirname(targetPath),
    kind: targetPath.endsWith(".vue") ? "component" : "file",
    preview: lines[fallbackLine - 1]?.trim().slice(0, 140),
  };
}

/** 解析组件标签（显式 import 优先，否则按文件名搜索自动导入组件）。 */
async function resolveComponentFilePath(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: FrontendFileAnalysis,
  componentName: string,
  io: FrontendNavigationIo,
): Promise<string | null> {
  const pascal = toPascalCase(componentName);
  const kebab = toKebabCase(componentName);

  // 1) 显式 import（支持 `<user-form>` 匹配 `import UserForm from ...`）
  const directImport =
    analysis.importByLocalName.get(componentName) ?? analysis.importByLocalName.get(pascal);
  if (directImport) {
    const resolved = await resolveFrontendModulePath(
      repositoryPath,
      fromRelativePath,
      directImport.specifier,
      io,
    );
    if (resolved) return resolved;
  }

  // 2) 自动导入组件（unplugin-vue-components / Nuxt / 全局组件）：按文件名搜索
  const subRoot = inferFrontendProjectRoot(fromRelativePath);
  const hits = await io.searchFiles(repositoryPath, pascal);
  const matched = hits
    .filter((h) => !h.isDir && /\.(?:vue|tsx|jsx)$/i.test(h.path))
    .map((h) => normalizeRelPath(h.path))
    .filter((p) => {
      const base = basename(p);
      const stem = base.replace(/\.(?:vue|tsx|jsx)$/i, "");
      const parent = basename(dirname(p));
      return (
        stem === pascal ||
        stem.toLowerCase() === kebab ||
        (stem.toLowerCase() === "index" &&
          (parent === pascal || parent.toLowerCase() === kebab))
      );
    });

  if (matched.length === 0) return null;
  matched.sort((a, b) => {
    const score = (p: string) => {
      let s = 0;
      if (subRoot && p.startsWith(`${subRoot}/`)) s -= 20;
      if (/\/components\//i.test(p)) s -= 10;
      if (p.endsWith(".vue")) s -= 5;
      return s;
    };
    return score(a) - score(b) || a.length - b.length;
  });
  return matched[0]!;
}

/** 查找接口 / 抽象类的实现类（`implements Foo` / `extends Foo`）。 */
export async function findFrontendImplementations(
  repositoryPath: string,
  fromRelativePath: string,
  typeName: string,
  io: FrontendNavigationIo = DEFAULT_IO,
): Promise<CodeNavigationTarget[]> {
  const [implHits, extHits] = await Promise.all([
    io.searchContents(repositoryPath, `implements ${typeName}`),
    io.searchContents(repositoryPath, `extends ${typeName}`),
  ]);
  const all = [...implHits, ...extHits];
  const targets: CodeNavigationTarget[] = [];
  const normFrom = normalizeRelPath(fromRelativePath);

  for (const hit of all) {
    if (!/\.(?:ts|tsx|mts|cts|js|jsx|vue)$/i.test(hit.path)) continue;
    const norm = normalizeRelPath(hit.path);
    const trimmed = hit.preview.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    const exactRe = new RegExp(`\\b(?:implements|extends)\\b[^\\n{]*\\b${escapeRegExp(typeName)}\\b`);
    if (!exactRe.test(trimmed)) continue;
    if (norm === normFrom && new RegExp(`\\binterface\\s+${escapeRegExp(typeName)}\\b`).test(trimmed)) {
      continue;
    }
    const nameMatch = trimmed.match(/\b(?:class|interface)\s+([A-Za-z_$][\w$]*)/);
    targets.push({
      path: norm,
      line: hit.line,
      title: nameMatch?.[1] ?? basename(norm),
      detail: dirname(norm),
      kind: "implementation",
      preview: trimmed.slice(0, 140),
    });
  }

  return dedupeAndSortTargets(targets).slice(0, 30);
}

/** 查找 class / interface 的父接口或父类声明。 */
export async function findFrontendSuperDeclarations(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: FrontendFileAnalysis,
  decl: FrontendDeclaration,
  io: FrontendNavigationIo = DEFAULT_IO,
): Promise<CodeNavigationTarget[]> {
  const superNames = Array.from(new Set([...decl.implementsTypes, ...decl.extendsTypes]));
  if (superNames.length === 0) return [];

  const targets: CodeNavigationTarget[] = [];
  for (const superName of superNames) {
    // 1) 同文件声明
    const local = analysis.declarationByName.get(superName);
    if (local) {
      targets.push({
        path: normalizeRelPath(fromRelativePath),
        line: local.lineNumber,
        title: local.name,
        detail: dirname(fromRelativePath),
        kind: local.kind === "interface" ? "interface" : "superclass",
        preview: local.signature,
      });
      continue;
    }
    // 2) import 声明
    const imp = analysis.importByLocalName.get(superName);
    if (imp) {
      const target = await resolveSymbolInModule({
        repositoryPath,
        fromRelativePath,
        specifier: imp.specifier,
        symbolName: imp.importedName,
        io,
      });
      if (target) {
        targets.push({
          ...target,
          kind: target.kind === "interface" ? "interface" : "superclass",
        });
      }
    }
  }
  return dedupeAndSortTargets(targets);
}

/** 查找符号在仓库（或当前文件）中的所有引用位置。 */
export async function findFrontendSymbolUsages(
  repositoryPath: string,
  fromRelativePath: string,
  symbolName: string,
  options?: {
    excludeLine?: number;
    includeKebabTag?: boolean;
  },
  io: FrontendNavigationIo = DEFAULT_IO,
): Promise<CodeNavigationTarget[]> {
  const queries = [symbolName];
  if (options?.includeKebabTag) {
    const kebab = toKebabCase(symbolName);
    if (kebab && kebab !== symbolName.toLowerCase() && kebab.includes("-")) {
      queries.push(`<${kebab}`);
    }
  }

  const hitsList = await Promise.all(
    queries.map((q) => io.searchContents(repositoryPath, q)),
  );
  const normFrom = normalizeRelPath(fromRelativePath);
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(symbolName)}(?![A-Za-z0-9_$])`);
  const kebabRe =
    options?.includeKebabTag && toKebabCase(symbolName).includes("-")
      ? new RegExp(`<\\/?${escapeRegExp(toKebabCase(symbolName))}(?=[\\s/>])`)
      : null;

  const targets: CodeNavigationTarget[] = [];
  for (const hits of hitsList) {
    for (const hit of hits) {
      if (!/\.(?:vue|tsx|ts|jsx|js|mts|cts|mjs|cjs)$/i.test(hit.path)) continue;
      const norm = normalizeRelPath(hit.path);
      if (norm === normFrom && options?.excludeLine === hit.line) continue;
      const trimmed = hit.preview.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("<!--")) {
        continue;
      }
      if (!wordRe.test(trimmed) && !(kebabRe && kebabRe.test(trimmed))) continue;

      targets.push({
        path: norm,
        line: hit.line,
        title: `${basename(norm)}`,
        detail: dirname(norm),
        kind: norm.endsWith(".vue") ? "component" : "usage",
        preview: trimmed.slice(0, 140),
      });
    }
  }

  return dedupeAndSortTargets(targets).slice(0, 40);
}

/**
 * 统一解析 Vue / TSX / TS / JSX / JS 中 Cmd/Ctrl+Click（或 F12 / Cmd+Alt+Click）的目标列表。
 */
export async function resolveFrontendNavigationAtPosition(args: {
  repositoryPath: string;
  fromRelativePath: string;
  analysis: FrontendFileAnalysis;
  lineNumber: number;
  column: number;
  preferImplementation?: boolean;
  io?: FrontendNavigationIo;
}): Promise<CodeNavigationResolution | null> {
  const {
    repositoryPath,
    fromRelativePath,
    analysis,
    lineNumber,
    column,
    preferImplementation = false,
    io = DEFAULT_IO,
  } = args;
  const normFrom = normalizeRelPath(fromRelativePath);

  // 1) 点击在 import / export / dynamic import / style @import 路径字符串上
  for (const imp of analysis.imports) {
    if (isPositionInRange(lineNumber, column, imp.specifierRange)) {
      const targetPath = await resolveFrontendModulePath(
        repositoryPath,
        fromRelativePath,
        imp.specifier,
        io,
      );
      if (targetPath) {
        return {
          headerTitle: imp.specifier,
          targets: [
            {
              path: targetPath,
              line: 1,
              title: basename(targetPath),
              detail: dirname(targetPath),
              kind: targetPath.endsWith(".vue") ? "component" : "file",
            },
          ],
        };
      }
      return null;
    }

    // 2) 点击在 import / export-from 绑定名上（支持单行与多行 import！）
    for (const binding of imp.bindings) {
      if (isPositionInRange(lineNumber, column, binding.range)) {
        const target = await resolveSymbolInModule({
          repositoryPath,
          fromRelativePath,
          specifier: binding.specifier,
          symbolName: binding.isNamespace ? "*" : binding.importedName,
          io,
        });
        if (target) {
          return {
            headerTitle: binding.localName,
            targets: [target],
          };
        }
        return null;
      }
    }
  }

  // 3) Vue `<template>` 组件标签（`<UserForm>` / `<user-form>`）
  for (const tag of analysis.templateTags) {
    if (!tag.isComponent) continue;
    if (isPositionInRange(lineNumber, column, tag.range)) {
      const compPath = await resolveComponentFilePath(
        repositoryPath,
        fromRelativePath,
        analysis,
        tag.tagName,
        io,
      );
      if (compPath) {
        const content = await readFileCached(io, repositoryPath, compPath);
        const compAnalysis = content ? analyzeFrontendSource(content, compPath) : null;
        const line = compAnalysis?.scriptStartLine ?? 1;
        return {
          headerTitle: tag.pascalName,
          targets: [
            {
              path: compPath,
              line,
              title: basename(compPath),
              detail: dirname(compPath),
              kind: "component",
              preview: content?.split(/\r?\n/)[line - 1]?.trim().slice(0, 140),
            },
          ],
        };
      }
      return null;
    }
  }

  // 4) Vue `<template>` 子组件 Prop / Emit 事件绑定（`:user-id` / `@success`）
  for (const attr of analysis.templateAttrs) {
    if (!attr.ownerIsComponent || (attr.kind !== "prop" && attr.kind !== "event")) continue;
    if (isPositionInRange(lineNumber, column, attr.attrRange)) {
      const compPath = await resolveComponentFilePath(
        repositoryPath,
        fromRelativePath,
        analysis,
        attr.ownerTagName,
        io,
      );
      if (compPath) {
        const content = await readFileCached(io, repositoryPath, compPath);
        if (content) {
          const targetKind = attr.kind === "event" ? "emit" : "prop";
          const hit = findFrontendSymbolInSource(content, compPath, attr.normalizedName, {
            kind: targetKind,
          });
          if (hit) {
            return {
              headerTitle: `${attr.ownerPascalName}.${attr.normalizedName}`,
              targets: [
                {
                  path: compPath,
                  line: hit.line,
                  title: `${basename(compPath)} · ${attr.normalizedName}`,
                  detail: dirname(compPath),
                  kind: targetKind,
                  preview: hit.preview,
                },
              ],
            };
          }
          // 若未找到精确 prop/emit 行，则退化跳到子组件文件
          return {
            headerTitle: attr.ownerPascalName,
            targets: [
              {
                path: compPath,
                line: analyzeFrontendSource(content, compPath).scriptStartLine ?? 1,
                title: basename(compPath),
                detail: dirname(compPath),
                kind: "component",
              },
            ],
          };
        }
      }
      return null;
    }
  }

  // 5) 成员访问 / 方法调用（`UserApi.getUserPage`、`userStore.refresh`、`this.loadUser`、`props.deptId`）
  for (const access of analysis.memberAccesses) {
    if (!isPositionInRange(lineNumber, column, access.memberRange)) continue;

    // 5a) `this.member` → 当前类或 Vue Options API 成员
    if (access.receiverName === "this") {
      const localMember = analysis.declarations.find(
        (d) => d.containerName && d.name === access.memberName,
      );
      if (localMember) {
        return {
          headerTitle: `this.${access.memberName}`,
          targets: [
            {
              path: normFrom,
              line: localMember.lineNumber,
              title: localMember.name,
              detail: dirname(normFrom),
              kind: declKindToTargetKind(localMember.kind),
              preview: localMember.signature,
            },
          ],
        };
      }
    }

    // 5b) `props.foo` → defineProps / props 声明
    if (access.receiverName === "props") {
      const propDecl = analysis.declarations.find(
        (d) =>
          (d.kind === "prop" ||
            d.containerName === "$props" ||
            (analysis.vuePropsTypeName && d.containerName === analysis.vuePropsTypeName)) &&
          d.name === access.memberName,
      );
      if (propDecl) {
        return {
          headerTitle: `props.${access.memberName}`,
          targets: [
            {
              path: normFrom,
              line: propDecl.lineNumber,
              title: propDecl.name,
              detail: dirname(normFrom),
              kind: "prop",
              preview: propDecl.signature,
            },
          ],
        };
      }
    }

    // 5c) 当前文件内对象/类成员（如同文件的 `UserApi.getUserPage`）
    const localContainerMembers = analysis.membersByContainer.get(access.receiverName);
    const localMember = localContainerMembers?.find((m) => m.name === access.memberName);
    if (localMember) {
      return {
        headerTitle: `${access.receiverName}.${access.memberName}`,
        targets: [
          {
            path: normFrom,
            line: localMember.lineNumber,
            title: `${access.receiverName}.${localMember.name}`,
            detail: dirname(normFrom),
            kind: declKindToTargetKind(localMember.kind),
            preview: localMember.signature,
          },
        ],
      };
    }

    // 5d) 导入的命名空间或对象（`import * as UserApi from '@/api/user'` 或 `import { UserApi } from '...'`）
    const receiverImport = analysis.importByLocalName.get(access.receiverName);
    if (receiverImport) {
      const target = await resolveSymbolInModule({
        repositoryPath,
        fromRelativePath,
        specifier: receiverImport.specifier,
        symbolName: access.memberName,
        containerName: receiverImport.isNamespace ? undefined : receiverImport.importedName,
        io,
      });
      if (target) {
        return {
          headerTitle: `${access.receiverName}.${access.memberName}`,
          targets: [target],
        };
      }
    }

    // 5e) 局部变量来自 Hook/Store/Typed Ref（如 `const userStore = useUserStore()` → `userStore.refresh()`）
    const receiverDecl = analysis.declarationByName.get(access.receiverName);
    const delegatedSymbol = receiverDecl?.initializerCallName ?? receiverDecl?.typeAnnotationName;
    if (delegatedSymbol) {
      const delegatedImport = analysis.importByLocalName.get(delegatedSymbol);
      if (delegatedImport) {
        const target = await resolveSymbolInModule({
          repositoryPath,
          fromRelativePath,
          specifier: delegatedImport.specifier,
          symbolName: access.memberName,
          io,
        });
        if (target) {
          return {
            headerTitle: `${access.receiverName}.${access.memberName}`,
            targets: [target],
          };
        }
      }
    }
  }

  // 6) 点击在声明本身上（WebStorm/VS Code：在定义上 Cmd+Click 查找实现或引用！）
  const hitDecl = analysis.declarations.find((d) => isPositionInRange(lineNumber, column, d.nameRange));
  if (hitDecl) {
    const targets: CodeNavigationTarget[] = [];
    if (hitDecl.kind === "interface" || hitDecl.kind === "abstract-class") {
      const impls = await findFrontendImplementations(
        repositoryPath,
        fromRelativePath,
        hitDecl.name,
        io,
      );
      targets.push(...impls);
      if (preferImplementation && targets.length > 0) {
        return { headerTitle: `${hitDecl.name} 实现`, targets };
      }
    } else if (hitDecl.implementsTypes.length > 0 || hitDecl.extendsTypes.length > 0) {
      const supers = await findFrontendSuperDeclarations(
        repositoryPath,
        fromRelativePath,
        analysis,
        hitDecl,
        io,
      );
      targets.push(...supers);
    }

    if (hitDecl.isExported || hitDecl.kind === "component") {
      const usages = await findFrontendSymbolUsages(
        repositoryPath,
        fromRelativePath,
        hitDecl.name,
        {
          excludeLine: hitDecl.lineNumber,
          includeKebabTag: hitDecl.kind === "component",
        },
        io,
      );
      targets.push(...usages);
    } else {
      // 非导出本地声明 → 查找本文件内的所有使用位置
      for (const ref of analysis.identifierRefs) {
        if (ref.name !== hitDecl.name) continue;
        if (ref.range.startLineNumber === hitDecl.lineNumber) continue;
        targets.push({
          path: normFrom,
          line: ref.range.startLineNumber,
          title: `${basename(normFrom)}`,
          detail: dirname(normFrom),
          kind: "usage",
        });
      }
    }

    const deduped = dedupeAndSortTargets(targets);
    if (deduped.length > 0) {
      return {
        headerTitle: `${hitDecl.name} 引用 / 实现`,
        targets: deduped,
      };
    }
    return null;
  }

  // 7) 标识符引用（JSX 组件/Prop、Vue 模板表达式/class、脚本函数/Hook/类型/变量）
  const hitRef = analysis.identifierRefs.find((r) => isPositionInRange(lineNumber, column, r.range));
  if (hitRef) {
    // 7a) Vue `<template class="foo">` → `<style>` `.foo`
    if (hitRef.context === "template-class") {
      const styleDecl = analysis.declarations.find(
        (d) => d.kind === "style-class" && d.name === hitRef.name,
      );
      if (styleDecl) {
        return {
          headerTitle: `.${hitRef.name}`,
          targets: [
            {
              path: normFrom,
              line: styleDecl.lineNumber,
              title: `.${styleDecl.name}`,
              detail: dirname(normFrom),
              kind: "style",
              preview: styleDecl.signature,
            },
          ],
        };
      }
      // 也在 `<style>` 的 `@import` 中查找
      for (const imp of analysis.imports) {
        if (imp.kind !== "style-import") continue;
        const target = await resolveSymbolInModule({
          repositoryPath,
          fromRelativePath,
          specifier: imp.specifier,
          symbolName: hitRef.name,
          kind: "style-class",
          io,
        });
        if (target && target.kind === "style") {
          return { headerTitle: `.${hitRef.name}`, targets: [target] };
        }
      }
      return null;
    }

    // 7b) JSX Prop（`<UserModal onSubmit={...} />` 中的 `onSubmit`）
    if (hitRef.context === "jsx-prop" && hitRef.ownerTagName) {
      const ownerImport = analysis.importByLocalName.get(hitRef.ownerTagName);
      if (ownerImport) {
        const target = await resolveSymbolInModule({
          repositoryPath,
          fromRelativePath,
          specifier: ownerImport.specifier,
          symbolName: hitRef.name,
          kind: "prop",
          io,
        });
        if (target && target.kind === "prop") {
          return {
            headerTitle: `${hitRef.ownerTagName}.${hitRef.name}`,
            targets: [target],
          };
        }
      }
      return null;
    }

    // 7c) Cmd/Ctrl+Alt+Click 在类型名上 → 直达实现
    if (preferImplementation && hitRef.context === "type") {
      const impls = await findFrontendImplementations(
        repositoryPath,
        fromRelativePath,
        hitRef.name,
        io,
      );
      if (impls.length > 0) {
        return { headerTitle: `${hitRef.name} 实现`, targets: impls };
      }
    }

    // 7d) 优先匹配导入绑定 → 跨文件精确定位到声明行
    const imp = analysis.importByLocalName.get(hitRef.name);
    if (imp) {
      const target = await resolveSymbolInModule({
        repositoryPath,
        fromRelativePath,
        specifier: imp.specifier,
        symbolName: imp.isNamespace ? "*" : imp.importedName,
        io,
      });
      if (target) {
        return { headerTitle: hitRef.name, targets: [target] };
      }
    }

    // 7e) 匹配当前文件本地声明 → 同文件精确跳转
    const localDecl = analysis.declarationByName.get(hitRef.name);
    if (localDecl) {
      return {
        headerTitle: hitRef.name,
        targets: [
          {
            path: normFrom,
            line: localDecl.lineNumber,
            title: localDecl.name,
            detail: dirname(normFrom),
            kind: declKindToTargetKind(localDecl.kind),
            preview: localDecl.signature,
          },
        ],
      };
    }
  }

  return null;
}

/** 获取子组件的 Props 与 Emits 列表（供 Vue `<template>` Hover & 智能补全使用）。 */
export async function resolveFrontendComponentInfo(
  repositoryPath: string,
  fromRelativePath: string,
  analysis: FrontendFileAnalysis,
  componentName: string,
  io: FrontendNavigationIo = DEFAULT_IO,
): Promise<{
  path: string;
  props: Array<{ name: string; signature: string }>;
  emits: Array<{ name: string; signature: string }>;
} | null> {
  const compPath = await resolveComponentFilePath(
    repositoryPath,
    fromRelativePath,
    analysis,
    componentName,
    io,
  );
  if (!compPath) return null;
  const content = await readFileCached(io, repositoryPath, compPath);
  if (!content) return null;

  const compAnalysis = analyzeFrontendSource(content, compPath);
  const props: Array<{ name: string; signature: string }> = [];
  const emits: Array<{ name: string; signature: string }> = [];
  const seenProps = new Set<string>();
  const seenEmits = new Set<string>();

  for (const d of compAnalysis.declarations) {
    if ((d.kind === "prop" || d.containerName === "$props") && !seenProps.has(d.name)) {
      seenProps.add(d.name);
      props.push({ name: d.name, signature: d.signature });
    } else if ((d.kind === "emit" || d.containerName === "$emits") && !seenEmits.has(d.name)) {
      seenEmits.add(d.name);
      emits.push({ name: d.name, signature: d.signature });
    }
  }
  if (compAnalysis.vuePropsTypeName) {
    for (const m of compAnalysis.membersByContainer.get(compAnalysis.vuePropsTypeName) ?? []) {
      if (!seenProps.has(m.name)) {
        seenProps.add(m.name);
        props.push({ name: m.name, signature: m.signature });
      }
    }
  }
  return { path: compPath, props, emits };
}

/** Import 路径智能补全（输入 `./`、`../`、`@/` 时实时列出仓库真实文件与目录）。 */
export async function listFrontendImportCompletions(
  repositoryPath: string,
  fromRelativePath: string,
  partialSpecifier: string,
  io: FrontendNavigationIo = DEFAULT_IO,
): Promise<Array<{ label: string; insertText: string; isFile: boolean }>> {
  const listDir = io.listDir;
  if (!listDir) return [];

  const token = partialSpecifier.trim();
  const lastSlash = token.lastIndexOf("/");
  if (lastSlash < 0) return [];
  const dirPart = token.slice(0, lastSlash);
  const prefixFilter = token.slice(lastSlash + 1).toLowerCase();

  const subProjectRoot = inferFrontendProjectRoot(fromRelativePath);
  let targetDir: string | null = null;

  if (token.startsWith("./") || token.startsWith("../")) {
    targetDir = normalizeRelPath(`${dirname(fromRelativePath)}/${dirPart}`);
  } else if (isTsPathAliasSpecifier(token)) {
    const restDir = dirPart.replace(/^[@~#]\/?/, "");
    const baseSrc = subProjectRoot ? `${subProjectRoot}/src` : "src";
    targetDir = normalizeRelPath(restDir ? `${baseSrc}/${restDir}` : baseSrc);
  }

  if (targetDir === null) return [];

  let entries: string[] = [];
  try {
    entries = await listDir(repositoryPath, targetDir);
  } catch {
    return [];
  }

  const out: Array<{ label: string; insertText: string; isFile: boolean }> = [];
  for (const name of entries) {
    if (!name || name.startsWith(".")) continue;
    if (prefixFilter && !name.toLowerCase().startsWith(prefixFilter)) continue;
    const isFile = /\.[A-Za-z0-9]+$/.test(name);
    // TS/JS 导入通常省略 `.ts`/`.tsx`/`.js`/`.jsx` 后缀，保留 `.vue`/`.css`/`.scss`/`.json`
    const insertText = isFile
      ? name.replace(/\.(?:tsx?|jsx?|mts|cts|mjs|cjs)$/i, "")
      : name;
    out.push({ label: name, insertText, isFile });
  }
  out.sort((a, b) => Number(a.isFile) - Number(b.isFile) || a.label.localeCompare(b.label));
  return out.slice(0, 60);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
