/**
 * MoQ client for the remote simulator-server blueprint. The protocol itself
 * lives in `@swmansion/argent-cloud-sdk`; this module only adds the
 * argent-specific pieces — endpoint resolution via `sim-remote moq-info`, the
 * Node WebTransport polyfill, and `Buffer` screenshots.
 */

import { MoqDeviceSession, connectMoq, type InputMessage } from "@swmansion/argent-cloud-sdk";
import { installNodeWebTransport } from "@swmansion/argent-cloud-sdk/node";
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

let warnedNoQuic = false;

/**
 * Without the native QUIC module the SDK reaches only an endpoint that offers a
 * WebSocket. The connect error then says only that no transport is available,
 * so the reason the SDK gave for the missing module goes with it: that text is
 * what tells the agent how to fix the installation.
 */
async function connect(info: MoqInfo) {
  const quic = await installNodeWebTransport();
  if (quic.available) return connectMoq(info);
  try {
    const connection = await connectMoq(info);
    if (!warnedNoQuic) {
      warnedNoQuic = true;
      process.stderr.write(`[moq] connected over WebSocket. ${quic.cause.message}\n`);
    }
    return connection;
  } catch (err) {
    const failure = err instanceof Error ? err.message : String(err);
    throw new Error(`${failure}. ${quic.cause.message}`, { cause: err });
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
