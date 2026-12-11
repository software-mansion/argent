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

const NOTE = /No step|after the last check|may check|when: block/;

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

  it("says a test with no check anywhere passes whenever its actions find their targets", async () => {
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
        "  - tap: { id: clear }",
        "",
      ].join("\n")
    );
    // idle and wait check nothing.
    expect(result.checks).toEqual({ unconditional: 0, conditional: 0, none: true });
    expect(result.message).toContain(
      "No step checks anything, so a replay passes whenever its actions find their targets."
    );
  });

  it("does not say a replay passes when a shutdown check can fail it", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.draw",
        "  - tap: { id: rectangle-tool }",
        "shutdown:",
        "  - assert: { visible: { id: canvas } }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 0, conditional: 0 });
    expect(result.message).toContain("No step outside shutdown: checks anything.");
    expect(result.message).not.toContain("passes whenever");
  });

  it("counts an output check", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - tap: { id: save }",
        "  - assert: { output: user.id, exists: true }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 1, conditional: 0 });
  });

  it("does not say a replay passes when a shutdown: when: block holds a check", async () => {
    const nested = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - tap: { id: save }",
        "shutdown:",
        "  - when: { visible: { id: dialog } }",
        "    steps:",
        "      - assert: { visible: { id: dialog } }",
        "",
      ].join("\n")
    );
    expect(nested.message).not.toContain("passes whenever");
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
    expect(result.checks).toEqual({ unconditional: 1, conditional: 0, afterLastCheck: [3, 5] });
    expect(result.message).toContain("No check of steps: comes after steps 3 and 5.");
  });

  it("names nothing after the last check when a when: block comes after it", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - await: { visible: { id: home-screen } }",
        "  - when: { visible: { id: starred } }",
        "    steps:",
        "      - tap: { id: close }",
        "  - tap: { id: star }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 1, conditional: 0 });
  });

  it("scopes the actions after the last check to steps: when shutdown: checks them", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - await: { visible: { text: Idle } }",
        "  - tap: { id: save }",
        "shutdown:",
        "  - assert: { text: { in: { id: status }, equals: Idle } }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 1, conditional: 0, afterLastCheck: [2] });
    expect(result.message).toContain("No check of steps: comes after step 2.");
    expect(result.message).not.toContain("the last action");
  });

  it("does not say a replay passes when shutdown: holds a nested script: step", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - tap: { id: save }",
        "shutdown:",
        "  - when: { platform: chromium }",
        "    steps:",
        "      - when: { visible: { id: banner } }",
        "        steps:",
        "          - script: { path: ../../scripts/reset.mjs }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 0, conditional: 0 });
    expect(result.message).not.toContain("passes whenever");
  });

  it("counts checks in when: blocks, nested ones too, without saying none runs", async () => {
    const result = await finishWith(
      [
        "version: 3",
        "steps:",
        "  - launch: com.example.notes",
        "  - when: { platform: ios }",
        "    steps:",
        "      - assert: { visible: { id: star } }",
        "  - when: { platform: chromium }",
        "    steps:",
        "      - when: { visible: { id: banner } }",
        "        steps:",
        "          - snapshot: banner",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 0, conditional: 2 });
    expect(result.message).toContain("plus 2 in when: blocks");
    expect(result.message).toContain(
      "Every check of steps: is in a when: block, so it runs only when its guard holds."
    );
    expect(result.message).not.toContain("passes whenever");
  });

  it("names run:, script:, and tool: steps, in when: blocks too, as steps that may check", async () => {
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
        "  - when: { platform: chromium }",
        "    steps:",
        "      - when: { visible: { id: seed } }",
        "        steps:",
        "          - script: { path: ../../scripts/seed.mjs }",
        "",
      ].join("\n")
    );
    expect(result.checks).toEqual({ unconditional: 0, conditional: 0, mayCheck: [2, 4, 5] });
    expect(result.message).toContain(
      "Steps 2, 4, and 5 are or hold run:, script:, or tool: steps, which may check more than counted."
    );
    expect(result.message).not.toMatch(/No step|after the last check/);
  });

  it("names no action after a tool: step that ends the checks", async () => {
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
    expect(result.checks).toEqual({ unconditional: 0, conditional: 0, mayCheck: [2] });
  });
});
