import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
import { promisify } from "node:util";
import { darwinUserDir } from "./darwin-user-dir";
import { settleWithin } from "./timing";
import { PS_BIN } from "./vega-process";

const execFileAsync = promisify(execFile);

const FIRST_ANSWER_MS = 3_000;
const RELEASE_ANSWER_MS = 20_000;
/** Well inside {@link FIRST_ANSWER_MS}: a slower boot probe answers with the claim as it stands. */
const STALE_BOOT_ANSWER_MS = 1_000;
/** An answer sent this long after the take may reach the asker after it gave up and took the device. */
const LATE_ANSWER_MS = FIRST_ANSWER_MS - STALE_BOOT_ANSWER_MS;
const TEARDOWN_DEADLINE_MS = 15_000;
const TOUCH_INTERVAL_MS = 60 * 60_000;
const ENTRY_NAME = /^(\d+)-[0-9a-f]+\.sock$/;

/** When another tool-server's claim on a device ends, as that tool-server reckons it. */
export type Hold =
  { until: "call" } | { until: "idle" | "capture"; inMs: number; untilRelease?: true };

/** What a tool-server knows of its own claims, for another one that asks for a device. */
export interface LeaseHolder {
  /** Drops a claim on `device` whose id now names another boot. */
  dropStaleBoot(device: string): Promise<void>;
  /** How long the live claim on `device`, or a call on it without a session, lasts; undefined without either. */
  holdOf(device: string): Hold | undefined;
  /** Whether a claim of `device` is under way. */
  isTaking(device: string): boolean;
  /** Whether a session holds a live claim on `device`. */
  isClaimed(device: string): boolean;
}

interface Take {
  op: "take";
  device: string;
  nonce: string;
  /** The asker has a live claim on the device, as after {@link DeviceLeases.listenAgainIfRemoved}, or held it before its claim ended. */
  live: boolean;
  sentAt: number;
}
interface Peek {
  op: "peek";
  devices: string[];
}
type Answer =
  | { held: false }
  | { held: true; hold: Hold }
  | { releasing: true }
  | { holds: Record<string, Hold> };

const FREE: Answer = { held: false };

interface Pending {
  kind: "pending";
  yielded: boolean;
  /** This tool-server held the device before its claim ended, so it wins a tie as a live claim does. */
  wasHeld: boolean;
  done: Promise<Hold | undefined>;
}
interface Releasing {
  kind: "releasing";
  done: Promise<void>;
}
type DeviceState = Pending | Releasing | { kind: "held" };

type Reply =
  | { kind: "answer"; value: Record<string, unknown> }
  | { kind: "missing" | "denied" | "gone" | "unanswered" };

/**
 * Device claims shared by the tool-servers of one OS user. Each one that
 * claims a device listens on `<dir>/<pid>-<nonce>.sock`, and before it takes a
 * device it asks every other one for it. A tool-server keeps a device it took
 * until another one asks while no claim on it is live: it then stops its
 * services on the device and hands it over. A dead tool-server's entry is
 * removed by the next one that asks. A tool-server that does not answer holds
 * nothing, as before claims were shared.
 */
export class DeviceLeases {
  private readonly states = new Map<string, DeviceState>();
  /**
   * Devices this tool-server may run services on without holding them: held
   * before {@link listenAgainIfRemoved}, or used by a call without a session.
   * Their services still stop before a hand-over.
   */
  private readonly dropped = new Set<string>();
  private readonly logged = new Set<string>();
  private readonly nonce = randomBytes(4).toString("hex");
  private readonly entryName = `${process.pid}-${this.nonce}.sock`;
  private listening?: Promise<boolean>;
  private server?: net.Server;
  private touchTimer?: NodeJS.Timeout;
  private peekBatch?: { devices: Set<string>; holds: Promise<Map<string, Hold>> };

  constructor(
    private readonly dir: string,
    private readonly holder: LeaseHolder,
    private readonly free: (device: string) => Promise<void>
  ) {}

  /** Takes `devices` for this tool-server, or names the first one another tool-server holds. */
  async take(devices: readonly string[]): Promise<{ device: string; hold: Hold } | undefined> {
    this.listenAgainIfRemoved();
    const sorted = [...devices].sort();
    if (sorted.length > 1) {
      const refusal = await this.firstHeldElsewhere(sorted);
      if (refusal) return refusal;
    }
    for (const device of sorted) {
      const hold = await this.takeOne(device);
      if (hold) return { device, hold };
    }
    return undefined;
  }

  /** Refuses a call on several devices before any holder hands one of them over. */
  private async firstHeldElsewhere(
    devices: readonly string[]
  ): Promise<{ device: string; hold: Hold } | undefined> {
    const holds = await Promise.all(devices.map((device) => this.peek(device)));
    for (const [index, device] of devices.entries()) {
      const hold = holds[index];
      if (hold) return { device, hold };
    }
    return undefined;
  }

  /**
   * How another tool-server holds `device`, without asking it to hand the
   * device over. Peeks made in one turn of the event loop share one request
   * per tool-server, so listing many devices stays within each one's queue.
   * A device this one took is asked about again once nothing here holds it:
   * a call without a session may run on another tool-server meanwhile.
   */
  peek(device: string): Promise<Hold | undefined> {
    if (this.states.get(device)?.kind === "held" && this.holder.holdOf(device)) {
      return Promise.resolve(undefined);
    }
    this.peekBatch ??= this.nextPeekBatch();
    this.peekBatch.devices.add(device);
    return this.peekBatch.holds.then((holds) => holds.get(device));
  }

  /** Lists this tool-server's entry for a call without a session on `devices`, so the others ask it before they take one. */
  async beVisible(devices: readonly string[]): Promise<void> {
    this.listenAgainIfRemoved();
    for (const device of devices) {
      const state = this.states.get(device);
      if (state?.kind !== "held") this.dropped.add(device);
      if (state?.kind === "releasing") await state.done;
    }
    await this.listen();
  }

  /** Removes this tool-server's entry; it holds no device afterwards. */
  close(): void {
    this.stopListening();
    this.states.clear();
  }

  /** A device held here without a live claim is asked for again: a call without a session may have run elsewhere. */
  private async takeOne(device: string): Promise<Hold | undefined> {
    const state = this.states.get(device);
    if (state?.kind === "held" && this.holder.isClaimed(device)) return undefined;
    if (state?.kind === "held") this.forgetHeld(device);
    if (state?.kind === "pending") return state.done;
    if (state?.kind === "releasing") {
      await state.done;
      return this.takeOne(device);
    }
    const wasHeld = state?.kind === "held";
    const pending = { kind: "pending", yielded: false, wasHeld } as Pending;
    this.states.set(device, pending);
    pending.done = this.acquire(device, pending);
    return pending.done;
  }

  private async acquire(device: string, pending: Pending): Promise<Hold | undefined> {
    if (!(await this.listen())) {
      this.states.delete(device);
      return undefined;
    }
    const live = this.holder.holdOf(device) !== undefined || pending.wasHeld;
    const request: Take = { op: "take", device, nonce: this.nonce, live, sentAt: Date.now() };
    const holds = await Promise.all(this.peers().map((peer) => this.askToTake(peer, request)));
    const refusal =
      holds.find((hold) => hold !== undefined) ??
      (pending.yielded ? ({ until: "call" } as const) : undefined);
    if (this.states.get(device) === pending) {
      if (refusal) {
        this.states.delete(device);
      } else {
        this.states.set(device, { kind: "held" });
        this.dropped.delete(device);
      }
    }
    return refusal;
  }

  private nextPeekBatch(): NonNullable<DeviceLeases["peekBatch"]> {
    const devices = new Set<string>();
    const holds = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      this.peekBatch = undefined;
      return this.peekAll([...devices]);
    });
    return { devices, holds };
  }

  private async peekAll(devices: string[]): Promise<Map<string, Hold>> {
    const request: Peek = { op: "peek", devices };
    const answers = await Promise.all(this.peers().map((peer) => this.ask(peer, request)));
    const holds = new Map<string, Hold>();
    for (const answer of answers) {
      const held = answer?.holds;
      if (!held || typeof held !== "object") continue;
      for (const [device, value] of Object.entries(held)) {
        const hold = parseHold(value);
        if (hold && !holds.has(device)) holds.set(device, hold);
      }
    }
    return holds;
  }

  /** False when this tool-server cannot listen now: its claims then stay its own until a later take listens. */
  private listen(): Promise<boolean> {
    this.listening ??= this.bind().then(
      () => true,
      (err: unknown) => {
        this.listening = undefined;
        this.logOnce(
          `other Argent tool-servers cannot see this one's device claims: ${String(err)}`
        );
        return false;
      }
    );
    return this.listening;
  }

  /** Listens under a name no one lists, then renames, so a listed entry always accepts. */
  private async bind(): Promise<void> {
    if (!preparePrivateDir(this.dir)) {
      throw new Error(`${this.dir} is not a private folder of this user`);
    }
    const temp = path.join(this.dir, `.${this.entryName}.tmp`);
    fs.rmSync(temp, { force: true });
    const server = net.createServer((socket) => this.serve(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(temp, () => resolve());
    });
    server.unref();
    try {
      fs.renameSync(temp, path.join(this.dir, this.entryName));
    } catch (err) {
      server.close();
      throw err;
    }
    this.server = server;
    this.touchTimer = setInterval(() => this.touch(), TOUCH_INTERVAL_MS);
    this.touchTimer.unref();
  }

  /** A temp cleaner can remove the entry; the others then no longer see the devices this one took. */
  private listenAgainIfRemoved(): void {
    if (!this.server || fs.existsSync(path.join(this.dir, this.entryName))) return;
    this.stopListening();
    for (const [device, state] of this.states) {
      if (state.kind === "held") this.forgetHeld(device);
    }
  }

  /** The next take of `device` asks the others again, and a hand-over still stops its services. */
  private forgetHeld(device: string): void {
    this.states.delete(device);
    this.dropped.add(device);
  }

  private stopListening(): void {
    clearInterval(this.touchTimer);
    if (this.server) fs.rmSync(path.join(this.dir, this.entryName), { force: true });
    this.server?.close();
    this.server = undefined;
    this.listening = undefined;
  }

  /** Temp cleaners remove what has not changed for days; the mtime also dates the entry for {@link isStaleEntry}. */
  private touch(): void {
    const now = new Date();
    for (const target of [path.join(this.dir, this.entryName), this.dir]) {
      fs.utimes(target, now, now, () => {});
    }
  }

  private peers(): string[] {
    try {
      return fs
        .readdirSync(this.dir)
        .filter((name) => ENTRY_NAME.test(name) && name !== this.entryName);
    } catch {
      return [];
    }
  }

  private async askToTake(peer: string, request: Take): Promise<Hold | undefined> {
    const answer = await this.ask(peer, request);
    return answer?.held === true ? parseHold(answer.hold) : undefined;
  }

  /** The peer's answer; undefined when it is gone or did not answer. */
  private async ask(
    peer: string,
    request: Take | Peek
  ): Promise<Record<string, unknown> | undefined> {
    const file = path.join(this.dir, peer);
    const reply = await exchange(file, request);
    if (reply.kind === "answer") return reply.value;
    if (reply.kind === "missing") return undefined;
    if (reply.kind === "gone" && (await isStaleEntry(file))) {
      fs.rmSync(file, { force: true });
      return undefined;
    }
    this.logOnce(
      reply.kind === "denied"
        ? `cannot reach ${file}, so this tool-server does not see the device claims of other Argent tool-servers`
        : `${file} did not answer, so this tool-server takes devices without asking it`
    );
    return undefined;
  }

  private logOnce(message: string): void {
    if (this.logged.has(message)) return;
    this.logged.add(message);
    process.stderr.write(`[device-claims] ${message}\n`);
  }

  private serve(socket: net.Socket): void {
    socket.on("error", () => {});
    const lines = lineReader(socket);
    lines.once("line", (line) => {
      lines.close();
      const send = (answer: Answer) => {
        if (socket.writable) socket.write(`${JSON.stringify(answer)}\n`);
      };
      void this.respond(parseRequest(line), send).finally(() => socket.end());
    });
  }

  private async respond(request: Take | Peek | undefined, send: (answer: Answer) => void) {
    if (request?.op === "take") return this.answerTake(request, send);
    if (request?.op === "peek") return send(await this.answerPeek(request.devices));
    send(FREE);
  }

  private async answerTake(request: Take, send: (answer: Answer) => void): Promise<void> {
    const { device } = request;
    if (this.states.get(device)?.kind === "held") await this.dropStaleBoot(device);
    const state = this.states.get(device);
    if (state === undefined) {
      const hold = this.holder.holdOf(device);
      if (hold) return send({ held: true, hold });
      return this.handOver(request, send);
    }
    if (state.kind === "pending") {
      const hold = this.holder.holdOf(device);
      if (hold?.until === "call" || !this.yieldsTo(request, state)) {
        return send({ held: true, hold: hold ?? { until: "call" } });
      }
      state.yielded = true;
      return this.handOver(request, send);
    }
    if (state.kind === "held") {
      const hold =
        this.holder.holdOf(device) ??
        (this.holder.isTaking(device) ? ({ until: "call" } as const) : undefined);
      if (hold) {
        if (Date.now() - request.sentAt >= LATE_ANSWER_MS) this.forgetHeld(device);
        return send({ held: true, hold });
      }
      this.release(device);
      return this.answerTake(request, send);
    }
    send({ releasing: true });
    await state.done;
    return this.answerTake(request, send);
  }

  /** Answers free once the services of `device` here stopped. */
  private handOver(request: Take, send: (answer: Answer) => void): Promise<void> | void {
    const { device } = request;
    if (!this.dropped.delete(device)) return send(FREE);
    this.release(device);
    return this.answerTake(request, send);
  }

  private async answerPeek(devices: string[]): Promise<Answer> {
    const held = devices.filter((device) => this.holder.holdOf(device) !== undefined);
    await Promise.all(held.map((device) => this.dropStaleBoot(device)));
    const holds: Record<string, Hold> = {};
    for (const device of held) {
      const hold = this.holder.holdOf(device);
      if (hold) holds[device] = hold;
    }
    return { holds };
  }

  private async dropStaleBoot(device: string): Promise<void> {
    await settleWithin(this.holder.dropStaleBoot(device), STALE_BOOT_ANSWER_MS);
  }

  /** Two tool-servers taking one device at once: a live claim or the earlier holder wins, then the lower nonce, as both reckon it. */
  private yieldsTo(request: Take, pending: Pending): boolean {
    const live = this.holder.holdOf(request.device) !== undefined || pending.wasHeld;
    return live === request.live ? request.nonce < this.nonce : request.live;
  }

  private release(device: string): void {
    const releasing = { kind: "releasing" } as Releasing;
    this.states.set(device, releasing);
    releasing.done = settleWithin(this.free(device), TEARDOWN_DEADLINE_MS).then((freed) => {
      if (freed.type === "error" || freed.type === "timeout") {
        const reason = freed.type === "error" ? freed.error : "timed out";
        process.stderr.write(
          `[device-claims] could not stop the services on ${device} for another tool-server: ${reason}\n`
        );
      }
      if (this.states.get(device) === releasing) this.states.delete(device);
    });
  }
}

/** The socket's own `error` handler decides; readline would rethrow the error. */
function lineReader(socket: net.Socket): readline.Interface {
  const lines = readline.createInterface({ input: socket });
  lines.on("error", () => {});
  return lines;
}

/** Sends one request and reads the answer, after a `releasing` line when the holder stops its services first. */
function exchange(file: string, request: Take | Peek): Promise<Reply> {
  return new Promise((resolve) => {
    const socket = net.connect(file);
    const lines = lineReader(socket);
    let timer = setTimeout(() => settle({ kind: "unanswered" }), FIRST_ANSWER_MS);
    const settle = (reply: Reply) => {
      clearTimeout(timer);
      resolve(reply);
      lines.close();
      socket.destroy();
    };
    socket.on("connect", () => socket.write(`${JSON.stringify({ v: 1, ...request })}\n`));
    socket.on("error", (err: NodeJS.ErrnoException) => settle({ kind: connectFailure(err.code) }));
    socket.on("close", () => settle({ kind: "gone" }));
    lines.on("line", (line) => {
      const value = parseJson(line) ?? {};
      if (value.releasing !== true) return settle({ kind: "answer", value });
      clearTimeout(timer);
      timer = setTimeout(() => settle({ kind: "unanswered" }), RELEASE_ANSWER_MS);
    });
  });
}

function connectFailure(code: string | undefined): "missing" | "denied" | "gone" | "unanswered" {
  if (code === "ENOENT") return "missing";
  if (code === "EPERM" || code === "EACCES") return "denied";
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE") return "gone";
  return "unanswered";
}

function parseJson(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseRequest(line: string): Take | Peek | undefined {
  const value = parseJson(line);
  if (value?.v !== 1) return undefined;
  if (value.op === "take" && typeof value.device === "string" && typeof value.nonce === "string") {
    return {
      op: "take",
      device: value.device,
      nonce: value.nonce,
      live: value.live === true,
      sentAt: typeof value.sentAt === "number" ? value.sentAt : Date.now(),
    };
  }
  const devices = value.devices;
  if (
    value.op === "peek" &&
    Array.isArray(devices) &&
    devices.every((d) => typeof d === "string")
  ) {
    return { op: "peek", devices };
  }
  return undefined;
}

function parseHold(value: unknown): Hold | undefined {
  const hold = value as Record<string, unknown> | undefined;
  if (hold?.until === "call") return { until: "call" };
  if ((hold?.until === "idle" || hold?.until === "capture") && typeof hold.inMs === "number") {
    return hold.untilRelease === true
      ? { until: hold.until, inMs: hold.inMs, untilRelease: true }
      : { until: hold.until, inMs: hold.inMs };
  }
  return undefined;
}

/**
 * Whether the tool-server behind an entry that refused or dropped the
 * connection is gone. A live one also refuses once its queue is full (macOS),
 * so the entry is stale only when its pid is dead, or now names a process
 * that started after the entry was last touched.
 */
async function isStaleEntry(file: string): Promise<boolean> {
  const pid = Number(ENTRY_NAME.exec(path.basename(file))?.[1]);
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return true;
  }
  let touchedAt: number;
  try {
    touchedAt = fs.lstatSync(file).mtimeMs;
  } catch {
    return true;
  }
  const startedAt = await processStartTime(pid);
  return startedAt !== undefined && startedAt > touchedAt;
}

async function processStartTime(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync(PS_BIN, ["-o", "lstart=", "-p", String(pid)], {
      timeout: 2_000,
      env: { ...process.env, LC_ALL: "C" },
    });
    const startedAt = Date.parse(stdout.trim());
    return Number.isNaN(startedAt) ? undefined : startedAt;
  } catch {
    return undefined;
  }
}

/** Creates `dir` for this user only. False when it is a link or another user owns it. */
function preparePrivateDir(dir: string): boolean {
  const uid = process.getuid?.();
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid) return false;
    if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/**
 * The directory every tool-server of this OS user shares: in the user's temp
 * directory on macOS (agent sandboxes let a tool-server write there), and
 * `/tmp/argent-leases-<uid>` elsewhere. Null on Windows, or when the directory
 * is a link or belongs to another user: claims then stay per tool-server.
 */
export function deviceLeaseDir(): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const base = process.platform === "darwin" ? darwinUserDir("DARWIN_USER_TEMP_DIR") : "/tmp";
  if (!base) return null;
  const name = process.platform === "darwin" ? "argent-leases" : `argent-leases-${uid}`;
  const dir = path.join(base, name);
  return preparePrivateDir(dir) ? dir : null;
}
