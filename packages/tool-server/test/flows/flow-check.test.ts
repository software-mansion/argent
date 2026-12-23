import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ArtifactStore, FAILURE_CODES, Registry } from "@argent/registry";
import { z } from "zod";
import { resolveFileInputs } from "../../src/file-inputs";
import { createAudioInputTool } from "../../src/tools/audio/audio-input";
import { createCheckFlowTool } from "../../src/tools/flows/flow-check";
import { createRunFlowTool } from "../../src/tools/flows/flow-run";
import { gestureSwipeTool } from "../../src/tools/gesture-swipe";
import { gestureTapTool } from "../../src/tools/gesture-tap";
import { createKeyboardTool } from "../../src/tools/keyboard";
import { createRunSequenceTool } from "../../src/tools/run-sequence";
import { createTvRemoteTool } from "../../src/tools/tv-remote";

vi.mock("../../src/utils/capability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/capability")>();
  return {
    ...actual,
    isFlagOffered: (flag: string) =>
      flag.startsWith("test-") ? flag === "test-on" : actual.isFlagOffered(flag),
  };
});

/** A tool that a test e2e test calls, behind a feature flag. */
function flaggedTool(id: string, featureFlag: string) {
  return {
    id,
    description: "",
    zodSchema: z.object({}),
    featureFlag,
    services: () => ({}),
    execute: async () => ({}),
  };
}

describe("e2e-check", () => {
  let root: string;
  const registry = new Registry();
  registry.registerTool(gestureSwipeTool);
  registry.registerTool(gestureTapTool);
  registry.registerTool(createKeyboardTool(registry));
  registry.registerTool(createRunSequenceTool(registry));
  registry.registerTool(createTvRemoteTool(registry));
  registry.registerTool(createAudioInputTool(registry));
  registry.registerTool(createRunFlowTool(registry));
  registry.registerTool(flaggedTool("flag-on-tool", "test-on"));
  registry.registerTool(flaggedTool("flag-off-tool", "test-off"));
  const tool = createCheckFlowTool(registry);
  const swipe = "      fromX: 0.5\n      fromY: 0.5\n      toX: 0.5\n      toY: 0.2\n";

  const e2eDir = () => path.join(root, ".argent", "e2e");
  const write = async (name: string, text: string): Promise<void> => {
    await fsp.mkdir(e2eDir(), { recursive: true });
    await fsp.writeFile(path.join(e2eDir(), `${name}.yaml`), text);
  };
  const check = (name: string, vars?: Record<string, string>) =>
    tool.execute({}, { name, project_root: root, ...(vars && { vars }) });

  /**
   * The call as the argent client sends it over a link: the test's bytes and
   * the files it reaches. `afterSend` changes the files on disk before the
   * tool-server checks what the client sent.
   */
  async function checkLinked(name: string, afterSend?: () => Promise<void>) {
    const client = path.resolve(__dirname, "../../../argent-tools-client/src");
    const { prepareFileInputs } = (await import(path.join(client, "file-inputs.ts"))) as {
      prepareFileInputs(specs: unknown, args: unknown, opts: object): Promise<unknown>;
    };
    const { collectFlowMembers } = (await import(path.join(client, "flow-files.ts"))) as {
      collectFlowMembers: unknown;
    };
    const args = { e2e_test_path: path.join(e2eDir(), `${name}.yaml`), project_root: root };
    const wire = await prepareFileInputs(tool.fileInputs, args, {
      includeContent: true,
      collectMembers: collectFlowMembers,
    });
    const boundary = await resolveFileInputs(tool, wire as Record<string, unknown>);
    await afterSend?.();
    try {
      return await tool.execute({}, boundary.args as typeof args, {
        artifacts: new ArtifactStore(),
        fileInputs: boundary.fileInputs,
      });
    } finally {
      await boundary.cleanup();
    }
  }

  beforeAll(async () => {
    root = await fsp.realpath(await fsp.mkdtemp(path.join(tmpdir(), "argent-e2e-check-")));
    await write("good", `steps:\n  - tool: gesture-swipe\n    args:\n${swipe}`);
    await write("broken", "steps:\n  - bogus: 1\n");
    await write(
      "bad-steps",
      "steps:\n  - bogus: 1\n  - tool: gesture-swpie\n  - tap: { bogus: 2 }\n" +
        "  - when: { platform: ios }\n    steps:\n      - echo: fine\n      - nope: 3\n"
    );
    await write("bad-top", "bogus: 1\nsteps:\n  - nope: 1\n  - nope: 2\n");
    await write("start", "steps:\n  - launch: com.example.app\n");
    await write(
      "prereq",
      "executionPrerequisite: logged in\nsteps:\n  - run: start.yaml\n" +
        `  - tool: gesture-swipe\n    args:\n${swipe}      settle: true\n`
    );
    await write(
      "retired",
      `steps:\n  - echo: first\n  - tool: gesture-swipe\n    args:\n${swipe}      settle: true\n`
    );
    await write(
      "stray",
      `steps:\n  - echo: first\n  - tool: gesture-swipe\n    args:\n${swipe}      junk: 1\n` +
        `  - tool: gesture-swipe\n    args:\n${swipe}      other: 1\n`
    );
    await write("chain", "steps:\n  - run: mid.yaml\n");
    await write("mid", "steps:\n  - echo: mid\n  - run: bad-frag.yaml\n");
    await write("bad-frag", "steps:\n  - bogus: 1\n");
    await write("bad-frag-twice", "steps:\n  - run: bad-frag.yaml\n  - run: mid.yaml\n");
    await write(
      "retired-frag",
      `steps:\n  - tool: gesture-swipe\n    args:\n${swipe}      settle: true\n`
    );
    await write("twice", "steps:\n  - run: retired-frag.yaml\n  - run: retired-frag.yaml\n");
    await write(
      "nests",
      `steps:\n  - tool: e2e-execute\n    args:\n      e2e_test_path: ${path.join(root, ".argent", "e2e", "retired.yaml")}\n      project_root: ${root}\n`
    );
    await write("loop", "steps:\n  - run: loop-frag.yaml\n");
    await write(
      "loop-frag",
      `steps:\n  - tool: e2e-execute\n    args:\n      e2e_test_path: ${path.join(root, ".argent", "e2e", "loop.yaml")}\n      project_root: ${root}\n`
    );
    await write("deep", "steps:\n  - run: s.yaml\n  - run: c1.yaml\n");
    for (let i = 1; i <= 18; i++) {
      await write(`c${i}`, `steps:\n  - run: ${i === 18 ? "s" : `c${i + 1}`}.yaml\n`);
    }
    await write("s", "steps:\n  - run: leaf.yaml\n");
    await write("leaf", "steps:\n  - echo: leaf\n");
    await write("saved", "steps:\n  - echo: saved\n");
    await write(
      "nests-name",
      `steps:\n  - tool: e2e-execute\n    args:\n      name: Saved\n      project_root: ${root}\n`
    );
    await write(
      "steps",
      "steps:\n  - tool: gesture-swpie\n  - tool: gesture-swipe\n    args:\n      fromX: left\n" +
        "  - tool: keyboard\n  - tool: flag-on-tool\n  - tool: flag-off-tool\n" +
        "  - tool: flag-of-tool\n  - script: { path: scripts/missing.mjs }\n"
    );
    await write("uses-frag", "steps:\n  - run: steps-frag.yaml\n");
    await write(
      "steps-frag",
      "steps:\n  - echo: frag\n  - tool: keyboard\n    args:\n      udid: abc\n      text: 1234\n"
    );
    await write("scripted", "steps:\n  - script: { path: scripts/setup.mjs }\n");
    await write("cleanup", "steps:\n  - echo: ready\nshutdown:\n  - run: missing.yaml\n");
    await write("uses-cleanup", "steps:\n  - run: cleanup-frag.yaml\n");
    await write("cleanup-frag", "steps:\n  - echo: frag\nshutdown:\n  - run: bad-frag.yaml\n");
  });

  afterAll(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("finds no problem in a valid test", async () => {
    expect(await check("good")).toEqual({ problems: [] });
  });

  it("reports the parse error of a step that does not parse, with its code", async () => {
    expect((await check("broken")).problems).toEqual([
      {
        at: [{ step: 1 }],
        code: "FLOW_ENTRY_UNRECOGNIZED",
        message:
          'Unrecognized e2e test entry (unrecognized step kind; write a directive such as `tap`, `type`, or `await`, or call a tool with { tool: <tool name>, args: { ... } } (args is optional)): {"bogus":1}',
      },
    ]);
  });

  it("reports every step that does not parse, and no other check of that file", async () => {
    const { problems } = await check("bad-steps");

    expect(problems.map((p) => p.at)).toEqual([
      [{ step: 1 }],
      [{ step: 3 }],
      [{ step: 4, when: true }, { step: 2 }],
    ]);
  });

  it("reports a file error once, without the steps under it", async () => {
    expect((await check("bad-top")).problems).toEqual([
      expect.objectContaining({
        message:
          "Invalid e2e test file: unknown key `bogus` — allowed top-level keys: version, executionPrerequisite, requires, devices, vars, steps, shutdown",
      }),
    ]);
  });

  it("reports a retired tool arg with the code e2e-execute gives", async () => {
    expect((await check("retired")).problems).toEqual([
      {
        code: "FLOW_FILE_INVALID",
        message: expect.stringContaining(
          'E2E test "retired" step 2 as written (echo included) passes gesture-swipe\'s retired `settle` key'
        ),
      },
    ]);
  });

  it("reports each key a tool does not take once, with the code e2e-execute gives", async () => {
    expect((await check("stray")).problems).toEqual([
      {
        code: "FLOW_FILE_INVALID",
        message:
          'E2E test "stray" step 2 as written (echo included) passes `junk`, a key gesture-swipe does not take: remove it',
      },
      {
        code: "FLOW_FILE_INVALID",
        message:
          'E2E test "stray" step 3 as written (echo included) passes `other`, a key gesture-swipe does not take: remove it',
      },
    ]);
  });

  it("reports every problem it finds, the leading launch under executionPrerequisite included", async () => {
    const { problems } = await check("prereq");

    expect(problems).toHaveLength(2);
    expect(problems[0]!.message).toContain("passes gesture-swipe's retired `settle` key");
    expect(problems[1]!.message).toBe(
      'An e2e test whose leading run: chain reaches a launch step must not declare executionPrerequisite — it launches its own app and controls its start state. Drop the leading launch in "start" to make it a fragment, or drop executionPrerequisite from "prereq".'
    );
  });

  it("reports a step of a run: fragment that does not parse through the steps that reach it", async () => {
    expect((await check("chain")).problems).toEqual([
      {
        at: [{ step: 1, run: "mid.yaml" }, { step: 2, run: "bad-frag.yaml" }, { step: 1 }],
        message:
          'Unrecognized e2e test entry (unrecognized step kind; write a directive such as `tap`, `type`, or `await`, or call a tool with { tool: <tool name>, args: { ... } } (args is optional)): {"bogus":1}',
      },
    ]);
  });

  it("reports a fragment step that does not parse once when a deeper step reaches it again", async () => {
    expect((await check("bad-frag-twice")).problems).toHaveLength(1);
  });

  it("reports a fragment that two steps reach once", async () => {
    expect((await check("twice")).problems).toEqual([
      {
        at: [{ step: 1 }],
        message: expect.stringContaining(
          'fragment "retired-frag.yaml" step 1 as written (echo included) passes gesture-swipe\'s retired `settle` key'
        ),
      },
    ]);
  });

  it("applies the root checks to a test an e2e-execute step runs, without a code", async () => {
    expect((await check("nests")).problems).toEqual([
      {
        at: [{ step: 1 }],
        message: expect.stringContaining(
          'E2E test "retired" step 2 as written (echo included) passes gesture-swipe\'s retired `settle` key'
        ),
      },
    ]);
  });

  it("reports a cycle through a fragment and a nested test", async () => {
    expect((await check("loop")).problems).toEqual([
      {
        at: [{ step: 1, run: "loop-frag.yaml" }, { step: 1 }],
        message: "cyclic e2e test reference: loop → loop-frag → loop",
      },
    ]);
  });

  it("reports a problem in a shutdown step at its shutdown position", async () => {
    expect((await check("cleanup")).problems).toEqual([
      { at: [{ step: 1, shutdown: true }], message: expect.stringContaining("missing.yaml") },
    ]);
  });

  it("follows the shutdown steps of a fragment", async () => {
    expect((await check("uses-cleanup")).problems).toEqual([
      {
        at: [
          { step: 1, run: "cleanup-frag.yaml" },
          { step: 1, shutdown: true, run: "bad-frag.yaml" },
          { step: 1 },
        ],
        message:
          'Unrecognized e2e test entry (unrecognized step kind; write a directive such as `tap`, `type`, or `await`, or call a tool with { tool: <tool name>, args: { ... } } (args is optional)): {"bogus":1}',
      },
    ]);
  });

  it("follows a fragment again when a deeper step reaches it, where its runs pass the depth limit", async () => {
    const { problems } = await check("deep");

    expect(problems).toHaveLength(1);
    expect(problems[0]!.message).toBe("max run depth exceeded");
    const at = problems[0]!.at!;
    expect(at[0]).toEqual({ step: 2, run: "c1.yaml" });
    expect(at.slice(-2)).toEqual([{ step: 1, run: "s.yaml" }, { step: 1 }]);
  });

  it("reports an e2e.baselinesDirectory outside the project as e2e-execute refuses it, here and over a link", async () => {
    const config = path.join(root, ".argent", "config.json");
    await fsp.writeFile(config, JSON.stringify({ e2e: { baselinesDirectory: "../outside" } }));
    try {
      expect((await check("good")).problems).toEqual([
        {
          code: FAILURE_CODES.FLOW_PROJECT_ROOT_INVALID,
          message: expect.stringContaining("outside"),
        },
      ]);
      await expect(checkLinked("good")).rejects.toMatchObject({
        errorKind: "validation",
        errorCode: FAILURE_CODES.FLOW_PROJECT_ROOT_INVALID,
      });
    } finally {
      await fsp.rm(config);
    }
  });

  it("finds a nested test by name as e2e-execute does, refusing a mis-cased name", async () => {
    expect((await check("nests-name")).problems).toEqual([
      {
        at: [{ step: 1 }],
        message: expect.stringContaining('Invalid e2e test name "Saved"'),
      },
    ]);
  });

  it("reports unknown tools, tools behind a flag that is off, refused arguments and missing scripts", async () => {
    expect((await check("steps")).problems).toEqual([
      {
        at: [{ step: 1 }],
        message: 'Tool "gesture-swpie" not found (did you mean "gesture-swipe"?)',
      },
      {
        at: [{ step: 2 }],
        message: expect.stringContaining('Invalid params for tool "gesture-swipe": `fromX`'),
      },
      // A step that asks the keyboard for nothing, refused without a device.
      {
        at: [{ step: 3 }],
        message: expect.stringContaining('Invalid params for tool "keyboard": Pass `text`'),
      },
      { at: [{ step: 5 }], message: 'Tool "flag-off-tool" not found' },
      // No suggestion names a tool behind a flag that is off.
      { at: [{ step: 6 }], message: 'Tool "flag-of-tool" not found' },
      {
        at: [{ step: 7 }],
        message: `Script "scripts/missing.mjs" does not exist. Resolved path: ${path.join(e2eDir(), "scripts", "missing.mjs")}.`,
      },
    ]);
  });

  it("reports a refused tool argument in a run: fragment on the step that reaches it", async () => {
    expect((await check("uses-frag")).problems).toEqual([
      {
        at: [{ step: 1, run: "steps-frag.yaml" }, { step: 2 }],
        message: expect.stringContaining('Invalid params for tool "keyboard": `text`'),
      },
    ]);
  });

  it("leaves an argument that holds a var or output reference to the run, which resolves its type", async () => {
    await write(
      "refs",
      'vars:\n  X: "0.4"\nsteps:\n' +
        '  - tool: gesture-swipe\n    args:\n      fromX: "{{var:X ?? 0.5}}"\n      fromY: "{{output:y}}"\n      toX: 0.5\n      toY: "0.2"\n'
    );

    expect((await check("refs")).problems).toEqual([
      {
        at: [{ step: 1 }],
        message: expect.stringMatching(
          /^Invalid params for tool "gesture-swipe": `toY`: [^`]*expected number/
        ),
      },
    ]);
  });

  it("names the nested test and the when: block on the way to a problem", async () => {
    await write(
      "levels",
      `steps:\n  - tool: e2e-execute\n    args:\n      name: levels-nested\n      project_root: ${root}\n`
    );
    await write(
      "levels-nested",
      "steps:\n  - when: { platform: ios }\n    steps:\n      - echo: fine\n      - tool: gesture-swpie\n"
    );

    expect((await check("levels")).problems).toEqual([
      {
        at: [{ step: 1, e2e: "levels-nested" }, { step: 1, when: true }, { step: 2 }],
        message: 'Tool "gesture-swpie" not found (did you mean "gesture-swipe"?)',
      },
    ]);
  });

  it("reports arguments that a tool's refinement refuses", async () => {
    await write(
      "two-sources",
      `steps:\n  - tool: e2e-execute\n    args:\n      name: saved\n      e2e_test_path: ${path.join(e2eDir(), "saved.yaml")}\n      project_root: ${root}\n`
    );

    expect((await check("two-sources")).problems).toEqual([
      {
        at: [{ step: 1 }],
        message: expect.stringContaining("Pass exactly one e2e test source"),
      },
    ]);
  });

  it("runs the refinement of a tool whose device key the run binds", async () => {
    await write("audio", "steps:\n  - tool: audio-input\n    args:\n      source: file\n");

    expect((await check("audio")).problems).toEqual([
      { at: [{ step: 1 }], message: expect.stringContaining("source=file requires `path`") },
    ]);
  });

  it("reports an unknown key inside a nested object of a tool step once, before running", async () => {
    await write(
      "nested-unknown",
      "steps:\n  - tool: run-sequence\n    args:\n      steps:\n        - tool: gesture-tap\n          args: { x: 0.5, y: 0.5 }\n          delayMS: 100\n"
    );

    expect((await check("nested-unknown")).problems).toEqual([
      {
        code: FAILURE_CODES.FLOW_FILE_INVALID,
        message: expect.stringContaining(
          "passes `steps.0.delayMS`, a key run-sequence does not take"
        ),
      },
    ]);
  });

  it.each(["up,down", '["up","down"]', " select "])(
    "accepts the tv-remote button string %j that the tool converts",
    async (button) => {
      await write(
        "tv",
        `steps:\n  - tool: tv-remote\n    args:\n      button: ${JSON.stringify(button)}\n`
      );

      expect(await check("tv")).toEqual({ problems: [] });
    }
  );

  it("reports a devices fragment as the run refuses it, also after a nested test read it", async () => {
    const devices = "version: 3\ndevices:\n  alice: {}\n  bob: {}\nsteps:\n";
    const runs = "  - device: bob\n    steps:\n      - run: devices-frag.yaml\n";
    const nests = `  - device: alice\n    steps:\n      - tool: e2e-execute\n        args: { name: one-device, project_root: ${root} }\n`;
    await write("devices-frag", `${devices}  - device: alice\n    steps:\n      - echo: hi\n`);
    await write("one-device", "version: 3\nsteps:\n  - run: devices-frag.yaml\n");
    await write("multi", devices + runs);
    await write("nests-then-runs", devices + nests + runs);
    await write("only-nests", devices + nests);
    const coded = async (name: string) =>
      (await check(name)).problems.filter(({ code }) => code !== undefined);

    for (const name of ["multi", "nests-then-runs"]) {
      const refused = await createRunFlowTool(registry)
        .execute({}, { name, project_root: root })
        .then(
          () => "ran",
          (err: Error) => err.message
        );
      expect(await coded(name)).toEqual([
        { code: FAILURE_CODES.FLOW_FILE_INVALID, message: refused },
      ]);
    }
    // There it fails only the step that runs it.
    for (const name of ["one-device", "only-nests"]) {
      expect((await check(name)).problems).toHaveLength(1);
      expect(await coded(name)).toEqual([]);
    }
  });

  describe("vars", () => {
    it("reports a var that the test and the run do not set, as e2e-execute refuses it", async () => {
      await write(
        "unset-var",
        'vars: { USER: alice }\nsteps:\n  - echo: first\n  - tap: { text: "{{var:MISSING}}" }\n'
      );

      expect((await check("unset-var")).problems).toEqual([
        {
          code: "FLOW_FILE_INVALID",
          message:
            'E2E test "unset-var" was not run. Step 2 (`tap`): `tap.text` takes {{var:MISSING}}, ' +
            "but the run sets no var MISSING (vars: USER). Set it in the e2e test's `vars:` or with " +
            "`--var MISSING=...`, or give the reference a fallback: `{{var:MISSING ?? ...}}`",
        },
      ]);
    });

    it("reports a launch url var only when every launch entry needs it", async () => {
      const launch = (ios: string, android: string) =>
        "steps:\n  - launch:\n" +
        `      ios: { app: com.acme.app, url: "acme://${ios}" }\n` +
        `      android: { app: com.acme.app, url: "acme://${android}" }\n`;
      await write("per-platform", launch("{{var:IOSV}}", "{{var:ANDV}}"));
      await write("shared", launch("{{var:HOST}}/ios", "{{var:HOST}}/android"));

      expect((await check("per-platform", { IOSV: "home" })).problems).toEqual([]);
      expect((await check("shared", { IOSV: "home" })).problems).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("`launch.ios.url` takes {{var:HOST}}"),
        }),
      ]);
    });

    it("takes the vars the run sets, and a reference with a fallback", async () => {
      await write(
        "run-var",
        'steps:\n  - tap: { text: "{{var:BUTTON}}" }\n  - tap: { text: "{{var:OTHER ?? Go}}" }\n'
      );

      expect(await check("run-var", { BUTTON: "Go" })).toEqual({ problems: [] });
    });

    it("reports a var that holds a secret in a selector or a check, not in typed text", async () => {
      await write(
        "secret-var",
        'vars: { PW: "{{secret:APP_PASSWORD}}" }\nsteps:\n' +
          '  - type: { into: { id: pw }, text: "{{var:PW}}" }\n' +
          '  - tap: { text: "{{var:PW}}" }\n' +
          '  - assert: { text: { in: { id: echo }, equals: "{{var:PW}}" } }\n'
      );
      const secret = (where: string) =>
        `\`${where}\` takes {{var:PW}}, whose value is a {{secret:...}} placeholder. ` +
        "A secret resolves only in text a step types, a tool's arguments, a launch url, and a script's env; " +
        "here it would be compared as literal text that is never on screen";

      expect((await check("secret-var")).problems).toEqual([
        { at: [{ step: 2 }], message: secret("tap.text") },
        { at: [{ step: 3 }], message: secret("assert.text.equals") },
      ]);
      expect(await check("secret-var", { PW: "literal" })).toEqual({ problems: [] });
    });

    it("reports a fragment's unset var on the run: step, with the vars its callers pass", async () => {
      await write("var-frag", 'vars: { B: b }\nsteps:\n  - tap: { text: "{{var:A}}-{{var:B}}" }\n');
      await write("var-frag-caller", "steps:\n  - run: var-frag.yaml\n");

      expect((await check("var-frag-caller")).problems).toEqual([
        {
          at: [{ step: 1 }],
          message: expect.stringContaining(
            'Fragment "var-frag.yaml" step 1 (`tap`): `tap.text` takes {{var:A}}, but the run sets no var A (vars: B)'
          ),
        },
      ]);
      expect(await check("var-frag-caller", { A: "a" })).toEqual({ problems: [] });
    });

    it("checks a nested test with the vars its e2e-execute step passes", async () => {
      await write("var-nested", 'steps:\n  - tap: { text: "{{var:A}}" }\n');
      const nests = (vars: string) =>
        `steps:\n  - tool: e2e-execute\n    args:\n      name: var-nested\n      project_root: ${root}\n${vars}`;
      await write("var-nests-none", nests(""));
      await write("var-nests-set", nests('      vars: { A: "{{var:FROM_CALLER ?? x}}" }\n'));
      await write("var-nests-ref", nests('      vars: "{{output:vars}}"\n'));

      expect((await check("var-nests-none", { A: "outer" })).problems).toEqual([
        { at: [{ step: 1 }], message: expect.stringContaining("the run sets no vars") },
      ]);
      expect(await check("var-nests-set")).toEqual({ problems: [] });
      expect(await check("var-nests-ref")).toEqual({ problems: [] });
    });
  });

  describe("over a link", () => {
    it("reports the refusal of a test that is not self-contained, as e2e-execute does", async () => {
      expect((await checkLinked("scripted")).problems).toEqual([
        { code: "FLOW_FILE_INVALID", message: expect.stringContaining("script:") },
      ]);
    });

    it("checks the fragments and the nested tests the client sent, not the files on this host", async () => {
      await write(
        "sent-frag",
        `steps:\n  - tool: gesture-swipe\n    args:\n${swipe}      settle: true\n`
      );
      await write(
        "sent-nested",
        `steps:\n  - tool: gesture-swipe\n    args:\n${swipe}      settle: true\n`
      );
      await write(
        "linked",
        "steps:\n  - run: sent-frag.yaml\n  - tool: e2e-execute\n    args:\n" +
          `      name: sent-nested\n      project_root: ${root}\n`
      );
      const replaceOnHost = async () => {
        await write("sent-frag", "steps:\n  - echo: fine\n");
        await write("sent-nested", "steps:\n  - echo: fine\n");
      };

      expect((await checkLinked("linked", replaceOnHost)).problems).toEqual([
        { at: [{ step: 1 }], message: expect.stringContaining('fragment "sent-frag.yaml" step 1') },
        {
          at: [{ step: 2 }],
          message: expect.stringContaining("passes gesture-swipe's retired `settle` key"),
        },
      ]);
    });
  });
});
