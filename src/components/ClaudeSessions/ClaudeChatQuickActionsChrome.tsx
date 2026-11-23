import { FailedSessionsFloat } from "./FailedSessionsFloat";
import { memo, useCallback, useMemo, useState } from "react";
import { Modal } from "antd";
import { useWiseComposerFooterChromeVisibility } from "../../hooks/useWiseComposerFooterChromeVisibility";
import { useComposerDefaultInstruction } from "../../hooks/useComposerDefaultInstruction";
import { ComposerCommonPhrasesPanel } from "../ClaudeChatInput/ComposerCommonPhrasesPanel";
import { filterComposerCommonPhrasesForQuickBar } from "../../constants/composerCommonPhrase";
import { dispatchApplyComposerCommonPhrase } from "../../constants/composerCommonPhraseEvents";
import { useComposerCommonPhrases } from "../../hooks/useComposerCommonPhrases";
import { ComposerCommonPhrasesBar } from "../ClaudeChatInput/ComposerCommonPhrasesBar";
import type { ProjectItem, Repository } from "../../types";
import { SessionQuickActionsBar } from "./SessionQuickActionsBar";

export interface ClaudeChatQuickActionsChromeProps {
  sessionId: string;
  extraTrailingSlot?: React.ReactNode;
  paneIndex?: number;
  repositoryPath?: string;
  /** 当前会话所属仓库 id；提供时常用语走「仓库优先 + 全局兜底」，多屏下各 pane 显示各自仓库的。 */
  repositoryId?: number | null;
  repositories?: Repository[];
  defaultRepository?: Repository;
  defaultProject?: ProjectItem | null;
  onCreateNewSession?: (repository?: Repository) => void;
  creatingNewSession?: boolean;
  onOpenBuiltinAssistant?: (assistantId: string) => void;
  onActivateAssistant?: (assistant: import("../../types/assistant").AssistantEntry) => void | Promise<void>;
  onOpenAssistantsHub?: () => void;
  /** 与输入区一致：会话忙且无法入队时禁用「直接发送」类常用语 */
  composerSessionBusyWithoutEnqueue?: boolean;
  /** 仅渲染紧凑的「快捷」触发器，用于嵌入输入框底栏 */
  compactTriggerOnly?: boolean;
}

export const ClaudeChatQuickActionsChrome = memo(function ClaudeChatQuickActionsChrome({
  sessionId,
  extraTrailingSlot,
  paneIndex,
  repositoryPath,
  repositoryId,
  onCreateNewSession,
  creatingNewSession = false,
  onOpenBuiltinAssistant,
  onActivateAssistant,
  onOpenAssistantsHub,
  composerSessionBusyWithoutEnqueue = false,
  compactTriggerOnly = false,
}: ClaudeChatQuickActionsChromeProps) {
  const [phrasesOpen, setPhrasesOpen] = useState(false);
  const { showComposerFooterCommonPhrases } = useWiseComposerFooterChromeVisibility();
  const { phrases: composerCommonPhrases, editablePhrases, globalPhrases, loading, saving, persist, scope } = useComposerCommonPhrases({ repositoryId });
  const instruction = useComposerDefaultInstruction(paneIndex);
  const applyCommonPhrase = useCallback(
    (phrase: Parameters<typeof dispatchApplyComposerCommonPhrase>[1]) => {
      dispatchApplyComposerCommonPhrase(sessionId, phrase);
    },
    [sessionId],
  );
  const quickBarPhrases = useMemo(
    () => filterComposerCommonPhrasesForQuickBar(composerCommonPhrases),
    [composerCommonPhrases],
  );
  const commonPhrasesSlot = useMemo(
    () =>
      quickBarPhrases.length > 0 ? (
        <ComposerCommonPhrasesBar
          variant="quickBar"
          phrases={quickBarPhrases}
          sessionBusyWithoutEnqueue={composerSessionBusyWithoutEnqueue}
          onApplyPhrase={applyCommonPhrase}
        />
      ) : null,
    [applyCommonPhrase, quickBarPhrases, composerSessionBusyWithoutEnqueue],
  );

  return (
    <>
    {compactTriggerOnly ? null : <FailedSessionsFloat />}
    <SessionQuickActionsBar
      compactTriggerOnly={compactTriggerOnly}
      onCreateNewSession={onCreateNewSession}
      creatingNewSession={creatingNewSession}
      onOpenBuiltinAssistant={onOpenBuiltinAssistant}
      onActivateAssistant={onActivateAssistant}
      onOpenAssistantsHub={onOpenAssistantsHub}
      onOpenCommonPhrases={showComposerFooterCommonPhrases ? () => setPhrasesOpen(true) : undefined}
      extraTrailingSlot={extraTrailingSlot}
      commonPhrasesSlot={commonPhrasesSlot}
    />
    <Modal title="常用语" open={phrasesOpen} onCancel={() => setPhrasesOpen(false)} footer={null} destroyOnHidden width={400}>
      <ComposerCommonPhrasesPanel phrases={editablePhrases} globalPhrases={globalPhrases}
        loading={loading} saving={saving} onPersist={persist} scope={scope}
        defaultInstruction={instruction.text} defaultInstructionLoading={instruction.loading}
        defaultInstructionSaving={instruction.saving} onDefaultInstructionSave={instruction.save}
        repositoryPath={repositoryPath} />
    </Modal>
    </>
  );
});
