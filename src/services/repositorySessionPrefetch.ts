/** 仅预读仓库会话，不切换焦点、不创建会话。 */
type PrefetchListener = (repositoryPath: string, sessionId?: string) => void;
const listeners = new Set<PrefetchListener>();

export function prefetchRepositorySession(repositoryPath: string, sessionId?: string): void {
  const path = repositoryPath.trim();
  if (!path) return;
  for (const listener of listeners) listener(path, sessionId);
}

export function subscribeRepositorySessionPrefetch(listener: PrefetchListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
