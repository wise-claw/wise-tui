import { Drawer } from "antd";
import type { ClaudeSession } from "../../types";
import { HarnessEvolutionReviewPanel } from "./HarnessEvolutionReviewPanel";

export interface HarnessEvolutionTopbarTriggerProps {
  repositoryPath: string;
  activeSession: ClaudeSession | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function HarnessEvolutionTopbarTrigger({
  repositoryPath,
  activeSession,
  open,
  onOpenChange,
}: HarnessEvolutionTopbarTriggerProps) {
  return (
    <Drawer
      title="仓库 Harness 自进化"
      placement="right"
      width={720}
      open={open}
      destroyOnClose
      onClose={() => onOpenChange(false)}
    >
      <HarnessEvolutionReviewPanel
        repositoryPath={repositoryPath}
        activeSession={activeSession}
      />
    </Drawer>
  );
}
