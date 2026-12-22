/**
 * Vega touch: the touchscreen check that gates every gesture, and the `inputd-cli`
 * scripts the gestures run. The scripts run under a local `/bin/sh` with a stand-in
 * `inputd-cli`, so the shell arithmetic (pixel mapping) is what the tests check.
 */
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getFailureSignal } from "@argent/registry";

const execFileAsync = promisify(execFile);

let bin = "";
let calls = "";
let inputDevices = "";
let shellCalls = 0;
let probeFails = false;
vi.mock("../src/utils/vega-bridge", () => ({
  vegaShell: async (_serial: string, script: string) => {
    shellCalls += 1;
    if (script === "cat /proc/bus/input/devices") {
      if (probeFails) throw new Error("device offline");
      return inputDevices;
    }
    const { stdout } = await execFileAsync("/bin/sh", ["-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls },
    });
    return stdout;
  },
}));
vi.mock("../src/utils/vega-vvd", () => ({ discoverVegaConsolePort: async () => 5554 }));

import {
  __resetVegaTouchCacheForTests,
  assertVegaTouch,
  hasMultiTouchInput,
  injectVegaStrokes,
  injectVegaTap,
  injectVegaTrain,
  flingEnd,
  vegaTouchWorks,
} from "../src/utils/vega-input";
import { gestureTapTool } from "../src/tools/gesture-tap";
import { __primeDepCacheForTests } from "../src/utils/check-deps";

// Excerpts of /proc/bus/input/devices, one block per device.
// The SDK VVD (arm64 shell): a virtio touchscreen, one 64-bit word.
const VVD =
  'N: Name="virtio_input_multi_touch_1"\n' +
  "S: Sysfs=/devices/platform/3f000000.pcie/pci0000:00/0000:00:05.0/virtio12/input/input0\n" +
  "B: EV=2b\nB: ABS=6f3800000000007\n";
// An armv7 image on a 64-bit kernel: the shell reads 32-bit words.
const ARMV7 =
  'N: Name="Multitouch Touchscreen 0"\n' +
  "S: Sysfs=/devices/platform/10000.pci/pci0000:00/0000:00:1f.0/virtio34/input/input3\n" +
  "B: PROP=2\nB: EV=b\nB: ABS=2608000 3\n";
// A Fire TV: remote keys, and multi-touch only on the software devices for injection.
const TV_ONLY =
  'N: Name="inputmgr-key-injection"\nS: Sysfs=/devices/virtual/input/input2\nB: EV=3\n\n' +
  'N: Name="inputmgr-touch-injection"\nS: Sysfs=/devices/virtual/input/input6\n' +
  "B: EV=b\nB: ABS=2658000 3\n\n" +
  'N: Name="inputd-virtual-mt"\nS: Sysfs=/devices/virtual/input/input8\nB: ABS=2658000 0\n';

// $SIZE_OUT replaces the size line; $INPUTD_RC fails every injection.
const INPUTD = `#!/bin/sh
case "$1" in
  get_screen_size) echo "\${SIZE_OUT:-1920 x 1080}" ;;
  *) echo "inputd-cli $*" >> "$CALLS"; exit "\${INPUTD_RC:-0}" ;;
esac
`;

async function recorded(): Promise<string[]> {
  return (await readFile(calls, "utf-8").catch(() => "")).split("\n").filter(Boolean);
}

beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "vega-touch-bin-"));
  await writeFile(join(bin, "inputd-cli"), INPUTD);
  await chmod(join(bin, "inputd-cli"), 0o755);
});

afterAll(async () => {
  await rm(bin, { recursive: true, force: true });
});

beforeEach(() => {
  calls = join(bin, `calls-${process.hrtime.bigint()}`);
  __resetVegaTouchCacheForTests();
  inputDevices = VVD;
  probeFails = false;
  shellCalls = 0;
  delete process.env.SIZE_OUT;
  delete process.env.INPUTD_RC;
});

describe("hasMultiTouchInput", () => {
  it("finds the multi-touch axes in a 64-bit and in a 32-bit bitmap", () => {
    expect(hasMultiTouchInput(VVD)).toBe(true);
    expect(hasMultiTouchInput(ARMV7)).toBe(true);
  });

  it("finds none on a Fire TV, whose multi-touch devices are software injectors", () => {
    expect(hasMultiTouchInput(TV_ONLY)).toBe(false);
    expect(hasMultiTouchInput("")).toBe(false);
  });
});

describe("the touch gate", () => {
  it("refuses a device without a touchscreen, with a tv-remote hint", async () => {
    inputDevices = TV_ONLY;
    const err = await assertVegaTouch("vega-TV01", "gesture-tap").catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/no touchscreen input.*tv-remote/s);
    expect(getFailureSignal(err)?.error_kind).toBe("unsupported");
  });

  it("probes a device once, then answers from the cache", async () => {
    await expect(vegaTouchWorks("vega-TV01")).resolves.toBe(true);
    await expect(vegaTouchWorks("vega-TV01")).resolves.toBe(true);
    expect(shellCalls).toBe(1);
  });

  it("does not cache a failed probe", async () => {
    probeFails = true;
    await expect(vegaTouchWorks("vega-TV01")).rejects.toThrow(/offline/);
    probeFails = false;
    await expect(vegaTouchWorks("vega-TV01")).resolves.toBe(true);
  });
});

describe("touch scripts", () => {
  it("maps the far edge to the last pixel, not one past it", async () => {
    await injectVegaTap("vega-TV01", 1, 1);
    await injectVegaTap("vega-TV01", 0, 0);
    expect(await recorded()).toEqual([
      "inputd-cli touch 1919 1079 short",
      "inputd-cli touch 0 0 short",
    ]);
  });

  it("holds each touch of a double tap briefly, so the recognizer pairs them", async () => {
    await injectVegaTap("vega-TV01", 0.5, 0.5, 2);
    expect(await recorded()).toEqual([
      "inputd-cli touch 959 539 --holdDuration 50",
      "inputd-cli touch 959 539 --holdDuration 50",
    ]);
  });

  it("plays every stroke of a gesture in one shell round trip", async () => {
    const stroke = [
      { from: { x: 0.4, y: 0.5 }, to: { x: 0.5, y: 0.4 } },
      { from: { x: 0.6, y: 0.5 }, to: { x: 0.5, y: 0.6 } },
    ];
    await injectVegaStrokes("vega-TV01", [stroke, stroke, stroke]);
    expect(shellCalls).toBe(1);
    expect(await recorded()).toHaveLength(3);
  });
});

describe("touch failures", () => {
  it("fails when inputd-cli cannot inject, instead of reporting a tap", async () => {
    process.env.INPUTD_RC = "1";
    await expect(injectVegaTap("vega-TV01", 0.5, 0.5)).rejects.toThrow(/could not inject/);
  });

  it("reads the size from its `W x H` token when other digits come first", async () => {
    process.env.SIZE_OUT = "display 0: 1920 x 1080";
    await injectVegaTap("vega-TV01", 1, 1);
    expect(await recorded()).toEqual(["inputd-cli touch 1919 1079 short"]);
  });
});

describe("gesture-custom trains", () => {
  const down = { type: "Down" as const, x: 0.5, y: 0.5 };

  it("plays Down then Up at one point as one press and hold for the summed delays", async () => {
    await injectVegaTrain("vega-TV01", [down, { type: "Up", x: 0.5, y: 0.5, delayMs: 800 }]);
    expect(await recorded()).toEqual(["inputd-cli touch 959 539 --holdDuration 800"]);
  });

  it("plays a held Move at the Down point, then a move, as a long press, then a drag", async () => {
    await injectVegaTrain("vega-TV01", [
      down,
      { type: "Move", x: 0.5, y: 0.5, delayMs: 600 },
      { type: "Up", x: 0.5, y: 0.1 },
    ]);
    expect(await recorded()).toEqual([
      "inputd-cli swipe 959 539 959 107 --interval 2000 --delay-release --delay-start",
    ]);
  });

  it("refuses two fingers held still, which inputd-cli cannot play", async () => {
    const two = { x2: 0.6, y2: 0.6 };
    await expect(
      injectVegaTrain("vega-TV01", [
        { ...down, ...two },
        { type: "Up", x: 0.5, y: 0.5, ...two },
      ])
    ).rejects.toThrow(/cannot hold two fingers still/);
  });

  it("refuses a train that ends with a finger still down", async () => {
    await expect(
      injectVegaTrain("vega-TV01", [down, { type: "Move", x: 0.6, y: 0.6 }])
    ).rejects.toThrow(/must start with Down and end with Up/);
  });
});

describe("gesture-tap on Vega", () => {
  it("refuses a device without a touchscreen before it injects anything", async () => {
    __primeDepCacheForTests(["vega-bridge"]);
    inputDevices = TV_ONLY;
    await expect(
      gestureTapTool.execute!({}, { udid: "vega-TV01", x: 0.5, y: 0.5 } as never)
    ).rejects.toThrow(/no touchscreen input/);
    expect(await recorded()).toEqual([]);
  });

  it("taps a device with a touchscreen", async () => {
    __primeDepCacheForTests(["vega-bridge"]);
    await expect(
      gestureTapTool.execute!({}, { udid: "vega-TV01", x: 0.5, y: 0.5 } as never)
    ).resolves.toMatchObject({ tapped: true });
    expect(await recorded()).toEqual(["inputd-cli touch 959 539 short"]);
  });
});

describe("flingEnd", () => {
  it("stretches a short fling along its direction, so it reaches a fling speed", () => {
    const end = flingEnd({ x: 0.8, y: 0.34 }, { x: 0.95, y: 0.34 });
    expect(end.y).toBeCloseTo(0.34);
    expect(end.x).toBeGreaterThan(0.95);
  });

  it("keeps a stretched fling on the screen", () => {
    const end = flingEnd({ x: 0.5, y: 0.1 }, { x: 0.5, y: 0.05 });
    expect(end).toEqual({ x: 0.5, y: 0 });
  });

  it("leaves a long fling as it is", () => {
    expect(flingEnd({ x: 0.5, y: 0.9 }, { x: 0.5, y: 0.2 })).toEqual({ x: 0.5, y: 0.2 });
  });
});
