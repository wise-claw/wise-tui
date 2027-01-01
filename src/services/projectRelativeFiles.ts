import { invoke } from "@tauri-apps/api/core";

/** 读取仓库根目录下的相对路径 UTF-8 文件（由 Tauri 侧做路径安全校验）。 */
export async function readProjectRelativeFile(repositoryPath: string, relativePath: string): Promise<string> {
  return invoke<string>("read_project_relative_file", {
    projectPath: repositoryPath,
    relativePath,
  });
}

export interface ProjectRelativeFileMatch {
  relativePath: string;
  content: string;
}

/** 按顺序读取第一个存在的候选；一次 IPC 完成整组模块路径探测。 */
export async function readFirstProjectRelativeFile(
  repositoryPath: string,
  relativePaths: string[],
): Promise<ProjectRelativeFileMatch | null> {
  return invoke<ProjectRelativeFileMatch | null>("read_first_project_relative_file", {
    projectPath: repositoryPath,
    relativePaths,
  });
}

export interface ProjectRelativeFileText {
  content: string;
  byteLen: number;
  mtimeMs: number;
}

export interface ProjectRelativeFileStat {
  byteLen: number;
  mtimeMs: number;
}

export type ProbedProjectPathKind = "file" | "dir";

export interface ProbedProjectPath {
  path: string;
  kind: ProbedProjectPathKind;
}

/** 批量探测候选路径在仓库或本机是否存在（仅返回存在的路径及其类型）。 */
export async function probeProjectPaths(
  repositoryPath: string | null | undefined,
  paths: string[],
): Promise<ProbedProjectPath[]> {
  if (paths.length === 0) return [];
  return invoke<ProbedProjectPath[]>("probe_project_paths", {
    projectPath: repositoryPath?.trim() || null,
    paths,
  });
}

/**
 * 仓库文件编辑器专用读取：超过 4MiB 由后端拒绝，避免多 MB 正文整包 IPC。
 * 错误信息含「4MB 编辑器上限」时可引导用户用系统应用打开。
 */
export async function readProjectRelativeFileForEditor(
  repositoryPath: string,
  relativePath: string,
): Promise<ProjectRelativeFileText> {
  return invoke<ProjectRelativeFileText>("read_project_relative_file_for_editor", {
    projectPath: repositoryPath,
    relativePath,
  });
}

/** 轻量 stat（mtime/size），供轮询跳过未变更文件的全文重读。 */
export async function statProjectRelativeFile(
  repositoryPath: string,
  relativePath: string,
): Promise<ProjectRelativeFileStat> {
  return invoke<ProjectRelativeFileStat>("stat_project_relative_file", {
    projectPath: repositoryPath,
    relativePath,
  });
}

export function editorDiskStatUnchanged(
  prev: ProjectRelativeFileStat | null | undefined,
  next: ProjectRelativeFileStat,
): boolean {
  return (
    prev != null && prev.mtimeMs === next.mtimeMs && prev.byteLen === next.byteLen
  );
}

/** 是否为编辑器封顶读拒绝（文件过大）。 */
export function isEditorFileTooLargeError(error: unknown): boolean {
  let msg = "";
  if (error instanceof Error) msg = error.message;
  else if (typeof error === "string") msg = error;
  else if (typeof error === "object" && error !== null) {
    const maybe = (error as { message?: unknown }).message;
    if (typeof maybe === "string") msg = maybe;
    else msg = String(error);
  } else {
    msg = String(error ?? "");
  }
  return msg.includes("4MB 编辑器上限") || msg.includes("超过 4MB");
}

export type EditorFileReadFailureKind = "too-large" | "missing" | "not-regular-file" | "binary" | "other";

/** 编辑器读盘失败分类：供打开文件时给出区分「不存在 / 非文件 / 过大 / 二进制 / 其它」的提示。 */
export function classifyEditorFileReadError(error: unknown): EditorFileReadFailureKind {
  if (isEditorFileTooLargeError(error)) return "too-large";
  let msg = "";
  if (error instanceof Error) msg = error.message;
  else if (typeof error === "string") msg = error;
  else if (typeof error === "object" && error !== null) {
    const maybe = (error as { message?: unknown }).message;
    msg = typeof maybe === "string" ? maybe : String(error);
  } else {
    msg = String(error ?? "");
  }
  if (/文件不存在或无法访问|No such file|not found|cannot find/i.test(msg)) return "missing";
  if (msg.includes("目标不是普通文件")) return "not-regular-file";
  if (/valid UTF-8|invalid utf-8|二进制/i.test(msg)) return "binary";
  return "other";
}

/** 读取仓库内文件的原始字节（Base64），用于图片预览等不受 asset protocol scope 限制的场景。 */
export async function readProjectRelativeFileBase64(
  repositoryPath: string,
  relativePath: string,
): Promise<string> {
  return invoke<string>("read_project_relative_file_base64", {
    projectPath: repositoryPath,
    relativePath,
  });
}

/** 列出仓库内相对目录下的文件名（单层，不递归）。 */
export async function listProjectRelativeDirectory(
  repositoryPath: string,
  relativePath: string,
): Promise<string[]> {
  return invoke<string[]>("list_project_relative_directory", {
    projectPath: repositoryPath,
    relativePath,
  });
}

/** 覆盖写入仓库根目录下相对路径 UTF-8 文件（由 Tauri 侧做路径安全校验）。 */
export async function writeProjectRelativeFile(
  repositoryPath: string,
  relativePath: string,
  payload: string,
): Promise<void> {
  return invoke<void>("write_project_relative_file", {
    projectPath: repositoryPath,
    relativePath,
    payload,
  });
}

/** 向仓库 `.wise/` 下相对路径文件追加 UTF-8 内容。 */
export async function appendProjectRelativeFile(
  repositoryPath: string,
  relativePath: string,
  payload: string,
): Promise<void> {
  return invoke<void>("append_project_relative_file", {
    projectPath: repositoryPath,
    relativePath,
    payload,
  });
}

/** 读取 `~/.wise` 下的相对路径 UTF-8 文件。 */
export async function readWiseRelativeFile(relativePath: string): Promise<string> {
  return invoke<string>("read_wise_relative_file", {
    relativePath,
  });
}

/** 向 `~/.wise` 下的相对路径文件追加 UTF-8 内容。 */
export async function appendWiseRelativeFile(relativePath: string, payload: string): Promise<void> {
  return invoke<void>("append_wise_relative_file", {
    relativePath,
    payload,
  });
}
