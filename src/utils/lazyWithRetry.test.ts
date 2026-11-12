import { describe, expect, test } from "bun:test";
import { isModuleFetchError, loadModuleWithRetry } from "./lazyWithRetry";

describe("isModuleFetchError", () => {
  test("识别各引擎的动态 import 网络层失败文案", () => {
    expect(isModuleFetchError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isModuleFetchError(new TypeError("Failed to fetch dynamically imported module: http://x/y.js"))).toBe(true);
    expect(isModuleFetchError(new Error("error loading dynamically imported module"))).toBe(true);
    expect(isModuleFetchError(new TypeError("Load failed"))).toBe(true);
  });
  test("模块求值错误不误判为网络失败", () => {
    expect(isModuleFetchError(new SyntaxError("Unexpected token"))).toBe(false);
    expect(isModuleFetchError(new Error("Cannot read properties of undefined"))).toBe(false);
  });
});

describe("loadModuleWithRetry", () => {
  test("首次成功只调用一次", async () => {
    let calls = 0;
    const value = await loadModuleWithRetry(async () => { calls++; return 42; }, [1, 2]);
    expect(value).toBe(42);
    expect(calls).toBe(1);
  });
  test("瞬时拉取失败后重试成功", async () => {
    let calls = 0;
    const value = await loadModuleWithRetry(async () => {
      calls++;
      if (calls < 3) throw new TypeError("Importing a module script failed.");
      return "ok";
    }, [1, 2]);
    expect(value).toBe("ok");
    expect(calls).toBe(3);
  });
  test("求值错误不重试，立即抛出", async () => {
    let calls = 0;
    const error = new SyntaxError("Unexpected token");
    await expect(loadModuleWithRetry(async () => { calls++; throw error; }, [1, 2])).rejects.toBe(error);
    expect(calls).toBe(1);
  });
  test("重试耗尽后抛出最后一次错误", async () => {
    let calls = 0;
    await expect(loadModuleWithRetry(async () => {
      calls++;
      throw new TypeError(`Load failed ${calls}`);
    }, [1, 2])).rejects.toThrow("Load failed 3");
    expect(calls).toBe(3);
  });
  test("默认退避序列覆盖 dev server 重启窗口", async () => {
    let calls = 0;
    const started = performance.now();
    const value = await loadModuleWithRetry(async () => {
      calls++;
      if (calls < 4) throw new TypeError("Importing a module script failed.");
      return "recovered";
    });
    expect(value).toBe("recovered");
    expect(calls).toBe(4);
    expect(performance.now() - started).toBeGreaterThanOrEqual(300 + 900 + 2000 - 50);
  });
});