import * as net from "node:net";

/**
 * Ask the kernel for a currently-free loopback TCP port by binding port 0 and
 * reading the assignment back.
 *
 * Inherently best-effort: the port is only free until something else binds it,
 * so callers bind or connect promptly and let their own error path report a lost
 * race.
 *
 * The throwaway server is unref'd so a pick can never hold the event loop open.
 */
export async function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();

    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not allocate a free TCP port")));
      }
    });
  });
}

/**
 * Whether loopback `port` may be taken: anything but a refused connect counts,
 * since a listener whose accept queue is full lets the connect time out.
 * Windows before 10.0.16299 refuses a loopback connect only after 2 s.
 */
export function isLoopbackPortAnswering(port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const settle = (answering: boolean) => {
      socket.destroy();
      resolve(answering);
    };
    // Deferred past the poll phase, so a result a stalled loop already queued lands first.
    socket.setTimeout(timeoutMs, () => setImmediate(() => settle(true)));
    socket.once("connect", () => settle(true));
    socket.once("error", (err: NodeJS.ErrnoException) => settle(err.code !== "ECONNREFUSED"));
  });
}
