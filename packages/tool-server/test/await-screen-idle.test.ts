import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AXServiceApi, AXDescribeResponse } from "../src/blueprints/ax-service";
import { createAwaitScreenIdleTool } from "../src/tools/await-screen-idle";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";

// execute() probes the target's form factor (isTvOsSimulator) before polling —
// a real `xcrun simctl list` that never caches for this fake UDID, so it re-runs
// on every test and takes seconds under the parallel suite load. The device here
// is a plain phone shape, so pin the probe to false and keep the rest real.
vi.mock("../src/utils/ios-devices", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/ios-devices")>(
    "../src/utils/ios-devices"
  );
  return { ...actual, isTvOsSimulator: async () => false };
});

const IOS_UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const FRAME = { x: 0.1, y: 0.4, width: 0.8, height: 0.05 };

// AX service that walks `responses` one per call, repeating the last — lets a
// test simulate a screen that is blank, then renders, then holds still.
function makeSequencedAXService(responses: AXDescribeResponse[]): AXServiceApi {
  let i = 0;
  return {
    degraded: false,
    describe: async () => responses[Math.min(i++, responses.length - 1)],
    alertCheck: async () => false,
    livePanel: async () => null,
    orientation: async () => ({}),
    foregroundApp: async () => ({ alertVisible: false }),
    fill: async () => ({ focused: false, verified: false }),
    tree: async () => ({ alertVisible: false, nodes: [], truncated: false }),
    ping: async () => true,
  };
}

function axResponse(elements: AXDescribeResponse["elements"]): AXDescribeResponse {
  return { alertVisible: false, screenFrame: { width: 440, height: 956 }, elements };
}

function iosRegistry(ax: AXServiceApi) {
  return {
    resolveService: vi.fn(async (urn: string) => {
      if (urn.startsWith("AXService:")) return ax;
      throw new Error(`unexpected service: ${urn}`);
    }),
  } as any;
}

const content = () => axResponse([{ label: "Settings", frame: FRAME, traits: ["button"] }]);

describe("await-screen-idle tool", () => {
  beforeEach(() => {
    __resetDepCacheForTests();
    __primeDepCacheForTests(["xcrun", "adb", "sim-remote"]);
  });

  it("settles once content renders and holds still", async () => {
    // blank, then the same content on every later poll → stable
    const tool = createAwaitScreenIdleTool(
      iosRegistry(makeSequencedAXService([axResponse([]), content()]))
    );

    const result = await tool.execute(
      {},
      { udid: IOS_UDID, timeoutMs: 2000, pollIntervalMs: 10, minStableMs: 30 }
    );

    expect(result.settled).toBe(true);
    expect(result.waitedMs).toBeGreaterThanOrEqual(30);
    expect(result.waitedMs).toBeLessThan(2000);
    expect(result.polls).toBeGreaterThan(1);
  });

  it("returns the tree it settled on as describe renders it, only when asked", async () => {
    const tool = createAwaitScreenIdleTool(iosRegistry(makeSequencedAXService([content()])));
    const params = { udid: IOS_UDID, timeoutMs: 2000, pollIntervalMs: 10, minStableMs: 30 };

    const asked = await tool.execute({}, { ...params, includeTree: true });
    const plain = await tool.execute({}, params);

    expect(asked.source).toBe("ax-service");
    expect(asked.description).toContain('"Settings"');
    expect(plain.description).toBeUndefined();
  });

  it("settles on a degraded simulator without a note", async () => {
    // A degraded tree is live; its boot hint does not qualify a settle.
    const ax = { ...makeSequencedAXService([content()]), degraded: true };
    const tool = createAwaitScreenIdleTool(iosRegistry(ax));

    const result = await tool.execute(
      {},
      { udid: IOS_UDID, timeoutMs: 2000, pollIntervalMs: 10, minStableMs: 0 }
    );

    expect(result.settled).toBe(true);
    expect(result.note).toBeUndefined();
  });

  it("does not settle while the screen stays blank (times out)", async () => {
    const tool = createAwaitScreenIdleTool(iosRegistry(makeSequencedAXService([axResponse([])])));

    const result = await tool.execute(
      {},
      { udid: IOS_UDID, timeoutMs: 60, pollIntervalMs: 10, minStableMs: 30 }
    );

    expect(result.settled).toBe(false);
    expect(result.waitedMs).toBeGreaterThanOrEqual(60);
  });

  it("does not settle while content keeps changing (times out)", async () => {
    // a different label every poll never holds for minStableMs
    const changing = Array.from({ length: 30 }, (_, i) =>
      axResponse([{ label: `item-${i}`, frame: FRAME, traits: ["button"] }])
    );
    const tool = createAwaitScreenIdleTool(iosRegistry(makeSequencedAXService(changing)));

    const result = await tool.execute(
      {},
      { udid: IOS_UDID, timeoutMs: 80, pollIntervalMs: 5, minStableMs: 40 }
    );

    expect(result.settled).toBe(false);
    expect(result.waitedMs).toBeGreaterThanOrEqual(80);
  });

  it("does not call a slow reader on a moving screen hung", async () => {
    let i = 0;
    const ax: AXServiceApi = {
      ...makeSequencedAXService([]),
      describe: async () => {
        await new Promise((r) => setTimeout(r, 450));
        return axResponse([{ label: `item-${i++}`, frame: FRAME, traits: ["button"] }]);
      },
    };
    const tool = createAwaitScreenIdleTool(iosRegistry(ax));

    const result = await tool.execute({}, { udid: IOS_UDID, timeoutMs: 1400, pollIntervalMs: 50 });

    expect(result.settled).toBe(false);
    expect(result.note).toBeUndefined();
  });

  it("names a reader that stopped answering", async () => {
    let reads = 0;
    const ax: AXServiceApi = {
      ...makeSequencedAXService([]),
      describe: () =>
        reads++ === 0
          ? Promise.resolve(axResponse([{ label: "item", frame: FRAME, traits: ["button"] }]))
          : new Promise(() => {}),
    };
    const tool = createAwaitScreenIdleTool(iosRegistry(ax));

    const result = await tool.execute({}, { udid: IOS_UDID, timeoutMs: 600, pollIntervalMs: 50 });

    expect(result.settled).toBe(false);
    expect(result.note).toMatch(/stopped answering/);
  });

  describe("schema validation", () => {
    const schema = createAwaitScreenIdleTool(iosRegistry({} as AXServiceApi)).zodSchema!;

    it.each(["minStableMS", "min_stable_ms", "frobnicate"])(
      "rejects the top-level key %s instead of silently applying the default",
      (key) => {
        const result = schema.safeParse({ udid: IOS_UDID, [key]: 1000 });

        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.error.issues).toContainEqual(
            expect.objectContaining({ code: "unrecognized_keys", keys: [key] })
          );
        }
      }
    );

    it("accepts the declared fields", () => {
      expect(
        schema.safeParse({
          udid: IOS_UDID,
          timeoutMs: 3000,
          pollIntervalMs: 200,
          minStableMs: 250,
        }).success
      ).toBe(true);
    });
  });

  it("settles on the first non-empty read when minStableMs is 0", async () => {
    const tool = createAwaitScreenIdleTool(iosRegistry(makeSequencedAXService([content()])));

    const result = await tool.execute(
      {},
      { udid: IOS_UDID, timeoutMs: 2000, pollIntervalMs: 50, minStableMs: 0 }
    );

    expect(result.settled).toBe(true);
    expect(result.polls).toBe(1);
  });

  // ── ios-remote (a cloud sim reached through sim-remote) ──────────────────
  // The AX service is the same one the local branch resolves; the blueprint
  // puts it on a TCP transport across the tunnel. These pin that a remote udid
  // actually EXECUTES, not merely that the capability gate lets it through.

  it("settles on ios-remote through the same AX path as a local sim", async () => {
    const tool = createAwaitScreenIdleTool(
      iosRegistry(makeSequencedAXService([axResponse([]), content()]))
    );

    const result = await tool.execute(
      {},
      { udid: `remote:${IOS_UDID}`, timeoutMs: 2000, pollIntervalMs: 10, minStableMs: 20 }
    );

    expect(result.settled).toBe(true);
    expect(result.polls).toBeGreaterThan(1);
  });

  it("does not settle on ios-remote while the screen keeps changing", async () => {
    // a different label every poll never holds for minStableMs
    const changing = Array.from({ length: 30 }, (_, i) =>
      axResponse([{ label: `item-${i}`, frame: FRAME, traits: ["button"] }])
    );
    const tool = createAwaitScreenIdleTool(iosRegistry(makeSequencedAXService(changing)));

    const result = await tool.execute(
      {},
      { udid: `remote:${IOS_UDID}`, timeoutMs: 80, pollIntervalMs: 5, minStableMs: 40 }
    );

    expect(result.settled).toBe(false);
    expect(result.waitedMs).toBeGreaterThanOrEqual(80);
  });
});
