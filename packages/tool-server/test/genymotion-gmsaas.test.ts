import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  __resetGmsaasCheckForTesting,
  adbConnect,
  checkGmsaas,
} from "../src/utils/remote-adb/genymotion/gmsaas";

const config = {
  token: "token",
  baseUrl: "http://127.0.0.1:1",
  maxRunMinutes: 120,
  maxRunError: null,
};

let dir: string;
let path: string | undefined;

/** A gmsaas that prints what gmsaas 1.16.1 prints: indented JSON, errors on stderr. */
function fakeGmsaas(script: string): void {
  const bin = join(dir, "gmsaas");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gmsaas-"));
  path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  __resetGmsaasCheckForTesting();
});

afterEach(() => {
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

describe("gmsaas", () => {
  it("reads the serial from JSON printed over several lines", async () => {
    fakeGmsaas(`cat <<'EOF'
{
    "instance": {
        "uuid": "u-1",
        "adb_serial": "localhost:50123",
        "state": "ONLINE"
    },
    "exit_code": 0,
    "exit_code_desc": "NO_ERROR"
}
EOF`);
    expect(await adbConnect(config, "u-1", AbortSignal.timeout(5_000))).toBe("localhost:50123");
  });

  it("reports the message gmsaas printed on stderr", async () => {
    fakeGmsaas(`cat >&2 <<'EOF'
{
    "error": {
        "message": "API returns unexpected code: 401.",
        "details": ""
    },
    "exit_code": 4,
    "exit_code_desc": "API_ERROR"
}
EOF
exit 4`);
    await expect(adbConnect(config, "u-1", AbortSignal.timeout(5_000))).rejects.toThrow(
      /API returns unexpected code: 401\..*gmsaas auth reset/
    );
  });

  it("refuses gmsaas without an Android SDK path before a device starts", async () => {
    fakeGmsaas(`case "$*" in
  *--version*) echo '{"name": "gmsaas", "version": "1.16.1", "exit_code": 0}' ;;
  *) echo '{"configuration": {"android-sdk-path": "", "proxy": ""}, "exit_code": 0}' ;;
esac`);
    await expect(checkGmsaas(config)).rejects.toThrow(/no Android SDK path/);
  });

  it("refuses a gmsaas older than 1.14.1", async () => {
    fakeGmsaas(`echo '{"name": "gmsaas", "version": "1.9.0", "exit_code": 0}'`);
    await expect(checkGmsaas(config)).rejects.toThrow(/gmsaas 1\.9\.0 is too old/);
  });
});
