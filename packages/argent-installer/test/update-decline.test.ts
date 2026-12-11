import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { stripVTControlCharacters } from "node:util";
import { update } from "../src/update.js";
import { cleanupStaleMcpConfigs } from "../src/init-stale-config.js";
import { ownsGlobalInstall } from "../src/package-manager.js";
import * as utils from "../src/utils.js";
import { hashBundledContent } from "../src/utils.js";
import { resolveInstallableUpdateTarget } from "../src/update-target.js";

// Declining the update prompt must cancel + exit 0 without the config refresh
// (entry rewrites, allowlists, stale-config sweep, rules/agents, skills)
// running afterwards.

const telemetryMock = vi.hoisted(() => ({
  init: vi.fn(),
  track: vi.fn(),
  warmTelemetryIdentitySync: vi.fn(),
}));

const childProcessMock = vi.hoisted(() => ({
  which: vi.fn((..._args: unknown[]) => "/usr/local/bin/argent\n"),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));

const promptsMock = vi.hoisted(() => ({
  intro: vi.fn(),
  outro: vi.fn(),
  cancel: vi.fn(),
  confirm: vi.fn(async () => false),
  multiselect: vi.fn(),
  isCancel: vi.fn(() => false),
  note: vi.fn(),
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    step: vi.fn(),
    success: vi.fn(),
  },
  spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
}));

vi.mock("@argent/telemetry", () => telemetryMock);
// The PATH probe (`which -a argent` / `where argent`) goes to its own mock so the
// execFileSync assertions below only see package-manager runs. Like `which -a`,
// it lists only the paths that exist.
vi.mock("node:child_process", async () => {
  const { existsSync } = await import("node:fs");
  return {
    ...childProcessMock,
    execFileSync: (bin: string, ...rest: unknown[]) =>
      bin === "which" || bin === "where"
        ? String(childProcessMock.which(bin, ...rest))
            .split("\n")
            .filter((line) => line && existsSync(line))
            .map((line) => line + "\n")
            .join("")
        : childProcessMock.execFileSync(bin, ...rest),
  };
});
vi.mock("@clack/prompts", () => promptsMock);
vi.mock("@argent/tools-client", () => ({
  killToolServer: vi.fn().mockResolvedValue(undefined),
  killToolServerForInstallDir: vi.fn().mockResolvedValue(0),
}));
vi.mock("../src/first-run-notice.js", () => ({
  resolveTelemetryConsent: vi.fn(async () => ({ kind: "resolved" })),
}));
vi.mock("../src/telemetry-finalize.js", () => ({
  finalizeTelemetry: vi.fn(async (capture: () => void) => capture()),
}));
// The real sweep, spied on for the confirmer update hands it.
vi.mock("../src/init-stale-config.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/init-stale-config.js")>();
  return { ...original, cleanupStaleMcpConfigs: vi.fn(original.cleanupStaleMcpConfigs) };
});
vi.mock("../src/update-target.js", () => ({
  resolveInstallableUpdateTarget: vi.fn(async () => ({
    latestVersion: "99.0.0",
    targetVersion: "99.0.0",
    minReleaseAgeMs: 0,
  })),
}));
// The Argent Cloud client refresh that runs when Argent is current: no plan
// unless a test stages one, so no test reaches the registry.
const cloudRefresh = vi.hoisted(() => ({
  plan: null as import("../src/argent-cloud-refresh.js").ArgentCloudRefreshPlan | null,
  landed: "1.5.2" as string | null,
}));
vi.mock("../src/argent-cloud-refresh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/argent-cloud-refresh.js")>()),
  planArgentCloudRefresh: vi.fn(async () => cloudRefresh.plan),
  readInstalledArgentCloud: vi.fn(() => ({ range: "^1.5.2", version: cloudRefresh.landed })),
}));
// A blocked global target for the client refresh, or the real probe.
const globalTargetOverride = vi.hoisted(() => ({
  value: undefined as
    ReturnType<typeof import("../src/global-prefix.js").probeGlobalInstallTarget> | undefined,
}));
vi.mock("../src/global-prefix.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/global-prefix.js")>();
  return {
    ...original,
    probeGlobalInstallTarget: vi.fn(
      (pm: import("../src/package-manager.js").PackageManager) =>
        globalTargetOverride.value ?? original.probeGlobalInstallTarget(pm)
    ),
  };
});
// Mutable install topology read through the utils mock — tests flip these to
// stage "the global install landed at v99" or "no global install at all".
const topologyState = vi.hoisted(() => ({
  globalInstalled: true,
  globalVersion: "1.0.0",
  globalRoot: undefined as string | undefined,
}));
// A release whose agents bundle dropped a file, with a retired list whose hash
// matches the test's own copy.
const bundleOverride = vi.hoisted(() => ({
  agentsDir: undefined as string | undefined,
  retired: undefined as import("../src/utils.js").RetiredBundledPath[] | undefined,
}));

vi.mock("../src/utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils.js")>();
  return {
    ...original,
    isGloballyInstalled: vi.fn(() => topologyState.globalInstalled),
    getGloballyInstalledVersion: vi.fn(() => topologyState.globalVersion),
    getGloballyInstalledPackageRoot: vi.fn(() =>
      topologyState.globalRoot !== undefined
        ? topologyState.globalRoot
        : original.getGloballyInstalledPackageRoot()
    ),
    get AGENTS_DIR() {
      return bundleOverride.agentsDir ?? original.AGENTS_DIR;
    },
    get RETIRED_BUNDLED_PATHS() {
      return bundleOverride.retired
        ? { agents: bundleOverride.retired, rules: [] }
        : original.RETIRED_BUNDLED_PATHS;
    },
  };
});

const launchPaths = vi.hoisted(() => ({
  value: null as { node: string; cli: string } | null,
  globalFirstOnPath: true,
}));

vi.mock("../src/topology.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/topology.js")>()),
  getGloballyInstalledLaunchPaths: () => launchPaths.value,
  isGlobalInstallFirstOnPath: () => launchPaths.globalFirstOnPath,
}));

// Off a terminal Node leaves isTTY undefined, which its boolean type forbids.
function setIsTty(value: boolean | undefined): void {
  (process.stdin as { isTTY?: boolean }).isTTY = value;
}

class ExitSentinel extends Error {
  constructor(public readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

let tmpDir: string;
let projDir: string;
let originalCwd: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedAgent: string | undefined;
let exitSpy: ReturnType<typeof vi.spyOn>;
let savedIsTty: boolean | undefined;

beforeEach(() => {
  // detectGlobalPackageManager() reads npm_config_user_agent, so the install/update
  // commands these tests assert on are whichever package manager runs the
  // suite. Unset it to pin the npm shape.
  savedAgent = process.env.npm_config_user_agent;
  delete process.env.npm_config_user_agent;
  vi.clearAllMocks();
  // The prompts these tests answer only exist for a user who can answer them.
  savedIsTty = process.stdin.isTTY;
  setIsTty(true);
  // clearAllMocks keeps the per-test execFileSync implementations.
  childProcessMock.execFileSync.mockReset();
  topologyState.globalInstalled = true;
  topologyState.globalVersion = "1.0.0";
  topologyState.globalRoot = undefined;
  cloudRefresh.plan = null;
  cloudRefresh.landed = "1.5.2";
  globalTargetOverride.value = undefined;
  launchPaths.value = null;
  launchPaths.globalFirstOnPath = true;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-update-decline-"));
  originalCwd = process.cwd();
  // Sandbox HOME: the accepted-update path runs the real config refresh, which
  // probes (and would rewrite) global-scope configs under the home directory.
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  projDir = path.join(tmpDir, "proj");
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "proj" }));
  // resolveProjectRoot walks up looking for editor/git markers (NOT
  // package.json) — pin the project root here so a marker staged under the
  // sandbox HOME (e.g. ~/.cursor) can't swallow it.
  fs.mkdirSync(path.join(projDir, ".git"), { recursive: true });
  process.chdir(projDir);
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitSentinel(code);
  }) as never);
});

afterEach(() => {
  bundleOverride.agentsDir = undefined;
  bundleOverride.retired = undefined;
  exitSpy.mockRestore();
  setIsTty(savedIsTty);
  process.chdir(originalCwd);
  if (savedAgent === undefined) delete process.env.npm_config_user_agent;
  else process.env.npm_config_user_agent = savedAgent;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("update — interactive decline", () => {
  it("cancels and exits 0 without installing or refreshing any config", async () => {
    // A configured project entry the refresh WOULD rewrite (env is stripped by
    // adapter.write, so any rewrite changes the bytes).
    const mcpJson = path.join(projDir, ".mcp.json");
    fs.writeFileSync(
      mcpJson,
      JSON.stringify({
        mcpServers: { argent: { command: "argent", args: ["mcp"], env: { KEEP: "1" } } },
      })
    );
    const before = fs.readFileSync(mcpJson, "utf8");

    await expect(update([])).rejects.toThrow(ExitSentinel);

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(promptsMock.cancel).toHaveBeenCalledWith("Update cancelled.");
    // No install ran, and the decline still completed (not failed) telemetry.
    expect(npmInstallCalls()).toHaveLength(0);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_complete",
      expect.anything()
    );
    // The config refresh never ran: the file the refresh would rewrite is
    // byte-identical.
    expect(fs.readFileSync(mcpJson, "utf8")).toBe(before);
  });

  it("refuses an update it cannot ask about, leaving the install alone", async () => {
    setIsTty(undefined);

    await expect(update([])).rejects.toThrow(ExitSentinel);

    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(promptsMock.confirm).not.toHaveBeenCalled();
    expect(npmInstallCalls()).toHaveLength(0);
    const errors = promptsMock.log.error.mock.calls.map(([m]) => m as string);
    expect(errors.some((m) => m.includes("--yes"))).toBe(true);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:package_action",
      expect.objectContaining({ action: "update_failed", error_code: "UPDATE_NEEDS_TERMINAL" })
    );
  });

  // Asked before any target runs, so it emits both events, like the
  // invalid-version refusal there.
  it("refuses the coexisting-install choice when there is no terminal", async () => {
    setIsTty(undefined);
    fs.mkdirSync(path.join(projDir, "node_modules", "@swmansion", "argent"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, "node_modules", "@swmansion", "argent", "package.json"),
      JSON.stringify({ name: "@swmansion/argent", version: "1.0.0" })
    );
    fs.mkdirSync(path.join(projDir, ".argent"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".argent", "install.json"),
      JSON.stringify({ mode: "local", package: "@swmansion/argent", writtenBy: "1.0.0" })
    );

    await expect(update([])).rejects.toThrow(ExitSentinel);

    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(promptsMock.confirm).not.toHaveBeenCalled();
    expect(npmInstallCalls()).toHaveLength(0);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:package_action",
      expect.objectContaining({ action: "update_failed", error_code: "UPDATE_NEEDS_TERMINAL" })
    );
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_fail",
      expect.objectContaining({ error_code: "UPDATE_NEEDS_TERMINAL" })
    );
  });

  // Nothing to install, so a terminal-less run reaches the sweep.
  it("hands the sweep no confirmer when there is no terminal", async () => {
    topologyState.globalVersion = "99.0.0";
    setIsTty(undefined);

    await update([]);

    expect(vi.mocked(cleanupStaleMcpConfigs)).toHaveBeenCalledWith(
      expect.objectContaining({ confirmCrossProjectRemovals: undefined })
    );
  });

  it("keeps the sweep's confirmation for a run that can ask", async () => {
    topologyState.globalVersion = "99.0.0";

    await update([]);

    expect(vi.mocked(cleanupStaleMcpConfigs)).toHaveBeenCalledWith(
      expect.objectContaining({ confirmCrossProjectRemovals: expect.any(Function) })
    );
  });

  it("accepting the prompt still proceeds to the install", async () => {
    promptsMock.confirm.mockResolvedValueOnce(true);
    // The mocked package-manager run "lands" the target version on disk —
    // success is decided from the disk, never the exit code alone.
    childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
      if (args[0] === "install") topologyState.globalVersion = "99.0.0";
      return undefined;
    }) as never);

    await update([]);

    expect(npmInstallCalls()).toHaveLength(1);
    expect(promptsMock.cancel).not.toHaveBeenCalled();
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_complete",
      expect.anything()
    );
  });

  it("updates the global package with npm when launched from Yarn 2+", async () => {
    process.env.npm_config_user_agent = "yarn/4.13.0 npm/? node/v24.14.1 darwin arm64";
    promptsMock.confirm.mockResolvedValueOnce(true);
    childProcessMock.execFileSync.mockImplementationOnce((() => {
      topologyState.globalVersion = "99.0.0";
      return undefined;
    }) as never);

    await update([]);

    expect(childProcessMock.execFileSync).toHaveBeenCalledWith(
      "npm",
      ["install", "-g", "@swmansion/argent@99.0.0"],
      expect.not.objectContaining({ cwd: expect.anything() })
    );
  });

  it.skipIf(process.platform === "win32")(
    "says a failed yarn global add needs Yarn classic under Yarn 2+",
    async () => {
      process.env.npm_config_user_agent = "yarn/4.13.0 npm/? node/v24.14.1 darwin arm64";
      const pkg = path.join(tmpDir, "yarn-global", "node_modules", "@swmansion", "argent");
      fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"@swmansion/argent"}');
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "");
      fs.mkdirSync(path.join(tmpDir, "yarn-bin"));
      fs.symlinkSync(path.join(pkg, "dist", "cli.js"), path.join(tmpDir, "yarn-bin", "argent"));
      childProcessMock.which.mockImplementation(
        () => path.join(tmpDir, "yarn-bin", "argent") + "\n"
      );
      promptsMock.confirm.mockResolvedValueOnce(true);
      childProcessMock.execFileSync.mockImplementation((() => {
        throw new Error("Usage Error: The 'yarn global' commands have been removed");
      }) as never);

      await expect(update([])).rejects.toThrow(ExitSentinel);

      // The release-age policy is read where the install runs.
      expect(resolveInstallableUpdateTarget).toHaveBeenCalledWith("yarn", "1.0.0", os.homedir());
      expect(childProcessMock.execFileSync).toHaveBeenCalledWith(
        "yarn",
        ["global", "add", "@swmansion/argent@99.0.0"],
        expect.objectContaining({ cwd: os.homedir() })
      );
      const esc = String.fromCharCode(27);
      const info = promptsMock.log.info.mock.calls.map((c: unknown[]) =>
        String(c[0])
          .split(new RegExp(`${esc}\\[[0-9;]*m`, "g"))
          .join("")
      );
      expect(info).toContain(
        "Run yarn global add @swmansion/argent@99.0.0 (with Yarn classic, outside this Yarn 2+ project)."
      );
    }
  );

  it.skipIf(process.platform === "win32")(
    "drops the prefix npm exec exports from yarn's env for a Yarn classic global",
    async () => {
      process.env.npm_config_user_agent = "npm/11.6.2 node/v24.14.1 darwin arm64";
      const savedPrefix = process.env.npm_config_prefix;
      process.env.npm_config_prefix = "/opt/homebrew";
      const pkg = path.join(tmpDir, "yarn-global", "node_modules", "@swmansion", "argent");
      fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"@swmansion/argent"}');
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "");
      fs.mkdirSync(path.join(tmpDir, "yarn-bin"));
      fs.symlinkSync(path.join(pkg, "dist", "cli.js"), path.join(tmpDir, "yarn-bin", "argent"));
      childProcessMock.which.mockImplementation(
        () => path.join(tmpDir, "yarn-bin", "argent") + "\n"
      );
      promptsMock.confirm.mockResolvedValueOnce(true);
      childProcessMock.execFileSync.mockImplementationOnce((() => {
        topologyState.globalVersion = "99.0.0";
        return undefined;
      }) as never);

      try {
        await update([]);
      } finally {
        if (savedPrefix === undefined) delete process.env.npm_config_prefix;
        else process.env.npm_config_prefix = savedPrefix;
      }

      expect(childProcessMock.execFileSync).toHaveBeenCalledWith(
        "yarn",
        ["global", "add", "@swmansion/argent@99.0.0"],
        expect.objectContaining({
          env: expect.not.objectContaining({ npm_config_prefix: expect.anything() }),
        })
      );
    }
  );

  it("fails a zero-exit install whose target version never landed on disk", async () => {
    promptsMock.confirm.mockResolvedValueOnce(true);

    // The package manager exits 0 but the global version stays at v1.0.0 (an
    // npm-prefix/PATH split); the disk verdict wins — the run must report failure.
    await expect(update([])).rejects.toThrow(ExitSentinel);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_fail",
      expect.anything()
    );
    expect(telemetryMock.track).not.toHaveBeenCalledWith(
      "installation:cli_update_complete",
      expect.anything()
    );
  });
});

describe("update — Argent Cloud client refresh", () => {
  const plan = (bin: string, args: string[]) => ({
    kind: "refresh" as const,
    installed: "1.5.2",
    target: "1.5.3",
    command: { bin, args },
  });
  // Package-manager runs that install or update, not the `npm root -g` probe.
  const ranRefresh = (bin: string) =>
    childProcessMock.execFileSync.mock.calls.filter(
      (c: unknown[]) =>
        c[0] === bin && ["install", "update", "upgrade"].includes((c[1] as string[])[0]!)
    );

  beforeEach(() => {
    topologyState.globalVersion = "99.0.0";
    topologyState.globalRoot = path.join(tmpDir, "global", "@swmansion", "argent");
  });
  const refreshEvents = () =>
    telemetryMock.track.mock.calls
      .filter((c: unknown[]) => c[0] === "installation:argent_cloud_refresh")
      .map((c: unknown[]) => c[1]);

  it("refreshes the client of a current global install with the package manager's command", async () => {
    cloudRefresh.plan = plan("pnpm", ["update", "-g", "--depth", "Infinity", "argent-cloud"]);
    childProcessMock.execFileSync.mockImplementation((() => {
      cloudRefresh.landed = "1.5.3";
      return undefined;
    }) as never);

    await update(["--yes", "--global"]);

    expect(ranRefresh("pnpm")).toHaveLength(1);
    expect(childProcessMock.execFileSync).toHaveBeenCalledWith(
      "pnpm",
      ["update", "-g", "--depth", "Infinity", "argent-cloud"],
      expect.objectContaining({ env: expect.objectContaining({ ARGENT_SKIP_POSTINSTALL: "1" }) })
    );
    const { killToolServerForInstallDir } = await import("@argent/tools-client");
    expect(killToolServerForInstallDir).toHaveBeenCalledWith(topologyState.globalRoot);
    expect(promptsMock.log.success).toHaveBeenCalledWith("Argent Cloud client updated to v1.5.3.");
    expect(refreshEvents()).toEqual([{ package_manager: "npm", outcome: "updated" }]);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_complete",
      expect.anything()
    );
  });

  it("asks first when interactive, and runs nothing on no", async () => {
    cloudRefresh.plan = plan("npm", ["install", "-g", "@swmansion/argent@99.0.0"]);
    promptsMock.confirm.mockResolvedValueOnce(false);

    await update(["--global"]);

    expect(promptsMock.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Update the Argent Cloud client to v1.5.3?" })
    );
    expect(ranRefresh("npm")).toHaveLength(0);
    // Declining the client refresh is not declining the Argent update.
    expect(promptsMock.cancel).not.toHaveBeenCalled();
    // npm reinstalls Argent to get there, and says so.
    const said = promptsMock.log.message.mock.calls.map((c: unknown[]) =>
      stripVTControlCharacters(String(c[0]))
    );
    expect(said).toContain(
      "npm reinstalls Argent v99.0.0 to do this, which also updates Argent's other dependencies to the newest releases their ranges allow."
    );
    expect(refreshEvents()).toEqual([{ package_manager: "npm", outcome: "declined" }]);
  });

  it("cancels the run on Ctrl-C at the client prompt, as at the Argent prompt", async () => {
    cloudRefresh.plan = plan("npm", ["install", "-g", "@swmansion/argent@99.0.0"]);
    const cancel = Symbol("cancel");
    promptsMock.confirm.mockResolvedValueOnce(cancel as never);
    promptsMock.isCancel.mockImplementation(((v: unknown) => v === cancel) as never);
    try {
      await expect(update(["--global"])).rejects.toThrow(ExitSentinel);
    } finally {
      promptsMock.isCancel.mockImplementation((() => false) as never);
    }

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(promptsMock.cancel).toHaveBeenCalledWith("Update cancelled.");
    expect(ranRefresh("npm")).toHaveLength(0);
    expect(refreshEvents()).toEqual([{ package_manager: "npm", outcome: "declined" }]);
  });

  it("skips with a notice, and does not ask, without a terminal or --yes", async () => {
    cloudRefresh.plan = plan("npm", ["install", "-g", "@swmansion/argent@99.0.0"]);
    setIsTty(undefined);

    await update(["--global"]);

    expect(promptsMock.confirm).not.toHaveBeenCalled();
    expect(ranRefresh("npm")).toHaveLength(0);
    const info = promptsMock.log.info.mock.calls.map((c: unknown[]) =>
      stripVTControlCharacters(String(c[0]))
    );
    expect(info).toContain(
      "Skipped the Argent Cloud client update: there is no terminal to ask in. Run argent update --yes --global to update it."
    );
    expect(refreshEvents()).toEqual([
      { package_manager: "npm", outcome: "skipped", skip_reason: "no_terminal" },
    ]);
  });

  it("checks the global directory before it asks", async () => {
    cloudRefresh.plan = plan("npm", ["install", "-g", "@swmansion/argent@99.0.0"]);
    globalTargetOverride.value = { blocked: true, nixStore: false } as never;

    await update(["--global"]);

    expect(promptsMock.confirm).not.toHaveBeenCalled();
    expect(ranRefresh("npm")).toHaveLength(0);
    expect(refreshEvents()).toEqual([
      { package_manager: "npm", outcome: "skipped", skip_reason: "unwritable_prefix" },
    ]);
  });

  it("leaves the client alone for the update-argent tool", async () => {
    cloudRefresh.plan = plan("npm", ["install", "-g", "@swmansion/argent@99.0.0"]);
    vi.stubEnv("ARGENT_UPDATE_TRIGGER", "mcp_update");
    try {
      await update(["--yes", "--global"]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(ranRefresh("npm")).toHaveLength(0);
    expect(refreshEvents()).toEqual([]);
  });

  it("says nothing about a skip the user cannot act on", async () => {
    cloudRefresh.plan = {
      kind: "skip",
      installed: "1.5.2",
      target: "1.5.3",
      reason: "pnpm 11.0.0 cannot update a dependency of a global package",
      why: "package_manager",
      quiet: true,
    };

    await update(["--yes", "--global"]);

    const said = [...promptsMock.log.warn.mock.calls, ...promptsMock.log.info.mock.calls].map(
      (c: unknown[]) => stripVTControlCharacters(String(c[0]))
    );
    expect(said.some((line) => line.includes("Argent Cloud"))).toBe(false);
    expect(refreshEvents()).toEqual([
      { package_manager: "npm", outcome: "skipped", skip_reason: "package_manager" },
    ]);
  });

  it("only warns when the client does not land, and the update still succeeds", async () => {
    cloudRefresh.plan = plan("bun", ["update", "-g", "argent-cloud"]);
    childProcessMock.execFileSync.mockImplementation((() => {
      throw new Error("bun exited 1");
    }) as never);

    await update(["--yes", "--global"]);

    expect(exitSpy).not.toHaveBeenCalled();
    const warned = promptsMock.log.warn.mock.calls.map((c: unknown[]) =>
      stripVTControlCharacters(String(c[0]))
    );
    expect(warned).toContain(
      "The Argent Cloud client is still v1.5.2 (expected v1.5.3): Error: bun exited 1. Argent itself is up to date."
    );
  });

  it("says why it skips an update it cannot apply, running nothing", async () => {
    cloudRefresh.plan = {
      kind: "skip",
      installed: "1.5.2",
      target: "1.5.3",
      reason: "Bun 1.3.9 cannot update a dependency of a global package",
      why: "package_manager",
    };

    await update(["--yes", "--global"]);

    expect(ranRefresh("pnpm")).toHaveLength(0);
    expect(ranRefresh("npm")).toHaveLength(0);
    const info = promptsMock.log.info.mock.calls.map((c: unknown[]) =>
      stripVTControlCharacters(String(c[0]))
    );
    expect(info).toContain(
      "Skipped the Argent Cloud client update: Bun 1.3.9 cannot update a dependency of a global package."
    );
  });

  it("leaves the client alone while an Argent update is available or a version is pinned", async () => {
    cloudRefresh.plan = plan("npm", ["install", "-g", "@swmansion/argent@99.0.0"]);
    topologyState.globalVersion = "1.0.0";
    childProcessMock.execFileSync.mockImplementation((() => {
      topologyState.globalVersion = "99.0.0";
      return undefined;
    }) as never);
    await update(["--yes", "--global"]);
    // The Argent update itself, and no second run for the client.
    expect(ranRefresh("npm")).toHaveLength(1);

    childProcessMock.execFileSync.mockClear();
    await update(["--yes", "--global", "--version", "99.0.0"]);
    expect(ranRefresh("npm")).toHaveLength(0);
  });
});

describe("update — read-only global directory", () => {
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each([
    [true, "update", "argent init --local"],
    [false, "install", "npx @swmansion/argent init --local"],
  ])(
    "fails before the confirm prompt and never runs the install (installed: %s)",
    async (installed, verb, localInit) => {
      topologyState.globalInstalled = installed;
      const globalRoot = path.join(tmpDir, "store", "lib", "node_modules");
      fs.mkdirSync(globalRoot, { recursive: true });
      fs.chmodSync(globalRoot, 0o555);
      childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) =>
        args[0] === "root" ? `${globalRoot}\n` : undefined) as never);

      try {
        await expect(update(["--global"])).rejects.toThrow(ExitSentinel);
      } finally {
        fs.chmodSync(globalRoot, 0o755);
      }

      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(promptsMock.confirm).not.toHaveBeenCalled();
      expect(npmInstallCalls()).toHaveLength(0);
      const message = stripVTControlCharacters(String(promptsMock.log.error.mock.calls[0]?.[0]));
      expect(message).toContain(`cannot ${verb} @swmansion/argent globally`);
      expect(message.split("\n").map((line) => line.trim())).toContain(localInit);
    }
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not judge the installed copy's directory when npm cannot name its own",
    async () => {
      // argent on PATH from a prefix whose scope directory is read-only.
      const scopeDir = path.join(tmpDir, "other", "lib", "node_modules", "@swmansion");
      const packageRoot = path.join(scopeDir, "argent");
      fs.mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
      fs.writeFileSync(
        path.join(packageRoot, "package.json"),
        JSON.stringify({ name: "@swmansion/argent", version: "1.0.0" })
      );
      fs.writeFileSync(path.join(packageRoot, "dist", "cli.js"), "");
      const binPath = path.join(tmpDir, "other", "bin", "argent");
      fs.mkdirSync(path.dirname(binPath));
      fs.symlinkSync(path.join(packageRoot, "dist", "cli.js"), binPath);
      childProcessMock.which.mockReturnValue(`${binPath}\n`);
      fs.chmodSync(scopeDir, 0o555);
      childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
        if (args[0] === "root") return `${path.join(tmpDir, "***", "lib", "node_modules")}\n`;
        if (args[0] === "install") topologyState.globalVersion = "99.0.0";
        return undefined;
      }) as never);

      try {
        await update(["--yes"]);
      } finally {
        fs.chmodSync(scopeDir, 0o755);
        childProcessMock.which.mockReset();
      }

      expect(promptsMock.log.error).not.toHaveBeenCalled();
      expect(npmInstallCalls()).toHaveLength(1);
    }
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "still updates a local install",
    async () => {
      topologyState.globalInstalled = false;
      const globalRoot = path.join(tmpDir, "store", "lib", "node_modules");
      fs.mkdirSync(globalRoot, { recursive: true });
      fs.chmodSync(globalRoot, 0o555);
      fs.writeFileSync(
        path.join(projDir, "package.json"),
        JSON.stringify({ name: "proj", devDependencies: { "@swmansion/argent": "^1.0.0" } })
      );
      fs.writeFileSync(path.join(projDir, "package-lock.json"), "{}");
      const pkgDir = path.join(projDir, "node_modules", "@swmansion", "argent");
      fs.mkdirSync(pkgDir, { recursive: true });
      const localPkgJson = path.join(pkgDir, "package.json");
      fs.writeFileSync(
        localPkgJson,
        JSON.stringify({ name: "@swmansion/argent", version: "1.0.0" })
      );
      childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
        if (args[0] === "root") return `${globalRoot}\n`;
        if (args[0] === "install") {
          fs.writeFileSync(
            localPkgJson,
            JSON.stringify({ name: "@swmansion/argent", version: "99.0.0" })
          );
        }
        return undefined;
      }) as never);

      try {
        await update(["--yes", "--local"]);
      } finally {
        fs.chmodSync(globalRoot, 0o755);
      }

      expect(promptsMock.log.error).not.toHaveBeenCalled();
      expect(npmInstallCalls().map(([, args]) => args)).toEqual([
        ["install", "--save-dev", "@swmansion/argent@99.0.0"],
      ]);
    }
  );
});

// Install runs only: adapter detection and the global-prefix preflight also
// shell out.
function npmInstallCalls(): Array<[string, string[]]> {
  return (childProcessMock.execFileSync.mock.calls as Array<[string, string[]]>).filter(
    ([bin, args]) => bin === "npm" && args[0] === "install"
  );
}

describe("update — agent-triggered runs never install a missing global", () => {
  it("mcp_update trigger no-ops a --global target when no global install exists", async () => {
    // The agent-triggered updater acts on an UPDATE consent, never an install
    // consent — a degraded 'both' or explicit 'global' target must not mutate
    // the machine's global prefix with a fresh install nobody had.
    topologyState.globalInstalled = false;
    const savedTrigger = process.env.ARGENT_UPDATE_TRIGGER;
    process.env.ARGENT_UPDATE_TRIGGER = "mcp_update";
    try {
      await update(["--yes", "--global"]);
    } finally {
      if (savedTrigger === undefined) delete process.env.ARGENT_UPDATE_TRIGGER;
      else process.env.ARGENT_UPDATE_TRIGGER = savedTrigger;
    }

    expect(npmInstallCalls()).toHaveLength(0);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_complete",
      expect.anything()
    );
  });
});

describe.skipIf(process.platform === "win32")("automatic global updates", () => {
  let pkgRoot: string;
  let modules: string;
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    previousExitCode = process.exitCode;
    vi.stubEnv("ARGENT_AUTOMATIC_UPDATE", "1");
    vi.stubEnv("ARGENT_UPDATE_TRIGGER", "mcp_update");
    const prefix = path.join(tmpDir, "prefix");
    modules = path.join(prefix, "lib", "node_modules");
    pkgRoot = path.join(modules, "@swmansion", "argent");
    const cli = path.join(pkgRoot, "dist", "cli.js");
    const bin = path.join(prefix, "bin", "argent");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(
      path.join(pkgRoot, "package.json"),
      JSON.stringify({ name: "@swmansion/argent", bin: "dist/cli.js" })
    );
    fs.writeFileSync(cli, "");
    fs.symlinkSync(cli, bin);
    childProcessMock.which.mockReturnValue(bin);
    childProcessMock.execFileSync.mockImplementation((_cmd: string, args: string[]) => {
      if (args[0] === "root") return modules;
      if (args[0] === "install") topologyState.globalVersion = "99.0.0";
    });
    vi.spyOn(utils, "resolvePackageRoot").mockReturnValue(pkgRoot);
  });

  afterEach(() => {
    vi.mocked(utils.resolvePackageRoot).mockRestore();
    childProcessMock.which.mockReturnValue("/usr/local/bin/argent\n");
    childProcessMock.execFileSync.mockReset();
    vi.unstubAllEnvs();
    process.exitCode = previousExitCode;
  });

  it.each(["1", "1 installed"])("recognizes Bun's global package list header (%s)", (count) => {
    const root = fs.realpathSync(pkgRoot);
    childProcessMock.execFileSync.mockReturnValue(
      `${path.dirname(modules)} node_modules (${count})\n└── @swmansion/argent@1.0.0`
    );
    expect(ownsGlobalInstall("bun", root)).toBe(true);
    expect(ownsGlobalInstall("bun", projDir)).toBe(false);
  });

  it("treats a pnpm-linked checkout as a local build", () => {
    const root = fs.realpathSync(pkgRoot);
    const listing = (version: string) =>
      JSON.stringify([{ dependencies: { "@swmansion/argent": { path: pkgRoot, version } } }]);
    childProcessMock.execFileSync.mockReturnValue(listing("1.0.0"));
    expect(ownsGlobalInstall("pnpm", root)).toBe(true);
    childProcessMock.execFileSync.mockReturnValue(listing("link:../checkout"));
    expect(ownsGlobalInstall("pnpm", root)).toBe(false);
  });

  it("updates the global copy while leaving a local pin and project MCP entry intact", async () => {
    const manifest = JSON.stringify({ devDependencies: { "@swmansion/argent": "1.0.0" } });
    const entry = JSON.stringify({ mcpServers: { argent: { command: "argent", args: ["mcp"] } } });
    fs.writeFileSync(path.join(projDir, "package.json"), manifest);
    fs.writeFileSync(path.join(projDir, ".mcp.json"), entry);
    await update(["--yes", "--global", "--version", "99.0.0"]);
    expect(npmInstallCalls().map(([, args]) => args)).toContainEqual([
      "install",
      "-g",
      "@swmansion/argent@99.0.0",
    ]);
    expect(fs.readFileSync(path.join(projDir, "package.json"), "utf8")).toBe(manifest);
    expect(fs.readFileSync(path.join(projDir, ".mcp.json"), "utf8")).toBe(entry);
    const { killToolServerForInstallDir } = await import("@argent/tools-client");
    expect(killToolServerForInstallDir).not.toHaveBeenCalled();
  });

  it("skips the install when ~/.argent opts out under a moved ARGENT_HOME_DIR", async () => {
    fs.mkdirSync(path.join(tmpDir, ".argent"));
    fs.writeFileSync(
      path.join(tmpDir, ".argent", "config.json"),
      JSON.stringify({ autoUpdate: { enabled: false } })
    );
    const movedHome = path.join(tmpDir, "moved-home");
    fs.mkdirSync(movedHome);
    fs.writeFileSync(
      path.join(movedHome, "config.json"),
      JSON.stringify({ autoUpdate: { enabled: true } })
    );
    vi.stubEnv("ARGENT_HOME_DIR", movedHome);
    await update(["--yes", "--global", "--version", "99.0.0"]);
    expect(npmInstallCalls()).toHaveLength(0);
  });

  it("refreshes the global skills and leaves the project's skills alone", async () => {
    const runner = path.join(tmpDir, "npx");
    fs.writeFileSync(runner, "", { mode: 0o755 });
    vi.stubEnv("PATH", tmpDir);
    const lock = JSON.stringify({ skills: { "argent-device-interact": {} } });
    const globalLock = path.join(tmpDir, ".agents", ".skill-lock.json");
    fs.mkdirSync(path.dirname(globalLock), { recursive: true });
    fs.writeFileSync(globalLock, lock);
    fs.writeFileSync(path.join(projDir, "skills-lock.json"), lock);
    fs.writeFileSync(path.join(tmpDir, "skills-lock.json"), lock);

    await update(["--yes", "--global", "--version", "99.0.0"]);

    const skillRuns = (childProcessMock.execFileSync.mock.calls as Array<[string, string[]]>)
      .filter(([bin, args]) => bin === runner && args.includes("skills"))
      .map(([, args]) => args);
    expect(skillRuns.length).toBeGreaterThan(0);
    expect(skillRuns.every((args) => args.includes("-g"))).toBe(true);
  });

  it.each(["other running copy", "other npm prefix", "release held by policy", "linked checkout"])(
    "falls back to asking for a %s",
    async (reason) => {
      if (reason === "linked checkout") {
        const checkout = path.join(tmpDir, "checkout");
        fs.renameSync(pkgRoot, checkout);
        fs.symlinkSync(checkout, pkgRoot);
      }
      if (reason === "other running copy")
        vi.mocked(utils.resolvePackageRoot).mockReturnValue(projDir);
      if (reason === "other npm prefix") modules = path.join(tmpDir, "elsewhere");
      if (reason === "release held by policy")
        vi.mocked(resolveInstallableUpdateTarget).mockResolvedValueOnce({
          latestVersion: "99.0.0",
          targetVersion: null,
          latestPublishedAt: null,
          minReleaseAgeMs: 86400000,
        });
      await update(["--yes", "--global", "--version", "99.0.0"]);
      expect(npmInstallCalls()).toHaveLength(0);
      expect(process.exitCode).toBe(1);
    }
  );
});

describe("update — multi-target failure handling", () => {
  it("a failing first target does not abort the loop — the second target still updates", async () => {
    // A coexisting global + local pair; `--yes` targets both, global first.
    fs.writeFileSync(
      path.join(projDir, "package.json"),
      JSON.stringify({ name: "proj", devDependencies: { "@swmansion/argent": "^1.0.0" } })
    );
    fs.writeFileSync(path.join(projDir, "package-lock.json"), "{}");
    const pkgDir = path.join(projDir, "node_modules", "@swmansion", "argent");
    fs.mkdirSync(pkgDir, { recursive: true });
    const localPkgJson = path.join(pkgDir, "package.json");
    fs.writeFileSync(localPkgJson, JSON.stringify({ name: "@swmansion/argent", version: "1.0.0" }));

    // Global fails hard (EACCES); the local run lands v99 on disk.
    childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
      if (Array.isArray(args) && args.includes("-g")) {
        throw new Error("EACCES: permission denied");
      }
      fs.writeFileSync(
        localPkgJson,
        JSON.stringify({ name: "@swmansion/argent", version: "99.0.0" })
      );
      return undefined;
    }) as never);

    await expect(update(["--yes"])).rejects.toThrow(ExitSentinel);

    // Both package-manager runs were attempted (no mid-loop exit(1))...
    const pmCalls = npmInstallCalls();
    expect(pmCalls).toHaveLength(2);
    expect(pmCalls.some(([, args]) => args.includes("-g"))).toBe(true);
    expect(pmCalls.some(([, args]) => !args.includes("-g"))).toBe(true);
    // ...the local install landed, and the run still reports failure.
    expect(JSON.parse(fs.readFileSync(localPkgJson, "utf8")).version).toBe("99.0.0");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_fail",
      expect.anything()
    );
  });
});

describe("update — record-only local project stays updatable", () => {
  it("a committed install record without a manifest declaration still updates the local install", async () => {
    // Monorepo layout: .argent/install.json at the member root, the declaration
    // hoisted to the workspace root. The record IS the opt-in (install-record.ts's
    // "record wins"), so update must proceed, not print the not-declared guidance.
    topologyState.globalInstalled = false;
    fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "member" }));
    fs.writeFileSync(path.join(projDir, "package-lock.json"), "{}");
    fs.mkdirSync(path.join(projDir, ".argent"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".argent", "install.json"),
      JSON.stringify({ mode: "local", package: "@swmansion/argent" })
    );
    const pkgDir = path.join(projDir, "node_modules", "@swmansion", "argent");
    fs.mkdirSync(pkgDir, { recursive: true });
    const localPkgJson = path.join(pkgDir, "package.json");
    fs.writeFileSync(localPkgJson, JSON.stringify({ name: "@swmansion/argent", version: "1.0.0" }));

    childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
      if (Array.isArray(args) && args.some((a) => a.includes("@swmansion/argent"))) {
        fs.writeFileSync(
          localPkgJson,
          JSON.stringify({ name: "@swmansion/argent", version: "99.0.0" })
        );
      }
      return undefined;
    }) as never);

    await update(["--yes"]);

    expect(npmInstallCalls().length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(localPkgJson, "utf8")).version).toBe("99.0.0");
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_complete",
      expect.anything()
    );
  });
});

describe("update — local mode uses the project's package manager", () => {
  it("updates a yarn project with yarn, not the launcher's npm", async () => {
    topologyState.globalInstalled = false;
    fs.writeFileSync(
      path.join(projDir, "package.json"),
      JSON.stringify({ name: "proj", devDependencies: { "@swmansion/argent": "^1.0.0" } })
    );
    fs.writeFileSync(path.join(projDir, "yarn.lock"), "");
    const pkgDir = path.join(projDir, "node_modules", "@swmansion", "argent");
    fs.mkdirSync(pkgDir, { recursive: true });
    const localPkgJson = path.join(pkgDir, "package.json");
    fs.writeFileSync(localPkgJson, JSON.stringify({ name: "@swmansion/argent", version: "1.0.0" }));
    childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
      if (Array.isArray(args) && args.some((a) => a.includes("@swmansion/argent"))) {
        fs.writeFileSync(
          localPkgJson,
          JSON.stringify({ name: "@swmansion/argent", version: "99.0.0" })
        );
      }
      return undefined;
    }) as never);

    await update(["--yes", "--local"]);

    expect(childProcessMock.execFileSync).toHaveBeenCalledWith(
      "yarn",
      ["add", "--dev", "@swmansion/argent@99.0.0"],
      expect.anything()
    );
  });
});

describe("update — local pnpm project", () => {
  // Both cases start outside the project root, so a command run in
  // process.cwd() and not in the project root fails them.
  it.each([
    {
      name: "from a workspace package",
      startDir: (): string => path.join(projDir, "apps", "web"),
      args: (): string[] => ["--yes"],
    },
    {
      name: "with --project-root from outside the project",
      startDir: (): string => tmpDir,
      args: (): string[] => ["--yes", "--project-root", projDir],
    },
  ])(
    "skips pnpm's workspace-root check and runs in the project root, $name",
    async ({ startDir, args }) => {
      // At a workspace root a bare `pnpm add -D` fails with ERR_PNPM_ADDING_TO_ROOT.
      topologyState.globalInstalled = false;
      fs.writeFileSync(
        path.join(projDir, "package.json"),
        JSON.stringify({ name: "root", devDependencies: { "@swmansion/argent": "^1.0.0" } })
      );
      fs.writeFileSync(path.join(projDir, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
      const pkgDir = path.join(projDir, "node_modules", "@swmansion", "argent");
      fs.mkdirSync(pkgDir, { recursive: true });
      const localPkgJson = path.join(pkgDir, "package.json");
      fs.writeFileSync(
        localPkgJson,
        JSON.stringify({ name: "@swmansion/argent", version: "1.0.0" })
      );

      childProcessMock.execFileSync.mockImplementation(((bin: string) => {
        if (bin === "pnpm") {
          fs.writeFileSync(
            localPkgJson,
            JSON.stringify({ name: "@swmansion/argent", version: "99.0.0" })
          );
        }
        return undefined;
      }) as never);

      const webDir = path.join(projDir, "apps", "web");
      fs.mkdirSync(webDir, { recursive: true });
      fs.writeFileSync(path.join(webDir, "package.json"), JSON.stringify({ name: "web" }));
      process.chdir(startDir());

      await update(args());

      const pnpmCalls = (
        childProcessMock.execFileSync.mock.calls as Array<[string, string[], { cwd?: string }]>
      ).filter(([bin]) => bin === "pnpm");
      expect(pnpmCalls).toHaveLength(1);
      expect(pnpmCalls[0]![1]).toEqual([
        "add",
        "-D",
        "--ignore-workspace-root-check",
        "@swmansion/argent@99.0.0",
      ]);
      // realpath: os.tmpdir() is a symlink on macOS, and process.cwd() resolves it.
      expect(fs.realpathSync(pnpmCalls[0]![2].cwd!)).toBe(fs.realpathSync(projDir));
    }
  );
});

describe("update — customized MCP entries survive the refresh and the sweep", () => {
  it("never rewrites (or sweeps away) a customized global-scope entry", async () => {
    // Local-mode project, no global argent on PATH — the exact setup where the
    // old refresh rewrote a customized global entry to the stock command and
    // the stale sweep then deleted it as "provably dead".
    topologyState.globalInstalled = false;
    fs.writeFileSync(
      path.join(projDir, "package.json"),
      JSON.stringify({ name: "proj", devDependencies: { "@swmansion/argent": "^1.0.0" } })
    );
    fs.writeFileSync(path.join(projDir, "package-lock.json"), "{}");
    const pkgDir = path.join(projDir, "node_modules", "@swmansion", "argent");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    const localPkgJson = path.join(pkgDir, "package.json");
    const stagePkg = (version: string): void => {
      fs.writeFileSync(
        localPkgJson,
        JSON.stringify({
          name: "@swmansion/argent",
          version,
          bin: { argent: "dist/cli.js" },
        })
      );
    };
    stagePkg("1.0.0");
    fs.writeFileSync(path.join(pkgDir, "dist", "cli.js"), "");

    // A hand-tuned cross-project entry pointing at a dev checkout.
    const cursorGlobal = path.join(tmpDir, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursorGlobal), { recursive: true });
    fs.writeFileSync(
      cursorGlobal,
      JSON.stringify({
        mcpServers: { argent: { command: "node", args: ["/home/dev/argent/cli.js", "mcp"] } },
      })
    );
    const before = fs.readFileSync(cursorGlobal, "utf8");

    childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
      if (Array.isArray(args) && args.some((a) => a.includes("@swmansion/argent"))) {
        stagePkg("99.0.0");
      }
      return undefined;
    }) as never);

    await update(["--yes"]);

    // The customized entry is byte-identical: not rewritten to stock, not removed
    // by the stale-config sweep (report-only for cross-project entries under --yes).
    expect(fs.readFileSync(cursorGlobal, "utf8")).toBe(before);
    expect(telemetryMock.track).toHaveBeenCalledWith(
      "installation:cli_update_complete",
      expect.anything()
    );
  });

  function stagePinnedPaths(prefixName = "prefix"): { node: string; cli: string } {
    const prefix = path.join(tmpDir, prefixName);
    const node = path.join(prefix, "bin", "node");
    const cli = path.join(prefix, "lib", "node_modules", "@swmansion", "argent", "dist", "cli.js");
    fs.mkdirSync(path.dirname(node), { recursive: true });
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(node, "");
    fs.writeFileSync(cli, "");
    return { node, cli };
  }

  async function updateWithCursorEntry(entry: object): Promise<unknown> {
    const cursorGlobal = path.join(tmpDir, ".cursor", "mcp.json");
    fs.mkdirSync(path.dirname(cursorGlobal), { recursive: true });
    fs.writeFileSync(cursorGlobal, JSON.stringify({ mcpServers: { argent: entry } }));
    childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
      if (Array.isArray(args) && args.some((a) => a.includes("@swmansion/argent"))) {
        topologyState.globalVersion = "99.0.0";
      }
      return undefined;
    }) as never);

    await update(["--yes"]);

    return (
      JSON.parse(fs.readFileSync(cursorGlobal, "utf8")) as { mcpServers: { argent: unknown } }
    ).mcpServers.argent;
  }

  it("rewrites a bare global entry to the absolute paths of the global install", async () => {
    launchPaths.value = stagePinnedPaths();

    const entry = await updateWithCursorEntry({ command: "argent", args: ["mcp"] });

    expect(entry).toEqual({
      command: launchPaths.value.node,
      args: [launchPaths.value.cli, "mcp"],
    });
  });

  it("keeps a live absolute-path entry when no global install is first on PATH", async () => {
    const { node, cli } = stagePinnedPaths();
    launchPaths.globalFirstOnPath = false;

    const entry = await updateWithCursorEntry({ command: node, args: [cli, "mcp"] });

    expect(entry).toEqual({ command: node, args: [cli, "mcp"] });
  });

  it("moves a live absolute-path entry to the global install this run resolves", async () => {
    const old = stagePinnedPaths("v22");
    launchPaths.value = stagePinnedPaths("v24");

    const entry = await updateWithCursorEntry({ command: old.node, args: [old.cli, "mcp"] });

    expect(entry).toEqual({
      command: launchPaths.value.node,
      args: [launchPaths.value.cli, "mcp"],
    });
  });

  it("moves a live absolute-path entry to bare argent when the install on PATH cannot be pinned", async () => {
    const { node, cli } = stagePinnedPaths();

    const entry = await updateWithCursorEntry({ command: node, args: [cli, "mcp"] });

    const notes = promptsMock.note.mock.calls.map((call) => String(call[0])).join("\n");
    expect(notes).toContain("now runs the bare argent command");
    expect(entry).toEqual({ command: "argent", args: ["mcp"] });
  });

  it("reports nothing kept when run from $HOME, where Cursor's project file is its global file", async () => {
    launchPaths.value = stagePinnedPaths();
    const pinned = { command: launchPaths.value.node, args: [launchPaths.value.cli, "mcp"] };
    process.chdir(tmpDir);

    const entry = await updateWithCursorEntry(pinned);

    const notes = promptsMock.note.mock.calls.map((call) => String(call[0])).join("\n");
    expect(notes).not.toContain("kept its absolute-path entry");
    expect(entry).toEqual(pinned);
  });

  it("replaces a dead absolute-path entry when this run cannot resolve the global install", async () => {
    const { node, cli } = stagePinnedPaths();
    fs.rmSync(node);

    const entry = await updateWithCursorEntry({ command: node, args: [cli, "mcp"] });

    expect(entry).toEqual({ command: "argent", args: ["mcp"] });
  });

  it("repairs a corrupted (unparseable) argent entry instead of skipping it as customized", async () => {
    // A mangled entry (merge-conflict remnant, url form) normalizes to
    // getArgentEntry's { command: "" } sentinel — the classification must
    // repair it to the stock command, not label it "customized".
    const mcpJson = path.join(projDir, ".mcp.json");
    fs.writeFileSync(
      mcpJson,
      JSON.stringify({ mcpServers: { argent: { url: "http://localhost:9999" } } })
    );
    // The mocked package-manager run lands the global target so the run
    // reaches the refresh.
    childProcessMock.execFileSync.mockImplementation(((_bin: string, args: string[]) => {
      if (Array.isArray(args) && args.some((a) => a.includes("@swmansion/argent"))) {
        topologyState.globalVersion = "99.0.0";
      }
      return undefined;
    }) as never);

    await update(["--yes"]);

    const entry = (
      JSON.parse(fs.readFileSync(mcpJson, "utf8")) as {
        mcpServers: Record<string, { command?: string; args?: string[] }>;
      }
    ).mcpServers.argent;
    expect(entry.command).toBe("argent");
    expect(entry.args).toEqual(["mcp"]);
  });
});

describe("update — retired agents", () => {
  const INSPECTOR = "---\nname: argent-environment-inspector\n---\n";

  // Claude Code configured globally, holding the inspector an older version
  // installed; the update lands a release that no longer ships it.
  function stage(): string {
    const bundle = path.join(tmpDir, "bundle-agents");
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, "argent-current.md"), "current");
    bundleOverride.agentsDir = bundle;
    bundleOverride.retired = [
      {
        path: "argent-environment-inspector.md",
        shipped: [hashBundledContent(INSPECTOR)],
      },
    ];
    fs.writeFileSync(
      path.join(tmpDir, ".claude.json"),
      JSON.stringify({ mcpServers: { argent: { command: "argent", args: ["mcp"] } } })
    );
    const inspector = path.join(tmpDir, ".claude", "agents", "argent-environment-inspector.md");
    fs.mkdirSync(path.dirname(inspector), { recursive: true });
    fs.writeFileSync(inspector, INSPECTOR);
    childProcessMock.execFileSync.mockImplementationOnce((() => {
      topologyState.globalVersion = "99.0.0";
      return undefined;
    }) as never);
    return inspector;
  }

  function notes(): string[] {
    return promptsMock.note.mock.calls.map((call) => String((call as unknown[])[0]));
  }

  it.each(["--yes", "-y"])(
    "%s removes an unedited retired agent unasked and reports it",
    async (flag) => {
      const inspector = stage();

      await update([flag]);

      expect(promptsMock.confirm).not.toHaveBeenCalled();
      expect(fs.existsSync(inspector)).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".claude", "agents", "argent-current.md"))).toBe(true);
      expect(notes()).toContain(
        `  Removed retired agent argent-environment-inspector.md from ${path.join("~", ".claude", "agents")}`
      );
    }
  );

  // There Claude Code's local and global agents dir are one.
  it("--yes from the home dir, configured in both scopes, removes the agent once", async () => {
    const inspector = stage();
    fs.writeFileSync(
      path.join(tmpDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { argent: { command: "argent", args: ["mcp"] } } })
    );
    process.chdir(tmpDir);

    await update(["--yes"]);

    expect(fs.existsSync(inspector)).toBe(false);
    const body = notes().join("\n");
    expect(body.split("Removed retired agent argent-environment-inspector.md")).toHaveLength(2);
    expect(body).not.toContain("Could not remove");
  });

  it("asks first when interactive, and keeps the file on no", async () => {
    const inspector = stage();
    // The update prompt, then the retired-files one.
    promptsMock.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await update([]);

    expect(promptsMock.confirm).toHaveBeenLastCalledWith({
      message: "Remove them?",
      initialValue: true,
    });
    expect(fs.existsSync(inspector)).toBe(true);
  });
});
