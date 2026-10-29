import { expect, test } from "bun:test";
import { isGitPanelVisible, registerVisibleGitPanel } from "./visibleGitPanelsStore";

test("visible Git panels suppress only their own repositories and clean up on close", () => {
  const close = registerVisibleGitPanel([" /fixture/one ", "/fixture/two"]);
  expect(isGitPanelVisible("/fixture/one")).toBe(true);
  expect(isGitPanelVisible("/fixture/two")).toBe(true);
  expect(isGitPanelVisible("/fixture/other")).toBe(false);
  close();
  expect(isGitPanelVisible("/fixture/one")).toBe(false);
});

test("closing one panel keeps another panel for the same repository visible", () => {
  const first = registerVisibleGitPanel(["/fixture/shared"]);
  const second = registerVisibleGitPanel(["/fixture/shared"]);
  first();
  expect(isGitPanelVisible("/fixture/shared")).toBe(true);
  second();
  expect(isGitPanelVisible("/fixture/shared")).toBe(false);
});
