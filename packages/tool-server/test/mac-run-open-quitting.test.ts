import { FAILURE_CODES, FailureError } from "@argent/registry";
import { beforeEach, expect, it, vi } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import { createMacRunTool } from "../src/tools/mac-run";
import { forgetLastMacApp } from "../src/tools/mac-run/run";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import { fakeMacosApp, macosToolRegistry } from "./helpers/macos-input-fake";
import { axNode, rect } from "./helpers/macos-tree-fixture";

const mac = vi.hoisted(() => ({ opens: [] as boolean[] }));

vi.mock("../src/utils/macos-desktop", async (original) => ({
  ...(await original<object>()),
  assertMacCanBeDriven: async () => {},
  openOnMac: async () => {
    const started = mac.opens.length > 0;
    mac.opens.push(started);
    return {
      bundleId: "com.example.Probe",
      name: "Probe",
      path: "/Applications/Probe.app",
      started,
      lazyTree: false,
    };
  },
  findInstalledMacosApp: async () => ({
    bundleId: "com.example.Probe",
    name: "Probe",
    path: "/Applications/Probe.app",
  }),
  macosDesktopWindowAppears: async () => true,
}));

useMacosAppsFlag();

const failure = (code: (typeof FAILURE_CODES)[keyof typeof FAILURE_CODES]) =>
  new FailureError("com.example.Probe answers nothing", {
    error_code: code,
    failure_stage: "macos_desktop_rpc",
    failure_area: "tool_server",
    error_kind: "not_found",
  });

/** Opens an app that answers nothing but `err` until it was asked to open `answersAfter` times. */
async function openProbe(err: Error, answersAfter: number): Promise<unknown> {
  const { app } = fakeMacosApp({
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [
        { number: 0, kind: "window", root: axNode("AXWindow", rect(0, 0, 1, 1), { title: "Day" }) },
      ],
    }),
    "App.state": () => {
      if (mac.opens.length < answersAfter) throw err;
      return { alert: null, otherInFront: null, document: null, title: "Day" };
    },
  });
  Object.assign(app as MacosAppApi, {
    outOfProcess: () => true,
    bundleId: "com.example.Probe",
  });
  const { registry } = macosToolRegistry(app, (tools) => [createMacRunTool(tools)]);
  return registry.invokeTool("mac-run", { script: "open Probe" });
}

beforeEach(() => {
  mac.opens = [];
  resetMacosDesktopState();
  forgetLastMacApp();
});

it("opens an app again that was quitting when it was asked to open", async () => {
  const reply = await openProbe(failure(FAILURE_CODES.MACOS_APP_NOT_RUNNING), 2);
  expect(JSON.stringify(reply)).not.toContain("answers nothing");
  expect(mac.opens).toEqual([false, true]);
});

it.each([
  ["quits again after its new start", FAILURE_CODES.MACOS_APP_NOT_RUNNING, 2],
  ["fails in another way", FAILURE_CODES.MACOS_APP_RPC_ERROR, 1],
])("tells of an app that %s", async (_name, code, opens) => {
  const reply = await openProbe(failure(code), 9).catch((err: Error) => err.message);
  expect(JSON.stringify(reply)).toContain("answers nothing");
  expect(mac.opens).toHaveLength(opens);
});
