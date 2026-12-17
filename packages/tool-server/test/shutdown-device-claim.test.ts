import { afterEach, describe, it, expect, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { createShutdownDeviceTool } from "../src/tools/devices/shutdown-device";
import { deviceClaims } from "../src/utils/device-claims";

const SIM = "11111111-2222-3333-4444-555555555555";

vi.mock("../src/utils/check-deps", () => ({
  ensureDeps: vi.fn(async () => {}),
  ensureDep: vi.fn(async () => {}),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (
    _cmd: string,
    _args: string[],
    _opts: unknown,
    done: (err: null, out: object) => void
  ) => done(null, { stdout: "", stderr: "" }),
}));

async function shutDown(session: string) {
  const registry = { invokeTool: vi.fn(async () => ({})) } as unknown as Registry;
  const tool = createShutdownDeviceTool(registry);
  const call = await deviceClaims.claim(session, [SIM]);
  await tool.execute({}, { udid: SIM }, { session } as never);
  if (call.ok) call.done(true);
}

async function claim(session: string) {
  const call = await deviceClaims.claim(session, [SIM]);
  if (call.ok) call.done(true);
  return call.ok;
}

describe("shutdown-device", () => {
  afterEach(() => {
    deviceClaims.release("a");
  });

  it("keeps a claim held until release and ends a plain one", async () => {
    await claim("a");
    deviceClaims.holdUntilRelease("a", SIM);
    await shutDown("a");
    expect(await claim("b")).toBe(false);

    deviceClaims.release("a");
    await claim("a");
    await shutDown("a");
    expect(await claim("b")).toBe(true);
    deviceClaims.release("b");
  });
});
