/**
 * MoQ client for the remote simulator-server blueprint. The protocol itself
 * lives in `@swmansion/argent-cloud-sdk`; this module only adds the
 * argent-specific pieces — endpoint resolution via the Argent Cloud CLI, QUIC
 * for Node, and `Buffer` screenshots.
 */

import { MoqDeviceSession, connectMoq, type InputMessage } from "@swmansion/argent-cloud-sdk";
import type QuicSession from "@moq/web-transport";
import { moqInfo, type MoqInfo } from "./sim-remote";

const PUBLISH_PATH = "argent";

/** Screenshot has its own reply-correlating channel; touch snapshots are the webui's path. */
type ToolInput = Exclude<InputMessage, { type: "screenshot" | "touchState" }>;

export interface MoqClient {
  /** The SDK picks the track. */
  sendInput(message: ToolInput): Promise<void>;
  screenshot(opts?: { scale?: number }): Promise<Buffer>;
  close(): Promise<void>;
}

export async function openMoqClient(udid: string): Promise<MoqClient> {
  return openMoqClientFromInfo(await moqInfo(udid));
}

/** The relay drops a QUIC session after 20 to 40 s without traffic. */
const KEEP_ALIVE_MS = 10_000;

type Quic = { available: true } | { available: false; cause: Error };

let quic: Promise<Quic> | undefined;
let warnedNoQuic = false;

const QUIC_MODULE_FIX =
  "See https://docs.swmansion.com/argent/docs/cloud/integrations/argent/#the-quic-module. " +
  "After the fix, run `argent server stop`, and the next tool call starts a new tool server.";

/** Defines `globalThis.WebTransport`, which Node lacks and the SDK connects with. */
async function installQuic(): Promise<Quic> {
  try {
    const { default: Session, WebTransportError } = await import("@moq/web-transport");
    class WebTransport extends Session {
      constructor(url: string | URL, options?: object) {
        super(url, options);
        void this.ready.then(
          () => keepAlive(this),
          () => {}
        );
      }
    }
    Object.assign(globalThis, { WebTransport, WebTransportError });
    return { available: true };
  } catch (err) {
    return {
      available: false,
      cause: new Error(`QUIC is unavailable: ${nativeLoadFailure(err)}.`, { cause: err }),
    };
  }
}

/**
 * The native loader tries several files and blames an npm bug whatever went
 * wrong, with one error per file in the `cause` chain. One that is not a missing
 * file is the real reason, such as a glibc that is too old.
 */
function nativeLoadFailure(err: unknown): string {
  for (let e = err; e instanceof Error; e = e.cause) {
    if (!/^Cannot find /.test(e.message)) {
      return `its native module did not load (${e.message.split("\n")[0]})`;
    }
  }
  return `no native module is installed for ${process.platform}-${process.arch}`;
}

/**
 * Sends an empty datagram, which the relay ignores, to keep an idle session
 * open. A stream has one writer and `@moq/net` wants one too, so it gets its own
 * stream through `createWritable`, which it prefers over `writable`.
 */
function keepAlive(session: QuicSession): void {
  const writer = session.datagrams.writable.getWriter();
  Object.assign(session.datagrams, {
    createWritable: () => new WritableStream<Uint8Array>({ write: (chunk) => writer.write(chunk) }),
  });
  const timer = setInterval(() => {
    writer.write(new Uint8Array()).catch(() => clearInterval(timer));
  }, KEEP_ALIVE_MS);
  timer.unref();
  void session.closed.finally(() => clearInterval(timer)).catch(() => {});
}

/**
 * Connects over QUIC, or over the WebSocket of the endpoint when QUIC does not
 * work: the native module does not load here, or the network drops UDP. The SDK
 * picks, giving QUIC a head start. When neither connects and the module is the
 * cause, the error has to say so: the SDK reports only that no transport works.
 */
async function connect(info: MoqInfo) {
  const loaded = await (quic ??= installQuic());
  if (loaded.available) return connectMoq(info);
  try {
    const connection = await connectMoq(info);
    if (!warnedNoQuic) {
      warnedNoQuic = true;
      process.stderr.write(`[moq] connected over WebSocket. ${loaded.cause.message}\n`);
    }
    return connection;
  } catch (err) {
    const failure = err instanceof Error ? err.message : String(err);
    throw new Error(`${failure}. ${loaded.cause.message} ${QUIC_MODULE_FIX}`, { cause: err });
  }
}

async function openMoqClientFromInfo(info: MoqInfo): Promise<MoqClient> {
  const session = new MoqDeviceSession(await connect(info), { publishPath: PUBLISH_PATH });
  let closed = false;
  disposeWhenTransportDies(session, () => (closed = true));

  // The SDK resolves sends on a closed session, reporting undelivered input as sent.
  const refuseClosed = (send: () => Promise<void>) =>
    closed ? Promise.reject(new Error("MoQ session is closed")) : send();

  return {
    sendInput: (message) => refuseClosed(() => session.sendInput(message)),
    async screenshot(opts) {
      return Buffer.from(await session.screenshot({ scale: opts?.scale }));
    },
    async close() {
      closed = true;
      session.close();
    },
  };
}

/**
 * A cloud transport can die under a session nobody closed - the machine is
 * released, the network drops - and the SDK does not mark the session disposed
 * for it. Its first screenshot after that subscribes a track on a dead
 * WebTransport, and `@moq/net` runs that subscribe detached (`void
 * #runSubscribe`), so the `InvalidStateError` it throws lands as an unhandled
 * rejection no caller can catch. `index.ts` treats one of those as fatal, so
 * asking a released machine for a screenshot killed the tool server.
 *
 * Closing the session when its transport closes takes the SDK's own guarded
 * path instead: `screenshot` then rejects before it opens any stream. Sends get
 * no such guard from the SDK, so `onDispose` lets the client refuse them.
 */
function disposeWhenTransportDies(session: MoqDeviceSession, onDispose: () => void): void {
  const dispose = () => {
    onDispose();
    try {
      session.close();
    } catch {
      // Tearing down a transport that is already gone. Nothing left to close.
    }
  };
  // Both arms: `closed` rejects when the transport failed rather than ended.
  void session.closed.then(dispose, dispose);
}
