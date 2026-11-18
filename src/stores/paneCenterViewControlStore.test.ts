import { describe, expect, test, beforeEach } from "bun:test";
import {
  cyclePaneCenterView,
  getPaneCenterView,
  registerPaneCenterViewSetter,
  resolveCycledCenterView,
  syncPaneCenterView,
  syncPaneCenterViewOptions,
  type CenterView,
} from "./paneCenterViewControlStore";

describe("resolveCycledCenterView", () => {
  const options: CenterView[] = ["messages", "files", "terminal"];

  test("cycles forward and wraps", () => {
    expect(resolveCycledCenterView(options, "messages", 1)).toBe("files");
    expect(resolveCycledCenterView(options, "files", 1)).toBe("terminal");
    expect(resolveCycledCenterView(options, "terminal", 1)).toBe("messages");
  });

  test("cycles backward and wraps", () => {
    expect(resolveCycledCenterView(options, "messages", -1)).toBe("terminal");
    expect(resolveCycledCenterView(options, "files", -1)).toBe("messages");
  });

  test("single option or empty list is a no-op", () => {
    expect(resolveCycledCenterView(["messages"], "messages", 1)).toBeNull();
    expect(resolveCycledCenterView([], "messages", 1)).toBeNull();
  });

  test("current view missing from options starts from messages slot", () => {
    expect(resolveCycledCenterView(options, "requirements", 1)).toBe("messages");
    expect(resolveCycledCenterView(options, "requirements", -1)).toBe("terminal");
  });
});

describe("cyclePaneCenterView", () => {
  beforeEach(() => {
    for (let index = 0; index < 4; index++) registerPaneCenterViewSetter(index, null);
  });

  test("cycles via user-level choose setter and syncs current view", () => {
    const requested: CenterView[] = [];
    const chosen: CenterView[] = [];
    registerPaneCenterViewSetter(0, (view) => requested.push(view), (view) => chosen.push(view));
    syncPaneCenterViewOptions(0, ["messages", "files"]);
    syncPaneCenterView(0, "messages");

    expect(cyclePaneCenterView(0, 1)).toBe(true);
    expect(chosen).toEqual(["files"]);
    expect(requested).toEqual([]);
    expect(getPaneCenterView(0)).toBe("files");

    expect(cyclePaneCenterView(0, 1)).toBe(true);
    expect(chosen).toEqual(["files", "messages"]);
    expect(getPaneCenterView(0)).toBe("messages");

    expect(cyclePaneCenterView(0, -1)).toBe(true);
    expect(chosen).toEqual(["files", "messages", "files"]);
  });

  test("falls back to request setter when no choose setter registered", () => {
    const requested: CenterView[] = [];
    registerPaneCenterViewSetter(1, (view) => requested.push(view));
    syncPaneCenterViewOptions(1, ["messages", "files", "terminal"]);
    syncPaneCenterView(1, "files");

    expect(cyclePaneCenterView(1, 1)).toBe(true);
    expect(requested).toEqual(["terminal"]);
  });

  test("no-op when pane unregistered or only one tab", () => {
    expect(cyclePaneCenterView(2, 1)).toBe(false);

    registerPaneCenterViewSetter(2, () => {});
    syncPaneCenterViewOptions(2, ["messages"]);
    expect(cyclePaneCenterView(2, 1)).toBe(false);
  });

  test("unregister clears options and current view", () => {
    registerPaneCenterViewSetter(3, () => {}, () => {});
    syncPaneCenterViewOptions(3, ["messages", "files"]);
    syncPaneCenterView(3, "files");
    registerPaneCenterViewSetter(3, null);
    expect(getPaneCenterView(3)).toBeNull();
    expect(cyclePaneCenterView(3, 1)).toBe(false);
  });

  test("panes cycle independently", () => {
    const chosen0: CenterView[] = [];
    const chosen1: CenterView[] = [];
    registerPaneCenterViewSetter(0, () => {}, (view) => chosen0.push(view));
    registerPaneCenterViewSetter(1, () => {}, (view) => chosen1.push(view));
    syncPaneCenterViewOptions(0, ["messages", "files"]);
    syncPaneCenterViewOptions(1, ["messages", "terminal"]);
    syncPaneCenterView(0, "messages");
    syncPaneCenterView(1, "messages");

    cyclePaneCenterView(1, 1);
    expect(chosen0).toEqual([]);
    expect(chosen1).toEqual(["terminal"]);
    expect(getPaneCenterView(0)).toBe("messages");
  });
});