import type * as Monaco from "monaco-editor";
import {
  readFirstProjectRelativeFile,
  type ProjectRelativeFileMatch,
} from "./projectRelativeFiles";
import {
  loadRepositoryTypeScriptProfile,
  mapTsconfigCompilerOptionsToMonaco,
  registerRepositoryTypeScriptLibs,
} from "./monacoRepositoryTypeScriptConfig";
import { isCurrentPrimaryMainWorkspaceWindowSync } from "./mainWindow";
import { shouldSkipMonacoTypeScriptModelSync } from "../utils/monacoLargeFile";
import { applyReactCoreTypeLibs, filterAsyncTypePackages } from "./monacoReactTypeLibs";
import { createBoundedStringCache } from "../utils/boundedStringCache";
import { mapWithConcurrency } from "../utils/mapWithConcurrency";

type MonacoApi = typeof Monaco;
type MonacoCompilerOptionsValue =
  | string
  | number
  | boolean
  | (string | number)[]
  | string[]
  | Record<string, string[]>
  | null
  | undefined;

interface MonacoCompilerOptions {
  [option: string]: MonacoCompilerOptionsValue;
}

interface MonacoDiagnosticsOptions {
  noSemanticValidation?: boolean;
  noSyntaxValidation?: boolean;
  noSuggestionDiagnostics?: boolean;
  onlyVisible?: boolean;
  diagnosticCodesToIgnore?: number[];
}

interface MonacoLanguageDefaults {
  getCompilerOptions(): MonacoCompilerOptions;
  setCompilerOptions(options: MonacoCompilerOptions): void;
  getDiagnosticsOptions(): MonacoDiagnosticsOptions;
  setDiagnosticsOptions(options: MonacoDiagnosticsOptions): void;
  addExtraLib(content: string, filePath?: string): Monaco.IDisposable;
  setEagerModelSync(value: boolean): void;
}

interface MonacoTypeScriptRuntime {
  ScriptTarget: Record<string, number>;
  ModuleKind: Record<string, number>;
  ModuleResolutionKind: Record<string, number | undefined>;
  JsxEmit: Record<string, number>;
  typescriptDefaults: MonacoLanguageDefaults;
  javascriptDefaults: MonacoLanguageDefaults;
}

export interface MonacoRepositorySourceFile {
  /** 仓库内真实文件路径，用于继续解析依赖。 */
  relativePath: string;
  content: string;
  /** 与 import 语句一致的模型路径（例如 .js 导入映射到 .ts 源文件）。 */
  modelRelativePath?: string;
}

interface SyncMonacoTypeScriptModelsInput {
  monaco: MonacoApi;
  repositoryPath: string;
  sourceFiles: MonacoRepositorySourceFile[];
}

const TYPESCRIPT_LIKE_EXTENSIONS = new Set(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]);
const MODEL_SOURCE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "d.ts",
  "json",
  "vue",
  "css",
  "less",
  "scss",
  "sass",
]);
const RESOLVABLE_SOURCE_EXTENSIONS = Array.from(MODEL_SOURCE_EXTENSIONS).map((extension) => `.${extension}`);
/**
 * 仅这四种源码后缀适用 `index.<ext>` 目录入口兜底。
 * 语义：index 文件约定只在 ts/tsx/js/jsx 中作为目录入口存在，json 与 d.ts
 * 没有目录入口语义（type 包走 @types/*），生成 index 候选只会浪费存在性探针。
 */
export const RESOLVABLE_INDEX_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"] as const;
const COMMON_AMBIENT_MODULES = ["react/jsx-runtime"];
const VITE_CLIENT_AMBIENT_TYPES = [
  "declare module '*.vue' {",
  "  import type { DefineComponent } from 'vue';",
  "  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;",
  "  export default component;",
  "}",
  "declare module '*.css';",
  "declare module '*.scss';",
  "declare module '*.sass';",
  "declare module '*.less';",
  "declare module '*.styl';",
  "declare module '*.stylus';",
  "declare module '*.pcss';",
  "declare module '*.sss';",
  "declare module '*.svg' { const src: string; export default src; }",
  "declare module '*.png' { const src: string; export default src; }",
  "declare module '*.jpg' { const src: string; export default src; }",
  "declare module '*.jpeg' { const src: string; export default src; }",
  "declare module '*.gif' { const src: string; export default src; }",
  "declare module '*.webp' { const src: string; export default src; }",
  "declare module '*?raw' { const src: string; export default src; }",
  "declare module '*?url' { const src: string; export default src; }",
].join("\n");
const MAX_DEPENDENCY_MODEL_COUNT = 80;
const MAX_DEPENDENCY_DEPTH = 3;
const MAX_DEPENDENCY_IMPORTS_PER_FILE = 32;
const DEPENDENCY_RESOLVE_CONCURRENCY = 4;
const MAX_AMBIENT_MODULE_COUNT = 512;
const MAX_REPOSITORY_SYNC_SIGNATURES = 32;
const DEPENDENCY_CACHE_MAX_ENTRIES = isCurrentPrimaryMainWorkspaceWindowSync() ? 192 : 96;
const DEPENDENCY_CACHE_MAX_CHARS = (isCurrentPrimaryMainWorkspaceWindowSync() ? 4 : 2) * 1024 * 1024;
const DEPENDENCY_CACHE_MAX_ENTRY_CHARS = 512 * 1024;

/**
 * 在依赖图不完整的浏览场景下屏蔽的 TypeScript 诊断码。
 *
 * Monaco TS worker 只同步了有限依赖 model（最多 {@link MAX_DEPENDENCY_MODEL_COUNT} 个、
 * 深度 {@link MAX_DEPENDENCY_DEPTH} 层）与有限的 @types 包，无法像本地 tsc 那样解析
 * 整棵 node_modules。因此「找不到模块/声明/导出」类诊断在仓库文件浏览器里几乎全是误报，
 * 满屏红波浪线。这里按码屏蔽这类解析性误报，保留真实类型错误。
 *
 * 刻意排除会误伤真错误的码：2304（Cannot find name，多为拼写错误）、
 * 6xxx 系列（unused，由 noUnusedLocals/Parameters 控制，不在此屏蔽以尊重仓库 tsconfig）。
 */
export const WISE_MONACO_TS_IGNORED_DIAGNOSTIC_CODES = [
  2305, // Module '{0}' has no exported member '{1}'
  2306, // File '{0}' is not a module
  2307, // Cannot find module '{0}' or its corresponding type declarations
  2459, // Module '{0}' declares '{1}' locally, but it is not exported
  2688, // Cannot find type definition file for '{0}'
  2792, // Cannot find module '{0}'. Did you mean to set 'moduleResolution'?
  7016, // Could not find a declaration file for module '{0}'
];
type WeakRefLike<T extends object> = { deref(): T | undefined };
type WeakRefCtor = new <T extends object>(value: T) => WeakRefLike<T>;

function getWeakRefCtor(): WeakRefCtor | null {
  const ctor = (globalThis as { WeakRef?: WeakRefCtor }).WeakRef;
  return typeof ctor === "function" ? ctor : null;
}

const CONFIGURED_MONACO_INSTANCES = new WeakSet<MonacoApi>();
const TRACKED_MONACO_REFS = new Set<WeakRefLike<MonacoApi>>();
const EMPTY_URI_SET: ReadonlySet<string> = new Set();
const REGISTERED_AMBIENT_MODULES = new WeakMap<MonacoApi, Set<string>>();
const REGISTERED_REPOSITORY_EXTRA_LIBS = new WeakMap<
  MonacoApi,
  Map<string, { content: string; disposable: Monaco.IDisposable }>
>();
const DEPENDENCY_FILE_CONTENT_CACHE = createBoundedStringCache({
  maxEntries: DEPENDENCY_CACHE_MAX_ENTRIES,
  maxChars: DEPENDENCY_CACHE_MAX_CHARS,
  maxEntryChars: DEPENDENCY_CACHE_MAX_ENTRY_CHARS,
});
const PENDING_DEPENDENCY_BATCHES = new Map<string, Promise<ProjectRelativeFileMatch | null>>();
const LAST_SYNC_SIGNATURE_BY_REPOSITORY = new WeakMap<MonacoApi, Map<string, string>>();
/**
 * 本模块为依赖图创建的 model（插入顺序即最近使用顺序）。
 * 每次打开文件最多新增 {@link MAX_DEPENDENCY_MODEL_COUNT} 个，长时间浏览大仓库时需要淘汰，
 * 否则 model 与 TS worker 中的镜像文件只增不减。
 */
const OWNED_DEPENDENCY_MODEL_URIS = new WeakMap<MonacoApi, Map<string, true>>();
export const MAX_RETAINED_DEPENDENCY_MODELS = MAX_DEPENDENCY_MODEL_COUNT;
const APPLIED_REPOSITORY_TS_ENVIRONMENT = new WeakMap<MonacoApi, string>();
const PENDING_REPOSITORY_TS_ENVIRONMENT = new WeakMap<
  MonacoApi,
  { signature: string; promise: Promise<void> }
>();

export function isTypeScriptLikeRepositoryPath(path: string): boolean {
  return TYPESCRIPT_LIKE_EXTENSIONS.has(getPathExtension(path));
}

export function monacoUriForRepositoryPath(relativePath: string, repositoryPath?: string | null): string {
  const normalized = normalizeRepositoryRelativePath(relativePath);
  const repositoryKey = repositoryPath ? stableHash(repositoryPath) : "current";
  const encoded = normalized
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `file:///wise-repositories/${repositoryKey}/${encoded}`;
}

/**
 * 将 `monacoUriForRepositoryPath` 生成的 URI 反解回仓库相对路径；
 * 非当前仓库 URI 时返回 null。
 */
export function parseRepositoryRelativePathFromMonacoUri(
  uriString: string,
  repositoryPath?: string | null,
): string | null {
  const expectedPrefix = `file:///wise-repositories/${repositoryPath ? stableHash(repositoryPath) : "current"}/`;
  if (!uriString.startsWith(expectedPrefix)) return null;
  const rest = uriString.slice(expectedPrefix.length);
  if (!rest) return null;
  try {
    return normalizeRepositoryRelativePath(
      rest
        .split("/")
        .map((segment) => decodeURIComponent(segment))
        .join("/"),
    );
  } catch {
    return null;
  }
}

export function configureWiseMonacoTypeScript(monaco: MonacoApi): void {
  const WeakRefImpl = getWeakRefCtor();
  if (WeakRefImpl) {
    let tracked = false;
    for (const ref of TRACKED_MONACO_REFS) {
      const target = ref.deref();
      if (!target) {
        TRACKED_MONACO_REFS.delete(ref);
      } else if (target === monaco) {
        tracked = true;
      }
    }
    if (!tracked) {
      TRACKED_MONACO_REFS.add(new WeakRefImpl(monaco));
    }
  }
  if (CONFIGURED_MONACO_INSTANCES.has(monaco)) return;
  CONFIGURED_MONACO_INSTANCES.add(monaco);

  const ts = getMonacoTypeScriptRuntime(monaco);
  const compilerOptions: MonacoCompilerOptions = {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: resolveMonacoBundlerModuleResolution(ts),
    jsx: ts.JsxEmit.ReactJSX,
    useDefineForClassFields: true,
    allowSyntheticDefaultImports: true,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    isolatedModules: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    // 浏览仓库文件时「声明但未使用」是纯噪音（第三方库/示例代码大量未使用变量），
    // 默认关闭。仓库 tsconfig 若显式开启，applyRepositoryTypeScriptEnvironment 的
    // mappedOptions 会覆盖此默认值，尊重仓库自身配置。
    noUnusedLocals: false,
    noUnusedParameters: false,
    noFallthroughCasesInSwitch: true,
    resolvePackageJsonExports: true,
    resolvePackageJsonImports: true,
    allowNonTsExtensions: true,
  };

  applyWiseTypeScriptDefaults(ts.typescriptDefaults, compilerOptions);
  applyWiseTypeScriptDefaults(ts.javascriptDefaults, {
    ...compilerOptions,
    allowJs: true,
    checkJs: false,
  });
  ts.typescriptDefaults.addExtraLib(VITE_CLIENT_AMBIENT_TYPES, "file:///node_modules/vite/client.d.ts");
  registerAmbientModules(monaco, COMMON_AMBIENT_MODULES);
  // 同步注入 react / react-dom 核心类型（仓库 100% 依赖）。
  // 必须在 monaco 启动前的同步路径调用；之前走异步 registerRepositoryTypeScriptLibs 时，
  // Monaco TS worker 首轮诊断时 JSX.IntrinsicElements 还没就绪，所有 JSX 元素被按 unknown
  // 报红（满屏红波浪线）。详见 monacoReactTypeLibs.ts 顶部注释。
  applyReactCoreTypeLibs((content, filePath) => ts.typescriptDefaults.addExtraLib(content, filePath));
}

export async function ensureRepositoryTypeScriptEnvironment(
  monaco: MonacoApi,
  repositoryPath: string,
): Promise<void> {
  await applyRepositoryTypeScriptEnvironment(monaco, repositoryPath);
}

export async function syncMonacoRepositoryTypeScriptModels({
  monaco,
  repositoryPath,
  sourceFiles,
}: SyncMonacoTypeScriptModelsInput): Promise<void> {
  configureWiseMonacoTypeScript(monaco);
  await applyRepositoryTypeScriptEnvironment(monaco, repositoryPath);

  const normalizedSources = sourceFiles
    .filter((file) => isTypeScriptLikeRepositoryPath(file.relativePath))
    .map((file) => ({
      relativePath: normalizeRepositoryRelativePath(file.relativePath),
      content: file.content,
    }))
    .filter((file) => file.relativePath.length > 0);
  if (normalizedSources.length === 0) {
    return;
  }

  const syncSignature = normalizedSources
    .map((source) => `${source.relativePath}:${stableHash(source.content)}`)
    .sort()
    .join("|");
  let repositorySignatures = LAST_SYNC_SIGNATURE_BY_REPOSITORY.get(monaco);
  if (!repositorySignatures) {
    repositorySignatures = new Map();
    LAST_SYNC_SIGNATURE_BY_REPOSITORY.set(monaco, repositorySignatures);
  }
  if (repositorySignatures.get(repositoryPath) === syncSignature) {
    return;
  }

  if (normalizedSources.some((source) => shouldSkipMonacoTypeScriptModelSync(source.content.length))) {
    setRepositorySyncSignature(repositorySignatures, repositoryPath, syncSignature);
    return;
  }

  setRepositorySyncSignature(repositorySignatures, repositoryPath, syncSignature);

  const touched = new Set<string>();
  for (const source of normalizedSources) {
    registerRepositorySource(monaco, repositoryPath, source, touched);
  }

  const queue = normalizedSources.map((source) => ({ ...source, depth: 0 }));
  let queueIndex = 0;
  const visited = new Set(normalizedSources.map((source) => source.relativePath));
  let loadedCount = 0;

  while (queueIndex < queue.length && loadedCount < MAX_DEPENDENCY_MODEL_COUNT) {
    const current = queue[queueIndex++]!;
    const imports = extractMonacoTypeScriptModuleSpecifiers(current.content);
    registerAmbientModules(monaco, imports.filter((specifier) => !isRelativeModuleSpecifier(specifier)));

    if (current.depth >= MAX_DEPENDENCY_DEPTH) continue;

    const resolveBudget = Math.min(
      MAX_DEPENDENCY_IMPORTS_PER_FILE,
      MAX_DEPENDENCY_MODEL_COUNT - loadedCount,
    );
    const relativeImports = imports.filter(isRelativeModuleSpecifier).slice(0, resolveBudget);
    const dependencies = await mapWithConcurrency(
      relativeImports,
      DEPENDENCY_RESOLVE_CONCURRENCY,
      (specifier) => readFirstExistingRelativeImport(repositoryPath, current.relativePath, specifier),
    );
    for (const dependency of dependencies) {
      if (!dependency || visited.has(dependency.relativePath)) continue;

      visited.add(dependency.relativePath);
      loadedCount += 1;
      const dependencySource = shouldSkipMonacoTypeScriptModelSync(dependency.content.length)
        ? {
            relativePath: dependency.relativePath,
            content: buildMonacoLargeModuleStub(dependency.relativePath),
            modelRelativePath: dependency.modelRelativePath,
          }
        : getPathExtension(dependency.relativePath) === "vue"
          ? {
              relativePath: dependency.relativePath,
              content: buildMonacoVueModuleStub(dependency.relativePath),
              modelRelativePath: dependency.modelRelativePath,
            }
          : dependency;
      registerRepositorySource(monaco, repositoryPath, dependencySource, touched);
      if (
        !shouldSkipMonacoTypeScriptModelSync(dependency.content.length) &&
        isTypeScriptLikeRepositoryPath(dependency.relativePath)
      ) {
        queue.push({ ...dependency, depth: current.depth + 1 });
      }
      if (loadedCount >= MAX_DEPENDENCY_MODEL_COUNT) break;
    }
  }

  const evicted = evictStaleDependencyModels(monaco, touched);
  if (evicted > 0) {
    // 淘汰会清空签名表；本轮刚同步的这组文件仍然完整，恢复它的签名避免下次重复同步。
    setRepositorySyncSignature(repositorySignatures, repositoryPath, syncSignature);
  }
}

async function applyRepositoryTypeScriptEnvironment(
  monaco: MonacoApi,
  repositoryPath: string,
): Promise<void> {
  const signature = repositoryPath.trim();
  if (!signature) return;
  if (APPLIED_REPOSITORY_TS_ENVIRONMENT.get(monaco) === signature) {
    return;
  }

  const active = PENDING_REPOSITORY_TS_ENVIRONMENT.get(monaco);
  if (active) {
    if (active.signature === signature) {
      return active.promise;
    }
    await active.promise.catch(() => undefined);
    return applyRepositoryTypeScriptEnvironment(monaco, signature);
  }

  let promise: Promise<void>;
  promise = applyRepositoryTypeScriptEnvironmentNow(monaco, signature).finally(() => {
    if (PENDING_REPOSITORY_TS_ENVIRONMENT.get(monaco)?.promise === promise) {
      PENDING_REPOSITORY_TS_ENVIRONMENT.delete(monaco);
    }
  });
  PENDING_REPOSITORY_TS_ENVIRONMENT.set(monaco, { signature, promise });
  return promise;
}

async function applyRepositoryTypeScriptEnvironmentNow(
  monaco: MonacoApi,
  signature: string,
): Promise<void> {

  const profile = await loadRepositoryTypeScriptProfile(signature);
  const ts = getMonacoTypeScriptRuntime(monaco);
  const mappedOptions = mapTsconfigCompilerOptionsToMonaco(profile.compilerOptions, ts);
  const compilerOptions: MonacoCompilerOptions = {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    moduleResolution: resolveMonacoBundlerModuleResolution(ts),
    jsx: ts.JsxEmit.ReactJSX,
    useDefineForClassFields: true,
    allowSyntheticDefaultImports: true,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    isolatedModules: true,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    // 同 configureWiseMonacoTypeScript：浏览场景默认关闭未使用诊断。
    // mappedOptions 在下方展开，仓库 tsconfig 显式开启时覆盖此默认值。
    noUnusedLocals: false,
    noUnusedParameters: false,
    noFallthroughCasesInSwitch: true,
    resolvePackageJsonExports: true,
    resolvePackageJsonImports: true,
    allowNonTsExtensions: true,
    ...mappedOptions,
  };

  applyWiseTypeScriptDefaults(ts.typescriptDefaults, compilerOptions);
  applyWiseTypeScriptDefaults(ts.javascriptDefaults, {
    ...compilerOptions,
    allowJs: typeof compilerOptions.allowJs === "boolean" ? compilerOptions.allowJs : true,
    checkJs: typeof compilerOptions.checkJs === "boolean" ? compilerOptions.checkJs : false,
  });

  // 异步路径只加载非 React 核心类型。react / react-dom 已在 configureWiseMonacoTypeScript
  // 同步注入，这里再走一次会重复 addExtraLib 同一份内容。
  const asyncTypePackages = filterAsyncTypePackages(profile.typePackages);
  await registerRepositoryTypeScriptLibs(
    signature,
    asyncTypePackages,
    (content, filePath) => ts.typescriptDefaults.addExtraLib(content, filePath),
    monaco,
  );
  APPLIED_REPOSITORY_TS_ENVIRONMENT.set(monaco, signature);
}

export function applyWiseTypeScriptDefaults(
  defaults: MonacoLanguageDefaults,
  compilerOptions: MonacoCompilerOptions,
): void {
  defaults.setCompilerOptions({
    ...defaults.getCompilerOptions(),
    ...compilerOptions,
  });
  defaults.setDiagnosticsOptions({
    ...defaults.getDiagnosticsOptions(),
    // 语法诊断保留：语法错误是真错误，且不依赖类型解析，无误报。
    noSyntaxValidation: false,
    // 语义诊断保留：真实类型错误仍有价值。依赖图不全导致的「找不到模块/声明」
    // 误报通过下方 diagnosticCodesToIgnore 按码屏蔽，而非整体关闭。
    noSemanticValidation: false,
    // 建议诊断关闭：可转 const、未处理 await 等在浏览场景纯噪音，浅色波浪线干扰阅读。
    noSuggestionDiagnostics: true,
    // 仅诊断可见区：打开中等 .ts 文件（几 KB~128KB，依赖图最多 80 个 model）时，
    // 避免 ts.worker 全量编译整个依赖图造成的首次打开卡顿。语法诊断仍全量；
    // 语义诊断（类型错误）仅在滚动到可见时标红。本项目无问题面板消费全量诊断，
    // 故无功能损失。>128KB 文件本就跳过 model 同步，此处主要惠及中等文件。
    onlyVisible: true,
    // 屏蔽依赖解析类误报码（见 WISE_MONACO_TS_IGNORED_DIAGNOSTIC_CODES 注释）。
    diagnosticCodesToIgnore: WISE_MONACO_TS_IGNORED_DIAGNOSTIC_CODES,
  });
  defaults.setEagerModelSync(true);
}

function resolveMonacoBundlerModuleResolution(
  ts: MonacoTypeScriptRuntime,
): number {
  const runtimeKinds = ts.ModuleResolutionKind;
  const bundler = runtimeKinds.Bundler;
  if (typeof bundler === "number") {
    return bundler;
  }
  // Monaco's public contribution enum may omit Bundler while the bundled
  // TypeScript worker still understands the real TypeScript numeric value.
  if (runtimeKinds.NodeNext === undefined) {
    return 100;
  }
  return ts.ModuleResolutionKind.NodeJs ?? 2;
}

function getMonacoTypeScriptRuntime(monaco: MonacoApi): MonacoTypeScriptRuntime {
  const topLevel = monaco as unknown as { typescript?: MonacoTypeScriptRuntime };
  if (topLevel.typescript) return topLevel.typescript;
  const legacy = monaco.languages as unknown as { typescript?: MonacoTypeScriptRuntime };
  if (legacy.typescript) return legacy.typescript;
  throw new Error("Monaco TypeScript runtime is not available");
}

/** @internal 导出供测试；业务调用走 {@link syncMonacoRepositoryTypeScriptModels}。 */
export function ensureMonacoModel(
  monaco: MonacoApi,
  repositoryPath: string,
  relativePath: string,
  content: string,
  touched?: Set<string>,
): void {
  const uriString = monacoUriForRepositoryPath(relativePath, repositoryPath);
  touched?.add(uriString);
  const uri = monaco.Uri.parse(uriString);
  let owned = OWNED_DEPENDENCY_MODEL_URIS.get(monaco);
  const existing = monaco.editor.getModel(uri);
  if (existing) {
    if (existing.getValue() !== content) {
      existing.setValue(content);
    }
    if (owned?.delete(uriString)) owned.set(uriString, true);
    return;
  }
  monaco.editor.createModel(content, monacoLanguageForTypeScriptModel(relativePath), uri);
  if (!owned) {
    owned = new Map();
    OWNED_DEPENDENCY_MODEL_URIS.set(monaco, owned);
  }
  owned.set(uriString, true);
}

/**
 * 超出保留上限时按最久未用淘汰本模块创建的依赖 model；本轮用到的与已挂到编辑器上的保留。
 * @returns 释放的 model 数
 */
export function evictStaleDependencyModels(
  monaco: MonacoApi,
  protectedUris: ReadonlySet<string>,
  maxRetained: number = MAX_RETAINED_DEPENDENCY_MODELS,
): number {
  const owned = OWNED_DEPENDENCY_MODEL_URIS.get(monaco);
  if (!owned || owned.size <= maxRetained) return 0;
  let disposed = 0;
  for (const uriString of [...owned.keys()]) {
    if (owned.size <= maxRetained) break;
    if (protectedUris.has(uriString)) continue;
    const model = monaco.editor.getModel(monaco.Uri.parse(uriString));
    if (model?.isAttachedToEditor()) continue;
    owned.delete(uriString);
    if (model && !model.isDisposed()) {
      model.dispose();
      disposed += 1;
    }
  }
  if (disposed > 0) {
    // 已同步签名对应的 model 可能刚被释放，下次打开同一组文件需要重新建立。
    LAST_SYNC_SIGNATURE_BY_REPOSITORY.get(monaco)?.clear();
  }
  return disposed;
}

/** 窗口进入后台/隐藏时释放依赖内容缓存；aggressive=true 时同时淘汰未挂载编辑器的依赖 model。 */
export function reclaimMonacoTypeScriptMemory(aggressive = false): number {
  DEPENDENCY_FILE_CONTENT_CACHE.clear();
  if (!aggressive || !getWeakRefCtor()) return 0;
  let disposed = 0;
  for (const ref of [...TRACKED_MONACO_REFS]) {
    const monaco = ref.deref();
    if (!monaco) {
      TRACKED_MONACO_REFS.delete(ref);
      continue;
    }
    disposed += evictStaleDependencyModels(monaco, EMPTY_URI_SET, 0);
  }
  return disposed;
}

function registerRepositorySource(
  monaco: MonacoApi,
  repositoryPath: string,
  source: MonacoRepositorySourceFile,
  touched?: Set<string>,
): void {
  disposeRepositoryExtraLib(monaco, repositoryPath, source.relativePath);
  if (source.modelRelativePath && source.modelRelativePath !== source.relativePath) {
    disposeRepositoryExtraLib(monaco, repositoryPath, source.modelRelativePath);
  }

  const modelPaths = new Set<string>([source.relativePath]);
  if (source.modelRelativePath) {
    modelPaths.add(source.modelRelativePath);
  }
  for (const modelPath of modelPaths) {
    ensureMonacoModel(monaco, repositoryPath, modelPath, source.content, touched);
  }
}

function disposeRepositoryExtraLib(monaco: MonacoApi, repositoryPath: string, relativePath: string): void {
  const registered = REGISTERED_REPOSITORY_EXTRA_LIBS.get(monaco);
  if (!registered) return;
  const filePath = monacoUriForRepositoryPath(relativePath, repositoryPath);
  registered.get(filePath)?.disposable.dispose();
  registered.delete(filePath);
}

export function resolveImportSpecifierToRelativePath(fromRelativePath: string, specifier: string): string {
  const fromDir = dirname(normalizeRepositoryRelativePath(fromRelativePath));
  return normalizeRepositoryRelativePath(`${fromDir}/${specifier}`);
}

function registerAmbientModules(monaco: MonacoApi, moduleSpecifiers: string[]): void {
  let registered = REGISTERED_AMBIENT_MODULES.get(monaco);
  if (!registered) {
    registered = new Set();
    REGISTERED_AMBIENT_MODULES.set(monaco, registered);
  }

  const availableSlots = Math.max(0, MAX_AMBIENT_MODULE_COUNT - registered.size);
  const newSpecifiers = Array.from(new Set(moduleSpecifiers))
    .map((specifier) => specifier.trim())
    .filter((specifier) => specifier.length > 0 && !registered.has(specifier))
    .slice(0, availableSlots);
  if (newSpecifiers.length === 0) return;

  for (const specifier of newSpecifiers) {
    registered.add(specifier);
  }

  getMonacoTypeScriptRuntime(monaco).typescriptDefaults.addExtraLib(
    newSpecifiers.map((specifier) => `declare module ${JSON.stringify(specifier)};`).join("\n"),
    `file:///node_modules/.wise-monaco-ambient-${registered.size}.d.ts`,
  );
}

export function extractMonacoTypeScriptModuleSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const re =
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s*)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const specifier = match[1] ?? match[2] ?? match[3] ?? "";
    if (specifier.trim()) {
      specifiers.push(specifier.trim());
    }
  }
  return Array.from(new Set(specifiers));
}

/** 超大依赖只注册轻量 stub，避免 Monaco TS worker 拉全量文件后仍报「找不到模块」。 */
export function buildMonacoLargeModuleStub(_relativePath: string): string {
  return [
    "// Wise: type stub for large module (omitted from Monaco dependency graph)",
    "export default {} as import(\"react\").ComponentType<Record<string, unknown>>;",
  ].join("\n");
}

/** `.vue` SFC 作为 TS 依赖图节点时注入合法 TS stub，避免原始 `<template>` HTML 污染 TS worker。 */
export function buildMonacoVueModuleStub(_relativePath: string): string {
  return [
    "// Wise: Vue SFC module stub for Monaco TypeScript worker",
    "const component: Record<string, unknown> = {};",
    "export default component;",
  ].join("\n");
}

async function readFirstExistingRelativeImport(
  repositoryPath: string,
  fromRelativePath: string,
  specifier: string,
): Promise<MonacoRepositorySourceFile | null> {
  const importRelativePath = resolveImportSpecifierToRelativePath(fromRelativePath, specifier);
  const candidates = resolveMonacoRepositoryRelativeImportCandidates(fromRelativePath, specifier);
  if (candidates.length === 0) return null;
  for (const candidate of candidates) {
    const content = DEPENDENCY_FILE_CONTENT_CACHE.get(`${repositoryPath}\0${candidate}`);
    if (content !== undefined) {
      return {
        relativePath: candidate,
        content,
        modelRelativePath: importRelativePath !== candidate ? importRelativePath : undefined,
      };
    }
  }

  const batchKey = `${repositoryPath}\0${candidates.join("\0")}`;
  let pending = PENDING_DEPENDENCY_BATCHES.get(batchKey);
  if (!pending) {
    let created: Promise<ProjectRelativeFileMatch | null>;
    created = readFirstProjectRelativeFile(repositoryPath, candidates)
      .then((matched) => {
        if (!matched) return null;
        DEPENDENCY_FILE_CONTENT_CACHE.set(
          `${repositoryPath}\0${matched.relativePath}`,
          matched.content,
        );
        return matched;
      })
      .catch(() => null)
      .finally(() => {
        if (PENDING_DEPENDENCY_BATCHES.get(batchKey) === created) {
          PENDING_DEPENDENCY_BATCHES.delete(batchKey);
        }
      });
    pending = created;
    PENDING_DEPENDENCY_BATCHES.set(batchKey, created);
  }
  const matched = await pending;
  if (!matched) return null;
  return {
    relativePath: matched.relativePath,
    content: matched.content,
    modelRelativePath:
      importRelativePath !== matched.relativePath ? importRelativePath : undefined,
  };
}

export function resolveMonacoRepositoryRelativeImportCandidates(fromRelativePath: string, specifier: string): string[] {
  const fromDir = dirname(normalizeRepositoryRelativePath(fromRelativePath));
  const rawTarget = normalizeRepositoryRelativePath(`${fromDir}/${specifier}`);
  const ext = getPathExtension(rawTarget);
  if (ext.length > 0) {
    const candidates = MODEL_SOURCE_EXTENSIONS.has(ext) ? [rawTarget] : [];
    if (["js", "mjs", "cjs"].includes(ext)) {
      const withoutExt = rawTarget.slice(0, -(ext.length + 1));
      candidates.push(
        ...["ts", "tsx", "mts", "cts", "d.ts"].map((sourceExt) => `${withoutExt}.${sourceExt}`),
      );
    }
    return Array.from(new Set(candidates));
  }

  const fileCandidates = RESOLVABLE_SOURCE_EXTENSIONS.map((extension) => `${rawTarget}${extension}`);
  const indexCandidates = RESOLVABLE_INDEX_EXTENSIONS.map((extension) => `${rawTarget}/index${extension}`);
  // 相对 import 的多段路径同样优先目录入口（如 ./ProjectDetail → index.tsx）
  const preferIndex = rawTarget.includes("/") || specifier.includes("/");
  const candidates = preferIndex
    ? [...indexCandidates, ...fileCandidates]
    : [...fileCandidates, ...indexCandidates];
  return Array.from(new Set(candidates));
}

const SCOPE_PACKAGE_RE = /^@[\w-]+(?:\/[\w.-]+)+$/;

function isScopePackageSpecifierImpl(specifier: string): boolean {
  // 形如 "@scope/pkg" 或 "@scope/pkg/sub/path"（含子路径）。
  // `fromDir/@scope/pkg` 拼出来的 rawTarget 以 "@" 开头但内部含 "/"，
  // 这里用 SCOPE_PACKAGE_RE 二次过滤。
  return SCOPE_PACKAGE_RE.test(specifier.trim());
}

export const isScopePackageSpecifier = isScopePackageSpecifierImpl;

/**
 * 为 npm scope 包（`@scope/pkg[/subpath]`）生成仓库内候选。
 *
 * 命中规则：
 *   - `node_modules/@scope/pkg[/subpath]<ext>` 优先；
 *   - `node_modules/@scope/pkg[/subpath]/index.<ext>` 仅当主路径无扩展时追加；
 *
 * 不读 package.json（避免异步依赖引入 onMouseDown 的额外 IPC）；
 * 实际项目里 scope 包的入口文件以 `.js` / `.d.ts` 居多，扩展名兜底已覆盖绝大多数场景。
 */
export function resolveScopePackageCandidates(specifier: string): string[] {
  const token = specifier.trim();
  if (!SCOPE_PACKAGE_RE.test(token)) return [];
  const normalized = normalizeRepositoryRelativePath(token);
  if (!normalized) return [];
  // rawTarget 始终位于 node_modules/<scope>/<pkg> 下，统一加前缀。
  const rawTarget = `node_modules/${normalized}`;
  const ext = getPathExtension(rawTarget);
  if (ext.length > 0) {
    const candidates = MODEL_SOURCE_EXTENSIONS.has(ext) ? [rawTarget] : [];
    if (["js", "mjs", "cjs"].includes(ext)) {
      const withoutExt = rawTarget.slice(0, -(ext.length + 1));
      candidates.push(
        ...["ts", "tsx", "mts", "cts", "d.ts"].map((sourceExt) => `${withoutExt}.${sourceExt}`),
      );
    }
    return Array.from(new Set(candidates));
  }
  return Array.from(
    new Set([
      ...RESOLVABLE_SOURCE_EXTENSIONS.map((extension) => `${rawTarget}${extension}`),
      ...RESOLVABLE_INDEX_EXTENSIONS.map((extension) => `${rawTarget}/index${extension}`),
    ]),
  );
}

/** 裸路径点击放行的常见源码与后端配置文件后缀（不污染 TS 依赖图的 MODEL_SOURCE_EXTENSIONS）。 */
const CLICKABLE_PATH_EXTENSIONS = new Set([
  ...MODEL_SOURCE_EXTENSIONS,
  "java",
  "kt",
  "kts",
  "scala",
  "sbt",
  "groovy",
  "gradle",
  "ftl",
  "ftlh",
  "ftlx",
  "yml",
  "yaml",
  "xml",
  "xsd",
  "xsl",
  "xslt",
  "wsdl",
  "pom",
  "fxml",
  "plist",
  "jrxml",
  "tld",
  "jsp",
  "jspx",
  "properties",
  "ini",
  "cfg",
  "conf",
  "cnf",
  "toml",
  "env",
  "sql",
  "ddl",
  "dml",
  "proto",
  "thrift",
  "graphql",
  "gql",
  "go",
  "rs",
  "py",
  "rb",
  "php",
  "cs",
  "c",
  "h",
  "cpp",
  "cc",
  "cxx",
  "hpp",
  "swift",
  "dart",
  "lua",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "bat",
  "cmd",
  "tf",
  "tfvars",
  "hcl",
  "dockerfile",
  "md",
  "markdown",
  "mdx",
  "txt",
  "html",
  "htm",
  "svg",
]);

/** 路由/页面目录点击：优先 React/TSX 入口，再试 ts/js/vue。 */
const PATH_CLICK_INDEX_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".vue"] as const;

/**
 * 为「裸路径点击」生成候选列表。
 *
 * 与 `resolveMonacoRepositoryRelativeImportCandidates` 的差异：
 * - 不要求 rawToken 来自引号内 import/export；
 * - 以 `@` 开头的路径不再被当作 scope 包名，而是仓库相对路径（仓库内少见但语法上等价）；
 * - 不带 `./`/`../` 前缀且不是 `@` 开头的路径（如 `src/foo`）被视作仓库根相对，
 *   不再做 fromDir 拼接，与 import/export 引号逻辑保持差异。
 *
 * 无扩展名且含 `/` 的路径（路由 root、页面目录等）优先尝试 `index.tsx` / `index.ts`，
 * 并额外尝试 `src/` 前缀（常见于 `root: 'pages/...'` 实际落在 `src/pages/...`）。
 */
export function resolvePathClickCandidates(fromRelativePath: string, rawToken: string): string[] {
  const token = rawToken.trim();
  if (!token) return [];

  const fromRelative = normalizeRepositoryRelativePath(fromRelativePath);
  const fromDir = dirname(fromRelative);
  const isAbsoluteStyle = !token.startsWith("./") && !token.startsWith("../") && !token.startsWith("@");

  const baseTargets: string[] = [];
  if (isAbsoluteStyle) {
    const asRoot = normalizeRepositoryRelativePath(token);
    if (asRoot) baseTargets.push(asRoot);
    // 当前文件在 src/ 下，或路径本身未带 src/：补一条 src/ 候选（路由 root 常见）
    if (asRoot && !asRoot.startsWith("src/")) {
      const underSrc = normalizeRepositoryRelativePath(`src/${asRoot}`);
      if (underSrc) {
        if (fromRelative === "src" || fromRelative.startsWith("src/")) {
          baseTargets.unshift(underSrc);
        } else {
          baseTargets.push(underSrc);
        }
      }
    }
  } else {
    const joined = normalizeRepositoryRelativePath(`${fromDir}/${token}`);
    if (joined) baseTargets.push(joined);
  }

  if (baseTargets.length === 0) return [];

  const out: string[] = [];
  for (const baseTarget of baseTargets) {
    const ext = getPathExtension(baseTarget);
    if (ext.length > 0) {
      if (CLICKABLE_PATH_EXTENSIONS.has(ext)) out.push(baseTarget);
      if (["js", "mjs", "cjs"].includes(ext)) {
        const withoutExt = baseTarget.slice(0, -(ext.length + 1));
        out.push(
          ...["ts", "tsx", "mts", "cts", "d.ts"].map((sourceExt) => `${withoutExt}.${sourceExt}`),
        );
      }
      continue;
    }

    const fileCandidates = RESOLVABLE_SOURCE_EXTENSIONS.map((extension) => `${baseTarget}${extension}`);
    const indexCandidates = PATH_CLICK_INDEX_EXTENSIONS.map((extension) => `${baseTarget}/index${extension}`);
    const preferIndex = baseTarget.includes("/");
    out.push(...(preferIndex ? [...indexCandidates, ...fileCandidates] : [...fileCandidates, ...indexCandidates]));
  }
  return Array.from(new Set(out));
}

function setRepositorySyncSignature(
  signatures: Map<string, string>,
  repositoryPath: string,
  signature: string,
): void {
  signatures.delete(repositoryPath);
  signatures.set(repositoryPath, signature);
  while (signatures.size > MAX_REPOSITORY_SYNC_SIGNATURES) {
    const oldest = signatures.keys().next().value;
    if (oldest === undefined) break;
    signatures.delete(oldest);
  }
}

function isRelativeModuleSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function monacoLanguageForTypeScriptModel(relativePath: string): string {
  const ext = getPathExtension(relativePath);
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return "javascript";
  if (ext === "json") return "json";
  return "typescript";
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(0, i) : "";
}

function getPathExtension(path: string): string {
  const fileName = path.split(/[\\/]/).pop() ?? "";
  const i = fileName.lastIndexOf(".");
  return i >= 0 ? fileName.slice(i + 1).toLowerCase() : "";
}

function normalizeRepositoryRelativePath(path: string): string {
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

function stableHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
