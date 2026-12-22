import { describe, it, expect, beforeEach, vi } from "vitest";
import supertest from "supertest";
import { COMPACT_TREE_HEADER, REUSE_SETTLED_TREE_HEADER, Registry } from "@argent/registry";
import type { DescribeTreeData } from "../src/tools/describe/contract";
import {
  SETTLED_TREE_TTL_MS,
  consumeSettledTree,
  currentMutationToken,
  invalidateSettledTree,
  recordSettledTree,
  resetSettledTreeCache,
  shouldInvalidateSettledTree,
} from "../src/utils/settled-tree-cache";

const { describeIosMock } = vi.hoisted(() => ({
  describeIosMock: vi.fn(),
}));

vi.mock("../src/tools/describe/platforms/ios", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/describe/platforms/ios")>()),
  describeIos: describeIosMock,
}));

vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: vi.fn(async () => false),
}));

vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDeps: vi.fn(async () => {}),
}));

vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({ updateAvailable: false, currentVersion: "1.0.0" })),
  isUpdateNoteSuppressed: vi.fn(() => false),
  suppressUpdateNote: vi.fn(),
}));

import { createHttpApp } from "../src/http";
import { createAwaitScreenIdleTool } from "../src/tools/await-screen-idle";
import { createDescribeTool } from "../src/tools/describe";

function sampleTree(overrides: Partial<DescribeTreeData> = {}): DescribeTreeData {
  return {
    source: "ax-service",
    tree: {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AXButton",
          label: "Done",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          children: [],
        },
      ],
    },
    ...overrides,
  };
}

describe("settled-tree-cache", () => {
  beforeEach(() => {
    resetSettledTreeCache();
  });

  it("hands off a freshly settled tree once and clears it on read", () => {
    const data = sampleTree();
    const token = currentMutationToken("sim-1");
    recordSettledTree("sim-1", data, token, 1000);

    expect(consumeSettledTree("sim-1", 1200)).toBe(data);
    expect(consumeSettledTree("sim-1", 1201)).toBeUndefined();
  });

  it("expires entries older than SETTLED_TREE_TTL_MS", () => {
    const token = currentMutationToken("sim-1");
    recordSettledTree("sim-1", sampleTree(), token, 1000);

    expect(consumeSettledTree("sim-1", 1000 + SETTLED_TREE_TTL_MS + 1)).toBeUndefined();
  });

  it("never caches empty, stale, or partial trees", () => {
    const token = currentMutationToken("sim-1");

    recordSettledTree(
      "sim-1",
      sampleTree({
        tree: { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] },
      }),
      token,
      1000
    );
    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();

    recordSettledTree("sim-1", sampleTree({ stale: true }), token, 1000);
    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();

    recordSettledTree("sim-1", sampleTree({ partial: true }), token, 1000);
    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();
  });

  it("drops cached entries on mutation and rejects an in-flight read from before the mutation", () => {
    const tokenBeforeTap = currentMutationToken("sim-1");
    // A mutation starts on sim-1 while an earlier await-screen-idle read is still in flight.
    invalidateSettledTree("sim-1");
    recordSettledTree("sim-1", sampleTree(), tokenBeforeTap, 1000);

    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();

    // A fresh read after the mutation succeeds, and another device's mutation does not disturb it.
    const tokenAfterTap = currentMutationToken("sim-1");
    const fresh = sampleTree();
    recordSettledTree("sim-1", fresh, tokenAfterTap, 1000);
    invalidateSettledTree("sim-2");

    expect(consumeSettledTree("sim-1", 1100)).toBe(fresh);
  });

  it("invalidates every device when a global mutation occurs", () => {
    const token = currentMutationToken("sim-1");
    recordSettledTree("sim-1", sampleTree(), token, 1000);
    invalidateSettledTree();

    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();
  });

  it("only exempts explicitly non-mutating screen tools from invalidation", () => {
    expect(shouldInvalidateSettledTree("describe")).toBe(false);
    expect(shouldInvalidateSettledTree("await-screen-idle")).toBe(false);
    expect(shouldInvalidateSettledTree("screenshot")).toBe(false);
    expect(shouldInvalidateSettledTree("screenshot-diff")).toBe(false);
    expect(shouldInvalidateSettledTree("list-devices")).toBe(false);
    expect(shouldInvalidateSettledTree("debugger-evaluate")).toBe(true);
    expect(shouldInvalidateSettledTree("await-ui-element")).toBe(true);
    expect(shouldInvalidateSettledTree("gesture-tap")).toBe(true);
    expect(shouldInvalidateSettledTree("keyboard")).toBe(true);
  });
});

const SIM_UDID = "809A848B-1671-4A72-B9C9-B1683D95973E";

function makeLabeledTree(label: string): DescribeTreeData {
  return {
    source: "ax-service",
    tree: {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AXButton",
          label,
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          children: [],
        },
      ],
    },
  };
}

describe("settled-tree-cache HTTP wiring", () => {
  beforeEach(() => {
    resetSettledTreeCache();
    describeIosMock.mockReset();
    describeIosMock.mockResolvedValue(makeLabeledTree("LiveButton"));
  });

  function setupApp() {
    const registry = new Registry();
    registry.registerTool(createAwaitScreenIdleTool(registry));
    registry.registerTool(createDescribeTool(registry));
    registry.registerTool({
      id: "gesture-tap",
      description: "Stub tap",
      inputSchema: { type: "object", properties: { udid: { type: "string" } } },
      services: () => ({}),
      execute: async () => ({ tapped: true }),
    });
    return createHttpApp(registry);
  }

  it("hands off await-screen-idle over HTTP, expires after TTL, and drops in-flight reads on mutation", async () => {
    const handle = setupApp();
    let nowMs = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      // 1. await-screen-idle settles and populates the cache; describe with header reuses it.
      describeIosMock.mockResolvedValueOnce(makeLabeledTree("SettledButton"));
      const idleRes = await supertest(handle.app)
        .post("/tools/await-screen-idle")
        .send({ udid: SIM_UDID, minStableMs: 0 });
      expect(idleRes.status).toBe(200);
      expect(idleRes.body.data.settled).toBe(true);
      expect(describeIosMock).toHaveBeenCalledTimes(1);

      const reusedRes = await supertest(handle.app)
        .post("/tools/describe")
        .set(REUSE_SETTLED_TREE_HEADER, "1")
        .send({ udid: SIM_UDID });
      expect(reusedRes.status).toBe(200);
      expect(reusedRes.body.data.description).toContain("SettledButton");
      expect(describeIosMock).toHaveBeenCalledTimes(1);

      // 2. Entry expires once Date.now() advances past SETTLED_TREE_TTL_MS.
      describeIosMock.mockResolvedValueOnce(makeLabeledTree("ExpiredButton"));
      await supertest(handle.app)
        .post("/tools/await-screen-idle")
        .send({ udid: SIM_UDID, minStableMs: 0 });
      expect(describeIosMock).toHaveBeenCalledTimes(2);

      nowMs += SETTLED_TREE_TTL_MS + 1;
      const expiredRes = await supertest(handle.app)
        .post("/tools/describe")
        .set(REUSE_SETTLED_TREE_HEADER, "1")
        .send({ udid: SIM_UDID });
      expect(expiredRes.status).toBe(200);
      expect(expiredRes.body.data.description).toContain("LiveButton");
      expect(describeIosMock).toHaveBeenCalledTimes(3);

      // 3. A concurrent HTTP mutation invalidates an in-flight await-screen-idle read via generation token.
      let resolveInFlight!: (tree: DescribeTreeData) => void;
      describeIosMock.mockImplementationOnce(
        () =>
          new Promise<DescribeTreeData>((resolve) => {
            resolveInFlight = resolve;
          })
      );
      // supertest requests are lazy thenables; attach `.then` so the request starts immediately.
      const inFlightIdle = supertest(handle.app)
        .post("/tools/await-screen-idle")
        .send({ udid: SIM_UDID, minStableMs: 0 })
        .then((res) => res);

      // Wait until await-screen-idle has entered describeIos before firing the mutation.
      await vi.waitFor(() => expect(resolveInFlight).toBeTypeOf("function"));

      const tapRes = await supertest(handle.app)
        .post("/tools/gesture-tap")
        .send({ udid: SIM_UDID });
      expect(tapRes.status).toBe(200);

      resolveInFlight(makeLabeledTree("PreTapButton"));
      const idleAfterTap = await inFlightIdle;
      expect(idleAfterTap.status).toBe(200);
      expect(idleAfterTap.body.data.settled).toBe(true);

      const postTapDescribe = await supertest(handle.app)
        .post("/tools/describe")
        .set(REUSE_SETTLED_TREE_HEADER, "1")
        .send({ udid: SIM_UDID });
      expect(postTapDescribe.status).toBe(200);
      expect(postTapDescribe.body.data.description).toContain("LiveButton");
      expect(describeIosMock).toHaveBeenCalledTimes(5);
    } finally {
      nowSpy.mockRestore();
      handle.dispose();
    }
  });

  it("adds the compact tree only for a caller that asks for it, and never to a raw one", async () => {
    const handle = setupApp();
    const describeWith = (headers: Record<string, string>, params = {}) =>
      supertest(handle.app)
        .post("/tools/describe")
        .set(headers)
        .send({ udid: SIM_UDID, ...params });
    try {
      const plain = await describeWith({});
      expect(plain.body.data).not.toHaveProperty("compact");

      const asked = await describeWith({ [COMPACT_TREE_HEADER]: "1" });
      expect(asked.body.data.description).toBe(plain.body.data.description);
      expect(asked.body.data.compact).toMatch(/^button "LiveButton"/i);

      const raw = await describeWith({ [COMPACT_TREE_HEADER]: "1" }, { raw: true });
      expect(raw.body.data).not.toHaveProperty("compact");
    } finally {
      handle.dispose();
    }
  });

  it("reuses the cached tree only with the header, skips raw/bundleId, and invalidates on mutation", async () => {
    const handle = setupApp();
    try {
      // 1. Without the reuse header, describe reads live and leaves the cached entry untouched.
      recordSettledTree(SIM_UDID, makeLabeledTree("CachedButton"), currentMutationToken(SIM_UDID));
      const noHeader = await supertest(handle.app).post("/tools/describe").send({ udid: SIM_UDID });
      expect(noHeader.status).toBe(200);
      expect(noHeader.body.data.description).toContain("LiveButton");
      expect(describeIosMock).toHaveBeenCalledTimes(1);

      // 2. With the reuse header, describe consumes the cached tree without calling describeIos.
      const withHeader = await supertest(handle.app)
        .post("/tools/describe")
        .set(REUSE_SETTLED_TREE_HEADER, "1")
        .send({ udid: SIM_UDID });
      expect(withHeader.status).toBe(200);
      expect(withHeader.body.data.description).toContain("CachedButton");
      expect(describeIosMock).toHaveBeenCalledTimes(1);

      // 3. `raw: true` and `bundleId` skip the cache even when the header is set.
      recordSettledTree(SIM_UDID, makeLabeledTree("CachedButton"), currentMutationToken(SIM_UDID));
      const rawRes = await supertest(handle.app)
        .post("/tools/describe")
        .set(REUSE_SETTLED_TREE_HEADER, "1")
        .send({ udid: SIM_UDID, raw: true });
      expect(rawRes.status).toBe(200);
      expect(rawRes.body.data.description).toContain("LiveButton");
      expect(describeIosMock).toHaveBeenCalledTimes(2);

      const bundleRes = await supertest(handle.app)
        .post("/tools/describe")
        .set(REUSE_SETTLED_TREE_HEADER, "1")
        .send({ udid: SIM_UDID, bundleId: "com.example.app" });
      expect(bundleRes.status).toBe(200);
      expect(bundleRes.body.data.description).toContain("LiveButton");
      expect(describeIosMock).toHaveBeenCalledTimes(3);

      // 4. A mutating HTTP call invalidates the cache before the next auto-describe arrives.
      recordSettledTree(SIM_UDID, makeLabeledTree("CachedButton"), currentMutationToken(SIM_UDID));
      const tapRes = await supertest(handle.app)
        .post("/tools/gesture-tap")
        .send({ udid: SIM_UDID });
      expect(tapRes.status).toBe(200);

      const afterTap = await supertest(handle.app)
        .post("/tools/describe")
        .set(REUSE_SETTLED_TREE_HEADER, "1")
        .send({ udid: SIM_UDID });
      expect(afterTap.status).toBe(200);
      expect(afterTap.body.data.description).toContain("LiveButton");
      expect(describeIosMock).toHaveBeenCalledTimes(4);
    } finally {
      handle.dispose();
    }
  });
});
