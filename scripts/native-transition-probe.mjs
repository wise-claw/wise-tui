// Opt-in development WebView console; pairs native pointer events with DOM readiness.
// Records no input, prompt, repository name or session identifier in its results.
const samples = [];
const frames = new Set();
let stopped = false;
function onPointer(event) {
  if (!(event.target instanceof Element)) return;
  const target = event.target;
  const row = target.closest('.app-workspace-session-tree__row');
  const repo = target.closest('.app-repository-item--repo');
  if (!row && !repo) return;
  if (target.closest('button') !== row && row) return;
  if (repo && target.closest('button,.app-repository-expand')) return;
  const kind = row ? 'session-ready' : 'repository-ready';
  const expected = row
    ? row.querySelector('.app-workspace-session-tree__title')?.textContent?.trim().slice(0, 24)
    : repo.querySelector('.app-repository-name')?.textContent?.trim();
  if (!expected) return;
  const now = performance.now();
  const start = event.timeStamp >= 0 && event.timeStamp <= now ? event.timeStamp : now;
  const frame = (run) => {
    const id = requestAnimationFrame(() => { frames.delete(id); if (!stopped) run(); });
    frames.add(id);
  };
  function poll() {
    const composer = document.querySelector('[data-wise-composer-root]');
    const editor = composer?.querySelector('[contenteditable="true"]');
    const session = window.__wiseSessionPerformance?.snapshot().find((s) => s.id === composer?.getAttribute('data-session-id'));
    const ready = Boolean(editor && (row
      ? row.classList.contains('app-workspace-session-tree__row--active') && document.querySelector('.app-claude-messages')?.textContent?.includes(expected)
      : repo.classList.contains('app-repository-item--repo-active') && session?.repositoryName === expected));
    if (ready) frame(() => samples.push({ kind, ms: performance.now() - start, ready: true }));
    else if (performance.now() - start > 3000) samples.push({ kind, ms: performance.now() - start, ready: false });
    else frame(poll);
  }
  frame(poll);
}
document.addEventListener('pointerdown', onPointer, true);
window.__wiseTransitionProbe?.stop();
window.__wiseTransitionProbe = {
  samples,
  stop() {
    stopped = true;
    document.removeEventListener('pointerdown', onPointer, true);
    for (const id of frames) cancelAnimationFrame(id);
    frames.clear();
  },
  report() {
    const result = {};
    for (const kind of new Set(samples.map((s) => s.kind))) {
      const group = samples.filter((s) => s.kind === kind);
      const values = group.filter((s) => s.ready).map((s) => s.ms).sort((a, b) => a - b);
      result[kind] = { count: group.length, failures: group.filter((s) => !s.ready).length,
        p50: values[Math.ceil(values.length * .5) - 1] ?? null,
        p95: values[Math.ceil(values.length * .95) - 1] ?? null, max: values.at(-1) ?? null };
    }
    return { metric: 'native pointer event to matching active row/repository, target message body and mounted editor, plus one rAF', time: new Date().toISOString(), result };
  },
};
console.info('Wise transition readiness probe ready');
