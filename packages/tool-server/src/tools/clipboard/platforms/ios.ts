import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type Registry,
} from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { UnsupportedOperationError } from "../../../utils/capability";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { isTvOsSimulator } from "../../../utils/ios-devices";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import type { ClipboardParams, ClipboardResult } from "../schema";
import { writeClipboard } from "./shared";

const execFileAsync = promisify(execFile);

async function readClipboard(udid: string): Promise<string> {
  const args = await simctlArgsForUdid(udid, ["pbpaste", udid]);
  try {
    const { stdout } = await execFileAsync("xcrun", args, {
      timeout: 15_000,
      killSignal: SIMCTL_KILL_SIGNAL,
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    throw new FailureError(
      `Failed to read the clipboard of ${udid}: ${stderr || (err as Error).message}`,
      {
        error_code: FAILURE_CODES.CLIPBOARD_READ_FAILED,
        failure_stage: "ios_clipboard_pbpaste",
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata(err, "xcrun_simctl"),
      },
      { cause: err as Error }
    );
  }
}

export function makeIosImpl(
  registry: Registry
): PlatformImpl<Record<string, never>, ClipboardParams, ClipboardResult> {
  return {
    requires: ["xcrun"],
    async handler(_services, { udid, text }, device) {
      if (await isTvOsSimulator(udid)) {
        throw new UnsupportedOperationError("clipboard", device, "tvOS has no pasteboard");
      }
      if (text === undefined) return { text: await readClipboard(udid) };
      await writeClipboard(registry, device, text);
      return { text };
    },
  };
}
