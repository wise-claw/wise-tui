import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Suspense, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AuthorPaneCache } from "./AuthorPaneCache";
import { AuthorPanelNav } from "./AuthorPanelNav";
import type { AuthorPane } from "./AuthorPanelTabs";

const globals = globalThis as unknown as Record<string, unknown>;
const previous = new Map<string, unknown>();
let root: Root;
let container: HTMLDivElement;
let dom: Window;
let initializations: Partial<Record<AuthorPane, number>>;
let runningEffects: Set<AuthorPane>;

beforeEach(() => {
  dom = new Window({ url: "http://localhost/" });
  for (const key of ["window", "document", "HTMLElement", "Element", "ShadowRoot", "getComputedStyle"]) {
    previous.set(key, globals[key]);
    globals[key] = (dom as unknown as Record<string, unknown>)[key];
  }
  previous.set("IS_REACT_ACT_ENVIRONMENT", globals.IS_REACT_ACT_ENVIRONMENT);
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  initializations = {};
  runningEffects = new Set();
});

afterEach(async () => {
  await act(async () => root.unmount());
  await dom.happyDOM.close();
  for (const [key, value] of previous) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
  previous.clear();
});

function Pane({ pane }: { pane: AuthorPane }) {
  const [draft, setDraft] = useState(() => {
    initializations[pane] = (initializations[pane] ?? 0) + 1;
    return 0;
  });
  useEffect(() => {
    runningEffects.add(pane);
    return () => { runningEffects.delete(pane); };
  }, [pane]);
  return <button data-draft={pane} onClick={() => setDraft((value) => value + 1)}>{draft}</button>;
}

async function show(pane: AuthorPane, active = true, repository = "/repo") {
  await act(async () => root.render(
    <AuthorPaneCache key={repository} pane={pane} active={active} fallback="加载中">
      {(key) => <Pane pane={key} />}
    </AuthorPaneCache>,
  ));
}

function click(element: Element) {
  element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as MouseEvent);
}

describe("configuration pane lifecycle", () => {
  test("mounts only visited panes and restores draft, DOM and scroll on return", async () => {
    await show("agents");
    expect(initializations).toEqual({ agents: 1 });
    const scroll = container.querySelector<HTMLElement>('[data-author-pane="agents"]')!;
    scroll.scrollTop = 180;
    await act(async () => click(scroll.querySelector("button")!));
    await show("skills");
    expect(runningEffects).toEqual(new Set(["skills"]));
    expect(scroll.style.display).toBe("none");
    await show("agents");
    expect(container.querySelector('[data-author-pane="agents"]')).toBe(scroll);
    expect(scroll.scrollTop).toBe(180);
    expect(scroll.querySelector("button")!.textContent).toBe("1");
    expect(initializations.agents).toBe(1);
    expect(runningEffects).toEqual(new Set(["agents"]));
  });

  test("pauses effects when leaving configuration and resumes with state intact", async () => {
    await show("agents");
    await act(async () => click(container.querySelector("button")!));
    await show("agents", false);
    expect(runningEffects.size).toBe(0);
    await show("agents");
    expect(initializations.agents).toBe(1);
    expect(container.querySelector("button")!.textContent).toBe("1");
    expect(runningEffects).toEqual(new Set(["agents"]));
  });

  test("bounds retained pages and evicts the least recently visited page", async () => {
    for (const pane of ["agents", "skills", "mcp", "workflows", "agents", "defaults"] as const) {
      await show(pane);
    }
    expect(container.querySelectorAll("[data-author-pane]")).toHaveLength(4);
    expect(container.querySelector('[data-author-pane="skills"]')).toBeNull();
    expect(initializations.agents).toBe(1);
    await show("skills");
    expect(initializations.skills).toBe(2);
    expect(runningEffects).toEqual(new Set(["skills"]));
  });

  test("resets retained repository content when the repository changes", async () => {
    await show("agents");
    await act(async () => click(container.querySelector("button")!));
    await show("skills");
    await show("agents", true, "/other-repo");
    expect(container.querySelectorAll("[data-author-pane]")).toHaveLength(1);
    expect(container.querySelector("button")!.textContent).toBe("0");
    expect(initializations.agents).toBe(2);
  });
});

test("navigation responds while a target suspends and the latest click wins", async () => {
  let release!: () => void;
  let blocked = true;
  const loading = new Promise<void>((resolve) => { release = resolve; });
  function Content({ pane }: { pane: AuthorPane }) {
    if (pane === "skills" && blocked) throw loading;
    return <section data-visible-pane={pane} />;
  }
  function Harness() {
    const [pane, setPane] = useState<AuthorPane>("agents");
    return <>
      <AuthorPanelNav pane={pane} onPaneChange={setPane} onBack={() => {}} />
      <Suspense fallback="加载中"><Content pane={pane} /></Suspense>
    </>;
  }
  await act(async () => root.render(<Harness />));
  const navItem = (label: string) => Array.from(container.querySelectorAll("nav button"))
    .find((button) => button.textContent === label)!;
  await act(async () => click(navItem("技能")));
  expect(navItem("技能").getAttribute("aria-current")).toBe("page");
  expect(container.querySelector("section")!.getAttribute("data-visible-pane")).toBe("agents");
  await act(async () => click(navItem("工作流")));
  expect(navItem("工作流").getAttribute("aria-current")).toBe("page");
  expect(container.querySelector("section")!.getAttribute("data-visible-pane")).toBe("workflows");
  await act(async () => { blocked = false; release(); });
  expect(container.querySelector("section")!.getAttribute("data-visible-pane")).toBe("workflows");
});
