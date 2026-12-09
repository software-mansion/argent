import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// What the `argent-cloud` package answers: its platform binary, or the error it
// throws on a platform without one.
const bundled = vi.hoisted(() => ({ binaryPath: vi.fn<() => string>() }));
vi.mock("argent-cloud", () => bundled);

import { cloud, replaceProcess } from "../src/cloud.js";

class ExitError extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

let dir: string;
let saved: { path?: string; bin?: string; shimBin?: string };
type Execve = (file: string, args: string[], env: NodeJS.ProcessEnv) => never;
const proc = process as { execve?: Execve };
const realExecve = proc.execve;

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
    saved = {
      path: process.env.PATH,
      bin: process.env.ARGENT_DEV_CLOUD_BIN,
      shimBin: process.env.ARGENT_CLOUD_BIN,
    };
    delete process.env.ARGENT_DEV_CLOUD_BIN;
    delete process.env.ARGENT_CLOUD_BIN;
    // Never replace the test worker: the spawn path runs unless a test sets one.
    proc.execve = undefined;
    bundled.binaryPath.mockReset();
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.env.PATH = saved.path;
    if (saved.bin === undefined) delete process.env.ARGENT_DEV_CLOUD_BIN;
    else process.env.ARGENT_DEV_CLOUD_BIN = saved.bin;
    if (saved.shimBin === undefined) delete process.env.ARGENT_CLOUD_BIN;
    else process.env.ARGENT_CLOUD_BIN = saved.shimBin;
    proc.execve = realExecve;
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

  it("runs ARGENT_DEV_CLOUD_BIN instead of the bundled binary", async () => {
    bundled.binaryPath.mockReturnValue(fakeClient(path.join(dir, "pkg", "argent-cloud"), 0));
    const dev = fakeClient(path.join(dir, "dev", "argent-cloud"), 0);
    process.env.ARGENT_DEV_CLOUD_BIN = dev;

    await cloud(["--version"]);

    expect(ran()).toEqual([dev, "--version"]);
    expect(process.exitCode).toBe(0);
  });

  it("ignores ARGENT_CLOUD_BIN, which the client's shims export", async () => {
    const bin = fakeClient(path.join(dir, "pkg", "bin", "argent-cloud"), 0);
    bundled.binaryPath.mockReturnValue(bin);
    process.env.ARGENT_CLOUD_BIN = fakeClient(path.join(dir, "standalone", "argent-cloud"), 0);

    await cloud(["--version"]);

    expect(ran()).toEqual([bin, "--version"]);
  });

  it("replaces itself with the client through execve where Node has it", async () => {
    const bin = fakeClient(path.join(dir, "pkg", "bin", "argent-cloud"), 0);
    bundled.binaryPath.mockReturnValue(bin);
    // A real execve never returns; this one throws, which the spawn path covers.
    const execve = vi.fn<Execve>(() => {
      throw new Error("ENOEXEC");
    });
    proc.execve = execve;

    await cloud(["login"]);

    expect(execve).toHaveBeenCalledWith(
      bin,
      [bin, "login"],
      expect.objectContaining({ ARGENT_CLOUD_COMMAND_NAME: "argent cloud" })
    );
    expect(ran()).toEqual([bin, "login"]);
  });

  it("does not try execve on a file that cannot run, since a failed execve aborts Node", () => {
    const execve = vi.fn<Execve>();
    proc.execve = execve;
    const notExecutable = path.join(dir, "argent-cloud");
    fs.writeFileSync(notExecutable, "#!/bin/sh\n", { mode: 0o644 });
    // Executable, but neither a script nor a binary: execve fails with ENOEXEC.
    const notRunnable = path.join(dir, "argent-cloud-garbage");
    fs.writeFileSync(notRunnable, "garbage\n", { mode: 0o755 });

    replaceProcess(notExecutable, ["status"], {});
    replaceProcess(notRunnable, ["status"], {});

    expect(execve).not.toHaveBeenCalled();
  });

  it("prints why there is no client and exits 1, running nothing", async () => {
    bundled.binaryPath.mockImplementation(() => {
      throw Object.assign(new Error("argent-cloud is not installed"), {
        name: "ArgentCloudBinaryError",
        code: "BINARY_NOT_INSTALLED",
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

    expect(errors).toHaveBeenCalledWith(
      expect.stringMatching(
        /^argent cloud: The Argent Cloud client is not installed: .*Reinstall Argent/
      )
    );
    expect(ran()).toBeNull();
  });
});
