import type { CodexAuthStatus } from "./codex";

/** Share concurrent probes while keeping later logins and forced refreshes authoritative. */
export function createCodexAuthCache(operations: {
  getStatus: () => Promise<CodexAuthStatus>;
  loginWithChatGpt: () => Promise<CodexAuthStatus>;
  loginWithApiKey: (apiKey: string) => Promise<CodexAuthStatus>;
}) {
  let cached: { value: CodexAuthStatus; expiresAt: number } | null = null;
  let pending: Promise<CodexAuthStatus> | null = null;
  let generation = 0;
  let cachedGeneration = 0;

  const cache = (value: CodexAuthStatus) => {
    cached = { value, expiresAt: Date.now() + 30_000 };
    cachedGeneration = generation;
  };

  const getStatus = async (force = false): Promise<CodexAuthStatus> => {
    if (!force && cached && cached.expiresAt > Date.now()) return cached.value;
    if (!force && pending) return pending;
    const requestGeneration = ++generation;
    const request = operations.getStatus().then((value) => {
      if (requestGeneration === generation) cache(value);
      return cachedGeneration > requestGeneration && cached ? cached.value : value;
    });
    pending = request;
    try {
      return await request;
    } finally {
      if (pending === request) pending = null;
    }
  };

  const login = async (request: Promise<CodexAuthStatus>) => {
    const value = await request;
    ++generation;
    cache(value);
    return value;
  };

  return {
    getStatus,
    loginWithChatGpt: () => login(operations.loginWithChatGpt()),
    loginWithApiKey: (apiKey: string) => login(operations.loginWithApiKey(apiKey)),
  };
}
