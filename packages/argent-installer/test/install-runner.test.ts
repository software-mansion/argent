import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import * as p from "@clack/prompts";
import { track } from "@argent/telemetry";
import { runInstall } from "../src/install-runner.js";
import { settlePnpmInstall } from "../src/pnpm-builds.js";
import { runShellCommand, ShellCommandError } from "../src/shell.js";
import {
  detectProjectPackageManager,
  getLatestVersion,
  isDeclaredLocally,
  isGloballyInstalled,
  isLocallyInstalled,
  resolveProjectRoot,
} from "../src/utils.js";
import { probeGlobalInstallTarget } from "../src/global-prefix.js";
import { PACKAGE_NAME } from "../src/constants.js";
import { INSTALL_LOCAL_PACKAGE_FAILED, type InitTelemetry } from "../src/init-telemetry.js";

// Exercises installLocally's failure handling: the retry-once semantics, the
// don't-retry rules (missing binary, signal-terminated install), the
// locale-independent Windows missing-binary signal, and retry telemetry.

vi.mock("../src/shell.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/shell.js")>();
  return {
    ...original,
    runShellCommand: vi.fn(),
  };
});

vi.mock("../src/utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/utils.js")>();
  return {
    ...original,
    resolveProjectRoot: vi.fn(() => "/fake/project"),
    hasProjectPackageJson: vi.fn(() => true),
    isDeclaredLocally: vi.fn(() => false),
    isLocallyInstalled: vi.fn(() => false),
    isYarnPnp: vi.fn(() => false),
    getLocallyInstalledVersion: vi.fn(() => "1.0.0"),
    detectProjectPackageManager: vi.fn(() => "pnpm" as const),
    isGloballyInstalled: vi.fn(() => false),
    getGloballyInstalledVersion: vi.fn(() => "1.0.0"),
    getLatestVersion: vi.fn(() => "1.0.0"),
  };
});

// Runs the real pnpm; pnpm-builds.test.ts covers it.
vi.mock("../src/pnpm-builds.js", () => ({ settlePnpmInstall: vi.fn(async () => null) }));

vi.mock("../src/global-prefix.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/global-prefix.js")>();
  return { ...original, probeGlobalInstallTarget: vi.fn(() => null) };
});

// Real clack spinners animate on a TTY; stub the UI surface entirely.
vi.mock("@clack/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clack/prompts")>();
  return {
    ...actual,
    spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() })),
    log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    select: vi.fn(),
  };
});

vi.mock("@argent/telemetry", () => ({ track: vi.fn() }));
// A successful global update re-syncs the real skills store via `npx skills`.
vi.mock("../src/skills.js", () => ({ reportSkillRefresh: vi.fn() }));

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

function makeTel(): InitTelemetry & { trackPackageAction: ReturnType<typeof vi.fn> } {
  return {
    installMode: "local",
    editorsConfiguredCount: 0,
    initSucceeded: false,
    trackPackageAction: vi.fn(async () => {}),
    finalize: vi.fn(async () => {}),
  } as unknown as InitTelemetry & { trackPackageAction: ReturnType<typeof vi.fn> };
}

function localInstall(tel: InitTelemetry): Promise<string> {
  return runInstall({
    installMode: "local",
    fromTar: null,
    nonInteractive: true,
    version: "0.0.0",
    tel,
  });
}

// What a mocked p.log.* printed, one entry per call, colour codes removed.
function loggedLines(fn: (message: string) => void): string[] {
  const esc = String.fromCharCode(27);
  return vi.mocked(fn).mock.calls.map((c) =>
    String(c[0])
      .split(new RegExp(`${esc}\\[[0-9;]*m`, "g"))
      .join("")
  );
}

describe("local pnpm install check", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(runShellCommand).mockReset();
    vi.mocked(isLocallyInstalled).mockReset();
    vi.mocked(isLocallyInstalled).mockReturnValue(true);
    vi.mocked(settlePnpmInstall).mockClear();
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it("fails init when Argent is on disk but does not start", async () => {
    const tel = makeTel();
    vi.mocked(settlePnpmInstall).mockResolvedValueOnce(new Error("broken build"));

    await expect(localInstall(tel)).rejects.toMatchObject({ code: 1 });

    expect(tel.finalize).toHaveBeenCalledWith(INSTALL_LOCAL_PACKAGE_FAILED);
  });

  it("also repairs an Argent that an earlier init installed", async () => {
    vi.mocked(isDeclaredLocally).mockReturnValueOnce(true);

    await expect(localInstall(makeTel())).resolves.toBe("1.0.0");

    expect(runShellCommand).not.toHaveBeenCalled();
    expect(settlePnpmInstall).toHaveBeenCalledWith("/fake/project", null);
  });

  it("does not run for other package managers", async () => {
    vi.mocked(detectProjectPackageManager).mockReturnValueOnce("npm");

    await expect(localInstall(makeTel())).resolves.toBe("1.0.0");

    expect(settlePnpmInstall).not.toHaveBeenCalled();
  });
});

describe("installLocally failure handling", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(runShellCommand).mockReset();
    vi.mocked(isLocallyInstalled).mockReset();
    vi.mocked(isLocallyInstalled).mockReturnValue(false);
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it("retries once on a transient failure and succeeds", async () => {
    const tel = makeTel();
    vi.mocked(runShellCommand)
      .mockRejectedValueOnce(new ShellCommandError("ERR_PNPM_META_FETCH_FAIL", 1, null))
      .mockImplementationOnce(async () => {
        vi.mocked(isLocallyInstalled).mockReturnValue(true);
      });

    await expect(localInstall(tel)).resolves.toBe("1.0.0");

    expect(runShellCommand).toHaveBeenCalledTimes(2);
    expect(tel.trackPackageAction).toHaveBeenCalledWith(
      "fresh_install",
      expect.any(Number),
      true,
      undefined,
      expect.objectContaining({ retry_count: 1 })
    );
  });

  it("fails after the single retry and reports retry_count in telemetry", async () => {
    const tel = makeTel();
    vi.mocked(runShellCommand).mockRejectedValue(new ShellCommandError("registry down", 1, null));

    await expect(localInstall(tel)).rejects.toThrow(ExitCalled);

    expect(runShellCommand).toHaveBeenCalledTimes(2);
    expect(tel.trackPackageAction).toHaveBeenCalledWith(
      "fresh_install",
      expect.any(Number),
      false,
      expect.objectContaining({ error_code: expect.anything() }),
      expect.objectContaining({
        retry_count: 1,
        last_attempt_duration_ms: expect.any(Number),
      })
    );
  });

  it("does not retry when the package manager binary is missing (POSIX ENOENT)", async () => {
    const tel = makeTel();
    vi.mocked(runShellCommand).mockRejectedValue(
      Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" })
    );

    await expect(localInstall(tel)).rejects.toThrow(ExitCalled);
    expect(runShellCommand).toHaveBeenCalledTimes(1);
  });

  it("does not retry a signal-terminated install (an interruption is not transient)", async () => {
    // A signal-delivered SIGINT/SIGTERM (CI, kill, timeout wrapper) closes the
    // child with code null; retrying would spawn a second full install after
    // the user or supervisor cancelled the first.
    const tel = makeTel();
    vi.mocked(runShellCommand).mockRejectedValue(
      new ShellCommandError("Command terminated by signal SIGINT", null, "SIGINT")
    );

    await expect(localInstall(tel)).rejects.toThrow(ExitCalled);
    expect(runShellCommand).toHaveBeenCalledTimes(1);
    expect(tel.trackPackageAction).toHaveBeenCalledWith(
      "fresh_install",
      expect.any(Number),
      false,
      expect.anything(),
      expect.objectContaining({ retry_count: 0 })
    );
  });

  it("treats cmd.exe exit code 9009 as a missing binary on Windows (locale-independent)", async () => {
    // cmd.exe's "is not recognized" stderr is localized; 9009 is the one
    // stable signal, and runShellCommand must carry it through.
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const tel = makeTel();
      vi.mocked(runShellCommand).mockRejectedValue(
        new ShellCommandError(
          '"pnpm" ist entweder falsch geschrieben oder konnte nicht gefunden werden.',
          9009,
          null
        )
      );

      await expect(localInstall(tel)).rejects.toThrow(ExitCalled);
      expect(runShellCommand).toHaveBeenCalledTimes(1);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("retries an ordinary non-zero exit on Windows (9009 only means missing binary)", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const tel = makeTel();
      vi.mocked(runShellCommand).mockRejectedValue(
        new ShellCommandError("install failed", 1, null)
      );

      await expect(localInstall(tel)).rejects.toThrow(ExitCalled);
      expect(runShellCommand).toHaveBeenCalledTimes(2);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("shows pnpm's own error and advises the command it ran, workspace-root check skipped", async () => {
    // The advice has to be the command that ran: a bare `pnpm add -D` fails at
    // a workspace root (ERR_PNPM_ADDING_TO_ROOT) however the reader runs it.
    vi.mocked(p.log.info).mockClear();
    vi.mocked(p.log.error).mockClear();
    const pnpmError = "ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/ failed";
    vi.mocked(runShellCommand).mockRejectedValue(new ShellCommandError(pnpmError, 1, null));

    await expect(localInstall(makeTel())).rejects.toThrow(ExitCalled);

    const ran = vi.mocked(runShellCommand).mock.calls[0]!;
    expect(ran[0]).toEqual({
      bin: "pnpm",
      args: ["add", "-D", "--ignore-workspace-root-check", PACKAGE_NAME],
    });
    expect(ran[1]).toEqual({ cwd: "/fake/project" });

    expect(loggedLines(p.log.error).join("\n")).toContain(pnpmError);
    expect(loggedLines(p.log.info).join("\n")).toContain(
      `pnpm add -D --ignore-workspace-root-check ${PACKAGE_NAME}`
    );
  });

  it.skipIf(process.platform === "win32")(
    "quotes the project root in the manual-install advice",
    async () => {
      // The advice is pasted into a shell, so the path has to survive as one
      // word: `cd /a/My Project` runs `cd /a/My`.
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "argent-install-advice-"));
      const projectRoot = path.join(parent, "My 'Project' $x");
      fs.mkdirSync(projectRoot);
      try {
        vi.mocked(p.log.info).mockClear();
        vi.mocked(resolveProjectRoot).mockReturnValueOnce(projectRoot);
        vi.mocked(runShellCommand).mockRejectedValue(
          new ShellCommandError("registry down", 1, null)
        );

        await expect(localInstall(makeTel())).rejects.toThrow(ExitCalled);

        const advice = loggedLines(p.log.info).find((line) =>
          line.startsWith("Install manually with: ")
        );
        expect(advice).toBeDefined();

        const cd = advice!.slice(advice!.indexOf("cd ")).split(" && ")[0];
        const landed = execFileSync("/bin/sh", ["-c", `${cd} && pwd`], { encoding: "utf8" }).trim();
        expect(landed).toBe(projectRoot);
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    }
  );
});

describe("global install preflight", () => {
  const storeTarget = {
    dir: "/nix/store/abc-nodejs-22/lib/node_modules",
    blocked: true,
    nixStore: true,
  };
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let tel: ReturnType<typeof makeTel>;

  beforeEach(() => {
    tel = makeTel();
    vi.mocked(runShellCommand).mockReset();
    vi.mocked(p.log.error).mockClear();
    vi.mocked(p.log.warn).mockClear();
    vi.mocked(p.select).mockClear();
    vi.mocked(track).mockClear();
    vi.mocked(probeGlobalInstallTarget).mockReturnValue(storeTarget);
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.mocked(probeGlobalInstallTarget).mockReturnValue(null);
    vi.mocked(isGloballyInstalled).mockReturnValue(false);
  });

  function globalInstall(fromTar: string | null, nonInteractive = true): Promise<string> {
    return runInstall({ installMode: "global", fromTar, nonInteractive, version: "1.0.0", tel });
  }

  it("refuses a fresh install into a blocked directory, naming the npx remedy", async () => {
    await expect(globalInstall(null)).rejects.toThrow(new ExitCalled(1));

    expect(runShellCommand).not.toHaveBeenCalled();
    expect(String(vi.mocked(p.log.error).mock.calls[0]?.[0])).toContain(
      "npx @swmansion/argent init --local"
    );
    expect(track).toHaveBeenCalledWith("installation:global_install_decision", {
      decision: "install",
    });
    expect(tel.trackPackageAction).toHaveBeenCalledWith(
      "fresh_install",
      expect.any(Number),
      false,
      expect.objectContaining({ error_code: "INSTALL_GLOBAL_PREFIX_UNWRITABLE" })
    );
  });

  it("refuses a --from reinstall into a blocked directory", async () => {
    vi.mocked(isGloballyInstalled).mockReturnValue(true);

    await expect(globalInstall("/tmp/argent.tgz")).rejects.toThrow(new ExitCalled(1));

    expect(runShellCommand).not.toHaveBeenCalled();
    expect(String(vi.mocked(p.log.error).mock.calls[0]?.[0])).toContain("read-only Nix store");
  });

  it("warns instead of offering an update it cannot install", async () => {
    vi.mocked(isGloballyInstalled).mockReturnValue(true);
    vi.mocked(getLatestVersion).mockReturnValueOnce("2.0.0");

    await expect(globalInstall(null, false)).resolves.toBe("1.0.0");

    expect(p.select).not.toHaveBeenCalled();
    expect(runShellCommand).not.toHaveBeenCalled();
    const [offer, refusal] = loggedLines(p.log.warn);
    expect(offer).toBe("Update available: v1.0.0 → v2.0.0");
    expect(refusal).toContain("cannot update");
    expect(refusal).toMatch(/Continuing setup with v1\.0\.0\.$/);
    expect(track).toHaveBeenCalledWith("installation:update_decision", {
      from_major: 1,
      to_major: 2,
      decision: "skip",
    });
  });
});

describe("install under Yarn 2+", () => {
  const savedAgent = process.env.npm_config_user_agent;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(runShellCommand).mockReset();
    vi.mocked(p.log.info).mockClear();
    process.env.npm_config_user_agent = "yarn/4.13.0 npm/? node/v24.14.1 darwin arm64";
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    if (savedAgent === undefined) delete process.env.npm_config_user_agent;
    else process.env.npm_config_user_agent = savedAgent;
  });

  describe.skipIf(process.platform === "win32")("over a Yarn classic global", () => {
    const savedPath = process.env.PATH;
    let dir: string;

    beforeEach(() => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-yarn-classic-")));
      const pkg = path.join(
        dir,
        ".config",
        "yarn",
        "global",
        "node_modules",
        "@swmansion",
        "argent"
      );
      fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"@swmansion/argent"}');
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "");
      fs.chmodSync(path.join(pkg, "dist", "cli.js"), 0o755);
      fs.mkdirSync(path.join(dir, "bin"));
      fs.symlinkSync(path.join(pkg, "dist", "cli.js"), path.join(dir, "bin", "argent"));
      process.env.PATH = [path.join(dir, "bin"), "/usr/bin", "/bin"].join(path.delimiter);
      vi.mocked(isGloballyInstalled).mockReturnValueOnce(true);
      vi.mocked(runShellCommand).mockRejectedValue(new ShellCommandError("Usage Error", 1, null));
    });

    afterEach(() => {
      process.env.PATH = savedPath;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    function advice(prefix: string): string | undefined {
      const esc = String.fromCharCode(27);
      return vi
        .mocked(p.log.info)
        .mock.calls.map((c) =>
          String(c[0])
            .split(new RegExp(`${esc}\\[[0-9;]*m`, "g"))
            .join("")
        )
        .find((line) => line.startsWith(prefix));
    }

    it("says the manual --from install needs Yarn classic", async () => {
      await expect(
        runInstall({
          installMode: "global",
          fromTar: "/tmp/argent.tgz",
          nonInteractive: true,
          version: "0.0.0",
          tel: makeTel(),
        })
      ).rejects.toThrow(ExitCalled);

      expect(runShellCommand).toHaveBeenCalledWith(
        { bin: "yarn", args: ["global", "add", "/tmp/argent.tgz"] },
        { cwd: os.homedir() }
      );
      expect(advice("Install manually with: ")).toBe(
        "Install manually with: yarn global add /tmp/argent.tgz (with Yarn classic, outside this Yarn 2+ project)"
      );
    });

    it("says the manual update needs Yarn classic", async () => {
      vi.mocked(getLatestVersion).mockReturnValueOnce("99.0.0");
      vi.mocked(p.select).mockResolvedValueOnce("update");

      await runInstall({
        installMode: "global",
        fromTar: null,
        nonInteractive: false,
        version: "0.0.0",
        tel: makeTel(),
      });

      expect(runShellCommand).toHaveBeenCalledWith(
        { bin: "yarn", args: ["global", "add", "@swmansion/argent@99.0.0"] },
        { cwd: os.homedir() }
      );
      expect(advice("You can update manually later: ")).toBe(
        "You can update manually later: yarn global add @swmansion/argent@99.0.0 (with Yarn classic, outside this Yarn 2+ project)"
      );
    });
  });

  it("installs with npm and advises the npm command on failure", async () => {
    vi.mocked(runShellCommand).mockRejectedValue(new ShellCommandError("registry down", 1, null));

    await expect(
      runInstall({
        installMode: "global",
        fromTar: null,
        nonInteractive: true,
        version: "0.0.0",
        tel: makeTel(),
      })
    ).rejects.toThrow(ExitCalled);

    expect(runShellCommand).toHaveBeenCalledWith(
      { bin: "npm", args: ["install", "-g", "@swmansion/argent"] },
      {}
    );
    expect(probeGlobalInstallTarget).toHaveBeenLastCalledWith("npm");
    const esc = String.fromCharCode(27);
    const advice = vi
      .mocked(p.log.info)
      .mock.calls.map((c) =>
        String(c[0])
          .split(new RegExp(`${esc}\\[[0-9;]*m`, "g"))
          .join("")
      )
      .find((line) => line.startsWith("Install Argent manually with: "));
    expect(advice).toBe("Install Argent manually with: npm install -g @swmansion/argent");
  });

  it("reinstalls from a tarball with npm", async () => {
    vi.mocked(isGloballyInstalled).mockReturnValueOnce(true);
    vi.mocked(runShellCommand).mockResolvedValue(undefined);

    await runInstall({
      installMode: "global",
      fromTar: "/tmp/argent.tgz",
      nonInteractive: true,
      version: "0.0.0",
      tel: makeTel(),
    });

    expect(runShellCommand).toHaveBeenCalledWith(
      { bin: "npm", args: ["install", "-g", "/tmp/argent.tgz"] },
      {}
    );
  });

  it("updates an outdated global install with npm", async () => {
    vi.mocked(isGloballyInstalled).mockReturnValueOnce(true);
    vi.mocked(getLatestVersion).mockReturnValueOnce("99.0.0");
    vi.mocked(p.select).mockResolvedValueOnce("update");
    vi.mocked(runShellCommand).mockResolvedValue(undefined);

    await runInstall({
      installMode: "global",
      fromTar: null,
      nonInteractive: false,
      version: "0.0.0",
      tel: makeTel(),
    });

    expect(runShellCommand).toHaveBeenCalledWith(
      { bin: "npm", args: ["install", "-g", "@swmansion/argent@99.0.0"] },
      {}
    );
  });

  it("adds a local devDependency with the project's yarn", async () => {
    vi.mocked(detectProjectPackageManager).mockReturnValueOnce("yarn");
    vi.mocked(isLocallyInstalled).mockReturnValue(false);
    vi.mocked(runShellCommand).mockImplementationOnce(async () => {
      vi.mocked(isLocallyInstalled).mockReturnValue(true);
    });

    await localInstall(makeTel());

    expect(runShellCommand).toHaveBeenCalledWith(
      { bin: "yarn", args: ["add", "--dev", "@swmansion/argent"] },
      { cwd: "/fake/project" }
    );
  });
});

describe("global install PATH check", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(runShellCommand).mockReset();
    vi.mocked(runShellCommand).mockResolvedValue(undefined);
    vi.mocked(isGloballyInstalled).mockReset();
    vi.mocked(p.log.warn).mockClear();
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  function globalInstall(tel: InitTelemetry): Promise<string> {
    return runInstall({
      installMode: "global",
      fromTar: null,
      nonInteractive: true,
      version: "0.0.0",
      tel,
    });
  }

  it("warns and continues when the install succeeds but argent is not on PATH", async () => {
    vi.mocked(isGloballyInstalled).mockReturnValue(false);
    const tel = makeTel();

    await globalInstall(tel);

    expect(exitSpy).not.toHaveBeenCalled();
    expect(p.log.warn).toHaveBeenCalledTimes(1);
    expect(p.log.warn).toHaveBeenCalledWith(expect.stringContaining("is not on PATH"));
    expect(tel.trackPackageAction).toHaveBeenCalledWith("fresh_install", expect.any(Number), true);
  });

  it("does not warn when the fresh install is on PATH", async () => {
    vi.mocked(isGloballyInstalled).mockReturnValueOnce(false).mockReturnValueOnce(true);
    const tel = makeTel();

    await globalInstall(tel);

    expect(runShellCommand).toHaveBeenCalledTimes(1);
    expect(p.log.warn).not.toHaveBeenCalled();
  });
});

describe("--from values", () => {
  const savedAgent = process.env.npm_config_user_agent;
  const originalCwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    delete process.env.npm_config_user_agent;
    vi.mocked(runShellCommand).mockReset();
    vi.mocked(runShellCommand).mockResolvedValue(undefined);
    vi.mocked(isGloballyInstalled).mockReset();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-from-")));
    fs.writeFileSync(path.join(dir, "argent.tgz"), "");
    fs.mkdirSync(path.join(dir, "sub"));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (savedAgent === undefined) delete process.env.npm_config_user_agent;
    else process.env.npm_config_user_agent = savedAgent;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function install(installMode: "global" | "local", fromTar: string): Promise<string> {
    return runInstall({
      installMode,
      fromTar,
      nonInteractive: true,
      version: "0.0.0",
      tel: makeTel(),
    });
  }

  it.each([
    ["a fresh", false],
    ["a re-", true],
  ])("passes a package spec through to %sinstall", async (_kind, installed) => {
    vi.mocked(isGloballyInstalled).mockReturnValue(installed);

    await install("global", "@swmansion/argent@0.0.2");

    expect(runShellCommand).toHaveBeenCalledWith(
      { bin: "npm", args: ["install", "-g", "@swmansion/argent@0.0.2"] },
      {}
    );
  });

  it.each([
    ["a fresh", false],
    ["a re-", true],
  ])("makes a relative tarball path absolute for %sinstall", async (_kind, installed) => {
    vi.mocked(isGloballyInstalled).mockReturnValue(installed);
    process.chdir(path.join(dir, "sub"));

    await install("global", "../argent.tgz");

    expect(runShellCommand).toHaveBeenCalledWith(
      { bin: "npm", args: ["install", "-g", path.join(dir, "argent.tgz")] },
      {}
    );
  });

  it("makes a relative tarball path absolute for a local install, which runs in the project root", async () => {
    vi.mocked(isLocallyInstalled).mockReset();
    vi.mocked(isLocallyInstalled).mockReturnValue(false);
    vi.mocked(runShellCommand).mockImplementationOnce(async () => {
      vi.mocked(isLocallyInstalled).mockReturnValue(true);
    });
    process.chdir(path.join(dir, "sub"));

    await install("local", "../argent.tgz");

    expect(runShellCommand).toHaveBeenCalledWith(
      {
        bin: "pnpm",
        args: ["add", "-D", "--ignore-workspace-root-check", path.join(dir, "argent.tgz")],
      },
      { cwd: "/fake/project" }
    );
  });
});
