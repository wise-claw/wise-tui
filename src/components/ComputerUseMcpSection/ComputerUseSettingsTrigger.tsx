import { lazyWithRetry } from "../../utils/lazyWithRetry";
import { Popover, Spin } from "antd";
import { Suspense } from "react";

const ComputerUseMcpSection = lazyWithRetry(() => import(".").then((m) => ({ default: m.ComputerUseMcpSection })));

/** Independent settings within the existing session tools surface. */
export function ComputerUseSettingsTrigger({ repositoryPath, open, onOpenChange }: {
  repositoryPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Popover trigger="click" placement="bottomRight" open={open} onOpenChange={onOpenChange}
      classNames={{ root: "app-run-command-popover" }} styles={{ container: { padding: 0 }, content: { padding: 0 } }}
      content={open ? <Suspense fallback={<Spin size="small" />}><ComputerUseMcpSection repositoryPath={repositoryPath} active
        onRefreshMcpList={() => undefined} onClose={() => onOpenChange(false)} /></Suspense> : null}>
      <span className="app-topbar-overflow-anchor" tabIndex={-1} aria-hidden />
    </Popover>
  );
}
