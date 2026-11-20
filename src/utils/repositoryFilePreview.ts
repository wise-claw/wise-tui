const MONACO_SUPPORTED_EXTENSIONS = new Set([
  "md",
  "markdown",
  "txt",
  "log",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "mts",
  "cts",
  "tsx",
  "py",
  "sh",
  "bash",
  "zsh",
  "json",
  "jsonc",
  "yml",
  "yaml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "xml",
  "svg",
  "sql",
  "css",
  "less",
  "scss",
  "html",
  "vue",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cpp",
  "cc",
  "hpp",
  "cs",
  "php",
  "rb",
  "pl",
  "r",
]);

const MONACO_SUPPORTED_FILENAMES = new Set([
  "dockerfile",
  "makefile",
  ".gitignore",
  ".gitattributes",
  ".npmrc",
  ".editorconfig",
  ".env",
  ".env.example",
  "readme",
  "license",
  "changelog",
]);

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif"]);

const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "webm", "avi", "mkv", "m4v", "wmv", "flv", "mpeg", "mpg"]);

const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus", "weba"]);
const INLINE_VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v"]);
const MERMAID_EXTENSIONS = new Set(["mmd", "mermaid"]);

const EXCEL_EXTENSIONS = new Set(["xlsx", "xls", "xlsm", "xlsb", "csv"]);

const PPT_EXTENSIONS = new Set(["pptx", "ppt", "ppsx", "pps"]);

export type RepositoryBinaryPreviewState =
  | { kind: "audio" | "video"; relativePath: string; blobUrl: string; absolutePath: string }
  | { kind: "image"; relativePath: string; src: string }
  | { kind: "pdf"; relativePath: string; blobUrl: string }
  | { kind: "docx"; relativePath: string; html: string }
  | { kind: "doc"; relativePath: string; absolutePath: string };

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
  if (fileName === ".env" || fileName.startsWith(".env.")) {
    return "plaintext";
  }
  if (["dockerfile", "makefile"].includes(fileName)) {
    return fileName === "dockerfile" ? "dockerfile" : "makefile";
  }
  if (MONACO_SUPPORTED_FILENAMES.has(fileName)) {
    return "plaintext";
  }
  const ext = getPathExt(path);
  if (["md", "markdown"].includes(ext)) return "markdown";
  if (["js", "mjs", "cjs", "jsx"].includes(ext)) return "javascript";
  if (["ts", "mts", "cts", "tsx"].includes(ext)) return "typescript";
  if (ext === "py") return "python";
  if (["sh", "bash", "zsh"].includes(ext)) return "shell";
  if (["json", "jsonc"].includes(ext)) return "json";
  if (["yml", "yaml"].includes(ext)) return "yaml";
  if (ext === "toml") return "toml";
  if (["ini", "cfg", "conf"].includes(ext)) return "ini";
  if (ext === "xml" || ext === "svg") return "xml";
  if (ext === "sql") return "sql";
  if (["css", "less", "scss"].includes(ext)) return "css";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "vue") return "html";
  if (ext === "rs") return "rust";
  if (ext === "go") return "go";
  if (MONACO_SUPPORTED_EXTENSIONS.has(ext)) {
    return ext;
  }
  return "plaintext";
}
