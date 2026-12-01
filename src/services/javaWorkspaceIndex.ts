import { invoke } from "@tauri-apps/api/core";

export interface JavaTypeIndexEntry {
  name: string;
  fqcn: string;
  packageName: string;
  kind: "interface" | "class" | "enum" | "record" | "annotation" | string;
  path: string;
  line: number;
  extendsTypes: string[];
  implementsTypes: string[];
  annotations: string[];
  isAbstract: boolean;
  isTest: boolean;
  modulePrefix: string;
  javadocSummary?: string | null;
}

export interface JavaIndexedTarget {
  path: string;
  line: number;
  title: string;
  detail: string;
  kind: string;
  preview?: string | null;
  fqcn?: string | null;
}

export interface JavaSymbolSearchHit {
  name: string;
  fqcn: string;
  packageName: string;
  kind: string;
  path: string;
  line: number;
  modulePrefix: string;
  score: number;
}

export interface JavaIndexStats {
  typeCount: number;
  fileCount: number;
  xmlCount: number;
  buildMs: number;
}

export function isJavaIndexTauriAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !==
      "undefined"
  );
}

const warmupInFlight = new Map<string, Promise<JavaIndexStats | null>>();

export async function warmupJavaWorkspaceIndex(root: string): Promise<JavaIndexStats | null> {
  const trimmed = root.trim();
  if (!trimmed || !isJavaIndexTauriAvailable()) return null;
  const existing = warmupInFlight.get(trimmed);
  if (existing) return existing;
  const task = invoke<JavaIndexStats>("java_index_warmup", { root: trimmed })
    .catch(() => null)
    .finally(() => {
      warmupInFlight.delete(trimmed);
    });
  warmupInFlight.set(trimmed, task);
  return task;
}

export async function invalidateJavaWorkspaceIndex(root: string): Promise<void> {
  const trimmed = root.trim();
  if (!trimmed || !isJavaIndexTauriAvailable()) return;
  try {
    await invoke<void>("java_index_invalidate", { root: trimmed });
  } catch {
    // 忽略索引失效错误
  }
}

export async function resolveJavaTypeFromIndex(args: {
  root: string;
  simpleName: string;
  fqcnHint?: string | null;
  fromRelativePath?: string | null;
  wildcardPackages?: string[];
}): Promise<JavaTypeIndexEntry | null> {
  if (!args.root.trim() || !isJavaIndexTauriAvailable()) return null;
  try {
    return await invoke<JavaTypeIndexEntry | null>("java_index_resolve_type", {
      root: args.root,
      simpleName: args.simpleName,
      fqcnHint: args.fqcnHint ?? null,
      fromRelativePath: args.fromRelativePath ?? null,
      wildcardPackages: args.wildcardPackages ?? null,
    });
  } catch {
    return null;
  }
}

export async function findJavaImplementationsFromIndex(args: {
  root: string;
  typeName: string;
  fqcnHint?: string | null;
  fromRelativePath?: string | null;
  methodName?: string | null;
  preferredParamCount?: number | null;
  includeMapperXml?: boolean;
}): Promise<JavaIndexedTarget[] | null> {
  if (!args.root.trim() || !isJavaIndexTauriAvailable()) return null;
  try {
    return await invoke<JavaIndexedTarget[]>("java_index_find_implementations", {
      root: args.root,
      typeName: args.typeName,
      fqcnHint: args.fqcnHint ?? null,
      fromRelativePath: args.fromRelativePath ?? null,
      methodName: args.methodName ?? null,
      preferredParamCount: args.preferredParamCount ?? null,
      includeMapperXml: args.includeMapperXml ?? false,
    });
  } catch {
    return null;
  }
}

export async function findJavaUsagesFromIndex(args: {
  root: string;
  symbolName: string;
  kind: "method" | "type" | "field";
  fromRelativePath?: string | null;
  excludeLine?: number | null;
}): Promise<JavaIndexedTarget[] | null> {
  if (!args.root.trim() || !isJavaIndexTauriAvailable()) return null;
  try {
    return await invoke<JavaIndexedTarget[]>("java_index_find_usages", {
      root: args.root,
      symbolName: args.symbolName,
      kind: args.kind,
      fromRelativePath: args.fromRelativePath ?? null,
      excludeLine: args.excludeLine ?? null,
    });
  } catch {
    return null;
  }
}

export async function searchJavaSymbolsFromIndex(args: {
  root: string;
  query: string;
  fromRelativePath?: string | null;
  limit?: number;
}): Promise<JavaSymbolSearchHit[]> {
  if (!args.root.trim() || !isJavaIndexTauriAvailable()) return [];
  try {
    return await invoke<JavaSymbolSearchHit[]>("java_index_search_symbols", {
      root: args.root,
      query: args.query,
      fromRelativePath: args.fromRelativePath ?? null,
      limit: args.limit ?? 40,
    });
  } catch {
    return [];
  }
}

export async function probeJavaSubtypeCounts(
  root: string,
  typeNames: string[],
): Promise<Record<string, number>> {
  if (!root.trim() || typeNames.length === 0 || !isJavaIndexTauriAvailable()) return {};
  try {
    return await invoke<Record<string, number>>("java_index_has_subtypes", {
      root,
      typeNames,
    });
  } catch {
    return {};
  }
}
