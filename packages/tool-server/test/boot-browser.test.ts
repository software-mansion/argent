import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { getEventListeners } from "node:events";
import * as fs from "node:fs";
import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";

const bootElectronAppMock = vi.fn();
const killMock = vi.fn();
vi.mock("../src/tools/devices/boot-electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/devices/boot-electron")>()),
  // Runs `confirm` on the result, as the launcher does.
  bootElectronApp: async (opts: { confirm?: (result: unknown) => Promise<void> }) => {
    const result = await bootElectronAppMock(opts);
    await opts.confirm?.(result);
    return result;
  },
  killChromiumByPortAndWait: (port: number) => killMock(port),
}));

// SystemInfo.getInfo on the browser that answers the booted port.
const WS_URL = "ws://127.0.0.1/devtools/browser/x";
const wsUrlMock = vi.fn();
const cdpConnect = vi.fn();
const cdpSend = vi.fn();
const cdpDisconnect = vi.fn();
vi.mock("../src/chromium-server/cdp-session", () => ({
  browserWebSocketUrl: (port: number, signal?: AbortSignal) => wsUrlMock(port, signal),
}));
vi.mock("../src/utils/debugger/cdp-client", () => ({
  CDPClient: class {
    connect = (timeoutMs?: number) => cdpConnect(timeoutMs);
    disconnect = () => cdpDisconnect();
    send = (method: string, params?: unknown, timeout?: number) => cdpSend(method, params, timeout);
  },
}));

// The ps the sweep asks, when a test swaps in a broken one.
const psBin = vi.hoisted(() => ({ path: "" }));
vi.mock("../src/utils/vega-process", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/vega-process")>(
    "../src/utils/vega-process"
  );
  return {
    ...actual,
    get PS_BIN() {
      return psBin.path || actual.PS_BIN;
    },
  };
});

const fakeHome = vi.hoisted(() => ({ dir: "" }));
// A temp dir of this run's own: the sweep would otherwise meet real profiles
// and those of a concurrent run of this file.
const fakeTmp = vi.hoisted(() => ({ dir: "" }));
const failPidWrite = vi.hoisted(() => ({ on: false, made: [] as string[] }));
const rmCalls = vi.hoisted(() => [] as string[]);
// Paths that read as another user's.
const foreignOwned = vi.hoisted(() => new Set<string>());
const openFds = vi.hoisted(() => new Set<number>());
vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  const { mkdtempSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const { join } = await vi.importActual<typeof import("node:path")>("node:path");
  fakeTmp.dir = mkdtempSync(join(actual.tmpdir(), "boot-browser-test-"));
  return {
    ...actual,
    homedir: () => fakeHome.dir || actual.homedir(),
    tmpdir: () => fakeTmp.dir,
  };
});

// Paths present on the fake host and what each one is. Only the temp dir (the
// profiles) reaches the real filesystem, so a browser installed on the machine
// running the tests stays invisible.
const installed = new Map<string, "exec" | "dir" | "noexec">();
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  const { tmpdir } = await vi.importActual<typeof import("node:os")>("node:os");
  const absent = () => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  return {
    ...actual,
    rm: ((p: fs.PathLike, ...rest: unknown[]) => {
      rmCalls.push(String(p));
      return (actual.rm as (...a: unknown[]) => void)(p, ...rest);
    }) as typeof fs.rm,
    openSync: ((...args: Parameters<typeof fs.openSync>) => {
      const fd = actual.openSync(...args);
      openFds.add(fd);
      return fd;
    }) as typeof fs.openSync,
    closeSync: (fd: number) => {
      openFds.delete(fd);
      actual.closeSync(fd);
    },
    mkdtempSync: ((prefix: string, opts?: fs.EncodingOption) => {
      const dir = actual.mkdtempSync(prefix, opts);
      failPidWrite.made.push(String(dir));
      return dir;
    }) as typeof fs.mkdtempSync,
    writeFileSync: ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (failPidWrite.on && String(file).endsWith("argent-browser.pid")) {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }
      return (actual.writeFileSync as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync,
    lstatSync: ((p: fs.PathLike) => {
      const stats = actual.lstatSync(p);
      return foreignOwned.has(String(p)) ? Object.assign(stats, { uid: stats.uid + 1 }) : stats;
    }) as typeof fs.lstatSync,
    statSync: ((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const kind = installed.get(String(p));
      if (kind) return { isFile: () => kind !== "dir", isDirectory: () => kind === "dir" };
      return String(p).startsWith(tmpdir()) ? actual.statSync(p, opts) : absent();
    }) as typeof fs.statSync,
    accessSync: (p: fs.PathLike, mode?: number) => {
      const kind = installed.get(String(p));
      if (kind === "noexec") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      if (kind) return;
      return String(p).startsWith(tmpdir()) ? actual.accessSync(p, mode) : absent();
    },
  };
});

import * as os from "node:os";
import * as path from "node:path";
import {
  bootBrowser,
  browserExecutableCandidates,
  snapName,
} from "../src/tools/devices/boot-browser";

afterAll(() => {
  fs.rmSync(fakeTmp.dir, { recursive: true, force: true });
});

describe("browserExecutableCandidates", () => {
  it("looks in /Applications then ~/Applications on macOS", () => {
    expect(browserExecutableCandidates("chrome", "darwin", {}, "/Users/u")).toEqual([
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]);
    expect(browserExecutableCandidates("brave", "darwin", {}, "/Users/u")[0]).toBe(
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    );
    expect(browserExecutableCandidates("chromium", "darwin", {}, "/Users/u")[0]).toBe(
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
    expect(browserExecutableCandidates("edge", "darwin", {}, "/Users/u")[0]).toBe(
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    );
  });

  it("looks under Program Files, Program Files (x86) and LocalAppData on Windows, skipping unset roots", () => {
    const env = {
      "PROGRAMFILES": "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      "LOCALAPPDATA": "C:\\Users\\u\\AppData\\Local",
    };
    expect(browserExecutableCandidates("edge", "win32", env)).toEqual([
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Users\\u\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe",
    ]);
    expect(
      browserExecutableCandidates("chrome", "win32", {
        "PROGRAMFILES": "C:\\Program Files",
        "PROGRAMFILES(X86)": "",
      })
    ).toEqual(["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]);
    // A 32-bit Node: both Program Files variables name the x86 dir.
    expect(
      browserExecutableCandidates("chrome", "win32", {
        "PROGRAMFILES": "C:\\Program Files (x86)",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
        "PROGRAMW6432": "C:\\Program Files",
      })
    ).toEqual([
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ]);
    const local = { LOCALAPPDATA: "C:\\L" };
    expect(browserExecutableCandidates("chromium", "win32", local)).toEqual([
      "C:\\L\\Chromium\\Application\\chrome.exe",
    ]);
    expect(browserExecutableCandidates("brave", "win32", local)).toEqual([
      "C:\\L\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    ]);
  });

  it("searches every non-empty PATH entry for each command name on Linux", () => {
    const linux = (browser: Parameters<typeof browserExecutableCandidates>[0]) =>
      browserExecutableCandidates(browser, "linux", { PATH: "/usr/bin::/snap/bin:" });
    expect(linux("chromium")).toEqual([
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/snap/bin/chromium-browser",
    ]);
    expect(linux("chrome").slice(0, 2)).toEqual([
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
    ]);
    expect(linux("edge").slice(0, 2)).toEqual([
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
    ]);
    expect(linux("brave").slice(0, 2)).toEqual(["/usr/bin/brave-browser", "/usr/bin/brave"]);
  });
});

/** How long the identity check watches for an exit once it has disconnected. */
const EXIT_SETTLE_MS = 250;

/** A launch that succeeds and a browser that reports the profile it was given. */
function bootsAndIdentifies(): void {
  bootElectronAppMock.mockReset();
  bootElectronAppMock.mockResolvedValue({ platform: "chromium", port: 9333, pid: process.pid });
  killMock.mockReset();
  cdpSend.mockReset();
  cdpSend.mockImplementation(async () => ({
    commandLine: `chrome ${bootElectronAppMock.mock.lastCall![0].extraArgs.join(" ")}`,
  }));
  cdpDisconnect.mockReset();
  cdpDisconnect.mockImplementation(async () => {});
  cdpConnect.mockReset();
  cdpConnect.mockImplementation(async () => {});
  wsUrlMock.mockReset();
  wsUrlMock.mockImplementation(async () => WS_URL);
}

describe("bootBrowser", () => {
  const [chrome, chromeFallback] = browserExecutableCandidates("chrome");
  const edge = browserExecutableCandidates("edge")[0]!;
  const brave = browserExecutableCandidates("brave")[0]!;

  beforeEach(() => {
    installed.clear();
    bootsAndIdentifies();
  });
  afterEach(() => {
    for (const child of holders.splice(0)) child.kill("SIGKILL");
    for (const call of bootElectronAppMock.mock.calls) {
      const dir = profileDirOf(call[0].extraArgs);
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function profileDirOf(args: string[]): string | undefined {
    return args.find((a) => a.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
  }

  it("launches the installed binary on a fresh profile, caller flags before the start page", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome", port: 9333, extraArgs: ["--headless=new"] });

    const opts = bootElectronAppMock.mock.calls[0]![0];
    expect(opts.appPath).toBe(chrome);
    expect(opts.port).toBe(9333);
    expect(opts.kind).toBe("browser");
    const dir = profileDirOf(opts.extraArgs)!;
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(opts.extraArgs).toEqual([
      `--user-data-dir=${dir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--headless=new",
      "about:blank",
    ]);
  });

  it("reads a whitespace-padded flag as a flag, not as a start URL", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome", extraArgs: [" --headless=new"] });

    const args: string[] = bootElectronAppMock.mock.calls[0]![0].extraArgs;
    expect(args.slice(-2)).toEqual([" --headless=new", "about:blank"]);
  });

  it("opens the caller's start URL instead of about:blank", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({
      browser: "chrome",
      extraArgs: ["--headless=new", "http://localhost:3000"],
    });

    const args: string[] = bootElectronAppMock.mock.calls[0]![0].extraArgs;
    expect(args.slice(-2)).toEqual(["--headless=new", "http://localhost:3000"]);
    expect(args).not.toContain("about:blank");
  });

  it("gives the browser 60 s to answer CDP", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome" });
    expect(bootElectronAppMock.mock.calls[0]![0].readyTimeoutMs).toBe(60_000);
  });

  it("drops a blank argument, which Chromium would open as a second start page", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome", extraArgs: ["--headless=new", "", " \t"] });
    expect(bootElectronAppMock.mock.calls[0]![0].extraArgs.slice(-2)).toEqual([
      "--headless=new",
      "about:blank",
    ]);
  });

  it("reads a bare - as the start URL, as Chromium does", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome", extraArgs: ["--headless=new", "-"] });
    const args: string[] = bootElectronAppMock.mock.calls[0]![0].extraArgs;
    expect(args.slice(-2)).toEqual(["--headless=new", "-"]);
    expect(args).not.toContain("about:blank");
  });

  it("reads what follows a bare -- as start URLs, as Chromium does", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({
      browser: "chrome",
      extraArgs: ["--headless=new", "--", "--user-data-dir=/p"],
    });
    await bootBrowser({ browser: "chrome", extraArgs: ["--headless=new", "--"] });
    const [url, none] = bootElectronAppMock.mock.calls.map(
      ([opts]) => (opts as { extraArgs: string[] }).extraArgs
    );
    expect(url!.slice(-3)).toEqual(["--headless=new", "--", "--user-data-dir=/p"]);
    expect(none!.slice(-3)).toEqual(["--headless=new", "--", "about:blank"]);
  });

  it("falls back to a later install location", async () => {
    installed.set(chromeFallback!, "exec");
    await bootBrowser({ browser: "chrome" });
    expect(bootElectronAppMock.mock.calls[0]![0].appPath).toBe(chromeFallback);
  });

  it("prefers the first install location when the browser is in several", async () => {
    installed.set(chrome!, "exec");
    installed.set(chromeFallback!, "exec");
    await bootBrowser({ browser: "chrome" });
    expect(bootElectronAppMock.mock.calls[0]![0].appPath).toBe(chrome);
  });

  it("skips a directory or non-executable file in an earlier location", async () => {
    installed.set(chrome!, "dir");
    installed.set(chromeFallback!, "exec");
    await bootBrowser({ browser: "chrome" });
    expect(bootElectronAppMock.mock.calls[0]![0].appPath).toBe(chromeFallback);

    if (process.platform === "win32") return; // no execute bit there
    installed.set(chrome!, "noexec");
    await bootBrowser({ browser: "chrome" });
    expect(bootElectronAppMock.mock.calls[1]![0].appPath).toBe(chromeFallback);
  });

  // Chromium's POSIX profile lock: a symlink to `<host>-<pid>` of the browser holding it.
  const lockFor = (dir: string, pid: number) =>
    fs.symlinkSync(`${os.hostname()}-${pid}`, path.join(dir, "SingletonLock"));
  const DEAD_PID = 2147483646;
  // A live process whose command line names `dir`, as a browser on it does.
  const holders: ChildProcess[] = [];
  const browserOn = (dir: string) => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", dir]);
    holders.push(child);
    return child.pid!;
  };
  // Chromium's singleton socket: a temp dir of its own that the profile links into.
  const socketFor = (dir: string, ...extra: string[]) => {
    const sock = fs.mkdtempSync(path.join(os.tmpdir(), "com.google.Chrome."));
    for (const name of ["SingletonSocket", "SingletonCookie", ...extra]) {
      fs.writeFileSync(path.join(sock, name), "");
    }
    fs.symlinkSync(path.join(sock, "SingletonSocket"), path.join(dir, "SingletonSocket"));
    return sock;
  };

  it("deletes the singleton socket dir a browser stopped by a signal leaves behind", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome" });
    await bootBrowser({ browser: "chrome" });
    const [a, b] = bootElectronAppMock.mock.calls.map((c) => c[0]);
    const dirA = profileDirOf(a.extraArgs)!;
    const dirB = profileDirOf(b.extraArgs)!;
    const sockA = socketFor(dirA);
    // Not Chromium's alone, so not ours to delete.
    const sockB = socketFor(dirB, "other");

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      a.onProcessGone();
      b.onProcessGone();
      vi.advanceTimersByTime(5000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect([dirA, dirB, sockA].filter((d) => fs.existsSync(d))).toEqual([]));
    expect(fs.existsSync(sockB)).toBe(true);
  });

  it("gives every launch its own profile and deletes it once the process is gone", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome" });
    await bootBrowser({ browser: "chrome" });

    const [a, b] = bootElectronAppMock.mock.calls.map((c) => c[0]);
    const dirA = profileDirOf(a.extraArgs)!;
    expect(dirA).not.toBe(profileDirOf(b.extraArgs));

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const armed = vi.spyOn(globalThis, "setTimeout");
      a.onProcessGone();
      // The wait must not keep a stopping tool-server alive.
      expect((armed.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
      armed.mockRestore();
      vi.advanceTimersByTime(4999);
      // fs.rm completes off the event loop; give an early one time to land.
      for (const end = Date.now() + 200; Date.now() < end;) {
        await new Promise((r) => setImmediate(r));
      }
      expect(fs.existsSync(dirA)).toBe(true);
      vi.advanceTimersByTime(1);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(fs.existsSync(dirA)).toBe(false));
  });

  it("keeps a profile that a relaunched browser holds once the process is gone", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome" });
    await bootBrowser({ browser: "chrome" });
    const [relaunched, crashed] = bootElectronAppMock.mock.calls.map((c) => c[0]);
    const relaunchedDir = profileDirOf(relaunched.extraArgs)!;
    const crashedDir = profileDirOf(crashed.extraArgs)!;
    lockFor(relaunchedDir, browserOn(relaunchedDir));
    lockFor(crashedDir, DEAD_PID);

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      relaunched.onProcessGone();
      crashed.onProcessGone();
      vi.advanceTimersByTime(5000);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(fs.existsSync(crashedDir)).toBe(false));
    expect(fs.existsSync(relaunchedDir)).toBe(true);
  });

  it("records the booting tool-server's pid before launching, then the browser's", async () => {
    installed.set(chrome!, "exec");
    bootElectronAppMock.mockImplementation(async (opts: { extraArgs: string[] }) => {
      const dir = profileDirOf(opts.extraArgs)!;
      expect(fs.readFileSync(path.join(dir, "argent-browser.pid"), "utf8")).toBe(
        String(process.pid)
      );
      return { platform: "chromium", port: 9333, pid: 4242 };
    });
    await bootBrowser({ browser: "chrome" });
    expect(bootElectronAppMock).toHaveBeenCalledTimes(1);
    const dir = profileDirOf(bootElectronAppMock.mock.calls[0]![0].extraArgs)!;
    expect(fs.readFileSync(path.join(dir, "argent-browser.pid"), "utf8")).toBe("browser 4242");
  });

  describe("sweeping leftover profiles", () => {
    const platform = process.platform;
    const made: string[] = [];
    const tag = `${process.pid}-${Date.now()}`;
    const make = (name: string, pid?: number | string, root = os.tmpdir()) => {
      const dir = path.join(root, `${name}-${tag}`);
      fs.mkdirSync(dir, { recursive: true });
      if (pid !== undefined) fs.writeFileSync(path.join(dir, "argent-browser.pid"), String(pid));
      made.push(dir);
      return dir;
    };
    // Older than the relaunch grace, which spares a profile its browser just left.
    const settle = () => {
      const past = new Date(Date.now() - 60_000);
      for (const d of made) fs.lutimesSync(d, past, past);
    };
    beforeEach(() => {
      fakeHome.dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweephome-"));
    });
    afterEach(() => {
      Object.defineProperty(process, "platform", { value: platform });
      foreignOwned.clear();
      for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
      fs.rmSync(fakeHome.dir, { recursive: true, force: true });
      fakeHome.dir = "";
    });

    it("deletes only profiles that neither their tool-server nor a browser holds", async () => {
      const dead = make("argent-browser-dead", DEAD_PID);
      const deadSocket = socketFor(dead);
      const crashed = make("argent-browser-crashed", DEAD_PID);
      lockFor(crashed, DEAD_PID);
      const live = make("argent-browser-live", process.pid);
      const locked = make("argent-browser-locked", DEAD_PID);
      lockFor(locked, browserOn(locked));
      const browser = make("argent-browser-browser");
      fs.writeFileSync(path.join(browser, "argent-browser.pid"), `browser ${browserOn(browser)}`);
      // A dead browser's pid that an unrelated process (this one) took over.
      const reusedLock = make("argent-browser-reusedlock", DEAD_PID);
      lockFor(reusedLock, process.pid);
      const reusedPid = make("argent-browser-reusedpid", `browser ${process.pid}`);
      const noPidFile = make("argent-browser-nopid");
      const foreign = make("other-dead", DEAD_PID);
      // pid 0 and negative pids would probe a process group, which always answers.
      const emptyPid = make("argent-browser-emptypid", "");
      const groupPid = make("argent-browser-grouppid", "-1");
      const hostOnlyLock = make("argent-browser-hostonly", DEAD_PID);
      fs.symlinkSync(`${os.hostname()}-`, path.join(hostOnlyLock, "SingletonLock"));
      // Another host's browser: its pid says nothing here, where no such process runs.
      const otherHost = make("argent-browser-otherhost", `browser ${DEAD_PID}`);
      fs.symlinkSync(`other-host-${DEAD_PID}`, path.join(otherHost, "SingletonLock"));
      const otherSnap = make(
        "argent-browser-snap",
        DEAD_PID,
        path.join(fakeHome.dir, "snap", "brave", "common")
      );

      // A snap that keeps no `common` dir is not a root to read.
      fs.mkdirSync(path.join(fakeHome.dir, "snap", "bare"));

      settle();
      const justLeft = make("argent-browser-justleft", DEAD_PID);
      // Either side of the 5 s grace.
      const aged = (name: string, ms: number) => {
        const dir = make(name, DEAD_PID);
        const then = new Date(Date.now() - ms);
        fs.utimesSync(dir, then, then);
        return dir;
      };
      const leftLately = aged("argent-browser-leftlately", 3000);
      const leftLongAgo = aged("argent-browser-leftlongago", 7000);

      installed.set(chrome!, "exec");
      await bootBrowser({ browser: "chrome" });
      const gone = [
        leftLongAgo,
        dead,
        crashed,
        emptyPid,
        groupPid,
        hostOnlyLock,
        otherSnap,
        reusedLock,
        reusedPid,
        deadSocket,
      ];
      await vi.waitFor(() => expect(gone.filter((d) => fs.existsSync(d))).toEqual([]));
      const kept = [live, locked, browser, noPidFile, foreign, justLeft, leftLately, otherHost];
      expect(rmCalls.filter((d) => kept.includes(d))).toEqual([]);
    });

    it("trusts the files only of a real directory of this user's", async () => {
      // In a shared /tmp another user can plant a profile linking to this user's files.
      const planted = make("argent-browser-planted", DEAD_PID);
      const plantedSocket = fs.mkdtempSync(path.join(os.tmpdir(), "com.google.Chrome."));
      fs.symlinkSync(
        path.join(plantedSocket, "SingletonSocket"),
        path.join(planted, "SingletonSocket")
      );
      foreignOwned.add(planted);
      const target = make("linked", DEAD_PID);
      const linkedSocket = socketFor(target);
      const link = path.join(os.tmpdir(), `argent-browser-link-${tag}`);
      fs.symlinkSync(target, link);
      made.push(link);
      const own = make("argent-browser-own", DEAD_PID);
      settle();
      installed.set(chrome!, "exec");
      await bootBrowser({ browser: "chrome" });
      await vi.waitFor(() => expect(fs.existsSync(own)).toBe(false));
      expect(
        rmCalls.filter((d) => [planted, plantedSocket, link, linkedSocket].includes(d))
      ).toEqual([]);
    });

    it("reads nothing in another user's profile, where a FIFO pid file would block the read", async () => {
      const planted = make("argent-browser-fifo");
      const fifo = path.join(planted, "argent-browser.pid");
      execFileSync("mkfifo", [fifo]);
      foreignOwned.add(planted);
      settle();
      // Lets a blocked read through after 3 s, so a failing run ends.
      holders.push(
        spawn(process.execPath, [
          "-e",
          "setTimeout(() => require('fs').writeFileSync(process.argv[1], ''), 3000)",
          fifo,
        ])
      );
      installed.set(chrome!, "exec");
      const started = performance.now();
      await bootBrowser({ browser: "chrome" });
      expect(performance.now() - started).toBeLessThan(2000);
    });

    it("treats a Windows lockfile as held", async () => {
      const locked = make("argent-browser-winlocked", DEAD_PID);
      fs.writeFileSync(path.join(locked, "lockfile"), "");
      const dead = make("argent-browser-windead", DEAD_PID);
      const deadBrowser = make("argent-browser-windeadbrowser", `browser ${DEAD_PID}`);
      // The browser's pid, since taken by an unrelated process.
      const reusedPid = make("argent-browser-winreused", `browser ${process.pid}`);
      settle();
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env["LOCALAPPDATA"] = "C:\\L";
      installed.set(browserExecutableCandidates("chrome", "win32")[0]!, "exec");
      // Windows has no ps of its own, and one that cannot answer would keep every profile.
      psBin.path = path.join(fakeHome.dir, "no-such-ps");
      try {
        await bootBrowser({ browser: "chrome" });
      } finally {
        delete process.env["LOCALAPPDATA"];
        psBin.path = "";
      }
      await vi.waitFor(() =>
        expect([dead, deadBrowser, reusedPid].filter((d) => fs.existsSync(d))).toEqual([])
      );
      expect(fs.existsSync(locked)).toBe(true);
    });

    it("asks ps for the whole command line, which it cuts to the terminal width otherwise", async () => {
      const browser = make("argent-browser-pswide");
      fs.writeFileSync(path.join(browser, "argent-browser.pid"), `browser ${browserOn(browser)}`);
      settle();
      const ps = (
        await vi.importActual<typeof import("../src/utils/vega-process")>(
          "../src/utils/vega-process"
        )
      ).PS_BIN;
      const narrowPs = path.join(fakeHome.dir, "narrow-ps");
      fs.writeFileSync(
        narrowPs,
        `#!/bin/sh\nif [ "$1" = "-ww" ]; then exec ${ps} "$@"; fi\n${ps} "$@" | cut -c1-20\n`
      );
      fs.chmodSync(narrowPs, 0o755);
      psBin.path = narrowPs;
      try {
        installed.set(chrome!, "exec");
        await bootBrowser({ browser: "chrome" });
      } finally {
        psBin.path = "";
      }
      expect(rmCalls).not.toContain(browser);
    });

    it("deletes a profile whose browser ps finds gone", async () => {
      // procps ps exits 1 without output for a pid that is not there.
      const emptyPs = path.join(fakeHome.dir, "empty-ps");
      fs.writeFileSync(emptyPs, "#!/bin/sh\nexit 1\n");
      fs.chmodSync(emptyPs, 0o755);
      const gone = make("argent-browser-psgone", `browser ${process.pid}`);
      settle();
      psBin.path = emptyPs;
      try {
        installed.set(chrome!, "exec");
        await bootBrowser({ browser: "chrome" });
      } finally {
        psBin.path = "";
      }
      expect(rmCalls).toContain(gone);
    });

    describe("when ps cannot answer", () => {
      afterEach(() => {
        psBin.path = "";
      });
      const brokenPs = () => {
        // busybox ps rejects -ww and -p: usage on stderr, exit 1, nothing on stdout.
        const script = path.join(fakeHome.dir, "busybox-ps");
        fs.writeFileSync(
          script,
          "#!/bin/sh\necho 'BusyBox v1.36 usage: ps [-o COL]' >&2\nexit 1\n"
        );
        fs.chmodSync(script, 0o755);
        return script;
      };
      const hungPs = () => {
        const script = path.join(fakeHome.dir, "hung-ps");
        // Logs each run to hung-ps.runs.
        fs.writeFileSync(script, '#!/bin/sh\necho >> "$0.runs"\nexec sleep 10\n');
        fs.chmodSync(script, 0o755);
        return script;
      };
      for (const [name, ps] of [
        ["rejects the flags", brokenPs],
        ["is missing", () => path.join(fakeHome.dir, "no-such-ps")],
        ["hangs", hungPs],
      ] as const) {
        // A hung ps costs its 2 s timeout per live profile.
        it(`keeps a live browser's profile when ps ${name}`, { timeout: 15_000 }, async () => {
          const browser = make("argent-browser-psbrowser");
          fs.writeFileSync(
            path.join(browser, "argent-browser.pid"),
            `browser ${browserOn(browser)}`
          );
          const locked = make("argent-browser-pslocked", DEAD_PID);
          lockFor(locked, browserOn(locked));
          const dead = make("argent-browser-psdead", `browser ${DEAD_PID}`);
          settle();
          psBin.path = ps();
          installed.set(chrome!, "exec");
          await bootBrowser({ browser: "chrome" });
          await vi.waitFor(() => expect(fs.existsSync(dead)).toBe(false));
          expect(rmCalls.filter((d) => d === browser || d === locked)).toEqual([]);
        });
      }

      it(
        "checks 8 profiles at a time and starts none after one ps timeout, leaving the event loop free",
        { timeout: 30_000 },
        async () => {
          // A live pid that only ps could tell apart from a browser on the profile.
          const live = Array.from({ length: 12 }, (_, i) =>
            make(`argent-browser-psbusy${i}`, `browser ${process.pid}`)
          );
          settle();
          psBin.path = hungPs();
          installed.set(chrome!, "exec");
          let last = performance.now();
          let longestStall = 0;
          const tick = () => {
            longestStall = Math.max(longestStall, performance.now() - last);
            last = performance.now();
          };
          const ticker = setInterval(tick, 10);
          try {
            await bootBrowser({ browser: "chrome" });
          } finally {
            tick();
            clearInterval(ticker);
          }
          expect(longestStall).toBeLessThan(1000);
          expect(fs.readFileSync(`${psBin.path}.runs`, "utf8")).toBe("\n".repeat(8));
          expect(rmCalls.filter((d) => live.includes(d))).toEqual([]);
        }
      );
    });
  });

  it("deletes its fresh profile when the pid file cannot be written", async () => {
    installed.set(chrome!, "exec");
    failPidWrite.made.length = 0;
    failPidWrite.on = true;
    try {
      await expect(bootBrowser({ browser: "chrome" })).rejects.toThrow("ENOSPC");
    } finally {
      failPidWrite.on = false;
    }
    expect(failPidWrite.made).toHaveLength(1);
    expect(fs.existsSync(failPidWrite.made[0]!)).toBe(false);
    expect(bootElectronAppMock).not.toHaveBeenCalled();
  });

  it("boots all the same when the browser's pid cannot be recorded", async () => {
    installed.set(chrome!, "exec");
    bootElectronAppMock.mockImplementation(async () => {
      failPidWrite.on = true;
      return { platform: "chromium", port: 9333, pid: 4242 };
    });
    try {
      await expect(bootBrowser({ browser: "chrome" })).resolves.toMatchObject({ port: 9333 });
    } finally {
      failPidWrite.on = false;
    }
    const dir = profileDirOf(bootElectronAppMock.mock.calls[0]![0].extraArgs)!;
    expect(fs.readFileSync(path.join(dir, "argent-browser.pid"), "utf8")).toBe(String(process.pid));
  });

  it("asks the browser for its command line", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome" });
    expect(cdpSend.mock.calls.map((c) => c[0])).toEqual(["SystemInfo.getInfo"]);
    expect(wsUrlMock.mock.calls.map((c) => c[0])).toEqual([9333]);
  });

  it("closes its identity-check connection whether or not the browser is ours", async () => {
    installed.set(chrome!, "exec");
    await bootBrowser({ browser: "chrome" });
    expect(cdpDisconnect).toHaveBeenCalledTimes(1);
    cdpSend.mockResolvedValue({ commandLine: "chrome --user-data-dir=/elsewhere" });
    await bootBrowser({ browser: "chrome" }).catch(() => {});
    expect(cdpDisconnect).toHaveBeenCalledTimes(2);
  });

  it("kills its browser and fails when another argent browser answers the port", async () => {
    installed.set(chrome!, "exec");
    const other = path.join(os.tmpdir(), "argent-browser-OTHER1");
    cdpSend.mockResolvedValue({ commandLine: `chrome --user-data-dir=${other}` });
    // The lost port is the cause to name, even when its own browser has exited too.
    cdpDisconnect.mockImplementation(async () => {
      bootElectronAppMock.mock.lastCall![0].onProcessGone();
    });
    const err = await bootBrowser({ browser: "chrome", port: 9333 }).catch((e: unknown) => e);

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.CHROMIUM_ELECTRON_PORT_IN_USE,
      failure_stage: "browser_port_taken",
      error_kind: "validation",
    });
    expect((err as Error).message).toBe(
      "Browser boot: another browser took port 9333 on 127.0.0.1 while this one started. " +
        "Pass another `electronPort`, or omit it to get a free port."
    );
    expect(killMock).toHaveBeenCalledWith(9333);
  });

  it("fails a lost port only once its browser's kill has finished", async () => {
    installed.set(chrome!, "exec");
    cdpSend.mockResolvedValue({ commandLine: "chrome --user-data-dir=/elsewhere" });
    let killed!: () => void;
    killMock.mockImplementation(() => new Promise<void>((resolve) => (killed = resolve)));
    let settled = false;
    const boot = bootBrowser({ browser: "chrome" }).catch(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(killMock).toHaveBeenCalledWith(9333));
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    killed();
    await boot;
    expect(settled).toBe(true);
  });

  it("says to retry when the lost port was picked for the caller", async () => {
    installed.set(chrome!, "exec");
    cdpSend.mockResolvedValue({ commandLine: "chrome --user-data-dir=/elsewhere" });
    const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/while this one started\. Retry\.$/);
  });

  it("treats a browser that reports no command line as not ours", async () => {
    installed.set(chrome!, "exec");
    cdpSend.mockResolvedValue({});
    const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.CHROMIUM_ELECTRON_PORT_IN_USE);
    expect(killMock).toHaveBeenCalledWith(9333);
  });

  it("waits out a browser that stops answering right after it starts", async () => {
    installed.set(chrome!, "exec");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let signal: AbortSignal | undefined;
      wsUrlMock.mockImplementation(async (_port: number, s?: AbortSignal) => {
        signal = s;
        await new Promise((r) => setTimeout(r, 10_000));
        return WS_URL;
      });
      const boot = bootBrowser({ browser: "chrome" });
      await vi.advanceTimersByTimeAsync(10_000 + EXIT_SETTLE_MS);
      await expect(boot).resolves.toMatchObject({ port: 9333 });
      // Without a signal of its own the request gives up after 5 s.
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal!.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the browser the whole identity deadline to answer SystemInfo.getInfo", async () => {
    installed.set(chrome!, "exec");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Like CDPClient.send, which gives up after its timeout (10 s by default).
      cdpSend.mockImplementation(
        (_method: string, _params: unknown, timeout = 10_000) =>
          new Promise((resolve, reject) => {
            setTimeout(() => reject(new Error(`timed out after ${timeout} ms`)), timeout);
            setTimeout(
              () =>
                resolve({
                  commandLine: `chrome ${bootElectronAppMock.mock.lastCall![0].extraArgs.join(" ")}`,
                }),
              15_000
            );
          })
      );
      const boot = bootBrowser({ browser: "chrome" });
      await vi.advanceTimersByTimeAsync(15_000 + EXIT_SETTLE_MS);
      await expect(boot).resolves.toMatchObject({ port: 9333 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails and kills its browser when it stays silent for the whole identity deadline", async () => {
    installed.set(chrome!, "exec");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Like CDPClient.connect, which gives up on the handshake after its timeout (10 s by default).
      cdpConnect.mockImplementation(
        (timeoutMs = 10_000) =>
          new Promise((_resolve, reject) => {
            setTimeout(
              () => reject(new Error(`handshake timed out after ${timeoutMs} ms`)),
              timeoutMs
            );
          })
      );
      let signal: AbortSignal | undefined;
      wsUrlMock.mockImplementation(async (_port: number, s?: AbortSignal) => {
        signal = s;
        return WS_URL;
      });
      const boot = bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(killMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const err = await boot;
      expect(getFailureSignal(err)).toMatchObject({
        error_code: FAILURE_CODES.CHROMIUM_CDP_UNREACHABLE,
        failure_stage: "browser_identity_check",
        error_kind: "network",
        failure_command: "cdp",
        network_failure: "timeout",
      });
      expect((err as Error).message).toBe(
        "Browser boot: the browser on port 9333 did not identify itself over CDP within 20000 ms of starting."
      );
      expect(killMock).toHaveBeenCalledWith(9333);
      expect(signal!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a --user-data-dir in electronArgs before creating a profile", async () => {
    installed.set(chrome!, "exec");
    for (const flag of ["--user-data-dir=/p", "--user-data-dir", "-user-data-dir=/p"]) {
      const made = failPidWrite.made.length;
      const err = await bootBrowser({
        browser: "chrome",
        extraArgs: ["--headless=new", flag],
      }).catch((e: unknown) => e);
      expect(getFailureSignal(err)).toMatchObject({
        error_code: FAILURE_CODES.CHROMIUM_PARAM_INVALID,
        failure_stage: "browser_user_data_dir",
      });
      expect((err as Error).message).toContain(`cannot set ${flag}:`);
      expect(failPidWrite.made.length).toBe(made);
    }
    expect(bootElectronAppMock).not.toHaveBeenCalled();
  });

  it("passes the call's signal to the launcher, and kills its browser when it aborts during the identity check", async () => {
    installed.set(chrome!, "exec");
    const controller = new AbortController();
    cdpConnect.mockImplementation(() => new Promise(() => {}));
    let signal: AbortSignal | undefined;
    wsUrlMock.mockImplementation(async (_port: number, s?: AbortSignal) => {
      signal = s;
      return WS_URL;
    });
    const boot = bootBrowser({ browser: "chrome", signal: controller.signal }).catch(
      (e: unknown) => e
    );
    await vi.waitFor(() => expect(cdpConnect).toHaveBeenCalled());
    expect(bootElectronAppMock.mock.calls[0]![0].signal).toBe(controller.signal);
    expect(killMock).not.toHaveBeenCalled();
    controller.abort();
    const err = await boot;
    expect((err as Error).name).toBe("AbortError");
    expect((err as Error).message).toBe("Browser boot was cancelled.");
    expect(killMock).toHaveBeenCalledWith(9333);
    expect(signal!.aborted).toBe(true);
  });

  it("kills its browser when the call aborts while the identity check disconnects", async () => {
    installed.set(chrome!, "exec");
    const controller = new AbortController();
    let closed!: () => void;
    cdpDisconnect.mockImplementation(() => new Promise<void>((resolve) => (closed = resolve)));
    const boot = bootBrowser({ browser: "chrome", signal: controller.signal }).catch(
      (e: unknown) => e
    );
    await vi.waitFor(() => expect(cdpDisconnect).toHaveBeenCalled());
    controller.abort();
    closed();
    const err = await boot;
    expect((err as Error).message).toBe("Browser boot was cancelled.");
    expect(killMock).toHaveBeenCalledWith(9333);
  });

  it("leaves no timer and no listener on the call's signal once it has booted", async () => {
    installed.set(chrome!, "exec");
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const boot = bootBrowser({ browser: "chrome", signal: controller.signal });
      await vi.advanceTimersByTimeAsync(EXIT_SETTLE_MS);
      await boot;
      expect(vi.getTimerCount()).toBe(0);
      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails an identity check only once its browser's kill has finished", async () => {
    installed.set(chrome!, "exec");
    cdpSend.mockRejectedValue(new Error("socket hang up"));
    let killed!: () => void;
    killMock.mockImplementation(() => new Promise<void>((resolve) => (killed = resolve)));
    let settled = false;
    const boot = bootBrowser({ browser: "chrome" }).catch((e: unknown) => {
      settled = true;
      return e;
    });
    await vi.waitFor(() => expect(killMock).toHaveBeenCalledWith(9333));
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    killed();
    expect(((await boot) as Error).message).toMatch(/: socket hang up$/);
  });

  it("kills its browser when the identity check itself fails", async () => {
    installed.set(chrome!, "exec");
    cdpSend.mockRejectedValue(new Error("socket hang up"));
    const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "Browser boot: the browser on port 9333 could not be identified right after it started: socket hang up"
    );
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.CHROMIUM_CDP_UNREACHABLE,
      failure_stage: "browser_identity_check",
    });
    expect(killMock).toHaveBeenCalledWith(9333);
  });

  it("says the browser exited when it died during the identity check", async () => {
    installed.set(chrome!, "exec");
    // Its socket closes before its exit is reaped.
    cdpSend.mockImplementation(async () => {
      setTimeout(() => bootElectronAppMock.mock.lastCall![0].onProcessGone(), 50);
      throw new Error("CDP connection closed");
    });
    const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "Browser boot: the browser on port 9333 exited right after it started: CDP connection closed"
    );
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.CHROMIUM_CDP_UNREACHABLE,
      failure_stage: "browser_identity_check",
    });
  });

  it("fails when the browser exits while the identity check disconnects", async () => {
    installed.set(chrome!, "exec");
    // Its socket closes before its exit is reaped.
    cdpDisconnect.mockImplementation(async () => {
      setTimeout(() => bootElectronAppMock.mock.lastCall![0].onProcessGone(), 50);
    });
    const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "Browser boot: the browser on port 9333 exited right after it started."
    );
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.CHROMIUM_CDP_UNREACHABLE,
      failure_stage: "browser_identity_check",
    });
    expect(killMock).toHaveBeenCalledWith(9333);
  });

  it("names the identity check, not the CDP client, when a failure carries its own signal", async () => {
    installed.set(chrome!, "exec");
    cdpConnect.mockRejectedValue(
      new FailureError("CDP connection closed", {
        error_code: FAILURE_CODES.DEBUGGER_CDP_CONNECTION_CLOSED,
        failure_stage: "debugger_cdp_lifecycle",
        failure_area: "tool_server",
        error_kind: "network",
      })
    );
    const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.CHROMIUM_CDP_UNREACHABLE,
      failure_stage: "browser_identity_check",
      failure_command: "cdp",
    });
    expect((err as Error).message).toMatch(/could not be identified .*: CDP connection closed$/);
  });

  it("fails naming the browsers that are installed when the requested one is not", async () => {
    installed.set(edge, "exec");
    const err = await bootBrowser({ browser: "brave" }).catch((e: unknown) => e);

    expect(bootElectronAppMock).not.toHaveBeenCalled();
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.CHROMIUM_BROWSER_NOT_FOUND,
      failure_stage: "browser_executable_missing",
      error_kind: "dependency_missing",
    });
    expect((err as Error).message).toContain(`looked in ${brave}`);
    expect((err as Error).message).not.toContain(chrome!);
    expect((err as Error).message).toContain("Installed: edge;");
  });

  it("says no supported browser exists when none is installed", async () => {
    const err = await bootBrowser({ browser: "brave" }).catch((e: unknown) => e);
    expect((err as Error).message).toContain(
      "No supported browser (chrome, chromium, edge, brave) was found."
    );
  });

  describe("with nowhere to look", () => {
    const platform = process.platform;
    const env = { ...process.env };
    afterEach(() => {
      Object.defineProperty(process, "platform", { value: platform });
      process.env = env;
    });

    it("names the empty PATH on Linux", async () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      process.env = { ...env, PATH: "" };
      const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
      expect((err as Error).message).toContain("(looked in nothing: PATH is empty)");
    });

    it("names the unset install roots on Windows", async () => {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env = {};
      const err = await bootBrowser({ browser: "chrome" }).catch((e: unknown) => e);
      expect((err as Error).message).toContain(
        "(looked in nothing: PROGRAMFILES, PROGRAMFILES(X86) and LOCALAPPDATA are unset)"
      );
    });
  });
});

describe("snapName", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapname-"));
    fs.writeFileSync(path.join(dir, "snap"), "\x7fELF");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, content: string) => {
    fs.writeFileSync(path.join(dir, name), content);
    return path.join(dir, name);
  };
  const link = (name: string) => {
    fs.symlinkSync(path.join(dir, "snap"), path.join(dir, name));
    return path.join(dir, name);
  };

  it("names the snap a /snap/bin symlink runs", () => {
    expect(snapName(link("chromium"))).toBe("chromium");
    expect(snapName(link("chromium.chromedriver"))).toBe("chromium");
  });

  it("names the snap behind an alias, not the alias", () => {
    link("brave");
    fs.symlinkSync("brave", path.join(dir, "brave-browser"));
    expect(snapName(path.join(dir, "brave-browser"))).toBe("brave");
  });

  it("names the snap a wrapper script execs", () => {
    expect(snapName(file("chromium-browser", '#!/bin/sh\nexec /snap/bin/chromium "$@"\n'))).toBe(
      "chromium"
    );
    expect(openFds.size).toBe(0);
  });

  it("is null for a script or binary that is not a snap", () => {
    expect(snapName(file("google-chrome", '#!/bin/bash\nexec -a "$0" "$HERE/chrome" "$@"\n'))).toBe(
      null
    );
    expect(snapName(file("chrome", "\x7fELF /snap/bin/chromium"))).toBe(null);
    expect(snapName(path.join(dir, "missing"))).toBe(null);
    fs.symlinkSync("loop-b", path.join(dir, "loop-a"));
    fs.symlinkSync("loop-a", path.join(dir, "loop-b"));
    expect(snapName(path.join(dir, "loop-a"))).toBe(null);
  });
});

describe("bootBrowser with a snap browser", () => {
  const platform = process.platform;
  const env = { ...process.env };
  let bin: string;
  beforeEach(() => {
    fakeHome.dir = fs.mkdtempSync(path.join(os.tmpdir(), "snaphome-"));
    bin = path.join(fakeHome.dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "snap"), "\x7fELF", { mode: 0o755 });
    fs.symlinkSync(path.join(bin, "snap"), path.join(bin, "chromium"));
    Object.defineProperty(process, "platform", { value: "linux" });
    process.env = { ...env, PATH: bin };
    bootsAndIdentifies();
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    process.env = env;
    fs.rmSync(fakeHome.dir, { recursive: true, force: true });
    fakeHome.dir = "";
  });

  it("keeps the profile in the snap's own dir, which the snap and we both see", async () => {
    await bootBrowser({ browser: "chromium" });
    const args: string[] = bootElectronAppMock.mock.calls[0]![0].extraArgs;
    const dir = args[0]!.slice("--user-data-dir=".length);
    expect(path.dirname(dir)).toBe(path.join(fakeHome.dir, "snap", "chromium", "common"));
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });
});
