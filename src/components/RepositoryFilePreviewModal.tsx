import { Button, Modal, message } from "antd";
import { AudioPlayer, VideoPlayer } from "./MediaPlayer";
import { RepositoryImagePreview } from "./RepositoryImagePreview";
import { openInFinder } from "../services/repository";
import { toUiErrorMessage } from "../utils/appErrorMessage";
import type { RepositoryBinaryPreviewState } from "../utils/repositoryFilePreview";

interface Props {
  preview: RepositoryBinaryPreviewState | null;
  onClose: () => void;
  onNavigateImage?: (delta: -1 | 1) => void;
}

function fileNameFromRelativePath(relativePath: string): string {
  return relativePath.split(/[\\/]/).pop() || relativePath;
}

export function RepositoryFilePreviewModal({ preview, onClose, onNavigateImage }: Props) {
  const modalWidth =
    preview?.kind === "audio"
      ? "min(740px, 94vw)"
      : preview?.kind === "video"
        ? "min(1040px, 96vw)"
        : "min(1100px, 96vw)";

  return (
    <Modal
      open={preview !== null}
      title={preview?.relativePath ?? "文件预览"}
      onCancel={onClose}
      footer={null}
      centered
      width={modalWidth}
      destroyOnHidden
      zIndex={3100}
      rootClassName="app-repository-file-preview-modal"
      styles={{
        body: {
          padding: "12px 16px 20px",
          maxHeight: "calc(100vh - 100px)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        },
      }}
    >
      {preview ? (
        <div
          className={
            "app-repository-file-preview-body" +
            (preview.kind === "docx" ? " app-repository-file-preview-body--docx" : "") +
            (preview.kind === "image" ? " app-repository-file-preview-body--image" : "") +
            (preview.kind === "audio" || preview.kind === "video" ? " app-repository-file-preview-body--media" : "")
          }
        >
          {preview.kind === "audio" ? (
            <AudioPlayer
              key={preview.blobUrl}
              src={preview.blobUrl}
              title={fileNameFromRelativePath(preview.relativePath)}
              fileName={preview.relativePath}
              byteLen={preview.byteLen}
              variant="modal"
              downloadName={fileNameFromRelativePath(preview.relativePath)}
              onOpenDefaultApp={() =>
                void openInFinder(preview.absolutePath).catch((err) =>
                  message.error(`打开失败：${toUiErrorMessage(err)}`),
                )
              }
            />
          ) : null}
          {preview.kind === "video" ? (
            <VideoPlayer
              key={preview.blobUrl}
              src={preview.blobUrl}
              title={fileNameFromRelativePath(preview.relativePath)}
              fileName={preview.relativePath}
              byteLen={preview.byteLen}
              variant="modal"
              downloadName={fileNameFromRelativePath(preview.relativePath)}
              onOpenDefaultApp={() =>
                void openInFinder(preview.absolutePath).catch((err) =>
                  message.error(`打开失败：${toUiErrorMessage(err)}`),
                )
              }
            />
          ) : null}
          {preview.kind === "image" ? (
            <RepositoryImagePreview
              src={preview.src}
              alt={preview.relativePath}
              currentIndex={preview.currentIndex}
              totalCount={preview.siblingImages?.length}
              loading={preview.loading}
              onPrev={onNavigateImage ? () => onNavigateImage(-1) : undefined}
              onNext={onNavigateImage ? () => onNavigateImage(1) : undefined}
            />
          ) : null}
          {preview.kind === "pdf" ? (
            <iframe
              key={preview.blobUrl}
              title={preview.relativePath}
              src={preview.blobUrl}
              className="app-repository-file-preview-pdf"
            />
          ) : null}
          {preview.kind === "docx" ? (
            <div className="app-repository-docx-preview" dangerouslySetInnerHTML={{ __html: preview.html }} />
          ) : null}
          {preview.kind === "doc" ? (
            <div className="app-repository-doc-legacy-preview">
              <p className="app-repository-doc-legacy-preview-text">
                旧版 Word（.doc）为二进制格式，无法在应用内渲染。请使用本机已安装的 Word、Pages 或 WPS 等打开查看。
              </p>
              <Button
                type="primary"
                onClick={() => {
                  void openInFinder(preview.absolutePath).catch((err) => {
                    console.error(err);
                    message.error(`打开失败：${toUiErrorMessage(err)}`);
                  });
                }}
              >
                用默认应用打开
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
