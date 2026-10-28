import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mockIPC } from "@tauri-apps/api/mocks";
import { addOpenCodeReviewConfiguration, getOpenCodeReviewModelSources, getOpenCodeReviewStatus } from "./openCodeReview";

const globals = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, unknown>();
let dom: Window;
let calls: Array<{ command: string; args: unknown }>;
beforeEach(() => {
  dom = new Window(); calls = [];
  saved.set("window", globals.window); globals.window = dom;
  mockIPC((command, args) => {
    calls.push({ command, args });
    if (command === "open_code_review_setup_sources") return [{ id: "profile-1", label: "已有 API", model: "test-model", protocol: "openai" }];
    if (command === "open_code_review_status") return { installed: true, configured: true, model: "test-model" };
  });
});
afterEach(() => { globals.window = saved.get("window"); saved.clear(); dom.happyDOM.cancelAsync(); });

test("one-click import sends a model reference and repository, without returning or copying its secret to UI", async () => {
  const sources = await getOpenCodeReviewModelSources();
  expect(sources[0]!.id).toBe("profile-1");
  await addOpenCodeReviewConfiguration({ repositoryPath: "/repo/a", sourceId: sources[0]!.id });
  expect(calls[1]).toEqual({ command: "open_code_review_setup", args: { args: { repositoryPath: "/repo/a", sourceId: "profile-1" } } });
  expect(JSON.stringify(calls)).not.toContain("apiKey");
  expect(await getOpenCodeReviewStatus("/repo/a")).toMatchObject({ configured: true, model: "test-model" });
  expect(calls[2]).toEqual({ command: "open_code_review_status", args: { repositoryPath: "/repo/a" } });
});

test("manual API setup is scoped to the requested repository", async () => {
  const manual = { protocol: "anthropic", baseUrl: "https://api.test", model: "test-model", apiKey: "test-key" };
  await addOpenCodeReviewConfiguration({ repositoryPath: "/repo/b", manual });
  expect(calls[0]).toEqual({ command: "open_code_review_setup", args: { args: { repositoryPath: "/repo/b", manual } } });
});
