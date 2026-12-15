import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { createClipboardTool } from "../src/tools/clipboard";

vi.mock("../src/utils/check-deps", () => ({ ensureDeps: vi.fn(async () => {}) }));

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
});
