// Development WebView console: await import('/scripts/native-interaction-probe.mjs')
// No input text, repository names or session content are recorded.
// Event -> second rAF is a frame responsiveness proxy, not a paint/completion metric.
const samples = [];
const handlers = [];
const frames = new Set();
let stopped = false;
let lastMenu = null;
function record(kind, event) {
  const now = performance.now();
  const timestamp = event.timeStamp;
  const start = timestamp >= 0 && timestamp <= now ? timestamp : now;
  const frame = (run) => {
    const id = requestAnimationFrame(() => { frames.delete(id); if (!stopped) run(); });
    frames.add(id);
  };
  frame(() => frame(() => {
    if (samples.length >= 2000) samples.shift();
    samples.push({ kind, ms: performance.now() - start });
  }));
}
function listen(name, run) {
  document.addEventListener(name, run, true);
  handlers.push([name, run]);
}
listen('keydown', (event) => {
  if (event.target instanceof Element && event.target.closest('[data-wise-composer-root] [contenteditable="true"]')) record('input-frame', event);
});
listen('pointerdown', (event) => {
  if (!(event.target instanceof Element)) return;
  const element = event.target;
  const button = element.closest('[aria-label]');
  const label = button?.getAttribute('aria-label') ?? '';
  if (label.startsWith('当前模型：')) { lastMenu = 'model'; record('model-menu-frame', event); }
  else if (label.startsWith('执行引擎：')) { lastMenu = 'engine'; record('engine-menu-frame', event); }
  else if (element.closest('.app-workspace-session-tree__row, .workspace-session-switcher-row')) record('session-frame', event);
  else if (element.closest('.app-repository-item:not(.app-repository-item--add)')) record('repository-frame', event);
  else if (lastMenu && element.closest('[role="menuitem"]')) record(`${lastMenu}-selection-frame`, event);
});
function report() {
  const result = {};
  for (const kind of new Set(samples.map((s) => s.kind))) {
    const values = samples.filter((s) => s.kind === kind).map((s) => s.ms).sort((a, b) => a - b);
    result[kind] = { count: values.length, p50: values[Math.ceil(values.length * .5) - 1], p95: values[Math.ceil(values.length * .95) - 1], max: values.at(-1) };
  }
  return { metric: 'event-to-second-rAF; not paint or transition completion', time: new Date().toISOString(), result };
}
function stop() {
  stopped = true;
  for (const [name, run] of handlers) document.removeEventListener(name, run, true);
  for (const id of frames) cancelAnimationFrame(id);
  frames.clear();
}
globalThis.__wiseInteractionProbe?.stop();
globalThis.__wiseInteractionProbe = { report, stop, reset: () => { samples.length = 0; }, samples };
console.info('Wise local interaction probe ready; __wiseInteractionProbe.report()');
