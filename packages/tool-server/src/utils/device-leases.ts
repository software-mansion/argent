import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
import { promisify } from "node:util";
import { darwinUserDir } from "./darwin-user-dir";
import { PS_BIN } from "./vega-process";

const execFileAsync = promisify(execFile);

const FIRST_ANSWER_MS = 3_000;
const RELEASE_ANSWER_MS = 20_000;
const TEARDOWN_DEADLINE_MS = 15_000;
const TOUCH_INTERVAL_MS = 60 * 60_000;
const ENTRY_NAME = /^(\d+)-[0-9a-f]+\.sock$/;

/** When another tool-server's claim on a device ends, as that tool-server reckons it. */
export type Hold =
  { until: "call" } | { until: "idle" | "capture"; inMs: number } | { until: "unknown" };

const UNKNOWN: Hold = { until: "unknown" };

/** What a tool-server knows of its own claims, for another one that asks for a device. */
export interface LeaseHolder {
  /** Drops a claim on `device` whose id now names another boot. */
  dropStaleBoot(device: string): Promise<void>;
  /** How long this tool-server keeps `device`; undefined once no claim on it is live or under way. */
  holdOf(device: string): Hold | undefined;
}

type Op = "take" | "peek";
interface Request {
  op: Op;
  device: string;
  nonce: string;
}
type Answer = { held: false } | { held: true; hold: Hold } | { releasing: true };

const FREE: Answer = { held: false };

interface Pending {
  kind: "pending";
  yielded: boolean;
  done: Promise<Hold | undefined>;
}
interface Releasing {
  kind: "releasing";
  done: Promise<void>;
}
type DeviceState = Pending | Releasing | { kind: "held" };

type Reply =
  { kind: "answer"; hold: Hold | undefined } | { kind: "missing" | "gone" | "silent" | "failed" };

/**
 * Device claims shared by the tool-servers of one OS user. Each one that
 * claims a device listens on `<dir>/<pid>-<nonce>.sock`, and before it takes a
 * device it asks every other one for it. A tool-server keeps a device it took
 * until another one asks while no claim on it is live: it then stops its
 * services on the device and hands it over. A dead tool-server's entry is
 * removed by the next one that asks.
 */
export class DeviceLeases {
  private readonly states = new Map<string, DeviceState>();
  private readonly nonce = randomBytes(4).toString("hex");
  private readonly entryName = `${process.pid}-${this.nonce}.sock`;
  private listening?: Promise<boolean>;
  private server?: net.Server;
  private touchTimer?: NodeJS.Timeout;

  constructor(
    private readonly dir: string,
    private readonly holder: LeaseHolder,
    private readonly free: (device: string) => Promise<void>
  ) {}

  /** Takes `devices` for this tool-server, or names the first one another tool-server holds. */
  async take(devices: readonly string[]): Promise<{ device: string; hold: Hold } | undefined> {
    for (const device of [...devices].sort()) {
      const hold = await this.takeOne(device);
      if (hold) return { device, hold };
    }
    return undefined;
  }

  /** How another tool-server holds `device`, without asking it to hand the device over. */
  async peek(device: string): Promise<Hold | undefined> {
    if (this.states.get(device)?.kind === "held") return undefined;
    const holds = await Promise.all(this.peers().map((peer) => this.ask(peer, "peek", device)));
    return holds.find((hold) => hold !== undefined && hold.until !== "unknown");
  }

  /** Removes this tool-server's entry; it holds no device afterwards. */
  close(): void {
    clearInterval(this.touchTimer);
    if (this.server) fs.rmSync(path.join(this.dir, this.entryName), { force: true });
    this.server?.close();
    this.server = undefined;
    this.states.clear();
  }

  private async takeOne(device: string): Promise<Hold | undefined> {
    const state = this.states.get(device);
    if (state?.kind === "held") return undefined;
    if (state?.kind === "pending") return state.done;
    if (state?.kind === "releasing") {
      await state.done;
      return this.takeOne(device);
    }
    const pending = { kind: "pending", yielded: false } as Pending;
    this.states.set(device, pending);
    pending.done = this.acquire(device, pending);
    return pending.done;
  }

  private async acquire(device: string, pending: Pending): Promise<Hold | undefined> {
    if (!(await this.listen())) {
      this.states.delete(device);
      return undefined;
    }
    const holds = await Promise.all(this.peers().map((peer) => this.ask(peer, "take", device)));
    const refusal =
      holds.find((hold) => hold !== undefined) ??
      (pending.yielded ? ({ until: "call" } as const) : undefined);
    if (this.states.get(device) === pending) {
      if (refusal) this.states.delete(device);
      else this.states.set(device, { kind: "held" });
    }
    return refusal;
  }

  /** False when this tool-server cannot listen: its claims then stay its own. */
  private listen(): Promise<boolean> {
    this.listening ??= this.bind().then(
      () => true,
      (err: unknown) => {
        process.stderr.write(
          `[device-claims] other Argent tool-servers cannot see this one's device claims: ${String(err)}\n`
        );
        return false;
      }
    );
    return this.listening;
  }

  /** Listens under a name no one lists, then renames, so a listed entry always accepts. */
  private async bind(): Promise<void> {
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

  private async ask(peer: string, op: Op, device: string): Promise<Hold | undefined> {
    const file = path.join(this.dir, peer);
    const reply = await exchange(file, { op, device, nonce: this.nonce });
    if (reply.kind === "answer") return reply.hold;
    if (reply.kind === "missing") return undefined;
    if (reply.kind !== "gone" || !(await isStaleEntry(file))) return UNKNOWN;
    fs.rmSync(file, { force: true });
    return undefined;
  }

  private serve(socket: net.Socket): void {
    socket.on("error", () => {});
    const lines = lineReader(socket);
    lines.once("line", (line) => {
      lines.close();
      const send = (answer: Answer) => {
        if (socket.writable) socket.write(`${JSON.stringify(answer)}\n`);
      };
      const request = parseRequest(line);
      const answered = request ? this.answer(request, send) : send({ held: true, hold: UNKNOWN });
      void Promise.resolve(answered).finally(() => socket.end());
    });
  }

  private async answer(request: Request, send: (answer: Answer) => void): Promise<void> {
    const { op, device } = request;
    if (this.states.get(device)?.kind === "held") await this.holder.dropStaleBoot(device);
    const state = this.states.get(device);
    if (state === undefined) return send(FREE);
    if (state.kind === "pending") return send(this.contend(state, request));
    if (state.kind === "held") {
      const hold = this.holder.holdOf(device);
      if (hold) return send({ held: true, hold });
      if (op === "peek") return send(FREE);
      this.release(device);
      return this.answer(request, send);
    }
    if (op === "peek") return send(FREE);
    send({ releasing: true });
    await state.done;
    send(FREE);
  }

  /** Two tool-servers taking one device at once: the lower nonce gets it, as both reckon it. */
  private contend(pending: Pending, request: Request): Answer {
    if (request.op === "peek") return FREE;
    if (request.nonce < this.nonce) {
      pending.yielded = true;
      return FREE;
    }
    return { held: true, hold: { until: "call" } };
  }

  private release(device: string): void {
    const releasing = { kind: "releasing" } as Releasing;
    this.states.set(device, releasing);
    releasing.done = settleWithin(this.free(device), TEARDOWN_DEADLINE_MS).finally(() => {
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

function settleWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([work.catch(() => {}), deadline]).finally(() => clearTimeout(timer));
}

/** Sends one request and reads the answer, after a `releasing` line when the holder stops its services first. */
function exchange(file: string, request: Request): Promise<Reply> {
  return new Promise((resolve) => {
    const socket = net.connect(file);
    const lines = lineReader(socket);
    let timer = setTimeout(() => settle({ kind: "silent" }), FIRST_ANSWER_MS);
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
      const answer = parseAnswer(line);
      if (answer !== "releasing") return settle({ kind: "answer", hold: answer });
      clearTimeout(timer);
      timer = setTimeout(() => settle({ kind: "silent" }), RELEASE_ANSWER_MS);
    });
  });
}

function connectFailure(code: string | undefined): "missing" | "gone" | "failed" {
  if (code === "ENOENT") return "missing";
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE") return "gone";
  return "failed";
}

function parseJson(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseRequest(line: string): Request | undefined {
  const value = parseJson(line);
  if (value?.v !== 1 || (value.op !== "take" && value.op !== "peek")) return undefined;
  if (typeof value.device !== "string" || typeof value.nonce !== "string") return undefined;
  return { op: value.op, device: value.device, nonce: value.nonce };
}

function parseAnswer(line: string): Hold | undefined | "releasing" {
  const value = parseJson(line);
  if (value?.releasing === true) return "releasing";
  if (value?.held === false) return undefined;
  const hold = value?.hold as Record<string, unknown> | undefined;
  if (hold?.until === "call") return { until: "call" };
  if ((hold?.until === "idle" || hold?.until === "capture") && typeof hold.inMs === "number") {
    return { until: hold.until, inMs: hold.inMs };
  }
  return UNKNOWN;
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
  } catch {
    return true;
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
  const dir = path.join(
    base,
    process.platform === "darwin" ? "argent-leases" : `argent-leases-${uid}`
  );
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
  }
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== uid) return null;
    if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return dir;
  } catch {
    return null;
  }
}
