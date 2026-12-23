import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";

// Drives `init()` with the real config-writing steps in a temp home, to check
// that an editor whose file is broken is not reported as set up.

const { home, editors, track, note, log, outro } = vi.hoisted(() => ({
  home: { dir: "" },
  editors: { names: [] as string[] },
  track: vi.fn(),
  note: vi.fn(),
  outro: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), step: vi.fn(), message: vi.fn() },
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => home.dir,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  // The tool-server's tool list, for the Codex approvals.
  execFileSync: () => JSON.stringify([{ id: "tool-a" }]),
}));
vi.mock("@clack/prompts", () => ({
  log,
  note,
  outro,
  intro: vi.fn(),
  cancel: vi.fn(),
  isCancel: () => false,
}));
vi.mock("@argent/telemetry", () => ({
  init: vi.fn(),
  track,
  warmTelemetryIdentitySync: vi.fn(),
  writeConsentFlag: vi.fn(),
}));
vi.mock("../src/telemetry-finalize.js", () => ({
  finalizeTelemetry: async (capture: () => void) => capture(),
}));
vi.mock("../src/first-run-notice.js", () => ({
  resolveTelemetryConsent: async () => ({ kind: "skipped" }),
  seedWhatsNewVersion: vi.fn(),
}));
vi.mock("../src/install-runner.js", () => ({ runInstall: async () => "1.0.0" }));
vi.mock("../src/cli-record.js", () => ({ writeCliRecord: vi.fn() }));
vi.mock("../src/init-adapters.js", async () => {
  const { getAdapterByName } = await import("../src/mcp-configs.js");
  return {
    chooseAdapters: async () => ({ selected: editors.names.map(getAdapterByName), detected: [] }),
  };
});
vi.mock("../src/init-scope.js", () => ({ chooseScope: async () => ({ scope: "global" }) }));
vi.mock("../src/init-skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/init-skills.js")>()),
  runSkillsStep: async () => ({
    method: "default",
    outcome: "success",
    source: "pinned",
    usedFallback: false,
    installedCount: 1,
    installedThisRun: 1,
    forcedManual: false,
  }),
}));

import { init } from "../src/init.js";

const BROKEN_TOML = "model = gpt-5-codex\n";
const BROKEN_JSON = '{\n  "theme": "dark"\n  "permissions": {}\n}\n';

function seed(relativePath: string, content: string): string {
  const file = path.join(home.dir, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

async function runInit(...names: string[]) {
  editors.names = names;
  let code: number | undefined = 0;
  const exit = vi.spyOn(process, "exit").mockImplementation((c) => {
    code = c as number;
    throw new Error("exit");
  });
  try {
    await init(["--yes"]);
  } catch (err) {
    if ((err as Error).message !== "exit") throw err;
  } finally {
    exit.mockRestore();
  }
  const text = (fn: typeof note): string =>
    stripVTControlCharacters(fn.mock.calls.map((c) => String(c[0])).join("\n"));
  const complete = track.mock.calls.find(([name]) => name === "installation:cli_init_complete");
  return {
    code,
    notes: text(note),
    errors: text(log.error),
    outro: text(outro),
    complete: complete![1] as Record<string, unknown>,
  };
}

let cwd: string;
beforeEach(() => {
  vi.clearAllMocks();
  home.dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-init-failures-")));
  cwd = process.cwd();
  fs.mkdirSync(path.join(home.dir, "proj"));
  process.chdir(path.join(home.dir, "proj"));
});
afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(home.dir, { recursive: true, force: true });
});

describe("init with an editor config it cannot parse", () => {
  it("sets up the other editor, names the broken file last, and exits 1", async () => {
    const codex = seed(".codex/config.toml", BROKEN_TOML);

    const r = await runInit("Cursor", "Codex");

    expect(r.code).toBe(1);
    expect(fs.readFileSync(codex, "utf8")).toBe(BROKEN_TOML);
    expect(fs.readFileSync(path.join(home.dir, ".cursor/mcp.json"), "utf8")).toContain("argent");
    expect(r.notes).toContain("configured for Cursor (global), NOT for Codex");
    expect(r.notes).toContain("Argent is ready in Cursor.");
    expect(r.notes).not.toContain("Argent is ready!");
    expect(r.errors).toContain(`Failed to parse TOML at ${codex}, line 1`);
    expect(r.outro).toContain("with errors");
    expect(r.complete).toMatchObject({
      is_success: false,
      error_code: "INSTALL_EDITOR_CONFIG_FAILED",
      editors_configured_count: 1,
    });
  });

  it("claims readiness for no editor when every config is broken", async () => {
    seed(".codex/config.toml", BROKEN_TOML);

    const r = await runInit("Codex");

    expect(r.code).toBe(1);
    expect(r.notes).toContain("NOT configured");
    expect(r.notes).not.toContain("Argent is ready");
  });

  it("reports a broken approval file beside a good MCP config", async () => {
    const settings = seed(".claude/settings.json", BROKEN_JSON);

    const r = await runInit("Claude Code");

    expect(r.code).toBe(1);
    expect(fs.readFileSync(settings, "utf8")).toBe(BROKEN_JSON);
    expect(r.notes).toContain("enabled, NOT for Claude Code");
    expect(r.errors).toContain(`Claude Code (auto-approve): Failed to parse JSON at ${settings}`);
  });

  it("exits 0 and says Argent is ready when every file is fine", async () => {
    const r = await runInit("Cursor", "Codex", "Claude Code");

    expect(r.code).toBe(0);
    expect(r.notes).toContain("Argent is ready!");
    expect(r.errors).toBe("");
    expect(r.complete).toMatchObject({ is_success: true });
  });
});
