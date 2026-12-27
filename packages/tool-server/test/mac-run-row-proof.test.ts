import type { Registry } from "@argent/registry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import { MacRun } from "../src/tools/mac-run/run";
import { parseScript } from "../src/tools/mac-run/steps";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { fakeMacosApp } from "./helpers/macos-input-fake";
import { axNode, rect } from "./helpers/macos-tree-fixture";

vi.mock("../src/utils/macos-desktop", async (original) => ({
  ...(await original<object>()),
  assertMacCanBeDriven: async () => {},
}));

/** A list of things to do that keeps a ticked row on the screen. */
function listWith(rowTitle: string): MacRun {
  let isOn = false;
  const tick = axNode("AXCheckBox", rect(0.1, 0.1, 0.05, 0.05), {
    description: "Mark as Completed",
    value: "0",
    element: 7,
  });
  const row = axNode("AXRow", rect(0.1, 0.1, 0.8, 0.05), { description: rowTitle }, [tick]);
  const list = axNode("AXOutline", rect(0.1, 0.1, 0.8, 0.8), {}, [row]);
  const root = axNode("AXWindow", rect(0, 0, 1, 1), { title: "To do" }, [list]);
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [{ number: 0, kind: "window", root }],
    }),
    "App.state": () => ({ alert: null, otherInFront: null, document: null, title: "To do" }),
    "Element.act": () => {
      isOn = true;
      return {
        found: true,
        performed: "AXPress",
        enabled: true,
        element: 7,
        center: { x: 0, y: 0 },
      };
    },
    "Element.value": () => ({ value: isOn ? "1" : "0" }),
  });
  const run = new MacRun({ registry: {} as Registry, wantsProof: true });
  const api = Object.assign(app as MacosAppApi, { outOfProcess: () => true });
  run.startIn({ api, udid: "", name: "To do", starting: false, lazyTree: false });
  return run;
}

async function proofOf(run: MacRun, line: string, next?: string): Promise<string | undefined> {
  const [step] = parseScript(line);
  const [after] = next === undefined ? [] : parseScript(next);
  expect(await run.runNext(step!, "1", after)).toBeUndefined();
  return run.takeProof();
}

beforeEach(() => resetMacosDesktopState());

describe("a row that is ticked off before a step that waits for it to go", () => {
  const TICK = "click Mark as Completed";

  it("proves itself by its checkbox", async () => {
    const run = listWith("Incomplete, Water the plants");
    expect(await proofOf(run, TICK, "gone Water the plants")).toBe('"Mark as Completed" is on now');
  });

  it("proves nothing about another row", async () => {
    const run = listWith("Incomplete, Water the plants");
    expect(await proofOf(run, TICK, "gone Pay the rent")).toBeUndefined();
  });
});

describe("the last step, which ticks a checkbox", () => {
  const ROW = "Incomplete, Water the plants";

  it("proves itself when it names the checkbox exactly", async () => {
    expect(await proofOf(listWith(ROW), "click mark as completed")).toBe(
      '"Mark as Completed" is on now'
    );
  });

  it.each(["click Mark", "click Completed", "click Completed Mark"])(
    "proves nothing when the name only resembles it: %s",
    async (line) => {
      expect(await proofOf(listWith(ROW), line)).toBeUndefined();
    }
  );
});
