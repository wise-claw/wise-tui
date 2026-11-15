import { FileOutlined } from "@ant-design/icons";
import "./RepositoryFileDropOverlay.css";

/**
 * 「文件树文件拖入即可打开」的落点提示蒙层。
 * 多屏挂在 PaneWorkspace 内容区、单屏挂在 ClaudeChat 根节点，都要求挂载点是
 * `position: relative` 的铺满容器；自身 `pointer-events: none`，不参与命中测试。
 */
export function RepositoryFileDropOverlay({ relativePath }: { relativePath: string }) {
  return (
    <div className="app-repo-file-drop" aria-hidden="true">
      <div className="app-repo-file-drop__card">
        <FileOutlined className="app-repo-file-drop__icon" />
        <span className="app-repo-file-drop__text">
          <span className="app-repo-file-drop__hint">松开打开</span>
          <span className="app-repo-file-drop__path">{relativePath}</span>
        </span>
      </div>
    </div>
  );
}
