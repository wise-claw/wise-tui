import { useEffect, useRef, useState } from "react";
import { Button, Segmented, message } from "antd";
import { FolderOpenOutlined, ReloadOutlined, WarningOutlined } from "@ant-design/icons";
import { RepositoryPdfPreview } from "./RepositoryPdfPreview";
import { RepositorySlidesPreview } from "./RepositorySlidesPreview";
import { openInFinder } from "../services/repository";
import { joinRepositoryAbsolutePath } from "../utils/repositoryPreviewBinary";
import { toUiErrorMessage } from "../utils/appErrorMessage";
import {
  documentPreviewKindLabel,
  type RepositoryDocumentPayload,
  type RepositorySheet,
} from "../utils/repositoryDocumentPreview";
import { usePersistentDomScroll } from "../hooks/usePersistentDomScroll";
import {
  getFileEditorTabViewState,
  updateFileEditorTabViewState,
} from "../stores/fileEditorViewStateStore";

interface Props {
  payload: RepositoryDocumentPayload;
  relativePath: string;
  rootPath: string;
  onReload: () => void;
  viewStateKey?: string;
}

/** 截断提示：说清「显示了多少」与「还剩多少」，不做静默截断。 */
function truncationNotice(sheet: RepositorySheet): string {
  const shownRows = sheet.rows.length;
  const shownColumns = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
  const shown =
    sheet.hiddenColumnCount > 0
      ? `预览显示前 ${shownRows} 行、前 ${shownColumns} 列`
      : `预览显示前 ${shownRows} 行`;
  const rest: string[] = [];
  if (sheet.hiddenRowCount > 0) rest.push(`${sheet.hiddenRowCount} 行`);
  if (sheet.hiddenColumnCount > 0) rest.push(`${sheet.hiddenColumnCount} 列`);
  return `${shown}，另有 ${rest.join("、")}未显示。`;
}

/** 表格预览里的单张工作表：只读表格 + 溢出提示。 */
function DocumentSheetTable({ sheet }: { sheet: RepositorySheet }) {
  return (
    <div className="app-document-preview__sheet">
      <table className="app-document-preview__sheet-table">
        <tbody>
          {sheet.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              <th scope="row" className="app-document-preview__sheet-rownum">
                {rowIndex + 1}
              </th>
              {row.map((cell, cellIndex) => (
                <td
                  key={cellIndex}
                  // 单行省略是为了保持网格整齐；原文靠 title 悬停可读。
                  title={cell.text || undefined}
                  className={cell.numeric ? "app-document-preview__cell--numeric" : undefined}
                >
                  {cell.text}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {sheet.rows.length === 0 ? (
        <div className="app-document-preview__empty">这张工作表是空的。</div>
      ) : null}
      {sheet.hiddenRowCount > 0 || sheet.hiddenColumnCount > 0 ? (
        <div className="app-document-preview__truncated">
          <WarningOutlined />
          <span>{truncationNotice(sheet)}</span>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 文件面板里的文档预览（PDF / Word / Excel）。
 *
 * 与 Monaco、Markdown 预览并列：同一个标签页体系（⌘W 关闭、分屏各自独立），
 * 但只读——文档不进编辑缓冲，也不参与磁盘轮询/保存。
 */
export function RepositoryDocumentPreview({ payload, relativePath, rootPath, onReload, viewStateKey }: Props) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [activeSheetIndex, setActiveSheetIndex] = useState(0);
  useEffect(() => {
    setActiveSheetIndex(0);
  }, [payload]);

  usePersistentDomScroll({
    elementRef: bodyRef,
    enabled: Boolean(viewStateKey),
    read: () => (viewStateKey ? getFileEditorTabViewState(viewStateKey)?.documentBody : undefined),
    write: (snapshot) => {
      if (viewStateKey) {
        updateFileEditorTabViewState(viewStateKey, { documentBody: snapshot });
      }
    },
    deps: [viewStateKey, payload],
  });

  const sheets = payload.kind === "sheet" ? payload.sheets : [];
  const currentSheet = sheets[Math.min(activeSheetIndex, Math.max(sheets.length - 1, 0))] ?? null;

  const openExternal = () => {
    const absolutePath = joinRepositoryAbsolutePath(rootPath, relativePath);
    void openInFinder(absolutePath).catch((err) => {
      console.error(err);
      message.error(`打开失败：${toUiErrorMessage(err)}`);
    });
  };

  const kindLabel = documentPreviewKindLabel(payload.kind);

  return (
    <div className="app-document-preview">
      <div className="app-document-preview__bar">
        <span className="app-document-preview__kind">{kindLabel}</span>
        {payload.kind === "sheet" && sheets.length > 1 ? (
          <Segmented
            size="small"
            className="app-document-preview__sheets"
            value={String(Math.min(activeSheetIndex, sheets.length - 1))}
            onChange={(value) => setActiveSheetIndex(Number(value))}
            options={sheets.map((sheet, index) => ({
              label: sheet.name || `工作表${index + 1}`,
              value: String(index),
            }))}
          />
        ) : null}
        {payload.kind === "sheet" && sheets.length === 1 ? (
          <span className="app-document-preview__sheet-name">
            {sheets[0]?.name || "工作表1"}
          </span>
        ) : null}
        <div className="app-document-preview__actions">
          <Button size="small" icon={<ReloadOutlined />} title="重新读取磁盘上的最新内容" onClick={onReload}>
            重新加载
          </Button>
          <Button size="small" icon={<FolderOpenOutlined />} onClick={openExternal}>
            用默认应用打开
          </Button>
        </div>
      </div>

      <div ref={bodyRef} className="app-document-preview__body">
        {payload.kind === "pdf" ? (
          <RepositoryPdfPreview bytes={payload.bytes} onOpenExternal={openExternal} />
        ) : null}
        {payload.kind === "docx" ? (
          <div className="app-document-preview__docx">
            <div
              className="app-repository-docx-preview"
              dangerouslySetInnerHTML={{ __html: payload.html }}
            />
            {payload.warnings > 0 ? (
              <div className="app-document-preview__truncated">
                <WarningOutlined />
                <span>{payload.warnings} 处内容（如批注、特殊样式）未能在预览中还原。</span>
              </div>
            ) : null}
          </div>
        ) : null}
        {currentSheet ? <DocumentSheetTable sheet={currentSheet} /> : null}
        {payload.kind === "slides" ? (
          <div className="app-document-preview__slides-host">
            <RepositorySlidesPreview payload={payload} />
            {payload.warnings > 0 ? (
              <div className="app-document-preview__truncated">
                <WarningOutlined />
                <span>{payload.warnings} 处内容（图表、SmartArt 等）未能在预览中还原。</span>
              </div>
            ) : null}
          </div>
        ) : null}
        {payload.kind === "unsupported" ? (
          <div className="app-document-preview__unsupported">
            <p className="app-document-preview__unsupported-text">{payload.message}</p>
            <Button type="primary" onClick={openExternal}>
              用默认应用打开
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
