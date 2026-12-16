/**
 * A live recording holds the device of its `udid` from start to finish: one
 * recording per device, the status bar pinned as a replay pins it, and the
 * hold released at the finish, a restart, an eviction, or a lapse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Registry, type ToolContext, type ToolDefinition } from "@argent/registry";

const statusBar = vi.hoisted(() => ({
  pinned: [] as string[],
  restored: [] as string[],
  /** Pins and restores in order. */
  events: [] as string[],
  onRestore: undefined as (() => void) | undefined,
  /** Makes every pin fail, as a broken adb or simctl does. */
  failPins: false,
  /** The simulator has a status bar override the user set, which a pin keeps. */
  userOverride: false,
}));
const hasBar = (id: string) => id.startsWith("emulator-") || /^[0-9A-F-]{36}$/i.test(id);
// Replaces the suite-wide stub (test/setup/stub-status-bar.ts) with one that records.
vi.unmock("../../src/utils/status-bar");
vi.mock("../../src/utils/status-bar", () => ({
  pinStatusBar: vi.fn(async (device: { id: string }) => {
    statusBar.pinned.push(device.id);
    statusBar.events.push("pin");
    return !statusBar.failPins && !statusBar.userOverride && hasBar(device.id);
  }),
  hasStatusBar: vi.fn(async (device: { id: string }) => hasBar(device.id)),
  keepsUserStatusBar: vi.fn(async () => statusBar.userOverride),
  restoreStatusBar: vi.fn(async (device: { id: string }) => {
    statusBar.onRestore?.();
    statusBar.restored.push(device.id);
    statusBar.events.push("restore");
    return true;
  }),
}));

const macos = vi.hoisted(() => ({ refusal: null as string | null }));
vi.mock("../../src/utils/capability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/capability")>()),
  macosAppsUnavailableReason: () => macos.refusal,
}));

import { createRunFlowTool } from "../../src/tools/flows/flow-run";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import {
  __resetRecordingsForTesting,
  getRecordingSession,
  MAX_RECORDINGS,
} from "../../src/tools/flows/flow-utils";
import { CAPTURE_HOLD_MS, DeviceInUseError } from "../../src/utils/device-claims";
import { holdStatusBar } from "../../src/utils/status-bar-pins";
import { releaseAllRecordingDevices } from "../../src/tools/flows/recording-device";

const EMU = "emulator-5554";
const OTHER = "emulator-5556";
const SIM = "11111111-2222-3333-4444-555555555555";

let root: string;

beforeEach(async () => {
  __resetRecordingsForTesting();
  statusBar.pinned = [];
  statusBar.restored = [];
  statusBar.events = [];
  statusBar.failPins = false;
  statusBar.userOverride = false;
  statusBar.onRestore = undefined;
  macos.refusal = null;
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rec-device-")));
});

afterEach(async () => {
  vi.useRealTimers();
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

const file = (name: string) => path.join(root, ".argent", "e2e", `${name}.yaml`);

function start(
  name: string,
  udid: string,
  extra: Record<string, unknown> = {},
  ctx?: Partial<ToolContext>
) {
  return flowStartRecordingTool.execute(
    {},
    { name, project_root: root, udid, executionPrerequisite: "on the home screen", ...extra },
    ctx as ToolContext | undefined
  );
}

function finish(name: string) {
  return flowFinishRecordingTool.execute({}, { name, project_root: root });
}

function registry(): Registry {
  const registry = new Registry();
  registry.registerTool(createRunFlowTool(registry));
  registry.registerTool(createFlowAddStepTool(registry));
  registry.registerTool({
    id: "list-devices",
    description: "",
    zodSchema: z.object({}),
    services: () => ({}),
    execute: async () => ({ devices: [] }),
  });
  return registry;
}

function addStep(reg: Registry, name: string, udid: string, step: string) {
  const tool = reg.getTool("e2e-add-step") as unknown as ToolDefinition<
    Record<string, unknown>,
    { message: string; recorded?: string }
  >;
  // No tree after the step: its read waits on timers that some tests fake.
  return tool.execute({}, { name, project_root: root, udid, step, tree: false });
}

describe("e2e-start-recording takes its device", () => {
  it("lets one of two concurrent starts on a device win and leaves the loser's file alone", async () => {
    const results = await Promise.allSettled([start("a", EMU), start("b", EMU)]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const winner = results[0].status === "fulfilled" ? "a" : "b";
    const loser = winner === "a" ? "b" : "a";
    const reason = (lost[0] as PromiseRejectedResult).reason;
    // The HTTP layer answers a DeviceInUseError with 409, as it answers a claimed device.
    expect(reason).toBeInstanceOf(DeviceInUseError);
    expect(String(reason)).toContain(
      `Device ${EMU} is bound to the live recording "${winner}". Finish it first, or use a different device.`
    );
    await expect(fs.access(file(loser))).rejects.toThrow();
    expect(await getRecordingSession(root, loser)).toBeUndefined();
    // The device is pinned once, for the winner.
    expect(statusBar.pinned).toEqual([EMU]);
  });

  it("refuses another spelling of a bound simulator id", async () => {
    await start("a", SIM);
    await expect(start("b", SIM.toLowerCase())).rejects.toThrow(
      /is bound to the live recording "a"/
    );
  });

  it("names the device and the pin in its answer, and no pin where nothing was pinned", async () => {
    expect((await start("a", EMU)).message).toBe(
      `Started recording "a" e2e test on ${EMU}. The status bar is pinned until e2e-finish-recording.`
    );
    expect((await start("web", "chromium-cdp-9222")).message).toBe(
      `Started recording "web" e2e test on chromium-cdp-9222.`
    );
  });

  it("refuses a Mac app id with the flag off and a device requires excludes, before the file changes", async () => {
    await fs.mkdir(path.dirname(file("kept")), { recursive: true });
    const kept = "version: 3\nsteps:\n  - echo: kept\n";
    await fs.writeFile(file("kept"), kept);

    macos.refusal = "the macos-apps flag is off";
    await expect(start("kept", "macos-app-com.example.notes")).rejects.toThrow(
      "Cannot run on macos-app-com.example.notes: the macos-apps flag is off"
    );

    await expect(start("kept", SIM, { requires: { platform: "android" } })).rejects.toThrow(
      /declares requires: \{ platform: \[android\] \}, which excludes device/
    );

    expect(await fs.readFile(file("kept"), "utf8")).toBe(kept);
    expect(await getRecordingSession(root, "kept")).toBeUndefined();
    expect(statusBar.pinned).toEqual([]);
  });
});

describe("the hold ends", () => {
  it("at the finish, with the status bar restored after the session is gone", async () => {
    await start("a", EMU);
    let sessionAtRestore: unknown = "unset";
    statusBar.onRestore = () => {
      void getRecordingSession(root, "a").then((s) => (sessionAtRestore = s));
    };
    const finished = await finish("a");
    expect(finished.message).toContain(`Released ${EMU}`);
    expect(statusBar.restored).toEqual([EMU]);
    await vi.waitFor(() => expect(sessionAtRestore).toBeUndefined());
    // Free for the next recording.
    await start("b", EMU);
  });

  it("not at a finish that fails: the retry restores", async () => {
    await start("a", EMU);
    await fs.writeFile(file("a"), "steps: [");
    await expect(finish("a")).rejects.toThrow();
    expect(statusBar.restored).toEqual([]);
    await expect(start("b", EMU)).rejects.toThrow(/is bound to the live recording "a"/);

    await fs.writeFile(file("a"), "version: 3\nexecutionPrerequisite: x\nsteps: []\n");
    await finish("a");
    expect(statusBar.restored).toEqual([EMU]);
  });

  it("at a restart on another device, and not at a restart on its own device", async () => {
    await start("a", EMU);
    await start("a", EMU);
    expect(statusBar.pinned).toEqual([EMU]);
    expect(statusBar.restored).toEqual([]);

    const restarted = await start("a", OTHER);
    expect(restarted.message).toContain(`It records on ${OTHER}.`);
    expect(statusBar.restored).toEqual([EMU]);
    expect(statusBar.pinned).toEqual([EMU, OTHER]);
    await start("b", EMU);
  });

  it("not at a restart on its own device when the project root is reached through a symlink", async () => {
    // The first start creates .argent/e2e, so its file resolves through the
    // link only after it exists: the restart must still find its own device.
    const real = path.join(root, "real");
    await fs.mkdir(real);
    const link = path.join(root, "link");
    await fs.symlink(real, link);
    const at = (name: string) =>
      flowStartRecordingTool.execute({}, { name, project_root: link, udid: EMU });
    await at("a");
    expect((await at("a")).restarted).toBe(true);
    expect(statusBar.pinned).toEqual([EMU]);
    await expect(at("b")).rejects.toThrow(/is bound to the live recording "a"/);
  });

  it("when the recording is evicted over the cap", async () => {
    const serial = (i: number) => `emulator-${5554 + 2 * i}`;
    for (let i = 0; i <= MAX_RECORDINGS; i++) await start(`r${i}`, serial(i));
    expect(await getRecordingSession(root, "r0")).toBeUndefined();
    // Free at once, restored in the background. This start evicts r1 in turn.
    await start("next", serial(0));
    await vi.waitFor(() => expect(statusBar.restored).toEqual([serial(0), serial(1)]));
  });

  it("after 30 min without a recording call, and the next step line takes the device again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const reg = registry();
    await start("a", EMU);
    vi.advanceTimersByTime(CAPTURE_HOLD_MS - 1_000);
    // A call restarts the idle time.
    await addStep(reg, "a", EMU, "echo: one");
    vi.advanceTimersByTime(CAPTURE_HOLD_MS - 1_000);
    expect(statusBar.restored).toEqual([]);

    vi.advanceTimersByTime(2_000);
    await vi.waitFor(() => expect(statusBar.restored).toEqual([EMU]));
    await start("b", EMU);
    await expect(addStep(reg, "a", EMU, "echo: two")).rejects.toThrow(
      /is bound to the live recording "b"/
    );

    await finish("b");
    expect((await addStep(reg, "a", EMU, "echo: two")).message).toBe("Recorded step 2.");
    expect(statusBar.pinned).toEqual([EMU, EMU, EMU]);
    await finish("a");
    expect(statusBar.restored).toEqual([EMU, EMU, EMU]);
  });
});

describe("a pin that a replay shares", () => {
  it("survives a nested e2e-execute on the recording's device", async () => {
    await fs.mkdir(path.dirname(file("inner")), { recursive: true });
    await fs.writeFile(file("inner"), "version: 3\nsteps:\n  - echo: inner\n");
    const reg = registry();
    await start("a", EMU);

    const added = await addStep(
      reg,
      "a",
      EMU,
      `{ tool: e2e-execute, args: { name: inner, project_root: ${root} } }`
    );
    expect(added.recorded).toBeDefined();
    expect(statusBar.pinned).toEqual([EMU]);
    expect(statusBar.restored).toEqual([]);

    await finish("a");
    expect(statusBar.restored).toEqual([EMU]);
  });

  it("survives a nested e2e-execute of a version 1 test on the recording's simulator", async () => {
    // The version 2 runner pins and restores the bar without a hold.
    await fs.mkdir(path.dirname(file("old")), { recursive: true });
    await fs.writeFile(file("old"), "version: 1\nsteps:\n  - echo: old\n");
    const reg = registry();
    await start("a", SIM);

    const added = await addStep(
      reg,
      "a",
      SIM,
      `{ tool: e2e-execute, args: { name: old, project_root: ${root} } }`
    );
    expect(added.recorded).toBeDefined();
    // Pinned again after the version 2 runner's restore.
    expect(statusBar.events).toEqual(["pin", "pin", "restore", "pin"]);

    await finish("a");
    expect(statusBar.events.at(-1)).toBe("restore");
  });

  it("is restored once, by the last of its holders", async () => {
    const device = { id: EMU, platform: "android" } as Parameters<typeof holdStatusBar>[0];
    const [first, second] = await Promise.all([holdStatusBar(device), holdStatusBar(device)]);
    expect(statusBar.pinned).toEqual([EMU]);
    await first!();
    await first!();
    expect(statusBar.restored).toEqual([]);
    await second!();
    expect(statusBar.restored).toEqual([EMU]);
    // The next hold pins again.
    await (await holdStatusBar(device))!();
    expect(statusBar.pinned).toEqual([EMU, EMU]);
  });
});

describe("a start that goes wrong", () => {
  it("pins at the restart after a start cancelled before its pin", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    await start("a", EMU, {}, { signal: cancelled.signal });
    expect(statusBar.pinned).toEqual([]);

    expect((await start("a", EMU)).message).toContain("The status bar is pinned");
    expect(statusBar.pinned).toEqual([EMU]);
  });

  it("says that a pin failed, and tries it again at the next step", async () => {
    statusBar.failPins = true;
    expect((await start("a", EMU)).message).toBe(
      `Started recording "a" e2e test on ${EMU}. The status bar could not be pinned, so a ` +
        `recorded snapshot sees the live clock. The next e2e-add-step \`step\` tries again.`
    );
    const reg = registry();
    await addStep(reg, "a", EMU, "echo: one");
    expect(statusBar.pinned).toEqual([EMU, EMU]);

    statusBar.failPins = false;
    await addStep(reg, "a", EMU, "echo: two");
    await addStep(reg, "a", EMU, "echo: three");
    // Pinned at the third try, and kept from there.
    expect(statusBar.pinned).toEqual([EMU, EMU, EMU]);
    await finish("a");
    expect(statusBar.restored).toEqual([EMU]);
  });

  it("keeps the user's own override without calling it a failed pin or retrying it", async () => {
    statusBar.userOverride = true;
    expect((await start("a", SIM)).message).toBe(`Started recording "a" e2e test on ${SIM}.`);
    const reg = registry();
    await addStep(reg, "a", SIM, "echo: one");
    await addStep(reg, "a", SIM, "echo: two");
    expect(statusBar.pinned).toEqual([SIM]);
    await finish("a");
    expect(statusBar.restored).toEqual([]);
  });

  it("pins at the next step after a start cancelled before its pin", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    await start("a", EMU, {}, { signal: cancelled.signal });
    await addStep(registry(), "a", EMU, "echo: one");
    expect(statusBar.pinned).toEqual([EMU]);
    await finish("a");
    expect(statusBar.restored).toEqual([EMU]);
  });

  it.each([
    ["on another device", OTHER],
    ["on its own device", EMU],
  ])(
    "keeps the hold rules when the discarded take's shutdown fails at a restart %s",
    async (_, to) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await fs.mkdir(path.dirname(file("login")), { recursive: true });
      await fs.writeFile(
        file("login"),
        "version: 3\nsteps:\n  - echo: in\nshutdown:\n  - echo: out\n"
      );
      const reg = registry();
      await start("a", EMU);
      await addStep(reg, "a", EMU, "run: login");
      const failing = {
        emitProgress: () => {
          throw new Error("progress sink gone");
        },
      };
      await expect(start("a", to, {}, failing)).rejects.toThrow("progress sink gone");

      // The restart holds its device; a restart elsewhere frees the old one.
      await expect(start("b", to)).rejects.toThrow(/is bound to the live recording "a"/);
      if (to !== EMU) {
        await start("b", EMU);
        await finish("b");
      }
      expect(statusBar.pinned.filter((id) => id === to)).not.toEqual([]);

      // And it lapses.
      vi.advanceTimersByTime(CAPTURE_HOLD_MS + 1_000);
      await vi.waitFor(() => expect(statusBar.restored).toContain(to));
      await start("c", to);
    }
  );

  it("takes no device after the shutdown released them", async () => {
    await start("a", EMU);
    await releaseAllRecordingDevices();
    expect(statusBar.restored).toEqual([EMU]);
    await expect(start("b", OTHER)).rejects.toThrow("The tool-server is shutting down.");
    expect(statusBar.pinned).toEqual([EMU]);
  });
});
