/**
 * 扩展名 → Monaco 内置语言 ID 映射。
 * 仅映射到 `monaco-editor/esm/vs/basic-languages` 或内置 language worker 真实存在的语言 ID，
 * 避免返回 `kt`/`rb`/`cs`/`toml` 等无效 ID 导致回退为无高亮文本。
 */
const MONACO_LANGUAGE_BY_EXTENSION: Record<string, string> = {
  // 文档与文本
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  txt: "plaintext",
  log: "plaintext",

  // 前端 / JS / TS
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  json: "json",
  jsonc: "json",
  json5: "json",
  css: "css",
  less: "less",
  scss: "scss",
  html: "html",
  htm: "html",
  vue: "vue",
  vm: "html",
  vtl: "html",

  // Java / JVM 生态
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  scala: "scala",
  sbt: "scala",
  groovy: "java",
  gradle: "java",
  ftl: "freemarker2",
  ftlh: "freemarker2",
  ftlx: "freemarker2",

  // YAML / XML / 后端配置文件
  yml: "yaml",
  yaml: "yaml",
  xml: "xml",
  svg: "xml",
  xsd: "xml",
  xsl: "xml",
  xslt: "xml",
  wsdl: "xml",
  pom: "xml",
  fxml: "xml",
  plist: "xml",
  jrxml: "xml",
  tld: "xml",
  jsp: "xml",
  jspx: "xml",
  csproj: "xml",
  vbproj: "xml",
  props: "xml",
  targets: "xml",
  iml: "xml",
  properties: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  cnf: "ini",
  toml: "ini",
  env: "ini",

  // 数据库 / 接口 IDL
  sql: "sql",
  ddl: "sql",
  dml: "sql",
  cql: "sql",
  psql: "sql",
  hql: "sql",
  proto: "protobuf",
  thrift: "protobuf",
  graphql: "graphql",
  gql: "graphql",

  // 后端与系统语言
  go: "go",
  rs: "rust",
  py: "python",
  pyi: "python",
  pyw: "python",
  rb: "ruby",
  php: "php",
  cs: "csharp",
  c: "c",
  h: "cpp",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  swift: "swift",
  dart: "dart",
  lua: "lua",
  pl: "perl",
  pm: "perl",
  r: "r",
  ex: "elixir",
  exs: "elixir",

  // 脚本 / 运维 / 容器 / IaC
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  bat: "bat",
  cmd: "bat",
  dockerfile: "dockerfile",
  tf: "hcl",
  tfvars: "hcl",
  hcl: "hcl",
};

const MONACO_LANGUAGE_BY_FILENAME: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "shell",
  gnumakefile: "shell",
  jenkinsfile: "java",
  ".env": "ini",
  ".editorconfig": "ini",
  ".gitconfig": "ini",
  ".npmrc": "ini",
  ".classpath": "xml",
  ".project": "xml",
  ".gitignore": "plaintext",
  ".gitattributes": "plaintext",
  ".dockerignore": "plaintext",
  readme: "plaintext",
  license: "plaintext",
  changelog: "plaintext",
};

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif"]);

const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "avi", "mkv", "m4v", "wmv", "flv", "mpeg", "mpg"]);

const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus", "weba"]);
const INLINE_VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v"]);
const MERMAID_EXTENSIONS = new Set(["mmd", "mermaid"]);

const EXCEL_EXTENSIONS = new Set(["xlsx", "xls", "xlsm", "xlsb", "csv"]);

const PPT_EXTENSIONS = new Set(["pptx", "ppt", "ppsx", "pps"]);

export interface RepositoryImageTabState {
  src: string;
  title?: string;
  siblingImages?: string[];
  currentIndex?: number;
  loading?: boolean;
  error?: string | null;
  /** 直接 URL/dataUrl 预览（如输入框粘贴附件或外链图片），不依赖磁盘文件。 */
  direct?: boolean;
}

export type RepositoryBinaryPreviewState =
  | { kind: "audio" | "video"; relativePath: string; blobUrl: string; absolutePath: string; byteLen?: number }
  | {
      kind: "image";
      relativePath: string;
      src: string;
      rootPath?: string;
      siblingImages?: string[];
      currentIndex?: number;
      loading?: boolean;
    }
  | { kind: "pdf"; relativePath: string; blobUrl: string }
  | { kind: "docx"; relativePath: string; html: string }
  | { kind: "doc"; relativePath: string; absolutePath: string };

function normalizeRelativePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

function getOriginalFileName(path: string): string {
  return normalizeRelativePath(path).split("/").pop() ?? "";
}

/** 获取相对路径所在的父目录（仓库根目录返回空字符串 `""`）。 */
export function getParentDirectoryFromRelativePath(relativePath: string): string {
  const normalized = normalizeRelativePath(relativePath);
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "";
  }
  return normalized.slice(0, lastSlash);
}

/**
 * 从同目录条目中筛选出所有图片并按文件名排序（与侧栏文件树顺序保持一致），
 * 同时保证当前图片路径一定包含在结果中并返回其索引。
 */
export function extractSiblingImagePaths(
  entries: ReadonlyArray<{ path: string; isDir: boolean }>,
  currentRelativePath: string,
): { siblingImages: string[]; currentIndex: number } {
  const normalizedCurrent = normalizeRelativePath(currentRelativePath);
  const seen = new Set<string>();
  const images: string[] = [];

  for (const entry of entries) {
    if (entry.isDir) continue;
    const normalized = normalizeRelativePath(entry.path);
    if (!normalized || seen.has(normalized) || !isImageFilePath(normalized)) continue;
    seen.add(normalized);
    images.push(normalized);
  }

  if (normalizedCurrent && !seen.has(normalizedCurrent)) {
    seen.add(normalizedCurrent);
    images.push(normalizedCurrent);
  }

  images.sort((left, right) => {
    const cmp = getOriginalFileName(left).localeCompare(getOriginalFileName(right));
    return cmp !== 0 ? cmp : left.localeCompare(right);
  });

  const currentIndex = Math.max(0, images.indexOf(normalizedCurrent));
  return { siblingImages: images, currentIndex };
}

/** 计算循环切换后的下一张图片索引。 */
export function resolveNextImageIndex(currentIndex: number, total: number, delta: -1 | 1): number {
  if (total <= 1) return 0;
  return (currentIndex + delta + total) % total;
}

function getPathName(path: string): string {
  return path.split(/[\\/]/).pop()?.toLowerCase() ?? "";
}

function getPathExt(path: string): string {
  const fileName = getPathName(path);
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === fileName.length - 1) {
    return "";
  }
  return fileName.slice(lastDot + 1);
}

export function isImageFilePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(getPathExt(path));
}

export function mimeTypeForImagePath(path: string): string {
  const ext = getPathExt(path);
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    case "ico":
      return "image/x-icon";
    case "avif":
      return "image/avif";
    default:
      return "application/octet-stream";
  }
}

export function isPdfFilePath(path: string): boolean {
  return getPathExt(path) === "pdf";
}

export function isDocxFilePath(path: string): boolean {
  return getPathExt(path) === "docx";
}

export function isLegacyDocFilePath(path: string): boolean {
  return getPathExt(path) === "doc";
}

export function isVideoFilePath(path: string): boolean {
  return VIDEO_EXTENSIONS.has(getPathExt(path));
}

export function isAudioFilePath(path: string): boolean {
  return AUDIO_EXTENSIONS.has(getPathExt(path));
}

export function isInlineVideoFilePath(path: string): boolean {
  return INLINE_VIDEO_EXTENSIONS.has(getPathExt(path));
}

export function isMermaidFilePath(path: string): boolean {
  return MERMAID_EXTENSIONS.has(getPathExt(path));
}

export function mediaMimeType(path: string): string {
  const types: Record<string, string> = {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    ogg: "audio/ogg",
    opus: "audio/ogg",
    weba: "audio/webm",
    m4a: "audio/mp4",
    aac: "audio/aac",
    flac: "audio/flac",
    mp4: "video/mp4",
    m4v: "video/mp4",
    mov: "video/quicktime",
    webm: "video/webm",
  };
  return types[getPathExt(path)] ?? "application/octet-stream";
}

export function isExcelFilePath(path: string): boolean {
  return EXCEL_EXTENSIONS.has(getPathExt(path));
}

export function isPptFilePath(path: string): boolean {
  return PPT_EXTENSIONS.has(getPathExt(path));
}

/**
 * .pptx / .ppsx 是 OOXML 包，可应用内解析预览；
 * 旧版二进制 .ppt / .pps 没有解析器，仍交给系统默认应用。
 */
export function isPptxFilePath(path: string): boolean {
  const ext = getPathExt(path);
  return ext === "pptx" || ext === "ppsx";
}

/** 点击后交给系统默认应用打开（视频 / Excel / PPT 等），不用 Monaco。 */
export function isRepositoryExternalDefaultAppPath(path: string): boolean {
  return (isVideoFilePath(path) && !isInlineVideoFilePath(path)) || isExcelFilePath(path) || isPptFilePath(path);
}

export function isRepositoryBinaryPreviewPath(path: string): boolean {
  return (
    isAudioFilePath(path) ||
    isInlineVideoFilePath(path) ||
    isImageFilePath(path) ||
    isPdfFilePath(path) ||
    isDocxFilePath(path) ||
    isLegacyDocFilePath(path)
  );
}

/** 是否应在内置 Monaco 编辑器中打开（非图片/PDF/Office/视频等专用路径）。 */
export function shouldOpenRepositoryFileInMonaco(path: string): boolean {
  return !isRepositoryBinaryPreviewPath(path) && !isRepositoryExternalDefaultAppPath(path);
}

export function isMonacoSupportedFilePath(path: string): boolean {
  return shouldOpenRepositoryFileInMonaco(path);
}

export function monacoLanguageFromRepositoryPath(path: string | null): string {
  if (!path) return "plaintext";
  const fileName = getPathName(path);
  if (!fileName) return "plaintext";
  if (fileName === ".env" || fileName.startsWith(".env.")) {
    return "ini";
  }
  if (fileName === "dockerfile" || fileName.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  if (fileName in MONACO_LANGUAGE_BY_FILENAME) {
    return MONACO_LANGUAGE_BY_FILENAME[fileName]!;
  }
  const ext = getPathExt(path);
  if (ext && ext in MONACO_LANGUAGE_BY_EXTENSION) {
    return MONACO_LANGUAGE_BY_EXTENSION[ext]!;
  }
  return "plaintext";
}
