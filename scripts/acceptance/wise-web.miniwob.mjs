// Scripted browser-action benchmark, not an autonomous agent score.
// Use an isolated running Wise workspace. Point MINIWOB_HTML at miniwob/html
// in Farama-Foundation/miniwob-plusplus (63ef788082fc5f51bd8f134ff8135831f6621457).
// MINIWOB_HTML=... bun scripts/acceptance/wise-web.miniwob.mjs [--seeds=10] [--start-seed=0] [--instant] [task ...]
// Compare the five drag tasks with the same plans and six waypoints per drag:
//   --drag-only --instant --seeds=20
//   --drag-only --instant --seeds=20 --playwright (optional playwright-core, Chrome)
// Use --records-only --seeds=20 for the five local inbox/feed tasks.
// Add --wait-records to --records-only to test a scoped wait immediately
// followed by a click in the very same region, including ambiguous records.
// Add --split-wait --stream to test the same plan across two CLI requests.
// Add --stream to send the same action plans over one persistent Wise CLI.
// On macOS add --native-clicks to require verified AppKit delivery for every click.
// --focus-only requests focus without a mouse click for focus-text-2.
// Keep the original click plan as the default for historical comparisons.
// --idle-echo adds a stationary, buttons-up mouse sample during sortable drags.
// With --stream --observe, also read an interactive snapshot before every
// episode's actions. Record the full read + guarded action time separately.
// Caller latency includes command startup / transport but excludes page setup and scoring.
import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { web, webResult, webStream } from "./wise-web-cli.mjs";

assert.ok(process.env.MINIWOB_HTML, "Set MINIWOB_HTML to the upstream miniwob/html directory");
const root = realpathSync(process.env.MINIWOB_HTML);
const seeds = Number(process.argv.find((x) => x.startsWith("--seeds="))?.slice(8) ?? 10);
const startSeed = Number(process.argv.find((x) => x.startsWith("--start-seed="))?.split("=")[1] ?? 0);
const instant = process.argv.includes("--instant");
assert.ok(Number.isSafeInteger(seeds) && seeds > 0 && seeds <= 1000);
assert.ok(startSeed >= 0 && Number.isSafeInteger(startSeed + seeds));
const click = (target) => ({ click: target, noWait: true });
const submit = click("role=button:Submit");
const quoted = (q) => q.match(/"(.+)"/)[1];
const text = ({ q }) => [{ fill: "#tt", value: quoted(q) }, submit];
const checked = ({ q }) => {
  const list = q.match(/^Select (.+) and click Submit/)[1];
  return [...(list === "nothing" ? [] : list.split(", ").map((s) => click("label=" + s))), submit];
};
const moveShape = ({ q }) => {
  const [, dir] = q.match(/ (left|right|up|down) then/);
  const [dx, dy] = { left: [-23, 0], right: [23, 0], up: [0, -23], down: [0, 23] }[dir];
  return [{ drag: "#area svg .black-shape, #area svg circle", mode: "pointer", dx, dy }, submit];
};
// --center-slots replays the original relative-coordinate benchmark.
const row = (i) => "#sortable li:nth-child(" + (i + 1) + ")";
const moveRow = (i, j, ys) => ({
  drag: row(i),
  mode: "pointer",
  ...(process.argv.includes("--center-slots")
    ? { dy: ys[j] - ys[i] }
    : { to: row(j), placement: j < i ? "before" : "after" }),
});
// Local, simulated inboxes and feeds only. Use the prompt's visible name
// rather than an internal record ID, order or position from the fixture.
function inbox({ q }) {
  const sender = q.match(/^Find the email by (.+?) and /)[1];
  const inside = (target) => ({ ...click(target), within: "css=.email-thread >> text=" + sender });
  if (q.includes("trash icon")) return [inside(".trash")];
  if (q.includes("star icon")) return [inside(".star")];
  const open = inside(".email-sender");
  // Newly mounted icons have no hit box until their CSS image has loaded.
  // Keep Wise's normal readiness check on the final, non-repeatable click.
  if (q.includes("reply to them")) {
    return [open, click(".email-reply"), { fill: "#reply-text", value: quoted(q) }, { click: "#send-reply" }];
  }
  const recipient = q.match(/forward that email to (.+)\.$/)[1];
  return [open, click(".email-forward"), { fill: ".forward-sender", value: recipient }, { click: "#send-forward" }];
}
const recordTasks = {
  "email-inbox-delete": inbox,
  "email-inbox-important": inbox,
  "email-inbox-reply": inbox,
  "email-inbox-forward": inbox,
  "social-media": ({ q }) => {
    const user = q.match(/For the user (.+?), click/)[1];
    const inside = (target) => ({ ...click(target), within: "css=.media >> text=" + user });
    const action = quoted(q);
    if (["Reply", "Retweet", "Like"].includes(action)) return [inside("." + action.toLowerCase())];
    return [inside(".more"), inside("text=" + action)];
  },
};
const tasks = process.argv.includes("--records-only") ? recordTasks : {
  "click-test-2": () => [click("role=button:ONE")],
  "click-button-sequence": () => [click("role=button:ONE"), click("role=button:TWO")],
  "click-button": ({ q }) => [{ ...click("role=button:" + quoted(q)), strict: false }],
  "click-checkboxes": checked,
  "click-option": checked,
  "click-tab": ({ q }) => [click('#area a[href="#tabs-' + q.match(/#(\d+)/)[1] + '"]')],
  "focus-text-2": ({ q }) => [{ ...click("#tt" + q.match(/the (\d)/)[1]), native: process.platform === "darwin" }],
  "enter-text": text,
  "enter-text-dynamic": text,
  "enter-date": ({ q }) => {
    const [, m, d, y] = q.match(/(\d+)\/(\d+)\/(\d+)/);
    return [{ fill: "#tt", value: [y, m, d].join("-") }, submit];
  },
  "enter-time": ({ q }) => {
    const [, h, m] = q.match(/(\d+):(\d+)/);
    const hour = /am|pm|上午|下午/i.test(q) ? (Number(h) % 12) + (/pm|下午/i.test(q) ? 12 : 0) : Number(h);
    return [{ fill: "#tt", value: String(hour).padStart(2, "0") + ":" + m }, submit];
  },
  "choose-list": ({ q }) => [
    { select: "select", value: q.match(/Select (.+) from the list/)[1], by: "label" },
    submit,
  ],
  "copy-paste": ({ copy }) => [{ paste: copy, target: "#answer-input" }, submit],
  "use-spinner": ({ q }) => {
    const n = Number(q.match(/-?\d+/)[0]);
    return [
      ...Array.from({ length: Math.abs(n) }, () => click(n > 0 ? ".ui-spinner-up" : ".ui-spinner-down")),
      submit,
    ];
  },
  "use-slider": ({ q, value }) => {
    const delta = Number(q.match(/-?\d+/)[0]) - Number(value);
    return [
      ...Array.from({ length: Math.abs(delta) }, () => ({
        press: delta > 0 ? "ArrowUp" : "ArrowDown",
        target: ".ui-slider-handle",
      })),
      submit,
    ];
  },
  "drag-circle": moveShape,
  "drag-single-shape": moveShape,
  "drag-box": () => [{ drag: "#draggableSmall", to: "#draggableLarge", mode: "pointer" }, submit],
  "drag-items": ({ q, rows, ys }) => {
    const i = rows.findIndex((s) => q.startsWith("Drag " + s + " "));
    assert.ok(i >= 0, q);
    const j = q.includes("to the top")
      ? 0
      : q.includes("to the bottom")
        ? rows.length - 1
        : q.includes("down by")
          ? i + 1
          : q.includes("up by")
            ? i - 1
            : Number(q.match(/to the (\d)/)[1]) - 1;
    return [moveRow(i, j, ys)];
  },
  "drag-sort-numbers": ({ rows, ys }) => {
    const order = rows.map(Number),
      steps = [];
    for (let i = 0; i < order.length - 1; i++) {
      const j = order.indexOf(Math.min(...order.slice(i)), i);
      if (j !== i) {
        steps.push(moveRow(j, i, ys));
        order.splice(i, 0, ...order.splice(j, 1));
      }
    }
    return [...steps, submit];
  },
};
const dragOnly = process.argv.includes("--drag-only");
assert.ok(!dragOnly || !process.argv.includes("--records-only"), "Choose one benchmark suite");
const playwright = process.argv.includes("--playwright");
const nativeClicks = process.argv.includes("--native-clicks");
const idleEcho = process.argv.includes("--idle-echo");
const focusOnly = process.argv.includes("--focus-only");
assert.ok(!nativeClicks || (!playwright && process.platform === "darwin"), "Native clicks require Wise on macOS");
const streaming = process.argv.includes("--stream");
const observe = process.argv.includes("--observe");
const waitRecords = process.argv.includes("--wait-records");
const splitWait = process.argv.includes("--split-wait");
assert.ok(!splitWait || (streaming && waitRecords), "Use --split-wait with --stream --wait-records");
assert.ok(!waitRecords || process.argv.includes("--records-only"), "Use --wait-records with --records-only");
assert.ok(!observe || streaming, "Use --observe with --stream");
assert.ok(!streaming || !playwright, "Use --stream only with Wise");
const selected = dragOnly
  ? Object.keys(tasks).filter((x) => x.startsWith("drag-"))
  : process.argv.slice(2).filter((x) => !x.startsWith("--"));
for (const name of selected) assert.ok(Object.hasOwn(tasks, name), name);
let browser, stream;
const startups = [];
async function startStream() {
  const start = performance.now();
  stream = webStream();
  await stream.call("tabs");
  startups.push(+(performance.now()-start).toFixed(2));
}
if (playwright) {
  assert.ok(
    dragOnly && instant && !process.argv.includes("--center-slots"),
    "Use --drag-only --instant with --playwright",
  );
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
  browser = await chromium.launch({ channel: "chrome", headless: true });
  console.log("Chrome", browser.version());
} else {
  const before = await web("tabs");
  assert.equal(before.tabs.length, 0, "Use an isolated Wise instance without open tabs");
}
async function openTask(url) {
  if (!browser) {
    const { label } = await web("open", url, "--snapshot");
    assert.ok(label);
    const run = (...args) => web(...args, "--tab", label);
    return {
      ready: () => run("wait", "body #sync-task-cover", "--timeout", "4000"),
      evaluate: async (expr) => (await run("eval", expr)).result,
      async inspect() {
        const snapshot = await stream.call("inspect", {tab:label});
        assert.ok(snapshot.pageToken && snapshot.label === label, "Missing page binding");
      },
      async execute(steps) {
        if (!streaming) return webResult("batch", JSON.stringify(steps), "--tab", label);
        if (!splitWait) return stream.call("batch", {tab:label, steps});
        await stream.send({id:"wait",action:"wait",args:{tab:label,...steps[0].wait}});
        const reply=await stream.receive();
        assert.equal(reply.id,"wait");
        if (!reply.ok) return {ok:false,steps:[{action:"wait",ok:false,
          error:reply.error.message,suggestions:reply.error.details?.suggestions}]};
        assert.match(reply.data.waitToken,/^\d+:[a-z0-9./]+:w[0-9a-f]{32}$/);
        // The stream must infer the binding from the actual first step.
        const batch=await stream.call("batch",{tab:label,steps:steps.slice(1)});
        return {ok:batch.ok,steps:[{action:"wait",ok:true,data:reply.data},...batch.steps]};
      },
      inspectChoice: ({ within, also }, user) =>
        run("find", user, "--tag", "span", "--within", within, "--also", also),
      close: () => run("close"),
    };
  }
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.goto(url);
  return {
    ready: () => page.locator("body #sync-task-cover").waitFor({ state: "attached" }),
    evaluate: (expr) => page.evaluate(expr),
    async execute(steps) {
      for (const step of steps) {
        if (step.click) {
          assert.equal(step.click, submit.click);
          await page.getByRole("button", { name: "Submit", exact: true }).click();
          continue;
        }
        const [a, b] = await Promise.all([
          page.locator(step.drag).boundingBox(),
          step.to && page.locator(step.to).boundingBox(),
        ]);
        assert.ok(a && (!step.to || b));
        const x = a.x + a.width / 2,
          y = a.y + a.height / 2;
        const v = step.placement === "before" ? 0.25 : step.placement === "after" ? 0.75 : 0.5;
        await page.mouse.move(x, y);
        await page.mouse.down();
        try {
          await page.mouse.move(b ? b.x + b.width / 2 : x + step.dx, b ? b.y + b.height * v : y + step.dy, {
            steps: 6,
          });
        } finally {
          await page.mouse.up();
        }
      }
      return { ok: true };
    },
    close: () => page.close(),
  };
}
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (!/^\/(miniwob|core|common)\/[\w./-]+$/.test(path)) return new Response(null, { status: 404 });
    try {
      const file = realpathSync(resolve(root, "." + path));
      if (file.startsWith(root + sep)) return new Response(Bun.file(file));
    } catch {}
    return new Response(null, { status: 404 });
  },
});
const times = [],
  observedTimes = [],
  wall = [],
  failures = [];
let total = 0, ambiguous = 0, verifiedChoices = 0, settledRecords = 0;
// Background and reduced-motion WebViews can choose instant delivery. Count
// actual gesture receipts independently of the requested mode.
const gestures = { smooth:0, instant:0 };
let verifiedNativeClicks = 0;
let focusReceipts = 0;
let verifiedPlacements = 0, idleSamples = 0;
try {
  for (const name of selected.length ? selected : Object.keys(tasks)) {
    const url = new URL("miniwob/" + name + ".html", server.url).href;
    const page = await openTask(url);
    let passed = 0;
    try {
      await page.ready();
      if (idleEcho && ["drag-items","drag-sort-numbers"].includes(name)) {
        await page.evaluate(`(() => {
          window.echoes = 0;
          let moved = 0;
          window.addEventListener("mousedown",()=>{ moved=0; },true);
          window.addEventListener("mousemove",e=>{
            if (!e.buttons || !e.target.closest("#sortable") || ++moved !== 3) return;
            const target=e.target;
            queueMicrotask(()=>{
              const idle=new MouseEvent("mousemove",{bubbles:true,cancelable:true,
                clientX:e.clientX,clientY:e.clientY,buttons:0});
              Object.defineProperty(idle,"which",{value:0});
              echoes++;
              target.dispatchEvent(idle);
            });
          },true);
          return true;
        })()`);
      }
      if (name === "social-media") {
        await page.evaluate(`(() => {
          window.recordEvents = [];
          for (const type of ['pointerdown','click']) document.addEventListener(type, e => {
            if (e.target.closest('.media')) recordEvents.push(type);
          }, true);
        })()`);
      }
      for (let seed = startSeed; seed < startSeed + seeds; seed++) {
        total++;
        // Same seed and episode entry points as upstream's Selenium runner.
        // Plans only read the prompt and rendered controls. Execute via the
        // selected driver and leave the task's timers and reward logic intact.
        const obs = await page.evaluate(`(() => {
          Math.seedrandom(${seed});core.startEpisodeReal();
          if (window.recordEvents) recordEvents.length = 0;
          return {q:document.querySelector('#query').innerText,
            rows:[...document.querySelectorAll('#sortable li')].map(e=>e.innerText.trim()),
            ys:[...document.querySelectorAll('#sortable li')].map(e=>e.getBoundingClientRect().top),
            copy:document.querySelector('textarea')?.value,value:document.querySelector('#val')?.innerText};
        })()`);
        const steps = tasks[name](obs);
        if (focusOnly && name === "focus-text-2") {
          steps[0] = { click:steps[0].click, noWait:true, focusOnly:true };
        } else if (nativeClicks) {
          for (const step of steps) if (step.click) step.native = true;
        }
        if (waitRecords) {
          const {click:target,within}=steps[0];
          assert.ok(target && within);
          steps.unshift({wait:{target,within,timeoutMs:1200}});
        }
        if (instant) for (const step of steps) if (step.drag) step.smooth = false;
        if (streaming && !stream) await startStream();
        const observeStart = performance.now();
        if (observe) await page.inspect();
        const start = performance.now();
        const res = await page.execute(steps);
        const elapsed = performance.now() - start;
        const observedElapsed = performance.now() - observeStart;
        if (!playwright && steps.some(step=>step.placement)) {
          const receipts = res.steps.filter(step=>step.action==="drag" && step.ok);
          if (res.ok) assert.equal(receipts.length,steps.filter(step=>step.placement).length);
          for (const step of receipts) {
            assert.equal(step.data.placementVerified,true,JSON.stringify(step));
            assert.equal(step.data.placement,steps[step.index].placement);
            verifiedPlacements++;
          }
        }
        if (focusOnly && name === "focus-text-2") {
          if (res.ok) {
            const data = res.steps[0].data;
            assert.ok(data.focusOnly && data.focusReceived && !data.native && !data.focused);
            focusReceipts++;
          }
        } else if (nativeClicks) {
          const clicks = res.steps.filter(step => step.action === "click" && step.ok);
          if (res.ok) assert.equal(clicks.length,steps.filter(step => step.click).length);
          for (const {data} of clicks) {
            assert.ok(data?.native && data.nativeVerified && !("nativeReceipt" in data), JSON.stringify(data));
            verifiedNativeClicks++;
          }
        }
        if (waitRecords) {
          const wait=res.steps?.[0];
          assert.equal(wait?.action,"wait");
          if (wait.ok) {
            assert.equal(wait.data.settled,true);
            settledRecords++;
          } else {
            assert.equal(res.steps.length,1,"a failed wait must prevent the click");
          }
        }
        for (const step of res.steps ?? []) {
          if (step.action === "drag" && typeof step.data?.smooth === "boolean") {
            gestures[step.data.smooth ? "smooth" : "instant"]++;
          }
        }
        if (streaming && !res.ok) {
          // A failed stream closes. Never replay a step; the next independent
          // episode may open a fresh client after the page is reset.
          await stream.close(1);
          stream = undefined;
        }
        const score = await page.evaluate("[WOB_DONE_GLOBAL,WOB_RAW_REWARD_GLOBAL,WOB_REWARD_GLOBAL]");
        const actualOrder = name === "drag-sort-numbers"
          ? await page.evaluate('Array.from(document.querySelectorAll("#sortable li div"),e=>Number(e.innerText))')
          : undefined;
        const sorted = !actualOrder || JSON.stringify(actualOrder) === JSON.stringify(obs.rows.map(Number).sort((a,b)=>a-b));
        const ok = score[0] === true && score[1] === 1 && res.ok === true && sorted;
        if (ok) {
          passed++;
          wall.push(elapsed);
          if (observe) observedTimes.push(observedElapsed);
          if (Number.isFinite(res.elapsedMs)) times.push(res.elapsedMs);
        } else {
          failures.push([name, seed]);
          // Record ambiguity independently of the driver; never turn a
          // blocked action into a passed MiniWoB episode.
          const evidence = name === "social-media"
            ? await page.evaluate(`(() => {
                const user = document.querySelector('#query .bold').innerText;
                const sameName = [...document.querySelectorAll('.media .username')].filter(el=>el.innerText===user);
                const cards = sameName.map(el=>{
                  const rect = el.getBoundingClientRect();
                  return {name:el.closest('.media').querySelector('.name').innerText,
                    x:Math.round(rect.left), y:Math.round(rect.top)};
                });
                return {sameName:sameName.length,cards,events:recordEvents};
              })()`)
            : name.startsWith("drag-") ? {
                gestures:res.steps?.filter(step=>step.action==="drag").map(step=>step.data),
                ...(actualOrder ? { original:obs.rows,actualOrder } : {}),
                rendered:await page.evaluate(`(() => {
                  const nodes=document.querySelectorAll('#draggableSmall,#draggableLarge,#area svg .black-shape,#area svg circle');
                  return {reason:WOB_REWARD_REASON,boxes:Array.from(nodes,el=>{
                    const {x,y,width,height}=el.getBoundingClientRect();
                    return {x,y,width,height,transform:el.getAttribute('transform')};
                  })};
                })()`),
              } : undefined;
          if (evidence?.sameName > 1 && page.inspectChoice) {
            ambiguous++;
            const user = obs.q.match(/For the user (.+?), click/)[1];
            const choices = res.steps?.find((s) => !s.ok)?.suggestions ?? [];
            // Compare screen positions as well as names. Different scoped
            // references alone are not proof of two distinct DOM elements.
            const cards = new Set();
            for (const choice of choices) {
              if (!choice.within || !choice.also) continue;
              const read = await page.inspectChoice(choice, user);
              const targets = read.matches.filter((m) => m.name === user);
              if (targets.length !== 1) continue;
              const { x, y } = targets[0].rect;
              const card = evidence.cards.find(c => c.x === x && c.y === y && c.name === choice.also);
              if (card) cards.add(card);
            }
            evidence.choices = choices;
            evidence.resolved = cards.size;
            evidence.events = await page.evaluate("recordEvents");
            if (!evidence.events.length && cards.size === evidence.sameName && choices.length === cards.size) {
              verifiedChoices++;
            }
          }
          console.log(
            "FAIL",
            name,
            seed,
            JSON.stringify({ score, error: res.steps?.find((s) => !s.ok)?.error, q: obs.q, evidence }),
          );
        }
      }
      if (idleEcho && ["drag-items","drag-sort-numbers"].includes(name)) idleSamples += await page.evaluate("echoes");
    } finally {
      await page.close();
    }
    console.log("TASK", name, passed + "/" + seeds);
  }
} finally {
  server.stop(true);
  await browser?.close();
  await stream?.close();
}
wall.sort((a, b) => a - b);
observedTimes.sort((a,b) => a-b);
times.sort((a, b) => a - b);
const percentile = (values, p) =>
  values.length ? +values[Math.ceil(values.length * p) - 1].toFixed(2) : undefined;
console.log(
  "RESULT",
  JSON.stringify({
    engine: playwright ? "Playwright" : "Wise",
    ...(streaming ? { transport:"stream", startupAndFirstTabsMs:startups } : {}),
    ...(observe ? {
      successfulInspectAndActionP50Ms: percentile(observedTimes, 0.5),
      successfulInspectAndActionP95Ms: percentile(observedTimes, 0.95),
    } : {}),
    startSeed,
    seeds,
    instant,
    total,
    passed: total - failures.length,
    failed: failures.length,
    ...(ambiguous ? { ambiguous, verifiedChoices } : {}),
    ...(waitRecords ? { settledRecords } : {}),
    ...(splitWait ? { splitWait } : {}),
    ...(gestures.smooth || gestures.instant ? { gestures } : {}),
    ...(nativeClicks ? { verifiedNativeClicks } : {}),
    ...(focusOnly ? { focusReceipts } : {}),
    ...(verifiedPlacements ? { verifiedPlacements } : {}),
    ...(idleEcho ? { idleSamples } : {}),
    successfulCallerP50Ms: percentile(wall, 0.5),
    successfulCallerP95Ms: percentile(wall, 0.95),
    successfulBatchP50Ms: percentile(times, 0.5),
    successfulBatchP95Ms: percentile(times, 0.95),
  }),
);
assert.equal(failures.length, 0);
