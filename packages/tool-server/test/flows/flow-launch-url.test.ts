import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";
import type { FlowTreeTarget } from "../../src/tools/flows/flow-actions";

// A `launch` step with a `url` starts the app through `restart-app`, which takes
// the link. The runner passes the url as the file spells it after vars and
// outputs resolve, leaves a `{{secret:NAME}}` placeholder for the tool, keeps
// the pin on the launched app, and refuses a platform that cannot take a url
// before it stops anything.

let treeTargets: Array<FlowTreeTarget | undefined>;
let foreground: string | undefined;
vi.mock("../../src/tools/flows/flow-ios-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-ios-tree")>()),
  queryIosSimulatorFlowTree: vi.fn(
    async (_r: unknown, _d: unknown, target?: FlowTreeTarget): Promise<DescribeTreeData> => {
      treeTargets.push(target ? { ...target } : undefined);
      return { tree: screen(), source: "ax-service" };
    }
  ),
  readIosSimulatorUiTree: vi.fn(async () => ({
    schemaVersion: 1,
    source: "ax-service",
    roots: [],
    truncated: false,
    foregroundApp: foreground,
    unsupportedFields: [],
    degraded: false,
  })),
}));

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const IOS = "00000000-0000-0000-0000-0000000000ab";
const VEGA = "amazon-4a27df03c9777152";
const HARMONY = "harmony-127.0.0.1:5555";
const REMOTE = `remote:${IOS}`;
const APP = "com.acme.app";
let tmpDir: string;

function screen(): DescribeNode {
  const frame = { x: 0.1, y: 0.1, width: 0.8, height: 0.1 };
  return {
    role: "AXWindow",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [{ role: "AXOther", frame, children: [], identifier: "ready", label: "Ready" }],
  };
}

/** Every tool call of the run, in order. */
let calls: Array<{ id: string; args: Record<string, unknown> }>;

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      calls.push({ id, args });
      if (id === "list-devices") return { devices: [] };
      if (id === "restart-app") foreground = args.bundleId as string;
      return { ok: true };
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
}

async function run(yaml: string, device = IOS, vars?: Record<string, string>) {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "link.yaml"), yaml, "utf8");
  const r = await createRunFlowTool(registry()).execute(
    {},
    { name: "link", project_root: tmpDir, device, ...(vars ? { vars } : {}) },
    { signal: new AbortController().signal } as never
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r as FlowRunResult;
}

const restarts = () => calls.filter((c) => c.id === "restart-app").map((c) => c.args);
const statuses = (r: FlowRunResult) => r.steps.map((s) => `${s.kind}:${s.status}`);
const READY = "  - assert: { visible: { id: ready } }\n";
const MISSING = "  - assert: { visible: { id: missing } }\n";

beforeEach(async () => {
  treeTargets = [];
  calls = [];
  foreground = undefined;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-launch-url-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("launch with a url", () => {
  it("passes the url to restart-app and pins later reads to the launched app", async () => {
    const r = await run(
      `version: 3\nsteps:\n  - launch: { ios: { app: ${APP}, url: "acme://scenario/split?a=1&b=2" } }\n${READY}`
    );

    expect(statuses(r)).toEqual(["launch:pass", "assert:pass"]);
    expect(restarts()).toEqual([
      expect.objectContaining({ bundleId: APP, url: "acme://scenario/split?a=1&b=2" }),
    ]);
    expect(treeTargets.length).toBeGreaterThan(0);
    expect(treeTargets.every((t) => t?.bundleId === APP)).toBe(true);
  });

  it("passes no url for an entry without one", async () => {
    await run(`version: 3\nsteps:\n  - launch: { ios: ${APP} }\n${READY}`);

    expect(restarts()).toHaveLength(1);
    expect(restarts()[0]).not.toHaveProperty("url");
  });

  it.each([
    ["its own entry", "ios"],
    ["the native entry it falls back to", "native"],
  ])("resolves only %s, so a script can produce just this platform's link", async (_n, key) => {
    // The script is a child process, which a fake timer would time out.
    vi.useRealTimers();
    await fs.mkdir(path.join(tmpDir, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, "scripts", "link.mjs"),
      'output.iosLink = "acme://ios";\n'
    );
    const r = await run(
      `version: 3\nsteps:\n  - script: { path: ../../scripts/link.mjs }\n` +
        `  - launch:\n      ${key}: { app: ${APP}, url: "{{output:iosLink}}" }\n` +
        `      android: { app: ${APP}, url: "{{output:androidLink}}" }\n${READY}`
    );

    expect(statuses(r)).toEqual(["script:pass", "launch:pass", "assert:pass"]);
    expect(restarts()).toEqual([expect.objectContaining({ url: "acme://ios" })]);
  });

  describe("needs the vars of the entry the device reads only", () => {
    const yaml = (key: string) =>
      `version: 3\nsteps:\n  - launch:\n      ${key}: { app: ${APP}, url: "acme://{{var:IOSV}}" }\n` +
      `      android: { app: ${APP}, url: "acme://{{var:ANDV}}" }\n${READY}`;

    it.each(["ios", "native"])("runs a %s entry without the android entry's var", async (key) => {
      const r = await run(yaml(key), IOS, { IOSV: "home" });

      expect(statuses(r)).toEqual(["launch:pass", "assert:pass"]);
      expect(restarts()).toEqual([expect.objectContaining({ url: "acme://home" })]);
    });

    it("refuses a run without the var of its own entry before step 1", async () => {
      await expect(run(yaml("ios"), IOS, { ANDV: "home" })).rejects.toThrow(
        "`launch.ios.url` takes {{var:IOSV}}, but the run sets no var IOSV (vars: ANDV)"
      );
      expect(restarts()).toEqual([]);
    });
  });

  it("resolves a var in the url, from the file or the run", async () => {
    const yaml = `version: 3\nvars:\n  scenario: split\nsteps:\n  - launch: { ios: { app: ${APP}, url: "acme://scenario/{{var:scenario}}" } }\n${READY}`;

    await run(yaml);
    await run(yaml, IOS, { scenario: "modal" });

    expect(restarts().map((a) => a.url)).toEqual([
      "acme://scenario/split",
      "acme://scenario/modal",
    ]);
  });

  it("fails before restart-app when the url resolves to no scheme", async () => {
    const r = await run(
      `version: 3\nsteps:\n  - launch: { ios: { app: ${APP}, url: "{{var:link}}" } }\n${READY}`,
      IOS,
      { link: "home" }
    );

    expect(statuses(r)).toEqual(["launch:error", "assert:skip"]);
    expect(r.steps[0]!.reason).toContain('`launch.ios.url` is "home", which has no scheme');
    expect(restarts()).toEqual([]);
  });

  it.each([
    ["in the file", `"acme://login?token={{secret:TOKEN}}"`, undefined],
    ["in a var", `"{{var:link}}"`, { link: "acme://login?token={{secret:TOKEN}}" }],
  ])(
    "leaves a secret placeholder %s for restart-app and takes no failure screenshot",
    async (_where, url, vars) => {
      // Defined, so the run's check of its vars finds it, and still not substituted.
      vi.stubEnv("ARGENT_SECRET_TOKEN", "t0k3n");
      const r = await run(
        `version: 3\nsteps:\n  - launch: { ios: { app: ${APP}, url: ${url} } }\n${MISSING}`,
        IOS,
        vars
      );

      expect(statuses(r)).toEqual(["launch:pass", "assert:fail"]);
      expect(restarts()[0]).toMatchObject({ url: "acme://login?token={{secret:TOKEN}}" });
      expect(JSON.stringify(calls)).not.toContain("t0k3n");
      expect(calls.some((c) => c.id === "screenshot")).toBe(false);
    }
  );

  const WORKS_ON = "It works on iOS and tvOS simulators, physical iPhones, and Android.";
  it.each([
    ["a native entry on Vega", VEGA, "native", "Vega. " + WORKS_ON + " Give `vega` its own"],
    [
      "a native entry on HarmonyOS",
      HARMONY,
      "native",
      "HarmonyOS. " + WORKS_ON + " A HarmonyOS run reads the `native` entry: remove its url",
    ],
    [
      "an ios entry on an Argent Cloud simulator",
      REMOTE,
      "ios",
      "an Argent Cloud simulator. " + WORKS_ON + " Run this e2e test on a local simulator",
    ],
  ])("fails %s with a url before stopping the app", async (_n, device, key, reason) => {
    const r = await run(
      `version: 3\nsteps:\n  - launch: { ${key}: { app: ${APP}, url: acme://home } }\n`,
      device
    );

    expect(statuses(r)).toEqual(["launch:error"]);
    expect(r.steps[0]!.reason).toContain(`launch with a url is not supported on ${reason}`);
    expect(restarts()).toEqual([]);
  });
});
