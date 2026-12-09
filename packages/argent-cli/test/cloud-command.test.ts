import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// What the `argent-cloud` package answers: its platform binary, or the error it
// throws on a platform without one.
const bundled = vi.hoisted(() => ({ binaryPath: vi.fn<() => string>() }));
vi.mock("argent-cloud", () => bundled);

import { cloud } from "../src/cloud.js";

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

let dir: string;
let saved: { path?: string; bin?: string };

/** A fake client that records its argv[0] and arguments, then exits with `status`. */
function fakeClient(file: string, status: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$0" "$@" > "${path.join(dir, "ran")}"\nexit ${status}\n`,
    { mode: 0o755 }
  );
  return file;
}

function ran(): string[] | null {
  const file = path.join(dir, "ran");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : null;
}

describe.skipIf(process.platform === "win32")("argent cloud", () => {
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-cloud-cmd-")));
    saved = { path: process.env.PATH, bin: process.env.ARGENT_CLOUD_BIN };
    delete process.env.ARGENT_CLOUD_BIN;
    bundled.binaryPath.mockReset();
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.env.PATH = saved.path;
    if (saved.bin === undefined) delete process.env.ARGENT_CLOUD_BIN;
    else process.env.ARGENT_CLOUD_BIN = saved.bin;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("runs the bundled binary by its path with the arguments, never one on PATH, and forwards its exit code", async () => {
    const bin = fakeClient(path.join(dir, "pkg", "bin", "argent-cloud"), 3);
    bundled.binaryPath.mockReturnValue(bin);
    const onPath = path.join(dir, "path");
    fakeClient(path.join(onPath, "argent-cloud"), 0);
    fakeClient(path.join(onPath, "sim-remote"), 0);
    process.env.PATH = `${onPath}:/usr/bin:/bin`;

    await cloud(["acquire", "--platform", "ios"]);

    expect(ran()).toEqual([bin, "acquire", "--platform", "ios"]);
    expect(process.exitCode).toBe(3);
  });

  it("tells the client to print its commands as `argent cloud`", async () => {
    const bin = path.join(dir, "pkg", "bin", "argent-cloud");
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s' "$ARGENT_CLOUD_COMMAND_NAME" > "${path.join(dir, "name")}"\n`,
      { mode: 0o755 }
    );
    bundled.binaryPath.mockReturnValue(bin);

    await cloud(["status"]);

    expect(fs.readFileSync(path.join(dir, "name"), "utf8")).toBe("argent cloud");
  });

  it("runs ARGENT_CLOUD_BIN instead of the bundled binary", async () => {
    bundled.binaryPath.mockReturnValue(fakeClient(path.join(dir, "pkg", "argent-cloud"), 0));
    const dev = fakeClient(path.join(dir, "dev", "argent-cloud"), 0);
    process.env.ARGENT_CLOUD_BIN = dev;

    await cloud(["--version"]);

    expect(ran()).toEqual([dev, "--version"]);
    expect(process.exitCode).toBe(0);
  });

  it("prints why there is no client and exits 1, running nothing", async () => {
    const message = "There is no argent-cloud build for Windows. Install it inside WSL instead.";
    bundled.binaryPath.mockImplementation(() => {
      throw Object.assign(new Error(message), {
        name: "ArgentCloudBinaryError",
        code: "UNSUPPORTED_PLATFORM",
      });
    });
    const onPath = path.join(dir, "path");
    fakeClient(path.join(onPath, "argent-cloud"), 0);
    process.env.PATH = `${onPath}:/usr/bin:/bin`;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new ExitError(Number(code));
    });

    await expect(cloud(["login"])).rejects.toEqual(new ExitError(1));

    expect(errors).toHaveBeenCalledWith(`argent cloud: ${message}`);
    expect(ran()).toBeNull();
  });
});
