/**
 * The Argent Cloud client's lease verbs, run against a fake `argent-cloud`
 * that records how it was called and answers as the client does: JSON on
 * stdout, `error: <message>` on stderr with exit 1, exit 2 for a command line
 * it does not know. The suite's `argentCloudBin` stub names `sim-remote`,
 * found here on PATH.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquire,
  androidConfigs,
  cloudAndroidSession,
  fold,
  heldAndroidLeases,
  installTakesUrl,
  installUrl,
  release,
  reverseStart,
  sessionAllowsAndroid,
} from "../src/utils/cloud-android/cli";
import {
  ArgentCloudUnavailableError,
  argentCloudBin,
  forgetArgentCloudBin,
} from "../src/utils/argent-cloud-bin";

const CONFIG = { baseUrl: "https://cloud.example.com", apiKey: "secret-key" };

let dir: string;
let log: string;
let loggedIn: string;

/** The fake client: logs its arguments and session env, then answers per command. */
const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const [, , ...args] = process.argv;
const env = process.env;
fs.appendFileSync(env.FAKE_LOG, JSON.stringify({
  args, session: env.ARGENT_CLOUD_SESSION,
  url: env.ARGENT_CLOUD_URL ?? null, key: env.ARGENT_CLOUD_API_KEY ?? null,
}) + "\\n");
const fail = (code, msg) => { process.stderr.write(msg + "\\n"); process.exit(code); };
if (env.FAKE_OUTDATED) fail(2, "error: unexpected argument '--platform' found");
if (args[0] === "login") { fs.writeFileSync(env.FAKE_LOGGED_IN, "1"); process.exit(0); }
if (!fs.existsSync(env.FAKE_LOGGED_IN)) fail(1, "error: not logged in\\n  hint: Run: argent-cloud login");
const lease = { lease_id: "l1", platform: "android", instance_id: "h1/emu-1", stream_only: false,
  created_at_ms: 1, adb_serial: "127.0.0.1:15555", held_here: true,
  ...(env.FAKE_LEASE_CONFIG ? { config: JSON.parse(env.FAKE_LEASE_CONFIG) } : {}) };
const ios = { lease_id: "l0", platform: "ios", machine_id: "m1", created_at_ms: 1, held_here: true };
if (args[0] === "acquire") {
  if (env.FAKE_REJECT_CONFIG_FLAGS) {
    const bad = args.find((a) => ["--device", "--api-level", "--screen", "--density"].includes(a));
    if (bad) fail(2, "error: unexpected argument '" + bad + "' found");
  }
  console.log(JSON.stringify(lease));
  process.exit(0);
}
if (args[0] === "configs") {
  if (env.FAKE_CONFIGS_OUTDATED) fail(2, "error: unrecognized subcommand 'configs'");
  if (env.FAKE_CONFIGS_ERROR) fail(1, "error: " + env.FAKE_CONFIGS_ERROR);
  console.log(env.FAKE_CONFIGS ?? JSON.stringify({
    default_device: "pixel_7",
    default_api_level: 35,
    custom_screen_supported: true,
    presets: [{ id: "pixel_7", label: "Pixel 7", form_factor: "phone", width: 1080, height: 2400, density: 420, api_levels: [35] }],
  }));
  process.exit(0);
}
if (args[0] === "install" && args[1] === "--help") {
  console.log("Usage: argent-cloud install [OPTIONS] <TARGET> [APP]" + (env.FAKE_INSTALL_NO_URL ? "" : "\\n      --sha256 <HEX>"));
  process.exit(0);
}
if (args[0] === "install") {
  if (env.FAKE_INSTALL_STDOUT) process.stdout.write(env.FAKE_INSTALL_STDOUT + "\\n");
  if (env.FAKE_INSTALL_ERROR) fail(1, "error: " + env.FAKE_INSTALL_ERROR);
  if (env.FAKE_INSTALL_WARNING) process.stderr.write("warning: " + env.FAKE_INSTALL_WARNING + "\\n");
  console.log("Success");
  process.exit(0);
}
if (args[0] === "fold") {
  if (env.FAKE_FOLD_ERROR) fail(1, "error: " + env.FAKE_FOLD_ERROR);
  const angle = args[2] === "closed" ? 0 : args[2] === "half-open" ? 90 : args[2] === "open" ? 180 : Number(args[2]);
  console.log(JSON.stringify({ hinge_angle: angle, ...(args[2] === "half-open" ? { posture: "half-open" } : {}) }));
  process.exit(0);
}
if (args[0] === "reverse" && env.FAKE_REVERSE_ERROR) fail(1, "error: " + env.FAKE_REVERSE_ERROR);
if (args[0] === "reverse") process.exit(0);
if (args[0] === "status") { console.log(JSON.stringify({ router_url: "x", platforms: env.FAKE_PLATFORMS ? JSON.parse(env.FAKE_PLATFORMS) : undefined, leases: [ios, lease] })); process.exit(0); }
if (args[0] === "release" && args[2] !== "l1") fail(1, "error: this login holds no lease named \`" + args[2] + "\`; \`argent-cloud status\` lists them");
if (args[0] === "release") { console.log(JSON.stringify({ released: [lease] })); process.exit(0); }
fail(1, "error: unexpected");
`;

function calls(): Array<{
  args: string[];
  session: string;
  url: string | null;
  key: string | null;
}> {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-cloud-cli-"));
  const bin = path.join(dir, "sim-remote");
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  log = path.join(dir, "log");
  loggedIn = path.join(dir, "logged-in");
  process.env.FAKE_LOG = log;
  process.env.FAKE_LOGGED_IN = loggedIn;
  process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
});

afterEach(() => {
  delete process.env.FAKE_LOG;
  delete process.env.FAKE_LOGGED_IN;
  delete process.env.FAKE_OUTDATED;
  delete process.env.FAKE_REJECT_CONFIG_FLAGS;
  delete process.env.FAKE_LEASE_CONFIG;
  delete process.env.FAKE_CONFIGS;
  delete process.env.FAKE_CONFIGS_OUTDATED;
  delete process.env.FAKE_CONFIGS_ERROR;
  delete process.env.FAKE_FOLD_ERROR;
  delete process.env.FAKE_INSTALL_NO_URL;
  delete process.env.FAKE_INSTALL_STDOUT;
  delete process.env.FAKE_INSTALL_ERROR;
  delete process.env.FAKE_INSTALL_WARNING;
  process.env.PATH = process.env.PATH!.split(path.delimiter).slice(1).join(path.delimiter);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the Argent Cloud client's lease verbs", () => {
  it("discovers Android from the selected login without logging in or acquiring", async () => {
    const config = { session: "team" };
    await expect(
      acquire(config, { adbKeyPath: "/k", timeoutSecs: 0, timeoutMs: 1000 })
    ).rejects.toMatchObject({ kind: "not_logged_in" });
    fs.writeFileSync(loggedIn, "1");
    expect(await sessionAllowsAndroid(config, 2000)).toBe(false);
    try {
      process.env.FAKE_PLATFORMS = '["android"]';
      expect(await sessionAllowsAndroid(config, 2000)).toBe(true);
      process.env.FAKE_PLATFORMS = '["ios"]';
      expect(await sessionAllowsAndroid(config, 2000)).toBe(false);
    } finally {
      delete process.env.FAKE_PLATFORMS;
    }
    expect(calls().map((c) => c.args[0])).toEqual(["acquire", "status", "status", "status"]);
    expect(calls().every((c) => c.session === "team")).toBe(true);
  });

  it("logs the session in with the credential, then acquires without adb connect", async () => {
    const lease = await acquire(CONFIG, {
      adbKeyPath: "/k/adbkey.pub",
      timeoutSecs: 90,
      timeoutMs: 10_000,
    });

    expect(lease).toMatchObject({ lease_id: "l1", adb_serial: "127.0.0.1:15555" });
    const [first, login, again] = calls();
    expect(first!.args).toEqual([
      "acquire",
      "--platform",
      "android",
      "--timeout",
      "90",
      "--adb-key",
      "/k/adbkey.pub",
      "--no-adb",
      "--json",
    ]);
    // The key goes to `login` alone, in the client's own variables.
    expect(first!.key).toBeNull();
    expect(login).toMatchObject({
      args: ["login"],
      url: CONFIG.baseUrl,
      key: CONFIG.apiKey,
    });
    expect(again!.args).toEqual(first!.args);
    expect(new Set(calls().map((c) => c.session))).toEqual(new Set([cloudAndroidSession(CONFIG)]));
  });

  it("does not spawn the client if the acquire was cancelled before launch", async () => {
    const reason = new Error("boot cancelled");
    await expect(
      acquire(CONFIG, {
        adbKeyPath: "/k",
        timeoutSecs: 0,
        timeoutMs: 10_000,
        signal: AbortSignal.abort(reason),
      })
    ).rejects.toBe(reason);
    expect(calls()).toEqual([]);
  });

  it("asks once without waiting for a zero timeout", async () => {
    fs.writeFileSync(loggedIn, "1");
    await acquire(CONFIG, { adbKeyPath: "/k", timeoutSecs: 0, timeoutMs: 10_000 });
    expect(calls()[0]!.args).toContain("--no-wait");
    expect(calls()[0]!.args).not.toContain("--timeout");
  });

  it("names a session per credential that fits the daemon's rules", () => {
    const session = cloudAndroidSession(CONFIG);
    expect(session).toMatch(/^[a-z0-9][a-z0-9._-]{0,31}$/);
    expect(cloudAndroidSession({ ...CONFIG, apiKey: "other" })).not.toBe(session);
  });

  it("lists only the Android leases this login holds, and none for a session nobody logged in to", async () => {
    expect(await heldAndroidLeases(CONFIG)).toBeNull();
    expect(calls().map((c) => c.args[0])).toEqual(["status"]);

    fs.writeFileSync(loggedIn, "1");
    expect((await heldAndroidLeases(CONFIG))!.map((l) => l.lease_id)).toEqual(["l1"]);
  });

  it("takes a lease the daemon no longer holds as released", async () => {
    fs.writeFileSync(loggedIn, "1");
    await release(CONFIG, "l1");
    await release(CONFIG, "gone");
    expect(calls().map((c) => c.args)).toEqual([
      ["release", "--lease", "l1", "--json"],
      ["release", "--lease", "gone", "--json"],
    ]);
  });

  it("says an older client has no Android lease verbs", async () => {
    process.env.FAKE_OUTDATED = "1";
    await expect(
      acquire(CONFIG, { adbKeyPath: "/k", timeoutSecs: 0, timeoutMs: 10_000 })
    ).rejects.toMatchObject({ kind: "outdated", message: expect.stringContaining("--platform") });
  });

  it("names the rejected config flag when an older client accepts Android leases but not config options", async () => {
    fs.writeFileSync(loggedIn, "1");
    process.env.FAKE_REJECT_CONFIG_FLAGS = "1";
    const err = await acquire(CONFIG, {
      adbKeyPath: "/k",
      timeoutSecs: 0,
      timeoutMs: 10_000,
      androidConfig: { device: "pixel_7" },
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "outdated" });
    expect((err as Error).message).toContain("does not support an option passed to `acquire`");
    expect((err as Error).message).toContain("--device");
    expect((err as Error).message).not.toContain("does not support `acquire`");
  });

  it("reports why there is no client to run, and runs nothing", async () => {
    const message =
      "There is no Argent Cloud client for Windows. To use Argent Cloud, install and run Argent inside WSL.";
    vi.mocked(argentCloudBin).mockRejectedValueOnce(new ArgentCloudUnavailableError(message));
    await expect(
      acquire(CONFIG, { adbKeyPath: "/k", timeoutSecs: 0, timeoutMs: 10_000 })
    ).rejects.toMatchObject({ kind: "missing", message });
    expect(calls()).toEqual([]);
  });

  it("forwards device, api-level, screen, and density flags on acquire and preserves returned config", async () => {
    fs.writeFileSync(loggedIn, "1");
    const resolved = {
      device: "pixel_tablet",
      label: "Pixel Tablet",
      form_factor: "tablet",
      api_level: 34,
      width: 1200,
      height: 1920,
      density: 320,
      custom_screen: true,
    };
    process.env.FAKE_LEASE_CONFIG = JSON.stringify(resolved);

    const lease = await acquire(CONFIG, {
      adbKeyPath: "/k/adbkey.pub",
      timeoutSecs: 60,
      timeoutMs: 10_000,
      androidConfig: {
        device: "pixel_tablet",
        api_level: 34,
        screen: { width: 1200, height: 1920, density: 320 },
      },
    });

    expect(lease.config).toEqual(resolved);
    expect(calls()[0]!.args).toEqual([
      "acquire",
      "--platform",
      "android",
      "--timeout",
      "60",
      "--adb-key",
      "/k/adbkey.pub",
      "--no-adb",
      "--device",
      "pixel_tablet",
      "--api-level",
      "34",
      "--screen",
      "1200x1920",
      "--density",
      "320",
      "--json",
    ]);
  });

  it("reads Android configs from the CLI and falls back to null on older clients", async () => {
    fs.writeFileSync(loggedIn, "1");
    const catalog = await androidConfigs(CONFIG, { timeoutMs: 5_000 });
    expect(catalog).toEqual({
      default_device: "pixel_7",
      default_api_level: 35,
      custom_screen_supported: true,
      presets: [
        {
          id: "pixel_7",
          label: "Pixel 7",
          form_factor: "phone",
          width: 1080,
          height: 2400,
          density: 420,
          api_levels: [35],
        },
      ],
    });
    expect(calls()[0]!.args).toEqual(["configs", "--platform", "android", "--json"]);

    process.env.FAKE_CONFIGS = JSON.stringify({
      default_device: "pixel_7",
      default_api_level: 35,
      presets: [
        {
          id: "pixel_7",
          label: "Pixel 7",
          form_factor: "phone",
          width: 1080,
          height: 2400,
          density: 420,
          api_levels: [34, 35, 36],
          has_snapshot: true,
          snapshot_api_levels: [35],
        },
      ],
    });
    expect(await androidConfigs(CONFIG, { timeoutMs: 5_000 })).toEqual({
      default_device: "pixel_7",
      default_api_level: 35,
      presets: [
        {
          id: "pixel_7",
          label: "Pixel 7",
          form_factor: "phone",
          width: 1080,
          height: 2400,
          density: 420,
          api_levels: [34, 35, 36],
          has_snapshot: true,
          snapshot_api_levels: [35],
        },
      ],
    });

    process.env.FAKE_CONFIGS = JSON.stringify({
      default_device: "pixel_7",
      default_api_level: 35,
      presets: [
        {
          id: "pixel_7",
          label: "Pixel 7",
          form_factor: "phone",
          width: 1080,
          height: 2400,
          density: 420,
          api_levels: [35],
          snapshot_api_levels: ["bad"],
        },
      ],
    });
    expect(await androidConfigs(CONFIG, { timeoutMs: 5_000 })).toBeNull();
    delete process.env.FAKE_CONFIGS;

    process.env.FAKE_CONFIGS_OUTDATED = "1";
    expect(await androidConfigs(CONFIG, { timeoutMs: 5_000 })).toBeNull();
    delete process.env.FAKE_CONFIGS_OUTDATED;

    // Forward compatibility: unknown form_factor is kept, and one bad preset does not hide valid ones.
    process.env.FAKE_CONFIGS = JSON.stringify({
      default_device: "pixel_7",
      default_api_level: 35,
      presets: [
        {
          id: "car_display",
          label: "Automotive",
          form_factor: "automotive",
          width: 1920,
          height: 1080,
          density: 240,
          api_levels: [35],
        },
        {
          id: "broken_preset",
          label: "Broken",
          form_factor: "phone",
          width: 0,
          height: 0,
          density: 0,
          api_levels: [],
        },
      ],
    });
    expect(await androidConfigs(CONFIG, { timeoutMs: 5_000 })).toEqual({
      default_device: "pixel_7",
      default_api_level: 35,
      presets: [
        {
          id: "car_display",
          label: "Automotive",
          form_factor: "automotive",
          width: 1920,
          height: 1080,
          density: 240,
          api_levels: [35],
        },
      ],
    });
    delete process.env.FAKE_CONFIGS;

    // Transient CLI/network failure throws instead of looking like an outdated client.
    process.env.FAKE_CONFIGS_ERROR = "could not reach router";
    await expect(androidConfigs(CONFIG, { timeoutMs: 5_000 })).rejects.toMatchObject({
      kind: "failed",
      message: "could not reach router",
    });
  });

  it("runs `argent-cloud fold <leaseId> <target> --json` and parses the hinge angle", async () => {
    fs.writeFileSync(loggedIn, "1");
    const res = await fold(CONFIG, "l1", "half-open");
    expect(res).toEqual({ hinge_angle: 90, posture: "half-open" });
    expect(calls()[0]!.args).toEqual(["fold", "l1", "half-open", "--json"]);

    process.env.FAKE_FOLD_ERROR = "emulator is not foldable";
    await expect(fold(CONFIG, "l1", "closed")).rejects.toMatchObject({
      kind: "failed",
      message: "emulator is not foldable",
    });

    // Older 1.6.x client that only knows iOS simulator UDIDs on `fold` rejects an Android lease ID.
    process.env.FAKE_FOLD_ERROR = "you no longer hold a machine";
    await expect(fold(CONFIG, "l1", "open")).rejects.toMatchObject({
      kind: "failed",
      message: "you no longer hold a machine",
    });
  });

  it("opens a reverse tunnel by lease id, and takes one that is open already as success", async () => {
    fs.writeFileSync(loggedIn, "1");
    await reverseStart(CONFIG, "l1", 8081);
    expect(calls()[0]!.args).toEqual(["reverse", "start", "l1", "8081"]);

    process.env.FAKE_REVERSE_ERROR = "tunnel already active for port 8081";
    await reverseStart(CONFIG, "l1", 8081);
    process.env.FAKE_REVERSE_ERROR = "this instance's host does not have reverse tunnels yet";
    await expect(reverseStart(CONFIG, "l1", 8081)).rejects.toMatchObject({ kind: "failed" });
    delete process.env.FAKE_REVERSE_ERROR;
  });

  it("installs from a URL by lease id and returns a refusal with the package manager's output and the hint", async () => {
    fs.writeFileSync(loggedIn, "1");
    const url = "https://ci.example/app.apk?sig=s3cret";
    expect(await installUrl(CONFIG, "l1", url, { sha256: "ab".repeat(32) })).toEqual({
      installed: true,
      output: "Success",
      warnings: [],
    });
    process.env.FAKE_INSTALL_WARNING = "the app runs through translation";
    expect(await installUrl(CONFIG, "l1", url)).toEqual({
      installed: true,
      output: "Success",
      warnings: ["the app runs through translation"],
    });
    delete process.env.FAKE_INSTALL_WARNING;
    expect(calls()[0]!.args).toEqual([
      "install",
      "l1",
      url,
      "--allow-downgrade",
      "--grant-permissions",
      "--sha256",
      "ab".repeat(32),
    ]);

    process.env.FAKE_INSTALL_STDOUT = "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: com.x]";
    process.env.FAKE_INSTALL_ERROR =
      "the package manager refused the app\n  hint: uninstall it first";
    const refused = await installUrl(CONFIG, "l1", url);
    expect(refused).toEqual({
      installed: false,
      output: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: com.x]",
      message: "the package manager refused the app",
      hint: "uninstall it first",
    });
    expect(JSON.stringify(refused)).not.toContain("s3cret");
  });

  it("does not take a URL install that never ran for a refusal", async () => {
    await expect(
      installUrl({ session: "team" }, "l1", "https://ci.example/a.apk")
    ).rejects.toMatchObject({ kind: "not_logged_in" });
  });

  it("tells a client whose `install` takes a URL from one that does not", async () => {
    fs.writeFileSync(loggedIn, "1");
    expect(await installTakesUrl(CONFIG)).toBe(true);
    process.env.FAKE_INSTALL_NO_URL = "1";
    expect(await installTakesUrl(CONFIG)).toBe(false);
    delete process.env.FAKE_INSTALL_NO_URL;
    // A client with no `install` at all.
    process.env.FAKE_OUTDATED = "1";
    expect(await installTakesUrl(CONFIG)).toBe(false);
  });

  it("resolves the client again after a spawn finds no binary, as the iOS path does", async () => {
    vi.mocked(argentCloudBin).mockResolvedValueOnce(path.join(dir, "gone", "argent-cloud"));
    const forget = vi.mocked(forgetArgentCloudBin);
    forget.mockClear();
    await expect(
      acquire(CONFIG, { adbKeyPath: "/k", timeoutSecs: 0, timeoutMs: 10_000 })
    ).rejects.toMatchObject({ kind: "missing" });
    expect(forget).toHaveBeenCalled();
  });
});
