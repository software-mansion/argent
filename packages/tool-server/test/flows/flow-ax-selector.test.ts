import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { AXDescribeResponse, AXServiceApi } from "../../src/blueprints/ax-service";
import type { NativeDevtoolsApi } from "../../src/blueprints/native-devtools";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import {
  describeSelector,
  parseFlow,
  serializeFlow,
  type FlowSelector,
} from "../../src/tools/flows/flow-utils";
import { summarizeStep } from "../../src/tools/flows/flow-step-definitions";
import {
  __resetTypedSecretsForTesting,
  noteTypedSecrets,
  WITHHELD_INPUT_TEXT,
} from "../../src/utils/typed-secrets";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const IOS_SIM_UDID = "00000000-0000-0000-0000-0000000000ab";
const REMOTE_SIM_UDID = `remote:${IOS_SIM_UDID}`;

let tmpDir: string;

interface RecordedCall {
  id: string;
  args: Record<string, unknown>;
}

interface MockServicesOptions {
  nativeWindows?: unknown[];
  nativeUnavailable?: Error;
  axResponse?: AXDescribeResponse | (() => AXDescribeResponse);
  axDegraded?: boolean;
  axUnavailable?: Error;
  axDescribeError?: Error;
}

function makeNativeApi(opts: MockServicesOptions): NativeDevtoolsApi {
  return {
    listConnectedBundleIds: vi.fn(() => ["com.example.app"]),
    isConnected: vi.fn(() => true),
    appConnectionState: vi.fn(async () => "connected" as const),
    getAppState: vi.fn(async (bundleId: string) => ({
      bundleId,
      applicationState: "active" as const,
      foregroundActiveSceneCount: 1,
      foregroundInactiveSceneCount: 0,
    })),
    queryViewHierarchy: vi.fn(async () => ({
      screen: { width: 390, height: 844 },
      windows: opts.nativeWindows ?? [
        {
          className: "UIWindow",
          screenFrame: { x: 0, y: 0, width: 390, height: 844 },
          children: [
            {
              className: "RCTView",
              identifier: "rn-home-btn",
              label: "Home",
              screenFrame: { x: 39, y: 84.4, width: 156, height: 42.2 },
            },
          ],
        },
      ],
    })),
  } as unknown as NativeDevtoolsApi;
}

function makeAxApi(opts: MockServicesOptions): AXServiceApi {
  return {
    degraded: opts.axDegraded ?? false,
    describe: vi.fn(async () => {
      if (opts.axDescribeError) throw opts.axDescribeError;
      if (typeof opts.axResponse === "function") return opts.axResponse();
      return (
        opts.axResponse ?? {
          alertVisible: false,
          screenFrame: { width: 390, height: 844 },
          interfaceOrientation: "portrait",
          elements: [
            {
              identifier: "swiftui-email",
              label: "Email",
              value: "user@example.com",
              traits: ["textEntry"],
              frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.06 },
            },
            {
              label: "Web Article Heading",
              traits: ["staticText"],
              frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 },
            },
            {
              label: "Allow",
              traits: ["button"],
              frame: { x: 0.5, y: 0.6, width: 0.4, height: 0.08 },
            },
          ],
        }
      );
    }),
  } as unknown as AXServiceApi;
}

function makeRegistry(
  calls: RecordedCall[],
  opts: MockServicesOptions = {}
): { registry: Registry; nativeApi: NativeDevtoolsApi; axApi: AXServiceApi } {
  const nativeApi = makeNativeApi(opts);
  const axApi = makeAxApi(opts);
  const registry = {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      calls.push({ id, args });
      if (id === "list-devices") return { devices: [] };
      return { ok: true };
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    resolveService: vi.fn(async (urn: string) => {
      if (urn.startsWith("AXService:")) {
        if (opts.axUnavailable) throw opts.axUnavailable;
        return axApi;
      }
      if (urn.startsWith("NativeDevtools:")) {
        if (opts.nativeUnavailable) throw opts.nativeUnavailable;
        return nativeApi;
      }
      throw new Error(`Unexpected service URN: ${urn}`);
    }),
  } as unknown as Registry;
  return { registry, nativeApi, axApi };
}

async function writeRawFlow(name: string, yaml: string): Promise<void> {
  const dir = path.join(tmpDir, ".argent", "e2e");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.yaml`), yaml, "utf8");
}

function asRun(r: FlowRunResult | { notice: string }): FlowRunResult {
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-ax-selector-"));
  __resetTypedSecretsForTesting();
});

afterEach(async () => {
  __resetTypedSecretsForTesting();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("ax selector parsing and serialization", () => {
  it("parses and round-trips { ax: <selector> } across strict, loose, regex, and scoped forms", () => {
    const yaml = [
      "executionPrerequisite: ''",
      "steps:",
      "  - tap: { ax: { text: Allow } }",
      "  - tap: { ax: Allow }",
      "  - tap: { on: { ax: { id: swiftui-btn } }, times: 2 }",
      "  - type: { into: { ax: { id: swiftui-email } }, text: a@b.com }",
      "  - await: { visible: { ax: { text: { matches: '^Web .*' } } } }",
      "  - assert: { text: { in: { ax: { id: swiftui-email } }, equals: a@b.com } }",
      "  - tap: { ax: { text: Delete, within: { text: Confirm } } }",
      "  - tap: { ax: { any: true, next: { text: Wi-Fi } } }",
    ].join("\n");

    const parsed = parseFlow(yaml);
    const reserialized = serializeFlow(parsed);
    const reparsed = parseFlow(reserialized);
    expect(reparsed).toEqual(parsed);

    expect(parsed.steps[0]).toEqual({ kind: "tap", selector: { text: "Allow", ax: true } });
    expect(parsed.steps[1]).toEqual({
      kind: "tap",
      selector: { text: "Allow", loose: true, ax: true },
    });
    expect(parsed.steps[2]).toEqual({
      kind: "tap",
      selector: { identifier: "swiftui-btn", ax: true },
      times: 2,
    });
    expect(parsed.steps[6]).toEqual({
      kind: "tap",
      selector: { text: "Delete", within: { text: "Confirm" }, ax: true },
    });
  });

  it("rejects invalid ax spellings with actionable messages", () => {
    expect(() => parseFlow("steps:\n  - tap: { text: Allow, ax: true }\n")).toThrow(
      /`ax` wraps the whole selector/i
    );

    expect(() => parseFlow("steps:\n  - tap: { ax: true }\n")).toThrow(/`ax` wraps a selector/i);

    expect(() => parseFlow("steps:\n  - tap: { ax: { ax: { text: Allow } } }\n")).toThrow(
      /`ax` cannot be nested/i
    );

    expect(() =>
      parseFlow("steps:\n  - tap: { text: Delete, within: { ax: { text: Alert } } }\n")
    ).toThrow(/`ax` wraps the whole selector/i);

    expect(() => parseFlow("steps:\n  - tap: { ax: { text: Allow }, times: 2 }\n")).toThrow(
      /tap options form takes a nested selector/i
    );
  });

  it("renders ax selectors distinctly in describeSelector and summarizeStep", () => {
    const sel: FlowSelector = { text: "Allow", ax: true };
    expect(describeSelector(sel)).toBe('ax (text="Allow")');
    expect(summarizeStep({ kind: "tap", selector: sel }, 1)).toBe(
      '1. tap: {"ax":{"text":"Allow"}}'
    );
  });
});

describe("ax selector execution on iOS simulators", () => {
  it("reaches SwiftUI fields, WKWebView text, and SpringBoard alerts while default selectors still use UIView hierarchy", async () => {
    const calls: RecordedCall[] = [];
    const { registry, nativeApi, axApi } = makeRegistry(calls);

    await writeRawFlow(
      "ax-targets",
      [
        "executionPrerequisite: ''",
        "steps:",
        "  - tap: { id: rn-home-btn }",
        "  - await: { visible: { ax: { text: Web Article Heading } } }",
        "  - assert: { text: { in: { ax: { id: swiftui-email } }, contains: user@example.com } }",
        "  - tap: { ax: { text: Allow } }",
        "  - type: { into: { ax: { id: swiftui-email } }, text: next@example.com, submit: false }",
      ].join("\n")
    );

    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "ax-targets", project_root: tmpDir, device: IOS_SIM_UDID }
      )
    );

    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual([
      "tap:pass",
      "await:pass",
      "assert:pass",
      "tap:pass",
      "type:pass",
    ]);

    expect(result.steps[0]!.target).toBe("id=rn-home-btn");
    expect(result.steps[1]!.target).toBe('visible ax ("Web Article Heading")');
    expect(result.steps[3]!.target).toBe('ax ("Allow")');

    // Default selector used native-devtools; ax selectors used ax-service.
    expect(nativeApi.queryViewHierarchy).toHaveBeenCalled();
    expect(axApi.describe).toHaveBeenCalled();

    const taps = calls.filter((c) => c.id === "gesture-tap");
    expect(taps).toHaveLength(3);
    // Tap 1: rn-home-btn center (39+156/2)/390 = 0.3, (84.4+42.2/2)/844 = 0.125
    expect(taps[0]!.args.x).toBeCloseTo(0.3, 4);
    expect(taps[0]!.args.y).toBeCloseTo(0.125, 4);
    // Tap 2: Allow center (0.5 + 0.2 = 0.7, 0.6 + 0.04 = 0.64)
    expect(taps[1]!.args.x).toBeCloseTo(0.7, 4);
    expect(taps[1]!.args.y).toBeCloseTo(0.64, 4);
    // Tap 3: swiftui-email focus tap center (0.1 + 0.4 = 0.5, 0.2 + 0.03 = 0.23)
    expect(taps[2]!.args.x).toBeCloseTo(0.5, 4);
    expect(taps[2]!.args.y).toBeCloseTo(0.23, 4);

    const typed = calls.filter((c) => c.id === "keyboard");
    expect(typed).toHaveLength(1);
    expect(typed[0]!.args.text).toBe("next@example.com");
  });

  it("works when native-devtools is unavailable (e.g. SpringBoard / system apps) and on ios-remote", async () => {
    const calls: RecordedCall[] = [];
    const { registry } = makeRegistry(calls, {
      nativeUnavailable: new Error("no instrumented app"),
    });

    await writeRawFlow(
      "system-alert",
      [
        "executionPrerequisite: ''",
        "steps:",
        "  - when: { visible: { ax: { text: Allow } } }",
        "    steps:",
        "      - tap: { ax: { text: Allow } }",
      ].join("\n")
    );

    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "system-alert", project_root: tmpDir, device: REMOTE_SIM_UDID }
      )
    );

    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual(["when:pass", "tap:pass"]);
  });

  it("turns portrait-native AX frames into upright UI space on landscape simulators", async () => {
    const calls: RecordedCall[] = [];
    const { registry } = makeRegistry(calls, {
      axResponse: {
        alertVisible: false,
        screenFrame: { width: 390, height: 844 },
        interfaceOrientation: "landscapeLeft",
        elements: [
          {
            label: "Allow",
            traits: ["button"],
            // Portrait-native frame; under landscapeLeft,
            // nativeFrameToUi maps (x, y, w, h) -> (1 - y - h, x, h, w).
            frame: { x: 0.1, y: 0.2, width: 0.2, height: 0.4 },
          },
        ],
      },
    });

    await writeRawFlow(
      "landscape-ax",
      ["executionPrerequisite: ''", "steps:", "  - tap: { ax: { text: Allow } }"].join("\n")
    );

    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "landscape-ax", project_root: tmpDir, device: IOS_SIM_UDID }
      )
    );

    expect(result.ok).toBe(true);
    const tap = calls.find((c) => c.id === "gesture-tap");
    expect(tap).toBeDefined();
    // Upright frame: x=1-0.2-0.4=0.4, y=0.1, w=0.4, h=0.2 -> center (0.6, 0.2)
    expect(tap!.args.x).toBeCloseTo(0.6, 4);
    expect(tap!.args.y).toBeCloseTo(0.2, 4);
  });

  it("fails loudly instead of falsely passing hidden when ax-service is degraded and empty", async () => {
    const calls: RecordedCall[] = [];
    const { registry } = makeRegistry(calls, {
      axDegraded: true,
      axResponse: {
        alertVisible: false,
        elements: [],
      },
    });

    await writeRawFlow(
      "degraded-ax",
      [
        "executionPrerequisite: ''",
        "steps:",
        "  - assert: { hidden: { ax: { text: Allow } } }",
      ].join("\n")
    );

    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "degraded-ax", project_root: tmpDir, device: IOS_SIM_UDID }
      )
    );

    expect(result.ok).toBe(false);
    expect(result.steps[0]!.status).toBe("fail");
    expect(result.steps[0]!.reason).toMatch(/boot-device.*force=true/i);
  });

  it("withholds AX text-field values in failed text-assertion quotes after a secret was typed", async () => {
    const calls: RecordedCall[] = [];
    const { registry } = makeRegistry(calls, {
      axResponse: {
        alertVisible: false,
        elements: [
          {
            identifier: "swiftui-token",
            label: "Token",
            value: "FORMATTED-SECRET-XYZ",
            traits: ["textEntry"],
            frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.06 },
          },
        ],
      },
    });
    noteTypedSecrets(IOS_SIM_UDID, [{ name: "API_TOKEN", value: "raw-secret" }]);

    await writeRawFlow(
      "secret-ax",
      [
        "executionPrerequisite: ''",
        "steps:",
        "  - assert: { text: { in: { ax: { id: swiftui-token } }, equals: wrong } }",
      ].join("\n")
    );

    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "secret-ax", project_root: tmpDir, device: IOS_SIM_UDID }
      )
    );

    expect(result.ok).toBe(false);
    expect(result.steps[0]!.reason).not.toContain("FORMATTED-SECRET-XYZ");
    expect(result.steps[0]!.reason).toContain(WITHHELD_INPUT_TEXT);
  });

  it("supports vars interpolation inside ax selectors", async () => {
    const calls: RecordedCall[] = [];
    const { registry } = makeRegistry(calls);

    await writeRawFlow(
      "ax-vars",
      [
        "executionPrerequisite: ''",
        "vars:",
        "  BUTTON: Allow",
        "steps:",
        '  - tap: { ax: { text: "{{var:BUTTON}}" } }',
      ].join("\n")
    );

    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "ax-vars", project_root: tmpDir, device: IOS_SIM_UDID }
      )
    );

    expect(result.ok).toBe(true);
    const tap = calls.find((c) => c.id === "gesture-tap");
    expect(tap!.args.x).toBeCloseTo(0.7, 4);
    expect(tap!.args.y).toBeCloseTo(0.64, 4);
  });

  it("supports mixed default and ax selectors in swipe and scroll-to", async () => {
    const calls: RecordedCall[] = [];
    let scrolled = false;
    const { registry } = makeRegistry(calls, {
      nativeWindows: [
        {
          className: "UIWindow",
          screenFrame: { x: 0, y: 0, width: 390, height: 844 },
          children: [
            {
              className: "UIScrollView",
              identifier: "rn-scroll",
              screenFrame: { x: 0, y: 84.4, width: 390, height: 675.2 },
            },
            {
              className: "RCTView",
              identifier: "rn-home-btn",
              label: "Home",
              screenFrame: { x: 39, y: 84.4, width: 156, height: 42.2 },
            },
          ],
        },
      ],
      axResponse: () => ({
        alertVisible: false,
        elements: [
          {
            label: "Allow",
            traits: ["button"],
            frame: { x: 0.5, y: 0.6, width: 0.4, height: 0.08 },
          },
          ...(scrolled
            ? [
                {
                  label: "Web Footer",
                  traits: ["staticText"],
                  frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.05 },
                },
              ]
            : []),
        ],
      }),
    });
    const origInvoke = registry.invokeTool as ReturnType<typeof vi.fn>;
    origInvoke.mockImplementation(async (id: string, args: Record<string, unknown>) => {
      calls.push({ id, args });
      if (id === "list-devices") return { devices: [] };
      if (id === "gesture-swipe") scrolled = true;
      return { ok: true };
    });

    await writeRawFlow(
      "mixed-ax",
      [
        "executionPrerequisite: ''",
        "steps:",
        "  - scroll-to: { target: { ax: { text: Web Footer } }, within: { id: rn-scroll } }",
        "  - swipe: { from: { id: rn-home-btn }, to: { ax: { text: Allow } } }",
      ].join("\n")
    );

    const result = asRun(
      await createRunFlowTool(registry).execute(
        {},
        { name: "mixed-ax", project_root: tmpDir, device: IOS_SIM_UDID }
      )
    );

    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => `${s.kind}:${s.status}`)).toEqual([
      "scroll-to:pass",
      "swipe:pass",
    ]);
    const swipes = calls.filter((c) => c.id === "gesture-swipe");
    expect(swipes.length).toBeGreaterThanOrEqual(2);
    const lastSwipe = swipes[swipes.length - 1]!;
    expect(lastSwipe.args.fromX).toBeCloseTo(0.3, 4);
    expect(lastSwipe.args.fromY).toBeCloseTo(0.125, 4);
    expect(lastSwipe.args.toX).toBeCloseTo(0.7, 4);
    expect(lastSwipe.args.toY).toBeCloseTo(0.64, 4);
  });
});
