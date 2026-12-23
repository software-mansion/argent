import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildChart, drawChart, readGraph, withoutRules } from "../src/model-chart.js";
import { collectReport, readRules } from "../src/model-report.js";
import { reportPage } from "../src/model-report-page.js";
import type { ModelTrace, TlcOptions, TlcResult } from "../src/model-tlc.js";

const runTlc = vi.hoisted(() => vi.fn<(options: TlcOptions) => Promise<TlcResult>>());
vi.mock("../src/model-tlc.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/model-tlc.js")>()),
  runTlc,
}));

/** A sequence through states with one variable. */
function sequence(start: string, ...steps: [string, string][]): ModelTrace {
  let before = { at: start };
  return {
    start: before,
    steps: steps.map(([action, at]) => {
      const step = { action, parameters: {}, before, after: { at } };
      before = step.after;
      return step;
    }),
  };
}

/** A graph as TLC writes it: a line for each state and each step. */
function dot(states: [number, string, boolean][], steps: [number, number, string][]): string {
  return [
    "strict digraph DiskGraph {",
    ...states.map(([id, at, holds]) => {
      const json = JSON.stringify(JSON.stringify({ holds, vars: { at } }));
      return `${id} [label=${JSON.stringify(`json = ${json}`)},tooltip="/\\\\ at = 1"];`;
    }),
    ...steps.map(([from, to, action]) => `${from} -> ${to} [label="${action}",color="black"];`),
    "}",
  ].join("\n");
}

const view = {
  state: ({ at }: Record<string, unknown>) => String(at),
  step: (action: string) => action.toLowerCase(),
};

describe("withoutRules", () => {
  it("removes rules over several lines and keeps the rest", () => {
    const config = [
      "\\* INVARIANT InAComment",
      "SPECIFICATION Spec",
      "INVARIANTS TypeOK",
      "  Once",
      "CONSTANTS",
      '  None = "none"',
      "PROPERTY Later CHECK_DEADLOCK FALSE",
    ].join("\n");
    const left = withoutRules(config);
    expect(left.split(/\s+/)).toEqual([
      "SPECIFICATION",
      "Spec",
      "CONSTANTS",
      "None",
      "=",
      '"none"',
      "CHECK_DEADLOCK",
      "FALSE",
    ]);
  });
});

describe("the chart", () => {
  it("reads states with quotes and line breaks, and action names without their parameters", () => {
    const graph = readGraph(
      dot(
        [
          [-1, 'say "hi"\nthere', false],
          [2, "b", true],
        ],
        [[-1, 2, "Send(1)"]]
      )
    );
    expect(graph.states.get("-1")).toEqual({ vars: { at: 'say "hi"\nthere' }, holds: false });
    expect(graph.steps).toEqual([{ from: "-1", to: "2", action: "Send" }]);
  });

  it("makes one box of states with the same name and marks where the rule breaks", () => {
    const graph = readGraph(
      dot(
        [
          [1, "home", true],
          [2, "sent", true],
          [3, "sent", false],
          [4, "lost", false],
        ],
        [
          [1, 2, "Tap"],
          [2, 3, "Wait"],
          [3, 4, "Drop"],
          [2, 1, "Back"],
        ]
      )
    );
    const bug = sequence("home", ["Tap", "sent"], ["Drop", "lost"]);
    const { boxes, arrows } = buildChart(graph, view, bug, null);
    expect(boxes).toEqual([
      { name: "home", start: true, end: false, kept: false, breaks: "none" },
      { name: "sent", start: false, end: false, kept: false, breaks: "some" },
      { name: "lost", start: false, end: true, kept: false, breaks: "all" },
    ]);
    // "Wait" stays inside a box, so it has no arrow.
    expect(arrows.map(({ from, to, path: steps }) => [from, to, steps])).toEqual([
      ["home", "sent", [1]],
      ["sent", "lost", [2]],
      ["sent", "home", []],
    ]);
  });

  it("keeps both paths when the model is too big to draw", () => {
    const others = Array.from({ length: 14 }, (_, i): [number, string, boolean] => [
      i + 10,
      `other ${i}`,
      true,
    ]);
    const graph = readGraph(
      dot(
        [[1, "home", true], [2, "lost", false], [3, "kept", true], ...others],
        [
          [1, 2, "Drop"],
          [1, 3, "Keep"],
          ...others.map(([id]): [number, number, string] => [1, id, "Other"]),
        ]
      )
    );
    const chart = buildChart(
      graph,
      view,
      sequence("home", ["Drop", "lost"]),
      sequence("home", ["Keep", "kept"])
    );
    expect(chart.boxes.map(({ name }) => name)).toEqual(["home", "lost", "kept"]);
    expect(chart.whole).toBe(false);
  });

  it("names the steps that a chart can't show", () => {
    const graph = readGraph(dot([[1, "home", true]], []));
    const bug = sequence("home", ["Tap", "home"], ["Drop", "lost"]);
    expect(buildChart(graph, view, bug, null).unseen).toEqual([{ step: 1, box: "home" }]);
  });

  it("escapes names", () => {
    const trace = sequence("<b>", ["<i>", "lost"]);
    const svg = drawChart(
      buildChart({ states: new Map(), steps: [] }, view, trace, null),
      "c",
      "x"
    );
    expect(svg).not.toMatch(/<b>|<i>/);
  });
});

describe("readRules", () => {
  it("reads what the page shows", () => {
    const text = [
      "# Send: rules and assumptions",
      "## Rules",
      "### R1: A message is sent once",
      "",
      "- Source: assumed. Nothing says so.",
      "- In the model: `Once`",
      "- Result: predicted to break",
      "- Steps: tap twice",
      "",
      "### R2: Nothing is lost",
      "- Source: user",
      "- In the model: `Kept`",
      "- Result: holds in the model",
      "",
      "## Left out",
      "- Images",
      "## Where the model comes from",
      "Commit: `abc123`",
    ].join("\n");
    expect(readRules(text)).toEqual({
      rules: [
        {
          id: "R1",
          sentence: "A message is sent once",
          source: "assumed. Nothing says so.",
          name: "Once",
          result: "predicted to break",
        },
        {
          id: "R2",
          sentence: "Nothing is lost",
          source: "user",
          name: "Kept",
          result: "holds in the model",
        },
      ],
      leftOut: ["Images"],
      commit: "abc123",
    });
  });
});

describe("the report", () => {
  let dir: string;
  const file = (...names: string[]) => path.join(dir, ...names);
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), content);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-report-test-"));
    const trace = (action: string, at: string) => {
      const states = [
        [1, { at: "home" }],
        [2, { at }],
      ];
      return JSON.stringify({
        counterexample: { action: [[states[0], { name: action }, states[1]]], state: states },
      });
    };
    write(
      "rules.md",
      "## Rules\n\n### R1: Kept <always>\n\n- Source: assumed\n- In the model: `Kept`\n- Result: x\n"
    );
    write(
      "report.mjs",
      `export default { title: "Send", state: (v) => v.at, step: (a) => a,
        bugs: [{ rule: "R1", name: "Lost", control: "Fine", title: "It is lost", cause: "No check" }] };`
    );
    write("Replay.tla", "");
    write("Replay-Lost.cfg", "SPECIFICATION Spec\nINVARIANT Kept\n");
    write("SendTrace.tla", "");
    write("SendTrace.cfg", "");
    write("traces/Lost.json", trace("Drop", "lost"));
    write("traces/Fine.json", trace("Keep", "kept"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    runTlc.mockReset();
  });

  const record = (name: string) => {
    write(
      `evidence/${name}/recording.json`,
      JSON.stringify({
        start: { at: "home" },
        stopped: null,
        events: [{ do: name }, { see: "at", value: "x" }],
        steps: [{ action: name, predicted: { at: "lost" }, shown: { at: "lost" }, seconds: 4 }],
      })
    );
    write(`evidence/${name}/step-1.png`, name);
  };

  /** TLC, for a model in which the recordings of `broken` break the rule. */
  function tlc(broken: string[]): void {
    runTlc.mockImplementation(async ({ module, config, trace, states, graph }) => {
      if (graph) {
        fs.writeFileSync(
          `${graph}.dot`,
          dot(
            [
              [1, "home", true],
              [2, "lost", false],
            ],
            [[1, 2, "Drop"]]
          )
        );
        return { outcome: "holds", output: "", shortest: false };
      }
      const recorded = fs.readFileSync(module, "utf8");
      const withRule = fs.readFileSync(config, "utf8").includes("CONSTRAINT");
      if (withRule && broken.some((name) => recorded.includes(`"${name}"`))) {
        fs.writeFileSync(states!, "State 1:\n/\\ at = 1\n/\\ followed = 0\n");
        return { outcome: "holds", output: "", shortest: false };
      }
      const all = [
        [1, { followed: 0 }],
        [2, { followed: 2 }],
      ];
      fs.writeFileSync(
        trace!,
        JSON.stringify({
          counterexample: { action: [[all[0], { name: "A" }, all[1]]], state: all },
        })
      );
      return { outcome: "broken", output: "Invariant FollowsFewer is violated", shortest: true };
    });
  }

  const collect = async () => {
    const scratch = fs.mkdtempSync(file("scratch-"));
    const data = await collectReport(dir, scratch, () => {});
    return { verdict: data.bugs[0]!.verdict, page: reportPage(data) };
  };

  it("confirms a bug only with a recording that breaks the rule and a control that keeps it", async () => {
    tlc(["Lost"]);
    const unplayed = (await collect()).verdict;
    expect(unplayed.confirmed).toBe(false);
    expect(unplayed.reason).toMatch(/not replayed/);

    record("Lost");
    const alone = (await collect()).verdict;
    expect(alone.confirmed).toBe(false);
    expect(alone.reason).toMatch(/no recording of a control/);

    record("Fine");
    const { verdict, page } = await collect();
    expect(verdict.confirmed).toBe(true);
    expect(page).toContain("Broken in the app");

    // The replay finds the rule broken whatever happens, so it proves nothing.
    tlc(["Lost", "Fine"]);
    expect((await collect()).verdict.confirmed).toBe(false);

    tlc([]);
    const kept = await collect();
    expect(kept.verdict.confirmed).toBe(false);
    expect(kept.page).toContain("Not confirmed in the app");
    expect(kept.page).not.toContain("Broken in the app");
  });

  it("shows the picture of what a step changed, not of what it left alone", async () => {
    tlc(["Lost"]);
    record("Lost");
    record("Fine");
    fs.rmSync(file("evidence/Lost/step-1.png"));
    write("evidence/Lost/step-1-at-lost.png", "changed");
    write("evidence/Lost/step-1-other-same.png", "left alone");
    const { page } = await collect();
    expect(page).toContain(Buffer.from("changed").toString("base64"));
    expect(page).not.toContain(Buffer.from("left alone").toString("base64"));
  });

  it("is one file that loads nothing, and escapes the user's text", async () => {
    tlc(["Lost"]);
    record("Lost");
    record("Fine");
    const { page } = await collect();
    expect(page).toContain(`data:image/png;base64,${Buffer.from("Lost").toString("base64")}`);
    expect(page).toContain("Kept &lt;always&gt;");
    expect(page).not.toMatch(/(?:src|href)="(?!data:|#)/);
  });
});
