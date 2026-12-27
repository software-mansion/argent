import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import { createMacRunTool } from "../src/tools/mac-run";
import type { Readiness } from "../src/tools/mac-run/ready";
import { forgetLastMacApp } from "../src/tools/mac-run/run";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import { fakeMacosApp, macosToolRegistry } from "./helpers/macos-input-fake";
import { axNode, rect } from "./helpers/macos-tree-fixture";

const mac = vi.hoisted(() => ({
  started: true,
  openedAt: 0,
  /** When the window shows, in ms after the start. Never when undefined. */
  windowAt: undefined as number | undefined,
  /** Time that a call takes on a real Mac and not here. */
  passedMs: 0,
}));

const realNow = Date.now.bind(Date);

const elapsed = () => Date.now() - mac.openedAt;

vi.mock("../src/utils/macos-desktop", async (original) => ({
  ...(await original<object>()),
  assertMacCanBeDriven: async () => {},
  openOnMac: async () => ({
    bundleId: "com.example.Probe",
    name: "Probe",
    path: "/Applications/Probe.app",
    started: mac.started,
    lazyTree: false,
  }),
  findInstalledMacosApp: async () => ({
    bundleId: "com.example.Probe",
    name: "Probe",
    path: "/Applications/Probe.app",
  }),
  macosDesktopWindowAppears: async (_: string, timeoutMs: number) => {
    const left = (mac.windowAt ?? Infinity) - elapsed();
    mac.passedMs += Math.max(0, Math.min(left, timeoutMs));
    return left <= timeoutMs;
  },
}));

useMacosAppsFlag();

const HANGS: Partial<Readiness> = { launched: false, answerMs: 1_000 };

/** Opens an app that tells of its start what `readiness` says so many ms after it, and how long `open` waited. */
async function openProbe(readiness: (ms: number) => Partial<Readiness>) {
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [
        { number: 0, kind: "window", root: axNode("AXWindow", rect(0, 0, 1, 1), { title: "Day" }) },
      ],
    }),
    "App.state": () => ({ alert: null, otherInFront: null, document: null, title: "Day" }),
    "App.readiness": () => {
      const now = { launched: true, hasMainWindow: false, answerMs: 1, ...readiness(elapsed()) };
      mac.passedMs += now.answerMs;
      return { cpuMs: 1, ...now };
    },
  });
  Object.assign(app as MacosAppApi, { outOfProcess: () => true, bundleId: "com.example.Probe" });
  const { registry } = macosToolRegistry(app, (tools) => [createMacRunTool(tools)]);
  const reply = await registry.invokeTool("mac-run", { script: "open Probe" });
  return { reply: JSON.stringify(reply), waitedMs: mac.passedMs };
}

const FAILS = "Probe started, but shows no window yet";

beforeEach(() => {
  mac.passedMs = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + mac.passedMs);
  mac.started = true;
  mac.windowAt = undefined;
  mac.openedAt = Date.now();
  resetMacosDesktopState();
  forgetLastMacApp();
});

afterEach(() => vi.restoreAllMocks());

it("waits for the window of an app that hangs in its start", async () => {
  mac.windowAt = 12_600;
  const { reply, waitedMs } = await openProbe((ms) => (ms < 12_000 ? HANGS : {}));
  expect(reply).not.toContain(FAILS);
  expect(waitedMs).toBeGreaterThan(12_000);
});

it("fails for an app that still answers nothing after 15 s", async () => {
  const { reply, waitedMs } = await openProbe(() => HANGS);
  expect(reply).toContain(FAILS);
  expect(waitedMs).toBeLessThan(17_500);
});

it("does not wait longer for an app without a window that is through its start", async () => {
  const { reply, waitedMs } = await openProbe(() => ({}));
  expect(reply).not.toContain(FAILS);
  expect(waitedMs).toBeLessThan(3_500);
});

it("goes on with an app that answers and never tells that its start is over", async () => {
  const { reply } = await openProbe(() => ({ launched: false }));
  expect(reply).not.toContain(FAILS);
});

it("does not ask a running app without a window for its start", async () => {
  mac.started = false;
  const { reply, waitedMs } = await openProbe(() => HANGS);
  expect(reply).not.toContain(FAILS);
  expect(waitedMs).toBeLessThan(1_500);
});
