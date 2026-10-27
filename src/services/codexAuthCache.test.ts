import { expect, mock, test } from "bun:test";
import { createCodexAuthCache } from "./codexAuthCache";
import type { CodexAuthStatus } from "./codex";

test("concurrent auth probes share work and late results cannot overwrite a login or newer probe", async () => {
  const pending: Array<{ resolve: (value: CodexAuthStatus) => void; reject: (error: Error) => void }> = [];
  const probe = mock(() => new Promise<CodexAuthStatus>((resolve, reject) => pending.push({ resolve, reject })));
  const loggedIn = { ready: true, mode: "api_key", detail: "logged in" };
  const cache = createCodexAuthCache({
    getStatus: probe,
    loginWithChatGpt: async () => loggedIn,
    loginWithApiKey: async () => loggedIn,
  });
  const first = cache.getStatus();
  const second = cache.getStatus();
  expect(probe).toHaveBeenCalledTimes(1);
  await cache.loginWithApiKey("test-key");
  pending.shift()!.resolve({ ready: false, mode: "missing", detail: "old result" });
  expect(await first).toEqual(loggedIn);
  expect(await second).toEqual(loggedIn);
  expect(await cache.getStatus()).toEqual(loggedIn);

  const failed = cache.getStatus(true);
  pending.shift()!.reject(new Error("probe failed"));
  await expect(failed).rejects.toThrow("probe failed");
  const retry = cache.getStatus(true);
  pending.shift()!.resolve(loggedIn);
  expect(await retry).toEqual(loggedIn);
  expect(probe).toHaveBeenCalledTimes(3);

  const older = cache.getStatus(true);
  const newer = cache.getStatus(true);
  const oldProbe = pending.shift()!;
  const newProbe = pending.shift()!;
  const latest = { ready: true, mode: "chatgpt", detail: "new result" };
  newProbe.resolve(latest);
  expect(await newer).toEqual(latest);
  oldProbe.resolve({ ready: false, mode: "missing", detail: "old result" });
  expect(await older).toEqual(latest);
  expect(await cache.getStatus()).toEqual(latest);
});
