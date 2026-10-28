import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mockIPC } from "@tauri-apps/api/mocks";
import {
  codeReviewSettingsKey, loadCodeReviewSettings, saveCodeReviewSettings,
  WISE_CODE_REVIEW_SETTINGS_KEY, WISE_CODE_REVIEW_SETTINGS_CHANGED,
  type CodeReviewSettingsChangeDetail,
} from "./codeReviewSettings";
import { evaluatePrePushCodeReview } from "./runPrePushCodeReview";

const globals = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
let dom: Window;
let values: Map<string, string>;
let changes: CodeReviewSettingsChangeDetail[];
beforeEach(() => {
  dom = new Window(); values = new Map(); changes = [];
  for (const key of ["window", "document", "CustomEvent", "isTauri"]) {
    saved.set(key, globals[key]); globals[key] = key === "isTauri" ? true : (dom as unknown as Record<string, unknown>)[key];
  }
  dom.addEventListener(WISE_CODE_REVIEW_SETTINGS_CHANGED, (event) => changes.push((event as unknown as CustomEvent<CodeReviewSettingsChangeDetail>).detail));
  mockIPC((command, raw) => {
    const args = raw as { key: string; value: string };
    if (command === "get_app_setting") return values.get(args.key) ?? null;
    if (command === "set_app_setting") { values.set(args.key, args.value); return; }
    return null;
  });
});
afterEach(() => {
  for (const [key, value] of saved) globals[key] = value;
  saved.clear(); dom.happyDOM.cancelAsync();
});

test("repository settings are isolated and scoped change events identify their owner", async () => {
  await saveCodeReviewSettings({ prePushMode: "block", provider: "agent" }, "/repos/a/");
  expect(await loadCodeReviewSettings(" /repos/a ")).toMatchObject({ prePushMode: "block", provider: "agent" });
  expect(await loadCodeReviewSettings("/repos/b")).toMatchObject({ prePushMode: "off", provider: "open-code-review" });
  await saveCodeReviewSettings({ prePushMode: "warn" }, "/repos/b");
  expect((await loadCodeReviewSettings("/repos/a")).prePushMode).toBe("block");
  expect((await loadCodeReviewSettings("/repos/b")).prePushMode).toBe("warn");
  expect(changes.map(c => c.repositoryPath)).toEqual(["/repos/a", "/repos/b"]);
  expect(changes[0]!.settings.prePushMode).toBe("block");
  expect(codeReviewSettingsKey("C:\\repos\\demo\\")).toBe(codeReviewSettingsKey("C:/repos/demo"));
});

test("legacy global flags never enable review in unrelated repositories and saving requires a repository", async () => {
  const legacy = JSON.stringify({ prePushMode: "block", autoReviewBeforeCommit: true, autoReviewAfterCommit: true });
  values.set(WISE_CODE_REVIEW_SETTINGS_KEY, legacy);
  expect(await loadCodeReviewSettings("/repos/new")).toMatchObject({ prePushMode: "off", autoReviewAfterCommit: false });
  expect((await loadCodeReviewSettings()).prePushMode).toBe("off");
  expect(await evaluatePrePushCodeReview({ repositoryPath: "/repos/new", hasUncommittedChanges: true })).toEqual({ action: "continue" });
  await expect(saveCodeReviewSettings({ prePushMode: "block" })).rejects.toThrow("选择");
  expect(values.get(WISE_CODE_REVIEW_SETTINGS_KEY)).toBe(legacy);
  expect(values.size).toBe(1);
});
