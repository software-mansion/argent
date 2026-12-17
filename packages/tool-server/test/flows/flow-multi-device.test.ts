import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { parseFlow } from "../../src/tools/flows/flow-utils";

const runtimeKinds = new Map<string, "mobile" | "tv">();
vi.mock("../../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSimulatorRuntimeKind: vi.fn(async (udid: string) => runtimeKinds.get(udid)),
}));
vi.mock("../../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAndroidRuntimeKind: vi.fn(async (serial: string) => runtimeKinds.get(serial)),
}));

const IOS_A = "00000000-0000-0000-0000-0000000000a1";
const IOS_B = "00000000-0000-0000-0000-0000000000b2";
const ANDROID = "emulator-5554";

let tmpDir: string;

type Listed = { platform: string; state: string; udid?: string; serial?: string };
const ios = (udid: string): Listed => ({ platform: "ios", state: "Booted", udid });
const android = (serial: string): Listed => ({ platform: "android", state: "device", serial });

function mockRegistry(booted: Listed[], failTapOn?: string) {
  const invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
    if (id === "list-devices") return { devices: booted };
    if (id === "tap" && args.udid === failTapOn) throw new Error("tap failed");
    return { ok: true };
  });
  const registry = {
    invokeTool,
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
  /** The device each `tap` acted on, in order. */
  const taps = () =>
    invokeTool.mock.calls
      .filter(([id]) => id === "tap")
      .map(([, args]) => (args as { udid: string }).udid);
  return { registry, invokeTool, taps };
}

const tapBlock = (name: string) =>
  `  - device: ${name}\n    steps:\n      - tool: tap\n        args: { x: 0.5, y: 0.5 }\n`;

/** A test whose `devices:` is `devices`, with one tap block per entry of `blocks`. */
function chat(devices: string, blocks: string[] = ["alice", "bob"]): string {
  return `version: 3\ndevices:\n${devices}steps:\n${blocks.map(tapBlock).join("")}`;
}
const ANY_TWO = "  alice: {}\n  bob: {}\n";
const IOS_TWO = "  alice: { platform: ios }\n  bob: { platform: ios }\n";

async function writeTest(name: string, yaml: string): Promise<void> {
  const dir = path.join(tmpDir, ".argent", "e2e");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.yaml`), yaml, "utf8");
}

async function run(
  registry: Registry,
  name: string,
  params: Record<string, unknown> = {}
): Promise<FlowRunResult> {
  const result = await createRunFlowTool(registry).execute(
    {},
    { name, project_root: tmpDir, ...params }
  );
  if (!("steps" in result)) throw new Error(`expected a run result, got: ${result.notice}`);
  return result;
}

async function refusal(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (err) {
    return { code: getFailureSignal(err)?.error_code, message: (err as Error).message };
  }
  throw new Error("expected the run to be refused");
}

beforeEach(async () => {
  vi.clearAllMocks();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-multi-device-"));
  runtimeKinds.clear();
  for (const id of [IOS_A, IOS_B, ANDROID]) runtimeKinds.set(id, "mobile");
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("parsing devices and device blocks", () => {
  it.each([
    ["no version 3", `devices:\n${ANY_TWO}steps:\n${tapBlock("alice")}`, /need `version: 3`/],
    ["one name", chat("  alice: {}\n", ["alice"]), /two or more/],
    ["a bad name", chat("  alice: {}\n  2bob: {}\n", ["alice"]), /must start with a letter/],
    [
      "a top-level requires",
      `version: 3\nrequires: { platform: ios }\ndevices:\n${ANY_TWO}steps:\n${tapBlock("alice")}`,
      /no top-level requires/,
    ],
    ["an undeclared name", chat(ANY_TWO, ["alice", "carol"]), /carol is not declared/],
    [
      "a block in a when: block",
      `version: 3\ndevices:\n${ANY_TWO}steps:\n  - when: { platform: ios }\n    steps:\n  ${tapBlock("alice").replace(/\n {2}/g, "\n    ")}`,
      /inside another block/,
    ],
  ])("refuses %s", (_label, yaml, message) => {
    expect(() => parseFlow(yaml)).toThrow(message);
  });
});

describe("binding the names to devices", () => {
  it("runs each block on the device bound to its name and reports both", async () => {
    await writeTest("chat", chat(ANY_TWO, ["alice", "bob", "alice"]));
    const { registry, taps } = mockRegistry([ios(IOS_A), android(ANDROID)]);
    const result = await run(registry, "chat", {
      device_map: { alice: ANDROID, bob: IOS_A },
    });
    expect(result.ok).toBe(true);
    expect(taps()).toEqual([ANDROID, IOS_A, ANDROID]);
    expect(result.devices).toEqual({ alice: ANDROID, bob: IOS_A });
    expect(result.device).toBe("");
    expect(result.steps.map((s) => [s.kind, s.device])).toEqual([
      ["device", "alice"],
      ["tool", "alice"],
      ["device", "bob"],
      ["tool", "bob"],
      ["device", "alice"],
      ["tool", "alice"],
    ]);
  });

  it("picks for the names left unbound in the order of devices:", async () => {
    await writeTest("chat", chat(IOS_TWO));
    const { registry, taps } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    expect((await run(registry, "chat")).devices).toEqual({ alice: IOS_A, bob: IOS_B });
    expect(taps()).toEqual([IOS_A, IOS_B]);
  });

  it("never picks a device a bound name holds", async () => {
    await writeTest("chat", chat(IOS_TWO));
    const { registry } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const result = await run(registry, "chat", { device_map: { bob: IOS_A } });
    expect(result.devices).toEqual({ alice: IOS_B, bob: IOS_A });
  });

  it("does not run when no device is left for a name, with the skip code", async () => {
    await writeTest("chat", chat(IOS_TWO));
    const { registry, taps } = mockRegistry([ios(IOS_A), android(ANDROID)]);
    const { code, message } = await refusal(run(registry, "chat"));
    expect(code).toBe(FAILURE_CODES.FLOW_REQUIREMENTS_UNMET);
    expect(message).toContain("No booted device is left for bob");
    expect(message).toContain(`Bound so far: alice: ${IOS_A}.`);
    expect(taps()).toEqual([]);
  });

  it.each([
    ["a plain device", { device: IOS_A }, /Bind each name with device_map/],
    ["an unknown name", { device_map: { carol: IOS_A } }, /declares no device named carol/],
    [
      "one device for two names",
      { device_map: { alice: IOS_A, bob: IOS_A } },
      /alice and bob of this e2e test are both bound/,
    ],
  ])("refuses %s before any step", async (_label, params, message) => {
    await writeTest("chat", chat(ANY_TWO));
    const { registry, taps } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const refused = await refusal(run(registry, "chat", params));
    expect(refused.code).toBe(FAILURE_CODES.FLOW_DEVICE_RESOLUTION);
    expect(refused.message).toMatch(message);
    expect(taps()).toEqual([]);
  });

  it("refuses device_map for a test on one device", async () => {
    await writeTest("solo", "steps:\n  - tool: tap\n    args: { x: 0.5, y: 0.5 }\n");
    const { registry } = mockRegistry([ios(IOS_A)]);
    const refused = await refusal(run(registry, "solo", { device_map: { alice: IOS_A } }));
    expect(refused.code).toBe(FAILURE_CODES.FLOW_DEVICE_RESOLUTION);
    expect(refused.message).toContain("device_map does not apply");
  });

  it("refuses a step that acts on a device outside the blocks, before any device", async () => {
    await writeTest(
      "chat",
      `${chat(ANY_TWO)}  - echo: done\n  - tool: tap\n    args: { x: 0.5, y: 0.5 }\n`
    );
    const { registry, invokeTool } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const refused = await refusal(run(registry, "chat"));
    expect(refused.code).toBe(FAILURE_CODES.FLOW_FILE_INVALID);
    expect(refused.message).toContain("Its step 4 as written (echo included) acts on a device");
    expect(invokeTool).not.toHaveBeenCalled();
  });
});

describe("a failure in a device block", () => {
  it("names the device on the failed step and on the skipped block after it", async () => {
    await writeTest("chat", chat(ANY_TWO));
    const { registry } = mockRegistry([ios(IOS_A), ios(IOS_B)], IOS_A);
    const result = await run(registry, "chat", { device_map: { alice: IOS_A, bob: IOS_B } });
    expect(result.ok).toBe(false);
    expect(result.steps.map((s) => [s.kind, s.status, s.device])).toEqual([
      ["device", "pass", "alice"],
      ["tool", "error", "alice"],
      ["device", "skip", "bob"],
      ["tool", "skip", "bob"],
    ]);
  });
});
