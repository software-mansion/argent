import * as net from "node:net";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { attachNdjsonReader, reportDroppedFrameToStderr } from "./ndjson-socket";

/** Newline-delimited JSON socket client for the android-devtools helper. */

export interface AndroidDevtoolsClient {
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: AndroidDevtoolsRequestOptions
  ): Promise<T>;
  close(): void;
}

export interface AndroidDevtoolsRequestOptions {
  /** Send at once instead of after the previous answer. The helper still runs one request at a time. */
  overlap?: boolean;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_RPC_TIMEOUT_MS = 5_000;
const LONG_RPC_TIMEOUT_MS = 15_000;
/**
 * `setText` waits up to 1 s for focus (searching up to 3000 nodes under a
 * host view), clears the node cache, then reads back for up to about 1.2 s;
 * the helper's own worker gives up at 12 s and answers. This outlasts that.
 */
const SET_TEXT_RPC_TIMEOUT_MS = 14_000;

/**
 * Connect to the helper over the adb-forwarded TCP socket. `onTerminated` fires
 * on every teardown path — socket `close`/`error` and an explicit `close()`.
 */
export function connectAndroidDevtoolsClient(
  localPort: number,
  onTerminated: (error?: Error) => void
): Promise<AndroidDevtoolsClient> {
  return new Promise<AndroidDevtoolsClient>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: localPort });
    socket.setNoDelay(true);

    const pending = new Map<number, PendingRequest>();
    let nextId = 1;
    let closed = false;
    // One request in flight at a time: the helper drives UiAutomation from a
    // single thread, and queueing host-side keeps per-RPC timeouts predictable.
    let chain: Promise<unknown> = Promise.resolve();

    const cleanup = (error?: Error) => {
      if (closed) return;
      closed = true;
      for (const req of pending.values()) {
        clearTimeout(req.timer);
        req.reject(
          error ??
            new FailureError("AndroidDevtools client closed", {
              error_code: FAILURE_CODES.ANDROID_DEVTOOLS_RPC_CLIENT_CLOSED,
              failure_stage: "android_devtools_rpc_client",
              failure_area: "tool_server",
              error_kind: "subprocess",
            })
        );
      }
      pending.clear();
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      onTerminated(error);
    };

    socket.once("connect", () => {
      attachNdjsonReader(socket, {
        onDropped: reportDroppedFrameToStderr("android-devtools"),
        onMessage: (raw) => {
          const parsed = raw as {
            id?: number;
            result?: unknown;
            error?: { message?: string; type?: string };
          };
          if (typeof parsed.id !== "number") return;
          const req = pending.get(parsed.id);
          if (!req) return;
          pending.delete(parsed.id);
          clearTimeout(req.timer);
          if (parsed.error) {
            const message = parsed.error.message ?? "Unknown helper error";
            const type = parsed.error.type ?? "HelperError";
            req.reject(
              new FailureError(`${type}: ${message}`, {
                error_code: FAILURE_CODES.ANDROID_DEVTOOLS_RPC_ERROR,
                failure_stage: "android_devtools_rpc_response",
                failure_area: "tool_server",
                error_kind: "subprocess",
              })
            );
          } else {
            req.resolve(parsed.result);
          }
        },
      });
      socket.on("close", () => cleanup());

      resolve({
        request<T>(
          method: string,
          params: Record<string, unknown> = {},
          options: AndroidDevtoolsRequestOptions = {}
        ): Promise<T> {
          const send = (): Promise<T> => {
            if (closed) {
              return Promise.reject(
                new FailureError("AndroidDevtools client closed", {
                  error_code: FAILURE_CODES.ANDROID_DEVTOOLS_RPC_CLIENT_CLOSED,
                  failure_stage: "android_devtools_rpc_request",
                  failure_area: "tool_server",
                  error_kind: "subprocess",
                })
              );
            }
            const id = nextId++;
            const timeoutMs =
              method === "getHierarchy"
                ? LONG_RPC_TIMEOUT_MS
                : method === "setText"
                  ? SET_TEXT_RPC_TIMEOUT_MS
                  : DEFAULT_RPC_TIMEOUT_MS;
            return new Promise<T>((resolveReq, rejectReq) => {
              const timer = setTimeout(() => {
                pending.delete(id);
                rejectReq(
                  new FailureError(`AndroidDevtools RPC ${method} timed out after ${timeoutMs}ms`, {
                    error_code: FAILURE_CODES.ANDROID_DEVTOOLS_RPC_TIMEOUT,
                    failure_stage: "android_devtools_rpc_request",
                    failure_area: "tool_server",
                    error_kind: "timeout",
                  })
                );
              }, timeoutMs);
              pending.set(id, {
                resolve: (v) => resolveReq(v as T),
                reject: rejectReq,
                timer,
              });
              try {
                socket.write(JSON.stringify({ id, method, params }) + "\n");
              } catch (err) {
                clearTimeout(timer);
                pending.delete(id);
                rejectReq(err instanceof Error ? err : new Error(String(err)));
              }
            });
          };
          // Swallow the chain pointer's rejection so one failure doesn't
          // poison subsequent requests.
          const result = options.overlap ? send() : chain.then(send, send);
          chain = result.catch(() => undefined);
          return result;
        },
        close() {
          cleanup();
        },
      });
    });

    socket.once("error", (err) => {
      if (!closed) {
        cleanup(err);
        reject(err);
      }
    });

    socket.once("close", () => {
      if (!closed) {
        cleanup(
          new FailureError("AndroidDevtools socket closed unexpectedly", {
            error_code: FAILURE_CODES.ANDROID_DEVTOOLS_SOCKET_CLOSED,
            failure_stage: "android_devtools_socket",
            failure_area: "tool_server",
            error_kind: "subprocess",
          })
        );
      }
    });
  });
}
