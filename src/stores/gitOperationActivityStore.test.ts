import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  beginGitOperationActivity,
  endGitOperationActivity,
  getGitOperationActivitySnapshot,
  resetGitOperationActivityStoreForTests,
  subscribeGitOperationActivity,
} from "./gitOperationActivityStore";

describe("gitOperationActivityStore", () => {
  afterEach(() => {
    resetGitOperationActivityStoreForTests();
  });

  test("按路径计数：多个在途操作全部结束后才回到空闲", () => {
    beginGitOperationActivity("/repo/a");
    beginGitOperationActivity("/repo/a");
    beginGitOperationActivity("/repo/b");
    expect(getGitOperationActivitySnapshot("/repo/a")).toBe(true);
    expect(getGitOperationActivitySnapshot("/repo/b")).toBe(true);
    expect(getGitOperationActivitySnapshot("/repo/c")).toBe(false);

    endGitOperationActivity("/repo/a");
    expect(getGitOperationActivitySnapshot("/repo/a")).toBe(true);
    endGitOperationActivity("/repo/a");
    expect(getGitOperationActivitySnapshot("/repo/a")).toBe(false);
    expect(getGitOperationActivitySnapshot("/repo/b")).toBe(true);
  });

  test("订阅者收到 begin/end 通知，退订后不再收到", () => {
    const listener = mock(() => {});
    const unsubscribe = subscribeGitOperationActivity("/repo/a", listener);
    beginGitOperationActivity("/repo/a");
    endGitOperationActivity("/repo/a");
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    beginGitOperationActivity("/repo/a");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  test("空路径与多余 end 不影响状态", () => {
    beginGitOperationActivity("  ");
    endGitOperationActivity("/repo/a");
    expect(getGitOperationActivitySnapshot("/repo/a")).toBe(false);
    expect(getGitOperationActivitySnapshot("")).toBe(false);
  });

  test("路径归一化：尾部斜杠与分隔符差异视为同一仓库", () => {
    const listener = mock(() => {});
    const unsubscribe = subscribeGitOperationActivity("/repo/a", listener);
    beginGitOperationActivity("/repo/a/");
    expect(getGitOperationActivitySnapshot("/repo/a")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    endGitOperationActivity("/repo/a");
    expect(getGitOperationActivitySnapshot("/repo/a/")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});