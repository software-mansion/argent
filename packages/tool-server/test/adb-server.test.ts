import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as net from "node:net";
import {
  adbCommandPrefix,
  adbServerAddress,
  adbServerShell,
  configuredAdbServerPort,
} from "../src/utils/adb-server";

/**
 * A fake adb server speaking just enough of the real protocol (4-hex-digit
 * length prefix, OKAY/FAIL statuses, `host:transport:` then `shell:`) to drive
 * `adbServerShell` end to end over a real socket. Every scenario is a script of
 * how the server reacts to each message it receives.
 */
type Script = (message: string, socket: net.Socket, index: number) => void;

const servers: net.Server[] = [];

async function fakeAdbServer(script: Script): Promise<number> {
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    let index = 0;
    socket.on("data", (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 4) {
        const len = parseInt(pending.subarray(0, 4).toString("latin1"), 16);
        if (pending.length < 4 + len) return;
        const message = pending.subarray(4, 4 + len).toString("utf8");
        pending = pending.subarray(4 + len);
        script(message, socket, index++);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

const fail = (socket: net.Socket, message: string) =>
  socket.write(`FAIL${message.length.toString(16).padStart(4, "0")}${message}`);

// adbServerShell reads the adb client's own variables from process.env, and
// ADB_SERVER_SOCKET or ANDROID_ADB_SERVER_ADDRESS in the developer's shell would
// send it past the fake server. Clear them per test and put them back after.
beforeEach(() => {
  vi.stubEnv("ADB_SERVER_SOCKET", undefined);
  vi.stubEnv("ANDROID_ADB_SERVER_ADDRESS", undefined);
  vi.stubEnv("ANDROID_ADB_SERVER_PORT", undefined);
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  vi.unstubAllEnvs();
});

describe("adbServerShell", () => {
  it("selects the device, runs the command and returns its output", async () => {
    const seen: string[] = [];
    const port = await fakeAdbServer((message, socket) => {
      seen.push(message);
      if (message.startsWith("host:transport:")) socket.write("OKAY");
      else if (message.startsWith("shell:")) {
        socket.write("OKAY");
        socket.end("mCurrentOrientation=1\n");
      }
    });
    vi.stubEnv("ANDROID_ADB_SERVER_PORT", String(port));

    const out = await adbServerShell("emulator-5554", "dumpsys display | grep mCurrentOrientation");

    expect(out).toBe("mCurrentOrientation=1\n");
    expect(seen).toEqual([
      "host:transport:emulator-5554",
      "shell:dumpsys display | grep mCurrentOrientation",
    ]);
  });

  it("handles output that arrives in the same packet as the OKAY", async () => {
    const port = await fakeAdbServer((message, socket) => {
      if (message.startsWith("host:transport:")) socket.write("OKAY");
      else socket.end("OKAYmRotation=3\n");
    });
    vi.stubEnv("ANDROID_ADB_SERVER_PORT", String(port));

    expect(await adbServerShell("emulator-5554", "x")).toBe("mRotation=3\n");
  });

  it("rejects when the server does not know the serial", async () => {
    const port = await fakeAdbServer((message, socket) => {
      if (message.startsWith("host:transport:")) fail(socket, "device 'nope' not found");
    });
    vi.stubEnv("ANDROID_ADB_SERVER_PORT", String(port));

    await expect(adbServerShell("nope", "true")).rejects.toThrow(/device 'nope' not found/);
  });

  it("rejects when nothing is listening, so the caller falls back to the client", async () => {
    const port = await fakeAdbServer(() => {});
    await new Promise((r) => servers.pop()!.close(r));
    vi.stubEnv("ANDROID_ADB_SERVER_PORT", String(port));

    await expect(adbServerShell("emulator-5554", "true")).rejects.toThrow();
  });

  it("rejects when the server hangs past the timeout", async () => {
    const port = await fakeAdbServer(() => {});
    vi.stubEnv("ANDROID_ADB_SERVER_PORT", String(port));

    await expect(adbServerShell("emulator-5554", "true", { timeoutMs: 50 })).rejects.toThrow(
      /timed out/
    );
  });

  it("rejects when the connection closes before the command was accepted", async () => {
    const port = await fakeAdbServer((message, socket) => {
      if (message.startsWith("host:transport:")) socket.write("OKAY");
      else socket.destroy();
    });
    vi.stubEnv("ANDROID_ADB_SERVER_PORT", String(port));

    await expect(adbServerShell("emulator-5554", "true")).rejects.toThrow(/before answering/);
  });
});

describe("adbServerAddress", () => {
  it("defaults to the client's default server", () => {
    expect(adbServerAddress({})).toEqual({ host: "127.0.0.1", port: 5037 });
  });

  it("honours ANDROID_ADB_SERVER_PORT and ANDROID_ADB_SERVER_ADDRESS", () => {
    expect(
      adbServerAddress({ ANDROID_ADB_SERVER_PORT: "6000", ANDROID_ADB_SERVER_ADDRESS: "10.0.0.2" })
    ).toEqual({ host: "10.0.0.2", port: 6000 });
  });

  it("lets ADB_SERVER_SOCKET win, with and without a host", () => {
    expect(adbServerAddress({ ADB_SERVER_SOCKET: "tcp:localhost:5555" })).toEqual({
      host: "localhost",
      port: 5555,
    });
    expect(
      adbServerAddress({ ADB_SERVER_SOCKET: "tcp:5555", ANDROID_ADB_SERVER_PORT: "1" })
    ).toEqual({
      host: "127.0.0.1",
      port: 5555,
    });
  });

  it("ignores a malformed port rather than connecting somewhere surprising", () => {
    expect(adbServerAddress({ ANDROID_ADB_SERVER_PORT: "lots" })).toEqual({
      host: "127.0.0.1",
      port: 5037,
    });
  });
});

describe("configuredAdbServerPort", () => {
  it("returns the configured port when the environment names no server", () => {
    expect(configuredAdbServerPort({}, 5038)).toBe("5038");
  });

  it("leaves a server the environment names alone, as adb does", () => {
    expect(configuredAdbServerPort({ ANDROID_ADB_SERVER_PORT: "6000" }, 5038)).toBeNull();
    expect(configuredAdbServerPort({ ADB_SERVER_SOCKET: "tcp:5555" }, 5038)).toBeNull();
  });

  it("returns null when nothing is configured", () => {
    expect(configuredAdbServerPort({}, null)).toBeNull();
  });
});

describe("adbCommandPrefix", () => {
  it.each([
    { name: "adds nothing for adb's default server", env: {}, prefix: "" },
    {
      name: "adds nothing for the default port named explicitly",
      env: { ANDROID_ADB_SERVER_PORT: "5037" },
      prefix: "",
    },
    {
      name: "adds nothing for the default host named explicitly",
      env: { ANDROID_ADB_SERVER_ADDRESS: "localhost" },
      prefix: "",
    },
    {
      name: "names a non-default port",
      env: { ANDROID_ADB_SERVER_PORT: "5038" },
      prefix: "ANDROID_ADB_SERVER_PORT=5038 ",
    },
    {
      name: "names a non-default port and host",
      env: { ANDROID_ADB_SERVER_PORT: "6000", ANDROID_ADB_SERVER_ADDRESS: "10.0.0.2" },
      prefix: "ANDROID_ADB_SERVER_PORT=6000 ANDROID_ADB_SERVER_ADDRESS=10.0.0.2 ",
    },
    {
      name: "names a non-default host alone",
      env: { ANDROID_ADB_SERVER_ADDRESS: "10.0.0.2" },
      prefix: "ANDROID_ADB_SERVER_ADDRESS=10.0.0.2 ",
    },
    {
      name: "mirrors ADB_SERVER_SOCKET verbatim",
      env: { ADB_SERVER_SOCKET: "tcp:10.0.0.2:5555" },
      prefix: "ADB_SERVER_SOCKET=tcp:10.0.0.2:5555 ",
    },
    {
      name: "lets ADB_SERVER_SOCKET win over the port, as adb does",
      env: { ADB_SERVER_SOCKET: "tcp:5555", ANDROID_ADB_SERVER_PORT: "5038" },
      prefix: "ADB_SERVER_SOCKET=tcp:5555 ",
    },
  ])("$name", ({ env, prefix }) => {
    expect(adbCommandPrefix(env)).toBe(prefix);
  });
});
