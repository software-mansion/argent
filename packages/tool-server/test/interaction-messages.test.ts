import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FAILURE_CODES, Registry, type FailureSignal } from "@argent/registry";
import { createRegistry } from "../src/utils/setup-registry";
import { definitionsById } from "./helpers/catalog";
import { flowStartRecordingTool } from "../src/tools/flows/flow-start-recording";
import { createFlowAddStepTool } from "../src/tools/flows/flow-add-step";
import { formatScreenshotDiffSummary } from "../src/tools/screenshot-diff/screenshot-diff-summary";

const failureSignal: FailureSignal = {
  error_code: FAILURE_CODES.ARGENT_UNCLASSIFIED_FAILURE,
  failure_stage: "interaction_message_test",
  failure_area: "tool_server",
  error_kind: "unknown",
};

describe("tool interaction messages", () => {
  it("defines all three formatters for every tool", () => {
    const definitions = definitionsById(createRegistry());

    for (const [id, definition] of definitions) {
      expect(definition.interaction?.startedMsg, `${id}.startedMsg`).toBeTypeOf("function");
      expect(definition.interaction?.completedMsg, `${id}.completedMsg`).toBeTypeOf("function");
      expect(definition.interaction?.failedMsg, `${id}.failedMsg`).toBeTypeOf("function");
    }
  });

  it("formats messages from parameters, results, and failure signals", () => {
    const definitions = definitionsById(createRegistry());

    expect(
      definitions.get("gesture-tap")!.interaction!.completedMsg!({
        params: { udid: "device-1", x: 0.5, y: 0.25, clickCount: 2 },
        result: {},
      })
    ).toBe("Double-tapped at (50%, 25%)");

    // `keyboard` picks its wording from which of `text` / `key` was given, and
    // the two formatters see DIFFERENT sets of shapes. `startedMsg` renders
    // before `execute` runs, so it still sees a combined call — the one
    // `execute` is about to reject — and has to word four: text alone, key
    // alone, both, and neither. `completedMsg` runs only after a call that
    // succeeded, so the combined shape never reaches it and it words three. In
    // both, "neither" is a documented no-op returning { typed:"", keys:0 }
    // rather than an error (see keyboard-android.test.ts).
    const keyboard = definitions.get("keyboard")!.interaction!;
    expect(keyboard.startedMsg!({ params: { udid: "device-1", text: "hi" } })).toBe(
      "Entering text"
    );
    expect(keyboard.startedMsg!({ params: { udid: "device-1", key: "enter" } })).toBe(
      "Pressing a key"
    );
    // The combined shape, which only THIS formatter reaches: `startedMsg` runs
    // before the rejection. Without it, a `startedMsg` reduced to the two-way
    // text/key split would still satisfy every other assertion here while
    // announcing a rejected text+enter call as plain "Entering text".
    expect(keyboard.startedMsg!({ params: { udid: "device-1", text: "hi", key: "enter" } })).toBe(
      "Entering text and pressing a key"
    );
    // The empty request, on this formatter too. `completedMsg` appears in no
    // other test file, `startedMsg` only in this file's secret-leak check (which
    // every branch string satisfies), so neither empty-request branch is pinned
    // anywhere else. Narrowing BOTH to `params.text === undefined &&
    // params.key !== undefined` — so `keyboard {}` falls through to "Entering
    // text" / "Entered text" — stays green across the whole suite once this
    // assertion and its `completedMsg` twin below are removed. Both are
    // load-bearing.
    expect(keyboard.startedMsg!({ params: { udid: "device-1" } })).toBe("Pressing a key");
    expect(keyboard.completedMsg!({ params: { udid: "device-1", text: "hi" }, result: {} })).toBe(
      "Entered text"
    );
    expect(keyboard.completedMsg!({ params: { udid: "device-1", key: "enter" }, result: {} })).toBe(
      "Pressed a key"
    );
    // The third shape. "Pressed a key" for a call that pressed nothing is
    // inherited, not introduced here — pinned so the wording and the no-op
    // contract can only diverge deliberately.
    expect(keyboard.completedMsg!({ params: { udid: "device-1" }, result: {} })).toBe(
      "Pressed a key"
    );

    expect(
      definitions.get("screenshot")!.interaction!.completedMsg!({
        params: { udid: "device-1" },
        result: { image: { filename: "screenshot.png" } },
      })
    ).toBe("Captured screenshot screenshot.png");

    expect(
      definitions.get("gesture-tap")!.interaction!.failedMsg!({
        params: { udid: "device-1", x: 0.5, y: 0.25 },
        error: new Error("raw error"),
        failureSignal,
      })
    ).toBe(`Failed to tap at (50%, 25%): ${failureSignal.error_code}`);
  });

  it("carries the keyboard read-back's negative verdict into the completed line", () => {
    const definitions = definitionsById(createRegistry());
    const completed = definitions.get("keyboard")!.interaction!.completedMsg!;

    expect(completed({ params: { udid: "d", text: "hi" }, result: { verified: false } })).toBe(
      "Entered text (text did not land)"
    );
    expect(completed({ params: { udid: "d", text: "hi" }, result: { verified: true } })).toBe(
      "Entered text"
    );
    expect(completed({ params: { udid: "d", text: "hi" }, result: {} })).toBe("Entered text");
    expect(
      completed({ params: { udid: "d", text: "hi" }, result: { verified: false, warning: "w" } })
    ).toBe("Entered text");
    expect(
      completed({ params: { udid: "d", text: "hi", clear: true }, result: { verified: false } })
    ).toBe("Cleared field and entered text (text did not land)");
  });

  it("does not claim a comparison for a dimension-mismatch screenshot-diff", () => {
    const completedMsg =
      definitionsById(createRegistry()).get("screenshot-diff")!.interaction!.completedMsg!;
    const params = { udid: "device-1", baselinePath: "/a.png", currentPath: "/b.png" };

    expect(
      completedMsg({
        params,
        result: {
          summary: formatScreenshotDiffSummary({
            totalPixels: 288_000,
            differentPixels: 0,
            mismatchPercentage: 0,
            dimensionMismatch: {
              expected: { width: 360, height: 800 },
              actual: { width: 800, height: 360 },
            },
            regions: [],
          }),
        },
      })
    ).toBe("Skipped comparison - screenshot dimensions differ");

    expect(
      completedMsg({
        params,
        result: {
          summary: formatScreenshotDiffSummary({
            totalPixels: 288_000,
            differentPixels: 1_440,
            mismatchPercentage: 0.5,
            imageSize: { width: 360, height: 800 },
            regions: [],
          }),
        },
      })
    ).toBe("Compared screenshots");
  });

  it("names the flow from either source in flow-execute messages", () => {
    const definitions = definitionsById(createRegistry());
    const interaction = definitions.get("e2e-execute")!.interaction!;

    const byName = { name: "settings-explore", project_root: "/repo" };
    expect(interaction.startedMsg!({ params: byName })).toBe("Running e2e test settings-explore");
    expect(interaction.completedMsg!({ params: byName, result: {} })).toBe(
      "Ran e2e test settings-explore"
    );
    expect(interaction.failedMsg!({ params: byName, error: new Error("raw"), failureSignal })).toBe(
      `Failed to run e2e test settings-explore: ${failureSignal.error_code}`
    );

    // An e2e_test_path call has no name param — the messages derive the name from
    // the YAML basename instead of rendering "undefined".
    const byPath = { e2e_test_path: "/repo/flows/login.yaml", project_root: "/repo" };
    expect(interaction.startedMsg!({ params: byPath })).toBe("Running e2e test login");
    expect(interaction.completedMsg!({ params: byPath, result: {} })).toBe("Ran e2e test login");
    expect(interaction.failedMsg!({ params: byPath, error: new Error("raw"), failureSignal })).toBe(
      `Failed to run e2e test login: ${failureSignal.error_code}`
    );

    // Degenerate sources (these calls fail validation, but the started message
    // renders first) still say something honest — never "" or "undefined".
    expect(
      interaction.startedMsg!({
        params: { e2e_test_path: "/repo/flows/.yaml", project_root: "/repo" },
      })
    ).toBe("Running e2e test .yaml");
    // Unlike the bare ".yaml" above, this path has an empty basename stem, so
    // the raw path — not the stem — is what names the flow here.
    expect(interaction.startedMsg!({ params: { e2e_test_path: "/", project_root: "/repo" } })).toBe(
      "Running e2e test /"
    );
    expect(interaction.startedMsg!({ params: { project_root: "/repo" } })).toBe(
      "Running e2e test (unspecified)"
    );
  });

  it("distinguishes a fresh recording start from a destructive restart", () => {
    // A restart truncates and replaces a live take; if its message ever
    // collapsed to the same wording as a fresh start (or reported a step
    // count that was never actually obtained), an agent re-recording a flow
    // would have no way to notice it just destroyed prior work.
    const definitions = definitionsById(createRegistry());
    const completedMsg = definitions.get("e2e-start-recording")!.interaction!.completedMsg!;
    const params = { name: "checkout", project_root: "/tmp/proj" };

    expect(
      completedMsg({
        params,
        result: { message: "", flowFile: "", savedTo: "project" },
      })
    ).toBe("Started recording e2e test checkout");

    expect(
      completedMsg({
        params,
        result: { message: "", flowFile: "", savedTo: "project", restarted: true },
      })
    ).toBe("Restarted recording e2e test checkout, discarding the previous take");

    expect(
      completedMsg({
        params,
        result: {
          message: "",
          flowFile: "",
          savedTo: "project",
          restarted: true,
          discardedSteps: 1,
        },
      })
    ).toBe("Restarted recording e2e test checkout, discarding 1 step");

    expect(
      completedMsg({
        params,
        result: {
          message: "",
          flowFile: "",
          savedTo: "project",
          restarted: true,
          discardedSteps: 4,
        },
      })
    ).toBe("Restarted recording e2e test checkout, discarding 4 steps");
  });

  it("names the flow in every recording-tool interaction line", () => {
    // Recordings are concurrent, so several of these lines interleave in one log
    // and an unqualified "flow recording" would not say which one died or
    // finished. Hold every formatter on every recording tool to naming the flow
    // — the property the concurrency support introduced — including the failure
    // lines, which are the diagnostic when several recordings are live.
    const definitions = definitionsById(createRegistry());
    const name = "checkout";
    const params = { name, project_root: "/tmp/proj", command: "gesture-tap", message: "note" };
    // Each tool's OWN result shape. One shared `{ message, flowFile, savedTo }`
    // used to stand in for all of them, which stopped describing any once
    // the recorder dropped the per-step YAML: `flowFile` survives on start and
    // finish only, and add-step/add-echo report `stepCount` (plus `recorded`
    // on add-step) instead. A fixture that misdescribes the contract is the one
    // that gets copied into a test that does.
    const results: Record<string, Record<string, unknown>> = {
      "e2e-start-recording": { message: "", flowFile: "", savedTo: "project" },
      "e2e-add-step": {
        message: "",
        toolResult: {},
        stepCount: 1,
        recorded: "1. tap: (0.5, 0.3)",
        savedTo: "project",
      },
      "e2e-add-echo": { message: "", stepCount: 1, savedTo: "project" },
      "e2e-set-vars": { message: "", vars: {}, savedTo: "project" },
      "e2e-add-script": {
        message: "",
        status: "pass",
        stepCount: 1,
        recorded: "1. script: ../../scripts/seed.mjs",
        savedTo: "project",
      },
      "e2e-finish-recording": {
        message: "",
        path: "/tmp/proj/.argent/flows/checkout.yaml",
        executionPrerequisite: "",
        steps: 1,
        summary: ["1. tap: (0.5, 0.3)"],
        flowFile: "",
        savedTo: "project",
      },
    };

    for (const id of [
      "e2e-start-recording",
      "e2e-add-step",
      "e2e-add-echo",
      "e2e-set-vars",
      "e2e-add-script",
      "e2e-finish-recording",
    ]) {
      const i = definitions.get(id)!.interaction!;
      expect(i.startedMsg!({ params }), `${id}.startedMsg`).toContain(name);
      expect(i.completedMsg!({ params, result: results[id] }), `${id}.completedMsg`).toContain(
        name
      );
      expect(
        i.failedMsg!({ params, error: new Error("raw error"), failureSignal }),
        `${id}.failedMsg`
      ).toContain(name);
    }
  });

  it("does not announce a recorded step on the paths that record nothing", () => {
    const completedMsg =
      definitionsById(createRegistry()).get("e2e-add-step")!.interaction!.completedMsg!;
    const params = { name: "checkout", project_root: "/tmp/proj", command: "echo" };

    expect(
      completedMsg({ params, result: { message: "", toolResult: undefined, stepCount: 0 } })
    ).toBe("Recorded no echo step in e2e test checkout");
    expect(
      completedMsg({
        params,
        result: { message: "", toolResult: undefined, stepCount: 1, recorded: "1. echo: hi" },
      })
    ).toBe("Added echo step to e2e test checkout");
  });

  it("joins the record-nothing RESULT to the line the registry actually logs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "interaction-msg-"));
    try {
      await flowStartRecordingTool.execute(
        {},
        { name: "checkout", project_root: tmpDir, executionPrerequisite: "on the form" }
      );

      const registry = new Registry();
      registry.registerTool(createFlowAddStepTool(registry) as never);
      const completions: string[] = [];
      registry.events.on("toolCompleted", (_id, _callId, _ms, msg) => completions.push(msg));

      const result = await registry.invokeTool<{ recorded?: string }>("flow-add-step", {
        name: "checkout",
        project_root: tmpDir,
        command: "echo",
      });

      expect(result.recorded).toBeUndefined();
      expect(completions).toEqual(["Recorded no echo step in e2e test checkout"]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not expose sensitive inputs", () => {
    const definitions = definitionsById(createRegistry());
    const secret = "INTERACTION_MESSAGE_SECRET";
    const messages = [
      definitions.get("keyboard")!.interaction!.startedMsg!({
        params: { udid: "device-1", text: secret, key: secret },
      }),
      definitions.get("open-url")!.interaction!.startedMsg!({
        params: {
          udid: "device-1",
          url: `https://user:${secret}@example.com/path?token=${secret}#fragment`,
        },
      }),
      definitions.get("debugger-evaluate")!.interaction!.startedMsg!({
        params: { device_id: "device-1", port: 8081, expression: secret },
      }),
      definitions.get("chromium-cookies")!.interaction!.completedMsg!({
        params: { udid: "chromium-1", action: "set", name: "session", value: secret },
        result: { set: true },
      }),
      // Recordings are keyed by `name` + `project_root`, so both are required
      // and the message names the flow. The echoed `message` is the sensitive
      // part — it is caller-authored free text — and stays out.
      definitions.get("e2e-add-echo")!.interaction!.completedMsg!({
        params: { name: "checkout", project_root: "/tmp/proj", message: secret },
        result: { message: secret, stepCount: 1, savedTo: "project" },
      }),
    ];

    expect(messages.join("\n")).not.toContain(secret);
    expect(messages).toContain("Opening example.com");
    expect(messages).toContain("Added note to e2e test checkout");
  });
});
