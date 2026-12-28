import { describe, expect, it } from "bun:test";
import { formatGitPushError } from "../../services/gitCommitPullPush";
import { resolveGitPanelPushCommitMessage, resolvePushMessageAfterAi } from "./promptGitCommitMessage";

describe("resolveGitPanelPushCommitMessage", () => {
  it("skips generation when there is nothing to commit", () => {
    expect(
      resolveGitPanelPushCommitMessage({
        needsCommitMessage: false,
        draftMessage: "feat: leftover",
      }),
    ).toEqual({ kind: "push", message: "", consumeDraft: false });
  });

  it("reuses a filled draft instead of generating", () => {
    expect(
      resolveGitPanelPushCommitMessage({
        needsCommitMessage: true,
        draftMessage: "  修复推送弹窗  ",
      }),
    ).toEqual({
      kind: "push",
      message: "feat: 修复推送弹窗",
      consumeDraft: true,
    });
  });

  it("generates with AI when working tree has changes but no draft", () => {
    expect(
      resolveGitPanelPushCommitMessage({
        needsCommitMessage: true,
        draftMessage: "   ",
      }),
    ).toEqual({ kind: "generate" });
  });
});

describe("resolvePushMessageAfterAi", () => {
  it("pushes the generated message when AI succeeds", () => {
    expect(
      resolvePushMessageAfterAi({
        message: "fix: 生成提交信息",
        aiFailed: false,
      }),
    ).toEqual({ kind: "push", message: "fix: 生成提交信息" });
  });

  it("prompts with the fallback draft when AI fails", () => {
    expect(
      resolvePushMessageAfterAi({
        message: "feat: 更新代码",
        aiFailed: true,
      }),
    ).toEqual({ kind: "prompt", initialValue: "feat: 更新代码" });
  });
});

describe("formatGitPushError", () => {
  it("summarizes GitHub GH001 large file output with filename and size", () => {
    const raw =
      "Push failed: remote: warning: See docs for more information. remote: warning: File dist/NoSleep-2.2.0-win-x64.zip is 69.05 MB; this is larger than GitHub's recommended maximum file size of 50.00 MB remote: warning: GH001: Large files detected. You may want to try Git Large File Storage.";
    expect(formatGitPushError(raw)).toBe(
      "文件过大（dist/NoSleep-2.2.0-win-x64.zip，69.05 MB），建议改用 Git LFS",
    );
  });

  it("summarizes non-fast-forward rejections", () => {
    expect(
      formatGitPushError(
        "Push failed: ! [rejected] main -> main (fetch first)\nerror: failed to push some refs",
      ),
    ).toBe("远端有新提交，请先拉取后重试");
  });

  it("summarizes auth and network errors", () => {
    expect(formatGitPushError("Push failed: fatal: Authentication failed for remote")).toBe(
      "认证失败或无推送权限",
    );
    expect(formatGitPushError("Push failed: fatal: unable to access remote: Could not resolve host")).toBe(
      "网络连接异常，请稍后重试",
    );
  });

  it("truncates unknown long errors cleanly", () => {
    const longMsg = `Push failed: error: ${"something went wrong ".repeat(10)}`;
    const result = formatGitPushError(longMsg);
    expect(result.length).toBeLessThanOrEqual(72);
    expect(result.endsWith("…")).toBe(true);
  });
});
