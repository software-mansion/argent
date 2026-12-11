/**
 * `e2e-finish-recording` says when no step of the test checks anything, so a
 * test whose replay proves nothing is visible before it is replayed and called
 * done. It says nothing else about checks: a test that checks costs no tokens.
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

const NO_CHECK =
  "No step checks anything, so a replay passes whenever its actions find their targets";

const yamlOf = (steps: string[], shutdown: string[] = []) =>
  [
    "version: 3",
    "steps:",
    ...steps.map((line) => `  ${line}`),
    ...(shutdown.length > 0 ? ["shutdown:", ...shutdown.map((line) => `  ${line}`)] : []),
    "",
  ].join("\n");

describe("e2e-finish-recording on a test that checks nothing", () => {
  it("adds nothing for a well-formed test", async () => {
    const result = await finishWith(
      yamlOf(
        [
          "- launch: com.example.notes",
          "- await: { visible: { id: home-screen } }",
          "- tap: { id: settings-tab }",
          "- await: { visible: { id: settings-screen } }",
        ],
        [
          "- when: { visible: { id: settings-screen } }",
          "  steps:",
          "    - tap: { id: home-tab }",
          "    - await: { visible: { id: home-screen } }",
        ]
      )
    );
    expect(result.message).toContain("(4 steps, 1 shutdown steps)");
    expect(result.message).not.toContain("check");
    expect(result).not.toHaveProperty("checks");
  });

  it("says a replay passes whenever its actions find their targets", async () => {
    const result = await finishWith(
      yamlOf(
        [
          "- launch: com.example.draw",
          "- tap: { id: rectangle-tool }",
          "- swipe: { from: { x: 0.3, y: 0.3 }, to: { x: 0.6, y: 0.6 } }",
          "- await: { idle: true }",
          "- when: { platform: chromium }",
          "  steps:",
          "    - wait: 500",
        ],
        ["- echo: done"]
      )
    );
    expect(result.message).toContain(`${NO_CHECK}.`);
  });

  // Each of these can fail a replay on app state, so the sentence would be false.
  it.each([
    [
      "an output check",
      yamlOf(["- tap: { id: save }", "- assert: { output: user.id, exists: true }"]),
    ],
    ["a snapshot", yamlOf(["- tap: { id: save }", "- snapshot: home"])],
    [
      "a check in a nested when: block",
      yamlOf([
        "- when: { platform: ios }",
        "  steps:",
        "    - when: { visible: { id: banner } }",
        "      steps:",
        "        - assert: { visible: { id: star } }",
      ]),
    ],
    [
      "a script: step in a when: block",
      yamlOf([
        "- when: { platform: chromium }",
        "  steps:",
        "    - script: { path: ../../scripts/seed.mjs }",
      ]),
    ],
    [
      "a tool: step",
      yamlOf([
        "- tool: await-ui-element",
        "  args: { condition: visible, selector: { text: Inbox } }",
      ]),
    ],
    [
      "a check in shutdown:",
      yamlOf(["- tap: { id: save }"], ["- assert: { text: { in: { id: status }, equals: Idle } }"]),
    ],
    [
      "a script: step in a shutdown: when: block",
      yamlOf(
        ["- tap: { id: save }"],
        [
          "- when: { visible: { id: banner } }",
          "  steps:",
          "    - script: { path: ../../scripts/reset.mjs }",
        ]
      ),
    ],
  ])("says nothing for a test with %s", async (_, yaml) => {
    const result = await finishWith(yaml);
    expect(result.message).not.toContain(NO_CHECK);
  });

  it("says nothing for a test with a run: step", async () => {
    await fs.mkdir(path.join(root, ".argent", "e2e"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".argent", "e2e", "login.yaml"),
      "version: 3\nexecutionPrerequisite: on the login screen\nsteps:\n  - echo: login\n"
    );
    const result = await finishWith(yamlOf(["- run: login.yaml", "- tap: { id: compose }"]));
    expect(result.message).not.toContain(NO_CHECK);
  });
});
