import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Suspense } from "react";
import { Modal, Spin } from "antd";

const LazySettings = lazyWithRetry(() => import("./index").then(module => ({ default: module.CodeReviewSettingsPanel })));

export function CodeReviewSettingsModal({ open, repositoryPath, onClose }: {
  open: boolean;
  repositoryPath?: string | null;
  onClose: () => void;
}) {
  return <Modal open={open} title="Git 与代码审查设置" onCancel={onClose} footer={null}
    width={620} destroyOnHidden styles={{ body: { maxHeight: "70vh", overflowY: "auto" } }}>
    {open ? <Suspense fallback={<Spin />}><LazySettings repositoryPath={repositoryPath} /></Suspense> : null}
  </Modal>;
}
