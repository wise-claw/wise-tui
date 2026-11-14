import { describe, expect, test } from "bun:test";
import {
  DOCUMENT_PREVIEW_MAX_BYTES,
  OFFICE_PREVIEW_MAX_BYTES,
  SHEET_PREVIEW_MAX_ROWS,
  buildRepositoryDocumentPayload,
  isRepositoryDocumentPreviewPath,
} from "./repositoryDocumentPreview";

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("isRepositoryDocumentPreviewPath", () => {
  test("PDF / Word / Excel（含 csv）走面板内预览", () => {
    for (const path of ["a.pdf", "b.DOCX", "c.xlsx", "d.xls", "e.csv"]) {
      expect(isRepositoryDocumentPreviewPath(path)).toBe(true);
    }
  });

  test("旧格式 Office、图片、可编辑文本不在此列", () => {
    for (const path of ["a.doc", "b.ppt", "c.png", "d.md", "e.ts", "f"]) {
      expect(isRepositoryDocumentPreviewPath(path)).toBe(false);
    }
  });
});

describe("buildRepositoryDocumentPayload", () => {
  test("CSV → 单表，数字列右对齐", async () => {
    const payload = await buildRepositoryDocumentPayload(
      "data/report.csv",
      utf8("\uFEFFname,amount\nA,12\nB,3.5\n"),
    );
    expect(payload.kind).toBe("sheet");
    if (payload.kind !== "sheet") return;
    expect(payload.sheets).toHaveLength(1);
    const [header, first, second] = payload.sheets[0]!.rows;
    expect(header!.map((cell) => cell.text)).toEqual(["name", "amount"]);
    expect(header!.map((cell) => cell.numeric)).toEqual([false, false]);
    expect(first!.map((cell) => cell.text)).toEqual(["A", "12"]);
    expect(first!.map((cell) => cell.numeric)).toEqual([false, true]);
    expect(second!.map((cell) => cell.numeric)).toEqual([false, true]);
  });

  test("xlsx → 多工作表，工作表名保留", async () => {
    const XLSX = await import("xlsx");
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        ["月份", "收入"],
        ["1月", 100],
        ["2月", 250.5],
      ]),
      "汇总",
    );
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["备注"]]), "明细");
    const bytes = new Uint8Array(XLSX.write(workbook, { type: "array", bookType: "xlsx" }));

    const payload = await buildRepositoryDocumentPayload("report.xlsx", bytes);
    expect(payload.kind).toBe("sheet");
    if (payload.kind !== "sheet") return;
    expect(payload.sheets.map((sheet) => sheet.name)).toEqual(["汇总", "明细"]);
    expect(payload.sheets[0]!.rows[1]!.map((cell) => cell.text)).toEqual(["1月", "100"]);
    expect(payload.sheets[0]!.rows[2]!.map((cell) => cell.numeric)).toEqual([false, true]);
  });

  test("超过行数上限时截断并报告剩余行数", async () => {
    const rows = SHEET_PREVIEW_MAX_ROWS + 7;
    const csv = Array.from({ length: rows }, (_, index) => `row${index}`).join("\n");
    const payload = await buildRepositoryDocumentPayload("big.csv", utf8(csv));
    expect(payload.kind).toBe("sheet");
    if (payload.kind !== "sheet") return;
    expect(payload.sheets[0]!.rows).toHaveLength(SHEET_PREVIEW_MAX_ROWS);
    expect(payload.sheets[0]!.hiddenRowCount).toBe(7);
  });

  test("PDF 直接携带字节（由组件生成 blob URL）", async () => {
    const bytes = utf8("%PDF-1.4 fake");
    const payload = await buildRepositoryDocumentPayload("doc.pdf", bytes);
    expect(payload.kind).toBe("pdf");
    if (payload.kind !== "pdf") return;
    expect(payload.bytes.byteLength).toBe(bytes.byteLength);
  });

  test("Office 体积超限转为 unsupported，不抛错", async () => {
    const payload = await buildRepositoryDocumentPayload(
      "huge.docx",
      new Uint8Array(OFFICE_PREVIEW_MAX_BYTES + 1),
    );
    expect(payload.kind).toBe("unsupported");
    if (payload.kind !== "unsupported") return;
    expect(payload.message).toContain("Office");
  });

  test("整体超限（PDF 上限）转为 unsupported", async () => {
    const payload = await buildRepositoryDocumentPayload(
      "huge.pdf",
      new Uint8Array(DOCUMENT_PREVIEW_MAX_BYTES + 1),
    );
    expect(payload.kind).toBe("unsupported");
  });

  test("坏文件解析失败时不抛，给出可读原因", async () => {
    const payload = await buildRepositoryDocumentPayload("broken.docx", utf8("not a zip"));
    expect(payload.kind).toBe("unsupported");
    if (payload.kind !== "unsupported") return;
    expect(payload.message).toContain("解析失败");
  });
});
