import { expect, mock, test } from "bun:test";
import { createGitStatusCoordinator } from "./gitStatusCoordinator";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("a burst of watcher and panel reads waits for merge and shares one scan", async () => {
  const merge = deferred<void>();
  const status = deferred<string>();
  const fetch = mock((path: string) => path === "/other" ? Promise.resolve("other") : status.promise);
  const coordinator = createGitStatusCoordinator(fetch);
  const mutation = coordinator.mutate("/repo", () => merge.promise);
  const readers = Array.from({ length: 30 }, () => coordinator.read("/repo"));
  expect(fetch).not.toHaveBeenCalled();
  expect(await coordinator.read("/other")).toBe("other");
  merge.resolve();
  await mutation;
  expect(fetch.mock.calls.filter(([path]) => path === "/repo")).toHaveLength(1);
  status.resolve("merged");
  expect(await Promise.all(readers)).toEqual(Array(30).fill("merged"));
});

for (const oldFails of [false, true]) {
  test(`discards ${oldFails ? "errors" : "results"} from a pre-merge scan and refreshes after conflict`, async () => {
    const old = deferred<string>();
    const fresh = deferred<string>();
    const merge = deferred<void>();
    const fetch = mock(() => old.promise).mockImplementationOnce(() => old.promise).mockImplementation(() => fresh.promise);
    const coordinator = createGitStatusCoordinator(fetch);
    const previous = coordinator.read("/repo");
    const mutation = coordinator.mutate("/repo", () => merge.promise).catch((error: Error) => error.message);
    const current = coordinator.read("/repo");
    if (oldFails) old.reject(new Error("index is locked"));
    else old.resolve("before merge");
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    merge.reject(new Error("merge conflict"));
    expect(await mutation).toBe("merge conflict");
    fresh.resolve("conflicted files");
    expect(await Promise.all([previous, current])).toEqual(["conflicted files", "conflicted files"]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
}

test("duplicate merges are blocked until the underlying operation finishes", async () => {
  const coordinator = createGitStatusCoordinator(mock(async () => "unused"));
  const active = deferred<void>();
  const mutation = coordinator.mutate("/repo", () => active.promise);
  const duplicate = mock(async () => {});
  await expect(coordinator.mutate("/repo", duplicate)).rejects.toThrow("正在合并");
  expect(duplicate).not.toHaveBeenCalled();
  active.resolve();
  await mutation;
  expect(await coordinator.mutate("/repo", async () => "next merge")).toBe("next merge");
});

test("a second merge invalidates an in-flight refresh from the first merge", async () => {
  const firstMerge = deferred<void>();
  const secondMerge = deferred<void>();
  const firstStatus = deferred<string>();
  const secondStatus = deferred<string>();
  const fetch = mock(() => firstStatus.promise).mockImplementationOnce(() => firstStatus.promise).mockImplementation(() => secondStatus.promise);
  const coordinator = createGitStatusCoordinator(fetch);
  const first = coordinator.mutate("/repo", () => firstMerge.promise);
  const reader = coordinator.read("/repo");
  firstMerge.resolve();
  await first;
  const second = coordinator.mutate("/repo", () => secondMerge.promise);
  const nextReader = coordinator.read("/repo");
  firstStatus.resolve("obsolete refresh");
  await Promise.resolve();
  secondMerge.resolve();
  await second;
  secondStatus.resolve("second merge complete");
  expect(await Promise.all([reader, nextReader])).toEqual(["second merge complete", "second merge complete"]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("ordinary reads remain fresh across staging and failed scans can be retried", async () => {
  let version = "unstaged";
  const fetch = mock(async () => version);
  const coordinator = createGitStatusCoordinator(fetch);
  expect(await coordinator.read("/repo")).toBe("unstaged");
  version = "staged";
  expect(await coordinator.read("/repo")).toBe("staged");
  fetch.mockRejectedValueOnce(new Error("read failed"));
  await expect(coordinator.read("/repo")).rejects.toThrow("read failed");
  expect(await coordinator.read("/repo")).toBe("staged");
  expect(fetch).toHaveBeenCalledTimes(4);
});
