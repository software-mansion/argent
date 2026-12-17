import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the `argent-cloud` package answers.
const bundled = vi.hoisted(() => ({ binaryPath: vi.fn<() => string>() }));
vi.mock("argent-cloud", () => bundled);

import { argentCloudChecks, daemonSocket, probeArgentCloud } from "../src/doctor-cloud.js";

describe.skipIf(process.platform === "win32")("argent doctor: Argent Cloud", () => {
  let dir: string;
  let saved: { home?: string; bin?: string };
  let server: net.Server | null;

  /** A client that prints its version and answers `status` with `status`'s script. */
  function fakeClient(file: string, status: string): string {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `#!/bin/sh\ncase "$1" in\n  --version) echo "argent-cloud 1.5.3";;\n  status) touch "${dir}/status-ran"; ${status};;\nesac\n`,
      { mode: 0o755 }
    );
    return file;
  }

  async function listen(): Promise<void> {
    server = net.createServer((c) => c.end());
    await new Promise<void>((resolve) =>
      server!.listen(path.join(dir, "home", ".sim-remote-daemon.sock"), resolve)
    );
  }

  beforeEach(() => {
    // A short path: a Unix socket path has a length limit.
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adc-")));
    fs.mkdirSync(path.join(dir, "home"));
    saved = { home: process.env.HOME, bin: process.env.ARGENT_DEV_CLOUD_BIN };
    process.env.HOME = path.join(dir, "home");
    delete process.env.ARGENT_DEV_CLOUD_BIN;
    server = null;
    bundled.binaryPath.mockReset();
  });

  afterEach(async () => {
    if (server) await new Promise((resolve) => server!.close(resolve));
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    if (saved.bin === undefined) delete process.env.ARGENT_DEV_CLOUD_BIN;
    else process.env.ARGENT_DEV_CLOUD_BIN = saved.bin;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reports the bundled client and its version, and asks a running daemon for the login", async () => {
    const bin = fakeClient(path.join(dir, "pkg", "bin", "argent-cloud"), "echo '{}'");
    bundled.binaryPath.mockReturnValue(bin);
    await listen();

    const checks = argentCloudChecks(await probeArgentCloud());

    expect(checks).toEqual([
      {
        status: "ok",
        label: "Argent Cloud client v1.5.3, bundled with Argent",
        detail: bin,
      },
      { status: "ok", label: "Argent Cloud: logged in" },
    ]);
  });

  it.each([
    [3, "After browser approval"],
    [0, "The current login is still active"],
  ] as const)("reports pending sign-in as info when status exits with %i", async (code, advice) => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(
        path.join(dir, "pkg", "argent-cloud"),
        `echo '{"pending_login":{"user_code":"ABCD-1234"}}'; exit ${code}`
      )
    );
    await listen();

    expect(argentCloudChecks(await probeArgentCloud())[1]).toEqual({
      status: "info",
      label: "Argent Cloud: sign-in pending",
      detail: expect.stringContaining(advice),
    });
  });

  it("keeps malformed status output out of the report", async () => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(path.join(dir, "pkg", "argent-cloud"), "echo 'ABCD-1234 is not JSON'")
    );
    await listen();

    const check = argentCloudChecks(await probeArgentCloud())[1];
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("invalid JSON");
    expect(check?.detail).not.toContain("ABCD-1234");
  });

  it("reports a logged-out client as info", async () => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(
        path.join(dir, "pkg", "argent-cloud"),
        "echo 'error: not logged in' >&2; echo '  hint: Run: argent-cloud login' >&2; exit 1"
      )
    );
    await listen();

    const checks = argentCloudChecks(await probeArgentCloud());

    expect(checks[1]).toEqual({
      status: "info",
      label: "Argent Cloud: not logged in",
      detail: "Run `argent cloud login` to use hosted simulators and emulators",
    });
  });

  it("reads an expired login as logged out", async () => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(
        path.join(dir, "pkg", "argent-cloud"),
        "echo 'error: your session is no longer valid' >&2; exit 1"
      )
    );
    await listen();

    expect(argentCloudChecks(await probeArgentCloud())[1]?.label).toBe(
      "Argent Cloud: not logged in"
    );
  });

  it("starts no client daemon to read the login", async () => {
    bundled.binaryPath.mockReturnValue(fakeClient(path.join(dir, "pkg", "argent-cloud"), "exit 0"));

    const probe = await probeArgentCloud();

    expect(probe.login).toEqual({ state: "not-running" });
    expect(fs.existsSync(path.join(dir, "status-ran"))).toBe(false);
    expect(argentCloudChecks(probe)[1]?.label).toBe("Argent Cloud login: not checked");
  });

  it("asks the daemon of the client's named session", () => {
    const home = path.join(dir, "home");
    expect(daemonSocket({})).toBe(path.join(home, ".sim-remote-daemon.sock"));
    expect(daemonSocket({ SIM_REMOTE_SESSION: "b" })).toBe(
      path.join(home, ".sim-remote-daemon-b.sock")
    );
    expect(daemonSocket({ ARGENT_CLOUD_SESSION: "a", SIM_REMOTE_SESSION: "b" })).toBe(
      path.join(home, ".sim-remote-daemon-a.sock")
    );
    expect(daemonSocket({ ARGENT_CLOUD_SESSION: "" })).toBe(
      path.join(home, ".sim-remote-daemon.sock")
    );
  });

  it("names the ARGENT_DEV_CLOUD_BIN override", async () => {
    bundled.binaryPath.mockReturnValue(fakeClient(path.join(dir, "pkg", "argent-cloud"), "exit 0"));
    process.env.ARGENT_DEV_CLOUD_BIN = fakeClient(path.join(dir, "dev", "argent-cloud"), "exit 0");

    const checks = argentCloudChecks(await probeArgentCloud());

    expect(checks[0]).toEqual({
      status: "ok",
      label: "Argent Cloud client v1.5.3 from ARGENT_DEV_CLOUD_BIN",
      detail: process.env.ARGENT_DEV_CLOUD_BIN,
    });
  });

  it("gives the reason when there is no client, as info only where no client can run", async () => {
    bundled.binaryPath.mockImplementation(() => {
      throw Object.assign(new Error("argent-cloud has no build for win32-x64."), {
        name: "ArgentCloudBinaryError",
        code: "UNSUPPORTED_PLATFORM",
      });
    });
    expect(argentCloudChecks(await probeArgentCloud())).toEqual([
      {
        status: "info",
        label: "Argent Cloud client: not available on this platform",
        detail: expect.stringMatching(/^There is no Argent Cloud client for /),
      },
    ]);

    bundled.binaryPath.mockImplementation(() => {
      throw Object.assign(new Error("@swmansion/argent-cloud-darwin-arm64 is not installed."), {
        name: "ArgentCloudBinaryError",
        code: "BINARY_NOT_INSTALLED",
      });
    });
    expect(argentCloudChecks(await probeArgentCloud())).toEqual([
      {
        status: "warn",
        label: "Argent Cloud client cannot run",
        detail: expect.stringContaining("optional dependencies"),
        fix: "Reinstall Argent, with optional dependencies",
      },
    ]);
  });

  it("warns, with `argent cloud daemon stop`, when the running daemon refuses the client", async () => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(
        path.join(dir, "pkg", "argent-cloud"),
        "echo 'error: the running daemon is from a release before 1.6.0, which cannot hand its session to this client' >&2; exit 1"
      )
    );
    await listen();

    const checks = argentCloudChecks(await probeArgentCloud());

    expect(checks[1]).toMatchObject({
      status: "warn",
      label: "Argent Cloud: the running client daemon refuses this client",
      detail: expect.stringContaining("release before 1.6.0"),
      fix: expect.stringContaining("argent cloud daemon stop"),
    });
  });

  it("warns when `status` fails for another reason, in Argent's words", async () => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(
        path.join(dir, "pkg", "argent-cloud"),
        "echo 'error: Update argent-cloud: this build is not compatible with the server.' >&2; exit 1"
      )
    );
    await listen();

    expect(argentCloudChecks(await probeArgentCloud())[1]).toEqual({
      status: "warn",
      label: "Argent Cloud: the client cannot read the login",
      detail: "Update Argent (`argent update`): this build is not compatible with the server.",
      fix: "argent cloud status shows the error with the client's advice",
    });
  });

  it("does not wait long for a daemon that does not answer", async () => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(path.join(dir, "pkg", "argent-cloud"), "sleep 30")
    );
    await listen();

    const started = Date.now();
    const checks = argentCloudChecks(await probeArgentCloud());

    expect(Date.now() - started).toBeLessThan(6_000);
    expect(checks[1]).toMatchObject({
      status: "warn",
      label: "Argent Cloud: the client daemon does not answer",
      // `daemon stop` hangs on a daemon that does not answer: name the process too.
      fix: expect.stringMatching(
        /^Run argent cloud status: .*press Ctrl-C, then argent cloud daemon stop \(this ends the Argent Cloud session it holds and releases its machine\); if that does not return within 10 seconds, stop only the process that owns \S+ \(`lsof /
      ),
    });
  }, 10_000);

  it("names the process that owns the socket when it does not speak the protocol", async () => {
    bundled.binaryPath.mockReturnValue(
      fakeClient(
        path.join(dir, "pkg", "argent-cloud"),
        "echo \"error: the Argent Cloud daemon is not responding: something that does not speak this CLI's protocol owns the daemon socket (likely a daemon from an older build); stop it (\\`pkill -f '(sim-remote|argent-cloud) daemon'\\`) and retry\" >&2; exit 1"
      )
    );
    await listen();

    const check = argentCloudChecks(await probeArgentCloud())[1]!;
    expect(check).toMatchObject({
      status: "warn",
      label: "Argent Cloud: a process that is not this client's daemon owns the daemon socket",
      fix: expect.stringContaining("stop only the process that owns"),
    });
    expect(check.detail).not.toContain("pkill");
    expect(check.fix).not.toContain("argent cloud status,");
  });

  it("warns that a socket path too long for the OS keeps the daemon from starting", async () => {
    bundled.binaryPath.mockReturnValue(fakeClient(path.join(dir, "pkg", "argent-cloud"), "exit 0"));
    const savedHome = process.env.HOME;
    process.env.HOME = path.join(dir, "h".repeat(120));
    try {
      expect(argentCloudChecks(await probeArgentCloud())[1]).toMatchObject({
        status: "warn",
        label: "Argent Cloud: the client daemon cannot start, because its socket path is too long",
        fix: "Use a shorter HOME",
      });
      expect(fs.existsSync(path.join(dir, "status-ran"))).toBe(false);
    } finally {
      process.env.HOME = savedHome;
    }
  });

  it("warns about a session name the client refuses, without asking a daemon", async () => {
    bundled.binaryPath.mockReturnValue(fakeClient(path.join(dir, "pkg", "argent-cloud"), "exit 0"));
    const saved = process.env.ARGENT_CLOUD_SESSION;
    process.env.ARGENT_CLOUD_SESSION = "My Session";
    try {
      const checks = argentCloudChecks(await probeArgentCloud());
      expect(checks[1]).toMatchObject({
        status: "warn",
        label: "Argent Cloud: ARGENT_CLOUD_SESSION is not a session name the client accepts",
      });
      expect(fs.existsSync(path.join(dir, "status-ran"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.ARGENT_CLOUD_SESSION;
      else process.env.ARGENT_CLOUD_SESSION = saved;
    }
  });
});
