import { describe, expect, test } from "bun:test";
import {
  extractCommandApprovalPrefix,
  isReadOnlySafeCommand,
  matchesApprovedCommandPrefix,
  normalizeApprovedCommandPrefixes,
} from "./commandPrefixApproval";

describe("extractCommandApprovalPrefix", () => {
  test("对常见测试/构建/只读命令提取二段或单段安全前缀", () => {
    expect(extractCommandApprovalPrefix("bun test src/App.test.ts")).toBe("bun test");
    expect(extractCommandApprovalPrefix("git diff --stat")).toBe("git diff");
    expect(extractCommandApprovalPrefix("cargo check --workspace")).toBe("cargo check");
    expect(extractCommandApprovalPrefix("rg -n foo src/")).toBe("rg");
  });

  test("对链式命令、管道、重定向、命令替换与高危命令拒绝泛化", () => {
    expect(extractCommandApprovalPrefix("git status && rm -rf /")).toBeNull();
    expect(extractCommandApprovalPrefix("bun test | tee out.log")).toBeNull();
    expect(extractCommandApprovalPrefix("echo $(whoami)")).toBeNull();
    expect(extractCommandApprovalPrefix("sudo bun test")).toBeNull();
    expect(extractCommandApprovalPrefix("rm -rf dist")).toBeNull();
    expect(extractCommandApprovalPrefix("git push origin main")).toBeNull();
    expect(extractCommandApprovalPrefix("FOO=1 bun test")).toBeNull();
  });
});

describe("isReadOnlySafeCommand", () => {
  test("识别严格只读命令并拦截写操作与复合链式命令", () => {
    expect(isReadOnlySafeCommand("git status")).toBe(true);
    expect(isReadOnlySafeCommand("git log -n 10 --oneline")).toBe(true);
    expect(isReadOnlySafeCommand("rg -n hello src")).toBe(true);
    expect(isReadOnlySafeCommand("ls -la")).toBe(true);

    expect(isReadOnlySafeCommand("git branch -D feat")).toBe(false);
    expect(isReadOnlySafeCommand("git commit -m test")).toBe(false);
    expect(isReadOnlySafeCommand("ls -la && rm -rf tmp")).toBe(false);
    expect(isReadOnlySafeCommand("cat a.txt > b.txt")).toBe(false);
  });
});

describe("matchesApprovedCommandPrefix", () => {
  test("按词边界精准匹配已批准前缀，防止拼接绕过", () => {
    const prefixes = ["bun test", "git diff"];
    expect(matchesApprovedCommandPrefix("bun test src/a.test.ts", prefixes)).toBe(true);
    expect(matchesApprovedCommandPrefix("git diff HEAD~1", prefixes)).toBe(true);
    expect(matchesApprovedCommandPrefix("bun test-other", prefixes)).toBe(false);
    expect(matchesApprovedCommandPrefix("bun test && rm -rf /", prefixes)).toBe(false);
    expect(matchesApprovedCommandPrefix("npm test", prefixes)).toBe(false);
  });

  test("normalizeApprovedCommandPrefixes 去重并过滤非法条目", () => {
    expect(
      normalizeApprovedCommandPrefixes(
        JSON.stringify(["bun test src/a.ts", "bun test", "rm -rf /", "git diff --stat"]),
      ),
    ).toEqual(["bun test", "git diff"]);
  });
});
