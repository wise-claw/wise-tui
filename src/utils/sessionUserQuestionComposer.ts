import { applyStarterPromptToComposer } from "../constants/workflowUiEvents";
import { buildComposerInsertFromPlainText } from "../services/claudeComposerPrompt";

export function insertSessionUserQuestionIntoComposer(sessionId: string, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const { composerMain, attachmentPaths } = buildComposerInsertFromPlainText(trimmed);
  applyStarterPromptToComposer({
    sessionId,
    prompt: trimmed,
    composerMain,
    attachmentPaths,
  });
}
