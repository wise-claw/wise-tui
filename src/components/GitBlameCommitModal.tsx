import { Modal } from "antd";
import { GraphCommitDetail } from "./GitPanel/GraphCommitDetail";
import type { GitPanelOpenFileOptions } from "./GitPanel/types";
import "./GitPanel/index.css";

interface GitBlameCommitModalProps {
  repositoryPath: string;
  sha: string | null;
  onClose: () => void;
  onOpenFile?: (path: string, options?: GitPanelOpenFileOptions) => void;
}

/** 行内 Git 追溯点击后展示「相关迭代」：复用 Git Graph 的提交详情（含变更文件列表）。 */
export function GitBlameCommitModal({ repositoryPath, sha, onClose, onOpenFile }: GitBlameCommitModalProps) {
  return (
    <Modal
      open={sha !== null}
      title={null}
      footer={null}
      closable={false}
      width={760}
      destroyOnHidden
      onCancel={onClose}
      className="wise-git-blame-commit-modal"
    >
      {sha !== null ? (
        <GraphCommitDetail
          repositoryPath={repositoryPath}
          sha={sha}
          onClose={onClose}
          onOpenFile={onOpenFile}
        />
      ) : null}
    </Modal>
  );
}