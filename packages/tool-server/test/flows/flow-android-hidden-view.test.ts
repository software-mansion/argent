import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

// Issue #2216 through the real runner and the real Android adapter: the helper
// writes `visible-to-user="false"` on a button at alpha 0.
useAutoAdvancingClock();

type Step = Parameters<typeof serializeFlow>[0]["steps"][number];

const JOIN_HIDDEN = `<node class="android.widget.Button" content-desc="Join" clickable="true" bounds="[42,1626][1038,1727]" visible-to-user="false" />`;
const JOIN_SHOWN = `<node class="android.widget.Button" content-desc="Join" clickable="true" bounds="[42,400][1038,500]" />`;

const taps: Record<string, unknown>[] = [];

async function run(nodes: string[], steps: Step[], truncated = false): Promise<FlowRunResult> {
  const xml =
    `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">` +
    `<node class="android.widget.FrameLayout" package="com.acme.app" window-type="1" bounds="[0,0][1080,2400]">` +
    `${nodes.join("")}</node></hierarchy>`;
  const registry = {
    resolveService: async () => ({
      getHierarchy: async () => ({ xml, truncated }),
      getScreenSize: async () => ({ width: 1080, height: 2400 }),
    }),
    invokeTool: async (id: string, args: Record<string, unknown>) => {
      if (id === "gesture-tap") taps.push(args);
      return id === "list-devices" ? { devices: [] } : { ok: true };
    },
    getTool: () => ({ inputSchema: { properties: { udid: {} } } }),
  } as unknown as Registry;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-android-hidden-"));
  try {
    const dir = path.join(root, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const yaml = serializeFlow({ executionPrerequisite: "", steps });
    await fs.writeFile(path.join(dir, "flow.yaml"), yaml, "utf8");
    const r = await createRunFlowTool(registry).execute(
      {},
      { name: "flow", project_root: root, device: "emulator-5554" },
      {} as never
    );
    if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
    return r;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const join = { text: "Join" };
const assertJoin = (condition: string): Step =>
  ({ kind: "assert", condition, selector: join }) as Step;

describe("an e2e condition on a view Android reports as hidden from the user", () => {
  it("passes `exists` and `hidden`, and fails `visible` with the reason", async () => {
    const r = await run(
      [JOIN_HIDDEN],
      [assertJoin("exists"), assertJoin("hidden"), assertJoin("visible")]
    );
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "pass", "fail"]);
    expect(r.steps[2]!.reason).toBe(
      'element(s) matched text="Join" but none was visible: Android reports it as hidden from ' +
        "the user (transparent, or behind another window)"
    );
  });

  it("passes `visible` and fails `hidden` when a shown element also matches", async () => {
    const r = await run([JOIN_HIDDEN, JOIN_SHOWN], [assertJoin("visible"), assertJoin("hidden")]);
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "fail"]);
    expect(r.steps[1]!.reason).toBe('an element matching text="Join" was still visible');
  });

  it("names the cut when only hidden matches are before it", async () => {
    const r = await run([JOIN_HIDDEN], [assertJoin("hidden"), assertJoin("visible")], true);
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "fail"]);
    expect(r.steps[0]!.warning).toContain('no element shown before the cut matched text="Join"');
    expect(r.steps[1]!.reason).toContain("Android reports it as hidden from the user");
    expect(r.steps[1]!.reason).toContain("the UI tree was cut at a size limit");
  });

  it("lets a bare string's text pass win over an id pass whose matches are all hidden", async () => {
    // The id `join` is on a view at alpha 0; the button the user sees has the text "Join".
    const idHidden = `<node class="android.view.View" resource-id="com.acme:id/join" clickable="true" bounds="[42,1626][1038,1727]" visible-to-user="false" />`;
    const loose = { text: "join", loose: true };
    const r = await run([idHidden, JOIN_SHOWN], [
      { kind: "assert", condition: "visible", selector: loose },
      { kind: "assert", condition: "hidden", selector: loose },
    ] as Step[]);
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "fail"]);
    // A tap takes the same element: the shown button, centred at y = 450 / 2400.
    taps.length = 0;
    const tap = await run([idHidden, JOIN_SHOWN], [{ kind: "tap", selector: loose }] as Step[]);
    expect(tap.steps[0]!.status).toBe("pass");
    expect(taps).toHaveLength(1);
    expect(taps[0]!.y).toBeCloseTo(450 / 2400, 3);
  });
});
