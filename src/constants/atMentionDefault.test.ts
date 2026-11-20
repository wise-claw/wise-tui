import { describe, expect, test } from "bun:test";
import {
  atMentionDefaultTargetFromSlashOption,
  decodeAtMentionDefaultSelectValue,
  encodeAtMentionDefaultSelectValue,
  isSlashOptionAtMentionDefault,
  normalizeAtMentionDefaultTarget,
} from "./atMentionDefault";
import { atMentionInsertionText } from "../utils/atMentionShortcutInsert";

describe("atMentionDefaultTargetFromSlashOption", () => {
  test("maps execution engine option", () => {
    expect(
      atMentionDefaultTargetFromSlashOption({
        type: "execution_engine",
        executionEngine: "codex",
      }),
    ).toEqual({ kind: "execution_engine", engine: "codex" });
  });

  test("maps terminal option", () => {
    expect(
      atMentionDefaultTargetFromSlashOption({ type: "agent", name: "终端02" }),
    ).toEqual({ kind: "terminal", employeeName: "终端02" });
  });

  test("maps repository option", () => {
    expect(
      atMentionDefaultTargetFromSlashOption({ type: "repository", name: "wise-tui" }),
    ).toEqual({ kind: "repository", repositoryName: "wise-tui" });
  });

  test("encodes, decodes, normalizes and formats repository target", () => {
    const target = { kind: "repository" as const, repositoryName: "wise-tui" };
    const encoded = encodeAtMentionDefaultSelectValue(target);
    expect(encoded).toBe("repository:wise-tui");
    expect(decodeAtMentionDefaultSelectValue(encoded)).toEqual(target);
    expect(normalizeAtMentionDefaultTarget({ kind: "repository", repositoryName: " wise-tui " })).toEqual(target);
    expect(atMentionInsertionText(target)).toBe("@wise-tui");
  });

  test("detects current default", () => {
    const target = { kind: "terminal" as const, employeeName: "终端02" };
    expect(
      isSlashOptionAtMentionDefault({ type: "agent", name: "终端02" }, target),
    ).toBe(true);
    expect(
      isSlashOptionAtMentionDefault({ type: "agent", name: "终端01" }, target),
    ).toBe(false);

    const repoTarget = { kind: "repository" as const, repositoryName: "wise-tui" };
    expect(
      isSlashOptionAtMentionDefault({ type: "repository", name: "wise-tui" }, repoTarget),
    ).toBe(true);
    expect(
      isSlashOptionAtMentionDefault({ type: "repository", name: "ai-agent-book" }, repoTarget),
    ).toBe(false);
  });
});
