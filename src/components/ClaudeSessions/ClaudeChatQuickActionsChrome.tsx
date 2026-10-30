import { memo, useCallback, useMemo, useState } from "react";
import { filterComposerCommonPhrasesForQuickBar } from "../../constants/composerCommonPhrase";
import { dispatchApplyComposerCommonPhrase } from "../../constants/composerCommonPhraseEvents";
import { useComposerCommonPhrases } from "../../hooks/useComposerCommonPhrases";
import { ComposerCommonPhrasesBar } from "../ClaudeChatInput/ComposerCommonPhrasesBar";
import type { ProjectItem, Repository } from "../../types";
import { NewSessionRepositoryPicker } from "./NewSessionRepositoryPicker";
import { SessionQuickActionsBar } from "./SessionQuickActionsBar";

export interface ClaudeChatQuickActionsChromeProps {
  sessionId: string;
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
}

export const ClaudeChatQuickActionsChrome = memo(function ClaudeChatQuickActionsChrome({
  sessionId,
  repositoryId,
  repositories = [],
  defaultRepository,
  defaultProject,
  onCreateNewSession,
  creatingNewSession = false,
  onOpenBuiltinAssistant,
  onActivateAssistant,
  onOpenAssistantsHub,
  composerSessionBusyWithoutEnqueue = false,
}: ClaudeChatQuickActionsChromeProps) {
  const [targetId, setTargetId] = useState<number | null>(null);
  const target = repositories.find((repo) => repo.id === targetId);
  const createSession = useCallback(() => onCreateNewSession?.(target), [onCreateNewSession, target]);
  const { phrases: composerCommonPhrases } = useComposerCommonPhrases({ repositoryId });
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
    <SessionQuickActionsBar
      onCreateNewSession={onCreateNewSession ? createSession : undefined}
      leadingSlot={onCreateNewSession ? (
        <NewSessionRepositoryPicker
          repositories={repositories}
          selectedRepositoryId={target?.id ?? (defaultProject ? null : defaultRepository?.id) ?? null}
          defaultProject={defaultProject}
          onSelect={setTargetId}
          disabled={creatingNewSession}
        />
      ) : null}
      creatingNewSession={creatingNewSession}
      onOpenBuiltinAssistant={onOpenBuiltinAssistant}
      onActivateAssistant={onActivateAssistant}
      onOpenAssistantsHub={onOpenAssistantsHub}
      commonPhrasesSlot={commonPhrasesSlot}
    />
  );
});
