import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import supertest from "supertest";
import { ServiceState, type Registry } from "@argent/registry";
import { createHttpApp, type HttpAppHandle } from "../src/http";

vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({
    updateAvailable: false,
    updateInstallable: false,
    installableVersion: null,
    latestVersion: null,
    latestPublishedAt: null,
    minReleaseAgeMs: 0,
    currentVersion: "1.0.0",
  })),
  isUpdateNoteSuppressed: vi.fn(() => false),
  suppressUpdateNote: vi.fn(),
}));

const HELPER_URN = "AndroidDevtools:emulator-5554";

function stubRegistry(invokeTool: () => Promise<unknown>) {
  const events = new EventEmitter();
  const release = vi.fn(() =>
    setTimeout(
      () =>
        events.emit("serviceStateChange", HELPER_URN, ServiceState.TERMINATING, ServiceState.IDLE),
      20
    )
  );
  const registry = {
    events,
    getSnapshot: vi.fn(() => ({
      services: new Map([[HELPER_URN, { state: ServiceState.RUNNING, dependents: [] }]]),
      namespaces: [],
      tools: ["test-tool"],
    })),
    getTool: vi.fn((name: string) =>
      name === "test-tool"
        ? {
            id: "test-tool",
            description: "",
            inputSchema: { type: "object", properties: {} },
            services: () => ({}),
            execute: invokeTool,
          }
        : undefined
    ),
    invokeTool: vi.fn(invokeTool),
    resolveService: vi.fn(async () => ({ release })),
  } as unknown as Registry;
  return { registry, release };
}

describe("POST /devices/:udid/release-ui-automation", () => {
  let handle: HttpAppHandle;

  afterEach(() => {
    handle?.dispose();
    vi.clearAllMocks();
  });

  it("stops the Android helper of that device", async () => {
    const { registry, release } = stubRegistry(async () => ({}));
    handle = createHttpApp(registry);
    const sent = Date.now();

    const res = await supertest(handle.app).post("/devices/emulator-5554/release-ui-automation");

    expect(res.body).toEqual({ released: true });
    expect(Date.now() - sent).toBeGreaterThanOrEqual(20);
    expect(registry.resolveService).toHaveBeenCalledWith(HELPER_URN, expect.anything());
    expect(release).toHaveBeenCalledOnce();
  });

  it("keeps the helper while a tool call is in flight", async () => {
    let finishCall = () => {};
    const { registry, release } = stubRegistry(
      () => new Promise((resolve) => (finishCall = () => resolve({})))
    );
    handle = createHttpApp(registry);
    const agent = supertest(handle.app);
    const call = agent.post("/tools/test-tool").send({}).then();
    await vi.waitFor(() => expect(registry.invokeTool).toHaveBeenCalled());

    const res = await agent.post("/devices/emulator-5554/release-ui-automation");
    finishCall();
    await call;

    expect(res.body).toEqual({ released: false });
    expect(release).not.toHaveBeenCalled();
  });
});
