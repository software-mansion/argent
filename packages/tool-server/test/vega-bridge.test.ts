import { beforeEach, describe, expect, it, vi } from "vitest";

// Which binaries the host has: `adb` (platform-tools), `vda` on PATH, or `vda` only
// through the Vega SDK's `vega which vda`.
let adbPath: string | null = null;
let vdaOnPath: string | null = null;
let vegaPath: string | null = null;
let whichVdaOut = "";
vi.mock("../src/utils/android-binary", () => ({
  resolveAndroidBinary: async () => adbPath,
}));
vi.mock("../src/utils/command-on-path", () => ({
  commandOnPath: async (name: string) => (name === "vda" ? vdaOnPath : null),
}));
vi.mock("../src/utils/vega-cli", () => ({
  resolveVegaBinary: async () => vegaPath,
}));

// Every spawned command, and what it prints.
const spawned: Array<{ file: string; args: string[] }> = [];
let stdout: string | Buffer = "";
vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out: { stdout: string | Buffer; stderr: string }) => void
  ) => {
    spawned.push({ file, args });
    const out = file.endsWith("vega") && args[0] === "which" ? whichVdaOut : stdout;
    cb(null, { stdout: out, stderr: "" });
  },
}));

import {
  __resetVegaBridgeCacheForTests,
  resolveVegaBridge,
  vegaForward,
  vegaShellBinary,
} from "../src/utils/vega-bridge";

beforeEach(() => {
  __resetVegaBridgeCacheForTests();
  adbPath = null;
  vdaOnPath = null;
  vegaPath = null;
  whichVdaOut = "";
  stdout = "";
  spawned.length = 0;
});

describe("resolveVegaBridge", () => {
  it("prefers adb", async () => {
    adbPath = "/sdk/platform-tools/adb";
    vdaOnPath = "/usr/local/bin/vda";
    await expect(resolveVegaBridge()).resolves.toEqual({
      path: "/sdk/platform-tools/adb",
      flavor: "adb",
    });
  });

  it("falls back to the SDK's vda through `vega which vda`", async () => {
    vegaPath = "/home/u/vega/bin/vega";
    whichVdaOut = "/home/u/vega/sdk/2.0/bin/vda\n";
    await expect(resolveVegaBridge()).resolves.toEqual({
      path: "/home/u/vega/sdk/2.0/bin/vda",
      flavor: "vda",
    });
  });

  it("is null without adb, vda and the Vega SDK", async () => {
    await expect(resolveVegaBridge()).resolves.toBeNull();
  });
});

describe("commands that vda lacks", () => {
  it("streams binary output with `shell` on vda, `exec-out` on adb", async () => {
    vdaOnPath = "/usr/local/bin/vda";
    stdout = Buffer.from([0x89, 0x50]);
    await vegaShellBinary("S", "cat x");
    __resetVegaBridgeCacheForTests();
    adbPath = "/sdk/adb";
    await vegaShellBinary("S", "cat x");
    expect(spawned.map((s) => s.args[2])).toEqual(["shell", "exec-out"]);
  });

  it("lets the client pick the forwarded host port", async () => {
    adbPath = "/sdk/adb";
    stdout = "41234\n";
    await expect(vegaForward("S", 8383)).resolves.toBe(41234);
    expect(spawned[0]?.args).toEqual(["-s", "S", "forward", "tcp:0", "tcp:8383"]);
  });
});
