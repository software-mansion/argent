import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

class FakeSocket extends EventEmitter {
  destroy = vi.fn();
  onTimeout: (() => void) | undefined;
  timeoutMs: number | undefined;
  setTimeout(ms: number, cb: () => void) {
    this.timeoutMs = ms;
    this.onTimeout = cb;
    return this;
  }
}
const connectError = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
let socket: FakeSocket;
let dialed: unknown;
vi.mock("node:net", async () => ({
  ...(await vi.importActual<typeof import("node:net")>("node:net")),
  connect: (options: unknown) => {
    dialed = options;
    return (socket = new FakeSocket());
  },
}));

import { isLoopbackPortAnswering } from "../src/utils/free-port";

describe("isLoopbackPortAnswering", () => {
  it.each([
    ["an accepted connect", (s: FakeSocket) => s.emit("connect"), true],
    ["a refused connect", (s: FakeSocket) => s.emit("error", connectError("ECONNREFUSED")), false],
    [
      "a connect that fails otherwise",
      (s: FakeSocket) => s.emit("error", connectError("ECONNRESET")),
      true,
    ],
    // A listener whose accept queue is full drops the connect without refusing it.
    ["a connect that never settles", (s: FakeSocket) => s.onTimeout!(), true],
    [
      "a refusal that lands in the loop turn the timeout fires in",
      (s: FakeSocket) => {
        s.onTimeout!();
        s.emit("error", connectError("ECONNREFUSED"));
      },
      false,
    ],
  ])("reports %s and closes the socket", async (_name, settle, answering) => {
    const verdict = isLoopbackPortAnswering(9333);
    settle(socket);
    expect(await verdict).toBe(answering);
    expect(socket.destroy).toHaveBeenCalled();
  });

  // Chromium binds 127.0.0.1 first, so a listener on [::1] alone leaves the port free for it.
  it("dials 127.0.0.1, not a name that may resolve to [::1]", () => {
    void isLoopbackPortAnswering(9333);
    expect(dialed).toEqual({ host: "127.0.0.1", port: 9333 });
    socket.emit("connect");
  });

  it("gives the connect 500 ms by default", () => {
    void isLoopbackPortAnswering(9333);
    expect(socket.timeoutMs).toBe(500);
    socket.emit("connect");
  });
});
