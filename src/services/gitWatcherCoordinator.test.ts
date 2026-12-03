import { describe, expect, mock, test } from "bun:test";
import { createGitWatcherCoordinator } from "./gitWatcherCoordinator";

describe("gitWatcherCoordinator", () => {
  test("merges leases across consumers and keeps watcher alive until last release", () => {
    const startMock = mock(async (_paths: string[]) => undefined);
    const stopMock = mock(async () => undefined);
    const coordinator = createGitWatcherCoordinator(startMock, stopMock, 50);

    const releaseTopbar = coordinator.acquire("/repo/a");
    coordinator.flush();
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenLastCalledWith(["/repo/a"]);

    const releasePanel = coordinator.acquire(["/repo/a", "/repo/b"]);
    coordinator.flush();
    expect(startMock).toHaveBeenCalledTimes(2);
    expect(startMock).toHaveBeenLastCalledWith(["/repo/a", "/repo/b"]);

    // Closing GitPanel must NOT stop watcher while Topbar still holds /repo/a
    releasePanel();
    coordinator.flush();
    expect(stopMock).not.toHaveBeenCalled();
    expect(startMock).toHaveBeenCalledTimes(3);
    expect(startMock).toHaveBeenLastCalledWith(["/repo/a"]);

    // Releasing last consumer stops the watcher
    releaseTopbar();
    coordinator.flush();
    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  test("skips redundant start calls when merged path set is unchanged", () => {
    const startMock = mock(async (_paths: string[]) => undefined);
    const stopMock = mock(async () => undefined);
    const coordinator = createGitWatcherCoordinator(startMock, stopMock, 50);

    const releaseA = coordinator.acquire("/repo/a");
    coordinator.flush();
    expect(startMock).toHaveBeenCalledTimes(1);

    const releaseB = coordinator.acquire("/repo/a");
    coordinator.flush();
    expect(startMock).toHaveBeenCalledTimes(1);

    releaseB();
    coordinator.flush();
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(stopMock).not.toHaveBeenCalled();

    releaseA();
    coordinator.flush();
    expect(stopMock).toHaveBeenCalledTimes(1);
  });
});
