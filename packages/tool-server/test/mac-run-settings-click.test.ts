import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import { forgetLastMacApp, runMacScript } from "../src/tools/mac-run/run";
import { forgetSettingsPages } from "../src/tools/mac-run/settings-page";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import { fakeMacosApp, macosToolRegistry } from "./helpers/macos-input-fake";
import { axNode, rect } from "./helpers/macos-tree-fixture";

vi.mock("../src/utils/macos-desktop", async (original) => ({
  ...(await original<object>()),
  assertMacCanBeDriven: async () => {},
  openOnMac: async () => ({
    bundleId: "com.example.Probe",
    name: "System Settings",
    path: "/System/Applications/System Settings.app",
    started: false,
    lazyTree: false,
  }),
  macosDesktopWindowAppears: async () => true,
}));

useMacosAppsFlag();

const ROWS = {
  General: "com.apple.systempreferences.GeneralSettings",
  Appearance: "com.apple.Appearance-Settings.extension",
  Sound: "com.apple.Sound-Settings.extension",
};
/** How long a button takes until it shows as the chosen one. */
const CHOICE_MS = 60;
type Page = keyof typeof ROWS;

/** What tells which button of a row is chosen: its own mark, or a text beside the row. */
type Mark = "selected" | "named";

/** System Settings, where a press turns to another page after a while, or never. */
function settings(first: Page, turns: Record<string, [Page | "sheet", number]>, mark?: Mark) {
  let page: Page | "sheet" = first;
  let selected = first;
  let chosen = "Light";
  const pressed: string[] = [];
  const row = (name: Page, at: number) => {
    const frame = rect(0, 0.1 * at, 0.2, 0.05);
    const text = axNode("AXStaticText", frame, { value: name, identifier: ROWS[name] });
    const state = { selected: selected === name };
    const cell = axNode("AXCell", frame, state, [text]);
    return axNode("AXRow", frame, { ...state, label: name, element: at + 1 }, [cell]);
  };
  const button = (name: string, x: number, attrs: object = {}) =>
    axNode("AXButton", rect(x, 0.5, 0.1, 0.05), { title: name, element: x * 100, ...attrs });
  const theme = () => {
    const names = ["Light", "Dark", "Advanced…"];
    const isMarked = (name: string) => mark === "selected" && name === chosen;
    const row = names.map((name, at) =>
      button(name, 0.3 + at * 0.1, { selected: isMarked(name), element: 90 + at })
    );
    const text = axNode("AXStaticText", rect(0.6, 0.7, 0.1, 0.05), {
      title: "Color",
      value: chosen,
    });
    return axNode("AXGroup", rect(0.3, 0.7, 0.5, 0.1), {}, mark === "named" ? [...row, text] : row);
  };
  const title = () => (page === "General" || page === "sheet" ? undefined : page);
  const tree = () =>
    axNode("AXWindow", rect(0, 0, 1, 1), { title: title() }, [
      axNode("AXOutline", rect(0, 0, 0.2, 1), {}, (Object.keys(ROWS) as Page[]).map(row)),
      axNode("AXStaticText", rect(0.4, 0.1, 0.1, 0.05), { value: page }),
      button("Back", 0.3, { identifier: "go back" }),
      button("Details…", 0.5),
      ...(page === first ? [button("Only here", 0.7)] : []),
      ...(page === first && mark ? [theme()] : []),
    ]);
  const press = (name: string) => {
    pressed.push(name);
    if (name in ROWS) selected = name as Page;
    if (name === "Light" || name === "Dark") setTimeout(() => (chosen = name), CHOICE_MS);
    const [next, afterMs] = turns[name] ?? [];
    if (next) setTimeout(() => (page = next), afterMs);
  };
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [{ number: 0, kind: "window", root: tree() }],
    }),
    "App.state": () => ({ alert: null, otherInFront: null, document: null, title: title() }),
    "Element.act": ({ label, action, x, y }) => {
      if (action === "press") press(label as string);
      return { found: true, performed: action, center: { x, y } };
    },
    "Input.click": ({ y }) => {
      press(Object.keys(ROWS)[Math.floor((y as number) * 10)]!);
      return {};
    },
  });
  Object.assign(app as MacosAppApi, {
    outOfProcess: () => true,
    bundleId: "com.apple.systempreferences",
  });
  const { registry } = macosToolRegistry(app, () => []);
  const run = async (...steps: string[]) => {
    const startedAt = Date.now();
    const script = ["open https://example.com", ...steps].join("\n");
    const { text, passed } = await runMacScript(script, { registry });
    return { text, passed, ms: Date.now() - startedAt };
  };
  return { run, pressed };
}

beforeEach(() => {
  resetMacosDesktopState();
  forgetLastMacApp();
  forgetSettingsPages();
});

describe("a click that opens another page of System Settings", () => {
  it.each([
    ["a row of the sidebar", "Sound", "Appearance", "Sound"],
    ["the row of General", "General", "Appearance", "General"],
    ["a row of the sidebar on General", "Sound", "General", "Sound"],
    ["Back", "Back", "Appearance", "Sound"],
    ["Back to General", "Back", "Appearance", "General"],
    ["a button on the page", "Details…", "Appearance", "Sound"],
  ] as const)("keeps the next step off the old page after %s", async (_, target, first, next) => {
    const { run, pressed } = settings(first, { [target]: [next, 400] });
    const { passed } = await run(`click ${target}`, "click Only here");
    expect(passed).toBe(false);
    expect(pressed).toEqual([target]);
  });

  it.each(["Sound", "Back"])("fails when the old page stays after %s", async (target) => {
    const { run, pressed } = settings("Appearance", {});
    const { text } = await run(`click ${target}`, "click Only here");
    expect(text).toContain('still shows "Appearance"');
    expect(pressed).toEqual([target]);
  });

  it("does not wait for the page that shows already", async () => {
    const { run, pressed } = settings("Appearance", {});
    const { passed, ms } = await run("click Appearance", "click Only here");
    expect(passed).toBe(true);
    expect(pressed).toEqual(["Appearance", "Only here"]);
    expect(ms).toBeLessThan(1_000);
  });

  it("does not wait any longer once a button has opened a sheet", async () => {
    const { run } = settings("Appearance", { "Details…": ["sheet", 50] });
    expect((await run("click Details…", "expect sheet")).ms).toBeLessThan(600);
  });

  it.each<Mark>(["selected", "named"])(
    "goes on once the button is the chosen one of its row, which is %s",
    async (mark) => {
      const { run, pressed } = settings("Appearance", {}, mark);
      const { passed, ms } = await run("click Dark", "click Only here");
      expect(passed).toBe(true);
      expect(pressed).toEqual(["Dark", "Only here"]);
      expect(ms).toBeLessThan(500);
    }
  );

  it("does not wait after a button that was marked as chosen before", async () => {
    const { run } = settings("Appearance", {}, "selected");
    expect((await run("click Light", "click Only here")).ms).toBeLessThan(500);
  });

  it.each<[Mark, "Sound" | "sheet"]>([
    ["selected", "Sound"],
    ["selected", "sheet"],
    ["named", "Sound"],
    ["named", "sheet"],
  ])(
    "still waits after a button beside the choices, the chosen one %s, that opens %s",
    async (mark, opened) => {
      const { run, pressed } = settings("Appearance", { "Advanced…": [opened, 400] }, mark);
      const { passed } = await run("click Advanced…", "click Only here");
      expect(passed).toBe(false);
      expect(pressed).toEqual(["Advanced…"]);
    }
  );
});
