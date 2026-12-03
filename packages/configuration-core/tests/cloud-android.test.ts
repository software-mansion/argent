/**
 * Every tool-server of one OS account must find the same Argent Cloud Android
 * lease markers, whatever environment its client passed on, and no other
 * account may plant or read them.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  __setCloudAndroidMarkersDirForTesting,
  cloudAndroidLeaseHolders,
  cloudAndroidMarkerFile,
  cloudAndroidMarkersDir,
  prepareCloudAndroidMarkersDir,
  readCloudAndroidMarkers,
  trustedCloudAndroidMarkersDir,
  UnsafeCloudAndroidMarkersError,
} from "../src/index.js";

const ENV = ["TMPDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "ARGENT_HOME_DIR"] as const;
const posix = process.platform !== "win32";

describe("cloudAndroidMarkersDir", () => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  });
  afterEach(() => {
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it("is the account's own directory, whatever the environment says", () => {
    const expected = path.join(os.userInfo().homedir, ".argent", "cloud-android-leases");
    expect(cloudAndroidMarkersDir()).toBe(expected);

    // What an MCP host's stripped environment, a sandbox and an override look like.
    for (const name of ENV) delete process.env[name];
    expect(cloudAndroidMarkersDir()).toBe(expected);
    process.env.TMPDIR = "/private/elsewhere";
    process.env.HOME = "/somewhere/else";
    process.env.USERPROFILE = "C:\\somewhere\\else";
    process.env.ARGENT_HOME_DIR = "/another/argent/home";
    expect(cloudAndroidMarkersDir()).toBe(expected);
  });
});

describe.runIf(posix)("the markers directory's privacy", () => {
  let root: string;
  let dir: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "argent-markers-privacy-"));
    dir = path.join(root, ".argent", "cloud-android-leases");
    __setCloudAndroidMarkersDirForTesting(dir);
  });
  afterEach(() => {
    __setCloudAndroidMarkersDirForTesting(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is created readable and writable by this account alone", () => {
    expect(prepareCloudAndroidMarkersDir()).toBe(dir);

    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(trustedCloudAndroidMarkersDir()).toBe(dir);
  });

  it("is refused when other accounts can read or write it", () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o777);

    expect(() => prepareCloudAndroidMarkersDir()).toThrow(UnsafeCloudAndroidMarkersError);
    expect(trustedCloudAndroidMarkersDir()).toBeNull();
  });

  it("is refused when its parent is writable by other accounts", () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(dir), 0o777);

    expect(() => prepareCloudAndroidMarkersDir()).toThrow(/parent/);
  });

  it("is refused when it is a symlink", () => {
    const real = path.join(root, "real");
    fs.mkdirSync(real, { mode: 0o700 });
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.symlinkSync(real, dir);

    expect(() => prepareCloudAndroidMarkersDir()).toThrow(/not a directory/);
  });

  it("is ignored by readers while it is not private", () => {
    prepareCloudAndroidMarkersDir();
    fs.writeFileSync(
      cloudAndroidMarkerFile("127.0.0.1:10001"),
      JSON.stringify({ serial: "127.0.0.1:10001", pid: process.pid, lease: "l" })
    );
    expect(readCloudAndroidMarkers()).toHaveLength(1);
    expect(cloudAndroidLeaseHolders().has(process.pid)).toBe(true);

    fs.chmodSync(dir, 0o777);
    expect(readCloudAndroidMarkers()).toEqual([]);
    expect(cloudAndroidLeaseHolders().size).toBe(0);
  });
});
