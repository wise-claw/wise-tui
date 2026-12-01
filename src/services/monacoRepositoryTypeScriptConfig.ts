import { listProjectRelativeDirectory, readProjectRelativeFile } from "./projectRelativeFiles";

export interface ParsedTsconfigShape {
  compilerOptions?: Record<string, unknown>;
  extends?: string;
  references?: Array<{ path?: string }>;
}

export interface RepositoryTypeScriptProfile {
  compilerOptions: Record<string, unknown>;
  typePackages: string[];
}

const TSCONFIG_CANDIDATES = [
  "tsconfig.json",
  "tsconfig.app.json",
  "tsconfig.web.json",
  "jsconfig.json",
];
const VITE_CONFIG_CANDIDATES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
];
const MAX_NODE_TYPE_REFERENCE_FILES = 64;
const MAX_NODE_TYPE_FILE_BYTES = 512 * 1024;
const MAX_REPOSITORY_PROFILE_CACHE_ENTRIES = 32;
const MAX_REGISTERED_REPOSITORY_TYPE_LIBS = 8;
const CONFIGURED_REPOSITORY_PROFILES = new Map<string, RepositoryTypeScriptProfile>();
const REGISTERED_REPOSITORY_TYPE_LIBS = new Map<
  string,
  { disposables: Array<{ dispose: () => void }> }
>();
const ACTIVE_REPOSITORY_TYPE_LIBS = new WeakMap<
  object,
  { repositoryPath: string; disposables: Array<{ dispose: () => void }> }
>();
const ACTIVE_OWNER_REGISTRATION_SEQ = new WeakMap<object, number>();
const ACTIVE_REPO_REGISTRATION_SEQ = new Map<string, number>();
let nextTypeLibRegistrationSeq = 0;

export function stripJsonLikeComments(source: string): string {
  let out = "";
  let i = 0;
  let inString: '"' | "'" | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1] ?? "";
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseRepositoryTsconfigJson(source: string): ParsedTsconfigShape {
  const trimmed = source.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(stripJsonLikeComments(trimmed)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as ParsedTsconfigShape;
  } catch {
    return {};
  }
}

/**
 * 从 `vite.config.{ts,mts,js,mjs}` 提取常见 `resolve.alias` 映射并转为 tsconfig `paths` 形态。
 *
 * 支持：
 * - 对象写法：`'@': path.resolve(__dirname, 'src')` / `'@': resolve('src')` / `'@': '/src'`
 * - 数组写法：`{ find: '@', replacement: pathResolve('src') }` / `{ find: /^@\//, replacement: ... }`
 */
export function parseViteConfigAliasPaths(source: string): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  const addAlias = (rawFind: string, rawTarget: string) => {
    const find = rawFind.trim();
    let target = rawTarget.trim().replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
    if (!find || !target) return;
    // 兼容 `src` / `src/components` / `types`
    if (find.endsWith("/")) {
      const key = `${find}*`;
      const val = `${target}/*`;
      if (!paths[key]) paths[key] = [];
      if (!paths[key]!.includes(val)) paths[key]!.push(val);
    } else {
      const starKey = `${find}/*`;
      const starVal = `${target}/*`;
      if (!paths[starKey]) paths[starKey] = [];
      if (!paths[starKey]!.includes(starVal)) paths[starKey]!.push(starVal);
      if (!paths[find]) paths[find] = [];
      if (!paths[find]!.includes(target)) paths[find]!.push(target);
    }
  };

  // 1) 数组写法：{ find: '@' | /^@\// | /\@\//, replacement: pathResolve('src') + '/' | resolve(__dirname, 'src') | 'src' }
  const arrayItemRe =
    /find\s*:\s*(?:["']([^"']+)["']|\/((?:\\.|[^/])+?)\/[a-z]*)\s*,\s*replacement\s*:\s*(?:[A-Za-z_$.]+\s*\([^)]*?["']([^"']+)["'][^)]*\)|["']([^"']+)["'])/g;
  let match: RegExpExecArray | null;
  while ((match = arrayItemRe.exec(source)) !== null) {
    const findRaw = (match[1] ?? match[2] ?? "")
      .replace(/^\^/, "")
      .replace(/\\([/@~#.-])/g, "$1");
    const targetRaw = match[3] ?? match[4] ?? "";
    addAlias(findRaw, targetRaw);
  }

  // 2) 对象写法：alias: { '@': resolve(__dirname, 'src'), '~': fileURLToPath(new URL('./src', import.meta.url)) }
  const aliasBlockMatch = source.match(/\balias\s*:\s*\{([\s\S]{0,1800}?)\}/);
  if (aliasBlockMatch?.[1]) {
    const block = aliasBlockMatch[1];
    const entryRe =
      /["']([^"']+)["']\s*:\s*(?:[A-Za-z_$.]+\s*\([^)]*?["']([^"']+)["'][^)]*\)|["']([^"']+)["'])/g;
    while ((match = entryRe.exec(block)) !== null) {
      const findRaw = match[1] ?? "";
      const targetRaw = match[2] ?? match[3] ?? "";
      addAlias(findRaw, targetRaw);
    }
  }

  return paths;
}

async function loadMergedTsconfig(
  repositoryPath: string,
  configRelativePath: string,
  depth = 0,
): Promise<Record<string, unknown> | null> {
  if (depth > 3) return null;
  let raw: string;
  try {
    raw = await readProjectRelativeFile(repositoryPath, configRelativePath);
  } catch {
    return null;
  }
  const parsed = parseRepositoryTsconfigJson(raw);
  let merged: Record<string, unknown> = {};

  if (typeof parsed.extends === "string" && parsed.extends.trim().startsWith(".")) {
    const parentDir = dirname(configRelativePath);
    let extendsRel = normalizePosixPath(
      parentDir ? `${parentDir}/${parsed.extends.trim()}` : parsed.extends.trim(),
    );
    if (!extendsRel.endsWith(".json")) extendsRel = `${extendsRel}.json`;
    const baseOptions = await loadMergedTsconfig(repositoryPath, extendsRel, depth + 1);
    if (baseOptions) {
      merged = { ...baseOptions };
    }
  }

  if (parsed.compilerOptions && typeof parsed.compilerOptions === "object") {
    merged = {
      ...merged,
      ...parsed.compilerOptions,
    };
  }

  // 若顶层 tsconfig 仅作为 solution references 容器（如 Vite 模板的 tsconfig.json → tsconfig.app.json），
  // 自动向下读取首选子引用（优先非 node 配置）。
  if (
    (!merged.paths || Object.keys(merged).length === 0) &&
    Array.isArray(parsed.references) &&
    parsed.references.length > 0 &&
    depth < 2
  ) {
    const refPaths = parsed.references
      .map((r) => (typeof r?.path === "string" ? r.path.trim() : ""))
      .filter(Boolean)
      .sort((a, b) => {
        const score = (p: string) =>
          /app|web|src|client/i.test(p) ? 0 : /node/i.test(p) ? 2 : 1;
        return score(a) - score(b);
      });
    const parentDir = dirname(configRelativePath);
    for (const ref of refPaths.slice(0, 2)) {
      let refRel = normalizePosixPath(parentDir ? `${parentDir}/${ref}` : ref);
      if (!refRel.endsWith(".json")) refRel = `${refRel}.json`;
      const refOptions = await loadMergedTsconfig(repositoryPath, refRel, depth + 1);
      if (refOptions && Object.keys(refOptions).length > 0) {
        merged = {
          ...refOptions,
          ...merged,
          ...(refOptions.paths && !merged.paths ? { paths: refOptions.paths } : {}),
          ...(refOptions.baseUrl && !merged.baseUrl ? { baseUrl: refOptions.baseUrl } : {}),
        };
        break;
      }
    }
  }

  return merged;
}

export async function loadRepositoryTypeScriptProfile(
  repositoryPath: string,
  subProjectDir = "",
): Promise<RepositoryTypeScriptProfile> {
  const normalizedSubDir = normalizePosixPath(subProjectDir);
  const cacheKey = normalizedSubDir ? `${repositoryPath}::${normalizedSubDir}` : repositoryPath;
  const cached = CONFIGURED_REPOSITORY_PROFILES.get(cacheKey);
  if (cached) {
    CONFIGURED_REPOSITORY_PROFILES.delete(cacheKey);
    CONFIGURED_REPOSITORY_PROFILES.set(cacheKey, cached);
    return cached;
  }

  const profile: RepositoryTypeScriptProfile = {
    compilerOptions: {},
    typePackages: [],
  };

  const prefix = normalizedSubDir ? `${normalizedSubDir}/` : "";

  for (const candidate of TSCONFIG_CANDIDATES) {
    const merged = await loadMergedTsconfig(repositoryPath, `${prefix}${candidate}`);
    if (merged) {
      profile.compilerOptions = merged;
      const types = merged.types;
      if (Array.isArray(types)) {
        profile.typePackages = types.filter((item): item is string => typeof item === "string");
      }
      break;
    }
  }

  // 补充解析 vite.config.{ts,mts,js,mjs} 的 resolve.alias，覆盖未写入 tsconfig.paths 的别名
  for (const viteCandidate of VITE_CONFIG_CANDIDATES) {
    try {
      const viteSource = await readProjectRelativeFile(repositoryPath, `${prefix}${viteCandidate}`);
      const vitePaths = parseViteConfigAliasPaths(viteSource);
      if (Object.keys(vitePaths).length > 0) {
        const existingPaths =
          profile.compilerOptions.paths &&
          typeof profile.compilerOptions.paths === "object" &&
          !Array.isArray(profile.compilerOptions.paths)
            ? (profile.compilerOptions.paths as Record<string, string[]>)
            : {};
        profile.compilerOptions = {
          ...profile.compilerOptions,
          paths: { ...vitePaths, ...existingPaths },
        };
      }
      break;
    } catch {
      // try next vite config
    }
  }

  if (profile.typePackages.length === 0) {
    profile.typePackages = await inferRepositoryTypePackages(repositoryPath);
  }

  CONFIGURED_REPOSITORY_PROFILES.set(cacheKey, profile);
  while (CONFIGURED_REPOSITORY_PROFILES.size > MAX_REPOSITORY_PROFILE_CACHE_ENTRIES) {
    const oldest = CONFIGURED_REPOSITORY_PROFILES.keys().next().value;
    if (oldest === undefined) break;
    CONFIGURED_REPOSITORY_PROFILES.delete(oldest);
  }
  return profile;
}

export function clearRepositoryTypeScriptProfileCache(repositoryPath?: string): void {
  if (repositoryPath) {
    CONFIGURED_REPOSITORY_PROFILES.delete(repositoryPath);
    return;
  }
  CONFIGURED_REPOSITORY_PROFILES.clear();
}

export function disposeRepositoryTypeScriptLibs(repositoryPath?: string): void {
  if (repositoryPath) {
    const entry = REGISTERED_REPOSITORY_TYPE_LIBS.get(repositoryPath);
    if (entry) {
      for (const disposable of entry.disposables) {
        disposable.dispose();
      }
      REGISTERED_REPOSITORY_TYPE_LIBS.delete(repositoryPath);
    }
    return;
  }
  for (const entry of REGISTERED_REPOSITORY_TYPE_LIBS.values()) {
    for (const disposable of entry.disposables) {
      disposable.dispose();
    }
  }
  REGISTERED_REPOSITORY_TYPE_LIBS.clear();
}

export function mapTsconfigCompilerOptionsToMonaco(
  tsconfigOptions: Record<string, unknown>,
  runtime: {
    ScriptTarget: Record<string, number>;
    ModuleKind: Record<string, number>;
    ModuleResolutionKind: Record<string, number | undefined>;
    JsxEmit: Record<string, number>;
  },
): Record<string, unknown> {
  const mapped: Record<string, unknown> = {};

  const target = mapEnumOption(tsconfigOptions.target, runtime.ScriptTarget);
  if (target != null) mapped.target = target;

  const module = mapEnumOption(tsconfigOptions.module, runtime.ModuleKind);
  if (module != null) mapped.module = module;

  const moduleResolution = mapModuleResolution(tsconfigOptions.moduleResolution, runtime.ModuleResolutionKind);
  if (moduleResolution != null) mapped.moduleResolution = moduleResolution;

  const jsx = mapEnumOption(tsconfigOptions.jsx, runtime.JsxEmit);
  if (jsx != null) mapped.jsx = jsx;

  for (const key of [
    "strict",
    "skipLibCheck",
    "resolveJsonModule",
    "allowJs",
    "checkJs",
    "esModuleInterop",
    "allowSyntheticDefaultImports",
    "useDefineForClassFields",
    "isolatedModules",
    "noEmit",
    "allowImportingTsExtensions",
    "resolvePackageJsonExports",
    "resolvePackageJsonImports",
    "noUnusedLocals",
    "noUnusedParameters",
    "noFallthroughCasesInSwitch",
    "forceConsistentCasingInFileNames",
  ] as const) {
    if (typeof tsconfigOptions[key] === "boolean") {
      mapped[key] = tsconfigOptions[key];
    }
  }

  if (typeof tsconfigOptions.baseUrl === "string" && tsconfigOptions.baseUrl.trim()) {
    mapped.baseUrl = tsconfigOptions.baseUrl;
  }
  if (tsconfigOptions.paths && typeof tsconfigOptions.paths === "object" && !Array.isArray(tsconfigOptions.paths)) {
    mapped.paths = tsconfigOptions.paths;
  }

  return mapped;
}

export async function registerRepositoryTypeScriptLibs(
  repositoryPath: string,
  typePackages: string[],
  addExtraLib: (content: string, filePath: string) => { dispose: () => void },
  owner?: object,
): Promise<void> {
  const seq = ++nextTypeLibRegistrationSeq;
  ACTIVE_REPO_REGISTRATION_SEQ.set(repositoryPath, seq);
  if (owner) {
    ACTIVE_OWNER_REGISTRATION_SEQ.set(owner, seq);
    const active = ACTIVE_REPOSITORY_TYPE_LIBS.get(owner);
    if (active && active.repositoryPath !== repositoryPath) {
      for (const disposable of active.disposables) {
        disposable.dispose();
      }
      ACTIVE_REPOSITORY_TYPE_LIBS.delete(owner);
      if (REGISTERED_REPOSITORY_TYPE_LIBS.get(active.repositoryPath)?.disposables === active.disposables) {
        REGISTERED_REPOSITORY_TYPE_LIBS.delete(active.repositoryPath);
      }
    }
  }

  const isSuperseded = () =>
    ACTIVE_REPO_REGISTRATION_SEQ.get(repositoryPath) !== seq ||
    (owner != null && ACTIVE_OWNER_REGISTRATION_SEQ.get(owner) !== seq);

  const packages = typePackages.length > 0 ? typePackages : ["node"];
  const loaded: Array<{ packageName: string; relativePath: string; content: string }> = [];

  try {
    for (const packageName of packages) {
      const files = await loadTypePackageDeclarationFiles(repositoryPath, packageName);
      if (isSuperseded()) return;
      for (const file of files) {
        loaded.push({ packageName, relativePath: file.relativePath, content: file.content });
      }
    }

    if (isSuperseded()) return;

    const previous = REGISTERED_REPOSITORY_TYPE_LIBS.get(repositoryPath);
    if (previous) {
      for (const disposable of previous.disposables) {
        disposable.dispose();
      }
      REGISTERED_REPOSITORY_TYPE_LIBS.delete(repositoryPath);
    }

    const disposables: Array<{ dispose: () => void }> = [];
    try {
      for (const file of loaded) {
        disposables.push(
          addExtraLib(file.content, `file:///node_modules/@types/${file.packageName}/${file.relativePath}`),
        );
      }
    } catch (error) {
      for (const disposable of disposables) {
        disposable.dispose();
      }
      throw error;
    }

    REGISTERED_REPOSITORY_TYPE_LIBS.set(repositoryPath, { disposables });
    while (REGISTERED_REPOSITORY_TYPE_LIBS.size > MAX_REGISTERED_REPOSITORY_TYPE_LIBS) {
      const oldestKey = REGISTERED_REPOSITORY_TYPE_LIBS.keys().next().value;
      if (oldestKey === undefined || oldestKey === repositoryPath) break;
      const evicted = REGISTERED_REPOSITORY_TYPE_LIBS.get(oldestKey);
      if (evicted) {
        for (const disposable of evicted.disposables) {
          disposable.dispose();
        }
      }
      REGISTERED_REPOSITORY_TYPE_LIBS.delete(oldestKey);
    }
    if (owner) {
      ACTIVE_REPOSITORY_TYPE_LIBS.set(owner, { repositoryPath, disposables });
    }
  } finally {
    if (ACTIVE_REPO_REGISTRATION_SEQ.get(repositoryPath) === seq) {
      ACTIVE_REPO_REGISTRATION_SEQ.delete(repositoryPath);
    }
  }
}

function mapEnumOption(value: unknown, enumObject: Record<string, number>): number | undefined {
  if (typeof value !== "string") return undefined;
  const direct = enumObject[value];
  if (typeof direct === "number") return direct;
  const lower = value.toLowerCase();
  for (const [key, numeric] of Object.entries(enumObject)) {
    if (key.toLowerCase() === lower) return numeric;
  }
  return undefined;
}

function mapModuleResolution(
  value: unknown,
  kinds: Record<string, number | undefined>,
): number | undefined {
  if (typeof value !== "string") return undefined;
  const direct = mapEnumOption(value, kinds as Record<string, number>);
  if (direct != null) return direct;
  const normalized = value.toLowerCase();
  if (normalized === "nodenext") return kinds.NodeNext ?? 100;
  if (normalized === "node16") return kinds.Node16 ?? 100;
  if (normalized === "node" || normalized === "node10") return kinds.NodeJs ?? 2;
  if (normalized === "bundler") return kinds.Bundler ?? 100;
  return undefined;
}

async function inferRepositoryTypePackages(repositoryPath: string): Promise<string[]> {
  const packages = new Set<string>();
  try {
    const packageJsonRaw = await readProjectRelativeFile(repositoryPath, "package.json");
    const packageJson = JSON.parse(packageJsonRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const merged = {
      ...packageJson.dependencies,
      ...packageJson.devDependencies,
    };
    for (const name of Object.keys(merged)) {
      if (name.startsWith("@types/")) {
        packages.add(name.slice("@types/".length));
      }
    }
  } catch {
    // ignore
  }

  if (packages.size === 0) {
    try {
      await readProjectRelativeFile(repositoryPath, "node_modules/@types/node/index.d.ts");
      packages.add("node");
    } catch {
      // ignore
    }
  }

  return Array.from(packages);
}

interface TypeDeclarationFile {
  relativePath: string;
  content: string;
}

async function loadTypePackageDeclarationFiles(
  repositoryPath: string,
  packageName: string,
): Promise<TypeDeclarationFile[]> {
  const baseDir = `node_modules/@types/${packageName}`;
  let entryPath = `${baseDir}/index.d.ts`;
  try {
    await readProjectRelativeFile(repositoryPath, entryPath);
  } catch {
    entryPath = `${baseDir}/index.d.cts`;
    try {
      await readProjectRelativeFile(repositoryPath, entryPath);
    } catch {
      return [];
    }
  }

  const files = new Map<string, string>();
  const queue = [entryPath.slice(baseDir.length + 1)];
  while (queue.length > 0 && files.size < MAX_NODE_TYPE_REFERENCE_FILES) {
    const relativePath = queue.shift()!;
    if (files.has(relativePath)) continue;
    const absoluteRelative = `${baseDir}/${relativePath}`;
    let content: string;
    try {
      content = await readProjectRelativeFile(repositoryPath, absoluteRelative);
    } catch {
      continue;
    }
    if (content.length > MAX_NODE_TYPE_FILE_BYTES) continue;
    files.set(relativePath, content);
    for (const reference of extractTypeScriptReferencePaths(content)) {
      const resolved = resolveTypeReferencePath(relativePath, reference);
      if (resolved && !files.has(resolved)) {
        queue.push(resolved);
      }
    }
  }

  return Array.from(files.entries()).map(([relativePath, content]) => ({ relativePath, content }));
}

export function extractTypeScriptReferencePaths(source: string): string[] {
  const paths: string[] = [];
  const re = /\/\/\/\s*<reference\s+path\s*=\s*["']([^"']+)["']\s*\/>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const value = match[1]?.trim();
    if (value) paths.push(value);
  }
  return paths;
}

function resolveTypeReferencePath(fromRelativePath: string, referencePath: string): string | null {
  const normalizedReference = referencePath.replace(/\\/g, "/");
  if (!normalizedReference || normalizedReference.startsWith("..")) {
    return null;
  }
  const fromDir = dirname(fromRelativePath);
  const joined = normalizePosixPath(fromDir ? `${fromDir}/${normalizedReference}` : normalizedReference);
  return joined.endsWith(".d.ts") || joined.endsWith(".d.cts") ? joined : null;
}

function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

function normalizePosixPath(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

export async function listRepositoryTypePackageFiles(
  repositoryPath: string,
  packageName: string,
): Promise<string[]> {
  try {
    const names = await listProjectRelativeDirectory(
      repositoryPath,
      `node_modules/@types/${packageName}`,
    );
    return names.filter((name) => name.endsWith(".d.ts") || name.endsWith(".d.cts"));
  } catch {
    return [];
  }
}
