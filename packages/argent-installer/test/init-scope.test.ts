import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as p from "@clack/prompts";
import { chooseScope } from "../src/init-scope.js";
import { ALL_ADAPTERS, getMcpEntry } from "../src/mcp-configs.js";

let homedirOverride: string | undefined;

vi.mock("node:os", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:os")>();
  return {
    ...original,
    homedir: vi.fn(() => homedirOverride ?? original.homedir()),
  };
});

vi.mock("@clack/prompts", async (importOriginal) => {
  const original = await importOriginal<typeof import("@clack/prompts")>();
  return {
    ...original,
    log: { ...original.log, message: vi.fn() },
    select: vi.fn(async (opts: { initialValue: unknown }) => opts.initialValue),
  };
});

describe("chooseScope", () => {
  let tmpDir: string;
  let home: string;
  let proj: string;

  const cursor = ALL_ADAPTERS.find((a) => a.name === "Cursor")!;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-init-scope-"));
    home = path.join(tmpDir, "home");
    proj = path.join(tmpDir, "proj");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(proj, { recursive: true });
    homedirOverride = home;
    vi.mocked(p.select).mockClear();
  });

  afterEach(() => {
    homedirOverride = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults to global in global mode, with and without prompts", async () => {
    expect(
      await chooseScope({ installMode: "global", nonInteractive: true, projectRoot: proj })
    ).toEqual({ scope: "global" });
    expect(
      await chooseScope({ installMode: "global", nonInteractive: false, projectRoot: proj })
    ).toEqual({ scope: "global" });
  });

  it("keeps a project that already has a project-scoped argent entry local", async () => {
    cursor.write(path.join(proj, ".cursor", "mcp.json"), getMcpEntry());

    expect(
      await chooseScope({ installMode: "global", nonInteractive: true, projectRoot: proj })
    ).toEqual({ scope: "local" });
    expect(
      await chooseScope({ installMode: "global", nonInteractive: false, projectRoot: proj })
    ).toEqual({ scope: "local" });
  });

  it("treats a global entry as global when init runs from the home directory", async () => {
    cursor.write(cursor.globalPath()!, getMcpEntry());

    expect(
      await chooseScope({ installMode: "global", nonInteractive: true, projectRoot: home })
    ).toEqual({ scope: "global" });
  });

  it("forces local scope in local install mode without asking", async () => {
    expect(
      await chooseScope({ installMode: "local", nonInteractive: false, projectRoot: proj })
    ).toEqual({ scope: "local" });
    expect(p.select).not.toHaveBeenCalled();
  });
});
