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

interface Menu {
  title?: string;
  marked?: boolean;
  /** The menus are read only once the key is out. */
  isLate?: boolean;
  /** The menus are read once more with the key, so that the old item tells nothing. */
  isReadTwice?: boolean;
}

/** An app with one menu item, whose mark changes once it is chosen or its key is pressed. */
function appWithMenu({
  title = "Show Tab Bar",
  marked = false,
  isLate,
  isReadTwice,
}: Menu = {}): MacRun {
  let isRead = !isLate;
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [
        {
          number: 0,
          kind: "window",
          root: axNode("AXWindow", rect(0, 0, 1, 1), { title: "Plan" }),
        },
      ],
    }),
    "App.state": () => ({ alert: null, otherInFront: null, document: null, title: "Plan" }),
    "Menu.perform": () => {
      marked = !marked;
      return { path: ["View", title], windowAppeared: false };
    },
    "Input.key": () => {
      isRead = true;
      marked = !marked;
      return {};
    },
  });
  const itemNow = async () => ({ title, enabled: true, marked });
  const menuItem = async () =>
    isRead
      ? { ...(await itemNow()), again: async () => (isReadTwice ? undefined : itemNow()) }
      : undefined;
  const run = new MacRun({ registry: {} as Registry, wantsProof: true, menuItem });
  const api = Object.assign(app as MacosAppApi, { outOfProcess: () => true });
  run.startIn({ api, udid: "", name: "Editor", starting: false, lazyTree: false });
  return run;
}

beforeEach(() => resetMacosDesktopState());

describe("a menu item that got a mark", () => {
  it.each([
    ["View > Show Tab Bar", '"Show Tab Bar" is on now'],
    ["view > show tab bar\u2026", '"Show Tab Bar" is on now'],
    ["View > Show Tab", undefined],
    ["View > Tab Bar", undefined],
  ])("proves %s only when that is its name", async (path, proof) => {
    const run = appWithMenu();
    expect(await run.runNext(parseScript(`menu ${path}`)[0]!, "1")).toBeUndefined();
    expect(run.takeProof()).toBe(proof);
  });
});

describe("the key of a text style", () => {
  it.each([
    ["turns it on", "Bold", false, "command+b", '"Bold" is on now'],
    ["turns it off", "Bold", true, "command+b", undefined],
    ["is pressed twice", "Bold", false, "command+b command+b", undefined],
    ["has an item of another name", "Show Bookmarks", false, "command+b", undefined],
    ["is no such key", "Bold", false, "command+d", undefined],
  ])("proves only that the style is on: %s", async (_what, title, marked, keys, proof) => {
    const run = appWithMenu({ title, marked });
    await run.runNext(parseScript(`key ${keys}`)[0]!, "1");
    expect(run.takeProof()).toBe(proof);
  });

  it.each([
    ["turned it on", "Bold", false, { verdict: "proven", text: '"Bold" is on now' }],
    ["turned it off", "Bold", true, { verdict: "unknown" }],
    ["has an item of another name", "Show Bookmarks", false, { verdict: "unknown" }],
  ])(
    "is proved at the end when the menus came after it: %s",
    async (_what, title, marked, told) => {
      const run = appWithMenu({ title, marked, isLate: true });
      await run.runNext(parseScript("key command+b")[0]!, "1");
      expect(run.takeProof()).toBeUndefined();
      expect(await run.prove()).toMatchObject([told]);
    }
  );

  it("is proved when the menus are read again with it", async () => {
    const run = appWithMenu({ title: "Bold", isReadTwice: true });
    await run.runNext(parseScript("key command+b")[0]!, "1");
    expect(run.takeProof()).toBe('"Bold" is on now');
    expect(await run.prove()).toMatchObject([{ verdict: "proven" }]);
  });
});
