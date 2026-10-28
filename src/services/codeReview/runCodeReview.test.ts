import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mockIPC } from "@tauri-apps/api/mocks";
import { runCodeReview as actualReview } from "./runCodeReview";
import { DEFAULT_CODE_REVIEW_SETTINGS } from "./codeReviewSettings";
import type { CodeReviewRun } from "../../types/codeReview";

const review = actualReview;
const globals = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
let dom: Window;
let commands: string[];
let failOcr: boolean;
let ocrScope: unknown;
let recent: CodeReviewRun[];
beforeEach(() => {
  dom = new Window(); commands = []; failOcr = false; recent = [];
  for (const key of ["window", "document", "CustomEvent", "isTauri"]) {
    saved.set(key, globals[key]); globals[key] = key === "isTauri" ? true : (dom as unknown as Record<string, unknown>)[key];
  }
  mockIPC((command, args) => {
    commands.push(command);
    if (command === "get_app_setting") return JSON.stringify(DEFAULT_CODE_REVIEW_SETTINGS);
    if (command === "code_review_collect_diff") return { repositoryPath: "/repo", scope: "staged", baseRef: "HEAD", headRef: "tree-id", branch: "main", filePaths: ["page.ts"], diffText: "diff --git a/page.ts b/page.ts\n+next", empty: false, truncated: false };
    if (command === "code_review_list_runs") return recent;
    if (command === "code_review_save_run") return (args as { args: { run: CodeReviewRun } }).args.run;
    if (command === "open_code_review_run") {
      ocrScope = (args as { args: unknown }).args;
      if (failOcr) throw new Error("OCR provider unavailable");
      return { status: "success", comments: [{ path: "page.ts", start_line: 2, content: "null crash", severity: "high" }] };
    }
    throw new Error(`unexpected fallback: ${command}`);
  });
});
afterEach(() => {
  for (const [key, value] of saved) globals[key] = value;
  saved.clear(); dom.happyDOM.cancelAsync();
});

test("default review uses OCR JSON IPC and persists its provider and reviewed tree", async () => {
  const result = await review({ repositoryPath: "/repo", scope: "staged" });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  expect(result.run).toMatchObject({ provider: "open-code-review", reviewedTree: "tree-id", recommendation: "REQUEST_CHANGES" });
  expect(ocrScope).toMatchObject({ scope: "staged", expectedTree: "tree-id", repositoryPath: "/repo" });
  expect(commands).toContain("open_code_review_run");
  expect(commands.some(c => c.startsWith("execute_"))).toBe(false);
  recent = [result.run];
  commands.length = 0;
  const reused = await review({ repositoryPath: "/repo", scope: "staged" });
  expect(reused.ok && reused.reused).toBe(true);
  expect(commands).not.toContain("open_code_review_run");
  // A legacy Agent result must never substitute for a requested OCR review.
  recent = [{ ...result.run, provider: undefined }];
  await review({ repositoryPath: "/repo", scope: "staged" });
  expect(commands).toContain("open_code_review_run");
});

test("OCR failure is reported, never silently retried with an Agent", async () => {
  failOcr = true;
  const result = await review({ repositoryPath: "/repo", scope: "staged" });
  expect(result).toMatchObject({ ok: false, error: "OCR provider unavailable" });
  expect(commands.some(c => c.startsWith("execute_"))).toBe(false);
  expect(commands).not.toContain("code_review_save_run");
});
