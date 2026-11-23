import { describe, expect, test } from "bun:test";
import { extractSuggestedSlashCommands } from "./extractSuggestedSlashCommands";

describe("extractSuggestedSlashCommands", () => {
  test("extracts /login from auth prompt", () => {
    expect(extractSuggestedSlashCommands("Not logged in · Please run /login")).toEqual(["/login"]);
  });

  test("extracts backticked and Chinese-prompted slash commands without duplicates", () => {
    expect(
      extractSuggestedSlashCommands("请运行 `/compact` 压缩上下文，或者执行 /clear 重置，再 run /compact"),
    ).toEqual(["/compact", "/clear"]);
  });

  test("ignores file paths and normal prose", () => {
    expect(extractSuggestedSlashCommands("Open /usr/local/bin/node or src/App.tsx")).toEqual([]);
    expect(extractSuggestedSlashCommands("这是助手回复。")).toEqual([]);
  });
});
