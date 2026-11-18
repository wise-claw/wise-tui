import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { workspaceBootstrapSelectionToSddMode } from "../constants/workspaceBootstrapAddons";
import { gitCloneRepository, gitInit, prepareEmptyRepositoryDir } from "./git";
import type {
  AddRepositoryOptions,
  ProjectItem,
  ProjectSddMode,
  Repository,
  RepositoryAcquireParams,
  SddMode,
} from "../types";
import {
  normalizeRepositoryAcquireParams,
  type RepositoryAcquireMode,
} from "../utils/repositoryAcquire";

/**
 * Open native folder picker dialog.
 * Returns selected directory path, or null if user cancelled.
 */
export async function pickFolder(defaultPath?: string): Promise<string | null> {
  try {
    const result = await open({
      directory: true,
      multiple: false,
      defaultPath: defaultPath?.trim() || undefined,
    });
    if (typeof result === "string") return result;
    if (Array.isArray(result)) {
      const arr = result as string[];
      if (arr.length > 0) return arr[0];
    }
    return null;
  } catch {
    return null;
  }
}

export type ResolveRepositoryAcquirePathResult =
  | { ok: true; path: string }
  | { ok: false; cancelled: boolean; error?: string };

/**
 * 按关联仓库弹窗所选方式解析最终仓库目录：已有目录选择器、新建空目录+init、或 git clone。
 */
export async function resolveRepositoryAcquirePath(
  acquire: RepositoryAcquireParams | undefined,
  context?: { defaultParentPath?: string },
): Promise<ResolveRepositoryAcquirePathResult> {
  const params = normalizeRepositoryAcquireParams(acquire);
  const mode: RepositoryAcquireMode = params.mode;

  if (mode === "pick_existing") {
    const preset = params.existingPath?.trim() ?? "";
    if (preset) {
      const accessible = await pathIsAccessibleDirectory(preset);
      if (!accessible) {
        return { ok: false, cancelled: false, error: "所选路径不存在或不是目录" };
      }
      return { ok: true, path: preset };
    }
    const path = await pickFolder();
    if (!path) return { ok: false, cancelled: true };
    return { ok: true, path };
  }

  const parentPath = params.parentPath?.trim() || context?.defaultParentPath?.trim() || "";
  if (!parentPath) {
    return { ok: false, cancelled: false, error: "请选择父目录" };
  }

  try {
    if (mode === "create_empty") {
      const folderName = params.folderName?.trim() ?? "";
      const path = await prepareEmptyRepositoryDir(parentPath, folderName);
      await gitInit(path);
      return { ok: true, path };
    }
    if (mode === "git_clone") {
      const url = params.gitUrl?.trim() ?? "";
      const folderName = params.folderName?.trim();
      const path = await gitCloneRepository(
        parentPath,
        url,
        folderName && folderName.length > 0 ? folderName : undefined,
      );
      return { ok: true, path };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, cancelled: false, error: message };
  }

  const path = await pickFolder();
  if (!path) return { ok: false, cancelled: true };
  return { ok: true, path };
}

/**
 * Create a new repository entry from a selected folder path.
 */
export async function createRepositoryFromPath(folderPath: string): Promise<Repository> {
  return invoke<Repository>("create_repository_from_path", {
    folderPath,
    repositoryType: "frontend",
    iconDisplayName: null,
    iconColor: null,
  });
}

export async function reconcileRepositoryChildren(parentPath: string): Promise<Repository[]> {
  return invoke<Repository[]>("reconcile_repository_children", { parentPath });
}

export async function createRepositoryFromPathWithType(
  folderPath: string,
  repositoryType: Repository["repositoryType"],
  options?: AddRepositoryOptions,
): Promise<Repository> {
  const iconDisplayName = options?.iconDisplayName?.trim();
  const iconColor = options?.iconColor?.trim();
  const repository = await invoke<Repository>("create_repository_from_path", {
    folderPath,
    repositoryType,
    iconDisplayName: iconDisplayName && iconDisplayName.length > 0 ? iconDisplayName : null,
    iconColor: iconColor && iconColor.length > 0 ? iconColor : null,
  });
  const resolvedSddMode = options?.bootstrap
    ? workspaceBootstrapSelectionToSddMode(options.bootstrap)
    : options?.sddMode;
  if (resolvedSddMode && resolvedSddMode !== "auto") {
    return updateRepositorySddMode(repository.id, resolvedSddMode);
  }
  return repository;
}

export async function updateRepositoryIconDisplay(
  id: number,
  iconDisplayName: string | null,
): Promise<Repository> {
  const trimmed = iconDisplayName?.trim();
  return invoke<Repository>("update_repository_icon_display", {
    id,
    iconDisplayName: trimmed && trimmed.length > 0 ? trimmed : null,
  });
}

export interface RepositoryIconBadgePatch {
  repositoryType: Repository["repositoryType"];
  iconDisplayName: string | null;
  iconColor: string | null;
}

export async function updateRepositoryIconBadge(
  id: number,
  patch: RepositoryIconBadgePatch,
): Promise<Repository> {
  const iconDisplayName = patch.iconDisplayName?.trim();
  const iconColor = patch.iconColor?.trim();
  return invoke<Repository>("update_repository_icon_badge", {
    id,
    repositoryType: patch.repositoryType,
    iconDisplayName: iconDisplayName && iconDisplayName.length > 0 ? iconDisplayName : null,
    iconColor: iconColor && iconColor.length > 0 ? iconColor : null,
  });
}

export async function updateRepositoryDisplayName(
  id: number,
  displayName: string | null,
): Promise<Repository> {
  const trimmed = displayName?.trim();
  return invoke<Repository>("update_repository_display_name", {
    id,
    displayName: trimmed && trimmed.length > 0 ? trimmed : null,
  });
}

/** 重新绑定仓库目录：更新注册路径，`name` 随后端同步为新目录末段。 */
export async function updateRepositoryPath(id: number, path: string): Promise<Repository> {
  return invoke<Repository>("update_repository_path", { id, path: path.trim() });
}

export async function updateRepositoryMainOwnerAgent(
  id: number,
  mainOwnerAgentName: string | null,
): Promise<Repository> {
  const trimmed = mainOwnerAgentName?.trim();
  return invoke<Repository>("update_repository_main_owner_agent", {
    id,
    mainOwnerAgentName: trimmed && trimmed.length > 0 ? trimmed : null,
  });
}

export async function updateRepositorySddMode(
  id: number,
  sddMode: SddMode | null,
): Promise<Repository> {
  const allowed: SddMode[] = ["auto", "wise_trellis", "project_owned", "off"];
  if (sddMode !== null && !allowed.includes(sddMode)) {
    throw new Error(`WF_INVALID_INPUT: sddMode value not allowed: ${sddMode}`);
  }
  return invoke<Repository>("update_repository_sdd_mode", { id, sddMode });
}

/** 写入仓库的多角色标签数组。后端会去空白、去重、按 32 字符限制校验。 */
export async function updateRepositoryRoleTags(
  id: number,
  roleTags: ReadonlyArray<string>,
): Promise<Repository> {
  const normalized = Array.from(
    new Set(roleTags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)),
  );
  return invoke<Repository>("update_repository_role_tags", {
    id,
    roleTags: normalized,
  });
}

/** 写入项目根目录绝对路径（持有 `.trellis/`）。空串会被后端拒绝。 */
export async function updateProjectRootPath(
  projectId: string,
  rootPath: string,
): Promise<ProjectItem> {
  return invoke<ProjectItem>("update_project_root_path", {
    projectId,
    rootPath: rootPath.trim(),
  });
}

/** 写入项目级 SDD 模式。 */
export async function updateProjectSddMode(
  projectId: string,
  sddMode: ProjectSddMode,
): Promise<ProjectItem> {
  const allowed: ProjectSddMode[] = ["wise_trellis", "project_owned"];
  if (!allowed.includes(sddMode)) {
    throw new Error(`WF_INVALID_INPUT: project sddMode not allowed: ${sddMode}`);
  }
  return invoke<ProjectItem>("update_project_sdd_mode", { projectId, sddMode });
}

/** 写入项目级主会话 Agent。传 null 清空。 */
export async function updateProjectMainAgent(
  projectId: string,
  mainAgent: string | null,
): Promise<ProjectItem> {
  const trimmed = mainAgent?.trim();
  return invoke<ProjectItem>("update_project_main_agent", {
    projectId,
    mainAgent: trimmed && trimmed.length > 0 ? trimmed : null,
  });
}

/**
 * Load all saved repositories from persistent storage.
 */
export async function loadRepositories(): Promise<Repository[]> {
  try {
    return invoke<Repository[]>("list_repositories");
  } catch {
    return [];
  }
}

/** 当前机器上路径是否存在且为目录（换机后用于判断 ~/.wise 里旧绝对路径是否仍有效）。 */
export async function pathIsAccessibleDirectory(path: string): Promise<boolean> {
  const trimmed = path.trim();
  if (!trimmed) return false;
  try {
    return await invoke<boolean>("path_is_accessible_directory", { path: trimmed });
  } catch {
    return false;
  }
}

/**
 * Remove a repository by its id.
 */
export async function removeRepository(id: number): Promise<void> {
  return invoke("remove_repository_global", { id });
}

/**
 * Open a path in the system file explorer (Finder on macOS).
 */
export async function openInFinder(path: string): Promise<void> {
  return invoke("open_in_finder", { path });
}

/**
 * Open a repository path with a specific application or command.
 */
export async function openWorkspaceIn(
  path: string,
  options: {
    appName?: string;
    command?: string;
    args?: string[];
    /** 与 VS Code / Cursor CLI `-g` 一致：1-based 行、列；仅对 `code`/`cursor`/`codium` 命令生效 */
    gotoLine?: number;
    gotoColumn?: number;
    /**
     * IDE 打开仓库内相对目录：`path` 须为仓库根，本字段为相对目录（如 `src/api/foo`）。
     * Rust 侧对 VS Code 系 CLI 执行 `cursor 仓库根 -g 目录下首个源文件:1:1`，以整仓打开并靠近该目录。
     */
    graphIdeFolderRelative?: string | null;
    /**
     * 文件搜索等：`path` 为仓库根，本字段为要选中的相对文件。
     * VS Code 系 CLI 执行 `cursor 仓库根 -g 文件:行:列`（整仓为工作区，定位到该文件）。
     */
    ideGotoRelative?: string | null;
  },
): Promise<void> {
  return invoke("open_workspace_in", {
    path,
    appName: options.appName ?? null,
    command: options.command ?? null,
    args: options.args ?? [],
    gotoLine: options.gotoLine ?? null,
    gotoColumn: options.gotoColumn ?? null,
    graphIdeFolderRelative: options.graphIdeFolderRelative ?? null,
    ideGotoRelative: options.ideGotoRelative ?? null,
  });
}
