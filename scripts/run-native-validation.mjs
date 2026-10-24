// Opt-in isolated development WebView only. Import in its console, then call run().
// Uses real session actions and real rendered controls. Scripted DOM operations
// do not measure OS input queue latency or prove physical IME candidate behavior.
import { writeProjectRelativeFile, readProjectRelativeFile } from '../src/services/projectRelativeFiles.ts';
export const frame = (timeoutMs = 2000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    cancelAnimationFrame(raf);
    reject(Error(`No animation frame within ${timeoutMs}ms; check native window visibility and macOS lock state`));
  }, timeoutMs);
  const raf = requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const visible = (el) => el && el.getClientRects().length && !el.closest('.ant-dropdown-hidden');
const editor = () => document.querySelector('[data-wise-composer-root] [contenteditable="true"]');
const body = () => document.querySelector('.app-claude-messages');
const activeId = () => document.querySelector('[data-wise-composer-root]')?.getAttribute('data-session-id');
async function until(check, timeout = 5000) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > timeout) throw Error('Rendered readiness timeout');
    await frame();
  }
  await frame();
}
function summary(samples) {
  const result = {};
  for (const kind of new Set(samples.map((s) => s.kind))) {
    const group = samples.filter((s) => s.kind === kind);
    const values = group.filter((s) => s.ok).map((s) => s.ms).sort((a, b) => a - b);
    result[kind] = { count: group.length, failures: group.filter((s) => !s.ok).length,
      p50: values[Math.ceil(values.length * .5) - 1] ?? null,
      p95: values[Math.ceil(values.length * .95) - 1] ?? null, max: values.at(-1) ?? null };
  }
  return result;
}
export async function run({ repositoryPaths, model = 'gpt-6-luna', rounds = 3, steps = 50, existingFixtures } = {}) {
  const api = window.__wiseSessionPerformance;
  if (!api || !repositoryPaths?.length || repositoryPaths.some((path) => !path.includes('/wise-30-session-'))) {
    throw Error('Requires explicit isolated Wise development fixture');
  }
  if (window.__wiseNativeValidationRunning) throw Error('Validation already running');
  window.__wiseNativeValidationRunning = true;
  const samples = [];
  const fixtures = [];
  const output = repositoryPaths[0];
  const report = { startedAt: new Date().toISOString(), metric: 'scripted real control action to matching DOM readiness plus next rAF',
    limitations: ['No OS input queue measurement', 'Synthetic editing does not prove physical IME behavior'], fixtures, samples };
  const save = (phase) => writeProjectRelativeFile(output, 'validation-progress.json', JSON.stringify({ phase, report: { ...report, summary: summary(samples) } }, null, 2));
  async function measure(kind, action, ready) {
    const start = performance.now();
    try {
      action();
      await until(ready);
      samples.push({ kind, ms: performance.now() - start, ok: true });
    } catch (error) {
      samples.push({ kind, ms: performance.now() - start, ok: false, error: String(error) });
      throw error;
    }
  }
  function repoRow(path) {
    const name = path.split('/').at(-1);
    return [...document.querySelectorAll('.app-repository-item--repo')].find((row) => row.querySelector('.app-repository-name')?.textContent === name);
  }
  async function selectRepo(path) {
    const row = repoRow(path);
    if (!row) throw Error('Missing repository control');
    await measure('repository-ready', () => row.click(), () =>
      row.classList.contains('app-repository-item--repo-active') && Boolean(editor()) &&
      api.snapshot().find((s) => s.id === activeId())?.repositoryPath === path);
  }
  async function expandRows() {
    for (let i = 0; i < 15; i++) {
      const buttons = [...document.querySelectorAll('.app-workspace-session-tree__more')];
      if (!buttons.length) return;
      for (const button of buttons) button.click();
      await frame();
    }
  }
  async function selectSession(fixture) {
    const row = [...document.querySelectorAll('.app-workspace-session-tree__row')].find((row) =>
      row.querySelector('.app-workspace-session-tree__title')?.textContent?.startsWith(fixture.label));
    if (!row) throw Error('Missing target session row');
    await measure('session-ready', () => row.click(), () => activeId() === fixture.id &&
      row.classList.contains('app-workspace-session-tree__row--active') && Boolean(editor()) &&
      body()?.textContent?.includes(fixture.label));
  }
  async function choose(prefix, text) {
    let trigger;
    await until(() => {
      trigger = document.querySelector(`[aria-label^="${prefix}"]`);
      return trigger && !trigger.disabled;
    });
    trigger.click();
    let item;
    await until(() => {
      item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => visible(el) && el.textContent.trim().startsWith(text));
      return item;
    });
    await measure(prefix === '当前模型：' ? 'model-ready' : 'engine-ready', () => item.click(), () =>
      [...document.querySelectorAll(`[aria-label^="${prefix}"]`)].some((el) => el.getAttribute('aria-label')?.includes(text)));
  }
  try {
    await save('starting');
    const worker = `import pathlib, time
stop = pathlib.Path("PERF_STOP")
for i in range(3600):
    if stop.exists() and stop.read_text().strip() == "stop":
        break
    print("PERF_TICK", i, flush=True)
    time.sleep(0.25)
`;
    for (const path of repositoryPaths) {
      await writeProjectRelativeFile(path, 'perf_worker.py', worker);
      await writeProjectRelativeFile(path, 'PERF_STOP', '');
    }
    // Empty marker means keep running; writing "stop" ends tasks naturally.
    const runTag = Date.now().toString(36);
    for (let i = 0; i < 30; i++) {
      const previous = existingFixtures?.[i];
      const path = previous?.repositoryPath ?? repositoryPaths[i % repositoryPaths.length];
      if (!repositoryPaths.includes(path)) throw Error('Fixture repository mismatch');
      const label = previous?.label ?? `并发验收 ${runTag} ${String(i + 1).padStart(2, '0')}`;
      if (previous && !api.snapshot().some((session) => session.id === previous.id)) throw Error('Missing reusable fixture');
      const id = previous?.id ?? await api.createSession(path, path.split('/').at(-1), { skipActivate: true, initialExecutionEngine: 'codex', initialModel: model });
      const prompt = `${label}。运行本目录已由宿主准备的本地测试脚本：python3 -u perf_worker.py。只执行这个命令，不读取其他资料、不修改文件。测试已获授权，宿主将在采样后通过 PERF_STOP 标记结束脚本；等待自然结束后仅回复“验收结束”。`;
      const accepted = api.executeSession(id, prompt);
      fixtures.push({ id, label, repositoryPath: path, accepted, prompt, retries: 0, dispatchedAt: performance.now() });
      if (!accepted) throw Error('Execution not accepted');
      // Starts are paced; active turns are never limited or evicted.
      await pause(1000);
    }
    const deadline = performance.now() + 150000;
    while (true) {
      const sessions = api.snapshot();
      const hasRunningTool = (session) => session?.messages.some((m) =>
        m.parts?.some((part) => part.type === 'tool_use' && part.status === 'running'));
      const runningTools = fixtures.filter((f) => hasRunningTool(sessions.find((s) => s.id === f.id))).length;
      // Models may decline a long synthetic task. Retry only a settled idle turn,
      // never an active host; keep every retry in the report rather than counting refusal as success.
      for (const fixture of fixtures) {
        const session = sessions.find((s) => s.id === fixture.id);
        if (session?.status === 'idle' && !hasRunningTool(session) && fixture.retries < 2 &&
            performance.now() - fixture.dispatchedAt > 15000) {
          fixture.retries++;
          fixture.dispatchedAt = performance.now();
          fixture.retryAccepted = api.executeSession(fixture.id, fixture.prompt);
        }
      }
      report.runningToolCount = runningTools;
      if (runningTools === 30) break;
      if (performance.now() > deadline) throw Error(`Only ${runningTools}/30 real tools started`);
      if (!report.lastProgressAt || performance.now() - report.lastProgressAt > 5000) {
        report.lastProgressAt = performance.now();
        await save('waiting-for-tools');
      }
      await pause(500);
    }
    await save('waiting-for-memory');
    const memoryDeadline = performance.now() + 90000;
    while (true) {
      try { if ((await readProjectRelativeFile(output, 'memory-ready')).trim() === 'ready') break; } catch {}
      if (performance.now() > memoryDeadline) throw Error('Memory fixture not ready');
      await pause(500);
    }
    await expandRows();
    for (let round = 0; round < rounds; round++) {
      for (let i = 0; i < steps; i++) {
        const fixture = fixtures[(round * steps + i) % fixtures.length];
        await selectRepo(fixture.repositoryPath);
        await expandRows();
        await selectSession(fixture);
      }
      const path = repositoryPaths.at(-1);
      await selectRepo(path);
      const control = await api.createSession(path, path.split('/').at(-1), { initialExecutionEngine: 'codex', initialModel: 'gpt-6.1-sol', immediateActivate: true });
      await until(() => activeId() === control && Boolean(editor()));
      const el = editor();
      el.focus();
      const selection = window.getSelection();
      selection.selectAllChildren(el);
      document.execCommand('delete');
      await frame();
      for (let i = 0; i < steps; i++) {
        const expected = 'a'.repeat(i + 1);
        await measure('input-ready', () => {
          if (!document.execCommand('insertText', false, 'a')) throw Error('Native WebView edit rejected');
        }, () => editor()?.textContent === expected);
      }
      for (let i = 0; i < steps; i++) await choose('当前模型：', i % 2 ? 'GPT-6.1-Sol' : 'GPT-6-Sol');
      for (let i = 0; i < steps; i++) await choose('执行引擎：', i % 2 ? 'Codex' : 'Claude Code');
      report.completedRounds = round + 1;
      report.runningDuringRound = fixtures.filter((f) => api.snapshot().find((s) => s.id === f.id)?.status === 'running').length;
      if (report.runningDuringRound !== 30) {
        report.inactiveFixtures = fixtures.flatMap((f) => {
          const session = api.snapshot().find((s) => s.id === f.id);
          return session?.status === 'running' ? [] : [{ id: f.id, status: session?.status,
            lastMessages: session?.messages.slice(-2) }];
        });
        throw Error('Lost active fixture turn during interaction run');
      }
      await save('round-complete');
    }
    report.finishedAt = new Date().toISOString();
    const budgets = { 'repository-ready': 150, 'session-ready': 150, 'input-ready': 50, 'model-ready': 100, 'engine-ready': 100 };
    const metrics = summary(samples);
    report.performanceBudgetsMs = budgets;
    report.performanceBudgetPassed = Object.entries(budgets).every(([kind, budget]) =>
      metrics[kind]?.count >= rounds * steps && metrics[kind].failures === 0 && metrics[kind].p95 <= budget);
    await save(report.performanceBudgetPassed ? 'passed' : 'performance-budget-failed');
    return { ...report, summary: summary(samples) };
  } catch (error) {
    report.error = String(error);
    await save('failed');
    throw error;
  } finally {
    for (const path of repositoryPaths) await writeProjectRelativeFile(path, 'PERF_STOP', 'stop').catch(() => {});
    window.__wiseNativeValidationRunning = false;
  }
}
