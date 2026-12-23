import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  TypedEventEmitter,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { adbArgv, adbShell, envWithoutAdbTrace } from "../utils/adb";
import { appSecrets, createCachedAppSecretRedactor } from "../utils/app-secrets";
import type { SecretRedactor } from "../utils/secrets";
import { receivedSecretsVersion } from "../utils/received-secrets";
import { typedSecretsVersion } from "../utils/typed-secrets";
import { resolveAndroidBinary } from "../utils/android-binary";
import { simctlArgsForUdid } from "../utils/ios-device-sets";
import { resolveVegaBridge, vegaShell } from "../utils/vega-bridge";
import { resolveVegaTarget } from "../utils/vega-target";

export const DEVICE_LOG_CAPTURE_NAMESPACE = "DeviceLogCapture";

const MAX_BUFFERED_LINES = 20_000;
const MAX_BUFFERED_CHARS = 8_000_000;
const MAX_LINE_CHARS = 16_384;

const START_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 2_000;

/** How long an Android start waits for its anchor line before it starts without it. */
const ANCHOR_TIMEOUT_MS = 3_000;

const LOGCAT_DIVIDER = /^-{9} beginning of /;

const LOG_STREAM_HEADER = /^Timestamp\s+Ty\s/;

const LOG_STREAM_PREFIX =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ [A-Z][a-z]? {1,2})([^[]*?)(\[\d+:[0-9a-f]+\](?: |$))/;

const LOGCAT_PREFIX = /^(\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+ [A-Z] )(.*?)(: )/;

const CUT_MARKER = "<…>";
const MAX_MULTILINE_INTERLEAVE = 16;
const MULTILINE_CACHE_TTL_MS = 1_000;

interface MultilineSecret {
  name: string;
  valueLength: number;
  parts: string[];
}

const LOG_STREAM_STREAM_RE =
  /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+ ([A-Z][a-z]?)\s+([^[]*?\[\d+:[0-9a-f]+\])/;
const LOGCAT_STREAM_RE = /^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(\d+\s+\d+\s+[A-Z]\s+.*?): $/;

function splitLogLine(text: string): { prefix: string; stream: string; body: string } {
  const header = LOG_STREAM_PREFIX.exec(text) ?? LOGCAT_PREFIX.exec(text);
  if (!header) return { prefix: "", stream: "", body: text };
  const prefix = header[0];
  const streamMatch = LOG_STREAM_STREAM_RE.exec(prefix) ?? LOGCAT_STREAM_RE.exec(prefix);
  const stream = streamMatch ? streamMatch.slice(1).join(" ").replace(/\s+/g, " ").trim() : "";
  return { prefix, stream, body: text.slice(prefix.length) };
}

function multilineSecretsOf(
  secrets: ReadonlyArray<{ name: string; value: string }>,
  transformPart?: (part: string) => string
): MultilineSecret[] {
  const byValue = new Map<string, MultilineSecret>();
  for (const { name, value } of secrets) {
    if (!/[\r\n]/.test(value) || byValue.has(value)) continue;
    // Empty log lines are skipped on ingest, so ignore blank lines inside a
    // multi-line secret (such as PEM chains separated by `\n\n`).
    const rawParts = value.split(/\r?\n/).filter((p) => p.length > 0);
    if (rawParts.length < 2) continue;
    const parts = transformPart ? rawParts.map(transformPart) : rawParts;
    byValue.set(value, { name, valueLength: value.length, parts });
  }
  return [...byValue.values()].sort(
    (a, b) => b.valueLength - a.valueLength || (a.name < b.name ? -1 : +(a.name > b.name))
  );
}

function createCachedMultilineSecrets(getRedactor: () => SecretRedactor): () => MultilineSecret[] {
  let cached: MultilineSecret[] | undefined;
  let cachedAt = 0;
  let cachedReceivedVersion = -1;
  let cachedTypedVersion = -1;
  return () => {
    const now = Date.now();
    const recVer = receivedSecretsVersion();
    const typVer = typedSecretsVersion();
    if (
      cached !== undefined &&
      recVer === cachedReceivedVersion &&
      typVer === cachedTypedVersion &&
      now - cachedAt < MULTILINE_CACHE_TTL_MS
    ) {
      return cached;
    }
    const redact = getRedactor();
    cached = multilineSecretsOf(appSecrets(), (part) => redact(part));
    cachedAt = now;
    cachedReceivedVersion = recVer;
    cachedTypedVersion = typVer;
    return cached;
  };
}

/**
 * Redacts multi-line secrets in place only when their full sequence of lines
 * appears in order (allowing up to `MAX_MULTILINE_INTERLEAVE` unrelated lines
 * between consecutive secret lines). Shared boilerplate such as PEM headers or
 * JSON keys never redacts on another key, and fragments never shadow an exact
 * single-line secret.
 */
export function redactMultilineSecrets(
  secrets: ReadonlyArray<{ name: string; value: string }>,
  lines: string[]
): boolean {
  return redactCompiledMultilineSecrets(multilineSecretsOf(secrets), lines);
}

function redactCompiledMultilineSecrets(
  multi: readonly MultilineSecret[],
  lines: string[]
): boolean {
  if (multi.length === 0 || lines.length < 2) return false;
  const split = lines.map(splitLogLine);
  let changed = false;
  for (const { name, parts } of multi) {
    const placeholder = `{{secret:${name}}}`;
    const first = parts[0]!;
    for (let i = 0; i < split.length; i++) {
      if (first.length === 0 || !split[i]!.body.endsWith(first)) continue;
      const stream = split[i]!.stream;
      const matched = [i];
      let cursor = i + 1;
      let ok = true;
      for (let p = 1; p < parts.length; p++) {
        const part = parts[p]!;
        const isLast = p === parts.length - 1;
        const limit = Math.min(split.length, cursor + MAX_MULTILINE_INTERLEAVE + 1);
        let found = -1;
        for (let j = cursor; j < limit; j++) {
          const candidate = split[j]!;
          // Allow unrelated log streams to interleave, but require the next line
          // from the same stream (or an immediately following bare continuation
          // line from `log stream`) to match directly.
          const sameStream =
            candidate.stream === stream ||
            (stream !== "" && candidate.stream === "" && j === cursor);
          if (!sameStream) continue;
          const matches = isLast
            ? part.length > 0 && candidate.body.startsWith(part)
            : candidate.body === part;
          if (matches) found = j;
          break;
        }
        if (found === -1) {
          ok = false;
          break;
        }
        matched.push(found);
        cursor = found + 1;
      }
      if (!ok) continue;
      for (let p = 0; p < parts.length; p++) {
        const idx = matched[p]!;
        const part = parts[p]!;
        const entry = split[idx]!;
        const nextBody =
          p === 0
            ? entry.body.slice(0, entry.body.length - part.length) + placeholder
            : p === parts.length - 1
              ? placeholder + entry.body.slice(part.length)
              : placeholder;
        entry.body = nextBody;
        lines[idx] = entry.prefix + nextBody;
        changed = true;
      }
    }
  }
  return changed;
}

/** Where the next capture on a device continues counting, so an older cursor never skips lines. */
const nextCursorByDevice = new Map<string, number>();

export function deviceLogCaptureRef(
  device: DeviceInfo,
  filter?: string
): {
  urn: string;
  options: { device: DeviceInfo; filter?: string };
} {
  return {
    urn: `${DEVICE_LOG_CAPTURE_NAMESPACE}:${device.id}`,
    options: { device, filter },
  };
}

/**
 * Splits a readable stream into lines while bounding buffered bytes even when a
 * process emits megabytes without a newline.
 */
class BoundedLineReader extends EventEmitter {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private discarding = false;
  private closed = false;

  constructor(
    private readonly stream: Readable,
    private readonly maxLineChars = MAX_LINE_CHARS
  ) {
    super();
    this.stream.on("data", this.onData);
    this.stream.on("end", this.onEnd);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stream.off("data", this.onData);
    this.stream.off("end", this.onEnd);
    this.pending = "";
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.closed) return;
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.consume(text);
  };

  private readonly onEnd = (): void => {
    if (this.closed) return;
    const tail = this.decoder.end();
    if (tail) this.consume(tail);
    if (!this.discarding && this.pending.length > 0) {
      const line = this.pending.endsWith("\r") ? this.pending.slice(0, -1) : this.pending;
      this.pending = "";
      this.emit("line", line);
    }
    this.close();
  };

  private consume(text: string): void {
    let offset = 0;
    while (offset < text.length && !this.closed) {
      const nl = text.indexOf("\n", offset);
      if (this.discarding) {
        if (nl === -1) return;
        this.discarding = false;
        offset = nl + 1;
        continue;
      }
      if (nl !== -1) {
        const segment = text.slice(offset, nl);
        const raw = this.pending + segment;
        this.pending = "";
        offset = nl + 1;
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        this.emit("line", clampLine(line, this.maxLineChars));
      } else {
        this.pending += text.slice(offset);
        offset = text.length;
        if (this.pending.length > this.maxLineChars) {
          const line = clampLine(this.pending, this.maxLineChars);
          this.pending = "";
          this.discarding = true;
          this.emit("line", line);
        }
      }
    }
  }
}

function clampLine(text: string, maxChars = MAX_LINE_CHARS): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - CUT_MARKER.length) + CUT_MARKER;
}

function redactMessage(redact: SecretRedactor, message: string): string {
  if (!message.endsWith(CUT_MARKER)) return redact(message);
  return redact(message.slice(0, -CUT_MARKER.length), { cut: true }) + CUT_MARKER;
}

/**
 * `text` with each secret value as its placeholder, leaving the line's own
 * time, level, and IDs as logged so a short secret cannot replace them.
 */
export function redactLogLine(redact: SecretRedactor, text: string): string {
  const header = LOG_STREAM_PREFIX.exec(text) ?? LOGCAT_PREFIX.exec(text);
  if (!header) return redactMessage(redact, text);
  const [prefix, before, name, after] = header;
  return before + redact(name) + after + redactMessage(redact, text.slice(prefix.length));
}

export interface LogLine {
  cursor: number;
  text: string;
}

export interface DeviceLogCaptureApi {
  cursor(): number;
  linesSince(since: number): { lines: LogLine[]; dropped: number };
  clearBefore(cursor: number): void;
  exitReason(): string | undefined;
  filter(): string | undefined;
}

/**
 * Keeps up to `capacity` lines and `maxChars` total characters with O(1)
 * amortized trimming via a head index, compacting only periodically.
 */
export class LogBuffer {
  private lines: string[] = [];
  private head = 0;
  private firstCursor: number;
  private totalChars = 0;

  constructor(
    startCursor = 0,
    private readonly capacity = MAX_BUFFERED_LINES,
    private readonly maxChars = MAX_BUFFERED_CHARS
  ) {
    this.firstCursor = startCursor;
  }

  private count(): number {
    return this.lines.length - this.head;
  }

  append(text: string): void {
    this.lines.push(text);
    this.totalChars += text.length;
    if (this.count() > this.capacity) {
      this.dropFirst(this.count() - this.capacity);
    }
    if (this.totalChars > this.maxChars && this.count() > 1) {
      let drop = 0;
      let droppedChars = 0;
      while (this.count() - drop > 1 && this.totalChars - droppedChars > this.maxChars) {
        droppedChars += this.lines[this.head + drop]!.length;
        drop++;
      }
      this.dropFirst(drop);
    }
  }

  cursor(): number {
    return this.firstCursor + this.count();
  }

  linesSince(since: number): { lines: LogLine[]; dropped: number } {
    const start = Math.max(since, this.firstCursor);
    const lines = this.lines
      .slice(this.head + (start - this.firstCursor))
      .map((text, i) => ({ cursor: start + i, text }));
    return { lines, dropped: Math.max(0, this.firstCursor - since) };
  }

  clearBefore(cursor: number): void {
    this.dropFirst(Math.min(cursor, this.cursor()) - this.firstCursor);
  }

  redactTail(multi: readonly MultilineSecret[]): void {
    if (multi.length === 0 || this.count() < 2) return;
    const latestBody = splitLogLine(this.lines.at(-1)!).body;
    const candidates = multi.filter((s) => latestBody.startsWith(s.parts.at(-1)!));
    if (candidates.length === 0) return;
    const maxSpan = Math.max(
      ...candidates.map((s) => s.parts.length + (s.parts.length - 1) * MAX_MULTILINE_INTERLEAVE)
    );
    const start = this.lines.length - Math.min(this.count(), maxSpan);
    const slice = this.lines.slice(start);
    if (!redactCompiledMultilineSecrets(candidates, slice)) return;
    for (let i = 0; i < slice.length; i++) {
      const prev = this.lines[start + i]!;
      const next = slice[i]!;
      if (prev !== next) {
        this.totalChars += next.length - prev.length;
        this.lines[start + i] = next;
      }
    }
  }

  private dropFirst(count: number): void {
    if (count <= 0) return;
    const actual = Math.min(count, this.count());
    for (let i = 0; i < actual; i++) this.totalChars -= this.lines[this.head + i]!.length;
    this.head += actual;
    this.firstCursor += actual;
    if (this.head >= this.capacity || (this.head >= 1_024 && this.head * 2 >= this.lines.length)) {
      this.lines = this.lines.slice(this.head);
      this.head = 0;
    }
  }
}

interface LogCommand {
  command: string;
  args: string[];
  /** The line that shows the stream is attached. The capture leaves it out. */
  isStartLine: (text: string) => boolean;
  /** How long the start waits for that line. */
  startTimeoutMs: number;
  /** Whether the start fails when that line does not arrive in time, or starts without it. */
  requiresStartLine: boolean;
  /**
   * Ends the device side of the stream after the host process is gone, for a
   * stream the device does not end with its client. Best effort.
   */
  stopOnDevice?: () => Promise<void>;
}

/**
 * Starts logcat at the device's own clock, after logging a line of our own.
 * logd anchors a `-T` reader on the first buffered line at or after that time;
 * with none, it skips new lines for seconds. Our line is that anchor, and its
 * arrival shows the stream is live. A device that filters the line out (a
 * `log.tag` property or `ANDROID_LOG_TAGS` above info) still gets a capture,
 * started without it.
 */
async function androidLogCommand(device: DeviceInfo): Promise<LogCommand> {
  const adb = await resolveAndroidBinary("adb");
  if (!adb) throw new Error("`adb` not found on PATH or under `$ANDROID_HOME/platform-tools`.");
  const marker = `device-logs-start ${randomUUID()}`;
  const clock = await adbShell(device.id, `date +%s.%N; log -t argent ${marker}`, {
    timeoutMs: 10_000,
  });
  return {
    command: adb,
    args: adbArgv(["-s", device.id, "logcat", "-v", "threadtime", "-T", logcatStartTime(clock)]),
    // Toolbox `log` (Android 7 and older) ends the message with a space.
    isStartLine: (text) => text.includes(marker),
    startTimeoutMs: ANCHOR_TIMEOUT_MS,
    requiresStartLine: false,
  };
}

function logcatStartTime(dateOutput: string): string {
  const match = /^(\d+)(\.\d+)?/.exec(dateOutput.trim());
  if (!match) throw new Error(`Could not read the device clock: ${dateOutput.trim()}`);
  return `${match[1]}${match[2] ?? ".0"}`;
}

/**
 * Follows the Vega system log over adb from now on. The developer-mode shell (the
 * VVD's, and a retail device's) refuses `journalctl` and offers `loggingctl log`,
 * which takes no line count and reads `-S` only as `now`; a shell without
 * `loggingctl` falls back to `journalctl`. A marker on the same stdout, printed 1 s
 * after the follow starts, is the start line, so the start returns once the follow
 * runs: that shell drops `logger` lines, so the device log cannot carry the marker.
 *
 * A device command under `adb shell` without a pty does not end when the host
 * client does: a quiet log never hits the closed pipe. The shell writes its pid,
 * which `exec` hands to the follow, so the stop can end it.
 */
async function vegaLogCommand(device: DeviceInfo): Promise<LogCommand> {
  const bridge = await resolveVegaBridge();
  if (!bridge) throw new Error("Neither `adb` nor the Vega SDK's `vda` was found.");
  const { serial } = await resolveVegaTarget(device.id);
  const id = randomUUID();
  const marker = `device-logs-start ${id}`;
  const pidFile = `/tmp/argent-device-logs-${id}.pid`;
  return {
    command: bridge.path,
    args: [
      "-s",
      serial,
      "shell",
      `echo $$ > ${pidFile}; (sleep 1; echo '${marker}') & ` +
        `if command -v loggingctl >/dev/null 2>&1; ` +
        `then exec loggingctl log -f -o short_precise -S now; ` +
        `else exec journalctl -f -n 0 -o short-precise; fi`,
    ],
    isStartLine: (text) => text.includes(marker),
    startTimeoutMs: ANCHOR_TIMEOUT_MS,
    requiresStartLine: true,
    stopOnDevice: async () => {
      await vegaShell(serial, `kill $(cat ${pidFile}) 2>/dev/null; rm -f ${pidFile}`, {
        timeoutMs: 10_000,
      });
    },
  };
}

async function logCommand(device: DeviceInfo): Promise<LogCommand> {
  if (device.platform === "android") return androidLogCommand(device);
  if (device.platform === "vega") return vegaLogCommand(device);
  const args = await simctlArgsForUdid(device.id, [
    "spawn",
    device.id,
    "log",
    "stream",
    "--style",
    "compact",
  ]);
  return {
    command: "xcrun",
    args,
    isStartLine: (text) => LOG_STREAM_HEADER.test(text),
    startTimeoutMs: START_TIMEOUT_MS,
    requiresStartLine: true,
  };
}

/**
 * Resolves on the stream's start line, or after `startTimeoutMs` when that
 * line is optional; rejects when the process ends, fails to spawn, or prints
 * no required start line.
 */
function waitForStart(
  child: ChildProcess,
  lines: BoundedLineReader,
  { isStartLine, startTimeoutMs, requiresStartLine }: LogCommand,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("The log capture was stopped while it started."));
  }
  return new Promise((resolve, reject) => {
    const onLine = (text: string) => {
      if (isStartLine(text)) finish();
    };
    const onClose = (code: number | null, exitSignal: NodeJS.Signals | null) =>
      finish(new Error(`the log process exited (${exitSignal ?? `code ${code}`})`));
    const onError = (err: Error) =>
      finish(new Error(`the log process failed to start: ${err.message}`));
    const onAbort = () => finish(new Error("The log capture was stopped while it started."));
    const timer = setTimeout(
      () =>
        finish(
          requiresStartLine
            ? new Error(`the log process printed nothing within ${startTimeoutMs} ms`)
            : undefined
        ),
      startTimeoutMs
    );
    const finish = (err?: Error) => {
      clearTimeout(timer);
      child.off("close", onClose);
      child.off("error", onError);
      lines.off("line", onLine);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    child.on("close", onClose);
    child.on("error", onError);
    lines.on("line", onLine);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function safeTest(pattern: RegExp, text: string): boolean {
  try {
    return pattern.test(text);
  } catch {
    return false;
  }
}

export const deviceLogCaptureBlueprint: ServiceBlueprint<DeviceLogCaptureApi, string> = {
  namespace: DEVICE_LOG_CAPTURE_NAMESPACE,

  getURN(deviceId: string) {
    return `${DEVICE_LOG_CAPTURE_NAMESPACE}:${deviceId}`;
  },

  async factory(_deps, _deviceId, options, signal) {
    const device = options?.device as DeviceInfo;
    const filter = options?.filter as string | undefined;
    const pattern = filter === undefined ? undefined : new RegExp(filter, "i");
    const redactor = createCachedAppSecretRedactor();
    const multilineSecrets = createCachedMultilineSecrets(redactor);
    const log = await logCommand(device);
    if (signal?.aborted) throw new Error("The log capture was stopped while it started.");

    const child: ChildProcess = spawn(log.command, log.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env:
        device.platform === "android" || device.platform === "vega"
          ? envWithoutAdbTrace()
          : process.env,
      windowsHide: true,
    });
    const buffer = new LogBuffer(nextCursorByDevice.get(device.id) ?? 0);
    let exitReason: string | undefined;
    let stopping = false;
    let stderr = "";
    const lines = new BoundedLineReader(child.stdout!);

    const cleanupStreams = () => {
      lines.close();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    lines.on("line", (text: string) => {
      if (stopping || !text || LOGCAT_DIVIDER.test(text) || log.isStartLine(text)) return;
      const redacted = redactLogLine(redactor(), text);
      if (pattern === undefined || safeTest(pattern, redacted)) {
        buffer.append(redacted);
        buffer.redactTail(multilineSecrets());
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    child.on("close", (code, exitSignal) => {
      cleanupStreams();
      if (stopping || exitReason) return;
      exitReason = `the log process exited (${exitSignal ?? `code ${code}`}): ${stderr.trim() || "no output"}`;
    });
    child.on("error", (err) => {
      cleanupStreams();
      if (!stopping) exitReason = `the log process failed to start: ${err.message}`;
    });

    const stop = () => {
      if (stopping) return;
      stopping = true;
      cleanupStreams();
      log.stopOnDevice?.().catch(() => {});
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, STOP_GRACE_MS);
      timer.unref();
      child.once("exit", () => clearTimeout(timer));
    };

    try {
      await waitForStart(child, lines, log, signal);
    } catch (err) {
      stop();
      const output = stderr.trim();
      throw new Error(
        `Could not start the log capture on ${device.id}: ${(err as Error).message}${output ? `. ${output}` : ""}`,
        { cause: err }
      );
    }

    const api: DeviceLogCaptureApi = {
      cursor: () => buffer.cursor(),
      linesSince: (since) => buffer.linesSince(since),
      clearBefore: (cursor) => buffer.clearBefore(cursor),
      exitReason: () => exitReason,
      filter: () => filter,
    };

    const dispose = async () => {
      nextCursorByDevice.set(device.id, buffer.cursor());
      stop();
    };

    return { api, dispose, events: new TypedEventEmitter<ServiceEvents>() };
  },
};
