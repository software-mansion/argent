import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  e2e,
  parseRunArgs,
  renderFailedSteps,
  renderReport,
  renderSummary,
  summarizeFailure,
  type FlowReport,
  type StepReport,
} from "../src/e2e.js";
import { ARTIFACT_MARKER, materializeArtifacts } from "@argent/tools-client";
import { FlagParseException } from "../src/flag-parser.js";

const toolsClientMock = vi.hoisted(() => ({
  callTool: vi.fn(),
  baseUrl: vi.fn(async () => ({ url: "http://127.0.0.1:4141", token: "tok" })),
}));

vi.mock("@argent/tools-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/tools-client")>()),
  createToolsClient: vi.fn(() => toolsClientMock),
  getResolvedToolsUrl: vi.fn(async () => ({ url: null, source: "none" })),
  materializeArtifacts: vi.fn(async (data: unknown) => ({ result: data, images: [] })),
}));

vi.mock("@argent/configuration-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@argent/configuration-core")>();
  const isFeatureEnabled: typeof actual.isFeatureEnabled = (name, ...rest) =>
    name === "macos-apps" ? false : actual.isFeatureEnabled(name, ...rest);
  return { ...actual, isFeatureEnabled };
});

const MULTI_DEVICE_YAML = `version: 3
devices:
  alice: { platform: ios, runtimeKind: mobile }
  bob: { platform: [android, ios] }
steps:
  - device: alice
    steps:
      - launch: com.example.chat
`;

const ONE_DEVICE_YAML = `version: 3
requires:
  platform: ios
steps:
  - launch: com.example.chat
`;

/** A multi-device run where bob's await failed. */
const MULTI_REPORT: FlowReport = {
  e2eTest: "chat",
  device: "",
  devices: { alice: "SIM-1", bob: "EMU-1" },
  ok: false,
  passed: 2,
  failed: 1,
  skipped: 0,
  errored: 0,
  steps: [
    {
      index: 0,
      kind: "device",
      status: "pass",
      target: "alice (SIM-1)",
      reason: "on alice: SIM-1",
      device: "alice",
    },
    { index: 1, kind: "launch", status: "pass", depth: 1, device: "alice" },
    {
      index: 2,
      kind: "device",
      status: "pass",
      target: "bob (EMU-1)",
      reason: "on bob: EMU-1",
      device: "bob",
    },
    {
      index: 3,
      kind: "await",
      status: "fail",
      target: 'visible text "Hello"',
      reason: "timed out after 10000ms",
      depth: 1,
      device: "bob",
    },
  ] satisfies StepReport[],
};

describe("--device name=id", () => {
  it("collects name=id bindings into deviceMap beside one plain device id", () => {
    expect(
      parseRunArgs([
        "chat.yaml",
        "--device",
        "alice=SIM-1",
        "--device=bob=emulator-5554",
        "--device",
        "SIM-9",
      ])
    ).toMatchObject({
      device: "SIM-9",
      deviceMap: { alice: "SIM-1", bob: "emulator-5554" },
    });
    expect(parseRunArgs(["chat.yaml", "--device", "SIM-9"])).not.toHaveProperty("deviceMap");
  });

  it.each([
    [["--device", "A", "--device", "B"], '--device takes one device id, got "A" and "B"'],
    [["--device", "alice=A", "--device", "alice=B"], '--device binds "alice" more than once'],
    [["--device", "=SIM-1"], "--device takes a device id or name=id"],
    [["--device", "alice="], "--device takes a device id or name=id"],
    [["--device", "1st=SIM-1"], "--device takes a device id or name=id"],
  ])("refuses %j", (flags, message) => {
    expect(() => parseRunArgs(["chat.yaml", ...flags])).toThrow(FlagParseException);
    expect(() => parseRunArgs(["chat.yaml", ...flags])).toThrow(message);
  });
});

describe("argent e2e with a multi-device test", () => {
  let root: string;
  let previousCwd: string;
  let logs: string[];
  let errs: string[];
  const opts = { paths: {} as never };

  beforeEach(async () => {
    vi.clearAllMocks();
    root = await fsp.mkdtemp(path.join(tmpdir(), "argent-cli-multi-device-"));
    await fsp.mkdir(path.join(root, "tests"));
    await fsp.writeFile(path.join(root, "tests", "chat.yaml"), MULTI_DEVICE_YAML);
    await fsp.writeFile(path.join(root, "tests", "login.yaml"), ONE_DEVICE_YAML);
    previousCwd = process.cwd();
    process.chdir(root);
    logs = [];
    errs = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void errs.push(a.join(" ")));
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as typeof process.exit);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(previousCwd);
    await fsp.rm(root, { recursive: true, force: true });
  });

  const payloadFor = (file: string): Record<string, unknown> | undefined =>
    toolsClientMock.callTool.mock.calls.find(([, payload]) =>
      (payload as { e2e_test_path: string }).e2e_test_path.endsWith(file)
    )?.[1];

  it("refuses two plain device ids as a --json usage error, exit 2", async () => {
    await expect(
      e2e(["run", "tests/chat.yaml", "--device", "A", "--device", "B", "--json"], opts)
    ).rejects.toThrow("process.exit:2");
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
    expect(JSON.parse(errs[0]!)).toMatchObject({
      event: "error",
      error: expect.stringContaining('--device takes one device id, got "A" and "B"'),
    });
  });

  it("saves recordings of passed, failed, and nested steps, and keeps the report when one is lost", async () => {
    const step = (id: string, status: string) => ({
      kind: "tool",
      status,
      tool: "audio-record-stop",
      result: {
        path: {
          [ARTIFACT_MARKER]: true,
          kind: "audio-recording",
          id,
          size: 44,
          filename: `${id}.wav`,
          mimeType: "audio/wav",
          hostPath: `/server/${id}.wav`,
          saveDir: ".argent/recordings",
        },
      },
    });
    vi.mocked(materializeArtifacts).mockImplementation(async (value) => {
      const { id } = value as { id: string };
      return { result: id === "lost" ? null : `/saved/${id}.wav`, images: [] };
    });
    toolsClientMock.callTool.mockResolvedValueOnce({
      data: {
        ...MULTI_REPORT,
        ok: false,
        failed: 1,
        steps: [
          step("passed", "pass"),
          step("lost", "pass"),
          {
            kind: "tool",
            status: "pass",
            tool: "e2e-execute",
            result: { steps: [step("nested", "pass")] },
          },
          step("failed", "fail"),
        ],
      },
    });
    await expect(e2e(["run", "tests/chat.yaml", "--json"], opts)).rejects.toThrow("process.exit:1");
    const { steps } = JSON.parse(logs.join("\n"));
    expect(steps[0].artifacts.audio).toBe("/saved/passed.wav");
    expect(steps[2].result.steps[0].artifacts.audio).toBe("/saved/nested.wav");
    expect(steps[3].artifacts.audio).toBe("/saved/failed.wav");
    expect(errs.join("\n")).toContain("could not save lost.wav");
  });

  it("sends a single test every binding as device_map, beside a plain device", async () => {
    toolsClientMock.callTool.mockResolvedValue({ data: { ...MULTI_REPORT, ok: true } });
    await expect(
      e2e(["run", "tests/chat.yaml", "--device", "alice=SIM-1", "--device", "SIM-9"], opts)
    ).rejects.toThrow("process.exit:0");
    expect(payloadFor("chat.yaml")).toMatchObject({
      device: "SIM-9",
      device_map: { alice: "SIM-1" },
    });
  });

  it("gives a directory run's multi-device test only its own bindings, a one-device test only the id", async () => {
    toolsClientMock.callTool.mockResolvedValue({ data: MULTI_REPORT });
    await fsp.writeFile(
      path.join(root, "tests", "call.yaml"),
      MULTI_DEVICE_YAML.replace("alice:", "carol:").replace("device: alice", "device: carol")
    );
    // carol is call.yaml's name: chat.yaml does not declare it, so it is not sent there.
    const flags = ["alice=SIM-1", "SIM-9", "bob=EMU-1", "carol=SIM-2"].flatMap((v) => [
      "--device",
      v,
    ]);
    await expect(e2e(["run", "./tests", ...flags], opts)).rejects.toThrow("process.exit:1");

    const multi = payloadFor("chat.yaml")!;
    expect(multi.device_map).toEqual({ alice: "SIM-1", bob: "EMU-1" });
    expect(multi).not.toHaveProperty("device");
    expect(payloadFor("call.yaml")!.device_map).toEqual({ carol: "SIM-2", bob: "EMU-1" });
    const one = payloadFor("login.yaml")!;
    expect(one.device).toBe("SIM-9");
    expect(one).not.toHaveProperty("device_map");

    const reruns = logs.filter((line) => line.includes("re-run:"));
    expect(reruns).toEqual([
      `    re-run: argent e2e run tests/call.yaml --device bob=EMU-1 --device carol=SIM-2`,
      `    re-run: argent e2e run tests/chat.yaml --device alice=SIM-1 --device bob=EMU-1`,
      `    re-run: argent e2e run tests/login.yaml --device SIM-9`,
    ]);
  });

  it("refuses a directory run's binding whose name no test it runs declares, exit 2", async () => {
    await expect(
      e2e(["run", "./tests", "--device", "alcie=SIM-1", "--device", "bob=EMU-1"], opts)
    ).rejects.toThrow("process.exit:2");
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(
      /^--device alcie=SIM-1 names no device of the multi-device e2e tests in \S+\/tests\. Their devices: alice, bob\.$/
    );

    // A test the CLI cannot read may declare any name: the run goes ahead and
    // reports the test, instead of a false refusal that hides it.
    errs.length = 0;
    toolsClientMock.callTool.mockResolvedValue({ data: { ...MULTI_REPORT, ok: true } });
    await fsp.writeFile(
      path.join(root, "tests", "typo.yaml"),
      MULTI_DEVICE_YAML.replace("alice:", "carol:").replace("device: alice", "device: carol") +
        "  - tap: {id: [\n"
    );
    await expect(
      e2e(["run", "./tests", "--device", "carol=SIM-3", "--device", "bob=EMU-1"], opts)
    ).rejects.toThrow("process.exit:0");
    expect(errs).toEqual([]);
    expect(payloadFor("typo.yaml")).toBeDefined();
    expect(payloadFor("chat.yaml")!.device_map).toEqual({ bob: "EMU-1" });
    await fsp.rm(path.join(root, "tests", "typo.yaml"));
    toolsClientMock.callTool.mockReset();

    // A name that only a test of an invalid suite declares is not a typo: the
    // suite is reported, and its re-run line keeps only that suite's names.
    errs.length = 0;
    logs.length = 0;
    await fsp.mkdir(path.join(root, "tests", "broken"));
    await fsp.writeFile(
      path.join(root, "tests", "broken", "call.yaml"),
      MULTI_DEVICE_YAML.replace("alice:", "carol:").replace("device: alice", "device: carol")
    );
    await fsp.writeFile(path.join(root, "tests", "broken", "suite.config.yaml"), "tests: [nope]\n");
    toolsClientMock.callTool.mockResolvedValue({ data: { ...MULTI_REPORT, ok: true } });
    await expect(
      e2e(["run", "./tests", "-r", "--device", "carol=SIM-2", "--device", "alice=SIM-1"], opts)
    ).rejects.toThrow("process.exit:1");
    expect(errs.join("\n")).toContain("names no e2e test in this directory");
    const rerun = logs.find((line) => line.includes("re-run:") && line.includes("broken"));
    expect(rerun).toContain("--device carol=SIM-2");
    expect(rerun).not.toContain("alice=SIM-1");
    await fsp.rm(path.join(root, "tests", "broken"), { recursive: true });
    toolsClientMock.callTool.mockReset();

    // With no multi-device test at all, any binding names nothing.
    errs.length = 0;
    await fsp.rm(path.join(root, "tests", "chat.yaml"));
    await expect(
      e2e(["run", "./tests", "--device", "SIM-9", "--device", "alice=SIM-1"], opts)
    ).rejects.toThrow("process.exit:2");
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(
      /^--device alice=SIM-1 names no device: no e2e test in \S+\/tests declares a devices: map\.$/
    );
  });

  it("refuses a plain id when every test of a directory run is multi-device, exit 2", async () => {
    await fsp.rm(path.join(root, "tests", "login.yaml"));
    await expect(e2e(["run", "./tests", "--device", "SIM-9"], opts)).rejects.toThrow(
      "process.exit:2"
    );
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
    expect(errs[0]).toMatch(
      /^--device SIM-9 goes to one-device e2e tests, and every e2e test in \S+\/tests declares a devices: map\./
    );
  });

  it("lets the tool-server pick every device of a multi-device test given only a plain id", async () => {
    toolsClientMock.callTool.mockResolvedValue({ data: { ...MULTI_REPORT, ok: true } });
    await expect(e2e(["run", "./tests", "--device", "SIM-9"], opts)).rejects.toThrow(
      "process.exit:0"
    );
    const multi = payloadFor("chat.yaml")!;
    expect(multi).not.toHaveProperty("device");
    expect(multi).not.toHaveProperty("device_map");
    expect(payloadFor("login.yaml")!.device).toBe("SIM-9");
  });

  it("names the bound devices and the failed step's device in a directory run", async () => {
    toolsClientMock.callTool.mockResolvedValue({ data: MULTI_REPORT });
    await expect(e2e(["run", "./tests"], opts)).rejects.toThrow("process.exit:1");
    const out = logs.join("\n");
    expect(out).toContain("FAIL (started on alice: SIM-1, bob: EMU-1)");
    expect(out).toContain('✗ chat.yaml › step 4 await visible text "Hello" on bob');
  });

  it("lists each test's requires or devices map in list --json", async () => {
    await fsp.writeFile(
      path.join(root, "tests", "odd.yaml"),
      "version: 3\ndevices: [alice, bob]\nrequires: ios\nsteps: []\n"
    );
    await e2e(["list", "tests", "--json"], opts);
    expect(JSON.parse(logs.join("\n"))).toEqual({
      e2eTests: [
        {
          path: "tests/chat.yaml",
          devices: {
            alice: { platform: "ios", runtimeKind: "mobile" },
            bob: { platform: ["android", "ios"] },
          },
        },
        { path: "tests/login.yaml", requires: { platform: "ios" } },
        { path: "tests/odd.yaml" },
      ],
    });

    logs.length = 0;
    await fsp.mkdir(path.join(root, ".argent", "e2e"), { recursive: true });
    await fsp.writeFile(path.join(root, ".argent", "e2e", "chat.yaml"), MULTI_DEVICE_YAML);
    await e2e(["list", "--json"], opts);
    expect(JSON.parse(logs.join("\n")).e2eTests).toEqual([
      expect.objectContaining({
        name: "chat",
        devices: expect.objectContaining({ alice: { platform: "ios", runtimeKind: "mobile" } }),
      }),
    ]);
  });
});

describe("rendering a multi-device report", () => {
  it("heads the report with the bound devices and leaves the step lines unchanged", () => {
    const out = renderReport(MULTI_REPORT);
    expect(out.split("\n")[0]).toBe('E2E test "chat" on alice: SIM-1, bob: EMU-1');
    // The block marker above it already says where the full report's step ran.
    expect(out).toContain(
      '\n  ✓  3 device bob (EMU-1) — on bob: EMU-1\n  ✗  4   await visible text "Hello" — timed out'
    );
  });

  it("names the device of a failed step where its block marker is not shown", () => {
    expect(renderFailedSteps(MULTI_REPORT)).toContain(
      '  ✗  4   await visible text "Hello" on bob — timed out after 10000ms'
    );
    expect(summarizeFailure(MULTI_REPORT).headline).toBe(
      'step 4 await visible text "Hello" on bob'
    );
    // A block marker that errored names its device in its own target already.
    const markerErrored: FlowReport = {
      ...MULTI_REPORT,
      steps: [{ index: 0, kind: "device", status: "error", target: "carol", device: "carol" }],
    };
    expect(summarizeFailure(markerErrored).headline).toBe("step 1 device carol");
    expect(renderSummary(MULTI_REPORT, { withDevice: true })).toMatch(
      /^FAIL \(started on alice: SIM-1, bob: EMU-1\) — /
    );
  });
});
