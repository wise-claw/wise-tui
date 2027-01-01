import type { ToolUsePart } from "../types";
import {
  expandFileEditToolParts,
  extractToolFileEditPreview,
  isFileEditToolName,
  relativePathInRepository,
} from "./toolFileEditPreview";

export type ToolActivityKind = "explore" | "edit" | "search" | "command" | "browser" | "desktop" | "tool";

export interface ToolGroupActivitySummary {
  /** 主文案，如「探索了 SKILL.md，2 次搜索，执行 1 条命令」 */
  label: string;
  /** 语义分段，用于摘要换行时按完整短语断行，避免「执行 9 条 / 命令」被拆断 */
  segments: string[];
  /** 运行中当前最活跃工具的高层次人类可读焦点摘要（如「正在检查鉴权逻辑…」） */
  liveFocus: string | null;
  addedLines: number;
  removedLines: number;
  errorCount: number;
  running: boolean;
  /** 参与摘要的工具总数（不含空名结果行） */
  toolCount: number;
}

function pickActivityFilePath(part: ToolUsePart): string {
  const previewPath = extractToolFileEditPreview(part)?.filePath;
  if (previewPath) return previewPath;
  const input =
    part.input && typeof part.input === "object" && !Array.isArray(part.input)
      ? (part.input as Record<string, unknown>)
      : {};
  for (const key of [
    "file_path",
    "filePath",
    "path",
    "target_file",
    "targetFile",
    "TargetFile",
    "absolute_path",
    "absolutePath",
    "AbsolutePath",
    "target_directory",
    "DirectoryPath",
    "SearchDirectory",
    "SearchPath",
    "root",
    "uri",
  ]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  const location = part.locations?.find((item) => item.path?.trim());
  return location?.path?.trim() ?? "";
}

function normalizeActivityFileKey(
  rawPath: string,
  repositoryPath: string | null,
): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^file:\/\//i, "").trim();
  if (!normalized) return "";
  const rel = repositoryPath
    ? relativePathInRepository(repositoryPath, normalized) ?? normalized
    : normalized;
  return rel.replace(/^\.\//, "").replace(/\/+$/, "");
}

function pickPathBasename(part: ToolUsePart): string {
  const previewName = extractToolFileEditPreview(part)?.fileName;
  if (previewName) return previewName;
  const raw = pickActivityFilePath(part);
  if (!raw) return "";
  const normalized = raw.replace(/\\/g, "/").replace(/^file:\/\//i, "");
  return normalized.split("/").filter(Boolean).pop() || normalized;
}

const INTERNAL_BOOKKEEPING_TOOL_NAMES = new Set([
  "update_steps",
  "update_plan",
  "task_boundary",
  "todowrite",
  "todo_write",
]);

export function classifyToolActivity(part: ToolUsePart): ToolActivityKind | null {
  const raw = part.name.trim();
  if (!raw || raw.toLowerCase() === "unknown") return null;
  const name = raw.toLowerCase();

  if (INTERNAL_BOOKKEEPING_TOOL_NAMES.has(name)) return null;
  if (isFileEditToolName(name)) return "edit";
  if (
    name === "read" ||
    name === "read_file" ||
    name === "view_file" ||
    name === "view_file_outline" ||
    name === "view_code_item" ||
    name === "view_content_chunk" ||
    name === "read_url_content" ||
    name === "glob" ||
    name === "find_by_name" ||
    name === "list_dir" ||
    name === "ls" ||
    name === "view_image" ||
    name.startsWith("codegraph_")
  ) {
    return "explore";
  }
  if (
    name === "grep" ||
    name === "grep_search" ||
    name === "rg" ||
    name === "web_search" ||
    name === "websearch" ||
    name === "search_web"
  ) {
    return "search";
  }
  if (
    name === "bash" ||
    name === "exec" ||
    name === "exec_command" ||
    name === "shell" ||
    name === "shell_command" ||
    name === "local_shell" ||
    name === "write_stdin" ||
    name === "run_command" ||
    name === "execute_command"
  ) {
    return "command";
  }
  if (
    name.startsWith("browser_") ||
    name.includes("stagehand") ||
    name.includes("playwright") ||
    name.includes("chrome_devtools")
  ) {
    return "browser";
  }
  if (
    name.includes("cua_") ||
    name.includes("cua-driver") ||
    name.includes("computer_use")
  ) {
    return "desktop";
  }
  return "tool";
}

function buildLiveFocusFromPart(part: ToolUsePart): string | null {
  const input =
    part.input && typeof part.input === "object" && !Array.isArray(part.input)
      ? (part.input as Record<string, unknown>)
      : {};
  for (const key of ["toolSummary", "description", "focus"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0 && val.trim().length <= 64) {
      return val.trim();
    }
  }
  const kind = classifyToolActivity(part);
  if (!kind) return null;
  const basename = pickPathBasename(part);
  if (kind === "edit") return basename ? `正在修改 ${basename}` : "正在修改文件";
  if (kind === "explore") return basename ? `正在查阅 ${basename}` : "正在探索代码库";
  if (kind === "search") {
    const query = typeof input.pattern === "string"
      ? input.pattern.trim()
      : typeof input.query === "string"
        ? input.query.trim()
        : "";
    return query ? `正在检索「${query.slice(0, 28)}」` : "正在检索代码";
  }
  if (kind === "command") {
    const cmd = [
      input.command,
      input.CommandLine,
      input.commandLine,
      input.command_line,
      input.cmd,
    ].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim() ?? "";
    return cmd ? `正在执行 ${cmd.slice(0, 36)}` : "正在执行命令";
  }
  if (kind === "browser") return "正在自动操作网页";
  if (kind === "desktop") return "正在自动操作桌面应用";
  return `正在运行 ${part.name}`;
}

function joinZhParts(parts: string[]): string {
  return parts.filter(Boolean).join("，");
}

/**
 * 将连续 tool_use 收成 Cursor 风格单行摘要（中文）。
 * 例：探索了 SKILL.md，2 次搜索，2 个工具，执行 1 条命令
 *     编辑了 5 个文件，探索了 2 个文件 +79 -56
 */
export function buildToolGroupActivitySummary(
  parts: readonly ToolUsePart[],
  repositoryPath: string | null = null,
): ToolGroupActivitySummary {
  let exploreCalls = 0;
  let editCalls = 0;
  let search = 0;
  let command = 0;
  let browser = 0;
  let desktop = 0;
  let tool = 0;
  let addedLines = 0;
  let removedLines = 0;
  let errorCount = 0;
  let running = false;
  let liveFocus: string | null = null;
  let firstExploreName = "";
  let firstEditName = "";
  const editedFileKeys = new Set<string>();
  let unnamedEditCount = 0;
  const exploredFileKeys = new Set<string>();
  let unnamedExploreCount = 0;

  for (const part of parts) {
    const isActivePart = part.status === "running" || part.status === "pending";
    if (isActivePart) {
      running = true;
      const focusCandidate = buildLiveFocusFromPart(part);
      if (focusCandidate) liveFocus = focusCandidate;
    }
    if (part.status === "error" || Boolean(part.error?.trim())) errorCount += 1;

    const kind = classifyToolActivity(part);
    if (!kind) continue;

    const basename = pickPathBasename(part);
    if (kind === "explore") {
      exploreCalls += 1;
      if (!firstExploreName && basename) firstExploreName = basename;
      const rawPath = pickActivityFilePath(part);
      const key = normalizeActivityFileKey(rawPath, repositoryPath);
      if (key) {
        exploredFileKeys.add(key);
      } else {
        unnamedExploreCount += 1;
      }
    } else if (kind === "edit") {
      editCalls += 1;
      const expanded = expandFileEditToolParts(part);
      let matchedPreview = false;
      for (const slice of expanded) {
        const preview = extractToolFileEditPreview(slice);
        if (!preview) continue;
        matchedPreview = true;
        addedLines += preview.addedLineCount;
        removedLines += preview.removedLineCount;
        if (!firstEditName && preview.fileName) firstEditName = preview.fileName;
        const key = normalizeActivityFileKey(preview.filePath, repositoryPath);
        if (key) {
          editedFileKeys.add(key);
        } else {
          unnamedEditCount += 1;
        }
      }
      if (!matchedPreview) {
        if (!firstEditName && basename) firstEditName = basename;
        const rawPath = pickActivityFilePath(part);
        const key = normalizeActivityFileKey(rawPath, repositoryPath);
        if (key) {
          editedFileKeys.add(key);
        } else {
          unnamedEditCount += 1;
        }
      }
    } else if (kind === "search") {
      search += 1;
    } else if (kind === "command") {
      command += 1;
    } else if (kind === "browser") {
      browser += 1;
    } else if (kind === "desktop") {
      desktop += 1;
    } else {
      tool += 1;
    }
  }

  const editFileCount = editedFileKeys.size + unnamedEditCount;
  const exploreFileCount = exploredFileKeys.size + unnamedExploreCount;
  const toolCount = exploreCalls + editCalls + search + command + browser + desktop + tool;
  const segments: string[] = [];

  if (editFileCount > 0) {
    if (editFileCount === 1 && firstEditName) {
      segments.push(`编辑了 ${firstEditName}`);
    } else {
      segments.push(`编辑了 ${editFileCount} 个文件`);
    }
  }

  if (exploreFileCount > 0) {
    // 对照 Codex 桌面端：即使同组里有编辑，也保留首个被探索文件名（「探索了 a.ts 等 3 个文件」），
    // 而不是退化成「探索了 3 个文件」，让读者能立刻定位到这一轮读的是什么。
    if (exploreFileCount === 1 && firstExploreName) {
      segments.push(`探索了 ${firstExploreName}`);
    } else if (exploreFileCount > 1 && firstExploreName) {
      segments.push(`探索了 ${firstExploreName} 等 ${exploreFileCount} 个文件`);
    } else {
      segments.push(`探索了 ${exploreFileCount} 个文件`);
    }
  }

  if (search > 0) {
    segments.push(search === 1 ? "1 次搜索" : `${search} 次搜索`);
  }

  if (browser > 0) {
    segments.push(browser === 1 ? "操作网页 1 次" : `操作网页 ${browser} 次`);
  }

  if (desktop > 0) {
    segments.push(desktop === 1 ? "操作桌面 1 次" : `操作桌面 ${desktop} 次`);
  }

  if (tool > 0) {
    segments.push(tool === 1 ? "1 个工具" : `${tool} 个工具`);
  }

  if (command > 0) {
    segments.push(command === 1 ? "执行 1 条命令" : `执行 ${command} 条命令`);
  }

  if (segments.length === 0) {
    segments.push(toolCount > 0 ? `${toolCount} 个工具` : "工具调用");
  }
  if (errorCount > 0) {
    segments.push(`${errorCount} 失败`);
  }
  const label = joinZhParts(segments);

  return {
    label,
    segments,
    liveFocus,
    addedLines,
    removedLines,
    errorCount,
    running,
    toolCount,
  };
}
