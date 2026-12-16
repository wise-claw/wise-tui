/** 当前窗口共享一个时钟；各订阅保留独立截止时间，慢任务由调用方控制重入。 */
let serial = 0;
const jobs = new Map<number, { due: number; delay: number; callback: () => void; repeat: boolean }>();
let clock: ReturnType<typeof setTimeout> | undefined;
let clockDue = Infinity;
let firing = false;

function arm(due: number) {
  if (due === clockDue) return;
  if (clock !== undefined) clearTimeout(clock);
  clockDue = due;
  clock = due === Infinity ? undefined : setTimeout(fire, Math.max(0, due - Date.now()));
}

function armNext() {
  let due = Infinity;
  for (const job of jobs.values()) due = Math.min(due, job.due);
  arm(due);
}

function fire() {
  clock = undefined;
  clockDue = Infinity;
  const now = Date.now();
  const lastId = serial;
  firing = true;
  try {
    // Map 按插入顺序遍历，回调内取消后续任务立即生效，新任务留到下一拍。
    for (const [id, job] of jobs) {
      if (id > lastId) break;
      if (job.due > now) continue;
      if (job.repeat) job.due = now + job.delay;
      else jobs.delete(id);
      try { job.callback(); } catch (error) { console.error("[unified-timer]", error); }
    }
  } finally {
    firing = false;
    armNext();
  }
}

export function scheduleUnifiedTimer(callback: () => void, delay: number, repeat = false): number {
  const id = ++serial;
  const safeDelay = Math.max(1, delay);
  const due = Date.now() + safeDelay;
  jobs.set(id, { callback, delay: safeDelay, due, repeat });
  if (!firing && due < clockDue) arm(due);
  return id;
}

export function cancelUnifiedTimer(id: number) {
  const job = jobs.get(id);
  if (!job) return;
  jobs.delete(id);
  if (!firing && job.due === clockDue) armNext();
}
