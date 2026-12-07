import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.unmock("../src/utils/argent-cloud-bin");

import {
  argentCloudCommand,
  argentCloudVersion,
  findArgentCloudBin,
  forgetArgentCloudBin,
  isArgentCloudOutdated,
  isArgentCloudTooOldForAndroid,
  parseArgentCloudVersion,
} from "../src/utils/argent-cloud-bin";
import { moqInfo, simctlListDevices } from "../src/utils/sim-remote";

const ENV_KEYS = ["PATH", "HOME", "ARGENT_CLOUD_BIN"] as const;
const saved: Record<string, string | undefined> = {};

let root: string;
let pathDir: string;
let localBin: string;

async function stub(dir: string, name: string, body: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

const LIST_JSON = `echo '{"devices":{}}'`;

describe.skipIf(process.platform === "win32")("Argent Cloud CLI resolution", () => {
  beforeEach(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    root = await mkdtemp(join(tmpdir(), "argent-cloud-bin-"));
    pathDir = join(root, "path");
    localBin = join(root, "home", ".local", "bin");
    await mkdir(pathDir, { recursive: true });
    process.env.PATH = pathDir;
    process.env.HOME = join(root, "home");
    delete process.env.ARGENT_CLOUD_BIN;
    forgetArgentCloudBin();
  });

  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    forgetArgentCloudBin();
    await rm(root, { recursive: true, force: true });
  });

  it("finds nothing when no CLI is installed", async () => {
    expect(await findArgentCloudBin()).toBeNull();
    expect(argentCloudCommand()).toBe("sim-remote");
  });

  it("keeps the legacy sim-remote on PATH working", async () => {
    await stub(pathDir, "sim-remote", "exit 0");
    expect(await findArgentCloudBin()).toBe("sim-remote");
  });

  it("finds sim-remote in ~/.local/bin when PATH lacks it", async () => {
    const local = await stub(localBin, "sim-remote", "exit 0");
    expect(await findArgentCloudBin()).toBe(local);
  });

  it("prefers argent-cloud in ~/.local/bin over sim-remote on PATH", async () => {
    await stub(pathDir, "sim-remote", "exit 0");
    const local = await stub(localBin, "argent-cloud", "exit 0");
    expect(await findArgentCloudBin()).toBe(local);
  });

  it("prefers argent-cloud on PATH over ~/.local/bin", async () => {
    await stub(pathDir, "argent-cloud", "exit 0");
    await stub(localBin, "argent-cloud", "exit 0");
    expect(await findArgentCloudBin()).toBe("argent-cloud");
  });

  it("prefers ARGENT_CLOUD_BIN over everything", async () => {
    await stub(pathDir, "argent-cloud", "exit 0");
    const custom = await stub(join(root, "custom"), "my-cloud", "exit 0");
    process.env.ARGENT_CLOUD_BIN = custom;
    expect(await findArgentCloudBin()).toBe(custom);
  });

  it("finds nothing, and runs no other CLI, when ARGENT_CLOUD_BIN is not executable", async () => {
    await stub(pathDir, "sim-remote", LIST_JSON);
    process.env.ARGENT_CLOUD_BIN = join(root, "missing", "argent-cloud");
    expect(await findArgentCloudBin()).toBeNull();
    await expect(simctlListDevices()).rejects.toThrow(/ENOENT/);
  });

  it("looks again after the cached binary disappears", async () => {
    const legacy = await stub(pathDir, "sim-remote", LIST_JSON);
    await simctlListDevices();
    expect(argentCloudCommand()).toBe("sim-remote");

    await rm(legacy);
    await stub(pathDir, "argent-cloud", LIST_JSON);
    await expect(simctlListDevices()).rejects.toThrow(/ENOENT/);

    await expect(simctlListDevices()).resolves.toEqual({ devices: {} });
    expect(argentCloudCommand()).toBe("argent-cloud");
  });

  const STREAM = { url: "https://r.example/moq", fingerprint: "ab", token: "t" };
  const unknown = (cmd: string) => `echo "error: unrecognized subcommand '${cmd}'" >&2; exit 2`;
  const only = (cmd: string, other: string) =>
    `case "$1" in ${cmd}) echo '${JSON.stringify(STREAM)}';; *) ${unknown(other)};; esac`;

  it("reads a stream through stream-info when the CLI runs as argent-cloud", async () => {
    await stub(pathDir, "argent-cloud", only("stream-info", "moq-info"));
    await expect(moqInfo("remote:U")).resolves.toEqual(STREAM);
  });

  it("reads a stream through moq-info from an argent-cloud without stream-info", async () => {
    await stub(pathDir, "argent-cloud", only("moq-info", "stream-info"));
    await expect(moqInfo("U")).resolves.toEqual(STREAM);
  });

  it("reads a stream through moq-info when the CLI runs as sim-remote", async () => {
    await stub(pathDir, "sim-remote", only("moq-info", "stream-info"));
    await expect(moqInfo("U")).resolves.toEqual(STREAM);
  });

  it("keeps websocket_url from stream-info JSON", async () => {
    const withWs = { ...STREAM, websocket_url: "wss://r.example/moq/ws/tok" };
    await stub(
      pathDir,
      "argent-cloud",
      `case "$1" in stream-info) echo '${JSON.stringify(withWs)}';; *) ${unknown("moq-info")};; esac`
    );
    await expect(moqInfo("remote:U")).resolves.toEqual(withWs);
  });

  it("falls back to moq-info when the router lacks the lease API", async () => {
    await stub(
      pathDir,
      "argent-cloud",
      `case "$1" in
        stream-info) echo 'error: the server is too old for this client: it has no lease API' >&2; exit 1;;
        moq-info) echo '${JSON.stringify(STREAM)}';;
        *) exit 2;;
      esac`
    );
    await expect(moqInfo("remote:U")).resolves.toEqual(STREAM);
  });

  it("rethrows the original error when fallback also reports an unsupported command", async () => {
    await stub(
      pathDir,
      "argent-cloud",
      `case "$1" in
        stream-info) echo 'error: the server is too old for this client: it has no lease API' >&2; exit 1;;
        *) ${unknown("moq-info")};;
      esac`
    );
    await expect(moqInfo("remote:U")).rejects.toThrow(/has no lease API/);

    forgetArgentCloudBin();
    await stub(
      pathDir,
      "argent-cloud",
      `case "$1" in
        stream-info) ${unknown("stream-info")};;
        moq-info) echo 'error: not logged in' >&2; exit 1;;
      esac`
    );
    await expect(moqInfo("remote:U")).rejects.toThrow(/not logged in/);
  });

  it("does not fall back on ordinary stream-info errors and rejects malformed JSON", async () => {
    await stub(
      pathDir,
      "argent-cloud",
      `case "$1" in
        stream-info) echo 'error: this login holds no iOS machine' >&2; exit 1;;
        *) echo '${JSON.stringify(STREAM)}';;
      esac`
    );
    await expect(moqInfo("remote:U")).rejects.toThrow(/this login holds no iOS machine/);

    forgetArgentCloudBin();
    await stub(pathDir, "argent-cloud", `echo '{}'`);
    await expect(moqInfo("remote:U")).rejects.toThrow(/invalid stream JSON/);
  });

  it("reads no version from a CLI without --version", async () => {
    await stub(
      pathDir,
      "sim-remote",
      `echo "error: unexpected argument '--version' found" >&2; exit 2`
    );
    expect(await argentCloudVersion()).toBeNull();
  });

  it("reads the version a newer CLI prints", async () => {
    await stub(pathDir, "argent-cloud", `echo "argent-cloud 1.0.9"`);
    expect(await argentCloudVersion()).toBe("1.0.9");
  });

  it("reads the version again a minute later, so an in-place upgrade shows up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await stub(pathDir, "argent-cloud", `echo "argent-cloud 1.0.9"`);
      expect(await argentCloudVersion()).toBe("1.0.9");
      await stub(pathDir, "argent-cloud", `echo "argent-cloud 1.1.0"`);
      expect(await argentCloudVersion()).toBe("1.0.9");
      vi.advanceTimersByTime(60_000);
      expect(await argentCloudVersion()).toBe("1.1.0");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Argent Cloud CLI version", () => {
  it("parses `<name> x.y.z` and nothing else", () => {
    expect(parseArgentCloudVersion("argent-cloud 1.1.0\n")).toBe("1.1.0");
    expect(parseArgentCloudVersion("sim-remote 1.2.0-rc.1")).toBe("1.2.0-rc.1");
    expect(parseArgentCloudVersion("Usage: sim-remote [OPTIONS] <COMMAND>")).toBeNull();
    expect(parseArgentCloudVersion("argent-runner 2.0.0")).toBeNull();
    expect(parseArgentCloudVersion('{"devices":{"iOS-26-1":[]}}')).toBeNull();
  });

  it("flags only versions below the minimum", () => {
    expect(isArgentCloudOutdated("1.2.0")).toBe(true);
    expect(isArgentCloudOutdated("1.3.0")).toBe(false);
    expect(isArgentCloudOutdated("1.3.0-rc.1")).toBe(false);
    expect(isArgentCloudOutdated("2.0.0")).toBe(false);
  });

  it("flags only versions without the Android lease verbs as too old for Android", () => {
    expect(isArgentCloudTooOldForAndroid("1.2.0")).toBe(true);
    expect(isArgentCloudTooOldForAndroid("1.3.0")).toBe(false);
    expect(isArgentCloudTooOldForAndroid("1.3.0-rc.1")).toBe(false);
    expect(isArgentCloudTooOldForAndroid("2.0.0")).toBe(false);
  });
});
