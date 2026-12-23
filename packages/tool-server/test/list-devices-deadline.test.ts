import { describe, it, expect, vi, afterEach } from "vitest";
import {
  withDeadline,
  BRANCH_DEADLINE_MS,
  EXTERNAL_FOLDABLE_BUDGET_MS,
} from "../src/tools/devices/list-devices";
import { EXTERNAL_PROBE_TIMEOUT_MS } from "../src/utils/external-devices";
import {
  VEGA_DISCOVERY_PROBE_TIMEOUT_MS,
  VEGA_DISCOVERY_INFO_TIMEOUT_MS,
  VEGA_ADB_DEVICES_TIMEOUT_MS,
  VEGA_ADB_PROBE_TIMEOUT_MS,
} from "../src/utils/vega-devices";
import { VVD_PS_PROBE_TIMEOUT_MS } from "../src/utils/vega-process";
import { VEGA_WHICH_VDA_TIMEOUT_MS } from "../src/utils/vega-bridge";
import { ADB_DEVICES_TIMEOUT_MS, ENRICH_TIMEOUT_MS } from "../src/utils/adb";
import { HARMONY_LIST_TIMEOUT_MS, HDC_LIST_TIMEOUT_MS } from "../src/utils/harmony-devices";

// Guards the timeout/backstop ordering: the backstop must sit ABOVE every branch's
// FULL per-call worst case, or it stops being a last-resort and starts truncating a
// branch that would have completed — dropping a real device from the list. Each
// branch worst case is summed from the SAME exported timeout constants the code
// uses, so a future edit that bumps any of them past the backstop fails here loudly.
//
// The earlier version of this test counted only the two Vega *device* timeouts
// (list + info) and silently omitted the two serial `ps` probes the recovery path
// also runs — which made the asserted margin fictional. These sums now include them.
const MIN_MARGIN_MS = 3_000;

describe("discovery timeout vs backstop invariant", () => {
  it("the Vega branch's full worst case stays comfortably under the branch deadline", () => {
    // The recovery path runs, serially: the running-VVD `ps` probe, the adb probe
    // timeout, the `-d emulator-<port>` selector `ps` probe (inside runVegaDevice), and
    // the `device info` timeout.
    const vegaWorstCase =
      VEGA_DISCOVERY_PROBE_TIMEOUT_MS +
      2 * VVD_PS_PROBE_TIMEOUT_MS +
      VEGA_DISCOVERY_INFO_TIMEOUT_MS;
    expect(vegaWorstCase).toBeLessThan(BRANCH_DEADLINE_MS);
    // A real margin (not just "<"), so a slightly-slow-but-completing branch on a
    // loaded machine isn't cut off at the deadline.
    expect(BRANCH_DEADLINE_MS - vegaWorstCase).toBeGreaterThanOrEqual(MIN_MARGIN_MS);
  });

  it("the Vega adb-transport discovery, which runs alongside the VVD's, also fits", () => {
    // Resolving the client (`vega which vda` when `adb` is absent), one `devices`
    // call, then the concurrent per-transport probes.
    const vegaAdbWorstCase =
      VEGA_WHICH_VDA_TIMEOUT_MS + VEGA_ADB_DEVICES_TIMEOUT_MS + VEGA_ADB_PROBE_TIMEOUT_MS;
    expect(BRANCH_DEADLINE_MS - vegaAdbWorstCase).toBeGreaterThanOrEqual(MIN_MARGIN_MS);
  });

  it("the Android branch's full worst case stays comfortably under the branch deadline", () => {
    // One bounded `adb devices` call, then concurrent getprop enrichment (all devices
    // and all per-device props run in parallel, so it caps at one ENRICH_TIMEOUT_MS).
    const androidWorstCase = ADB_DEVICES_TIMEOUT_MS + ENRICH_TIMEOUT_MS;
    expect(androidWorstCase).toBeLessThan(BRANCH_DEADLINE_MS);
    expect(BRANCH_DEADLINE_MS - androidWorstCase).toBeGreaterThanOrEqual(MIN_MARGIN_MS);
  });

  it("both HarmonyOS branches' full worst case stays comfortably under the branch deadline", () => {
    // Separate `Promise.all` branches, so the worst case is the slower one.
    const harmonyWorstCase = Math.max(HARMONY_LIST_TIMEOUT_MS, HDC_LIST_TIMEOUT_MS);
    expect(harmonyWorstCase).toBeLessThan(BRANCH_DEADLINE_MS);
    expect(BRANCH_DEADLINE_MS - harmonyWorstCase).toBeGreaterThanOrEqual(MIN_MARGIN_MS);
  });

  it("the external branch's full worst case stays comfortably under the branch deadline", () => {
    // The liveness probes run in parallel, then the foldable check of the lent
    // simulators, which is capped by its own budget whatever its `simctl` calls
    // do. A breach here would drop every lent device, not only the foldable
    // flag.
    const externalWorstCase = EXTERNAL_PROBE_TIMEOUT_MS + EXTERNAL_FOLDABLE_BUDGET_MS;
    expect(externalWorstCase).toBeLessThan(BRANCH_DEADLINE_MS);
    expect(BRANCH_DEADLINE_MS - externalWorstCase).toBeGreaterThanOrEqual(MIN_MARGIN_MS);
  });
});

// Unit cover for the hard backstop that keeps a single wedged discovery branch from
// stalling the `alwaysLoad` list-devices tool. The per-call subprocess timeouts are
// the first line of defence; this asserts the defence-in-depth race itself returns a
// partial result (the fallback) instead of hanging, and stays out of the way on the
// happy path.
describe("withDeadline backstop", () => {
  afterEach(() => vi.useRealTimers());

  it("returns the branch's value untouched when it resolves before the deadline", async () => {
    await expect(withDeadline(Promise.resolve(["a", "b"]), [], "vega")).resolves.toEqual([
      "a",
      "b",
    ]);
  });

  it("returns the fallback (and logs) when the branch exceeds the deadline", async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const never = new Promise<string[]>(() => {}); // a wedged branch that never settles
    const result = withDeadline(never, ["fallback"], "android");
    await vi.advanceTimersByTimeAsync(BRANCH_DEADLINE_MS);
    await expect(result).resolves.toEqual(["fallback"]);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("android discovery exceeded"));
    stderr.mockRestore();
  });
});
