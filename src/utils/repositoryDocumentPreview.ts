import DOMPurify from "dompurify";
import {
  isDocxFilePath,
  isExcelFilePath,
  isPdfFilePath,
  isPptxFilePath,
} from "./repositoryFilePreview";
import { buildSlidesPayload, type RepositorySlidesPayload } from "./repositorySlidesPreview";

/**
 * 文档类产物（PDF / Word / Excel / PPT）在文件面板里以只读标签页预览。
 * 这里只负责「路径分流 + 二进制 → 可渲染数据」，渲染交给 `RepositoryDocumentPreview`。
 */
export type RepositoryDocumentKind = "pdf" | "docx" | "sheet" | "slides" | "unsupported";

export interface RepositorySheetCell {
  /** 已按单元格格式（数字 / 百分比 / 日期）格式化好的展示文本。 */
  text: string;
  /** 数字右对齐，其余左对齐——不做完整 Excel 还原，但要看起来像表。 */
  numeric: boolean;
}

export interface RepositorySheet {
  name: string;
  rows: RepositorySheetCell[][];
  /** 被行数上限截断时，剩余未渲染行数（0 表示完整渲染）。 */
  hiddenRowCount: number;
  /** 被列数上限截断时，剩余未渲染列数（0 表示完整渲染）。 */
  hiddenColumnCount: number;
}

export type RepositoryDocumentPayload =
  | { kind: "pdf"; bytes: Uint8Array }
  | { kind: "docx"; html: string; warnings: number }
  | { kind: "sheet"; sheets: RepositorySheet[] }
  | ({ kind: "slides" } & RepositorySlidesPayload)
  | { kind: "unsupported"; message: string };

/** 预览标签页的解析上限：超过就明确告知，而不是把主线程拖死。 */
export const DOCUMENT_PREVIEW_MAX_BYTES = 45 * 1024 * 1024;
/** Excel / Word 解析（纯 JS）比 PDF 直读贵得多，单独收紧。 */
export const OFFICE_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
/** PPT 常内嵌整页大图，体积普遍偏大；放宽一档，但仍设闸门。 */
export const SLIDES_PREVIEW_MAX_BYTES = 32 * 1024 * 1024;
export const SHEET_PREVIEW_MAX_ROWS = 4000;
export const SHEET_PREVIEW_MAX_COLUMNS = 60;
export const SHEET_PREVIEW_MAX_SHEETS = 10;

function getPathExt(path: string): string {
  const fileName = path.split("/").pop()?.toLowerCase() ?? "";
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === fileName.length - 1) return "";
  return fileName.slice(lastDot + 1);
}

/** PDF / Word(.docx) / Excel / PPT(.pptx) 走面板内只读预览标签页（旧版 .doc/.ppt 仍交给系统应用）。 */
export function isRepositoryDocumentPreviewPath(path: string): boolean {
  return isPdfFilePath(path) || isDocxFilePath(path) || isExcelFilePath(path) || isPptxFilePath(path);
}

export function documentPreviewKindLabel(kind: RepositoryDocumentKind): string {
  switch (kind) {
    case "pdf":
      return "PDF";
    case "docx":
      return "Word";
    case "sheet":
      return "表格";
    case "slides":
      return "演示文稿";
    default:
      return "文件";
  }
}

const NUMERIC_CELL_PATTERN = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;

function toSheetCell(value: unknown): RepositorySheetCell {
  if (value === null || value === undefined) return { text: "", numeric: false };
  if (typeof value === "number" && Number.isFinite(value)) {
    return { text: String(value), numeric: true };
  }
  if (value instanceof Date) {
    const iso = value.toISOString();
    return { text: iso.slice(0, 10), numeric: false };
  }
  const text = String(value);
  return { text, numeric: NUMERIC_CELL_PATTERN.test(text.trim()) };
}

function trimTrailingEmptyCells(row: RepositorySheetCell[]): RepositorySheetCell[] {
  let end = row.length;
  while (end > 0 && !row[end - 1]!.text) end -= 1;
  return end === row.length ? row : row.slice(0, end);
}

function normalizeRows(matrix: unknown[][]): {
  rows: RepositorySheetCell[][];
  hiddenRowCount: number;
  hiddenColumnCount: number;
} {
  const limitedRows = matrix.slice(0, SHEET_PREVIEW_MAX_ROWS);
  let hiddenColumnCount = 0;
  const rows = limitedRows.map((rawRow) => {
    if (rawRow.length > SHEET_PREVIEW_MAX_COLUMNS) {
      hiddenColumnCount = Math.max(hiddenColumnCount, rawRow.length - SHEET_PREVIEW_MAX_COLUMNS);
    }
    return trimTrailingEmptyCells(rawRow.slice(0, SHEET_PREVIEW_MAX_COLUMNS).map(toSheetCell));
  });
  return {
    rows,
    hiddenRowCount: Math.max(0, matrix.length - limitedRows.length),
    hiddenColumnCount,
  };
}

function decodeCsvText(bytes: Uint8Array): string {
  // Excel 导出的 CSV 常见 UTF-8 BOM 与 GBK；GBK 在浏览器 TextDecoder 里用 gb18030 兜底。
  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFEFF/, "");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gb18030").decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return utf8;
  }
}

async function buildSheetPayload(
  relativePath: string,
  bytes: Uint8Array,
): Promise<RepositoryDocumentPayload> {
  const ext = getPathExt(relativePath);
  // SheetJS 体积不小，只在真正打开表格时按需加载。
  const XLSX = await import("xlsx");
  const workbook =
    ext === "csv" || ext === "tsv"
      ? XLSX.read(decodeCsvText(bytes), { type: "string", raw: false, cellDates: true })
      : XLSX.read(bytes, { type: "array", cellDates: true });
  const names = (workbook.SheetNames ?? []).slice(0, SHEET_PREVIEW_MAX_SHEETS);
  const sheets: RepositorySheet[] = [];
  for (const name of names) {
    const worksheet = workbook.Sheets[name];
    if (!worksheet) continue;
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
      header: 1,
      raw: false,
      defval: "",
      blankrows: false,
    });
    const { rows, hiddenRowCount, hiddenColumnCount } = normalizeRows(matrix as unknown[][]);
    sheets.push({ name, rows, hiddenRowCount, hiddenColumnCount });
  }
  if (sheets.length === 0) {
    return { kind: "unsupported", message: "这个表格里没有可显示的工作表。" };
  }
  return { kind: "sheet", sheets };
}

async function buildDocxPayload(bytes: Uint8Array): Promise<RepositoryDocumentPayload> {
  const mammoth = await import("mammoth");
  const { value, messages } = await mammoth.convertToHtml({
    arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  });
  const html = DOMPurify.sanitize(value, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "script"],
  });
  return { kind: "docx", html, warnings: messages?.length ?? 0 };
}

/**
 * 二进制 → 标签页预览数据。解析失败不抛错，返回 `unsupported` 让界面给出
 * 「用默认应用打开」的出口，避免点开一片空白。
 */
export async function buildRepositoryDocumentPayload(
  relativePath: string,
  bytes: Uint8Array,
): Promise<RepositoryDocumentPayload> {
  if (bytes.byteLength > DOCUMENT_PREVIEW_MAX_BYTES) {
    return {
      kind: "unsupported",
      message: `文件超过 ${Math.round(DOCUMENT_PREVIEW_MAX_BYTES / 1024 / 1024)}MB，应用内预览已跳过。`,
    };
  }
  if (isPdfFilePath(relativePath)) {
    return { kind: "pdf", bytes };
  }
  const isSlides = isPptxFilePath(relativePath);
  if (!isDocxFilePath(relativePath) && !isExcelFilePath(relativePath) && !isSlides) {
    return { kind: "unsupported", message: "该格式暂不支持应用内预览。" };
  }
  const maxBytes = isSlides ? SLIDES_PREVIEW_MAX_BYTES : OFFICE_PREVIEW_MAX_BYTES;
  if (bytes.byteLength > maxBytes) {
    return {
      kind: "unsupported",
      message: `${isSlides ? "PPT" : "Office 文件"}超过 ${Math.round(maxBytes / 1024 / 1024)}MB，应用内预览已跳过。`,
    };
  }
  try {
    if (isSlides) {
      const parsed = await buildSlidesPayload(bytes);
      return { kind: "slides", ...parsed };
    }
    return isDocxFilePath(relativePath)
      ? await buildDocxPayload(bytes)
      : await buildSheetPayload(relativePath, bytes);
  } catch (error) {
    console.error("Failed to build document preview payload:", error);
    const detail = error instanceof Error ? error.message : String(error);
    return {
      kind: "unsupported",
      message: `解析失败，可能是加密或旧格式文件（${detail}）。`,
    };
  }
}
