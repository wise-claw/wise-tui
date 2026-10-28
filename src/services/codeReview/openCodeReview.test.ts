import { describe, expect, test } from "bun:test";
import { parseOpenCodeReviewResult } from "./openCodeReview";

describe("Open Code Review JSON adapter", () => {
  test("maps native line comments, severities and suggested code", () => {
    const result = parseOpenCodeReviewResult({ status: "success", comments: [
      { path: "src/page.ts", start_line: 14, end_line: 17, content: "Missing null check\nCan crash on missing user.", severity: "high", suggestion_code: "user?.name" },
      { path: "src/other.ts", start_line: 5, content: "Low impact", severity: "low" },
    ] });
    expect(result.recommendation).toBe("REQUEST_CHANGES");
    expect(result.findings[0]).toMatchObject({ path: "src/page.ts", line: 14, severity: "HIGH", confidence: "MEDIUM", fix: "user?.name" });
    expect(result.findings[0]!.detail).toContain("Can crash");
  });
  test("accepts complete modern manifests and legacy null comment arrays", () => {
    expect(parseOpenCodeReviewResult({ status: "success", comments: null }).recommendation).toBe("APPROVE");
    expect(parseOpenCodeReviewResult({ status: "complete", comments: [], manifest: {
      schema_version: "ocr.run-manifest/v1", terminal_state: "complete", coverage: { failed: [] },
    } }).findings).toEqual([]);
  });
  test("never converts malformed, failed, cancelled or partial output into approval", () => {
    for (const result of [null, {}, { status: "success" }, { status: "success", comments: {} },
      ...["partial", "failed", "skipped", "completed_with_errors", "cancelled"].map(status => ({ status, comments: [] })),
      { status: "complete", comments: [], manifest: { schema_version: "ocr.run-manifest/v2", terminal_state: "complete" } },
      { status: "complete", comments: [], manifest: { schema_version: "ocr.run-manifest/v1", terminal_state: "partial" } },
      { status: "complete", comments: [], manifest: { schema_version: "ocr.run-manifest/v1", terminal_state: "complete", coverage: { failed: [{}] } } },
      { status: "success", comments: [{ path: "../outside", content: "bad" }] },
    ]) expect(() => parseOpenCodeReviewResult(result)).toThrow();
  });
});
