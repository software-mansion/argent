import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { flowMemberKey, type FileInputMember } from "@argent/registry";
import { collectStepMembers } from "../src/flow-files.js";
import type { PrepareFileInputsOptions } from "../src/file-inputs.js";

// The files a step line (`e2e-add-step { step }`) sends over a link: what a
// replay of that one step from the recording file reads.
let root: string;
let real: string;

beforeEach(async () => {
  real = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "client-step-line-")));
  root = real;
});

afterEach(async () => {
  await fs.rm(real, { recursive: true, force: true });
});

const e2e = (dir: string, name: string) => path.join(dir, ".argent", "e2e", name);

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

async function collect(
  step: string,
  baselineDirs: string[] = [],
  extra: Partial<PrepareFileInputsOptions> = {}
): Promise<FileInputMember[]> {
  return collectStepMembers(
    { name: "rec", project_root: root, step },
    { includeContent: true, baselineDirs, ...extra }
  );
}

const sent = (members: FileInputMember[]) =>
  members.map((m) => [m.role, m.key, m.state ?? (m.content === undefined ? "?" : "bytes")]);

describe("a step line over a link", () => {
  it("sends the recording, the fragment of a run: step and the fragment's own run: target", async () => {
    await write(e2e(real, "rec.yaml"), "version: 2\nsteps: []\n");
    await write(e2e(real, "login.yaml"), "version: 2\nsteps:\n  - run: creds.yaml\n");
    await write(e2e(real, "creds.yaml"), "version: 2\nsteps:\n  - echo: hi\n");
    const dir = path.dirname(e2e(real, "rec.yaml"));

    const members = await collect("run: login.yaml");

    expect(sent(members)).toEqual([
      ["flow", flowMemberKey(dir, "rec.yaml"), "bytes"],
      ["flow", flowMemberKey(dir, "login.yaml"), "bytes"],
      ["flow", flowMemberKey(dir, "creds.yaml"), "bytes"],
    ]);
    expect(members[0]!.baselineDir).toBe(path.join(dir, "__baselines__", "rec"));
  });

  it("sends the recording before its first step is written, by its real path", async () => {
    const members = await collect("tap: { x: 0.5, y: 0.3 }");

    expect(members).toMatchObject([
      { role: "flow", canonical: e2e(real, "rec.yaml"), state: "missing" },
    ]);
  });

  it("lets a snapshot write its baseline and sends the bytes of a baseline it may compare with", async () => {
    const dir = path.join(path.dirname(e2e(real, "rec.yaml")), "__baselines__", "rec");
    await write(path.join(dir, "home__ios-10x20.png"), "home ios");
    await write(path.join(dir, "home__android-10x20.png"), "home android");
    await write(path.join(dir, "other__ios-10x20.png"), "other");
    const baselineDirs: string[] = [];

    const members = await collect("snapshot: home", baselineDirs);

    expect(baselineDirs).toEqual([dir]);
    expect(sent(members).slice(1)).toEqual([
      ["baseline", path.join(dir, "home__android-10x20.png"), "bytes"],
      ["baseline", path.join(dir, "home__ios-10x20.png"), "bytes"],
      ["baseline", path.join(dir, "other__ios-10x20.png"), "listed"],
    ]);
  });

  it("refuses a baseline of the step's snapshot that links to a missing file", async () => {
    const dir = path.join(path.dirname(e2e(real, "rec.yaml")), "__baselines__", "rec");
    await fs.mkdir(dir, { recursive: true });
    await fs.symlink(path.join(real, "gone.png"), path.join(dir, "home__ios-10x20.png"));

    const members = await collect("snapshot: home");

    expect(sent(members).slice(1)).toEqual([
      ["baseline", path.join(dir, "home__ios-10x20.png"), "refused"],
    ]);
  });

  it("anchors a run: step on the real recording under a symlinked project folder", async () => {
    const link = path.join(os.tmpdir(), `client-step-line-link-${process.pid}-${Date.now()}`);
    await fs.symlink(real, link);
    try {
      root = link;
      await write(e2e(real, "login.yaml"), "version: 2\nsteps:\n  - echo: hi\n");

      const members = await collect("run: login.yaml");

      const dir = path.dirname(e2e(real, "rec.yaml"));
      expect(members.map((m) => [m.key, m.canonical])).toEqual([
        [flowMemberKey(path.dirname(e2e(link, "rec.yaml")), "rec.yaml"), e2e(real, "rec.yaml")],
        [flowMemberKey(dir, "login.yaml"), e2e(real, "login.yaml")],
      ]);
    } finally {
      await fs.rm(link, { force: true });
    }
  });

  it("sends the file argument of a tool: step", async () => {
    const image = path.join(real, "expected.png");
    await write(image, "png");

    const members = await collect(
      `{ tool: screenshot-diff, args: { baselinePath: ${image} } }`,
      [],
      {
        toolFileInputs: () => [{ target: "baselinePath", path: "${baselinePath}", kind: "file" }],
      }
    );

    expect(sent(members).slice(1)).toEqual([["tool", image, "bytes"]]);
  });

  it("lists no baseline directory for a point tap", async () => {
    const baselineDirs: string[] = [];

    const members = await collect("tap: { x: 0.5, y: 0.3 }", baselineDirs);

    expect(baselineDirs).toEqual([]);
    expect(members.map((m) => m.role)).toEqual(["flow"]);
  });

  it.each([
    "run: [",
    "- echo: a\n- echo: b",
    "just text",
    // A cyclic alias: the step holds itself.
    "&a { when: { platform: ios }, steps: [ *a ] }",
  ])("sends nothing for %j, which the tool-server refuses", async (step) => {
    await write(e2e(real, "rec.yaml"), "version: 2\nsteps: []\n");
    const baselineDirs: string[] = [];

    expect(await collect(step, baselineDirs)).toEqual([]);
    expect(baselineDirs).toEqual([]);
  });
});
