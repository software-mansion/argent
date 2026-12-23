import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FAILURE_CODES, getFailureSignal, MAX_RUN_DEPTH, type Registry } from "@argent/registry";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { parseFlow } from "../../src/tools/flows/flow-utils";
import { claimKey, deviceClaims } from "../../src/utils/device-claims";
import { useMacosAppsFlag } from "../helpers/macos-apps-flag";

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
const IOS_C = "00000000-0000-0000-0000-0000000000c3";
const ANDROID = "emulator-5554";

let tmpDir: string;

type Listed = {
  platform: string;
  state: string;
  udid?: string;
  serial?: string;
  runtimeKind?: string;
};
const ios = (udid: string): Listed => ({ platform: "ios", state: "Booted", udid });
const android = (serial: string): Listed => ({ platform: "android", state: "device", serial });

/** The input properties of the tools the tests use; any other tool takes `udid`. */
const SCHEMAS: Record<string, Record<string, unknown>> = {
  "stop-all-simulator-servers": { devices: {} },
  "e2e-execute": { name: {}, project_root: {}, device: {}, device_map: {} },
};

function mockRegistry(booted: Listed[], failTapOn?: string) {
  const invokeTool = vi.fn(async (id: string, args: Record<string, unknown>) => {
    if (id === "list-devices") return { devices: booted };
    if (id === "tap" && args.udid === failTapOn) throw new Error("tap failed");
    return { ok: true };
  });
  const registry = {
    invokeTool,
    getTool: vi.fn((id: string) => ({
      inputSchema: { properties: SCHEMAS[id] ?? { udid: {} } },
    })),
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
  params: Record<string, unknown> = {},
  session?: string
): Promise<FlowRunResult> {
  const result = await createRunFlowTool(registry).execute(
    {},
    { name, project_root: tmpDir, ...params },
    session ? ({ session } as never) : undefined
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
    [
      "one device for two names, spelled in two cases",
      { device_map: { alice: IOS_A, bob: IOS_A.toUpperCase() } },
      /alice and bob of this e2e test are both bound/,
    ],
    ["an empty id", { device_map: { alice: "" } }, /binds alice to an empty id/],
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
    expect(refused.message).toContain(
      "Its step 4 (counting every step as written) acts on a device"
    );
    expect(invokeTool).not.toHaveBeenCalled();
  });
});

describe("binding with other sessions and launches", () => {
  it("picks past a device another session holds", async () => {
    await writeTest("chat", chat(IOS_TWO));
    const { registry } = mockRegistry([ios(IOS_A), ios(IOS_B), ios(IOS_C)]);
    const held = await deviceClaims.claim("other", [IOS_A]);
    try {
      const result = await run(registry, "chat", {}, "me");
      expect(result.devices).toEqual({ alice: IOS_B, bob: IOS_C });
    } finally {
      if (held.ok) held.done(true);
      deviceClaims.release("other");
      deviceClaims.release("me");
    }
  });

  it("probes the kind of a device the listing leaves out, past one an earlier name took", async () => {
    const MOBILE = "  alice: { runtimeKind: mobile }\n  bob: { runtimeKind: mobile }\n";
    await writeTest("chat", chat(MOBILE));
    const listed = { ...android("emulator-5556"), runtimeKind: "mobile" };
    runtimeKinds.set("emulator-5558", "mobile");
    const { registry, taps } = mockRegistry([listed, android("emulator-5558")]);
    const result = await run(registry, "chat");
    expect(result.devices).toEqual({ alice: "emulator-5556", bob: "emulator-5558" });
    expect(taps()).toEqual(["emulator-5556", "emulator-5558"]);
  });

  it("picks past a device another session holds for a run with no session", async () => {
    await writeTest("chat", chat(IOS_TWO));
    const { registry } = mockRegistry([ios(IOS_A), ios(IOS_B), ios(IOS_C)]);
    const held = await deviceClaims.claim("other", [IOS_A]);
    try {
      const result = await run(registry, "chat");
      expect(result.devices).toEqual({ alice: IOS_B, bob: IOS_C });
    } finally {
      if (held.ok) held.done(true);
      deviceClaims.release("other");
    }
  });

  it("leaves a name unbound, with no session, when another session holds its only match", async () => {
    await writeTest("chat", chat(IOS_TWO));
    const { registry, taps } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const held = await deviceClaims.claim("other", [IOS_B]);
    try {
      const refused = await refusal(run(registry, "chat"));
      expect(refused.code).toBe("FLOW_REQUIREMENTS_UNMET");
      expect(refused.message).toContain(`Other sessions hold ${IOS_B}`);
      expect(taps()).toEqual([]);
    } finally {
      if (held.ok) held.done(true);
      deviceClaims.release("other");
    }
  });

  it.each([
    ["two names", "  alice: { platform: ios }\n  bob: { platform: ios }\n"],
    [
      "three names",
      "  alice: { platform: ios }\n  bob: { platform: ios }\n  carol: { platform: ios }\n",
    ],
  ])(
    "names each held match once, with no session, when other sessions hold them (%s)",
    async (_, devices) => {
      await writeTest("chat", chat(devices));
      const { registry, taps } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
      const held = await deviceClaims.claim("other", [IOS_A, IOS_B]);
      try {
        const refused = await refusal(run(registry, "chat"));
        expect(refused.code).toBe("FLOW_REQUIREMENTS_UNMET");
        expect(refused.message).toContain(
          `Other sessions hold ${IOS_A}, ${IOS_B}, which a run without a session does not pick.`
        );
        expect(taps()).toEqual([]);
      } finally {
        if (held.ok) held.done(true);
        deviceClaims.release("other");
      }
    }
  );

  it("probes a free device of unknown kind when another session holds the listed match", async () => {
    await writeTest("chat", chat("  alice: { runtimeKind: mobile }\n  bob: { platform: ios }\n"));
    const listed = { ...android("emulator-5556"), runtimeKind: "mobile" };
    runtimeKinds.set("emulator-5558", "mobile");
    const { registry } = mockRegistry([listed, android("emulator-5558"), ios(IOS_A)]);
    const held = await deviceClaims.claim("other", ["emulator-5556"]);
    try {
      for (const session of ["me", undefined]) {
        const result = await run(registry, "chat", {}, session);
        expect(result.devices).toEqual({ alice: "emulator-5558", bob: IOS_A });
        deviceClaims.release("me");
      }
    } finally {
      if (held.ok) held.done(true);
      deviceClaims.release("other");
      deviceClaims.release("me");
    }
  });

  // The HTTP gate claims an HTTP call's device_map; a nested run never passes it.
  it("claims the devices of device_map, and refuses one another session holds without keeping the others", async () => {
    await writeTest("chat", chat(IOS_TWO));
    const { registry, taps } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const device_map = { alice: IOS_A, bob: IOS_B };
    const held = await deviceClaims.claim("other", [IOS_B]);
    try {
      const refused = await refusal(run(registry, "chat", { device_map }, "me"));
      expect(refused.code).toBe("DEVICE_IN_USE");
      expect(taps()).toEqual([]);
      // The refused run keeps no claim on the free device it bound first.
      expect(await deviceClaims.ownerOf(claimKey(IOS_A), "third")).toBeUndefined();
    } finally {
      if (held.ok) held.done(true);
      deviceClaims.release("other");
    }
    try {
      expect((await run(registry, "chat", { device_map }, "me")).ok).toBe(true);
      expect(await deviceClaims.ownerOf(claimKey(IOS_A), "other")).toBe("another session");
    } finally {
      deviceClaims.release("me");
    }
  });

  describe("on a Mac", () => {
    useMacosAppsFlag();

    it("binds a Mac name to the app its leading launch names, as a one-device run does", async () => {
      if (process.platform !== "darwin") return;
      await writeTest(
        "mixed",
        "version: 3\ndevices:\n  mac: { platform: macos }\n  phone: { platform: ios }\n" +
          "steps:\n  - device: mac\n    steps:\n      - launch: { macos: com.example.b }\n" +
          tapBlock("phone")
      );
      const { registry } = mockRegistry([ios(IOS_A)]);
      const result = await run(registry, "mixed", { prerequisiteAcknowledged: true });
      expect(result.devices).toEqual({ mac: "macos-app-com.example.b", phone: IOS_A });
    });
  });
});

describe("vars", () => {
  const launchBlock =
    "  - device: bob\n    steps:\n      - launch:\n" +
    '          ios: { app: com.example.chat, url: "acme://{{var:IOSV}}" }\n' +
    '          android: { app: com.example.chat, url: "acme://home" }\n';

  it.each(["steps", "shutdown"])(
    "refuses before step 1 a var that the entry of a block's own platform needs, in %s",
    async (list) => {
      const devices = "devices:\n  alice: { platform: android }\n  bob: { platform: ios }\n";
      const yaml =
        list === "steps"
          ? `version: 3\n${devices}steps:\n${tapBlock("alice")}${launchBlock}`
          : `version: 3\n${devices}steps:\n${tapBlock("alice")}shutdown:\n${launchBlock}`;
      await writeTest("chat", yaml);
      const { registry, taps } = mockRegistry([android(ANDROID), ios(IOS_A)]);
      const refused = await refusal(
        run(registry, "chat", { device_map: { alice: ANDROID, bob: IOS_A } })
      );
      expect(refused.code).toBe("FLOW_FILE_INVALID");
      expect(refused.message).toContain("`launch.ios.url` takes {{var:IOSV}}");
      expect(taps()).toEqual([]);
    }
  );
});

describe("executionPrerequisite", () => {
  const prerequisite = "version: 3\nexecutionPrerequisite: The chat is open.\n";

  it.each([
    ["a launch", "      - launch: { chromium: /Applications/Chat.app }\n"],
    ["a run: fragment that launches", "      - run: start\n"],
  ])("refuses it when the leading device block starts with %s", async (_, first) => {
    await writeTest(
      "start",
      "version: 3\nsteps:\n  - launch: { chromium: /Applications/Chat.app }\n"
    );
    await writeTest(
      "chat",
      `${prerequisite}devices:\n${ANY_TWO}steps:\n  - device: alice\n    steps:\n${first}` +
        tapBlock("bob")
    );
    const { registry, invokeTool } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const refused = await refusal(
      createRunFlowTool(registry).execute({}, { name: "chat", project_root: tmpDir })
    );
    expect(refused.code).toBe("FLOW_E2E_HAS_PREREQUISITE");
    expect(refused.message).not.toContain("--device chromium-cdp");
    expect(invokeTool.mock.calls.map(([id]) => id)).not.toContain("restart-app");
  });

  it("asks for it when the leading device block starts with a tap", async () => {
    await writeTest("chat", `${prerequisite}devices:\n${ANY_TWO}steps:\n${tapBlock("alice")}`);
    const { registry } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const result = await createRunFlowTool(registry).execute(
      {},
      { name: "chat", project_root: tmpDir }
    );
    expect(result).toMatchObject({ executionPrerequisite: "The chat is open." });
  });
});

describe("cleanup and nesting", () => {
  it("runs the shutdown of a fragment on the device of the block that ran it", async () => {
    await writeTest(
      "frag",
      "version: 3\nsteps:\n  - echo: in\nshutdown:\n  - tool: tap\n    args: { x: 0.1, y: 0.1 }\n"
    );
    await writeTest(
      "chat",
      `version: 3\ndevices:\n${ANY_TWO}steps:\n  - device: alice\n    steps:\n      - run: frag.yaml\n${tapBlock("bob")}`
    );
    const { registry, taps } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const result = await run(registry, "chat", { device_map: { alice: IOS_A, bob: IOS_B } });
    expect(result.ok).toBe(true);
    expect(taps()).toEqual([IOS_B, IOS_A]);
    expect(result.steps.at(-1)).toMatchObject({ kind: "tool", device: "alice", shutdown: true });
  });

  describe("refuses a run: fragment that declares devices before any device", () => {
    const DEVICES_FRAGMENT = `version: 3\ndevices:\n${ANY_TWO}steps:\n${tapBlock("alice")}`;
    const runsFragment = (target: string) =>
      `version: 3\ndevices:\n${ANY_TWO}steps:\n${tapBlock("alice")}  - device: bob\n    steps:\n      - run: ${target}\n`;

    it.each([
      [
        "run by a block after a block that taps",
        { frag: DEVICES_FRAGMENT, chat: runsFragment("frag.yaml") },
        'Its step 1 of the device: block at step 2 (counting every step as written) cannot run: fragment "frag.yaml" declares devices.',
      ],
      [
        "reached through a fragment that declares none",
        {
          frag: DEVICES_FRAGMENT,
          outer: "version: 3\nsteps:\n  - echo: in\n  - run: frag.yaml\n",
          chat: runsFragment("outer.yaml"),
        },
        'Its step 1 of the device: block at step 2 (counting every step as written) cannot run: fragment "frag.yaml", reached through chat → outer → frag, declares devices.',
      ],
      [
        "reached again at a shallower stack after the depth guard cut it",
        {
          frag: DEVICES_FRAGMENT,
          // chat → c1 → … → hub puts hub at the depth limit, where its own
          // run: frag.yaml is past it. The second block runs hub directly.
          ...Object.fromEntries(
            Array.from({ length: MAX_RUN_DEPTH - 2 }, (_, i) => [
              `c${i + 1}`,
              `version: 3\nsteps:\n  - run: ${i === MAX_RUN_DEPTH - 3 ? "hub" : `c${i + 2}`}.yaml\n`,
            ])
          ),
          hub: "version: 3\nsteps:\n  - run: frag.yaml\n",
          chat: `version: 3\ndevices:\n${ANY_TWO}steps:\n  - device: alice\n    steps:\n      - run: c1.yaml\n  - device: bob\n    steps:\n      - run: hub.yaml\n`,
        },
        'Its step 1 of the device: block at step 2 (counting every step as written) cannot run: fragment "frag.yaml", reached through chat → hub → frag, declares devices.',
      ],
      [
        "run by the cleanup of a fragment",
        {
          frag: DEVICES_FRAGMENT,
          outer: "version: 3\nsteps:\n  - echo: in\nshutdown:\n  - run: frag.yaml\n",
          chat: runsFragment("outer.yaml"),
        },
        'cannot run: fragment "frag.yaml", reached through chat → outer → frag, declares devices.',
      ],
      [
        "run by a when: block that this run would skip",
        {
          frag: DEVICES_FRAGMENT,
          chat: `version: 3\ndevices:\n${ANY_TWO}steps:\n${tapBlock("alice")}  - device: bob\n    steps:\n      - when: { platform: android }\n        steps:\n          - run: frag.yaml\n`,
        },
        'Its step 1 of the when: block at step 1 of the device: block at step 2 (counting every step as written) cannot run: fragment "frag.yaml" declares devices.',
      ],
      [
        "run by a block of the cleanup",
        {
          frag: DEVICES_FRAGMENT,
          chat: `${chat(ANY_TWO)}shutdown:\n  - device: bob\n    steps:\n      - run: frag.yaml\n`,
        },
        'Its step 1 of the device: block at shutdown step 1 (counting every step as written) cannot run: fragment "frag.yaml" declares devices.',
      ],
    ])("%s", async (_label, tests, message) => {
      for (const [name, yaml] of Object.entries(tests)) await writeTest(name, yaml);
      const { registry, invokeTool } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
      const refused = await refusal(run(registry, "chat"));
      expect(refused.code).toBe(FAILURE_CODES.FLOW_FILE_INVALID);
      expect(refused.message).toContain(message);
      expect(invokeTool).not.toHaveBeenCalled();
    });

    it("names the chain from the nested test, not from the test that runs it", async () => {
      await writeTest("frag", DEVICES_FRAGMENT);
      await writeTest("mid", "version: 3\nsteps:\n  - run: frag.yaml\n");
      await writeTest("chat", runsFragment("mid.yaml"));
      const { registry } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
      const refused = await refusal(
        createRunFlowTool(registry).execute({}, { name: "chat", project_root: tmpDir }, {
          flowStack: [{ canonical: path.join(tmpDir, "caller.yaml"), display: "caller" }],
        } as never)
      );
      expect(refused.message).toContain("reached through chat → mid → frag,");
    });

    it.each([
      ["is missing", undefined, "ENOENT"],
      ["does not parse", `devices:\n${ANY_TWO}steps:\n${tapBlock("alice")}`, "need `version: 3`"],
    ])("leaves a fragment that %s to its run: step", async (_label, frag, reason) => {
      if (frag !== undefined) await writeTest("frag", frag);
      await writeTest("chat", runsFragment("frag.yaml"));
      const { registry, taps } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
      const result = await run(registry, "chat");
      expect(taps()).toEqual([IOS_A]);
      expect(result.steps.at(-1)).toMatchObject({
        kind: "run",
        status: "error",
        reason: expect.stringContaining(reason),
      });
    });
  });

  it("fails the run: step of a one-device test whose fragment declares devices", async () => {
    await writeTest("frag", chat(ANY_TWO));
    await writeTest("one", "version: 3\nsteps:\n  - run: frag.yaml\n");
    const { registry, taps } = mockRegistry([ios(IOS_A)]);
    const result = await run(registry, "one", { device: IOS_A });
    expect(taps()).toEqual([]);
    expect(result.steps).toMatchObject([
      {
        kind: "run",
        status: "error",
        reason: expect.stringContaining('fragment "frag.yaml" declares devices'),
      },
    ]);
  });

  it("refuses a cleanup outside the blocks that would scope to every device", async () => {
    await writeTest("chat", `${chat(ANY_TWO)}shutdown:\n  - tool: stop-all-simulator-servers\n`);
    const { registry, invokeTool } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    const refused = await refusal(run(registry, "chat"));
    expect(refused.code).toBe(FAILURE_CODES.FLOW_FILE_INVALID);
    expect(refused.message).toContain("shutdown step 1 (counting every step as written) scopes");
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("runs a cleanup outside the blocks that names its own scope", async () => {
    await writeTest(
      "chat",
      `${chat(ANY_TWO)}shutdown:\n  - tool: stop-all-simulator-servers\n    args: { devices: [${IOS_A}] }\n`
    );
    const { registry, invokeTool } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    expect((await run(registry, "chat")).ok).toBe(true);
    expect(invokeTool).toHaveBeenCalledWith("stop-all-simulator-servers", { devices: [IOS_A] });
  });

  it("calls a multi-device test with its own device_map, without a device", async () => {
    await writeTest(
      "outer",
      `version: 3\nsteps:\n  - tool: e2e-execute\n    args: { name: chat, project_root: /p, device_map: { alice: ${IOS_A} } }\n`
    );
    const { registry, invokeTool } = mockRegistry([ios(IOS_A), ios(IOS_B)]);
    expect((await run(registry, "outer")).ok).toBe(true);
    expect(invokeTool).toHaveBeenCalledWith(
      "e2e-execute",
      { name: "chat", project_root: "/p", device_map: { alice: IOS_A } },
      expect.anything()
    );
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
