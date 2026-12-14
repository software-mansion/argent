import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { createPasteTool } from "../src/tools/paste";
import { InvalidToolInputError, UnsupportedOperationError } from "../src/utils/capability";
import { charToKeyPress } from "../src/tools/keyboard/key-codes";
import { PASTE_MISMATCH_WARNING } from "../src/tools/paste/platforms/ios";
import { READBACK_MISMATCH_WARNING } from "../src/tools/keyboard/ios-readback";
import type { AXTreeNode } from "../src/blueprints/ax-service";

vi.mock("../src/utils/check-deps", () => ({ ensureDeps: vi.fn(async () => {}) }));
vi.mock("../src/utils/ios-devices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/ios-devices")>();
  return { ...actual, isTvOsSimulator: vi.fn(async () => false) };
});
vi.mock("../src/utils/adb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/adb")>();
  return { ...actual, isAndroidTv: vi.fn(async () => false) };
});
vi.mock("../src/utils/android-input", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/android-input")>();
  return { ...actual, injectAndroidKeycode: vi.fn(async () => {}) };
});

import { isTvOsSimulator } from "../src/utils/ios-devices";
import { isAndroidTv } from "../src/utils/adb";
import { injectAndroidKeycode } from "../src/utils/android-input";

const IOS_UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEFFFF0000";
const ANDROID_SERIAL = "emulator-5554";
const ANDROID_PHONE_SERIAL = "R5CT10ABCDE";
const CHROMIUM_UDID = "chromium-cdp-9222";
const VEGA_SERIAL = "vega-00000000";
const API_URL = "http://127.0.0.1:49152";

/** A fake simulator-server API recording the HID key events it receives. */
function fakeApi() {
  const keys: Array<[string, number]> = [];
  return {
    keys,
    api: {
      apiUrl: API_URL,
      pressKey: (direction: string, code: number) => keys.push([direction, code]),
    },
  };
}

/** One API for simulator-server and ax-service: ⌘V puts `landed` in the empty focused field. */
function emptyFieldScreen(landed: string | undefined) {
  const field: AXTreeNode = {
    index: 0,
    elementType: 49,
    frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
    value: "Email",
    hintShowing: true,
    traits: ["isEditing"],
  };
  return {
    apiUrl: API_URL,
    degraded: false,
    pressKey: (direction: string, code: number) => {
      if (landed !== undefined && direction === "Up" && code === 0xe3) {
        Object.assign(field, { value: landed, hintShowing: false });
      }
    },
    tree: async () => ({ alertVisible: false, nodes: [field], truncated: false }),
    fill: async (text: string) => ({
      focused: true,
      verified: !field.hintShowing && field.value === text,
    }),
  };
}

function toolFor(api: unknown) {
  return createPasteTool({ resolveService: vi.fn(async () => api) } as any);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("paste tool", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => jsonResponse(200, { status: "ok" }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  describe("iOS simulator", () => {
    it("fills the device clipboard over HTTP, then presses ⌘V as a chord", async () => {
      const { api, keys } = fakeApi();

      const result = await toolFor(api).execute({}, { udid: IOS_UDID, text: "123456" });

      expect(result).toEqual({ pasted: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`${API_URL}/api/clipboard/text`);
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({ text: "123456" });
      // ⌘ down, V down, V up, ⌘ up — a real chord, never a bare "v".
      expect(keys).toEqual([
        ["Down", 0xe3],
        ["Down", 0x19],
        ["Up", 0x19],
        ["Up", 0xe3],
      ]);
    });

    it("presses nothing when the clipboard cannot be set", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { error: "no pasteboard server" }));
      const { api, keys } = fakeApi();

      const err = await toolFor(api)
        .execute({}, { udid: IOS_UDID, text: "x" })
        .catch((e: unknown) => e);
      expect((err as Error).message).toContain("no pasteboard server");
      expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.PASTE_CLIPBOARD_SET_FAILED);
      expect(keys).toEqual([]);
    });

    it("reports a simulator-server without the clipboard route as unsupported", async () => {
      // axum answers an unknown route with a bare 404 and an empty body.
      fetchMock.mockResolvedValueOnce(new Response("", { status: 404 }));
      const { api, keys } = fakeApi();

      const err = await toolFor(api)
        .execute({}, { udid: IOS_UDID, text: "x" })
        .catch((e: unknown) => e);
      expect((err as Error).message).toMatch(/no clipboard endpoint.*keyboard tool/s);
      expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.PASTE_CLIPBOARD_UNSUPPORTED);
      expect(keys).toEqual([]);
    });

    it("serializes concurrent pastes on one device so each fill precedes its own chord", async () => {
      const events: string[] = [];
      const api = {
        apiUrl: API_URL,
        pressKey: (direction: string, code: number) => events.push(`key ${direction} ${code}`),
      };
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        events.push(`fill ${JSON.parse(String(init.body)).text}`);
        return jsonResponse(200, { status: "ok" });
      });
      const tool = toolFor(api);

      await Promise.all([
        tool.execute({}, { udid: IOS_UDID, text: "first" }),
        tool.execute({}, { udid: IOS_UDID, text: "second" }),
      ]);

      expect(events).toEqual([
        "fill first",
        "key Down 227",
        "key Down 25",
        "key Up 25",
        "key Up 227",
        "fill second",
        "key Down 227",
        "key Down 25",
        "key Up 25",
        "key Up 227",
      ]);
    });

    it("keeps queuing after a failed paste on the same device", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { error: "boom" }));
      const { api, keys } = fakeApi();
      const tool = toolFor(api);

      const [first, second] = await Promise.allSettled([
        tool.execute({}, { udid: IOS_UDID, text: "a" }),
        tool.execute({}, { udid: IOS_UDID, text: "b" }),
      ]);

      expect(first.status).toBe("rejected");
      expect(second.status).toBe("fulfilled");
      expect(keys).toHaveLength(4);
    });

    describe("a secret", () => {
      const REFUSED = {
        error:
          "failed to set clipboard text: refused to set sensitive text: the device's pasteboard " +
          "is shared with the host",
      };

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("goes to the clipboard as sensitive and is pasted when the clipboard takes it", async () => {
        vi.stubEnv("ARGENT_SECRET_APP_PASSWORD", "Ab1!");
        const { api, keys } = fakeApi();

        const result = await toolFor(api).execute(
          {},
          { udid: IOS_UDID, text: "{{secret:APP_PASSWORD}}" }
        );

        expect(result).toEqual({ pasted: true });
        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(JSON.parse(String(init.body))).toEqual({ text: "Ab1!", sensitive: true });
        expect(keys).toEqual([
          ["Down", 0xe3],
          ["Down", 0x19],
          ["Up", 0x19],
          ["Up", 0xe3],
        ]);
      });

      it("is typed instead, with no paste shortcut, when the clipboard refuses it", async () => {
        vi.stubEnv("ARGENT_SECRET_APP_PASSWORD", "Ab1!");
        fetchMock.mockResolvedValueOnce(jsonResponse(200, REFUSED));
        const { api, keys } = fakeApi();

        const result = await toolFor(api).execute(
          {},
          { udid: IOS_UDID, text: "{{secret:APP_PASSWORD}}" }
        );

        expect(result).toEqual({ pasted: true, via: "keyboard" });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // A, b, 1, ! — Shift around A and !, and no ⌘ anywhere.
        const downs = keys.filter(([direction]) => direction === "Down").map(([, code]) => code);
        expect(downs).toEqual([
          0xe1,
          charToKeyPress("A")!.keyCode,
          charToKeyPress("b")!.keyCode,
          charToKeyPress("1")!.keyCode,
          0xe1,
          charToKeyPress("!")!.keyCode,
        ]);
        expect(downs).not.toContain(0xe3);
        expect(JSON.stringify(result)).not.toContain("Ab1!");
      });

      it("warns as keyboard does when the typed secret does not land in the empty field", async () => {
        vi.stubEnv("ARGENT_SECRET_APP_PASSWORD", "Ab1!");
        fetchMock.mockResolvedValueOnce(jsonResponse(200, REFUSED));

        const result = await toolFor(emptyFieldScreen(undefined)).execute(
          {},
          { udid: IOS_UDID, text: "{{secret:APP_PASSWORD}}" }
        );

        expect(result).toEqual({
          pasted: true,
          via: "keyboard",
          verified: false,
          warning: READBACK_MISMATCH_WARNING,
        });
      });

      it("is not typed at all when the keyboard cannot type one of its characters", async () => {
        vi.stubEnv("ARGENT_SECRET_APP_PASSWORD", "pässwort");
        fetchMock.mockResolvedValueOnce(jsonResponse(200, REFUSED));
        const { api, keys } = fakeApi();

        const err = await toolFor(api)
          .execute({}, { udid: IOS_UDID, text: "{{secret:APP_PASSWORD}}" })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(InvalidToolInputError);
        expect(getFailureSignal(err)?.error_code).toBe(
          FAILURE_CODES.KEYBOARD_CHARACTER_UNSUPPORTED
        );
        expect((err as Error).message).not.toMatch(/ä|pässwort/);
        expect(keys).toEqual([]);
      });

      it.each([
        ["a newline", "ab\ncd"],
        ["a carriage return", "ab\rcd"],
        ["a tab", "ab\tcd"],
      ])(
        "is not typed at all when it holds %s, which typing would press as a key",
        async (_label, value) => {
          vi.stubEnv("ARGENT_SECRET_APP_PASSWORD", value);
          fetchMock.mockResolvedValueOnce(jsonResponse(200, REFUSED));
          const { api, keys } = fakeApi();

          const err = await toolFor(api)
            .execute({}, { udid: IOS_UDID, text: "{{secret:APP_PASSWORD}}" })
            .catch((e: unknown) => e);

          expect(getFailureSignal(err)?.error_code).toBe(
            FAILURE_CODES.KEYBOARD_CHARACTER_UNSUPPORTED
          );
          expect((err as Error).message).not.toContain(value);
          expect(keys).toEqual([]);
        }
      );

      it("is never sent as sensitive when the text holds no placeholder", async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse(200, REFUSED));
        const { api, keys } = fakeApi();

        const err = await toolFor(api)
          .execute({}, { udid: IOS_UDID, text: "plain" })
          .catch((e: unknown) => e);

        const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(JSON.parse(String(init.body))).toEqual({ text: "plain" });
        expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.PASTE_CLIPBOARD_SET_FAILED);
        expect(keys).toEqual([]);
      });
    });

    it("rejects a tvOS simulator before resolving a simulator-server", async () => {
      vi.mocked(isTvOsSimulator).mockResolvedValueOnce(true);
      const resolveService = vi.fn();
      const tool = createPasteTool({ resolveService } as any);

      await expect(tool.execute({}, { udid: IOS_UDID, text: "x" })).rejects.toBeInstanceOf(
        UnsupportedOperationError
      );
      expect(resolveService).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe("reading the field back", () => {
      it("verifies a paste that lands in the empty field", async () => {
        const api = emptyFieldScreen("user@example.com");

        const result = await toolFor(api).execute({}, { udid: IOS_UDID, text: "user@example.com" });

        expect(result).toEqual({ pasted: true, verified: true });
      });

      it("warns when the field stays empty, as when the app refuses paste", async () => {
        const api = emptyFieldScreen(undefined);

        const result = await toolFor(api).execute({}, { udid: IOS_UDID, text: "user@example.com" });

        expect(result).toEqual({ pasted: true, verified: false, warning: PASTE_MISMATCH_WARNING });
      });
    });
  });

  describe("Android emulator", () => {
    it("fills the clipboard, then injects KEYCODE_PASTE over adb", async () => {
      const { api, keys } = fakeApi();

      const result = await toolFor(api).execute({}, { udid: ANDROID_SERIAL, text: "otp-42" });

      expect(result).toEqual({ pasted: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))
      ).toEqual({ text: "otp-42" });
      expect(vi.mocked(injectAndroidKeycode)).toHaveBeenCalledWith(ANDROID_SERIAL, 279);
      // No HID chord on Android — the emulator drops those on hw.keyboard=no AVDs.
      expect(keys).toEqual([]);
    });

    it("does not press paste when the clipboard set fails", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { error: "grpc unavailable" }));
      const { api } = fakeApi();

      const err = await toolFor(api)
        .execute({}, { udid: ANDROID_SERIAL, text: "x" })
        .catch((e: unknown) => e);
      expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.PASTE_CLIPBOARD_SET_FAILED);
      expect(vi.mocked(injectAndroidKeycode)).not.toHaveBeenCalled();
    });

    it("leaves apksim's paste to its transport, which refuses it, instead of a silent adb key", async () => {
      const refused = new Error("Argent does not support paste on apksim.");
      const api = { transport: { paste: vi.fn(async () => Promise.reject(refused)) } };

      await expect(toolFor(api).execute({}, { udid: ANDROID_SERIAL, text: "x" })).rejects.toThrow(
        refused.message
      );
      expect(vi.mocked(injectAndroidKeycode)).not.toHaveBeenCalled();
    });

    it("rejects an Android TV emulator", async () => {
      vi.mocked(isAndroidTv).mockResolvedValueOnce(true);
      const { api } = fakeApi();

      await expect(
        toolFor(api).execute({}, { udid: ANDROID_SERIAL, text: "x" })
      ).rejects.toBeInstanceOf(UnsupportedOperationError);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("capability gate", () => {
    it.each([
      ["a physical Android phone", ANDROID_PHONE_SERIAL],
      ["a Chromium app", CHROMIUM_UDID],
      ["a Vega device", VEGA_SERIAL],
    ])("rejects %s without touching any backend", async (_label, udid) => {
      const resolveService = vi.fn();
      const tool = createPasteTool({ resolveService } as any);

      await expect(tool.execute({}, { udid, text: "x" })).rejects.toBeInstanceOf(
        UnsupportedOperationError
      );
      expect(resolveService).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(vi.mocked(injectAndroidKeycode)).not.toHaveBeenCalled();
    });
  });

  describe("schema", () => {
    it("requires non-empty text", () => {
      const tool = toolFor({});
      expect(tool.zodSchema!.safeParse({ udid: IOS_UDID, text: "" }).success).toBe(false);
      expect(tool.zodSchema!.safeParse({ udid: IOS_UDID }).success).toBe(false);
      expect(tool.zodSchema!.safeParse({ udid: IOS_UDID, text: "a" }).success).toBe(true);
    });
  });

  it("routes an ios-remote simulator through the transport's paste primitive", async () => {
    const paste = vi.fn(async () => {});
    const api = { apiUrl: "moq+remote://x", pressKey: vi.fn(), transport: { paste } };
    vi.doMock("../src/utils/sim-remote", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/utils/sim-remote")>();
      return { ...actual, isRemoteTvOsSimulator: vi.fn(async () => false) };
    });
    const { createPasteTool: create } = await import("../src/tools/paste");
    const tool = create({ resolveService: vi.fn(async () => api) } as any);

    await expect(tool.execute({}, { udid: `remote:${IOS_UDID}`, text: "abc" })).resolves.toEqual({
      pasted: true,
    });
    expect(paste).toHaveBeenCalledWith("abc");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(api.pressKey).not.toHaveBeenCalled();
  });

  it("warns when a paste on an ios-remote simulator leaves the field empty", async () => {
    const api = { ...emptyFieldScreen(undefined), transport: { paste: vi.fn(async () => {}) } };
    vi.doMock("../src/utils/sim-remote", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/utils/sim-remote")>();
      return { ...actual, isRemoteTvOsSimulator: vi.fn(async () => false) };
    });
    const { createPasteTool: create } = await import("../src/tools/paste");
    const tool = create({ resolveService: vi.fn(async () => api) } as any);

    await expect(tool.execute({}, { udid: `remote:${IOS_UDID}`, text: "abc" })).resolves.toEqual({
      pasted: true,
      verified: false,
      warning: PASTE_MISMATCH_WARNING,
    });
  });
});
