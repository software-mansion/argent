import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.unmock("../src/utils/argent-cloud-bin");

// What the `argent-cloud` package answers: the path of its platform binary, or
// the error it throws on a platform without one.
const bundled = vi.hoisted(() => ({ binaryPath: vi.fn<() => string>() }));
vi.mock("argent-cloud", () => bundled);

import { __resetArgentCloudPlatformForTests } from "@argent/configuration-core";
import {
  ArgentCloudUnavailableError,
  __resetArgentCloudBinForTests,
  __setArgentCloudInstallStampForTests,
  argentCloudBin,
  argentCloudUnavailableReason,
  forgetArgentCloudBin,
} from "../src/utils/argent-cloud-bin";
import { moqInfo, simctlListDevices } from "../src/utils/sim-remote";

const ENV_KEYS = ["PATH", "HOME", "ARGENT_DEV_CLOUD_BIN", "ARGENT_CLOUD_BIN"] as const;
const realPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
const saved: Record<string, string | undefined> = {};

let root: string;
let pathDir: string;
let bundledBin: string;

async function stub(dir: string, name: string, body: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

/** Writes the bundled client's binary. */
function client(body: string): Promise<string> {
  return stub(join(root, "bundled", "bin"), "argent-cloud", body);
}

function binaryError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: "ArgentCloudBinaryError", code });
}

const listJson = (marker: string) => `echo '{"devices":{"${marker}":[]}}'`;

describe.skipIf(process.platform === "win32")("Argent Cloud client resolution", () => {
  beforeEach(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    root = await mkdtemp(join(tmpdir(), "argent-cloud-bin-"));
    pathDir = join(root, "path");
    bundledBin = join(root, "bundled", "bin", "argent-cloud");
    await mkdir(pathDir, { recursive: true });
    process.env.PATH = `${pathDir}:/usr/bin:/bin`;
    process.env.HOME = join(root, "home");
    delete process.env.ARGENT_DEV_CLOUD_BIN;
    delete process.env.ARGENT_CLOUD_BIN;
    bundled.binaryPath.mockReset().mockReturnValue(bundledBin);
    __resetArgentCloudBinForTests();
    __resetArgentCloudPlatformForTests();
  });

  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    setPlatform(realPlatform);
    vi.restoreAllMocks();
    __resetArgentCloudBinForTests();
    __resetArgentCloudPlatformForTests();
    await rm(root, { recursive: true, force: true });
  });

  it("runs the bundled client, never an argent-cloud or sim-remote on PATH or in ~/.local/bin", async () => {
    await client(listJson("bundled"));
    for (const name of ["argent-cloud", "sim-remote"]) {
      await stub(pathDir, name, listJson("path"));
      await stub(join(root, "home", ".local", "bin"), name, listJson("path"));
    }
    expect(await argentCloudBin()).toBe(bundledBin);
    await expect(simctlListDevices()).resolves.toEqual({ devices: { bundled: [] } });
  });

  it("runs ARGENT_DEV_CLOUD_BIN instead of the bundled client", async () => {
    await client(listJson("bundled"));
    process.env.ARGENT_DEV_CLOUD_BIN = await stub(
      join(root, "dev"),
      "argent-cloud",
      listJson("dev")
    );
    await expect(simctlListDevices()).resolves.toEqual({ devices: { dev: [] } });
  });

  it("runs nothing when ARGENT_DEV_CLOUD_BIN is not executable", async () => {
    await client(listJson("bundled"));
    process.env.ARGENT_DEV_CLOUD_BIN = join(root, "missing", "argent-cloud");
    await expect(simctlListDevices()).rejects.toThrow(ArgentCloudUnavailableError);
    expect(await argentCloudUnavailableReason()).toMatch(
      /ARGENT_DEV_CLOUD_BIN is set to .*missing/
    );
  });

  it("words a missing build for an Argent user, and falls back to nothing", async () => {
    await stub(pathDir, "argent-cloud", listJson("path"));
    setPlatform("win32");
    bundled.binaryPath.mockImplementation(() => {
      throw binaryError(
        "UNSUPPORTED_PLATFORM",
        "There is no argent-cloud build for Windows. Install it inside WSL instead."
      );
    });
    const reason = await argentCloudUnavailableReason();
    expect(reason).toBe(
      "There is no Argent Cloud client for Windows. To use Argent Cloud, install and run Argent inside WSL."
    );
    setPlatform(realPlatform);
    await expect(simctlListDevices()).rejects.toThrow(ArgentCloudUnavailableError);
  });

  it("tells an Argent user to reinstall Argent, not argent-cloud, when the platform package is missing", async () => {
    bundled.binaryPath.mockImplementation(() => {
      throw binaryError(
        "BINARY_NOT_INSTALLED",
        "@swmansion/argent-cloud-darwin-arm64 is not installed, so argent-cloud has no binary to run. Reinstall argent-cloud with optional dependencies enabled (without --omit=optional, --no-optional or --ignore-optional)."
      );
    });
    const reason = await argentCloudUnavailableReason();
    expect(reason).toMatch(
      /^The Argent Cloud client is not installed: @swmansion\/argent-cloud-darwin-arm64 is missing.*Reinstall Argent with optional dependencies enabled/
    );
    expect(reason).not.toMatch(/Reinstall argent-cloud/);
  });

  it("refuses a glibc older than 2.35 before running anything", async () => {
    await client(listJson("bundled"));
    setPlatform("linux");
    const report = vi
      .spyOn(process.report, "getReport")
      .mockReturnValue({ header: { glibcVersionRuntime: "2.31" } } as never);
    expect(await argentCloudUnavailableReason()).toBe(
      "The Argent Cloud client needs glibc 2.35 or later, and this system has glibc 2.31."
    );
    expect(bundled.binaryPath).not.toHaveBeenCalled();

    // No build for this system is final in this process.
    report.mockReturnValue({ header: { glibcVersionRuntime: "2.39" } } as never);
    __resetArgentCloudPlatformForTests();
    expect(await argentCloudUnavailableReason()).toMatch(/glibc 2\.35 or later/);

    __resetArgentCloudBinForTests();
    report.mockReturnValue({ header: { glibcVersionRuntime: "2.39" } } as never);
    expect(await argentCloudBin()).toBe(bundledBin);
  });

  it("ignores ARGENT_CLOUD_BIN, which the client's Maestro and Appium shims export", async () => {
    await client(listJson("bundled"));
    process.env.ARGENT_CLOUD_BIN = await stub(
      join(root, "standalone"),
      "argent-cloud",
      listJson("x")
    );
    expect(await argentCloudBin()).toBe(bundledBin);
    process.env.ARGENT_CLOUD_BIN = await stub(
      join(root, "standalone"),
      "sim-remote",
      listJson("x")
    );
    expect(await argentCloudUnavailableReason()).toBeNull();
  });

  it("keeps running the same path after argent-cloud is upgraded in place", async () => {
    let stamp = "1.6.0";
    __setArgentCloudInstallStampForTests(() => stamp);
    await client(listJson("old"));
    await simctlListDevices();
    // The module Node loaded first expects the old platform package now.
    bundled.binaryPath.mockImplementation(() => {
      throw binaryError(
        "BINARY_NOT_INSTALLED",
        "argent-cloud 1.6.0 needs @swmansion/argent-cloud-darwin-arm64@1.6.0, but found 1.6.1 at /x. Reinstall argent-cloud with optional dependencies enabled."
      );
    });
    stamp = "1.6.1";
    forgetArgentCloudBin();
    await client(listJson("new"));
    await expect(simctlListDevices()).resolves.toEqual({ devices: { new: [] } });

    forgetArgentCloudBin();
    await rm(bundledBin);
    expect(await argentCloudUnavailableReason()).toMatch(
      /is at 1\.6\.1, but Argent's argent-cloud needs 1\.6\.0\. Reinstall Argent\. If you reinstalled Argent while the tool-server ran and this message stays, restart the tool-server: run `argent server stop`/
    );
  });

  it("asks for a restart when a reinstall changed the platform package after a first failed resolve", async () => {
    let stamp = "missing";
    __setArgentCloudInstallStampForTests(() => stamp);
    bundled.binaryPath.mockImplementation(() => {
      throw binaryError(
        "BINARY_NOT_INSTALLED",
        "@swmansion/argent-cloud-darwin-arm64 is not installed, so argent-cloud has no binary to run."
      );
    });
    expect(await argentCloudUnavailableReason()).not.toMatch(/argent server stop/);
    // Nothing changed on disk (an install with --omit=optional): no restart hint.
    expect(await argentCloudUnavailableReason()).not.toMatch(/argent server stop/);
    stamp = "1.6.2";
    bundled.binaryPath.mockImplementation(() => {
      throw binaryError(
        "BINARY_NOT_INSTALLED",
        "argent-cloud 1.6.1 needs @swmansion/argent-cloud-darwin-arm64@1.6.1, but found 1.6.2 at /x. Reinstall argent-cloud with optional dependencies enabled."
      );
    });
    expect(await argentCloudUnavailableReason()).toMatch(
      /restart the tool-server: run `argent server stop`/
    );
  });

  it("does not fall back to an earlier client when the override becomes unusable", async () => {
    await client(listJson("bundled"));
    await simctlListDevices();
    forgetArgentCloudBin();
    process.env.ARGENT_DEV_CLOUD_BIN = join(root, "missing", "argent-cloud");
    expect(await argentCloudUnavailableReason()).toMatch(/ARGENT_DEV_CLOUD_BIN is set to/);
  });

  it("runs the client with ARGENT_CLOUD_COMMAND_NAME, so it names `argent cloud`", async () => {
    await client(`echo "{\\"devices\\":{\\"$ARGENT_CLOUD_COMMAND_NAME\\":[]}}"`);
    await expect(simctlListDevices()).resolves.toEqual({ devices: { "argent cloud": [] } });
  });

  it("turns the client's advice to update argent-cloud into an Argent update", async () => {
    await client(
      `echo 'error: the server does not support this client\n  hint: Update argent-cloud: this build is not compatible with the server.' >&2; exit 1`
    );
    await expect(simctlListDevices()).rejects.toThrow(
      /hint: Update Argent \(`argent update`\): this build is not compatible/
    );
  });

  it("resolves again after the cached binary disappears", async () => {
    const first = await client(listJson("first"));
    await simctlListDevices();
    await rm(first);
    await expect(simctlListDevices()).rejects.toThrow(/ENOENT/);

    await client(listJson("second"));
    await expect(simctlListDevices()).resolves.toEqual({ devices: { second: [] } });
    expect(bundled.binaryPath).toHaveBeenCalledTimes(2);
  });

  it("quotes failures as `argent cloud`", async () => {
    await client(`echo 'error: not logged in' >&2; exit 1`);
    await expect(simctlListDevices()).rejects.toThrow(
      /^argent cloud simctl list devices --json failed: error: not logged in/
    );
  });

  it("spells the client's own argent-cloud hints as `argent cloud`", async () => {
    await client(`echo 'error: not logged in\nhint: Run: argent-cloud login' >&2; exit 1`);
    await expect(simctlListDevices()).rejects.toThrow(/hint: Run: argent cloud login/);
  });

  it("refuses an ARGENT_DEV_CLOUD_BIN whose name does not start with argent-cloud", async () => {
    await client(listJson("bundled"));
    for (const name of ["sim-remote", "custom-argent-cloud"]) {
      process.env.ARGENT_DEV_CLOUD_BIN = await stub(join(root, "dev"), name, listJson("dev"));
      expect(await argentCloudUnavailableReason()).toMatch(/does not start with argent-cloud/);
    }
    process.env.ARGENT_DEV_CLOUD_BIN = await stub(
      join(root, "dev"),
      "argent-cloud-dev",
      listJson("dev")
    );
    await expect(simctlListDevices()).resolves.toEqual({ devices: { dev: [] } });
  });

  it("resolves a relative ARGENT_DEV_CLOUD_BIN to an absolute path", async () => {
    const dev = await stub(join(root, "dev"), "argent-cloud", listJson("dev"));
    const cwd = process.cwd();
    process.chdir(root);
    try {
      process.env.ARGENT_DEV_CLOUD_BIN = "dev/argent-cloud";
      expect(await argentCloudBin()).toBe(join(process.cwd(), "dev", "argent-cloud"));
      expect(await realpath(await argentCloudBin())).toBe(await realpath(dev));
    } finally {
      process.chdir(cwd);
    }
  });

  it("reports a bundled binary that is not executable, and an unexpected binaryPath error", async () => {
    await stub(join(root, "bundled", "bin"), "argent-cloud", "");
    await chmod(bundledBin, 0o644);
    expect(await argentCloudUnavailableReason()).toMatch(/not executable\. Reinstall Argent\./);

    bundled.binaryPath.mockImplementation(() => {
      throw new SyntaxError("Unexpected token in JSON");
    });
    expect(await argentCloudUnavailableReason()).toMatch(
      /could not find the Argent Cloud client: Unexpected token in JSON\. Reinstall Argent\./
    );
  });

  const STREAM = { url: "https://r.example/moq", fingerprint: "ab", token: "t" };
  const unknown = (cmd: string) => `echo "error: unrecognized subcommand '${cmd}'" >&2; exit 2`;
  const only = (cmd: string, other: string) =>
    `case "$1" in ${cmd}) echo '${JSON.stringify(STREAM)}';; *) ${unknown(other)};; esac`;

  it("reads a stream through stream-info", async () => {
    await client(only("stream-info", "moq-info"));
    await expect(moqInfo("remote:U")).resolves.toEqual(STREAM);
  });

  it("reads a stream through moq-info from an argent-cloud without stream-info", async () => {
    await client(only("moq-info", "stream-info"));
    await expect(moqInfo("U")).resolves.toEqual(STREAM);
  });

  it("keeps websocket_url from stream-info JSON", async () => {
    const withWs = { ...STREAM, websocket_url: "wss://r.example/moq/ws/tok" };
    await client(
      `case "$1" in stream-info) echo '${JSON.stringify(withWs)}';; *) ${unknown("moq-info")};; esac`
    );
    await expect(moqInfo("remote:U")).resolves.toEqual(withWs);
  });

  it("falls back to moq-info when the router lacks the lease API", async () => {
    await client(
      `case "$1" in
        stream-info) echo 'error: the server is too old for this client: it has no lease API' >&2; exit 1;;
        moq-info) echo '${JSON.stringify(STREAM)}';;
        *) exit 2;;
      esac`
    );
    await expect(moqInfo("remote:U")).resolves.toEqual(STREAM);
  });

  it("rethrows the original error when fallback also reports an unsupported command", async () => {
    await client(
      `case "$1" in
        stream-info) echo 'error: the server is too old for this client: it has no lease API' >&2; exit 1;;
        *) ${unknown("moq-info")};;
      esac`
    );
    await expect(moqInfo("remote:U")).rejects.toThrow(/has no lease API/);

    forgetArgentCloudBin();
    await client(
      `case "$1" in
        stream-info) ${unknown("stream-info")};;
        moq-info) echo 'error: not logged in' >&2; exit 1;;
      esac`
    );
    await expect(moqInfo("remote:U")).rejects.toThrow(/not logged in/);
  });

  it("does not fall back on ordinary stream-info errors and rejects malformed JSON", async () => {
    await client(
      `case "$1" in
        stream-info) echo 'error: this login holds no iOS machine' >&2; exit 1;;
        *) echo '${JSON.stringify(STREAM)}';;
      esac`
    );
    await expect(moqInfo("remote:U")).rejects.toThrow(/this login holds no iOS machine/);

    forgetArgentCloudBin();
    await client(`echo '{}'`);
    await expect(moqInfo("remote:U")).rejects.toThrow(/invalid stream JSON/);
  });
});
