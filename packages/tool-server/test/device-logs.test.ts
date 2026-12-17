import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Registry } from "@argent/registry";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: string[]) => ["simctl", ...args]),
}));
vi.mock("../src/utils/check-deps", () => ({ ensureDeps: vi.fn(async () => {}) }));
vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell: vi.fn(async () => "1797354234.828271525\n"),
}));
vi.mock("../src/utils/android-binary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/android-binary")>()),
  resolveAndroidBinary: vi.fn(async () => "/sdk/platform-tools/adb"),
}));

import { spawn } from "node:child_process";
import { adbShell } from "../src/utils/adb";
import { deviceLogCaptureBlueprint, LogBuffer } from "../src/blueprints/device-log-capture";
import { createDeviceLogsStartTool } from "../src/tools/device-logs/device-logs-start";
import { createDeviceLogsTool } from "../src/tools/device-logs/device-logs";
import { createDeviceLogsStopTool } from "../src/tools/device-logs/device-logs-stop";
import { __resetTypedSecretsForTesting, noteTypedSecrets } from "../src/utils/typed-secrets";

class FakeLogProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((sig?: NodeJS.Signals) => {
    this.signalCode = sig ?? "SIGTERM";
    this.emit("exit", null, this.signalCode);
    this.emit("close", null, this.signalCode);
    return true;
  });

  print(...lines: string[]): void {
    for (const line of lines) this.stdout.write(`${line}\n`);
  }
}

let processes: FakeLogProcess[];
let deviceNumber = 0;
let UDID: string;

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function tools() {
  const registry = new Registry();
  registry.registerBlueprint(deviceLogCaptureBlueprint);
  return {
    start: createDeviceLogsStartTool(registry),
    read: createDeviceLogsTool(registry),
    stop: createDeviceLogsStopTool(registry),
  };
}

async function startWithHeader(start: ReturnType<typeof tools>["start"], grep?: string) {
  const spawned = processes.length;
  const started = start.execute({}, { udid: UDID, grep });
  await vi.waitFor(() => expect(processes.length).toBe(spawned + 1));
  processes.at(-1)!.print("Timestamp               Ty Process[PID:TID]");
  return started;
}

beforeEach(() => {
  processes = [];
  UDID = `AAAAAAAA-BBBB-CCCC-DDDD-${String(++deviceNumber).padStart(12, "0")}`;
  vi.mocked(spawn).mockImplementation((() => {
    const child = new FakeLogProcess();
    processes.push(child);
    return child;
  }) as never);
});

afterEach(() => {
  vi.clearAllMocks();
  __resetTypedSecretsForTesting();
});

describe("LogBuffer", () => {
  it("keeps cursors stable while it trims, and counts lines lost before `since`", () => {
    const buffer = new LogBuffer(0, 3);
    for (let i = 0; i < 6; i++) buffer.append(`line ${i}`);

    expect(buffer.cursor()).toBe(6);
    const { lines, dropped } = buffer.linesSince(1);
    expect(lines.map((line) => line.text)).toEqual(["line 3", "line 4", "line 5"]);
    expect(lines[0]!.cursor).toBe(3);
    expect(dropped).toBe(2);
  });

  it("continues from the cursor it starts at", () => {
    const buffer = new LogBuffer(40);
    buffer.append("next");
    expect(buffer.linesSince(40).lines).toEqual([{ cursor: 40, text: "next" }]);
  });

  it("drops oldest lines when total characters exceed maxChars while keeping cursors accurate", () => {
    const buffer = new LogBuffer(0, 100, 12);
    buffer.append("12345");
    buffer.append("67890");
    buffer.append("abcde");

    expect(buffer.cursor()).toBe(3);
    const { lines, dropped } = buffer.linesSince(0);
    expect(lines).toEqual([
      { cursor: 1, text: "67890" },
      { cursor: 2, text: "abcde" },
    ]);
    expect(dropped).toBe(1);
  });
});

describe("device-logs tools", () => {
  it("reports that no capture runs on a fresh tool-server", async () => {
    const { read, stop } = tools();

    await expect(read.execute({}, { udid: UDID })).rejects.toThrow(/Call device-logs-start first/);
    await expect(stop.execute({}, { udid: UDID })).resolves.toEqual({ stopped: false });
  });

  it("starts once the log process prints, and leaves out that first line", async () => {
    const { start, read } = tools();

    const { cursor } = await startWithHeader(start);
    processes[0]!.print("app: hello");
    await flush();

    expect(cursor).toBe(0);
    await expect(read.execute({}, { udid: UDID, since: cursor })).resolves.toEqual({
      lines: ["app: hello"],
      cursor: 1,
    });
  });

  it("fails the start with the log process's error when it exits first", async () => {
    const { start } = tools();

    const started = start.execute({}, { udid: UDID });
    await vi.waitFor(() => expect(processes.length).toBe(1));
    processes[0]!.emit("exit", 1, null);
    processes[0]!.stderr.write("Unable to lookup in current state: Shutdown\n");
    await flush();
    processes[0]!.emit("close", 1, null);

    await expect(started).rejects.toThrow(/exited \(code 1\).*Shutdown/);
  });

  it("fails the start instead of crashing when the log process cannot spawn", async () => {
    const { start } = tools();

    const started = start.execute({}, { udid: UDID });
    await vi.waitFor(() => expect(processes.length).toBe(1));
    processes[0]!.emit("error", Object.assign(new Error("spawn xcrun ENOENT"), { code: "ENOENT" }));

    await expect(started).rejects.toThrow(/failed to start: spawn xcrun ENOENT/);
  });

  it("continues the cursor count when another `grep` restarts the capture", async () => {
    const { start, read } = tools();

    await startWithHeader(start);
    processes[0]!.print("one", "two");
    await flush();
    const { cursor } = await startWithHeader(start, "three");
    processes[1]!.print("three");
    await flush();

    expect(cursor).toBe(2);
    await expect(read.execute({}, { udid: UDID, since: 1 })).resolves.toEqual({
      lines: ["three"],
      cursor: 3,
      dropped: 1,
    });
  });

  it("pages oldest first from `since`, so omitted lines come in the next read", async () => {
    const { start, read } = tools();

    await startWithHeader(start);
    processes[0]!.print("a", "b", "c");
    await flush();

    const first = await read.execute({}, { udid: UDID, since: 0, limit: 2 });
    expect(first).toEqual({ lines: ["a", "b"], cursor: 2, omitted: 1 });
    const second = await read.execute({}, { udid: UDID, since: first.cursor, limit: 2 });
    expect(second).toEqual({ lines: ["c"], cursor: 3 });
    const newest = await read.execute({}, { udid: UDID, limit: 2 });
    expect(newest).toEqual({ lines: ["b", "c"], cursor: 3, omitted: 1 });
  });

  it("shows a secret the client sent as its placeholder and does not match `grep` on its value", async () => {
    const { start, read } = tools();
    const ctx = { clientSecrets: new Map([["LOG_PW", "Hunter2-log"]]) } as never;

    await startWithHeader(start);
    processes[0]!.print("login password=Hunter2-log");
    await flush();

    await expect(read.execute({}, { udid: UDID, since: 0 }, ctx)).resolves.toEqual({
      lines: ["login password={{secret:LOG_PW}}"],
      cursor: 1,
    });
    await expect(read.execute({}, { udid: UDID, since: 0, grep: "Hunter2" }, ctx)).resolves.toEqual(
      {
        lines: [],
        cursor: 1,
      }
    );
  });

  it("redacts the start of a secret that `log stream` cut, and leaves the line's time and IDs as logged", async () => {
    const { start, read } = tools();
    const ctx = {
      clientSecrets: new Map([
        ["PW", "Hunter2-log"],
        ["CODE", "2026"],
        ["PID", "9017"],
        ["TAG", "Probe"],
      ]),
    } as never;
    const iosHeader = "2026-12-16 13:30:35.771 Df {{secret:TAG}}[9017:2026] ";
    const logcatHeader = "12-16 13:30:35.771  9017  9017 I {{secret:TAG}}   : ";

    await startWithHeader(start);
    processes[0]!.print(
      "2026-12-16 13:30:35.771 Df Probe[9017:2026] (Foundation) zzz pw=Hunt<…>",
      "12-16 13:30:35.771  9017  9017 I Probe   : code 2026 pid 9017"
    );
    await flush();

    const ios = `${iosHeader}(Foundation) zzz pw={{secret:PW}}<…>`;
    const logcat = `${logcatHeader}code {{secret:CODE}} pid {{secret:PID}}`;
    await expect(
      read.execute({}, { udid: UDID, since: 0, grep: "^2026-12-16 .*pw=" }, ctx)
    ).resolves.toEqual({ lines: [ios], cursor: 2 });
    await expect(read.execute({}, { udid: UDID, since: 0 }, ctx)).resolves.toEqual({
      lines: [ios, logcat],
      cursor: 2,
    });
  });

  it("counts the read's character budget on the redacted lines", async () => {
    const { start, read } = tools();
    const ctx = { clientSecrets: new Map([["CODE", "2026"]]) } as never;

    await startWithHeader(start);
    processes[0]!.print(...Array.from({ length: 200 }, () => "2026 ".repeat(50)));
    await flush();

    const { lines, omitted } = await read.execute({}, { udid: UDID, since: 0 }, ctx);
    expect(lines.join("").length).toBeLessThanOrEqual(50_000);
    expect(lines[0]).toMatch(/^\{\{secret:CODE\}\} /);
    expect(omitted).toBeGreaterThan(0);
  });

  it("keeps a line by the start `grep` only where the placeholder matches", async () => {
    const { start, read } = tools();
    noteTypedSecrets(UDID, [{ name: "LOG_PW", value: "Hunter2-log" }]);

    await startWithHeader(start, "password=H");
    processes[0]!.print("login password=Hunter2-log");
    await flush();

    await expect(read.execute({}, { udid: UDID, since: 0 })).resolves.toEqual({
      lines: [],
      cursor: 0,
    });
  });

  it("clears only the lines a paged read returned", async () => {
    const { start, read } = tools();

    await startWithHeader(start);
    processes[0]!.print("a", "b", "c");
    await flush();

    const first = await read.execute({}, { udid: UDID, since: 0, limit: 2, clear: true });
    expect(first.cursor).toBe(2);
    await expect(read.execute({}, { udid: UDID, since: first.cursor })).resolves.toEqual({
      lines: ["c"],
      cursor: 3,
    });
  });

  it("anchors logcat on a line it logs after reading the clock, and starts once that line arrives", async () => {
    const { start, read } = tools();
    const serial = `emulator-${5500 + deviceNumber}`;

    let started = false;
    const starting = start.execute({}, { udid: serial }).then((result) => {
      started = true;
      return result;
    });
    await vi.waitFor(() => expect(processes.length).toBe(1));
    const shellCommand = vi.mocked(adbShell).mock.calls[0]![1];
    const marker = /^date \+%s\.%N; log -t argent (device-logs-start \S+)$/.exec(shellCommand)?.[1];
    expect(marker).toBeDefined();
    expect(vi.mocked(spawn).mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["logcat", "-T", "1797354234.828271525"])
    );

    processes[0]!.print("--------- beginning of main", "12-15 18:03:54.858  9017  9017 I App: hi");
    await flush();
    expect(started).toBe(false);

    processes[0]!.print(`12-15 18:03:54.860  9020  9020 I argent  : ${marker}`);
    const { cursor } = await starting;
    processes[0]!.print("12-15 18:03:54.900  9017  9017 I App: there");
    await flush();
    await expect(read.execute({}, { udid: serial, since: 0 })).resolves.toEqual({
      lines: [
        "12-15 18:03:54.858  9017  9017 I App: hi",
        "12-15 18:03:54.900  9017  9017 I App: there",
      ],
      cursor: 2,
    });
    expect(cursor).toBe(1);
  });

  it("starts on the anchor line of toolbox `log`, which ends the message with a space", async () => {
    const { start } = tools();
    const serial = `emulator-${5500 + deviceNumber}`;

    const starting = start.execute({}, { udid: serial });
    await vi.waitFor(() => expect(processes.length).toBe(1));
    const marker = vi.mocked(adbShell).mock.calls[0]![1].split("log -t argent ")[1];
    processes[0]!.print(`12-15 18:03:54.860  9020  9020 I argent  : ${marker} `);

    await expect(starting).resolves.toEqual({ cursor: 0 });
  });

  it("starts without the anchor line when the device does not show it, and keeps logcat's lines", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { start, read } = tools();
      const serial = `emulator-${5500 + deviceNumber}`;

      let started = false;
      const starting = start.execute({}, { udid: serial }).then((result) => {
        started = true;
        return result;
      });
      await vi.waitFor(() => expect(processes.length).toBe(1));
      processes[0]!.print("12-15 18:03:54.858  9017  9017 W App: careful");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(started).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(starting).resolves.toEqual({ cursor: 1 });
      processes[0]!.print("12-15 18:03:57.900  9017  9017 E App: failed");
      await vi.advanceTimersByTimeAsync(10);
      await expect(read.execute({}, { udid: serial, since: 0 })).resolves.toEqual({
        lines: [
          "12-15 18:03:54.858  9017  9017 W App: careful",
          "12-15 18:03:57.900  9017  9017 E App: failed",
        ],
        cursor: 2,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails an iOS start whose `log stream` prints no header within 30 s", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { start } = tools();

      const starting = start.execute({}, { udid: UDID });
      const failed = expect(starting).rejects.toThrow(/printed nothing within 30000 ms/);
      await vi.waitFor(() => expect(processes.length).toBe(1));
      await vi.advanceTimersByTimeAsync(30_000);

      await failed;
      expect(processes[0]!.kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails the start when logcat exits at once", async () => {
    const { start } = tools();
    const serial = `emulator-${5500 + deviceNumber}`;

    const started = start.execute({}, { udid: serial });
    await vi.waitFor(() => expect(processes.length).toBe(1));
    processes[0]!.stderr.write("logcat: invalid time\n");
    await flush();
    processes[0]!.emit("close", 1, null);

    await expect(started).rejects.toThrow(/exited \(code 1\).*invalid time/);
  });

  it("redacts secrets at ingest so removing an env secret before read cannot leak buffered lines", async () => {
    const prev = process.env.ARGENT_SECRET_INGEST_TEST;
    process.env.ARGENT_SECRET_INGEST_TEST = "IngestSecretValue99";
    try {
      const { start, read } = tools();
      await startWithHeader(start);
      processes[0]!.print("token=IngestSecretValue99");
      await flush();

      delete process.env.ARGENT_SECRET_INGEST_TEST;

      await expect(read.execute({}, { udid: UDID, since: 0 })).resolves.toEqual({
        lines: ["token={{secret:INGEST_TEST}}"],
        cursor: 1,
      });
    } finally {
      if (prev === undefined) delete process.env.ARGENT_SECRET_INGEST_TEST;
      else process.env.ARGENT_SECRET_INGEST_TEST = prev;
    }
  });

  it("redacts a multi-line secret when its full sequence appears, without false positives on other keys or shadowing exact secrets", async () => {
    const { start, read } = tools();
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const ctx = {
      clientSecrets: new Map([
        ["TLS_KEY", pem],
        ["PAIR_A", "line-one-value\nSHAREDTOKEN123"],
        ["EXACT_B", "SHAREDTOKEN123"],
      ]),
    } as never;

    await startWithHeader(start);
    processes[0]!.print(
      // A different PEM key shares armor lines and must not be tagged as TLS_KEY.
      "12-16 13:30:35.700  9017  9017 I App: -----BEGIN PRIVATE KEY-----",
      "12-16 13:30:35.701  9017  9017 I App: DIFFERENT_KEY_BODY_999999999",
      "12-16 13:30:35.702  9017  9017 I App: -----END PRIVATE KEY-----",
      // The actual TLS_KEY logged across lines (with an interleaved system line).
      "12-16 13:30:35.771  9017  9017 I App: key=-----BEGIN PRIVATE KEY-----",
      "12-16 13:30:35.772  1000  1000 D Sys: unrelated noise",
      "12-16 13:30:35.773  9017  9017 I App: MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
      "12-16 13:30:35.774  9017  9017 I App: -----END PRIVATE KEY----- done",
      // Standalone SHAREDTOKEN123 resolves to EXACT_B, not PAIR_A.
      "12-16 13:30:35.775  9017  9017 I App: token=SHAREDTOKEN123"
    );
    await flush();

    await expect(read.execute({}, { udid: UDID, since: 0 }, ctx)).resolves.toEqual({
      lines: [
        "12-16 13:30:35.700  9017  9017 I App: -----BEGIN PRIVATE KEY-----",
        "12-16 13:30:35.701  9017  9017 I App: DIFFERENT_KEY_BODY_999999999",
        "12-16 13:30:35.702  9017  9017 I App: -----END PRIVATE KEY-----",
        "12-16 13:30:35.771  9017  9017 I App: key={{secret:TLS_KEY}}",
        "12-16 13:30:35.772  1000  1000 D Sys: unrelated noise",
        "12-16 13:30:35.773  9017  9017 I App: {{secret:TLS_KEY}}",
        "12-16 13:30:35.774  9017  9017 I App: {{secret:TLS_KEY}} done",
        "12-16 13:30:35.775  9017  9017 I App: token={{secret:EXACT_B}}",
      ],
      cursor: 8,
    });
  });

  it("redacts a multi-line env secret at ingest so removing it before read cannot leak buffered lines", async () => {
    const prev = process.env.ARGENT_SECRET_MULTILINE_INGEST;
    process.env.ARGENT_SECRET_MULTILINE_INGEST = "first-secret-line\nsecond-secret-line";
    try {
      const { start, read } = tools();
      await startWithHeader(start);
      processes[0]!.print(
        "12-16 13:30:35.800  9017  9017 I App: first-secret-line",
        "12-16 13:30:35.801  9017  9017 I App: second-secret-line"
      );
      await flush();

      delete process.env.ARGENT_SECRET_MULTILINE_INGEST;

      await expect(read.execute({}, { udid: UDID, since: 0 })).resolves.toEqual({
        lines: [
          "12-16 13:30:35.800  9017  9017 I App: {{secret:MULTILINE_INGEST}}",
          "12-16 13:30:35.801  9017  9017 I App: {{secret:MULTILINE_INGEST}}",
        ],
        cursor: 2,
      });
    } finally {
      if (prev === undefined) delete process.env.ARGENT_SECRET_MULTILINE_INGEST;
      else process.env.ARGENT_SECRET_MULTILINE_INGEST = prev;
    }
  });

  it("clamps oversized lines and redacts a secret split across the truncation point", async () => {
    const { start, read } = tools();
    noteTypedSecrets(UDID, [{ name: "BIG_TOKEN", value: "SecretTailValue12345" }]);

    await startWithHeader(start);
    processes[0]!.print("x".repeat(16_375) + "SecretTailValue12345");
    await flush();

    const { lines } = await read.execute({}, { udid: UDID, since: 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("{{secret:BIG_TOKEN}}<…>")).toBe(true);
    expect(lines[0]).not.toContain("SecretTail");
  });

  it("bounds an oversized chunk without a newline immediately and resumes on the next line", async () => {
    const { start, read } = tools();

    await startWithHeader(start);
    processes[0]!.stdout.write("a".repeat(20_000));
    await flush();

    const first = await read.execute({}, { udid: UDID, since: 0 });
    expect(first.lines).toHaveLength(1);
    expect(first.lines[0]!.length).toBe(16_384);
    expect(first.lines[0]!.endsWith("<…>")).toBe(true);

    processes[0]!.stdout.write("overflow-tail\nafter-newline\n");
    await flush();
    await expect(read.execute({}, { udid: UDID, since: first.cursor })).resolves.toEqual({
      lines: ["after-newline"],
      cursor: 2,
    });
  });

  it("shares captures and cursors across case variants of an iOS UDID", async () => {
    const { start, read, stop } = tools();
    await startWithHeader(start);
    processes[0]!.print("hello from upper");
    await flush();

    const lower = UDID.toLowerCase();
    await expect(read.execute({}, { udid: lower, since: 0 })).resolves.toEqual({
      lines: ["hello from upper"],
      cursor: 1,
    });
    await expect(stop.execute({}, { udid: lower })).resolves.toEqual({ stopped: true });

    const restarted = start.execute({}, { udid: lower });
    await vi.waitFor(() => expect(processes.length).toBe(2));
    processes[1]!.print("Timestamp               Ty Process[PID:TID]");
    await expect(restarted).resolves.toEqual({ cursor: 1 });
  });

  it("strips ADB_TRACE when spawning logcat and uses detached process groups on POSIX", async () => {
    const prev = process.env.ADB_TRACE;
    process.env.ADB_TRACE = "all";
    try {
      const { start } = tools();
      const serial = `emulator-${5500 + deviceNumber}`;

      const starting = start.execute({}, { udid: serial });
      await vi.waitFor(() => expect(processes.length).toBe(1));
      const marker = vi.mocked(adbShell).mock.calls[0]![1].split("log -t argent ")[1];
      processes[0]!.print(`12-15 18:03:54.860  9020  9020 I argent  : ${marker}`);
      await starting;

      const spawnOpts = vi.mocked(spawn).mock.calls[0]![2] as {
        detached?: boolean;
        env?: NodeJS.ProcessEnv;
      };
      expect(spawnOpts.env?.ADB_TRACE).toBeUndefined();
      if (process.platform !== "win32") expect(spawnOpts.detached).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ADB_TRACE;
      else process.env.ADB_TRACE = prev;
    }
  });

  it("escalates to SIGKILL and destroys streams when a log process ignores SIGTERM on stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { start, stop } = tools();
      await startWithHeader(start);

      const wedged = processes[0]!;
      wedged.kill = vi.fn(() => true);

      let stopped = false;
      const stopping = stop.execute({}, { udid: UDID }).then((result) => {
        stopped = true;
        return result;
      });
      await Promise.resolve();
      expect(wedged.kill).toHaveBeenCalledWith("SIGTERM");
      expect(wedged.stdout.destroyed).toBe(true);
      expect(wedged.stderr.destroyed).toBe(true);
      expect(stopped).toBe(false);

      await vi.advanceTimersByTimeAsync(2_000);
      await expect(stopping).resolves.toEqual({ stopped: true });
      expect(wedged.kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("signals the process group on stop and escalates to group SIGKILL when a detached child has a pid", async () => {
    if (process.platform === "win32") return;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { start, stop } = tools();
      await startWithHeader(start);

      const wedged = processes[0]! as FakeLogProcess & { pid?: number };
      wedged.pid = 42_424;

      const stopping = stop.execute({}, { udid: UDID });
      await Promise.resolve();
      expect(killSpy).toHaveBeenCalledWith(-42_424, "SIGTERM");

      await vi.advanceTimersByTimeAsync(2_000);
      await expect(stopping).resolves.toEqual({ stopped: true });
      expect(killSpy).toHaveBeenCalledWith(-42_424, "SIGKILL");
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps group SIGKILL armed when the leader exits/closes while a descendant remains alive", async () => {
    if (process.platform === "win32") return;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { start, stop } = tools();
      await startWithHeader(start);

      const leader = processes[0]! as FakeLogProcess & { pid?: number };
      leader.pid = 42_425;

      const stopping = stop.execute({}, { udid: UDID });
      await Promise.resolve();
      // Leader exits and closes right after SIGTERM, while process.kill(-pid, 0)
      // still succeeds because a descendant remains in the process group.
      leader.emit("exit", null, "SIGTERM");
      leader.emit("close", null, "SIGTERM");
      await expect(stopping).resolves.toEqual({ stopped: true });
      expect(killSpy).toHaveBeenCalledWith(-42_425, "SIGTERM");
      expect(killSpy).not.toHaveBeenCalledWith(-42_425, "SIGKILL");

      await vi.advanceTimersByTimeAsync(2_000);
      expect(killSpy).toHaveBeenCalledWith(-42_425, "SIGKILL");
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("aborts startup immediately when the factory signal aborts even if the child ignores SIGTERM", async () => {
    const controller = new AbortController();
    const device = { id: UDID, name: "Sim", platform: "ios" as const, kind: "simulator" as const };
    const started = deviceLogCaptureBlueprint.factory({}, UDID, { device }, controller.signal);
    await vi.waitFor(() => expect(processes.length).toBe(1));
    processes[0]!.kill = vi.fn(() => true);
    controller.abort();

    await expect(started).rejects.toThrow(/stopped while it started/);
    expect(processes[0]!.kill).toHaveBeenCalledWith("SIGTERM");
    expect(processes[0]!.stdout.destroyed).toBe(true);
  });
});
