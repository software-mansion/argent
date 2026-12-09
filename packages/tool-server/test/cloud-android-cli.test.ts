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
  cloudAndroidSession,
  heldAndroidLeases,
  release,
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
  created_at_ms: 1, adb_serial: "127.0.0.1:15555", held_here: true };
const ios = { lease_id: "l0", platform: "ios", machine_id: "m1", created_at_ms: 1, held_here: true };
if (args[0] === "acquire") { console.log(JSON.stringify(lease)); process.exit(0); }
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
    ).rejects.toMatchObject({ kind: "outdated" });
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
