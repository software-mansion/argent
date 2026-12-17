import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, Registry } from "@argent/registry";
import type { UiTree, UiTreeNode } from "../src/tools/ui-tree/index";

let screens: (UiTree | Error)[];
let checks = 0;
let reads = 0;
let checkDelayMs = 0;
vi.mock("../src/tools/ui-tree/ios", () => ({
  adaptAxTree: (tree: UiTree) => tree,
}));
vi.mock("../src/utils/ios-devices", async () => {
  const actual = await vi.importActual<object>("../src/utils/ios-devices");
  return { ...actual, isTvOsSimulator: async () => false };
});

import { readPendingOpenPrompt, reportingPendingAlert } from "../src/tools/open-url/pending-alert";

const device = { platform: "ios", id: "SIM" } as unknown as DeviceInfo;
function screenAfterOpen(): UiTree {
  const screen = screens[Math.min(Math.max(checks - 1, 0), screens.length - 1)]!;
  if (screen instanceof Error) throw screen;
  return screen;
}

const registry = {
  resolveService: async () => ({
    foregroundApp: async (timeoutMs = 5_000) => {
      checks++;
      await sleep(Math.min(checkDelayMs, timeoutMs));
      if (checkDelayMs > timeoutMs) throw new Error("ax-service query timed out: foreground_app");
      return { bundleId: "com.apple.Preferences", alertVisible: !!screenAfterOpen().alertVisible };
    },
    tree: async () => {
      reads++;
      return screenAfterOpen();
    },
  }),
} as unknown as Registry;
const openUrl = reportingPendingAlert(registry, {
  handler: async (_services, params) => ({ opened: true, url: params.url }),
});

function node(type: string, props: Partial<UiTreeNode> = {}, children: UiTreeNode[] = []) {
  const role = type === "Button" ? "AXButton" : type === "StaticText" ? "AXStaticText" : "AXGroup";
  return { type, role, frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 }, ...props, children };
}

function tree(roots: UiTreeNode[], extra: Partial<UiTree> = {}): UiTree {
  return {
    schemaVersion: 1,
    source: "ax-service",
    roots,
    truncated: false,
    unsupportedFields: [],
    ...extra,
  };
}

const title = "Open in “LinkDemo”?";
function systemAlert(alertTitle: string): UiTree {
  return tree(
    [
      node("Other", { label: " ", bundleId: "com.apple.springboard" }, [
        node("Application", { covered: true }),
        node("Application", {}, [
          node("Group", { label: alertTitle }, [
            node("StaticText", { label: alertTitle }),
            node("Button", { label: "Cancel" }),
            node("Button", { label: "Open" }),
          ]),
        ]),
      ]),
    ],
    { alertVisible: true, foregroundApp: "com.apple.Preferences" }
  );
}

const openPrompt = systemAlert(title);

const targetApp = tree([node("Application", { label: "LinkDemo" })], {
  foregroundApp: "com.argent.linkdemo",
});

const open = (url: string) => openUrl.handler({}, { udid: "SIM", url }, device);

beforeEach(() => {
  checks = 0;
  reads = 0;
  checkDelayMs = 0;
});

describe("open-url pending system prompt", () => {
  it("reports an Open in prompt instead of opened: true", async () => {
    screens = [openPrompt];
    const result = await open("linkdemo://x");
    expect(result).toMatchObject({
      opened: false,
      pendingAlert: { title, buttons: ["Cancel", "Open"] },
    });
    expect(result).toMatchObject({ note: expect.stringMatching(/gesture-tap.*describe/) });
  });

  it("reports a prompt that shows after the first checks", async () => {
    screens = [targetApp, targetApp, openPrompt];
    expect(await open("linkdemo://x")).toMatchObject({ opened: false, pendingAlert: { title } });
  });

  it("reports a prompt when the screen check answers after the poll window", async () => {
    screens = [openPrompt];
    checkDelayMs = 700;
    expect(await open("linkdemo://x")).toMatchObject({ opened: false, pendingAlert: { title } });
  });

  it("keeps opened: true when no prompt shows, without reading the tree", async () => {
    screens = [targetApp];
    expect(await open("linkdemo://x")).toEqual({ opened: true, url: "linkdemo://x" });
    expect(reads).toBe(0);
  });

  it("keeps opened: true when the screen cannot be read", async () => {
    screens = [new Error("ax-service unavailable")];
    expect(await open("linkdemo://x")).toEqual({ opened: true, url: "linkdemo://x" });
  });

  it("ignores a system alert other than an Open in prompt", async () => {
    screens = [systemAlert("“LinkDemo” Would Like to Send You Notifications")];
    expect(await open("linkdemo://x")).toEqual({ opened: true, url: "linkdemo://x" });
  });

  it("leaves a call with bundleId to its own in-front check, with no wait", async () => {
    screens = [openPrompt];
    const result = await openUrl.handler(
      {},
      { udid: "SIM", url: "linkdemo://x", bundleId: "com.argent.linkdemo" },
      device
    );
    expect(result).toEqual({ opened: true, url: "linkdemo://x" });
    expect(checks).toBe(0);
  });

  it("reads the prompt once, with no wait, for the in-front check of a call with bundleId", async () => {
    screens = [openPrompt];
    expect(await readPendingOpenPrompt(registry, "linkdemo://x", device)).toEqual({
      title,
      buttons: ["Cancel", "Open"],
    });
    expect(checks).toBe(0);
    expect(reads).toBe(1);
    expect(await readPendingOpenPrompt(registry, "https://example.com", device)).toBeUndefined();
    expect(reads).toBe(1);
  });

  it("does not read the screen for web URLs", async () => {
    expect(await open("https://example.com")).toEqual({ opened: true, url: "https://example.com" });
    expect(checks).toBe(0);
  });
});
