import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import { createMacRunTool } from "../src/tools/mac-run";
import type { Readiness } from "../src/tools/mac-run/ready";
import { forgetLastMacApp } from "../src/tools/mac-run/run";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import { fakeMacosApp, macosToolRegistry } from "./helpers/macos-input-fake";
import { axNode, rect } from "./helpers/macos-tree-fixture";

const opened = vi.hoisted(() => ({ started: false }));

vi.mock("../src/utils/macos-desktop", async (original) => ({
  ...(await original<object>()),
  assertMacCanBeDriven: async () => {},
  openOnMac: async () => ({
    bundleId: "com.example.Probe",
    name: "Calendar",
    path: "/Applications/Calendar.app",
    started: opened.started,
    lazyTree: false,
  }),
  findInstalledMacosApp: async (name: string) => ({
    bundleId: `com.example.${name}`,
    name,
    path: `/Applications/${name}.app`,
  }),
  macosDesktopWindowAppears: async () => true,
  startMacosAppBehind: async () => true,
}));

useMacosAppsFlag();

const STORE_READY_MS = 200;
const STILL_WAIT_MS = 480;

/** What the app tells of itself so many ms after its window showed. */
let readiness: ((ms: number) => Partial<Readiness>) | undefined;
const AT_REST: Readiness = { launched: true, hasMainWindow: true, answerMs: 1, cpuMs: 300 };

/** When each command reached an app, counted from when its window showed. */
async function sendTo(isStarted: boolean, ...lines: string[]): Promise<number[]> {
  opened.started = isStarted;
  let shownAt: number | undefined;
  const sentAt: number[] = [];
  const send = () => {
    sentAt.push(Date.now());
    return { path: ["File", "New Event"], windowAppeared: false };
  };
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [
        { number: 0, kind: "window", root: axNode("AXWindow", rect(0, 0, 1, 1), { title: "Day" }) },
      ],
    }),
    "App.state": () => {
      shownAt ??= Date.now();
      return { alert: null, otherInFront: null, document: null, title: "Day" };
    },
    "App.readiness": () => ({ ...AT_REST, ...readiness?.(Date.now() - (shownAt ??= Date.now())) }),
    "Input.key": send,
    "Menu.perform": send,
  });
  Object.assign(app as MacosAppApi, { outOfProcess: () => true, bundleId: "com.example.Probe" });
  const { registry } = macosToolRegistry(app, (tools) => [createMacRunTool(tools)]);
  await registry.invokeTool("mac-run", { script: ["open Calendar", ...lines].join("\n") });
  return sentAt.map((at) => at - shownAt!);
}

beforeEach(() => {
  readiness = undefined;
  resetMacosDesktopState();
  forgetLastMacApp();
});

const busyUntil = (end: number) => (ms: number) => ({ cpuMs: 300 + Math.min(ms, end) });

describe("the first command in an app", () => {
  it.each(["key command+n", "menu File > New Event"])(
    "goes out once an app that was just started is at rest: %s",
    async (command) => {
      const [sent] = await sendTo(true, command);
      expect(sent).toBeLessThan(STORE_READY_MS);
    }
  );

  it.each<[string, (ms: number) => Partial<Readiness>]>([
    ["it still works on its start", busyUntil(300)],
    ["macOS says that it still launches", (ms) => ({ launched: ms > 300 })],
    ["it has no main window", (ms) => ({ hasMainWindow: ms > 300 })],
    ["it answers slowly", (ms) => ({ answerMs: ms > 300 ? 1 : 60 })],
  ])("waits while %s", async (_, tells) => {
    readiness = tells;
    const [sent] = await sendTo(true, "key command+n");
    expect(sent).toBeGreaterThan(300);
  });

  it("waits until the window has been still when macOS doesn't tell the processor time", async () => {
    readiness = () => ({ cpuMs: null });
    const [sent] = await sendTo(true, "key command+n");
    expect(sent).toBeGreaterThan(STILL_WAIT_MS);
  });

  it("waits as well after a step that only looks", async () => {
    readiness = busyUntil(300);
    const [sent] = await sendTo(true, "expect Day", "key command+n");
    expect(sent).toBeGreaterThan(300);
  });

  it("goes out at once in an app that was running", async () => {
    readiness = busyUntil(1_000);
    const [sent] = await sendTo(false, "key command+n");
    expect(sent).toBeLessThan(STORE_READY_MS);
  });

  it("is the only one that waits", async () => {
    readiness = busyUntil(300);
    const [first, second] = await sendTo(true, "key command+b", "key command+i");
    expect(second! - first!).toBeLessThan(STORE_READY_MS);
  });
});
