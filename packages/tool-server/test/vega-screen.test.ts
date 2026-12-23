import { homedir } from "node:os";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { PNG } from "pngjs";
import { describe, it, expect, vi } from "vitest";

let target:
  { kind: "vvd"; serial: string; consolePort: number } | { kind: "device"; serial: string } = {
  kind: "vvd",
  serial: "emulator-5556",
  consolePort: 5556,
};
vi.mock("../src/utils/vega-target", () => ({
  resolveVegaTarget: async () => target,
}));

// `adb emu` exits 0 when the console refuses a command; the refusal is a `KO:` line on stdout.
const runAdb = vi.fn();
const shellBinary = vi.fn();
let flavor: "adb" | "vda" = "adb";
vi.mock("../src/utils/vega-bridge", () => ({
  vegaBridgeFlavor: async () => flavor,
  vegaRun: (...a: unknown[]) => runAdb(...a),
  vegaShellBinary: (...a: unknown[]) => shellBinary(...a),
}));

import { captureVegaScreenshotPng } from "../src/utils/vega-screen";

const TOKEN_FILE = join(homedir(), ".emulator_console_auth_token");

async function failureFor(stdout: string): Promise<string> {
  runAdb.mockResolvedValue({ stdout, stderr: "" });
  const err = await captureVegaScreenshotPng("amazon-test").catch((e: unknown) => e);
  return (err as Error).message;
}

describe("captureVegaScreenshotPng", () => {
  it("reports a mismatched console auth token, on one line", async () => {
    // What a VVD's console replies when the tool-server's token differs from its own.
    expect(
      await failureFor(
        "KO: authentication token does not match ~/.emulator_console_auth_token\r\nKO: unknown command, try 'help'\r\n"
      )
    ).toBe(
      `emulator console wrote no PNG for emulator-5556: KO: authentication token does not match ~/.emulator_console_auth_token; KO: unknown command, try 'help' (adb authenticates to the console with ${TOKEN_FILE}, which must be a regular file, not a symlink, holding the emulator's token)`
    );
  });

  it("names the token file when adb sent no auth", async () => {
    // A missing or symlinked token file: the console refuses the command as unknown.
    expect(await failureFor("KO: unknown command, try 'help'\r\n")).toContain(
      `with ${TOKEN_FILE}, which must be a regular file, not a symlink`
    );
  });

  it("keeps the token hint off other refusals", async () => {
    expect(await failureFor("KO: Failed to take screenshot\r\n")).toBe(
      "emulator console wrote no PNG for emulator-5556: KO: Failed to take screenshot"
    );
    // Only the last line is the verdict.
    expect(await failureFor("KO: unknown command, try 'help'\r\nOK\r\n")).toBe(
      "emulator console wrote no PNG for emulator-5556: KO: unknown command, try 'help'; OK"
    );
  });

  it("says the reply was empty rather than ending on a bare colon", async () => {
    expect(await failureFor("")).toBe(
      "emulator console wrote no PNG for emulator-5556: empty reply"
    );
  });
});

function tinyPng(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(200);
  return PNG.sync.write(png);
}

describe("captureVegaScreenshotPng on a vega- device", () => {
  it("decodes the PNG the device streams back, past any shell noise before it", async () => {
    target = { kind: "device", serial: "ABC123" };
    shellBinary.mockResolvedValue(Buffer.concat([Buffer.from("warning: x\n"), tinyPng(4, 3)]));
    const out = PNG.sync.read(
      await readFile(await captureVegaScreenshotPng("vega-ABC123", { scale: 1 }))
    );
    expect([out.width, out.height]).toEqual([4, 3]);
    // One round trip: capture and stream in the same command.
    expect(shellBinary).toHaveBeenCalledTimes(1);
  });

  it("fails when the device returns no PNG", async () => {
    target = { kind: "device", serial: "ABC123" };
    shellBinary.mockResolvedValue(Buffer.from(""));
    await expect(captureVegaScreenshotPng("vega-ABC123")).rejects.toThrow(/returned no PNG/);
  });
});

describe("captureVegaScreenshotPng on the VVD with only vda", () => {
  it("drives the emulator console socket directly", async () => {
    flavor = "vda";
    const seen: string[] = [];
    const server = createServer((socket) => {
      socket.write("Android Console: type 'help' for a list of commands\r\nOK\r\n");
      socket.setEncoding("utf-8");
      let buffer = "";
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          seen.push(line.startsWith("auth ") ? "auth <token>" : line);
          if (line.startsWith("screenrecord screenshot ")) {
            void writeFile(join(line.split(" ")[2]!, "shot.png"), tinyPng(2, 2)).then(() =>
              socket.write("OK\r\n")
            );
          } else if (line !== "quit") socket.write("OK\r\n");
          else socket.end();
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    target = {
      kind: "vvd",
      serial: "emulator-x",
      consolePort: (server.address() as AddressInfo).port,
    };
    try {
      const out = PNG.sync.read(
        await readFile(await captureVegaScreenshotPng("amazon-test", { scale: 1 }))
      );
      expect([out.width, out.height]).toEqual([2, 2]);
      expect(seen.filter((l) => l !== "auth <token>")[0]).toMatch(/^screenrecord screenshot /);
    } finally {
      flavor = "adb";
      server.close();
    }
  });
});
