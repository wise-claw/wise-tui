/** 当前窗口共享一个时钟；各订阅保留独立截止时间，慢任务由调用方控制重入。 */
let serial = 0;
const jobs = new Map<number, { due: number; delay: number; callback: () => void; repeat: boolean }>();
let clock: ReturnType<typeof setTimeout> | undefined;
function arm() {
  if (clock !== undefined) clearTimeout(clock);
  clock = undefined;
  if (!jobs.size) return;
  const due = Math.min(...Array.from(jobs.values(), job => job.due));
  clock = setTimeout(fire, Math.max(0, due - Date.now()));
}
function fire() {
  clock = undefined;
  const now = Date.now();
  for (const [id, job] of [...jobs]) {
    if (job.due > now || !jobs.has(id)) continue;
    if (job.repeat) job.due = now + job.delay;
    else jobs.delete(id);
    try { job.callback(); } catch (error) { console.error("[unified-timer]", error); }
  }
  arm();
}
export function scheduleUnifiedTimer(callback: () => void, delay: number, repeat = false): number {
  const id = ++serial;
  const safeDelay = Math.max(1, delay);
  jobs.set(id, { callback, delay: safeDelay, due: Date.now() + safeDelay, repeat });
  arm();
  return id;
}
export function cancelUnifiedTimer(id: number) { jobs.delete(id); arm(); }
