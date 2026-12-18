import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter, getEventListeners } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { pickFreePort } from "../src/utils/free-port";

vi.mock("../src/utils/free-port", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/free-port")>();
  return { ...actual, pickFreePort: vi.fn(actual.pickFreePort) };
});

const spawnMock = vi.fn();
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: (...args: unknown[]) => spawnMock(...args) };
});
const trackMock = vi.fn();
vi.mock("../src/utils/chromium-discovery", () => ({
  trackChromiumPort: (port: number) => trackMock(port),
  untrackChromiumPort: vi.fn(),
}));
const readyMock = vi.fn();
vi.mock("../src/blueprints/chromium-cdp", () => ({
  ensureCdpReachable: (port: number) => readyMock(port),
}));

import { bootElectronApp, chromiumSwitchNames } from "../src/tools/devices/boot-electron";

interface FakeChild extends EventEmitter {
  pid: number;
  stderr: EventEmitter;
  unref: () => void;
  kill: ReturnType<typeof vi.fn>;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

function makeFakeChild(): FakeChild {
  const ee = new EventEmitter() as FakeChild;
  ee.pid = 12345;
  ee.stderr = new EventEmitter();
  ee.unref = () => {};
  ee.kill = vi.fn(() => true);
  ee.exitCode = null;
  ee.signalCode = null;
  return ee;
}

const appBinary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "argent-abort-retry-")), "app");
fs.writeFileSync(appBinary, "");
afterAll(() => fs.rmSync(path.dirname(appBinary), { recursive: true, force: true }));

// Failure paths run killChildEscalating's group sweep on a stand-in pid.
vi.spyOn(process, "kill").mockImplementation(() => true);

async function listen(port: number): Promise<net.Server> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

beforeEach(() => {
  vi.mocked(pickFreePort).mockReset();
  spawnMock.mockReset();
  trackMock.mockReset();
  readyMock.mockReset();
  readyMock.mockRejectedValue(new Error("ECONNREFUSED"));
});

describe("chromiumSwitchNames", () => {
  it.each([
    ["--user-data-dir=/p", "linux", "user-data-dir"],
    ["--user-data-dir", "darwin", "user-data-dir"],
    ["-user-data-dir=/p", "linux", "user-data-dir"],
    [" \t--user-data-dir=/p\n", "linux", "user-data-dir"],
    ["---user-data-dir=/p", "linux", "-user-data-dir"],
    ["/user-data-dir=/p", "linux", undefined],
    ["--User-Data-Dir=/p", "linux", "User-Data-Dir"],
    ["/user-data-dir=C:\\p", "win32", "user-data-dir"],
    ["--User-Data-Dir=C:\\p", "win32", "user-data-dir"],
    ["http://localhost/--user-data-dir", "linux", undefined],
    ["-user-data-dir=C:\\p", "win32", "user-data-dir"],
    ["about:blank", "win32", undefined],
    ["C:\\page.html", "win32", undefined],
    ["-", "linux", undefined],
    [" - ", "darwin", undefined],
    ["/", "win32", undefined],
    ["--", "linux", ""],
  ] as const)("%j on %s -> %s", (arg, platform, expected) => {
    expect(chromiumSwitchNames([arg], platform)).toEqual([expected]);
  });

  it("reads everything after a bare -- as an argument", () => {
    expect(
      chromiumSwitchNames(["--headless=new", " -- ", "--user-data-dir=/p", "-", "--"], "linux")
    ).toEqual(["headless", "", undefined, undefined, undefined]);
  });
});

describe("bootElectronApp", () => {
  it("drops a single-dash --remote-debugging-port too", async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    await bootElectronApp({
      appPath: appBinary,
      readyTimeoutMs: 50,
      extraArgs: ["-remote-debugging-port=9", "--headless=new"],
    }).catch(() => {});
    const args: string[] = spawnMock.mock.calls[0]![1];
    expect(args).not.toContain("-remote-debugging-port=9");
    expect(args).toContain("--headless=new");
  });

  it("keeps a --remote-debugging-port that follows a bare --, where Chromium reads a URL", async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    await bootElectronApp({
      appPath: appBinary,
      readyTimeoutMs: 50,
      extraArgs: ["--", "--remote-debugging-port=9"],
    }).catch(() => {});
    expect(spawnMock.mock.calls[0]![1].slice(-2)).toEqual(["--", "--remote-debugging-port=9"]);
  });

  it("stops probing the port once the boot has failed", async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    const boot = bootElectronApp({ appPath: appBinary }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(readyMock).toHaveBeenCalled());
    child.emit("exit", 1, null);
    child.stderr.emit("end");
    await boot;
    const probes = readyMock.mock.calls.length;
    await new Promise((r) => setTimeout(r, 600));
    expect(readyMock.mock.calls.length).toBe(probes);
  });

  it("leaves no listener on the call's signal, whether the boot succeeds or fails", async () => {
    const controller = new AbortController();
    spawnMock.mockReturnValue(makeFakeChild());
    readyMock.mockResolvedValue(undefined);
    await bootElectronApp({ appPath: appBinary, signal: controller.signal });
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);

    spawnMock.mockReturnValue(makeFakeChild());
    readyMock.mockRejectedValue(new Error("ECONNREFUSED"));
    await bootElectronApp({
      appPath: appBinary,
      readyTimeoutMs: 50,
      signal: controller.signal,
    }).catch(() => {});
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  });

  it("runs onProcessGone when a child that booted exits later", async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    readyMock.mockResolvedValue(undefined);
    const gone = vi.fn();
    await bootElectronApp({ appPath: appBinary, kind: "browser", onProcessGone: gone });
    expect(gone).not.toHaveBeenCalled();
    child.emit("exit", 0, null);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("kills the child and fails when the call is aborted inside the confirm window", async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    const controller = new AbortController();
    readyMock.mockImplementation(async () => {
      setTimeout(() => controller.abort(), 20);
    });
    const err = await bootElectronApp({
      appPath: appBinary,
      signal: controller.signal,
    }).catch((e: unknown) => e);

    expect((err as Error).name).toBe("AbortError");
    expect((err as Error).message).toBe("Electron boot was cancelled.");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(trackMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a fixed port", true],
    ["a port it picked", false],
  ])("keeps %s claimed until confirm settles", async (_name, fixed) => {
    const port = await pickFreePort();
    if (!fixed) vi.mocked(pickFreePort).mockResolvedValueOnce(port);
    spawnMock.mockImplementation(() => makeFakeChild());
    readyMock.mockResolvedValue(undefined);
    let confirmed: (() => void) | undefined;
    const first = bootElectronApp({
      appPath: appBinary,
      port: fixed ? port : undefined,
      kind: "browser",
      confirm: () => new Promise<void>((resolve) => (confirmed = resolve)),
    });
    await vi.waitFor(() => expect(confirmed).toBeDefined());
    const second = await bootElectronApp({ appPath: appBinary, port, kind: "browser" }).catch(
      (e: unknown) => e
    );
    expect(getFailureSignal(second)?.error_code).toBe(FAILURE_CODES.CHROMIUM_ELECTRON_PORT_IN_USE);
    expect((second as Error).message).toMatch(
      new RegExp(`^Browser boot: another boot on port ${port} is still starting`)
    );
    confirmed!();
    await expect(first).resolves.toMatchObject({ port });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("picks again when the port it picked is claimed, and gives up after three picks", async () => {
    const port = await pickFreePort();
    spawnMock.mockImplementation(() => makeFakeChild());
    readyMock.mockResolvedValue(undefined);
    let confirmed: (() => void) | undefined;
    const fixed = bootElectronApp({
      appPath: appBinary,
      port,
      confirm: () => new Promise<void>((resolve) => (confirmed = resolve)),
    });
    await vi.waitFor(() => expect(confirmed).toBeDefined());

    vi.mocked(pickFreePort).mockResolvedValueOnce(port);
    const repicked = await bootElectronApp({ appPath: appBinary });
    expect(repicked.port).not.toBe(port);

    vi.mocked(pickFreePort).mockClear().mockResolvedValue(port);
    const gone = vi.fn();
    const err = await bootElectronApp({
      appPath: appBinary,
      kind: "browser",
      onProcessGone: gone,
    }).catch((e: unknown) => e);
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.CHROMIUM_ELECTRON_PORT_IN_USE,
      failure_stage: "browser_port_in_use",
    });
    expect((err as Error).message).toBe(
      "Browser boot: every free port picked was held by another boot still starting or stopping. Retry."
    );
    expect(pickFreePort).toHaveBeenCalledTimes(3);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(2);

    confirmed!();
    await fixed;
  });

  it("tracks the port only once confirm resolves", async () => {
    spawnMock.mockImplementation(() => makeFakeChild());
    readyMock.mockResolvedValue(undefined);
    let confirmed: (() => void) | undefined;
    const boot = bootElectronApp({
      appPath: appBinary,
      kind: "browser",
      confirm: () => new Promise<void>((resolve) => (confirmed = resolve)),
    });
    await vi.waitFor(() => expect(confirmed).toBeDefined());
    expect(trackMock).not.toHaveBeenCalled();
    confirmed!();
    const { port } = await boot;
    expect(trackMock.mock.calls).toEqual([[port]]);
  });

  it("fails the boot without tracking the port when confirm throws, and frees the fixed port", async () => {
    const port = await pickFreePort();
    spawnMock.mockImplementation(() => makeFakeChild());
    readyMock.mockResolvedValue(undefined);
    await expect(
      bootElectronApp({
        appPath: appBinary,
        port,
        confirm: () => Promise.reject(new Error("not ours")),
      })
    ).rejects.toThrow("not ours");
    expect(trackMock).not.toHaveBeenCalled();
    await expect(bootElectronApp({ appPath: appBinary, port })).resolves.toMatchObject({ port });
  });

  it("waits for a failed boot's dying child to free its fixed port before probing it again", async () => {
    const port = await pickFreePort();
    const first = makeFakeChild();
    spawnMock.mockReturnValueOnce(first);
    const failed = await bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(
      (e: unknown) => e
    );
    expect(getFailureSignal(failed)?.error_code).toBe(FAILURE_CODES.CHROMIUM_ELECTRON_CDP_TIMEOUT);

    // The killed child still holds the port.
    const holder = await listen(port);
    spawnMock.mockReturnValueOnce(makeFakeChild());
    const retry = bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(
      (e: unknown) => e
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(spawnMock).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    first.signalCode = "SIGTERM";

    expect(getFailureSignal(await retry)?.error_code).toBe(
      FAILURE_CODES.CHROMIUM_ELECTRON_CDP_TIMEOUT
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a fixed port", true],
    ["a port it picked", false],
  ])("waits for a dying child that has not bound %s yet", async (_name, fixed) => {
    const port = await pickFreePort();
    if (!fixed) vi.mocked(pickFreePort).mockResolvedValueOnce(port);
    const first = makeFakeChild();
    spawnMock.mockReturnValueOnce(first);
    await bootElectronApp({
      appPath: appBinary,
      port: fixed ? port : undefined,
      readyTimeoutMs: 50,
    }).catch(() => {});

    spawnMock.mockReturnValueOnce(makeFakeChild());
    const retry = bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(
      (e: unknown) => e
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(spawnMock).toHaveBeenCalledTimes(1);
    first.signalCode = "SIGTERM";

    expect(getFailureSignal(await retry)?.error_code).toBe(
      FAILURE_CODES.CHROMIUM_ELECTRON_CDP_TIMEOUT
    );
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("picks again when the port it picked may still be bound by a failed boot's dying child", async () => {
    const port = await pickFreePort();
    vi.mocked(pickFreePort).mockResolvedValueOnce(port);
    spawnMock.mockReturnValueOnce(makeFakeChild());
    await bootElectronApp({ appPath: appBinary, readyTimeoutMs: 50 }).catch(() => {});

    vi.mocked(pickFreePort).mockResolvedValueOnce(port);
    spawnMock.mockReturnValueOnce(makeFakeChild());
    readyMock.mockResolvedValue(undefined);
    const retry = await bootElectronApp({ appPath: appBinary });
    expect(retry.port).not.toBe(port);
  });

  it("stops waiting for a dying child once the call is aborted, and the next retry still waits", async () => {
    const port = await pickFreePort();
    const first = makeFakeChild();
    spawnMock.mockReturnValueOnce(first);
    await bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(() => {});

    const controller = new AbortController();
    const gone = vi.fn();
    const retry = bootElectronApp({
      appPath: appBinary,
      port,
      signal: controller.signal,
      onProcessGone: gone,
    }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 100));
    const abortedAt = Date.now();
    controller.abort();

    expect(((await retry) as Error).name).toBe("AbortError");
    expect(Date.now() - abortedAt).toBeLessThan(500);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    spawnMock.mockReturnValueOnce(makeFakeChild());
    const next = bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(
      (e: unknown) => e
    );
    await new Promise((r) => setTimeout(r, 200));
    expect(spawnMock).toHaveBeenCalledTimes(1);
    first.signalCode = "SIGTERM";
    await next;
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("stops waiting for a dying child that has not exited after 5 s, and its late exit leaves the next one waited for", async () => {
    const port = await pickFreePort();
    const stuck = makeFakeChild();
    spawnMock.mockReturnValueOnce(stuck);
    await bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(() => {});

    const next = makeFakeChild();
    spawnMock.mockReturnValueOnce(next);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const retry = bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(
        () => {}
      );
      vi.setSystemTime(Date.now() + 4800);
      await new Promise((r) => setTimeout(r, 150));
      expect(spawnMock).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 200);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      vi.setSystemTime(Date.now() + 1000);
      await retry;
    } finally {
      vi.useRealTimers();
    }

    stuck.exitCode = 0;
    stuck.emit("exit", 0, null);
    spawnMock.mockReturnValueOnce(makeFakeChild());
    const third = bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    expect(spawnMock).toHaveBeenCalledTimes(2);
    next.signalCode = "SIGTERM";
    await third;
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it("refuses the fixed port when it is still held once the dying child has exited", async () => {
    const port = await pickFreePort();
    const first = makeFakeChild();
    spawnMock.mockReturnValueOnce(first);
    await bootElectronApp({ appPath: appBinary, port, readyTimeoutMs: 50 }).catch(() => {});
    first.signalCode = "SIGTERM";
    const holder = await listen(port);
    try {
      const err = await bootElectronApp({ appPath: appBinary, port }).catch((e: unknown) => e);
      expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.CHROMIUM_ELECTRON_PORT_IN_USE);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    } finally {
      holder.close();
    }
  });
  it("lets go of a failed fixed-port boot's child once it exits", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const failedBoot = async (exitsBeforeReady: boolean): Promise<WeakRef<FakeChild>> => {
      // A vi.fn kill would keep the child alive as a recorded `this`.
      const child = Object.assign(makeFakeChild(), { kill: () => true });
      const exit = () => {
        child.exitCode = 1;
        child.emit("exit", 1, null);
        child.stderr.emit("end");
      };
      spawnMock.mockReturnValueOnce(child);
      const boot = bootElectronApp({
        appPath: appBinary,
        port: await pickFreePort(),
        readyTimeoutMs: exitsBeforeReady ? undefined : 50,
      });
      if (exitsBeforeReady) {
        await vi.waitFor(() => expect(readyMock).toHaveBeenCalled());
        exit();
      }
      await boot.catch(() => {});
      if (!exitsBeforeReady) exit();
      return new WeakRef(child);
    };

    const refs = [await failedBoot(true), await failedBoot(false)];
    spawnMock.mockReset();
    // Outlasts killChildEscalating's SIGKILL timer, which holds the child.
    await new Promise((r) => setTimeout(r, 2100));
    gc();
    expect(refs.map((ref) => ref.deref())).toEqual([undefined, undefined]);
  });
});
