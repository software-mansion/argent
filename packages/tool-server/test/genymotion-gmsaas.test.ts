import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RemoteAdbCloudError } from "../src/utils/remote-adb/adapter";
import { adbConnect, checkGmsaas } from "../src/utils/remote-adb/genymotion/gmsaas";

const config = {
  token: "token",
  baseUrl: "http://127.0.0.1:1",
  maxRunMinutes: 120,
  maxRunError: null,
};

let dir: string;
let path: string | undefined;

/** A gmsaas that prints what gmsaas 1.16.1 prints: one line of JSON, errors on stderr. */
function fakeGmsaas(script: string): void {
  const bin = join(dir, "gmsaas");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gmsaas-"));
  path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
});

afterEach(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

describe("gmsaas", () => {
  it("asks the API that Argent asks, and reads the serial", async () => {
    fakeGmsaas(
      `[ "$GM_PLATFORM_BASE_URL" = "${config.baseUrl}" ] || exit 1; echo '{"instance": {"uuid": "u-1", "adb_serial": "localhost:50123", "state": "ONLINE"}, "exit_code": 0}'`
    );
    expect(await adbConnect(config, "u-1", AbortSignal.timeout(5_000))).toBe("localhost:50123");
  });

  it("reports the message gmsaas printed on stderr", async () => {
    fakeGmsaas(
      `echo '{"error": {"message": "API returns unexpected code: 401.", "details": ""}, "exit_code": 4}' >&2; exit 4`
    );
    await expect(adbConnect(config, "u-1", AbortSignal.timeout(5_000))).rejects.toThrow(
      /API returns unexpected code: 401\..*gmsaas auth reset/
    );
  });

  it.each([
    ["API returns unexpected code: 401.", "refused", /gmsaas auth reset/, /pipx/],
    ["Error: no Android SDK path set.", "dependency_missing", /pipx upgrade/, /auth reset/],
  ])("turns the error '%s' into its fix", async (issue, kind, fix, otherFix) => {
    fakeGmsaas(
      `echo '{"error": {"message": "${issue}", "details": ""}, "exit_code": 1}' >&2; exit 1`
    );
    const err = (await checkGmsaas(config).catch((e: unknown) => e)) as RemoteAdbCloudError;
    expect(err.kind).toBe(kind);
    expect(err.message).toContain(issue);
    expect(err.message).toMatch(fix);
    expect(err.message).not.toMatch(otherFix);
  });
});
