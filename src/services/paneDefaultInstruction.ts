import { getAppSetting, setAppSetting } from "./appSettingsStore";
import { loadComposerDefaultInstructionFromStore } from "./wiseDefaultConfigStore";

export const PANE_DEFAULT_INSTRUCTION_CHANGED = "wise:pane-default-instruction-changed";
export function paneDefaultInstructionKey(paneIndex: number): string {
  return `wise.composer.paneDefaultInstruction.v1:${paneIndex}`;
}

/** null 表示尚未配置；空字符串表示此屏明确禁用默认指令。 */
export async function loadPaneDefaultInstruction(paneIndex: number): Promise<string> {
  const stored = await getAppSetting(paneDefaultInstructionKey(paneIndex));
  return stored ?? await loadComposerDefaultInstructionFromStore();
}

export async function savePaneDefaultInstruction(paneIndex: number, text: string): Promise<string> {
  const normalized = text.trim();
  await setAppSetting(paneDefaultInstructionKey(paneIndex), normalized);
  window.dispatchEvent(new CustomEvent(PANE_DEFAULT_INSTRUCTION_CHANGED, {
    detail: { paneIndex, text: normalized },
  }));
  return normalized;
}
