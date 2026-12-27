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

/** A popup whose menu stays on the screen for `fadeMs` after a choice. */
function windowWithPopup(shown: { value: string }, fadeMs: number, obeys = true): MacRun {
  let isOpen = false;
  let closesAt = Infinity;
  const item = (title: string, y: number, element: number) =>
    axNode("AXMenuItem", rect(0.4, y, 0.2, 0.05), { title, element, enabled: true });
  const root = () => {
    const menu = axNode("AXMenu", rect(0.4, 0.3, 0.2, 0.2), {}, [
      item("Bottom", 0.3, 11),
      item("Left", 0.4, 12),
    ]);
    const isShown = isOpen && Date.now() < closesAt;
    const popup = axNode(
      "AXPopUpButton",
      rect(0.4, 0.2, 0.2, 0.05),
      { title: "Position", value: shown.value, element: 9 },
      isShown ? [menu] : []
    );
    return axNode("AXWindow", rect(0, 0, 1, 1), { title: "Dock" }, [popup]);
  };
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [{ number: 0, kind: "window", root: root() }],
    }),
    "App.state": () => ({ alert: null, otherInFront: null, document: null, title: "Dock" }),
    "Element.act": ({ role }: { role?: string }) => {
      if (role === "AXPopUpButton") isOpen = true;
      else {
        closesAt = Date.now() + fadeMs;
        if (obeys) shown.value = "Left";
      }
      return { found: true, performed: "AXPress", enabled: true, center: { x: 0.5, y: 0.4 } };
    },
    "Element.value": () => ({ value: shown.value }),
  });
  const run = new MacRun({ registry: {} as Registry, wantsProof: true });
  const api = Object.assign(app as MacosAppApi, { outOfProcess: () => true });
  run.startIn({ api, udid: "", name: "Dock", starting: false, lazyTree: false });
  return run;
}

const step = (line: string) => parseScript(line)[0]!;

beforeEach(() => resetMacosDesktopState());

describe("a click on an item of the popup that the last click opened", () => {
  it("ends once the popup shows the choice, while the menu still fades out", async () => {
    const shown = { value: "Bottom" };
    const run = windowWithPopup(shown, 2_000);
    expect(await run.runNext(step("click Position"), "1", step("click Left"))).toBeUndefined();
    const started = Date.now();
    const failure = await run.runNext(step("click Left"), "2", step("wait Magnification"));
    expect(failure).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("proves itself", async () => {
    const run = windowWithPopup({ value: "Bottom" }, 50);
    await run.runNext(step("click Position"), "1", step("click Left"));
    await run.runNext(step("click Left"), "2");
    expect(run.takeProof()).toBe('"Position" shows "Left" now');
  });

  it("proves nothing when the app puts the old value back once the menu is gone", async () => {
    const shown = { value: "Bottom" };
    const run = windowWithPopup(shown, 200);
    await run.runNext(step("click Position"), "1", step("click Left"));
    setTimeout(() => (shown.value = "Bottom"), 250);
    await run.runNext(step("click Left"), "2");
    expect(run.takeProof()).toBeUndefined();
  });

  it.each([
    ["exactly, in another case", "left", '"Position" shows "Left" now'],
    ["only loosely", "Lef", undefined],
  ])("proves itself or not when the item is named %s", async (_how, name, proof) => {
    const clicked = windowWithPopup({ value: "Bottom" }, 50);
    await clicked.runNext(step("click Position"), "1", step(`click ${name}`));
    expect(await clicked.runNext(step(`click ${name}`), "2")).toBeUndefined();
    expect(clicked.takeProof()).toBe(proof);
    resetMacosDesktopState();
    const typed = windowWithPopup({ value: "Bottom" }, 50);
    expect(await typed.runNext(step(`type ${name} | into Position`), "1")).toBeUndefined();
    expect(typed.takeProof()).toBe(proof);
  });

  it("proves nothing when the popup keeps its value", async () => {
    const run = windowWithPopup({ value: "Bottom" }, 50, false);
    await run.runNext(step("click Position"), "1", step("click Left"));
    expect(await run.runNext(step("click Left"), "2")).toBeUndefined();
    expect(run.takeProof()).toBeUndefined();
  });
});
