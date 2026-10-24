import { afterEach, expect, mock, test } from "bun:test";
import { act, useEffect } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import type { Prompt } from "../../types";

const disk = new Map<string, string>();
let read = async (key: string): Promise<string | null> => disk.get(key) ?? null;
const reads: string[] = [];
mock.module("../../services/appSettingsStore", () => ({
  getAppSetting: (key: string) => { reads.push(key); return read(key); },
  setAppSetting: async (key: string, value: string) => { disk.set(key, value); },
  deleteAppSetting: async (key: string) => { disk.delete(key); },
}));
const { PromptProvider, usePrompt, clearPromptContextSessionKey } = await import("./prompt-context");
let context: ReturnType<typeof usePrompt>;
let renderer: ReactTestRenderer | undefined;
let mounts = 0;
const observed: Array<{ bucket: string; text: string }> = [];
const text = (prompt: Prompt) => prompt.filter((p) => p.type === "text").map((p) => p.text).join("");
const prompt = (value: string): Prompt => [{ type: "text", text: value, start: 0, end: value.length }];
function Probe() {
  context = usePrompt();
  observed.push({ bucket: context.draftBucketKey, text: text(context.prompt) });
  useEffect(() => { mounts++; }, []);
  return null;
}
function view(id: string, bucket?: string) {
  return <PromptProvider sessionId={id} draftBucketKey={bucket}><Probe /></PromptProvider>;
}
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  read = async (key) => disk.get(key) ?? null;
  observed.length = 0;
  reads.length = 0;
  mounts = 0;
});

test("切换草稿桶不带入上一会话文字，返回热会话无需读盘且不重建子树", async () => {
  await act(async () => { renderer = create(view("draft-a")); });
  await act(async () => context.set(prompt("A 的未发送文字")));
  const staleSet = context.set;
  await act(async () => { renderer!.update(view("draft-b")); });
  expect(text(context.prompt)).toBe("");
  expect(observed.filter((s) => s.bucket === "draft-b").every((s) => s.text === "")).toBe(true);
  await act(async () => staleSet(prompt("迟到写入")));
  expect(text(context.prompt)).toBe("");
  await act(async () => context.set(prompt("B 的文字")));
  const before = reads.length;
  await act(async () => { renderer!.update(view("draft-a")); });
  expect(text(context.prompt)).toBe("A 的未发送文字");
  expect(reads.length).toBe(before);
  expect(mounts).toBe(1);
  expect(JSON.parse(disk.get("wise.prompt.context.v1:draft-b")!).prompt[0].text).toBe("B 的文字");
});

test("30 会话轮流输入和切回，分别保留草稿", async () => {
  await act(async () => { renderer = create(view("concurrent-0")); });
  for (let i = 0; i < 30; i++) {
    await act(async () => { renderer!.update(view(`concurrent-${i}`)); });
    await act(async () => context.set(prompt(`会话 ${i}`)));
  }
  const before = reads.length;
  for (let i = 0; i < 30; i++) {
    await act(async () => { renderer!.update(view(`concurrent-${i}`)); });
    expect(text(context.prompt)).toBe(`会话 ${i}`);
  }
  expect(reads.length).toBe(before);
  expect(mounts).toBe(1);
});

test("冷会话迟到的 hydration 不覆盖新桶；清空后不从热缓存恢复旧草稿", async () => {
  let resolve!: (raw: string | null) => void;
  read = (key) => key === "wise.prompt.context.v1:slow-a"
    ? new Promise((done) => { resolve = done; }) : Promise.resolve(null);
  await act(async () => { renderer = create(view("slow-a")); });
  await act(async () => { renderer!.update(view("slow-b")); });
  await act(async () => context.set(prompt("B 新输入")));
  await act(async () => resolve(JSON.stringify({ prompt: prompt("A 旧输入"), cursor: 1, contextItems: [] })));
  expect(text(context.prompt)).toBe("B 新输入");
  await act(async () => context.reset());
  await clearPromptContextSessionKey("slow-b");
  await act(async () => { renderer!.update(view("slow-c")); });
  await act(async () => { renderer!.update(view("slow-b")); });
  expect(text(context.prompt)).toBe("");
});
