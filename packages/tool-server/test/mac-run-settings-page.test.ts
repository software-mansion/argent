import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import { forgetLastMacApp, runMacScript } from "../src/tools/mac-run/run";
import { forgetSettingsPages, type SettingsPanes } from "../src/tools/mac-run/settings-page";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import { fakeMacosApp, macosToolRegistry } from "./helpers/macos-input-fake";
import { axNode, rect } from "./helpers/macos-tree-fixture";

const mac = vi.hoisted(() => ({
  title: undefined as string | undefined,
  /** The selected row of the sidebar, the text on the page, and whether a sheet lies over it. */
  row: undefined as string | undefined,
  heading: undefined as string | undefined,
  hasSheet: false,
  open: (_url?: string): boolean => false,
}));

vi.mock("../src/utils/macos-desktop", async (original) => ({
  ...(await original<object>()),
  assertMacCanBeDriven: async () => {},
  macosWindowTitle: async () => mac.title,
  openOnMac: async ({ url }: { url?: string }) => ({
    bundleId: "com.example.Probe",
    name: "System Settings",
    path: "/System/Applications/System Settings.app",
    started: mac.open(url),
    lazyTree: false,
  }),
  macosDesktopWindowAppears: async () => true,
}));

useMacosAppsFlag();

const SOUND = "x-apple.systempreferences:com.apple.Sound-Settings.extension";
const LOGIN = "x-apple.systempreferences:com.apple.LoginItems-Settings.extension";
const GENERAL = "x-apple.systempreferences:com.apple.systempreferences.GeneralSettings";
const BATTERY = "x-apple.systempreferences:com.apple.Battery-Settings.extension";
const APPEARANCE = "x-apple.systempreferences:com.apple.Appearance-Settings.extension";
const STORAGE = "x-apple.systempreferences:com.apple.settings.Storage";
const PRIVACY_OF_OLD = "x-apple.systempreferences:com.apple.preference.security";
const PANES: SettingsPanes = [
  { id: "com.apple.systempreferences.GeneralSettings", names: ["General", "Ogólne"] },
  { id: "com.apple.Sound-Settings.extension", names: ["Sound", "Dźwięk"] },
  { id: "com.apple.Date-Time-Settings.extension", names: ["Date & Time", "Data i\u00a0czas"] },
  { id: "com.apple.LoginItems-Settings.extension", names: ["Login Items"] },
];
const SHORTEST_WAIT_MS = 1_500;

const row = (name: string, identifier: string, y: number, selected = false) =>
  axNode("AXRow", rect(0, y, 0.2, 0.05), { selected }, [
    axNode("AXCell", rect(0, y, 0.2, 0.05), { selected }, [
      axNode("AXStaticText", rect(0, y, 0.1, 0.05), { value: name, identifier }),
    ]),
  ]);

const sidebar = (general: string) =>
  axNode("AXOutline", rect(0, 0, 0.2, 1), {}, [
    ...(general === ""
      ? []
      : [row(general, "com.apple.systempreferences.GeneralSettings", 0.1, true)]),
    row("Appearance", "com.apple.Appearance-Settings.extension", 0.2),
    row("Sound", "com.apple.Sound-Settings.extension", 0.3),
    row("Energy", "com.apple.Battery-Settings.extension*BatteryPreferences", 0.4),
  ]);

/** System Settings, which notes the page that shows at each press of its button. */
function settings(panes: () => SettingsPanes = () => PANES) {
  const pressedOn: (string | undefined)[] = [];
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [
        {
          number: 0,
          kind: "window",
          root: axNode("AXWindow", rect(0, 0, 1, 1), { title: mac.title }, [
            ...(mac.row !== undefined ? [sidebar(mac.row)] : []),
            ...(mac.heading
              ? [axNode("AXStaticText", rect(0.4, 0.1, 0.1, 0.05), { value: mac.heading })]
              : []),
            ...(mac.hasSheet ? [axNode("AXSheet", rect(0.3, 0.3, 0.4, 0.4))] : []),
            axNode("AXButton", rect(0.4, 0.4, 0.1, 0.05), { title: "Details…" }),
          ]),
        },
      ],
    }),
    "App.state": () => ({ alert: null, otherInFront: null, document: null, title: mac.title }),
    "Element.act": () => {
      pressedOn.push(mac.title);
      return { found: true, performed: "press", center: { x: 0.45, y: 0.42 } };
    },
  });
  Object.assign(app as MacosAppApi, { outOfProcess: () => true });
  const { registry } = macosToolRegistry(app, () => []);
  const run = async (url: string) => {
    const startedAt = Date.now();
    const { text, passed } = await runMacScript(`open ${url}\nclick Details…`, {
      registry,
      settingsPanes: panes,
    });
    return { text, passed, ms: Date.now() - startedAt };
  };
  return { run, pressedOn };
}

const turnsTo = (title: string, afterMs: number) => () => {
  setTimeout(() => (mac.title = title), afterMs);
  return false;
};

const general = (name = "General") => ({ title: undefined, row: name, heading: name });

const insideGeneral = (title: string) => ({ title, row: "General", heading: title });

/** Each address leads to its page, and one that is not listed leads nowhere. */
const pagesOf = (pages: Record<string, object>) => (url?: string) => {
  const page = { [GENERAL]: general(), ...pages }[url!];
  if (page) setTimeout(() => Object.assign(mac, page), 100);
  return false;
};

const turnsToGeneral = (name: string, afterMs: number) => () => {
  setTimeout(() => Object.assign(mac, general(name)), afterMs);
  return false;
};

beforeEach(() => {
  Object.assign(mac, { title: undefined, row: undefined, heading: undefined, hasSheet: false });
  resetMacosDesktopState();
  forgetLastMacApp();
  forgetSettingsPages();
});

describe("a page of System Settings that a step opens", () => {
  it("gets the click once it shows, and not the page before", async () => {
    mac.title = "Date & Time";
    mac.open = turnsTo("Sound", 200);
    const { run, pressedOn } = settings();
    expect(await run(SOUND)).toMatchObject({ passed: true });
    expect(pressedOn).toEqual(["Sound"]);
  });

  it("is waited for as long as a slow Mac takes", async () => {
    mac.title = "Date & Time";
    mac.open = turnsTo("Sound", 2_000);
    const { run, pressedOn } = settings();
    expect(await run(SOUND)).toMatchObject({ passed: true });
    expect(pressedOn).toEqual(["Sound"]);
  });

  it.each(["Date & Time", "Data i czas"])("fails before the click when %s stays", async (title) => {
    mac.title = title;
    mac.open = () => false;
    const { run, pressedOn } = settings();
    const { passed, text } = await run(SOUND);
    expect(passed).toBe(false);
    expect(text).toContain(`still shows "${title}"`);
    expect(pressedOn).toEqual([]);
  });

  it("fails before the click while a sheet hides the title", async () => {
    mac.open = () => false;
    const { run, pressedOn } = settings();
    const { passed, text } = await run(SOUND);
    expect(passed).toBe(false);
    expect(text).toContain("does not tell which page it shows");
    expect(pressedOn).toEqual([]);
  });

  it("fails before the click when only the title after the step tells of the old page", async () => {
    mac.open = turnsTo("Date & Time", 100);
    const { run, pressedOn } = settings();
    expect((await run(SOUND)).text).toContain('still shows "Date & Time"');
    expect(pressedOn).toEqual([]);
  });

  it.each([
    ["General", PANES],
    ["Ogólne", PANES],
    ["General", []],
  ])("may be %s, whose window has no title", async (name, panes) => {
    mac.title = "Date & Time";
    mac.open = turnsToGeneral(name, 100);
    const { run, pressedOn } = settings(() => panes);
    expect(await run(GENERAL)).toMatchObject({ passed: true });
    mac.open = () => false;
    const again = await run(GENERAL);
    expect(again.passed).toBe(true);
    expect(again.ms).toBeLessThan(SHORTEST_WAIT_MS);
    expect(pressedOn).toHaveLength(2);
  });

  it.each([
    ["with an index", PANES],
    ["without one", []],
  ])("is waited for when General shows before it, %s", async (_, panes) => {
    Object.assign(mac, general());
    mac.open = turnsTo("Sound", 200);
    const { run, pressedOn } = settings(() => panes);
    const turned = await run(SOUND);
    expect(turned.passed).toBe(true);
    expect(turned.ms).toBeLessThan(SHORTEST_WAIT_MS);
    expect(pressedOn).toEqual(["Sound"]);
  });

  it.each([
    ["General", general()],
    ["Ogólne", general("Ogólne")],
    ["General", { title: "General", row: "General" }],
  ])("fails before the click when %s stays", async (name, shown) => {
    Object.assign(mac, shown);
    mac.open = () => false;
    const { run, pressedOn } = settings();
    expect((await run(SOUND)).text).toContain(`still shows "${name}"`);
    expect(pressedOn).toEqual([]);
  });

  it.each([
    ["nothing of the page", { row: "General" }],
    ["a page inside General", { row: "General", heading: "Date & Time" }],
    ["no selected row", { heading: "General" }],
    ["a sheet over General", { ...general(), hasSheet: true }],
  ])("is not taken for General when the window shows %s", async (_, shown) => {
    Object.assign(mac, shown);
    mac.open = () => false;
    const { run, pressedOn } = settings();
    expect((await run(GENERAL)).text).toContain("does not tell which page it shows");
    expect(pressedOn).toEqual([]);
  });

  it("fails without an index when the page before is known from another address", async () => {
    mac.title = "Date & Time";
    mac.open = turnsTo("Login Items & Extensions", 50);
    const { run, pressedOn } = settings(() => []);
    expect((await run(LOGIN)).passed).toBe(true);
    mac.open = () => false;
    expect((await run(SOUND)).passed).toBe(false);
    expect(pressedOn).toHaveLength(1);
  });

  it.each(["Sound", "Dźwięk"])("is not waited for when %s already shows", async (title) => {
    mac.title = title;
    mac.open = () => false;
    const { passed, ms } = await settings().run(SOUND);
    expect(passed).toBe(true);
    expect(ms).toBeLessThan(SHORTEST_WAIT_MS);
  });

  it("is not waited for any longer once the index has read its name", async () => {
    mac.title = "Sound";
    mac.open = () => false;
    const readAt = Date.now() + 200;
    const { passed, ms } = await settings(() => (Date.now() < readAt ? [] : PANES)).run(SOUND);
    expect(passed).toBe(true);
    expect(ms).toBeLessThan(SHORTEST_WAIT_MS);
  });

  it("is not waited for the second time, whatever its title is", async () => {
    mac.title = "Date & Time";
    mac.open = turnsTo("Login Items & Extensions", 50);
    const { run } = settings();
    expect((await run(LOGIN)).passed).toBe(true);
    mac.open = () => false;
    const again = await run(LOGIN);
    expect(again.passed).toBe(true);
    expect(again.ms).toBeLessThan(SHORTEST_WAIT_MS);
  });

  it("goes on after one wait when nothing tells that the page is another one", async () => {
    Object.assign(mac, insideGeneral("Login Items & Extensions"));
    mac.open = pagesOf({ [LOGIN]: insideGeneral("Login Items & Extensions") });
    const { run, pressedOn } = settings();
    expect(await run(LOGIN)).toMatchObject({ passed: true });
    expect(pressedOn).toHaveLength(1);
    expect((await run(LOGIN)).ms).toBeLessThan(SHORTEST_WAIT_MS);
  });

  it("is not waited for when System Settings has just started", async () => {
    mac.open = () => {
      mac.title = "Sound";
      return true;
    };
    const { passed, ms } = await settings().run(SOUND);
    expect(passed).toBe(true);
    expect(ms).toBeLessThan(SHORTEST_WAIT_MS);
  });

  describe("before the index has read the names", () => {
    const start = (shown: object, pages: Record<string, object>) => {
      Object.assign(mac, shown);
      mac.open = pagesOf(pages);
      return settings(() => []);
    };

    it("is told by its row in the sidebar", async () => {
      const { run } = start({ title: "Energy", row: "" }, {});
      const { passed, ms } = await run(BATTERY);
      expect(passed).toBe(true);
      expect(ms).toBeLessThan(SHORTEST_WAIT_MS);
    });

    it("fails before the click when the page of another row stays", async () => {
      const { run, pressedOn } = start({ title: "Sound", row: "" }, {});
      expect((await run(BATTERY)).text).toContain('still shows "Sound"');
      expect(pressedOn).toEqual([]);
    });

    it("may be open already where no row names it", async () => {
      const storage = insideGeneral("Storage");
      const { run, pressedOn } = start(storage, { [STORAGE]: storage });
      expect(await run(STORAGE)).toMatchObject({ passed: true });
      expect(pressedOn).toEqual(["Storage"]);
    });

    it("fails before the click when it never comes and no row names the page that stays", async () => {
      const { run, pressedOn } = start(insideGeneral("Date & Time"), {});
      expect((await run(STORAGE)).text).toContain("did not open");
      expect(pressedOn).toEqual([]);
    });
  });

  it("fails before the click when System Settings starts on General in its place", async () => {
    mac.open = () => {
      mac.title = "General";
      setTimeout(() => Object.assign(mac, general()), 100);
      return true;
    };
    const { run, pressedOn } = settings();
    expect((await run(STORAGE)).text).toContain("did not open");
    expect(pressedOn).toEqual([]);
  });

  it("may be opened by an old address with System Settings closed", async () => {
    mac.open = () => {
      Object.assign(mac, { ...general(), title: "General" });
      setTimeout(() => Object.assign(mac, { title: "Date & Time", row: "" }), 200);
      return true;
    };
    const { run, pressedOn } = settings();
    const { passed, ms } = await run(PRIVACY_OF_OLD);
    expect(passed).toBe(true);
    expect(ms).toBeLessThan(SHORTEST_WAIT_MS);
    expect(pressedOn).toEqual(["Date & Time"]);
  });

  it("may be opened by an old address while it shows", async () => {
    const privacy = { title: "Date & Time", row: "", heading: undefined };
    Object.assign(mac, privacy);
    mac.open = pagesOf({ [PRIVACY_OF_OLD]: privacy });
    const { run, pressedOn } = settings();
    expect(await run(PRIVACY_OF_OLD)).toMatchObject({ passed: true });
    expect(pressedOn).toEqual(["Date & Time"]);
  });

  it("may be General while its row is scrolled out of view", async () => {
    Object.assign(mac, { row: "", heading: "General" });
    mac.open = pagesOf({ [APPEARANCE]: { title: "Appearance", row: "", heading: "Appearance" } });
    const { run, pressedOn } = settings();
    expect(await run(GENERAL)).toMatchObject({ passed: true });
    expect(pressedOn).toHaveLength(1);
  });
});
