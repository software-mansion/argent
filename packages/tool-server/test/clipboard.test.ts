import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { createClipboardTool } from "../src/tools/clipboard";

vi.mock("../src/utils/check-deps", () => ({ ensureDeps: vi.fn(async () => {}) }));
vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: vi.fn(async () => false),
}));
vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: string[]) => ["simctl", ...args]),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));
vi.mock("../src/utils/ios-device/devicectl", () => ({
  ensureDeviceReady: vi.fn(async () => null),
  readPasteboardText: vi.fn(),
  setPasteboardText: vi.fn(),
}));

import { execFile } from "node:child_process";
import { isTvOsSimulator } from "../src/utils/ios-devices";
import { readPasteboardText, setPasteboardText } from "../src/utils/ios-device/devicectl";
import { __resetTypedSecretsForTesting, noteTypedSecrets } from "../src/utils/typed-secrets";

const IOS_UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEFFFF0000";
const ANDROID_SERIAL = "emulator-5554";
const API_URL = "http://127.0.0.1:49152";

function toolFor(api: unknown) {
  return createClipboardTool({ resolveService: vi.fn(async () => api) } as any);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("clipboard tool", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => jsonResponse(200, { status: "ok" }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    __resetTypedSecretsForTesting();
  });

  it("sets the Android emulator clipboard over simulator-server and returns the text", async () => {
    const result = await toolFor({ apiUrl: API_URL }).execute(
      {},
      { udid: ANDROID_SERIAL, text: "line 1\nline 2" }
    );

    expect(result).toEqual({ text: "line 1\nline 2" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_URL}/api/clipboard/text`);
    expect(JSON.parse(String(init.body))).toEqual({ text: "line 1\nline 2" });
  });

  it("reports a failed set as a clipboard failure, not a paste failure", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { error: "no pasteboard server" }));

    const err = await toolFor({ apiUrl: API_URL })
      .execute({}, { udid: IOS_UDID, text: "x" })
      .catch((e: unknown) => e);

    expect((err as Error).message).toMatch(/^Clipboard failed: could not set/);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.PASTE_CLIPBOARD_SET_FAILED);
  });

  it("refuses a read on Android without touching the device", async () => {
    const resolveService = vi.fn();
    const tool = createClipboardTool({ resolveService } as any);

    const err = await tool.execute({}, { udid: ANDROID_SERIAL }).catch((e: unknown) => e);

    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION
    );
    expect(resolveService).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a set on apksim, which has no device clipboard", async () => {
    const api = { apiUrl: `apksim://${ANDROID_SERIAL}`, transport: {} };

    const err = await toolFor(api)
      .execute({}, { udid: ANDROID_SERIAL, text: "x" })
      .catch((e: unknown) => e);

    expect((err as Error).message).toContain("apksim has no device clipboard");
    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the iOS simulator clipboard with pbpaste", async () => {
    vi.mocked(execFile).mockImplementationOnce(((
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (err: unknown, out?: unknown) => void
    ) => cb(null, { stdout: "copied\n", stderr: "" })) as never);

    await expect(toolFor({}).execute({}, { udid: IOS_UDID })).resolves.toEqual({
      text: "copied\n",
    });
    expect(vi.mocked(execFile).mock.calls[0]![1]).toEqual(["simctl", "pbpaste", IOS_UDID]);
  });

  it("reads a secret the client sent back as its placeholder", async () => {
    vi.mocked(execFile).mockImplementationOnce(((
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (err: unknown, out?: unknown) => void
    ) => cb(null, { stdout: "Pw-Secret-456", stderr: "" })) as never);

    await expect(
      toolFor({}).execute({}, { udid: IOS_UDID }, {
        clientSecrets: new Map([["PW", "Pw-Secret-456"]]),
      } as never)
    ).resolves.toEqual({ text: "{{secret:PW}}" });
  });

  it("reports a failed read with simctl's error", async () => {
    vi.mocked(execFile).mockImplementationOnce(((
      _cmd: string,
      _args: string[],
      _opts: unknown,
      cb: (err: unknown, out?: unknown) => void
    ) =>
      cb(
        Object.assign(new Error("Command failed"), {
          code: 1,
          stderr: "Unable to connect to device pasteboard.\n",
        })
      )) as never);

    const err = await toolFor({})
      .execute({}, { udid: IOS_UDID })
      .catch((e: unknown) => e);

    expect((err as Error).message).toContain("Unable to connect to device pasteboard.");
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.CLIPBOARD_READ_FAILED);
  });

  it("refuses an Apple TV simulator, which has no pasteboard", async () => {
    vi.mocked(isTvOsSimulator).mockResolvedValueOnce(true);

    const err = await toolFor({ apiUrl: API_URL })
      .execute({}, { udid: IOS_UDID, text: "x" })
      .catch((e: unknown) => e);

    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("clipboard tool on an iPhone", () => {
  afterEach(() => __resetTypedSecretsForTesting());

  it("reads a pasted secret back as its placeholder", async () => {
    noteTypedSecrets("00008110-001455603CF8801E", [{ name: "PHONE_PW", value: "Phone-Pw-789" }]);
    vi.mocked(readPasteboardText).mockResolvedValueOnce("Phone-Pw-789");

    await expect(toolFor({}).execute({}, { udid: "00008110-001455603CF8801E" })).resolves.toEqual({
      text: "{{secret:PHONE_PW}}",
    });
  });

  it("names the Xcode update when devicectl has no pasteboard command", async () => {
    vi.mocked(setPasteboardText).mockRejectedValueOnce(
      new Error("Failed to set the pasteboard: Error: Unknown option '--device'")
    );

    const err = await toolFor({})
      .execute({}, { udid: "00008110-001455603CF8801E", text: "hi" })
      .catch((e: unknown) => e);

    expect((err as Error).message).toContain("Xcode 27.1 or later");
    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION
    );
  });

  it("is hidden from MCP", () => {
    expect(toolFor({}).hideFromMcp).toBe(true);
  });
});
