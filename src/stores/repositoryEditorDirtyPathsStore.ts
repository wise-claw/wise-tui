type Listener = () => void;

const EMPTY_PATHS: ReadonlySet<string> = new Set();
const DEFAULT_OWNER = Symbol("default editor");
const ownersByRepository = new Map<string, Map<symbol, ReadonlySet<string>>>();
const dirtyPathsByRepository = new Map<string, ReadonlySet<string>>();
const dirtyDirsByRepository = new Map<string, ReadonlySet<string>>();
let generation = 0;
const generationByRepository = new Map<string, number>();
const listenersByRepository = new Map<string, Set<Listener>>();

function normalizeRepositoryPath(path: string): string {
  return path.trim();
}

function setsEqual(left: ReadonlySet<string> | undefined, right: ReadonlySet<string>): boolean {
  if (!left) return right.size === 0;
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function addAncestorDirs(set: Set<string>, filePath: string): void {
  let slash = filePath.lastIndexOf("/");
  while (slash > 0) {
    set.add(filePath.slice(0, slash));
    slash = filePath.lastIndexOf("/", slash - 1);
  }
}

function publish(repositoryPath: string): void {
  const listeners = listenersByRepository.get(repositoryPath);
  if (!listeners) return;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function setRepositoryEditorDirtyPaths(
  repositoryPath: string,
  paths: ReadonlySet<string>,
  owner = DEFAULT_OWNER,
): void {
  const key = normalizeRepositoryPath(repositoryPath);
  if (!key) return;
  // Multiple editor hosts can display the same repository. Remove only this host's paths.
  const owners = ownersByRepository.get(key) ?? new Map<symbol, ReadonlySet<string>>();
  if (setsEqual(owners.get(owner), paths)) return;
  if (paths.size) {
    owners.set(owner, new Set(paths));
    ownersByRepository.set(key, owners);
  } else {
    owners.delete(owner);
    if (!owners.size) ownersByRepository.delete(key);
  }
  const combined = new Set<string>();
  for (const group of owners.values()) {
    for (const path of group) combined.add(path);
  }
  if (setsEqual(dirtyPathsByRepository.get(key), combined)) return;
  if (combined.size) {
    const dirtyDirs = new Set<string>();
    for (const filePath of combined) addAncestorDirs(dirtyDirs, filePath);
    dirtyPathsByRepository.set(key, combined);
    dirtyDirsByRepository.set(key, dirtyDirs);
    generationByRepository.set(key, ++generation);
  } else {
    dirtyPathsByRepository.delete(key);
    dirtyDirsByRepository.delete(key);
    generationByRepository.delete(key);
  }
  publish(key);
}

export function subscribeRepositoryEditorDirtyPaths(
  repositoryPath: string,
  listener: Listener,
): () => void {
  const key = normalizeRepositoryPath(repositoryPath);
  if (!key) return () => {};
  let set = listenersByRepository.get(key);
  if (!set) {
    set = new Set();
    listenersByRepository.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      listenersByRepository.delete(key);
    }
  };
}

export function getRepositoryEditorDirtyPathsSnapshot(repositoryPath: string): ReadonlySet<string> {
  const key = normalizeRepositoryPath(repositoryPath);
  return dirtyPathsByRepository.get(key) ?? EMPTY_PATHS;
}

export function getRepositoryEditorDirtyPathsGeneration(repositoryPath: string): number {
  const key = normalizeRepositoryPath(repositoryPath);
  if (!key) return 0;
  return generationByRepository.get(key) ?? 0;
}

export function getRepositoryEditorDirtyDirsSnapshot(repositoryPath: string): ReadonlySet<string> {
  const key = normalizeRepositoryPath(repositoryPath);
  return dirtyDirsByRepository.get(key) ?? EMPTY_PATHS;
}

/** @internal test helper */
export function resetRepositoryEditorDirtyPathsStoreForTests(): void {
  ownersByRepository.clear();
  dirtyPathsByRepository.clear();
  dirtyDirsByRepository.clear();
  generationByRepository.clear();
  listenersByRepository.clear();
}
