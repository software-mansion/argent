import { describe, it, expect, vi, beforeEach } from "vitest";

// Stubbed below the real runAdb, so the tests see which of adb's streams the handler reads.
const execFileMock = vi.fn();
// The `timeout` execFile was given for each call.
const execFileTimeouts: unknown[] = [];
// The environment adb ran with for each call.
const execFileEnvs: (NodeJS.ProcessEnv | undefined)[] = [];
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: readonly string[],
      opts: unknown,
      cb?: (err: Error | null, out: { stdout: string; stderr: string }) => void
    ) => {
      const callback = typeof opts === "function" ? opts : cb!;
      execFileTimeouts.push((opts as { timeout?: number }).timeout);
      const out = execFileMock(cmd, args) as { stdout: string; stderr: string };
      // As adb does: with ADB_TRACE in its environment it traces the command to stderr.
      const env = (typeof opts === "object" && opts && "env" in opts ? opts.env : process.env) as
        NodeJS.ProcessEnv | undefined;
      execFileEnvs.push(env);
      const trace = env?.ADB_TRACE
        ? `D adb : adb_client.cpp:355 adb_connect: service: shell,v2,raw:${args.at(-1)}\n`
        : "";
      callback(null, { stdout: out.stdout, stderr: trace + out.stderr });
    },
  };
});

vi.mock("../src/utils/android-binary", () => ({
  resolveAndroidBinary: vi.fn(async (name: "adb" | "emulator") => name),
  __resetAndroidBinaryCacheForTesting: () => {},
}));

import type { DeviceInfo } from "@argent/registry";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { androidImpl } from "../src/tools/open-url/platforms/android";

const SERIAL = "emulator-5554";
const device = { id: SERIAL, platform: "android", kind: "emulator" } as DeviceInfo;

// Verbatim `adb shell am start -a android.intent.action.VIEW -d <url>` output
// from an API 34 emulator. adb exits 0 in every case, as before Android 14 QPR2.
const UNRESOLVED = {
  stdout: "Starting: Intent { act=android.intent.action.VIEW dat=nosuchscheme://x/... }\n",
  stderr:
    "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=nosuchscheme://x/... flg=0x10000000 }\n",
};
const OPENED_DENIED_HOST = {
  stdout:
    "Starting: Intent { act=android.intent.action.VIEW dat=https://denied.example.com/... }\n",
  stderr: "",
};

function openUrl(url: string) {
  return androidImpl.handler({}, { udid: SERIAL, url }, device);
}

beforeEach(() => {
  execFileMock.mockReset();
  execFileTimeouts.length = 0;
  execFileEnvs.length = 0;
});

describe("open-url on Android judges am start by both of adb's streams", () => {
  it("fails when no activity resolves the URL, which am start reports only on stderr", async () => {
    execFileMock.mockReturnValue(UNRESOLVED);

    const err = await openUrl("nosuchscheme://x").then(
      () => null,
      (e: unknown) => e
    );

    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.ANDROID_OPEN_URL_FAILED);
    expect((err as Error).message).toBe(
      "open-url failed: Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=nosuchscheme://x/... flg=0x10000000 } No installed app handles this URL: check its scheme, or open the app with `launch-app`."
    );
  });

  it("fails when am start exits non-zero with output no failure pattern matches", async () => {
    execFileMock.mockReturnValue({
      stdout: "argent-am-start-exit:255\n",
      stderr: "Exception occurred while executing 'start':\njava.lang.IllegalArgumentException\n",
    });

    const err = await openUrl("myapp://home").catch((e: unknown) => e);

    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.ANDROID_OPEN_URL_FAILED);
    expect((err as Error).message).toMatch(
      /^open-url failed: Exception .*IllegalArgumentException$/s
    );
  });

  it("fails when an old device's shell merges the error into stdout", async () => {
    execFileMock.mockReturnValue({ stdout: UNRESOLVED.stdout + UNRESOLVED.stderr, stderr: "" });

    await expect(openUrl("nosuchscheme://x")).rejects.toThrow(/unable to resolve Intent/);
  });

  it("succeeds for a URL that names a failure word when ADB_TRACE is set", async () => {
    vi.stubEnv("ADB_TRACE", "all");
    try {
      execFileMock.mockReturnValue(OPENED_DENIED_HOST);

      await expect(openUrl("https://denied.example.com/x")).resolves.toMatchObject({
        opened: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the rest of the environment adb needs to reach a non-default adb server", async () => {
    vi.stubEnv("ADB_TRACE", "all");
    vi.stubEnv("ANDROID_ADB_SERVER_PORT", "5038");
    vi.stubEnv("ANDROID_ADB_SERVER_ADDRESS", "10.0.2.2");
    try {
      execFileMock.mockReturnValue(OPENED_DENIED_HOST);

      await openUrl("https://denied.example.com/x");

      expect(execFileEnvs).toHaveLength(1);
      expect(execFileEnvs[0]).toMatchObject({
        ANDROID_ADB_SERVER_PORT: "5038",
        ANDROID_ADB_SERVER_ADDRESS: "10.0.2.2",
      });
      expect(execFileEnvs[0]).not.toHaveProperty("ADB_TRACE");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("succeeds for a URL that names a failure word, since only am's verdict is matched", async () => {
    execFileMock.mockReturnValue(OPENED_DENIED_HOST);

    await expect(openUrl("https://denied.example.com/x")).resolves.toMatchObject({
      opened: true,
      url: "https://denied.example.com/x",
    });
  });

  it("succeeds when the intent was delivered to the running top activity", async () => {
    execFileMock.mockReturnValue({
      stdout: "Starting: Intent { act=android.intent.action.VIEW dat=myapp://home/... }\n",
      stderr:
        "Warning: Activity not started, intent has been delivered to currently running top-most instance.\n",
    });

    await expect(openUrl("myapp://home")).resolves.toMatchObject({ opened: true });
  });

  it("kills am start after 15 s", async () => {
    execFileMock.mockReturnValue({
      stdout: "Starting: Intent { act=android.intent.action.VIEW dat=myapp://home/... }\n",
      stderr: "",
    });

    await openUrl("myapp://home");

    expect(execFileTimeouts).toEqual([15_000]);
  });

  it("passes the URL single-quoted for the device shell", async () => {
    execFileMock.mockReturnValue({
      stdout: "Starting: Intent { act=android.intent.action.VIEW dat=https://x.test/... }\n",
      stderr: "",
    });

    await openUrl("https://x.test/?a=1&b='2'");

    expect(execFileMock).toHaveBeenCalledWith("adb", [
      "-s",
      SERIAL,
      "shell",
      `am start -a android.intent.action.VIEW -d 'https://x.test/?a=1&b='\\''2'\\'''; echo argent-am-start-exit:$?`,
    ]);
  });
});
