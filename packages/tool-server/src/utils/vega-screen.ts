import { mkdtemp, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { describeConsoleReply } from "./emulator-console";
import { scaleDecodedPng } from "./png-scale";
import { getScreenshotScaleOverride, tvDefaultScale } from "./simulator-client";
import { vegaBridgeFlavor, vegaRun, vegaShellBinary } from "./vega-bridge";
import { resolveVegaTarget } from "./vega-target";

/**
 * Capture the Vega screen as a PNG.
 *
 * The VVD is an Android-emulator-derived QEMU, so its emulator console captures
 * the composited display (GL surface included) host-side. With `adb`, that goes
 * through `adb emu`, which handles the console auth token. The SDK's `vda` has no
 * `emu`, so a host with only `vda` talks to the console socket directly.
 *
 * A `vega-` device has no emulator console: it is captured on the device with the
 * stock screenshooter and streamed back in the same round trip. The VVD is not
 * captured that way, because the screenshooter does not return there.
 */
export async function captureVegaScreenshotPng(
  udid: string,
  opts: { scale?: number } = {}
): Promise<string> {
  const target = await resolveVegaTarget(udid);
  if (target.kind === "device") return captureOnDevice(target.serial, opts);
  return captureViaEmulatorConsole(target.serial, target.consolePort, opts);
}

function screenshotError(stage: string, message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.VEGA_SCREENSHOT_FAILED,
    failure_stage: stage,
    failure_area: "tool_server",
    error_kind: "unknown",
  });
}

// Some images ship a second screenshooter build that exits 0 without writing a
// PNG, so each tool's output size is checked rather than its exit status, and the
// stock tool comes first.
const DEVICE_SHOT_TOOLS = ["gwsi-tool-screenshooter", "gwsi-tool-screenshooter2"];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function captureOnDevice(serial: string, opts: { scale?: number }): Promise<string> {
  // A fresh device path per capture, removed on exit: a stale file from an earlier
  // capture must never be streamed as the current screen.
  const devicePath = `/tmp/argent-shot-${process.hrtime.bigint()}.png`;
  const script =
    `p=${devicePath}; trap 'rm -f "$p"' EXIT; ` +
    DEVICE_SHOT_TOOLS.map((tool) => `{ ${tool} "$p" >/dev/null 2>&1; [ -s "$p" ]; }`).join(" || ") +
    ` && cat "$p"`;
  const bytes = await vegaShellBinary(serial, script, { timeoutMs: 20_000 });
  const start = bytes.indexOf(PNG_MAGIC);
  if (start < 0) {
    throw screenshotError(
      "vega_screenshot_device_no_png",
      `on-device screenshot returned no PNG for ${serial}`
    );
  }
  return scaleToTmp(PNG.sync.read(bytes.subarray(start)), opts);
}

async function scaleToTmp(decoded: PNG, opts: { scale?: number }): Promise<string> {
  // Without a `scale`, `ARGENT_SCREENSHOT_SCALE` applies, then the TV default size.
  const scaled = scaleDecodedPng(
    decoded,
    opts.scale ?? getScreenshotScaleOverride() ?? tvDefaultScale(decoded.width, decoded.height)
  );
  const outPath = join(tmpdir(), `vega-screenshot-${process.hrtime.bigint()}.png`);
  await writeFile(outPath, PNG.sync.write(scaled));
  return outPath;
}

async function captureViaEmulatorConsole(
  serial: string,
  port: number,
  opts: { scale?: number }
): Promise<string> {
  const outDir = await mkdtemp(join(tmpdir(), "vega-shot-"));
  try {
    // `screenrecord screenshot <dir>` writes the PNG host-side into the
    // directory under a name it picks.
    const command = ["screenrecord", "screenshot", outDir];
    const reply =
      (await vegaBridgeFlavor()) === "adb"
        ? (await vegaRun(["-s", serial, "emu", ...command], { timeoutMs: 20_000 })).stdout
        : await consoleCommand(port, command.join(" "), 20_000);
    const pngName = (await readdir(outDir)).find((f) => f.toLowerCase().endsWith(".png"));
    if (!pngName) {
      throw screenshotError(
        "vega_screenshot_no_png",
        `emulator console wrote no PNG for ${serial}: ${describeConsoleReply(reply)}`
      );
    }
    return await scaleToTmp(PNG.sync.read(await readFile(join(outDir, pngName))), opts);
  } finally {
    await rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * One command on the emulator console at `127.0.0.1:<port>`, authenticated with the
 * token in `~/.emulator_console_auth_token` when that file holds one, as `adb emu`
 * does. Resolves with everything the console sent, ending at the command's `OK` or
 * `KO:` line.
 */
async function consoleCommand(port: number, command: string, timeoutMs: number): Promise<string> {
  const token = (
    await readFile(join(homedir(), ".emulator_console_auth_token"), "utf-8").catch(() => "")
  ).trim();
  const steps = [...(token ? [`auth ${token}`] : []), command];
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let buffer = "";
    let reply = "";
    let step = -1;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`emulator console on port ${port} did not answer in ${timeoutMs} ms`));
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      socket.end("quit\n");
      resolve(reply);
    };
    socket.setEncoding("utf-8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (step === steps.length - 1) reply += `${line}\n`;
        // The banner ends with `OK`, and so does every accepted command.
        if (line === "OK" || line.startsWith("KO:")) {
          if (step === steps.length - 1 || line.startsWith("KO:")) {
            if (step < steps.length - 1) reply += `${line}\n`;
            finish();
            return;
          }
          step += 1;
          socket.write(`${steps[step]}\n`);
        }
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // A console that closes before its verdict line: settle with what it sent.
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(reply || buffer);
    });
  });
}
