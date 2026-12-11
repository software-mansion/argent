/**
 * `e2e-finish-recording` reports what the recorded `steps:` check, as far as
 * the step kinds tell, so a test whose replay proves nothing is visible before
 * it is replayed and called done.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { flowStartRecordingTool } from "../../src/tools/flows/flow-start-recording";
import { flowFinishRecordingTool } from "../../src/tools/flows/flow-finish-recording";
import { __resetRecordingsForTesting } from "../../src/tools/flows/flow-utils";

let root: string;

beforeEach(async () => {
  __resetRecordingsForTesting();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "finish-checks-")));
});

afterEach(async () => {
  __resetRecordingsForTesting();
  await fs.rm(root, { recursive: true, force: true });
});

/** Finish a recording whose file was edited by hand to `yaml` before the finish. */
async function finishWith(yaml: string) {
  await flowStartRecordingTool.execute(
    {},
    { name: "t", project_root: root, udid: "chromium-cdp-9222" }
  );
  await fs.writeFile(path.join(root, ".argent", "e2e", "t.yaml"), yaml);
  return flowFinishRecordingTool.execute({}, { name: "t", project_root: root });
}

const NOTE = /No check runs|Nothing checks|may check/;

describe("e2e-finish-recording reports the checks of steps:", () => {
  it("counts the checks of a well-formed test and flags nothing", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.notes",
        "  - await: { visible: { id: home-screen } }",
        "  - tap: { id: settings-tab }",
        "  - await: { visible: { id: settings-screen } }",
        "shutdown:",
        "  - when: { visible: { id: settings-screen } }",
        "    steps:",
        "      - tap: { id: home-tab }",
        "      - await: { visible: { id: home-screen } }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 2, conditional: 0 });
    expect(result.message).toContain("(4 steps with 2 checks, 1 shutdown step)");
    expect(result.message).not.toMatch(NOTE);
  });

  it("says a test with no check passes whenever its actions find their targets", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.draw",
        "  - tap: { id: rectangle-tool }",
        "  - swipe: { from: { x: 0.3, y: 0.3 }, to: { x: 0.6, y: 0.6 } }",
        "  - await: { idle: true }",
        "  - wait: 500",
        "shutdown:",
        "  - assert: { visible: { id: canvas } }",
        "",
      ].join("\n")
    );
    // The shutdown assert is cleanup, and idle and wait check nothing.
    expect(result.checks).toEqual({ unconditional: 0, conditional: 0 });
    expect(result.message).toContain(
      "No check runs on every replay, so a replay passes whenever its actions find their targets."
    );
  });

  it("names the actions after the last check, skipping neutral steps", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.notes",
        "  - await: { visible: { id: home-screen } }",
        "  - tap: { id: new-note }",
        "  - echo: typing",
        "  - type: { into: { id: body }, text: hello }",
        "  - await: { idle: true }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({
      unconditional: 1,
      conditional: 0,
      uncheckedActions: [3, 5],
    });
    expect(result.message).toContain("Nothing checks the result of steps 3 and 5");
  });

  it("counts a check in a when: block as conditional only", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.notes",
        "  - tap: { id: star }",
        "  - when: { visible: { id: starred } }",
        "    steps:",
        "      - assert: { visible: { id: star, checked: true } }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 0, conditional: 1 });
    expect(result.message).toContain("plus 1 in when: blocks");
    expect(result.message).toContain(
      "No check runs on every replay, so a replay passes whenever its actions find their " +
        "targets and no when: guard holds"
    );
  });

  it("names run: and tool: steps as steps that may check, and claims no missing check", async () => {
    await fs.mkdir(path.join(root, ".argent", "e2e"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".argent", "e2e", "login.yaml"),
      "version: 3\nexecutionPrerequisite: on the login screen\nsteps:\n  - echo: login\n"
    );
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.notes",
        "  - run: login.yaml",
        "  - tap: { id: compose }",
        "  - tool: await-ui-element",
        "    args: { condition: visible, selector: { text: Draft } }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 0, conditional: 0, mayCheck: [2, 4] });
    expect(result.message).toContain("Steps 2 and 4 (run:, script:, or tool:) may check more");
    expect(result.message).not.toMatch(/No check runs|Nothing checks/);
  });

  it("names an action after a tool: step as unchecked", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.notes",
        "  - tool: await-ui-element",
        "    args: { condition: visible, selector: { text: Inbox } }",
        "  - tap: { id: archive }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({
      unconditional: 0,
      conditional: 0,
      mayCheck: [2],
      uncheckedActions: [3],
    });
  });
});
