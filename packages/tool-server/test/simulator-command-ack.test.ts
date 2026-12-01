import { describe, it, expect, vi, afterEach } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import {
  FAILURE_CODES,
  getFailureSignal,
  Registry,
  TypedEventEmitter,
  type ServiceEvents,
} from "@argent/registry";
import { KEY_ACK_TIMEOUT_MS, sendCommand } from "../src/utils/simulator-client";
import {
  simulatorServerBlueprint,
  type SimulatorServerApi,
} from "../src/blueprints/simulator-server";
import { gestureTapTool } from "../src/tools/gesture-tap";
import { gestureSwipeTool } from "../src/tools/gesture-swipe";

type Reply = "ok" | "error" | "silent" | "withhold";

/**
 * Stand-in for simulator-server's `/ws` command endpoint, mirroring the real
 * wire format: an accepted command is answered `{"id":"<echoed>","status":"ok"}`,
 * a rejected one `{"status":"error","message":"..."}` — with NO id, which is
 * why an error can only be matched against the oldest outstanding command.
 */
async function startServer(): Promise<{
  api: SimulatorServerApi;
  received: Record<string, unknown>[];
  /** One reply for every command, or one picked per command name. */
  setReply: (r: Reply | ((cmd: unknown) => Reply)) => void;
  /** Release every reply the server withheld, late and out of step. */
  flushWithheld: () => void;
  dropConnections: () => void;
  connectionCount: () => number;
  close: () => Promise<void>;
}> {
  const received: Record<string, unknown>[] = [];
  const sockets = new Set<WsSocket>();
  let pickReply: (cmd: unknown) => Reply = () => "ok";
  let connectionCount = 0;

  const wss = await new Promise<WebSocketServer>((resolve) => {
    const s: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () =>
      resolve(s)
    );
  });
  const withheld: (() => void)[] = [];
  wss.on("connection", (sock) => {
    connectionCount++;
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      received.push(msg);
      const reply = pickReply(msg.cmd);
      if (reply === "ok") sock.send(JSON.stringify({ id: msg.id, status: "ok" }));
      else if (reply === "error")
        sock.send(
          JSON.stringify({
            status: "error",
            message: `parse error: unknown variant \`${String(msg.cmd)}\`, expected one of \`touch\`, \`rotate\``,
          })
        );
      else if (reply === "withhold")
        withheld.push(() => sock.send(JSON.stringify({ id: msg.id, status: "ok" })));
    });
  });

  const addr = wss.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    api: {
      apiUrl: `http://127.0.0.1:${port}`,
      streamUrl: "",
      pressKey: () => Promise.resolve(),
    },
    received,
    setReply: (r) => {
      pickReply = typeof r === "function" ? r : () => r;
    },
    flushWithheld: () => {
      for (const send of withheld.splice(0)) send();
    },
    dropConnections: () => {
      for (const s of sockets) s.terminate();
    },
    connectionCount: () => connectionCount,
    // `sendCommand` caches one socket per apiUrl for the life of the process,
    // so the server has to hang up before `close()` can resolve; terminating
    // also evicts the cache entry, keeping each test on its own connection.
    close: async () => {
      for (const s of sockets) s.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

const TOUCH = {
  cmd: "touch",
  type: "Down",
  x: 0.5,
  y: 0.5,
  second_x: null,
  second_y: null,
} as const;

afterEach(() => {
  vi.useRealTimers();
});

describe("sendCommand — command acknowledgement", () => {
  it("resolves once the server acks, and tags the command with the id it echoes", async () => {
    const server = await startServer();
    await expect(sendCommand(server.api, { ...TOUCH })).resolves.toEqual({});
    expect(server.received).toHaveLength(1);
    expect(server.received[0]).toMatchObject({ cmd: "touch", type: "Down" });
    expect(typeof server.received[0]!.id).toBe("string");
    await server.close();
  });

  it("rejects when the server answers `status: error` (an id-less reply)", async () => {
    const server = await startServer();
    server.setReply("error");
    const err = await sendCommand(server.api, { ...TOUCH }).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SIMULATOR_COMMAND_REJECTED);
    expect(String(err)).toContain("NOT delivered to the device");
    await server.close();
  });

  it("rejects capture_on_demand at once on an older server, and keeps the connection", async () => {
    const server = await startServer();
    server.setReply("error");
    const err = await sendCommand(server.api, { cmd: "capture_on_demand", enabled: true }).catch(
      (e: unknown) => e
    );
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SIMULATOR_COMMAND_REJECTED);
    server.setReply("ok");
    await sendCommand(server.api, { ...TOUCH });
    expect(server.connectionCount()).toBe(1);
    await server.close();
  });

  it("rejects the command an older server names, not a slower one sent before it", async () => {
    const server = await startServer();
    server.setReply((cmd) => (cmd === "rotate" ? "withhold" : "error"));
    const rotate = sendCommand(server.api, { cmd: "rotate", direction: "LandscapeLeft" });
    const err = await sendCommand(server.api, { cmd: "capture_on_demand", enabled: true }).catch(
      (e: unknown) => e
    );
    expect(String(err)).toContain("rejected the 'capture_on_demand' command");
    server.flushWithheld();
    await expect(rotate).resolves.toEqual({});
    await server.close();
  });

  it("rejects in flight when the socket dies — the shut-the-simulator-down case", async () => {
    const server = await startServer();
    // Warm the connection so the next send goes out on an already-open socket.
    await sendCommand(server.api, { ...TOUCH });
    server.setReply("silent");
    const inFlight = sendCommand(server.api, { ...TOUCH }).catch((e: unknown) => e);
    server.dropConnections();
    expect(getFailureSignal(await inFlight)?.error_code).toBe(
      FAILURE_CODES.SIMULATOR_COMMAND_TRANSPORT_FAILED
    );
    await server.close();
  });

  it("rejects when a reachable server never answers, instead of hanging", async () => {
    const server = await startServer();
    await sendCommand(server.api, { ...TOUCH });
    server.setReply("silent");
    // Fake timers only after the socket is open, so no real I/O is stalled.
    vi.useFakeTimers();
    const inFlight = sendCommand(server.api, { ...TOUCH }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    const signal = getFailureSignal(await inFlight);
    expect(signal?.error_code).toBe(FAILURE_CODES.SIMULATOR_COMMAND_ACK_TIMEOUT);
    expect(signal?.error_kind).toBe("timeout");
    vi.useRealTimers();
    await server.close();
  });

  it("waits the longer key budget when asked, then times out (#2030)", async () => {
    const server = await startServer();
    await sendCommand(server.api, { ...TOUCH });
    server.setReply("silent");
    vi.useFakeTimers();
    let settled = false;
    const inFlight = sendCommand(
      server.api,
      { cmd: "key", code: 4, direction: "Down" },
      { ackTimeoutMs: KEY_ACK_TIMEOUT_MS }
    )
      .catch((e: unknown) => e)
      .finally(() => (settled = true));
    // A stall past the default budget does not fail a key.
    await vi.advanceTimersByTimeAsync(6_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(KEY_ACK_TIMEOUT_MS);
    expect(getFailureSignal(await inFlight)?.error_code).toBe(
      FAILURE_CODES.SIMULATOR_COMMAND_ACK_TIMEOUT
    );
    vi.useRealTimers();
    await server.close();
  });

  // A stalled server still applies the Down it never answered once it
  // resumes; an Up on a new socket could not open while it stalls (#2030).
  it("releases the keys still down on the same socket when a key times out", async () => {
    const server = await startServer();
    const SHIFT = 225;
    await sendCommand(server.api, { cmd: "key", code: SHIFT, direction: "Down" });
    server.setReply("silent");
    vi.useFakeTimers();
    const inFlight = sendCommand(
      server.api,
      { cmd: "key", code: 5, direction: "Down" },
      { ackTimeoutMs: KEY_ACK_TIMEOUT_MS }
    ).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(KEY_ACK_TIMEOUT_MS);
    expect(getFailureSignal(await inFlight)?.error_code).toBe(
      FAILURE_CODES.SIMULATOR_COMMAND_ACK_TIMEOUT
    );
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.received).toHaveLength(4));
    // Last pressed, first released, behind the Down it releases.
    expect(server.received.slice(2)).toMatchObject([
      { cmd: "key", code: 5, direction: "Up" },
      { cmd: "key", code: SHIFT, direction: "Up" },
    ]);
    expect(server.connectionCount()).toBe(1);
    await server.close();
  });

  it("releases nothing when no key is down at the timeout", async () => {
    const server = await startServer();
    await sendCommand(server.api, { cmd: "key", code: 4, direction: "Down" });
    await sendCommand(server.api, { cmd: "key", code: 4, direction: "Up" });
    server.setReply("silent");
    vi.useFakeTimers();
    const inFlight = sendCommand(server.api, { ...TOUCH }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    await inFlight;
    vi.useRealTimers();
    // The next command reconnects, so anything the drop wrote has arrived.
    server.setReply("ok");
    await sendCommand(server.api, { ...TOUCH });
    expect(server.received.map((m) => m.cmd)).toEqual(["key", "key", "touch", "touch"]);
    await server.close();
  });

  it("waits for a cold edge Down while other commands on the socket complete", async () => {
    const server = await startServer();
    try {
      await sendCommand(server.api, { ...TOUCH });
      server.setReply((cmd) => (cmd === "edgeTouch" ? "withhold" : "ok"));
      vi.useFakeTimers();
      const down = sendCommand(server.api, { ...TOUCH, cmd: "edgeTouch", edge: "bottom" });
      await sendCommand(server.api, { cmd: "button", button: "home", direction: "Up" });
      await vi.advanceTimersByTimeAsync(30_000);
      server.flushWithheld();
      await expect(down).resolves.toEqual({});
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it("never resolves a command that was refused — no phantom success", async () => {
    const server = await startServer();
    server.setReply("error");
    const outcomes = await Promise.allSettled([
      sendCommand(server.api, { ...TOUCH }),
      sendCommand(server.api, { ...TOUCH, type: "Up" }),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
    await server.close();
  });
});

describe("gesture-tap — a lost tap is a failure, not `{ tapped: true }`", () => {
  it("reports success only when both touch events were acknowledged", async () => {
    const server = await startServer();
    const result = await gestureTapTool.execute(
      { simulatorServer: server.api } as never,
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", x: 0.5, y: 0.5 },
      undefined as never
    );
    expect(result.tapped).toBe(true);
    expect(server.received.map((m) => m.type)).toEqual(["Down", "Up"]);
    await server.close();
  });

  it("throws instead of claiming a tap the server rejected (#932 as a hard failure)", async () => {
    const server = await startServer();
    server.setReply("error");
    const err = await gestureTapTool
      .execute(
        { simulatorServer: server.api } as never,
        { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", x: 0.5, y: 0.5 },
        undefined as never
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SIMULATOR_COMMAND_REJECTED);
    // Bailed on the Down: the Up is never sent once the press is known lost.
    expect(server.received.map((m) => m.type)).toEqual(["Down"]);
    await server.close();
  });
});

describe("gesture-swipe — an aborted run still reports the abort", () => {
  it("keeps AbortError when the cleanup lift is refused, carrying it as `cause`", async () => {
    const server = await startServer();
    const controller = new AbortController();
    // Abort after the Down has landed, then refuse the lift: the abort is the
    // outcome callers key on by name, so it must survive the failed cleanup.
    let sends = 0;
    const abortAfterFirstSend = setInterval(() => {
      if (server.received.length > sends) {
        sends = server.received.length;
        server.setReply("error");
        controller.abort();
        clearInterval(abortAfterFirstSend);
      }
    }, 1);
    const err = await gestureSwipeTool
      .execute(
        { simulatorServer: server.api } as never,
        {
          udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
          fromX: 0.5,
          fromY: 0.7,
          toX: 0.5,
          toY: 0.3,
        },
        { signal: controller.signal } as never
      )
      .catch((e: unknown) => e);
    clearInterval(abortAfterFirstSend);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("AbortError");
    await server.close();
  });
});

describe("a late ack is never credited to a different command", () => {
  it("drops the reply to a timed-out command instead of settling the next one", async () => {
    const server = await startServer();
    await sendCommand(server.api, { ...TOUCH });

    // Command A is answered, but only after argent has given up on it.
    server.setReply("withhold");
    vi.useFakeTimers();
    const a = sendCommand(server.api, { ...TOUCH }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getFailureSignal(await a)?.error_code).toBe(FAILURE_CODES.SIMULATOR_COMMAND_ACK_TIMEOUT);
    vi.useRealTimers();

    // A's `{"id":"…","status":"ok"}` now lands. Command B must not inherit it:
    // crediting it would be the phantom success this change exists to remove.
    server.setReply("silent");
    let outcome = "pending";
    void sendCommand(server.api, { ...TOUCH, type: "Up" }).then(
      () => (outcome = "resolved"),
      () => (outcome = "rejected")
    );
    server.flushWithheld();
    await new Promise((r) => setTimeout(r, 50));

    // Rejected (the timed-out command tore the socket down) or still waiting on
    // its own ack — anything but resolved, which would mean B reported a
    // success that was really A's.
    expect(outcome).not.toBe("resolved");
    await server.close();
  });
});

describe("a dead simulator-server is replaced from an input command", () => {
  it("fails the refused tap without replaying it, and the next tap gets a new server", async () => {
    const dead = await startServer();
    await dead.close();
    const live = await startServer();
    const apis = [dead.api, live.api];
    let created = 0;

    const registry = new Registry();
    registry.registerBlueprint<SimulatorServerApi, unknown>({
      ...simulatorServerBlueprint,
      async factory() {
        const events = new TypedEventEmitter<ServiceEvents>();
        const api = {
          ...apis[created++]!,
          onConnectionRefused: () => events.emit("terminated", new Error("refused")),
        };
        return { api, dispose: async () => {}, events };
      },
    });
    registry.registerTool(gestureTapTool);
    const tap = () =>
      registry.invokeTool<{ tapped: boolean }>("gesture-tap", {
        udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
        x: 0.5,
        y: 0.5,
      });

    await expect(tap()).rejects.toThrow("The next call connects to a new simulator-server");
    expect(created).toBe(1);
    await expect(tap()).resolves.toMatchObject({ tapped: true });
    expect(created).toBe(2);
    expect(live.received.map((m) => m.type)).toEqual(["Down", "Up"]);
    await live.close();
  });

  it("tears down every instance that shares the refused socket", async () => {
    const dead = await startServer();
    await dead.close();
    const older = { ...dead.api, onConnectionRefused: vi.fn() };
    const newer = { ...dead.api, onConnectionRefused: vi.fn() };
    const touch = { cmd: "touch", type: "Down", x: 0.5, y: 0.5 };

    const sends = [sendCommand(older, touch), sendCommand(newer, touch)];

    for (const send of sends) await expect(send).rejects.toThrow("new simulator-server");
    expect(older.onConnectionRefused).toHaveBeenCalled();
    expect(newer.onConnectionRefused).toHaveBeenCalled();
  });
});
