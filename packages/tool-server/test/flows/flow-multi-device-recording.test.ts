/**
 * Recording a test that drives two or more devices: `e2e-start-recording`
 * takes `device_map`, and each recorded step goes into the `device:` block of
 * the device its `udid` names.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getFailureSignal, type Registry } from "@argent/registry";
import {
  createFlowStartRecordingTool,
  flowStartRecordingTool,
} from "../../src/tools/flows/flow-start-recording";
import { createFlowAddStepTool } from "../../src/tools/flows/flow-add-step";
import { createFlowAddScriptTool } from "../../src/tools/flows/flow-add-script";
import { createFlowInsertEchoTool } from "../../src/tools/flows/flow-insert-echo";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import {
  __resetRecordingsForTesting,
  getRecordingSession,
  parseFlow,
  recordingRunStateOn,
} from "../../src/tools/flows/flow-utils";
import { DeviceInUseError, deviceClaims } from "../../src/utils/device-claims";
import {
  cancelReservation,
  ownRecordingDevice,
  releaseRecordingDevice,
  reserveRecordingDevice,
} from "../../src/tools/flows/recording-device";

vi.mock("../../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAndroidRuntimeKind: vi.fn(async () => "mobile"),
}));

vi.setConfig({ testTimeout: 30_000 });

const ALICE = "emulator-5554";
const BOB = "emulator-5556";
const CAROL = "emulator-5558";
let root: string;
const file = (name = "chat") => path.join(root, ".argent", "e2e", `${name}.yaml`);

/** A registry whose `poke` tool records the device it acted on. */
function mockRegistry() {
  const invokeTool = vi.fn(async (id: string) => {
    if (id === "list-devices") {
      return {
        devices: [ALICE, BOB, CAROL].map((serial) => ({
          platform: "android",
          state: "device",
          serial,
        })),
      };
    }
    return { ok: true };
  });
  const registry = {
    invokeTool,
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
  const pokes = () =>
    invokeTool.mock.calls
      .filter(([id]) => id === "poke")
      .map((call) => (call as unknown as [string, { udid: string }])[1].udid);
  return { registry, invokeTool, pokes };
}

const POKE = "{ tool: poke, args: {} }";

function start(params: Record<string, unknown>, name = "chat") {
  return flowStartRecordingTool.execute({}, { name, project_root: root, ...params });
}

function addStep(
  registry: Registry,
  udid: string,
  step: string,
  extra = {},
  ctx?: { session: string }
) {
  return createFlowAddStepTool(registry).execute(
    {},
    { name: "chat", project_root: root, udid, step, tree: false, ...extra },
    ctx as never
  );
}

const echo = (message: string, extra: Record<string, unknown> = {}) =>
  createFlowInsertEchoTool({} as never).execute(
    {},
    { name: "chat", project_root: root, message, ...extra }
  );

const finish = (name = "chat") => flowFinishRecordingTool.execute({}, { name, project_root: root });

async function refusal(promise: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (err) {
    return { code: getFailureSignal(err)?.error_code, message: (err as Error).message };
  }
  throw new Error("expected a refusal");
}

beforeEach(async () => {
  __resetRecordingsForTesting();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "flow-md-rec-")));
});
afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

describe("recording a multi-device test", () => {
  it("groups each device's steps into its blocks, and the file replays on its devices", async () => {
    const { registry, pokes } = mockRegistry();
    const started = await start({ device_map: { alice: ALICE, bob: BOB } });
    expect(started.message).toBe(
      `Started recording "chat" e2e test on alice (${ALICE}) and bob (${BOB}).`
    );

    const answers = [
      await addStep(registry, ALICE, POKE),
      await addStep(registry, ALICE, POKE),
      await addStep(registry, BOB, POKE),
      await echo("message sent"),
      await addStep(registry, ALICE, POKE),
    ];
    expect(answers.map((a) => a.message)).toEqual([
      "Recorded step 1 of device block 1 (alice), a new device block.",
      "Recorded step 2 of device block 1 (alice).",
      "Recorded step 1 of device block 2 (bob), a new device block.",
      'Echo added to "chat" e2e test. Recorded step 3.',
      "Recorded step 1 of device block 4 (alice), a new device block.",
    ]);
    // stepCount counts the steps in device blocks, as the finish does.
    expect(answers[1]).toMatchObject({ recorded: "1.2. tool: poke {}", stepCount: 2 });
    expect(pokes()).toEqual([ALICE, ALICE, BOB, ALICE]);

    const finished = await finish();
    expect(finished.message).toContain(`Released ${ALICE}, ${BOB}`);
    const yaml = await fs.readFile(file(), "utf8");
    expect(yaml).toBe(
      [
        "version: 3",
        "devices:",
        "  alice:",
        "    platform: android",
        "    runtimeKind: mobile",
        "  bob:",
        "    platform: android",
        "    runtimeKind: mobile",
        "steps:",
        "  - device: alice",
        "    steps:",
        "      - tool: poke",
        "      - tool: poke",
        "  - device: bob",
        "    steps:",
        "      - tool: poke",
        "  - echo: message sent",
        "  - device: alice",
        "    steps:",
        "      - tool: poke",
        "",
      ].join("\n")
    );

    // The names swapped: each block runs on the device its name is bound to.
    const replay = mockRegistry();
    const result = (await createRunFlowTool(replay.registry).execute(
      {},
      { name: "chat", project_root: root, device_map: { alice: BOB, bob: ALICE } }
    )) as FlowRunResult;
    expect(result.ok).toBe(true);
    expect(replay.pokes()).toEqual([BOB, BOB, ALICE, BOB]);
  });

  it("holds every device until the finish", async () => {
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const held = await refusal(start({ udid: BOB }, "other"));
    expect(held.message).toContain(`Device ${BOB} is bound to the live recording "chat"`);
    await expect(start({ udid: BOB }, "other")).rejects.toBeInstanceOf(DeviceInUseError);
    await finish();
    await start({ udid: BOB }, "other");
    await start({ udid: ALICE }, "third");
  });

  it("gives e2e-tree the run state of the device it reads", async () => {
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const lanes = (await getRecordingSession(root, "chat"))!.lanes!;
    expect(recordingRunStateOn(BOB)).toBe(lanes.get("bob")!.runner.state);
    expect(recordingRunStateOn(ALICE)).toBe(lanes.get("alice")!.runner.state);
  });

  it("restarts on the same devices, taking their holds over", async () => {
    const { registry } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await addStep(registry, ALICE, POKE);
    const restarted = await start({ device_map: { alice: ALICE, bob: CAROL } });
    expect(restarted).toMatchObject({ restarted: true, discardedSteps: 1 });
    expect(restarted.message).toContain(`It records on alice (${ALICE}) and bob (${CAROL}).`);
    // The discarded take's other device is free again.
    await start({ udid: BOB }, "other");
  });

  it("keeps every hold of the live take when a restart is refused", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await start({ udid: CAROL }, "other");
    // CAROL is busy, after ALICE in the map: nothing of the live take moves.
    expect((await refusal(start({ device_map: { alice: ALICE, bob: CAROL } }))).message).toMatch(
      /is bound to the live recording "other"/
    );
    expect((await refusal(start({ udid: ALICE }, "third"))).message).toMatch(
      /is bound to the live recording "chat"/
    );
    // A failure after the devices were taken over gives them back as well.
    const dir = path.dirname(file());
    await fs.chmod(dir, 0o555);
    try {
      await refusal(start({ device_map: { alice: ALICE, bob: BOB } }));
    } finally {
      await fs.chmod(dir, 0o755);
    }
    expect((await refusal(start({ udid: BOB }, "third"))).message).toMatch(
      /is bound to the live recording "chat"/
    );
    await addStep(registry, ALICE, POKE);
    expect(pokes()).toEqual([ALICE]);
    expect((await finish()).message).toContain(`Released ${ALICE}, ${BOB}`);
  });

  it("takes every device again after the holds lapsed", async () => {
    const { registry } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const session = (await getRecordingSession(root, "chat"))!;
    // As the idle timer does after 30 minutes without a recording call.
    for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
    await addStep(registry, ALICE, POKE);
    expect((await refusal(start({ udid: BOB }, "other"))).message).toMatch(
      /is bound to the live recording "chat"/
    );
    expect((await finish()).message).toContain(`Released ${ALICE}, ${BOB}`);
  });

  it("takes the step's own device back first, so a refused step leaves no device bound", async () => {
    const { registry } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const session = (await getRecordingSession(root, "chat"))!;
    for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
    await start({ udid: BOB }, "other");
    // bob is the other recording's now: a step or an echo on it is refused.
    for (const call of [() => addStep(registry, BOB, POKE), () => echo("on bob", { udid: BOB })]) {
      expect((await refusal(call())).message).toMatch(/is bound to the live recording "other"/);
    }
    await finish();
    await finish("other");
    // Neither recording holds alice: another one takes it.
    await start({ udid: ALICE }, "third");
    await finish("third");
  });

  it("takes a lapsed device back for an echo with its udid", async () => {
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const session = (await getRecordingSession(root, "chat"))!;
    for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
    await echo("on bob", { udid: BOB });
    expect((await refusal(start({ udid: BOB }, "other"))).message).toMatch(
      /is bound to the live recording "chat"/
    );
    expect((await finish()).message).toContain(`Released ${ALICE}, ${BOB}`);
  });

  it("releases a device a failed restart took over when the take it replaced was dropped meanwhile", async () => {
    const device = { id: CAROL, platform: "android" } as never;
    for (const replacedLive of [true, false]) {
      const old: { binding?: ReturnType<typeof reserveRecordingDevice> } = {};
      old.binding = reserveRecordingDevice("old", device);
      ownRecordingDevice(old);
      const taken = reserveRecordingDevice("new", device, [old]);
      cancelReservation(taken, replacedLive);
      const other = () => reserveRecordingDevice("other", device);
      if (replacedLive) {
        // Given back to the live take, which still holds it.
        expect(other).toThrow(/is bound to the live recording "old"/);
        await releaseRecordingDevice(old);
      }
      const free: { binding?: ReturnType<typeof reserveRecordingDevice> } = { binding: other() };
      ownRecordingDevice(free);
      await releaseRecordingDevice(free);
    }
  });

  it("refuses a device it does not hold before a shutdown echo or script runs any cleanup", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await fs.writeFile(
      path.join(path.dirname(file()), "login.yaml"),
      "steps:\n  - tool: poke\nshutdown:\n  - tool: poke\n"
    );
    await addStep(registry, ALICE, "run: login.yaml");
    expect(pokes()).toEqual([ALICE]);
    const script = createFlowAddScriptTool(registry);
    for (const call of [
      () => echo("bye", { shutdown: true, udid: CAROL }),
      () =>
        script.execute({}, {
          name: "chat",
          project_root: root,
          path: "none.mjs",
          shutdown: true,
          udid: CAROL,
        } as never),
    ]) {
      expect((await refusal(call())).message).toMatch(
        /^Nothing ran\. This recording runs on alice/
      );
    }
    // Refusals the file and the tag decide, on each recorder tool.
    const deep = Array.from({ length: 20 }, () => "platform: android");
    for (const call of [
      () => addStep(registry, ALICE, POKE, { shutdown: true, when: "platform: ios" }),
      () =>
        addStep(registry, ALICE, "{ when: { platform: ios }, steps: [{ tool: poke }] }", {
          shutdown: true,
        }),
      () => addStep(registry, ALICE, POKE, { shutdown: true, when: deep }),
      () => echo("bye", { shutdown: true, udid: ALICE, when: "platform: ios" }),
      () => echo("bye", { shutdown: true, when: "platform: android" }),
      () =>
        script.execute({}, {
          name: "chat",
          project_root: root,
          path: "none.mjs",
          shutdown: true,
          udid: ALICE,
          when: "platform: ios",
        } as never),
    ]) {
      const { message } = await refusal(call());
      expect(message).toMatch(/^Nothing ran/);
      expect(message).not.toMatch(/Separately/);
    }
    // The fragment's cleanup is still pending: it runs once, on alice.
    expect(pokes()).toEqual([ALICE]);
    await echo("bye", { shutdown: true, udid: ALICE });
    expect(pokes()).toEqual([ALICE, ALICE]);
  });

  it("refuses an id list-devices does not show, and one device under two spellings", async () => {
    const { registry } = mockRegistry();
    const tool = createFlowStartRecordingTool(registry);
    const begin = (device_map: Record<string, string>) =>
      tool.execute({}, { name: "chat", project_root: root, device_map });
    expect((await refusal(begin({ alice: ALICE, bob: "nope-123" }))).message).toBe(
      "device_map binds bob to nope-123, which list-devices does not show. Give each name a device id from list-devices."
    );
    expect((await refusal(begin({ alice: ALICE, bob: ALICE.toUpperCase() }))).message).toMatch(
      /^device_map binds alice and bob to one device, emulator-5554\./
    );
    await expect(fs.access(file())).rejects.toThrow();
    // An id in another case is the listed device.
    await begin({ alice: ALICE, bob: BOB.toUpperCase() });
    expect((await finish()).message).toContain(`Released ${ALICE}, ${BOB}`);
  });

  it("saves a tool step without its device id, and refuses one naming another device", async () => {
    const { registry, invokeTool } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    expect(
      (await refusal(addStep(registry, ALICE, `{ tool: poke, args: { udid: ${BOB} } }`))).message
    ).toBe(
      "Nothing ran: args.udid of poke names bob, but a step acts on the device of its block, here alice. Send the step with the udid of bob."
    );
    await addStep(registry, ALICE, `{ tool: poke, args: { udid: ${ALICE}, n: 1 } }`);
    expect(invokeTool.mock.calls.at(-1)?.slice(0, 2)).toEqual(["poke", { udid: ALICE, n: 1 }]);
    await finish();
    const yaml = await fs.readFile(file(), "utf8");
    expect(yaml).toContain("      - tool: poke\n        args:\n          n: 1\n");
    expect(yaml).not.toContain(ALICE);
  });

  it("keeps the cleanup of a fragment pending while another recording holds its device", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await fs.writeFile(
      path.join(path.dirname(file()), "login.yaml"),
      "steps:\n  - tool: poke\nshutdown:\n  - tool: poke\n"
    );
    await addStep(registry, BOB, "run: login.yaml");
    const session = (await getRecordingSession(root, "chat"))!;
    for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
    await start({ udid: BOB }, "other");
    expect((await refusal(echo("bye", { shutdown: true, udid: ALICE }))).message).toMatch(
      /^Nothing ran\. The kept shutdown: of a fragment runs on bob \(emulator-5556\), which the live recording "other" holds/
    );
    expect(pokes()).toEqual([BOB]);
    // The finish runs no cleanup on a device another recording holds, and says so.
    const finished = await finish();
    expect(finished.message).toMatch(
      /did not run the kept shutdown: of a fragment on bob \(emulator-5556\), which the live recording "other" holds: undo what the fragment changed there with direct tool calls once it is free\. Released emulator-5554$/
    );
    expect(pokes()).toEqual([BOB]);
    await finish("other");
  });

  it("runs no cleanup on a device a recording of the same name in another project holds", async () => {
    const { registry, pokes } = mockRegistry();
    const other = path.join(root, "other-project");
    await fs.mkdir(other);
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await fs.writeFile(
      path.join(path.dirname(file()), "login.yaml"),
      "steps:\n  - tool: poke\nshutdown:\n  - tool: poke\n"
    );
    await addStep(registry, BOB, "run: login.yaml");
    const session = (await getRecordingSession(root, "chat"))!;
    for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
    await start({ udid: BOB, project_root: other });
    expect((await refusal(echo("bye", { shutdown: true, udid: ALICE }))).message).toMatch(
      /^Nothing ran\. The kept shutdown: of a fragment runs on bob \(emulator-5556\), which the live recording "chat" of another project holds/
    );
    expect(pokes()).toEqual([BOB]);
    // A restart of this take on bob is refused, and one without him leaves his cleanup out.
    const restarted = await start({ udid: ALICE });
    expect(restarted.message).toContain("did not run the kept shutdown: of a fragment on bob");
    expect(pokes()).toEqual([BOB]);
  });

  it("runs the cleanup of a lapsed take on the device its restart takes", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await fs.writeFile(
      path.join(path.dirname(file()), "login.yaml"),
      "steps:\n  - tool: poke\nshutdown:\n  - tool: poke\n"
    );
    await addStep(registry, BOB, "run: login.yaml");
    const session = (await getRecordingSession(root, "chat"))!;
    for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
    await start({ device_map: { alice: ALICE, bob: BOB } });
    expect(pokes()).toEqual([BOB, BOB]);
  });

  it("claims an external device by its native id, as the HTTP layer does", async () => {
    const { registry, pokes } = mockRegistry();
    const external = `ext:provider:${BOB}`;
    deviceClaims.release("s1");
    deviceClaims.release("s2");
    await start({ device_map: { alice: ALICE, bob: external } });
    await fs.writeFile(
      path.join(path.dirname(file()), "login.yaml"),
      "steps:\n  - tool: poke\nshutdown:\n  - tool: poke\n"
    );
    await addStep(registry, external, "run: login.yaml");
    const session = (await getRecordingSession(root, "chat"))!;
    const bob = session.lanes!.get("bob")!;
    const lapse = async () => {
      for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
    };
    try {
      await lapse();
      const other = await deviceClaims.claim("s2", [BOB]);
      if (!other.ok) throw new Error("claim");
      other.done(true);
      for (const ctx of [{ session: "s1" }, undefined]) {
        await addStep(registry, ALICE, POKE, {}, ctx);
        expect(bob.binding).toBeUndefined();
      }
      const ran = pokes().length;
      expect(
        (await refusal(addStep(registry, ALICE, POKE, { shutdown: true }, { session: "s1" })))
          .message
      ).toContain("which another session holds");
      expect(pokes()).toHaveLength(ran);
      deviceClaims.release("s2");
      await lapse();
      await addStep(registry, ALICE, POKE, {}, { session: "s1" });
      expect(bob.binding).toBeDefined();
      expect((await deviceClaims.claim("s2", [BOB])).ok).toBe(false);
    } finally {
      await finish();
      deviceClaims.release("s1");
      deviceClaims.release("s2");
    }
  });

  it("takes back no device another session claims, and claims each one it takes back", async () => {
    const { registry } = mockRegistry();
    deviceClaims.release("s1");
    deviceClaims.release("s2");
    const claimed = await deviceClaims.claim("s1", [ALICE, BOB]);
    if (!claimed.ok) throw new Error("claim");
    await start({ device_map: { alice: ALICE, bob: BOB } });
    claimed.done(true);
    const session = (await getRecordingSession(root, "chat"))!;
    try {
      for (const holdsBob of [true, false]) {
        for (const lane of session.lanes!.values()) await releaseRecordingDevice(lane);
        // The claim of s1 on bob ended, as it does once he is idle.
        deviceClaims.release("s1", BOB);
        if (holdsBob) {
          const other = await deviceClaims.claim("s2", [BOB]);
          if (!other.ok) throw new Error("claim");
          other.done(true);
        }
        await addStep(registry, ALICE, POKE, {}, { session: "s1" });
        if (holdsBob) {
          // bob stays free for another recording.
          await start({ udid: BOB }, "other");
          await finish("other");
          deviceClaims.release("s2");
        } else {
          // s1 holds bob again, so another session cannot claim him.
          expect((await deviceClaims.claim("s2", [BOB])).ok).toBe(false);
        }
      }
    } finally {
      await finish();
      deviceClaims.release("s1");
      deviceClaims.release("s2");
    }
  });

  it("refuses a when tag that nests too deep with the when: blocks of its step before cleanup runs", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await fs.writeFile(
      path.join(path.dirname(file()), "login.yaml"),
      "steps:\n  - tool: poke\nshutdown:\n  - tool: poke\n"
    );
    await addStep(registry, ALICE, "run: login.yaml");
    const when = Array.from({ length: 19 }, () => "platform: android");
    const inline = "{ when: { platform: android }, steps: [{ tool: poke }] }";
    const { code, message } = await refusal(
      addStep(registry, ALICE, inline, { shutdown: true, when })
    );
    expect(code).toBe("TOOL_INPUT_INVALID");
    expect(message).toMatch(/^Nothing ran/);
    expect(message).not.toMatch(/Separately/);
    expect(pokes()).toEqual([ALICE]);
    await addStep(registry, ALICE, inline, { shutdown: true, when: when.slice(1) });
    expect(pokes()).toEqual([ALICE, ALICE, ALICE]);
    await finish();
  });

  it("refuses a when tag that would nest too deep with its device block before it runs", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const when = Array.from({ length: 20 }, () => "platform: android");
    expect(await refusal(addStep(registry, ALICE, POKE, { when }))).toEqual({
      code: "TOOL_INPUT_INVALID",
      message: "Nothing ran: inside its device block, a when tag takes at most 19 guards.",
    });
    // A script refuses it before it runs.
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    const marker = path.join(root, "ran");
    await fs.writeFile(
      path.join(root, "scripts", "mark.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`
    );
    const script = createFlowAddScriptTool(registry).execute(
      {},
      { name: "chat", project_root: root, path: "../../scripts/mark.mjs", udid: ALICE, when }
    );
    expect((await refusal(script)).message).toMatch(/at most 19 guards/);
    await expect(fs.access(marker)).rejects.toThrow();
    expect(pokes()).toEqual([]);
    await addStep(registry, ALICE, POKE, { when: when.slice(1) });
    expect(pokes()).toEqual([ALICE]);
    await finish();
  });

  it.each([
    ["udid and device_map", { udid: ALICE, device_map: { alice: ALICE, bob: BOB } }, /not both/],
    ["neither", {}, /Pass udid for a test on one device, or device_map/],
    ["one name", { device_map: { alice: ALICE } }, /needs two or more devices/],
    [
      "one device twice",
      { device_map: { alice: ALICE, bob: ALICE } },
      /binds alice and bob to one device, emulator-5554/,
    ],
    [
      "requires",
      { device_map: { alice: ALICE, bob: BOB }, requires: { platform: "android" } },
      /requires does not apply with device_map/,
    ],
    [
      "a bad name",
      { device_map: { "alice": ALICE, "2bob": BOB } },
      /^device_map device name "2bob" must start/,
    ],
  ])("refuses %s before the file changes", async (_label, params, pattern) => {
    expect((await refusal(start(params))).message).toMatch(pattern);
    await expect(fs.access(file())).rejects.toThrow();
  });

  it("refuses a step for a device the recording does not hold, and a device: block", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    expect((await refusal(addStep(registry, CAROL, POKE))).message).toBe(
      `Nothing ran. This recording runs on alice (${ALICE}), bob (${BOB}). Send each step with ` +
        "the udid of the device it acts on."
    );
    expect(
      (await refusal(addStep(registry, ALICE, `{ device: alice, steps: [${POKE}] }`))).message
    ).toMatch(/^Nothing ran: a step line cannot hold a device: block\./);
    expect(pokes()).toEqual([]);
    expect(parseFlow(await fs.readFile(file(), "utf8")).steps).toEqual([]);
  });

  it("says a new device block only for the step that opened it", async () => {
    const { registry } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const opened = await addStep(registry, ALICE, POKE, { when: "platform: android" });
    expect(opened.message).toBe(
      "Recorded step 1 of when block 1.1 (platform android) in device block 1 (alice), " +
        "a new device block. It opened the block: its guard held."
    );
    const joined = await addStep(registry, ALICE, POKE, { when: "platform: android" });
    expect(joined.message).toBe(
      "Recorded step 2 of when block 1.1 (platform android) in device block 1 (alice). " +
        "It joined the block without a guard check."
    );
  });

  it("puts a when block inside the device block, and refuses a platform its device is not", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await addStep(registry, ALICE, POKE);
    const opened = await addStep(registry, ALICE, POKE, { when: "platform: android" });
    expect(opened.message).toBe(
      "Recorded step 1 of when block 1.2 (platform android) in device block 1 (alice). " +
        "It opened the block: its guard held."
    );
    const joined = await addStep(registry, ALICE, POKE, { when: "platform: android" });
    expect(joined.message).toBe(
      "Recorded step 2 of when block 1.2 (platform android) in device block 1 (alice). " +
        "It joined the block without a guard check."
    );
    // `devices:` gives bob android: a block for ios could never run on it.
    const never =
      "Nothing ran: devices: gives bob the platform android, so the guard platform ios " +
      "never holds in its block. Send the step without it.";
    expect((await refusal(addStep(registry, BOB, POKE, { when: "platform: ios" }))).message).toBe(
      never
    );
    expect((await refusal(echo("ios only", { udid: BOB, when: "platform: ios" }))).message).toBe(
      never
    );
    expect(pokes()).toEqual([ALICE, ALICE, ALICE]);

    const finished = await finish();
    expect(finished.notRun).toBeUndefined();
    // The when block counts as one step, as in a one-device recording.
    expect(finished.message).toContain("(2 steps)");
    expect(parseFlow(await fs.readFile(file(), "utf8")).steps).toEqual([
      {
        kind: "device",
        device: "alice",
        steps: [
          { kind: "tool", name: "poke", args: {} },
          {
            kind: "when",
            condition: { kind: "platform", platform: "android" },
            steps: [
              { kind: "tool", name: "poke", args: {} },
              { kind: "tool", name: "poke", args: {} },
            ],
          },
        ],
      },
    ]);
  });

  it("refuses a when: block in the step line for a platform its device is not", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    const step = "{ when: { platform: ios }, steps: [{ tool: poke }] }";
    expect((await refusal(addStep(registry, ALICE, step))).message).toBe(
      "Nothing ran: devices: gives alice the platform android, so the guard platform ios " +
        "never holds in its block. Send the step without it."
    );
    expect(pokes()).toEqual([]);
    await finish();
  });

  it("saves a step for another platform as not run when devices: gives the device none", async () => {
    const { registry, pokes } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await addStep(registry, ALICE, POKE);
    // A hand edit, or a HarmonyOS device, leaves bob without a platform.
    const yaml = await fs.readFile(file(), "utf8");
    await fs.writeFile(
      file(),
      yaml.replace(/( {2}bob:\n) {4}platform: android\n( {4}runtimeKind: \w+\n)?/, "$1    {}\n")
    );
    const other = await addStep(registry, BOB, POKE, { when: "platform: ios" });
    expect(other.message).toBe(
      "Recorded step 1 of when block 2.1 (platform ios) in device block 2 (bob), " +
        "a new device block. It did not run: see warning."
    );
    expect(pokes()).toEqual([ALICE]);
    expect((await finish()).notRun).toEqual(["2.1. when: platform ios (1 step)"]);
  });

  it("counts the shutdown steps in device blocks", async () => {
    const { registry } = mockRegistry();
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await addStep(registry, ALICE, POKE, { shutdown: true });
    const second = await addStep(registry, ALICE, POKE, { shutdown: true });
    expect(second.stepCount).toBe(2);
    expect(await finish()).toMatchObject({ shutdownSteps: 2 });
  });

  it("saves an echo or a script in the block of its udid, and outside the blocks without one", async () => {
    const { registry } = mockRegistry();
    await fs.mkdir(path.join(root, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(root, "scripts", "seed.mjs"),
      "output.device = process.env.ARGENT_DEVICE_ID ?? null;\n"
    );
    const script = (extra: Record<string, unknown>) =>
      createFlowAddScriptTool(registry).execute(
        {},
        { name: "chat", project_root: root, path: "../../scripts/seed.mjs", ...extra }
      );
    await start({ device_map: { alice: ALICE, bob: BOB } });
    await addStep(registry, BOB, POKE);
    expect((await echo("on bob", { udid: BOB })).message).toBe(
      'Echo added to "chat" e2e test. Recorded step 2 of device block 1 (bob).'
    );
    const seeded = await script({ udid: ALICE });
    expect(seeded).toMatchObject({
      status: "pass",
      recorded: "2.1. script: ../../scripts/seed.mjs",
    });
    expect(seeded.message).toContain(
      "Recorded step 1 of device block 2 (alice), a new device block."
    );
    expect(JSON.parse(seeded.outputJson!)).toEqual({ device: ALICE });
    expect((await script({})).message).toContain("Recorded step 3.");
    expect((await echo("done")).message).toBe('Echo added to "chat" e2e test. Recorded step 4.');

    expect((await refusal(echo("where?", { udid: CAROL }))).message).toMatch(
      /This recording runs on alice/
    );
    expect((await refusal(echo("tagged", { when: "platform: android" }))).message).toBe(
      "Nothing ran. A when tag in a multi-device recording needs the udid of the device whose " +
        "block the step goes into."
    );

    const steps = parseFlow(await fs.readFile(file(), "utf8")).steps;
    expect(steps.map((s) => (s.kind === "device" ? `device ${s.device}` : s.kind))).toEqual([
      "device bob",
      "device alice",
      "script",
      "echo",
    ]);
    expect(steps[0]).toMatchObject({ steps: [{ kind: "tool" }, { kind: "echo" }] });
  });
});
