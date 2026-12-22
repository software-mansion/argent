import { describe, it, expect, vi, beforeEach } from "vitest";

// A remote foldable is folded by `argent-cloud fold --json`, which answers once
// the device has handed over to the other panel. These tests pin the argv and
// the result an agent reads, which has the shape of a local iOS fold.
const calls: Array<{ cmd: string; args: readonly string[] }> = [];
let reply: { stdout: string } | { error: string } | "hang" = { stdout: "" };
/** What `argent-cloud simctl list devices --json` answers: the device type of every udid. */
let listed: Record<string, string> = {};
/** Runs as the device listing is asked for. */
let onListing: () => void = () => {};

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: readonly string[],
      _opts: unknown,
      cb?: (err: Error | null, out?: { stdout: string; stderr: string }) => void
    ) => {
      const callback = typeof _opts === "function" ? _opts : cb!;
      if (args[0] === "simctl") {
        onListing();
        const devices = Object.entries(listed).map(([udid, deviceTypeIdentifier]) => ({
          udid,
          name: udid,
          state: "Booted",
          deviceTypeIdentifier,
        }));
        callback(null, { stdout: JSON.stringify({ devices: { runtime: devices } }), stderr: "" });
        return;
      }
      calls.push({ cmd, args });
      if (reply === "hang") {
        // As execFile does with a `signal`: the child is killed when it aborts.
        const signal = (_opts as { signal?: AbortSignal }).signal;
        signal?.addEventListener("abort", () =>
          callback(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
        );
        return;
      }
      if ("error" in reply) {
        callback(Object.assign(new Error("exit 1"), { stderr: reply.error }));
      } else {
        callback(null, { stdout: reply.stdout, stderr: "" });
      }
    },
  };
});

const holds: number[] = [];
vi.mock("../src/utils/timing", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/timing")>("../src/utils/timing");
  return {
    ...actual,
    sleepOrAbort: async (ms: number) => {
      holds.push(ms);
      return true;
    },
  };
});

vi.mock("../src/utils/check-deps", () => ({ ensureDeps: async () => {} }));

import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { foldTool } from "../src/tools/fold";
import { INPUT_READY_HOLD_MID_ANGLE_MS, INPUT_READY_HOLD_MS } from "../src/utils/foldable";

const UDID = "B6C52FD4-5408-402B-9369-EF7C66B98E6F";
const REMOTE = `remote:${UDID}`;

function fold(params: { posture?: "closed" | "half-open" | "open"; angle?: number }) {
  return foldTool.execute!({}, { udid: REMOTE, ...params });
}

beforeEach(() => {
  listed = {};
  onListing = () => {};
  calls.length = 0;
  holds.length = 0;
});

describe("fold on a remote simulator", () => {
  it("needs no simulator-server of its own", () => {
    expect(foldTool.services!({ udid: REMOTE, posture: "open" })).toEqual({});
  });

  it("folds through argent-cloud and names the panel the device renders to", async () => {
    reply = { stdout: '{"hinge_angle":180.0,"live_screen":3}\n' };

    const result = await fold({ posture: "open" });

    expect(calls).toEqual([{ cmd: "argent-cloud", args: ["fold", UDID, "open", "--json"] }]);
    expect(result).toEqual({
      activeScreen: 3,
      screen: { id: 3, panel: "inner panel" },
      posture: "open",
      hingeAngle: 180,
    });
    expect(holds).toEqual([INPUT_READY_HOLD_MS]);
  });

  it("passes an angle on in degrees and holds longer short of a stop", async () => {
    reply = { stdout: '{"hinge_angle":90.0,"live_screen":3}' };

    const result = await fold({ angle: 90 });

    expect(calls[0]!.args).toEqual(["fold", UDID, "90", "--json"]);
    expect(result).toEqual({
      activeScreen: 3,
      screen: { id: 3, panel: "inner panel" },
      hingeAngle: 90,
    });
    expect(holds).toEqual([INPUT_READY_HOLD_MID_ANGLE_MS]);
  });

  it("falls back to the cover panel and passes the warning on when the panel is unknown", async () => {
    reply = {
      stdout: '{"hinge_angle":0.0,"live_screen":null,"warning":"the host could not tell"}',
    };

    const result = await fold({ posture: "closed" });

    expect(result).toEqual({
      activeScreen: 1,
      screen: { id: 1, panel: "cover panel" },
      posture: "closed",
      hingeAngle: 0,
      warning: "the host could not tell",
    });
  });

  it("fails in the runner's words for a device that is not foldable", async () => {
    reply = { error: "the hinge can only be moved on a foldable iOS simulator" };

    await expect(fold({ posture: "open" })).rejects.toThrow(
      "the hinge can only be moved on a foldable iOS simulator"
    );
  });

  it("fails when the cloud client prints something other than a fold", async () => {
    reply = { stdout: "{}" };

    await expect(fold({ posture: "open" })).rejects.toThrow(
      "argent cloud fold printed something other than a fold"
    );
  });

  it("does not move the hinge for a call already cancelled", async () => {
    reply = { stdout: '{"hinge_angle":180.0,"live_screen":3}' };

    const cancelled = foldTool.execute!({}, { udid: REMOTE, posture: "open" }, {
      signal: AbortSignal.abort(),
    } as never);

    await expect(cancelled).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  // The MCP adapter gives any other call 30 s and sends it again, and a
  // remote fold may take longer than that.
  it("is not a call the MCP adapter times out and repeats", () => {
    expect(foldTool.longRunning).toBe(true);
  });

  it("stops waiting for argent-cloud when the call is cancelled", async () => {
    reply = "hang";
    const controller = new AbortController();

    const pending = foldTool.execute!({}, { udid: REMOTE, posture: "open" }, {
      signal: controller.signal,
    } as never);
    const settled = pending.then(
      () => "resolved",
      () => "rejected"
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();

    const outcome = await Promise.race([
      settled,
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 200)),
    ]);
    expect(outcome).toBe("rejected");
  });

  it("classifies what argent-cloud refuses as a local fold's failures are", async () => {
    const codeOf = async (error: string) => {
      reply = { error };
      const failure = await fold({ posture: "open" }).catch((err: unknown) => err);
      return getFailureSignal(failure)?.error_code;
    };
    const refusal = "the hinge can only be moved on a foldable iOS simulator";

    // The runner lists the device as a type that has no hinge.
    listed = { [UDID]: "com.apple.CoreSimulator.SimDeviceType.iPhone-18" };
    expect(await codeOf(refusal)).toBe(FAILURE_CODES.IOS_FOLD_UNSUPPORTED);

    listed = { [UDID]: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo" };
    expect(await codeOf("fold: timed out")).toBe(FAILURE_CODES.IOS_FOLD_FAILED);
    listed = {};
    expect(await codeOf("unrecognized subcommand 'fold'")).toBe(FAILURE_CODES.IOS_FOLD_FAILED);
  });

  it("says so when the runner names no panel and gives no reason", async () => {
    reply = { stdout: '{"hinge_angle":180.0,"live_screen":null}' };

    const result = await fold({ posture: "open" });

    expect(result).toMatchObject({ activeScreen: 1 });
    expect((result as { warning?: string }).warning).toMatch(/cover panel/);
  });

  it("reports a cancelled fold as cancelled, not by what argent-cloud refused", async () => {
    reply = { error: "fold: timed out" };
    const controller = new AbortController();
    // The cancel lands while the device is looked up to classify the refusal.
    onListing = () => controller.abort();

    const failure = await foldTool.execute!({}, { udid: REMOTE, posture: "open" }, {
      signal: controller.signal,
    } as never).catch((err: unknown) => err);

    expect(getFailureSignal(failure)).toBeNull();
    expect((failure as Error).name).toBe("AbortError");
  });
});
