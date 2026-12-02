import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import { InvalidToolInputError } from "../src/utils/capability";
import { runSystemSettings } from "../src/tools/system-settings/engine";
import { androidSettingFailure, iosSettingFailure } from "../src/tools/system-settings/errors";
import type {
  SettingBackend,
  SettingDescriptor,
  SystemSettingsReadResult,
  SystemSettingsWriteResult,
} from "../src/tools/system-settings/types";

type Ctx = Record<string, never>;
const ctx: Ctx = {};

// Every device id is unique per test: the engine's per-device locks are
// module-level, so a shared id would chain tests behind each other.
let deviceCounter = 0;
function nextDevice(): string {
  deviceCounter += 1;
  return `device-${deviceCounter}`;
}

function codeOf(err: unknown): string | undefined {
  return getFailureSignal(err)?.error_code;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

/** The JSON object after "call system-settings with settings " in an error message. */
function undoFrom(message: string): unknown {
  const match = /with settings (\{.*\})\.$/.exec(message);
  if (!match) throw new Error(`no undo in: ${message}`);
  return JSON.parse(match[1]!);
}

interface FakeOptions {
  initial: unknown;
  settleMs?: number;
  minApi?: number;
  /** Value the device holds after a write; defaults to the written value. */
  stores?(value: unknown): unknown;
  write?(value: unknown): Promise<void>;
  read?(stored: unknown): Promise<unknown>;
  check?(value: unknown): Promise<string | null>;
  unavailable?(): Promise<string | null>;
}

/** A backend that keeps its value in memory and logs every read and write. */
function fakeBackend(key: string, log: string[], options: FakeOptions) {
  let stored = options.initial;
  const write = vi.fn(async (_ctx: Ctx, value: unknown) => {
    log.push(`${key}:write`);
    await options.write?.(value);
    stored = options.stores ? options.stores(value) : value;
  });
  const read = vi.fn(async () => {
    log.push(`${key}:read`);
    return options.read ? options.read(stored) : stored;
  });
  const backend: SettingBackend<Ctx, unknown> = {
    applies: "live",
    read,
    write,
    settleMs: options.settleMs,
    minApi: options.minApi,
    check: options.check ? (_ctx, value) => options.check!(value) : undefined,
    unavailable: options.unavailable ? () => options.unavailable!() : undefined,
  };
  return { backend, read, write };
}

function androidSetting(
  key: string,
  backend: SettingBackend<Ctx, unknown>
): SettingDescriptor<unknown> {
  return { key, schema: z.unknown(), summary: key, android: backend as never };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("system-settings engine: checks before writes", () => {
  it("refuses every unsupported key at once and writes nothing", async () => {
    const log: string[] = [];
    const ok = fakeBackend("ok", log, { initial: false });
    const lowApi = fakeBackend("lowApi", log, { initial: false, minApi: 33 });
    const refused = fakeBackend("refused", log, {
      initial: false,
      check: async () => "this value would cut adb",
    });
    const gone = fakeBackend("gone", log, {
      initial: false,
      unavailable: async () => "the device has no mobile data",
    });
    const iosOnly: SettingDescriptor<unknown> = {
      key: "iosOnly",
      schema: z.unknown(),
      summary: "",
      ios: fakeBackend("iosOnly", log, { initial: false }).backend as never,
    };
    const nowhere: SettingDescriptor<unknown> = {
      key: "nowhere",
      schema: z.unknown(),
      summary: "",
    };

    const err = await rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId: nextDevice(),
        ctx,
        apiLevel: async () => 30,
        requested: {
          ok: true,
          iosOnly: true,
          nowhere: true,
          lowApi: true,
          refused: true,
          gone: true,
          typo: true,
        },
        settings: [
          androidSetting("ok", ok.backend),
          iosOnly,
          nowhere,
          androidSetting("lowApi", lowApi.backend),
          androidSetting("refused", refused.backend),
          androidSetting("gone", gone.backend),
        ],
      })
    );

    expect(err).toBeInstanceOf(InvalidToolInputError);
    expect(codeOf(err)).toBe(FAILURE_CODES.SYSTEM_SETTING_UNSUPPORTED);
    const message = (err as Error).message;
    expect(message).toContain("nothing was changed");
    expect(message).toContain("iosOnly: iOS only");
    expect(message).toContain("nowhere: not supported");
    expect(message).toContain("lowApi: needs Android API 33 or later, the device runs API 30");
    expect(message).toContain("refused: this value would cut adb");
    expect(message).toContain("gone: the device has no mobile data");
    expect(message).toContain("typo: unknown setting");
    expect(message).not.toContain("ok:");
    // Not even the supported setting was touched.
    expect(log.filter((event) => event.endsWith(":write"))).toEqual([]);
  });

  it("accepts a setting whose minApi the device meets", async () => {
    const log: string[] = [];
    const s = fakeBackend("s", log, { initial: false, minApi: 29 });
    const result = (await runSystemSettings<Ctx>({
      platform: "android",
      deviceId: nextDevice(),
      ctx,
      apiLevel: async () => 29,
      requested: { s: true },
      settings: [androidSetting("s", s.backend)],
    })) as SystemSettingsWriteResult;
    expect(result.settings.s!.value).toBe(true);
  });

  it.each([{}, { a: undefined }])(
    "refuses a settings object naming no setting: %j",
    async (req) => {
      const log: string[] = [];
      const a = fakeBackend("a", log, { initial: false });
      const err = await rejectionOf(
        runSystemSettings<Ctx>({
          platform: "android",
          deviceId: nextDevice(),
          ctx,
          requested: req,
          settings: [androidSetting("a", a.backend)],
        })
      );
      expect(err).toBeInstanceOf(InvalidToolInputError);
      expect(codeOf(err)).toBe(FAILURE_CODES.TOOL_INPUT_INVALID);
      expect(log).toEqual([]);
    }
  );
});

describe("system-settings engine: writes", () => {
  it("returns the read-back as value, the old value as previous, and restore", async () => {
    const log: string[] = [];
    const requested = ["de-DE", "en"];
    let readBack: unknown;
    const lang = fakeBackend("lang", log, {
      initial: ["en"],
      read: async (stored) => {
        // A fresh array every read, as a parser would build.
        readBack = Array.isArray(stored) ? [...stored] : stored;
        return readBack;
      },
    });
    const result = (await runSystemSettings<Ctx>({
      platform: "ios",
      deviceId: nextDevice(),
      ctx,
      requested: { lang: requested },
      settings: [{ key: "lang", schema: z.unknown(), summary: "", ios: lang.backend as never }],
    })) as SystemSettingsWriteResult;

    expect(result.settings.lang!.value).toEqual(requested);
    expect(result.settings.lang!.value).toBe(readBack);
    expect(result.settings.lang!.value).not.toBe(requested);
    expect(result.settings.lang!.previous).toEqual(["en"]);
    expect(result.restore).toEqual({ lang: ["en"] });
    expect(result.notes).toBeUndefined();
  });

  it("fails with SYSTEM_SETTING_NOT_APPLIED when the device reads back another value", async () => {
    const log: string[] = [];
    const a = fakeBackend("a", log, { initial: "light", stores: () => "light" });
    const err = await rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId: nextDevice(),
        ctx,
        requested: { a: "dark" },
        settings: [androidSetting("a", a.backend)],
      })
    );
    expect(codeOf(err)).toBe(FAILURE_CODES.SYSTEM_SETTING_NOT_APPLIED);
    const message = (err as Error).message;
    expect(message).toContain('reads back "light"');
    expect(undoFrom(message)).toEqual({ a: "light" });
  });

  it("polls the read-back until a late value arrives within settleMs", async () => {
    vi.useFakeTimers();
    const log: string[] = [];
    let readsAfterWrite = 0;
    let written = false;
    const radio = fakeBackend("radio", log, {
      initial: false,
      settleMs: 5_000,
      write: async () => {
        written = true;
      },
      // The radio reports the new state on the third read after the write.
      read: async () => {
        if (!written) return false;
        readsAfterWrite += 1;
        return readsAfterWrite >= 3;
      },
    });
    const call = runSystemSettings<Ctx>({
      platform: "android",
      deviceId: nextDevice(),
      ctx,
      requested: { radio: true },
      settings: [androidSetting("radio", radio.backend)],
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const result = (await call) as SystemSettingsWriteResult;
    expect(result.settings.radio).toMatchObject({ value: true, previous: false });
    expect(readsAfterWrite).toBe(3);
  });

  it("gives up polling once settleMs runs out", async () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const radio = fakeBackend("radio", log, {
      initial: false,
      settleMs: 1_000,
      stores: () => false,
    });
    const call = rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId: nextDevice(),
        ctx,
        requested: { radio: true },
        settings: [androidSetting("radio", radio.backend)],
      })
    );
    await vi.advanceTimersByTimeAsync(5_000);
    const err = await call;
    expect(codeOf(err)).toBe(FAILURE_CODES.SYSTEM_SETTING_NOT_APPLIED);
    // More than the single read-back an unsettled setting gets.
    expect(radio.read.mock.calls.length).toBeGreaterThan(3);
  });

  it("leaves an {other} previous value out of restore with a note", async () => {
    const log: string[] = [];
    const scale = fakeBackend("textSize", log, { initial: { other: "font_scale=1.15" } });
    const result = (await runSystemSettings<Ctx>({
      platform: "android",
      deviceId: nextDevice(),
      ctx,
      requested: { textSize: "large" },
      settings: [androidSetting("textSize", scale.backend)],
    })) as SystemSettingsWriteResult;
    expect(result.settings.textSize).toMatchObject({
      value: "large",
      previous: { other: "font_scale=1.15" },
    });
    expect(result.restore).toEqual({});
    expect(result.notes?.join("\n")).toMatch(
      /textSize was font_scale=1\.15 .*restore leaves it out/
    );
  });
});

describe("system-settings engine: a failure partway through", () => {
  function threeSettings(log: string[], failure: unknown) {
    const a = fakeBackend("a", log, { initial: "a0" });
    const b = fakeBackend("b", log, {
      initial: "b0",
      write: async () => {
        throw failure;
      },
    });
    const c = fakeBackend("c", log, { initial: "c0" });
    return {
      a,
      b,
      c,
      settings: [
        androidSetting("a", a.backend),
        androidSetting("b", b.backend),
        androidSetting("c", c.backend),
      ],
    };
  }

  it("names what changed, keeps the error code, and gives an undo with the failed key", async () => {
    const log: string[] = [];
    const failure = androidSettingFailure("emulator-5554", "`settings put`: permission denied");
    const { c, settings } = threeSettings(log, failure);
    const err = await rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId: nextDevice(),
        ctx,
        requested: { a: "a1", b: "b1", c: "c1" },
        settings,
      })
    );
    expect(codeOf(err)).toBe(FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED);
    const message = (err as Error).message;
    expect(message).toContain("permission denied");
    expect(message).toContain("Already changed: a. b may be partly changed.");
    expect(undoFrom(message)).toEqual({ a: "a0", b: "b0" });
    expect((err as Error).cause).toBe(failure);
    expect(c.write).not.toHaveBeenCalled();
  });

  it("gives a plain error the platform's setting-failed code", async () => {
    const log: string[] = [];
    const { settings } = threeSettings(log, new Error("boom"));
    const err = await rejectionOf(
      runSystemSettings<Ctx>({
        platform: "ios",
        deviceId: nextDevice(),
        ctx,
        requested: { a: "a1", b: "b1" },
        settings: settings.map((s): SettingDescriptor<unknown> => ({
          ...s,
          ios: s.android as never,
          android: undefined,
        })),
      })
    );
    expect(codeOf(err)).toBe(FAILURE_CODES.IOS_SYSTEM_SETTING_FAILED);
    expect((err as Error).message).toMatch(/^boom Already changed: a\./);
  });

  it("returns the error unchanged when the first read fails before anything changed", async () => {
    const log: string[] = [];
    const failure = androidSettingFailure("emulator-5554", "no such key");
    const a = fakeBackend("a", log, {
      initial: "a0",
      read: async () => {
        throw failure;
      },
    });
    const err = await rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId: nextDevice(),
        ctx,
        requested: { a: "a1" },
        settings: [androidSetting("a", a.backend)],
      })
    );
    expect(err).toBe(failure);
    expect(a.write).not.toHaveBeenCalled();
  });

  it("still names an applied setting whose previous value cannot be restored", async () => {
    const log: string[] = [];
    const a = fakeBackend("a", log, { initial: { other: "font_scale=1.15" } });
    const failure = androidSettingFailure("emulator-5554", "refused");
    const b = fakeBackend("b", log, {
      initial: "b0",
      write: async () => {
        throw failure;
      },
    });
    const err = await rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId: nextDevice(),
        ctx,
        requested: { a: "large", b: "b1" },
        settings: [androidSetting("a", a.backend), androidSetting("b", b.backend)],
      })
    );
    expect(a.write).toHaveBeenCalled();
    expect(codeOf(err)).toBe(FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED);
    // `a` was changed, so the agent must learn that even though no undo can
    // put its old value back.
    expect((err as Error).message).toContain("Already changed: a.");
    expect((err as Error).message).toContain('settings {"b":"b0"}');
  });
});

describe("system-settings engine: coupled settings", () => {
  // Airplane mode turns Wi-Fi off: reading Wi-Fi's previous value after that
  // write would make `restore` turn Wi-Fi off even though the call found it on.
  // `requested` may come in any key order (a direct call skips the schema,
  // which rebuilds it in registry order); airplane mode must still go first.
  it.each([
    ["registry order", { airplane: true, wifi: true }],
    ["reverse order", { wifi: true, airplane: true }],
  ])("takes every previous value from before the first write, in %s", async (_, requested) => {
    const log: string[] = [];
    let radio = true;
    const airplane = fakeBackend("airplane", log, {
      initial: false,
      write: async (value) => {
        if (value === true) radio = false;
      },
    });
    const wifi = fakeBackend("wifi", log, {
      initial: true,
      read: async () => radio,
      write: async (value) => {
        radio = value as boolean;
      },
    });
    const result = await runSystemSettings<Ctx>({
      platform: "android",
      deviceId: nextDevice(),
      ctx,
      requested,
      settings: [
        androidSetting("airplane", airplane.backend),
        androidSetting("wifi", wifi.backend),
      ],
    });
    expect(result).toMatchObject({
      settings: { wifi: { value: true, previous: true } },
      restore: { airplane: false, wifi: true },
    });
    expect(radio).toBe(true);
    expect(log.filter((event) => event.endsWith(":write"))).toEqual([
      "airplane:write",
      "wifi:write",
    ]);
  });
});

describe("system-settings engine: read mode", () => {
  it("sorts refused reads and unavailable settings into unsupported", async () => {
    const log: string[] = [];
    const fine = fakeBackend("fine", log, { initial: "dark" });
    const refused = fakeBackend("refused", log, {
      initial: null,
      read: async () => {
        throw androidSettingFailure("emulator-5554", "`cmd uimode night`: Can't find service");
      },
    });
    const gone = fakeBackend("gone", log, {
      initial: null,
      unavailable: async () => "the device has no mobile data",
    });
    // `unavailable` runs device commands too (cellular's getprop).
    const probeRefused = fakeBackend("probeRefused", log, {
      initial: null,
      unavailable: async () => {
        throw androidSettingFailure("emulator-5554", "`getprop`: not allowed");
      },
    });
    const result = (await runSystemSettings<Ctx>({
      platform: "android",
      deviceId: nextDevice(),
      ctx,
      requested: undefined,
      settings: [
        androidSetting("fine", fine.backend),
        androidSetting("refused", refused.backend),
        androidSetting("gone", gone.backend),
        androidSetting("probeRefused", probeRefused.backend),
        { key: "iosOnly", schema: z.unknown(), summary: "", ios: fine.backend as never },
      ],
    })) as SystemSettingsReadResult;

    expect(result.current).toEqual({ fine: "dark" });
    expect(Object.keys(result.unsupported).sort()).toEqual([
      "gone",
      "iosOnly",
      "probeRefused",
      "refused",
    ]);
    expect(result.unsupported.probeRefused).toContain("not allowed");
    expect(result.unsupported.refused).toContain("Can't find service");
    expect(result.unsupported.gone).toBe("the device has no mobile data");
    expect(gone.read).not.toHaveBeenCalled();
    expect(log.some((event) => event.endsWith(":write"))).toBe(false);
  });

  it.each([
    [
      "an adb transport failure",
      () =>
        new FailureError("adb: device 'emulator-5554' not found", {
          error_code: FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
          failure_stage: "android_adb_command",
          failure_area: "tool_server",
          error_kind: "subprocess",
        }),
      FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
    ],
    [
      "a timed-out setting command",
      () =>
        iosSettingFailure(
          "AAAA",
          "Command failed",
          Object.assign(new Error("Command failed"), { killed: true, signal: "SIGKILL" })
        ),
      FAILURE_CODES.IOS_SYSTEM_SETTING_FAILED,
    ],
  ])("fails the whole read on %s", async (_label, makeError, code) => {
    const log: string[] = [];
    const fine = fakeBackend("fine", log, { initial: "dark" });
    const broken = fakeBackend("broken", log, {
      initial: null,
      read: async () => {
        throw makeError();
      },
    });
    const err = await rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId: nextDevice(),
        ctx,
        requested: undefined,
        settings: [androidSetting("fine", fine.backend), androidSetting("broken", broken.backend)],
      })
    );
    expect(codeOf(err)).toBe(code);
  });
});

describe("system-settings engine: per-device lock", () => {
  function gatedSetting(key: string, log: string[]) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeBackend(key, log, {
      initial: false,
      write: async () => {
        await gate;
      },
    });
    return { ...fake, release };
  }

  async function flush(): Promise<void> {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }

  it("does not interleave two calls on the same device", async () => {
    const log: string[] = [];
    const first = gatedSetting("first", log);
    const second = fakeBackend("second", log, { initial: false });
    const settings = [
      androidSetting("first", first.backend),
      androidSetting("second", second.backend),
    ];
    const deviceId = nextDevice();

    const one = runSystemSettings<Ctx>({
      platform: "android",
      deviceId,
      ctx,
      requested: { first: true },
      settings,
    });
    const two = runSystemSettings<Ctx>({
      platform: "android",
      deviceId,
      ctx,
      requested: { second: true },
      settings,
    });
    await flush();
    // The first call is stuck in its write; the second has not even read.
    expect(log).toEqual(["first:read", "first:write"]);

    first.release();
    await Promise.all([one, two]);
    expect(log).toEqual([
      "first:read",
      "first:write",
      "first:read",
      "second:read",
      "second:write",
      "second:read",
    ]);
  });

  it("runs the next call on the device after a failed one", async () => {
    const log: string[] = [];
    const bad = fakeBackend("bad", log, {
      initial: false,
      write: async () => {
        throw androidSettingFailure("emulator-5554", "refused");
      },
    });
    const good = fakeBackend("good", log, { initial: false });
    const settings = [androidSetting("bad", bad.backend), androidSetting("good", good.backend)];
    const deviceId = nextDevice();
    const one = rejectionOf(
      runSystemSettings<Ctx>({
        platform: "android",
        deviceId,
        ctx,
        requested: { bad: true },
        settings,
      })
    );
    const two = runSystemSettings<Ctx>({
      platform: "android",
      deviceId,
      ctx,
      requested: { good: true },
      settings,
    });
    expect(codeOf(await one)).toBe(FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED);
    await expect(two).resolves.toMatchObject({ settings: { good: { value: true } } });
  });

  it("lets calls on different devices run side by side", async () => {
    const log: string[] = [];
    const first = gatedSetting("first", log);
    const second = fakeBackend("second", log, { initial: false });
    const settings = [
      androidSetting("first", first.backend),
      androidSetting("second", second.backend),
    ];

    const one = runSystemSettings<Ctx>({
      platform: "android",
      deviceId: nextDevice(),
      ctx,
      requested: { first: true },
      settings,
    });
    const two = runSystemSettings<Ctx>({
      platform: "android",
      deviceId: nextDevice(),
      ctx,
      requested: { second: true },
      settings,
    });
    let oneSettled = false;
    void one.finally(() => {
      oneSettled = true;
    });
    // The second device finishes while the first is still held in its write.
    await expect(two).resolves.toMatchObject({ settings: { second: { value: true } } });
    expect(oneSettled).toBe(false);
    expect(log).toContain("first:write");
    first.release();
    await one;
  });
});
