/** Defer merge-triggered status scans and share their final result across views. */
export function createGitStatusCoordinator<T>(fetchStatus: (path: string) => Promise<T>) {
  type Entry = {
    generation: number;
    readers: number;
    inFlight: Promise<T> | null;
    mutation: Promise<void> | null;
  };
  const entries = new Map<string, Entry>();
  const entryFor = (path: string) => {
    let entry = entries.get(path);
    if (!entry) {
      entry = { generation: 0, readers: 0, inFlight: null, mutation: null };
      entries.set(path, entry);
    }
    return entry;
  };
  const releaseIdle = (path: string, entry: Entry) => {
    if (entries.get(path) === entry && entry.readers === 0 && !entry.mutation) entries.delete(path);
  };

  function read(path: string): Promise<T> {
    const entry = entryFor(path);
    entry.readers += 1;
    return (async () => {
      while (entry.mutation) await entry.mutation;
      const generation = entry.generation;
      let request = entry.inFlight;
      if (!request) {
        request = fetchStatus(path);
        // Outside a merge, preserve ordinary callers' fresh-read semantics
        // (e.g. status before/after staging). Only merge refreshes are shared.
        if (generation > 0) {
          const shared = request.finally(() => {
            if (entry.inFlight === shared) entry.inFlight = null;
          });
          entry.inFlight = shared;
          request = shared;
        }
      }
      try {
        const value = await request;
        return generation === entry.generation ? value : read(path);
      } catch (error) {
        // A pre-merge scan may fail while Git holds the index lock. Refresh
        // obsolete errors as well, including after a conflicted merge.
        if (generation !== entry.generation) return read(path);
        throw error;
      }
    })().finally(() => {
      entry.readers -= 1;
      releaseIdle(path, entry);
    });
  }

  async function mutate<R>(path: string, operation: () => Promise<R>): Promise<R> {
    const entry = entryFor(path);
    if (entry.mutation) throw new Error("该仓库正在合并，请等待当前操作完成");
    entry.generation += 1;
    entry.inFlight = null;
    let resume!: () => void;
    entry.mutation = new Promise<void>((resolve) => { resume = resolve; });
    try { return await operation(); }
    finally {
      entry.generation += 1;
      entry.mutation = null;
      resume();
      releaseIdle(path, entry);
    }
  }

  return { read, mutate };
}
