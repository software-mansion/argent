import { afterEach, beforeEach, describe, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import type { Registry } from "@argent/registry";
import type { DescribeTreeData } from "../../src/tools/describe/contract";
import { ArtifactStore } from "../../src/artifacts";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow, type FlowSelector } from "../../src/tools/flows/flow-utils";
import {
  __resetUiOrientationForTests,
  setUiOrientationSourceProvider,
} from "../../src/utils/ios-ui-orientation";

// More steps on a tree the source cut at a size limit, through the REAL runner
// and the real Android tree adapter: the only seams are the services. Each
// case checks the status and the exact warning or reason the report gives.

// An iOS simulator has no fake service here, so its tree comes from this mock.
// Every other platform reads through the real source.
const IOS_TREE: DescribeTreeData = {
  tree: {
    role: "AXWindow",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [
      {
        role: "AXButton",
        label: "Go",
        frame: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
        children: [],
      },
    ],
  },
  source: "native-devtools",
};
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/flows/flow-tree")>();
  return {
    ...actual,
    fetchFlowTree: vi.fn((...args: Parameters<typeof actual.fetchFlowTree>) =>
      args[1].platform === "ios" ? Promise.resolve(IOS_TREE) : actual.fetchFlowTree(...args)
    ),
  };
});

const CUT = "The UI tree was cut at a size limit";
const absence = (sel: string) =>
  `${CUT}, and no element shown before the cut matched ${sel}. An element past the cut is not in ` +
  "the tree, so this result does not prove that the element is absent.";
const part = (sel: string, text: string) =>
  `${CUT}, and ${sel} matched only a part of the text "${text}". An exact match can be past ` +
  "the cut. Use the full text or the id.";
const container = (sel: string) =>
  `${CUT}, so the text of ${sel} holds only the elements before the cut.`;
const cutMiss = (missed: string) =>
  `${missed}: the UI tree was cut at a size limit, and an element past the cut is not in the ` +
  "tree. Reduce what the screen shows before this step (for example, close a long list or web page).";

type Step = Parameters<typeof serializeFlow>[0]["steps"][number];

interface Sim {
  registry: Registry;
  tools: string[];
}

function registryFor(service: unknown, screenshot: () => unknown = () => ({ ok: true })): Sim {
  const sim: Sim = { tools: [], registry: undefined as unknown as Registry };
  sim.registry = {
    resolveService: async () => service,
    invokeTool: async (id: string) => {
      if (id === "list-devices") return { devices: [] };
      if (id === "screenshot") return screenshot();
      sim.tools.push(id);
      return { ok: true };
    },
    getTool: () => ({ inputSchema: { properties: { udid: {} } } }),
  } as unknown as Registry;
  return sim;
}

interface RunOptions {
  /** Other files beside the flow, by name. */
  files?: Record<string, string>;
  params?: Record<string, unknown>;
  ctx?: Record<string, unknown>;
}

async function runYaml(
  sim: Sim,
  deviceId: string,
  yaml: string,
  opts: RunOptions = {}
): Promise<FlowRunResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-cut-paths-"));
  try {
    const dir = path.join(root, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "flow.yaml"), yaml, "utf8");
    for (const [name, body] of Object.entries(opts.files ?? {})) {
      await fs.writeFile(path.join(dir, name), body, "utf8");
    }
    const r = await createRunFlowTool(sim.registry).execute(
      {},
      { name: "flow", project_root: root, device: deviceId, ...opts.params },
      (opts.ctx ?? {}) as never
    );
    if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
    return r;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const run = (sim: Sim, deviceId: string, steps: Step[], opts?: RunOptions) =>
  runYaml(sim, deviceId, serializeFlow({ executionPrerequisite: "", steps }), opts);

// --- Android: the helper's dump, flagged `truncated` when it hit its limit ---

const APP = "com.example.app";
const button = (text: string, top: number) =>
  `<node class="android.widget.Button" text="${text}" clickable="true" package="${APP}" ` +
  `bounds="[100,${top}][900,${top + 100}]" />`;
const textView = (text: string, top: number) =>
  `<node class="android.widget.TextView" text="${text}" package="${APP}" bounds="[100,${top}][900,${top + 60}]" />`;
const appWindow = (children: string[], bounds = "[0,0][1080,1920]") =>
  `<node class="android.widget.FrameLayout" package="${APP}" window-type="1" bounds="${bounds}">${children.join("")}</node>`;
const hierarchy = (windows: string[]) =>
  `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${windows.join("")}</hierarchy>`;

function android(windows: string[], truncated: boolean, screenshot?: () => unknown): Sim {
  return registryFor(
    {
      getHierarchy: async () => ({ xml: hierarchy(windows), truncated }),
      getScreenSize: async () => ({ width: 1080, height: 1920 }),
    },
    screenshot
  );
}

// No exact "Log in" on it: a `text: Log in` selector matches only a part of
// "Log in with Google".
const LOGIN_SCREEN = [appWindow([button("Log in with Google", 200), button("Dismiss", 400)])];

/** Runs `steps` on the cut and the uncut sim, and checks the statuses agree. */
async function both(
  make: (cut: boolean) => Sim,
  deviceId: (cut: boolean) => string,
  steps: Step[],
  expect: (typeof import("vitest"))["expect"],
  opts?: (cut: boolean) => RunOptions
): Promise<{ cut: FlowRunResult; whole: FlowRunResult; cutSim: Sim }> {
  const cutSim = make(true);
  const [cut, whole] = await Promise.all([
    run(cutSim, deviceId(true), steps, opts?.(true)),
    run(make(false), deviceId(false), steps, opts?.(false)),
  ]);
  expect(cut.steps.map((s) => s.status)).toEqual(whole.steps.map((s) => s.status));
  expect(cut.ok).toBe(whole.ok);
  for (const s of whole.steps) expect(s.warning).toBeUndefined();
  return { cut, whole, cutSim };
}

const LOG_IN: FlowSelector = { text: "Log in" };
const LOG_IN_PART = part('text="Log in"', "Log in with Google");

describe.concurrent("an action on a part match in a cut Android tree", () => {
  const sims = (screen: string[]) => (cut: boolean) => android(screen, cut);
  const serial = (n: number) => (cut: boolean) => `emulator-${5800 + n * 2 + (cut ? 0 : 1)}`;

  it.for([
    ["gesture-swipe", 0, { kind: "swipe", from: { selector: LOG_IN }, direction: "up" }],
    ["gesture-pinch", 1, { kind: "pinch", selector: LOG_IN, scale: 2 }],
    ["gesture-rotate", 2, { kind: "rotate", selector: LOG_IN, by: 90 }],
    ["keyboard", 3, { kind: "type", into: LOG_IN, text: "hi", submit: false }],
  ] satisfies Array<[string, number, Step]>)(
    "carries the part warning on the step that sends %s",
    { timeout: 30_000 },
    async ([tool, n, step], { expect }) => {
      const { cut, cutSim } = await both(sims(LOGIN_SCREEN), serial(n), [step], expect);
      expect(cut.steps[0]).toMatchObject({ status: "pass", warning: LOG_IN_PART });
      expect(cutSim.tools).toContain(tool);
    }
  );

  it(
    "carries the part warning on a scroll-to target already in view",
    { timeout: 30_000 },
    async ({ expect }) => {
      const { cut } = await both(
        sims(LOGIN_SCREEN),
        serial(4),
        [{ kind: "scroll-to", target: LOG_IN, direction: "down" }],
        expect
      );
      expect(cut.steps[0]).toMatchObject({ status: "pass", warning: LOG_IN_PART });
    }
  );

  it(
    "carries the part warning on a snapshot cropped on it",
    { timeout: 30_000 },
    async ({ expect }) => {
      const shots = await fs.mkdtemp(path.join(os.tmpdir(), "flow-cut-paths-shot-"));
      try {
        const png = new PNG({ width: 108, height: 192 });
        png.data.fill(0xff);
        const shot = path.join(shots, "shot.png");
        await fs.writeFile(shot, PNG.sync.write(png));
        const capture = () => ({ image: { hostPath: shot, kind: "screenshot" } });
        const { cut } = await both(
          (isCut) => android(LOGIN_SCREEN, isCut, capture),
          serial(5),
          [{ kind: "snapshot", name: "login", cropOn: LOG_IN }],
          expect,
          // The baseline goes into the run's temp project root.
          () => ({ params: { updateBaselines: true }, ctx: { artifacts: new ArtifactStore() } })
        );
        expect(cut.steps[0]).toMatchObject({ status: "pass", warning: LOG_IN_PART });
      } finally {
        await fs.rm(shots, { recursive: true, force: true });
      }
    }
  );

  it(
    "names the cut when the element a snapshot is cropped on is missing",
    { timeout: 30_000 },
    async ({ expect }) => {
      const { cut, whole } = await both(
        (isCut) => android(LOGIN_SCREEN, isCut),
        serial(6),
        [{ kind: "snapshot", name: "checkout", cropOn: { text: "Checkout" } }],
        expect,
        () => ({ params: { updateBaselines: true }, ctx: { artifacts: new ArtifactStore() } })
      );
      const missed = 'no visible element matched selector text="Checkout"';
      expect(cut.steps[0]).toMatchObject({ status: "fail", reason: cutMiss(missed) });
      expect(whole.steps[0].reason).toBe(
        `${missed} — if it is off-screen, add a scroll-to step before this one`
      );
    }
  );
});

describe.concurrent("a scroll-to container miss on a cut Android tree", () => {
  const sims = (screen: string[]) => (cut: boolean) => android(screen, cut);
  const serial = (n: number) => (cut: boolean) => `emulator-${5820 + n * 2 + (cut ? 0 : 1)}`;
  const step: Step = {
    kind: "scroll-to",
    target: { text: "Order 9" },
    direction: "down",
    within: { text: "Orders" },
  };
  const missed = 'scroll container text="Orders" is not visible';

  it("names the cut", { timeout: 30_000 }, async ({ expect }) => {
    const { cut, whole } = await both(sims(LOGIN_SCREEN), serial(0), [step], expect);
    expect(whole.steps[0].reason).toBe(missed);
    expect(cut.steps[0]).toMatchObject({ status: "fail", reason: cutMiss(missed) });
  });

  it("names the dialog on top, not the cut", { timeout: 30_000 }, async ({ expect }) => {
    // Android leaves the app's window out of the tree while its dialog is on top.
    const screen = [appWindow([button("OK", 1100)], "[28,986][1052,1478]")];
    const { cut } = await both(sims(screen), serial(1), [step], expect);
    expect(cut.steps[0]).toMatchObject({
      status: "fail",
      reason:
        `${missed}: a dialog is on top of the app, and Android leaves the elements below it ` +
        "out of the tree. Dismiss it first, or add an await step for it to close.",
    });
  });
});

describe.concurrent("a condition on a cut Android tree", () => {
  const sims = (screen: string[]) => (cut: boolean) => android(screen, cut);
  const serial = (n: number) => (cut: boolean) => `emulator-${5840 + n * 2 + (cut ? 0 : 1)}`;

  it(
    "gives no container warning to a text check that passes on the element's own text",
    { timeout: 30_000 },
    async ({ expect }) => {
      // A row with its own text that also hoists its child's.
      const total =
        `<node class="android.widget.LinearLayout" resource-id="${APP}:id/total" text="Total" ` +
        `package="${APP}" bounds="[0,1300][1080,1500]">${textView("42", 1400)}</node>`;
      const screen = [appWindow([button("Dismiss", 400), total])];
      const text = (expectedText: string): Step => ({
        kind: "assert",
        condition: "text",
        selector: { identifier: "total" },
        expectedText,
        textMatch: "equals",
      });
      const { cut } = await both(
        sims(screen),
        serial(0),
        [text("Total"), text("Total 42")],
        expect
      );
      expect(cut.steps.map((s) => `${s.status}:${s.warning ?? ""}`)).toEqual([
        "pass:",
        `pass:${container('id="total"')}`,
      ]);
    }
  );

  it(
    "passes a when: hidden guard with no match, and warns on its marker",
    { timeout: 30_000 },
    async ({ expect }) => {
      const { cut } = await both(
        sims(LOGIN_SCREEN),
        serial(1),
        [
          {
            kind: "when",
            condition: {
              kind: "ui",
              condition: "hidden",
              selector: { text: "Payment failed" },
            },
            steps: [{ kind: "tap", selector: { text: "Dismiss" } }],
          },
        ],
        expect
      );
      expect(cut.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["when:pass", "tap:pass"]);
      expect(cut.steps[0].warning).toBe(absence('text="Payment failed"'));
      expect(cut.steps[1].warning).toBeUndefined();
    }
  );
});

describe("a miss after a read that failed", () => {
  it("names the cut of the tree it was judged on", { timeout: 60_000 }, async ({ expect }) => {
    // Each settle reads a cut tree, then a read that fails after the settle
    // window. The settle hands back the cut tree, and the miss is judged on it.
    let reads = 0;
    const sim = registryFor({
      getHierarchy: async () => {
        reads += 1;
        if (reads % 2 === 1) return { xml: hierarchy(LOGIN_SCREEN), truncated: true };
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        throw new Error("the helper stopped answering");
      },
      getScreenSize: async () => ({ width: 1080, height: 1920 }),
    });
    const r = await run(sim, "emulator-5860", [{ kind: "tap", selector: { text: "Checkout" } }]);
    expect(reads % 2).toBe(0);
    expect(r.steps[0]).toMatchObject({
      status: "fail",
      reason: cutMiss('no visible element matched selector text="Checkout"'),
    });
  });
});

// A version 1 fragment run from a version 2 e2e test on an iOS simulator: its
// raw points carry a note when the UI orientation cannot be read.
describe("a version 1 fragment's step with a note on an iOS simulator", () => {
  const SIM = "00000000-0000-0000-0000-0000000000c7";
  const NOTE =
    "The interface orientation could not be read (the accessibility service could not be " +
    "asked (down)), so this step's points were sent in the screen's portrait-native space. " +
    "If the UI is landscape or upside down, that is not the upright space screenshots and " +
    "describe frames normally use.";
  const ROOT = "version: 2\nsteps:\n  - run: fragment.yaml\n";
  const FRAGMENT = "steps:\n  - tap: { x: 0.9, y: 0.2 }\n";
  let onRead: () => void = () => {};

  beforeEach(() => {
    __resetUiOrientationForTests();
    onRead = () => {};
    setUiOrientationSourceProvider(async () => ({
      orientation: async () => {
        onRead();
        throw new Error("down");
      },
    }));
  });

  afterEach(() => {
    setUiOrientationSourceProvider(undefined);
  });

  it(
    "keeps the note when the run is aborted in the step",
    { timeout: 30_000 },
    async ({ expect }) => {
      const controller = new AbortController();
      onRead = () => controller.abort();
      const sim = registryFor({});
      const r = await runYaml(sim, SIM, ROOT, {
        files: { "fragment.yaml": FRAGMENT },
        ctx: { signal: controller.signal },
      });
      const tap = r.steps.find((s) => s.kind === "tap");
      expect(tap).toMatchObject({ status: "skip", reason: "run aborted", warning: NOTE });
      expect(sim.tools).not.toContain("gesture-tap");
    }
  );

  it("keeps the note when the tap throws", { timeout: 30_000 }, async ({ expect }) => {
    const sim = registryFor({});
    const invoke = sim.registry.invokeTool.bind(sim.registry);
    sim.registry.invokeTool = (async (id: string, ...rest: unknown[]) => {
      if (id === "gesture-tap") throw new Error("the simulator server is gone");
      return (invoke as (...a: unknown[]) => unknown)(id, ...rest);
    }) as Registry["invokeTool"];
    const r = await runYaml(sim, SIM, ROOT, { files: { "fragment.yaml": FRAGMENT } });
    const tap = r.steps.find((s) => s.kind === "tap");
    expect(tap).toMatchObject({
      status: "error",
      reason: "the simulator server is gone",
      warning: NOTE,
    });
  });
});
