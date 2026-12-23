import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { modelGraph } from "../src/model-chart.js";
import { readTrace, runTlc } from "../src/model-tlc.js";
import { validateRecording } from "../src/model-validate.js";

// These run the real TLC, which needs Java and downloads 4.5 MB on the first
// run, so they are off by default: ARGENT_TEST_TLC=1 turns them on. They cover
// what the other tests take from TLC on trust: its exit codes, its trace file,
// and that it stops at a state in which a CONSTRAINT is false.
describe.runIf(process.env.ARGENT_TEST_TLC === "1")("with the real TLC", () => {
  let dir: string;
  const file = (name: string) => path.join(dir, name);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-model-tlc-"));
    const files = {
      "Sends.tla": `---- MODULE Sends ----
EXTENDS Naturals
VARIABLES sent, arrived
vars == <<sent, arrived>>
Init == sent = 0 /\\ arrived = 0
Tap == sent < 2 /\\ sent' = sent + 1 /\\ UNCHANGED arrived
Arrive == arrived < sent /\\ arrived' = arrived + 1 /\\ UNCHANGED sent
Spec == Init /\\ [][Tap \\/ Arrive]_vars
AtMostOnce == arrived <= 1
NeverMoreThanSent == arrived <= sent
====`,
      "AtMostOnce.cfg": "SPECIFICATION Spec\nINVARIANT AtMostOnce\nCHECK_DEADLOCK FALSE\n",
      "Holds.cfg": "SPECIFICATION Spec\nINVARIANT NeverMoreThanSent\nCHECK_DEADLOCK FALSE\n",
      "Typo.cfg": "SPECIFICATION Spec\nINVARIANT Nope\n",
      "SendsTrace.tla": `---- MODULE SendsTrace ----
EXTENDS Sends, Sequences, TLC
CONSTANTS Events, Setup
VARIABLE followed
E == Events[followed + 1]
Next1 == followed < Len(Events) /\\ followed' = followed + 1
Taps == Next1 /\\ E.kind = "do" /\\ Tap
Reads == Next1 /\\ E.kind = "see" /\\ ToString(arrived) = E.value /\\ UNCHANGED vars
Unseen == Arrive /\\ UNCHANGED followed
TraceSpec == Init /\\ followed = 0 /\\ [][Taps \\/ Reads \\/ Unseen]_<<vars, followed>>
====`,
      "SendsTrace.cfg": "SPECIFICATION TraceSpec\nCHECK_DEADLOCK FALSE\n",
    };
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(file(name), content);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("tells a broken rule, a rule that holds, and an unusable model apart", async () => {
    const trace = file("trace.json");
    const check = (config: string) =>
      runTlc({ module: file("Sends.tla"), config: file(config), trace });
    expect((await check("Holds.cfg")).outcome).toBe("holds");
    expect((await check("Typo.cfg")).outcome).toBe("failed");
    expect((await check("AtMostOnce.cfg")).outcome).toBe("broken");
    const { start, steps } = readTrace(trace);
    expect(start).toEqual({ sent: 0, arrived: 0 });
    expect(steps).toHaveLength(4);
    expect(steps.at(-1)).toMatchObject({ action: "Arrive", after: { arrived: 2 } });
  }, 120_000);

  it("lists every state past a broken rule, and says where the rule holds", async () => {
    const scratch = file("graph");
    fs.mkdirSync(scratch);
    const { states, steps } = await modelGraph({
      module: file("Sends.tla"),
      config: file("AtMostOnce.cfg"),
      rule: "AtMostOnce",
      variables: ["sent", "arrived"],
      scratch,
    });
    expect([...states.values()]).toHaveLength(6);
    expect([...states.values()].filter(({ holds }) => !holds)).toEqual([
      { holds: false, vars: { sent: 2, arrived: 2 } },
    ]);
    expect(new Set(steps.map(({ action }) => action))).toEqual(new Set(["Tap", "Arrive"]));
  }, 120_000);

  it("finds the event at which an app broke a rule, and none in an app that kept it", async () => {
    const outDir = file("out");
    fs.mkdirSync(outDir);
    const check = (arrived: string) =>
      validateRecording({
        spec: file("SendsTrace.tla"),
        outDir,
        rule: "AtMostOnce",
        recording: {
          start: {},
          stopped: null,
          events: [{ do: "tap" }, { do: "tap" }, { see: "arrived", value: arrived }],
        },
      });
    expect(await check("2")).toMatchObject({
      accepted: true,
      rule: { holds: false },
      rejected: { index: 3 },
    });
    expect(await check("1")).toMatchObject({ accepted: true, rule: { holds: true } });
    // Two taps can't make three arrive.
    expect(await check("3")).toMatchObject({ accepted: false, rule: null });
  }, 120_000);
});
