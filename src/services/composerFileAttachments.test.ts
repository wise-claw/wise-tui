import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { prepareComposerBrowserFile, prepareComposerFilePath } from "./composerFileAttachments";
import { buildClaudeComposerSendPayload } from "./claudeComposerPrompt";

const dom = new Window();
const globals = globalThis as Record<string, unknown>;
const saved = new Map(["window", "FileReader"].map((key) => [key, globals[key]]));
globals.window = dom;
globals.FileReader = dom.FileReader;
afterAll(() => { clearMocks(); for (const [key, value] of saved) globals[key] = value; });

test("native non-image preserves the external absolute path including Chinese and spaces", async () => {
  expect(await prepareComposerFilePath("/Users/test/Documents/项目 需求.pdf"))
    .toEqual({ path: "/Users/test/Documents/项目 需求.pdf" });
});

test("native image reads bytes from its actual parent and keeps preview", async () => {
  mockIPC((command, args) => {
    expect(command).toBe("read_project_relative_file_base64");
    expect(args).toEqual({ projectPath: "/外部 文件/", relativePath: "设计图.png" });
    return "aGVsbG8=";
  });
  const result = await prepareComposerFilePath("/外部 文件/设计图.png");
  expect("image" in result && result.image.dataUrl).toBe("data:image/png;base64,aGVsbG8=");
});

test("browser file bytes are saved, and the saved path reaches outgoing messages", async () => {
  mockIPC((command, args) => {
    expect(command).toBe("save_composer_file");
    expect(args).toEqual({ projectPath: "/repo", filename: "需求.txt", base64Data: "aGVsbG8=" });
    return "/cache/composer-files/需求.txt";
  });
  const result = await prepareComposerBrowserFile("/repo", new dom.File(["hello"], "需求.txt", { type: "text/plain" }) as unknown as File);
  expect(result).toEqual({ path: "/cache/composer-files/需求.txt" });
  if (!("path" in result)) throw new Error("missing file path");
  const payload = await buildClaudeComposerSendPayload({ repositoryPath: "/repo", prompt: [], images: [],
    contextItems: [{ type: "file", path: result.path, key: "file" }] });
  expect(payload.outbound).toBe("@/cache/composer-files/需求.txt");
});

test("failed saves reject instead of inserting a fake basename", async () => {
  mockIPC(() => { throw new Error("disk full"); });
  await expect(prepareComposerBrowserFile("/repo", new dom.File(["hello"], "test.txt") as unknown as File)).rejects.toThrow("disk full");
});


test("extension-only images get a usable image MIME without saving as an ordinary file", async () => {
  const result = await prepareComposerBrowserFile("/repo", new dom.File(["hello"], "design.PNG") as unknown as File);
  expect("image" in result && result.image.mime).toBe("image/png");
  expect("image" in result && result.image.dataUrl).toBe("data:image/png;base64,aGVsbG8=");
});
