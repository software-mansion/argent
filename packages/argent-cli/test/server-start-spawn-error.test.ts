import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const spawn = vi.fn();

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn,
}));

// Server state paths are resolved from the home directory at import time.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "argent-server-start-spawn-"));
afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
let server: typeof import("../src/server.js").server;
beforeAll(async () => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("ARGENT_HOME_DIR", "");
  try {
    ({ server } = await import("../src/server.js"));
  } finally {
    vi.unstubAllEnvs();
  }
});

const paths = {
  bundlePath: path.join(home, "tool-server.cjs"),
  simulatorServerDir: path.join(home, "bin"),
  nativeDevtoolsDir: path.join(home, "dylibs"),
};

afterEach(() => {
  vi.restoreAllMocks();
  spawn.mockReset();
});

describe("argent server start spawn failure", () => {
  it("reports a synchronous spawn error without registering signals or writing state", async () => {
    const error = Object.assign(new Error("spawn ELOOP"), {
      code: "ELOOP",
      syscall: "spawn",
      errno: -40,
    });
    spawn.mockImplementation(() => {
      throw error;
    });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const on = vi.spyOn(process, "on");
    const onInt = process.listeners("SIGINT");
    const onTerm = process.listeners("SIGTERM");

    await expect(
      server(["start", "--no-auth", "--port", "39871"], { paths })
    ).resolves.toBeUndefined();

    expect(spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, [paths.bundlePath, "start"], {
      stdio: "inherit",
      env: expect.objectContaining({ ARGENT_PORT: "39871" }),
    });
    expect(stderr.mock.calls).toEqual([
      ["argent server start: failed to spawn tool-server: spawn ELOOP"],
    ]);
    expect(stdout).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(on.mock.calls.filter(([signal]) => signal === "SIGINT" || signal === "SIGTERM")).toEqual(
      []
    );
    expect(process.listeners("SIGINT")).toEqual(onInt);
    expect(process.listeners("SIGTERM")).toEqual(onTerm);
    expect(fs.readdirSync(path.join(home, ".argent"))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("argent server start in a shared Argent home", () => {
  it("refuses with one line and spawns nothing", async () => {
    const argentHome = path.join(home, ".argent");
    fs.mkdirSync(argentHome, { recursive: true });
    fs.chmodSync(argentHome, 0o777);
    fs.symlinkSync(path.join(home, "elsewhere"), path.join(argentHome, "secrets.env"));
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    try {
      await expect(server(["start", "--port", "39872"], { paths })).rejects.toThrow("exit 1");
    } finally {
      fs.chmodSync(argentHome, 0o700);
      fs.rmSync(path.join(argentHome, "secrets.env"));
    }

    expect(spawn).not.toHaveBeenCalled();
    expect(stderr.mock.calls).toEqual([
      [
        expect.stringMatching(
          /^argent server start: The Argent home .* is writable by other users/
        ),
      ],
    ]);
  });
});
