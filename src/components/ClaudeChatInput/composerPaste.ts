/** Trim only the pasted text's trailing whitespace, preserving its internal formatting. */
export function trimComposerPaste(event: ClipboardEvent | React.ClipboardEvent, editor: unknown): void {
  if (event.defaultPrevented) return;
  const clipboard = event.clipboardData;
  if (!clipboard || !Array.from(clipboard.types).includes("text/plain")) return;
  const text = clipboard.getData("text/plain");
  const trimmed = text.trimEnd();
  if (text === trimmed) return;
  const chain = (editor as { chain?: () => { focus: () => { insertContent: (value: unknown) => { run: () => boolean } } } } | null)?.chain?.();
  if (!chain) return;
  event.preventDefault();
  const lines = trimmed.split(/\r\n?|\n/);
  const content = lines.flatMap((line, index) => [
    ...(index ? [{ type: "hardBreak" }] : []),
    ...(line ? [{ type: "text", text: line }] : []),
  ]);
  chain.focus().insertContent(content.length ? content : "").run();
}
