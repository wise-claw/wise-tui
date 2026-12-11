import { Button, Dropdown } from "antd";
import { useRepositoryShortcutHints, withRepositoryShortcutHint } from "../../hooks/useRepositoryShortcutHints";
import { CodeOutlined, DownOutlined, FolderOpenOutlined, MessageOutlined } from "@ant-design/icons";
import { requestRepositoryCardAction } from "../../constants/repositoryCardEvents";
import type { GitPanelRepositoryEntry } from "../../utils/workspaceRepositoryTreeSelect";
import {
  buildEditorContextMenuItems,
  parseGlobalOpenAppMenuKey,
  parseOpenAppConfigureMenuKey,
  repositoryEditorOpenMenuLabel,
  resolveEffectiveOpenAppId,
} from "../../utils/openAppScope";
import { setOpenAppPreference, useOpenAppPreference } from "../../services/openAppPreference";
import { getKnownOpenAppIcon } from "../OpenAppMenu/openAppIcons";
import { repositoryTerminalOpenAppIcon, repositoryTerminalOpenMenuLabel } from "../../utils/repositoryTerminalOpenMenu";

export function RepositoryCardActions({ entry }: { entry: GitPanelRepositoryEntry }) {
  useOpenAppPreference();
  const shortcutHints = useRepositoryShortcutHints();
  const editorIcon = getKnownOpenAppIcon(resolveEffectiveOpenAppId(entry.openAppId));
  const terminalIcon = repositoryTerminalOpenAppIcon();
  const request = (action: "terminal" | "editor" | "session" | "files") =>
    requestRepositoryCardAction({ entry, action });
  const editorMenu = {
    items: buildEditorContextMenuItems(entry.openAppId),
    onClick: ({ key }: { key: string }) => {
      const globalTargetId = parseGlobalOpenAppMenuKey(key);
      if (globalTargetId) {
        void setOpenAppPreference(globalTargetId);
        return;
      }
      const openAppId = parseOpenAppConfigureMenuKey(key);
      if (openAppId !== undefined) requestRepositoryCardAction({ entry, action: "configure-editor", openAppId });
    },
  };
  const editorLabel = repositoryEditorOpenMenuLabel(entry.openAppId);
  return (
    <div className="repository-card-actions" aria-label={`${entry.name} 仓库操作`}>
      <Button size="small" type="text" title={withRepositoryShortcutHint(repositoryTerminalOpenMenuLabel(), shortcutHints.terminal)} icon={<img className="repository-card-app-icon" src={terminalIcon} alt="" aria-hidden />} onClick={() => request("terminal")}>终端</Button>
      <Dropdown trigger={["contextMenu"]} menu={editorMenu}>
        <Button size="small" type="text" title={withRepositoryShortcutHint(`${editorLabel}（右键切换 IDE）`, shortcutHints.editor)} aria-label={editorLabel} className="repository-card-actions__editor" icon={editorIcon ? <img className="repository-card-app-icon" src={editorIcon} alt="" aria-hidden /> : <CodeOutlined />} onClick={() => request("editor")} />
      </Dropdown>
      <Dropdown trigger={["click"]} menu={editorMenu}>
        <Button size="small" type="text" icon={<DownOutlined />} aria-label={`配置 ${entry.name} 的 IDE`} title="配置此仓库的 IDE" />
      </Dropdown>
      <Button title="新会话" size="small" type="text" icon={<MessageOutlined />} disabled={entry.repositoryId < 0} onClick={() => request("session")}>新会话</Button>
      <Button title="目录" size="small" type="text" icon={<FolderOpenOutlined />} onClick={() => request("files")}>目录</Button>
    </div>
  );
}
