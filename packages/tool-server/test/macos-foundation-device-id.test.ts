import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyDevice,
  macosAppIdFromBundleId,
  parseMacosAppBundleId,
  resolveDevice,
} from "../src/utils/device-info";
import {
  DEVICE_OWNED_NAMESPACES,
  transportNamespacesForPlatform,
} from "../src/tools/simulator/device-services";
import { MACOS_APP_NAMESPACE } from "../src/blueprints/macos-app";
import { macosListenSocket, prepareSocketDir } from "../src/utils/macos-apps";

const USER_CACHE_DIR = "/var/folders/c5/jggt7dkj1b5gwtpfkvw0mqqw0000gn/C/";
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (command: string, args: string[], options: object) =>
      args[0] === "DARWIN_USER_CACHE_DIR"
        ? `${USER_CACHE_DIR}\n`
        : actual.execFileSync(command, args, options),
  };
});

describe("Mac app device ids", () => {
  it("classify by the macos-app- prefix alone as a macos app, not as an Android serial", () => {
    expect(resolveDevice("macos-app-com.example.app")).toEqual({
      id: "macos-app-com.example.app",
      platform: "macos",
      kind: "app",
    });
    // Also for a tail the parser rejects: the capability gate then refuses it
    // with a macOS message instead of an adb error.
    expect(classifyDevice("macos-app-bad_id")).toBe("macos");
    expect(classifyDevice("com.example.app")).toBe("android");
  });

  it("round-trip a bundle id", () => {
    for (const bundleId of ["com.example.app", "com.Example-App.v2", "9gag.app"]) {
      expect(parseMacosAppBundleId(macosAppIdFromBundleId(bundleId))).toBe(bundleId);
    }
  });

  it.each([
    ["no prefix", "com.example.app"],
    ["empty tail", "macos-app-"],
    ["leading dash", "macos-app--rf"],
    ["leading dot", "macos-app-.hidden"],
    ["underscore", "macos-app-com.example_app"],
    ["slash", "macos-app-com.example/../app"],
    ["quote", "macos-app-com.example'app"],
    ["space", "macos-app-com example"],
    ["chromium id", "chromium-cdp-9222"],
  ])("reject %s", (_label, id) => {
    expect(parseMacosAppBundleId(id)).toBeNull();
  });

  it("name the in-app library channel as the transport, never a simulator-server", () => {
    expect(transportNamespacesForPlatform("macos")).toEqual([MACOS_APP_NAMESPACE]);
    expect(DEVICE_OWNED_NAMESPACES).toContain(MACOS_APP_NAMESPACE);
  });
});

describe("macosListenSocket", () => {
  beforeEach(() => {
    vi.stubEnv("HOME", "/Users/dev");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives a sandboxed app the CONTAINER marker and a plain app a socket in the user's cache directory", () => {
    const sandboxed = macosListenSocket("com.example.app", true);
    expect(sandboxed?.env).toBe("CONTAINER");
    expect(sandboxed?.path).toMatch(
      /\/Library\/Containers\/com\.example\.app\/Data\/tmp\/argent-nd\.sock$/
    );
    const plain = macosListenSocket("com.example.app", false);
    expect(plain?.env).toBe(plain?.path);
    expect(plain?.path).toMatch(
      /^\/var\/folders\/c5\/jggt7dkj1b5gwtpfkvw0mqqw0000gn\/C\/argent-[0-9a-f]{12}\/com\.example\.app\.sock$/
    );
  });

  it("fits sun_path whatever HOME, TMPDIR and the Argent home are, and gives each home its own socket", () => {
    const long = `com.${"a".repeat(80)}`;
    vi.stubEnv("HOME", `/Users/${"h".repeat(80)}`);
    vi.stubEnv("TMPDIR", `/private/tmp/${"t".repeat(100)}`);
    vi.stubEnv("ARGENT_HOME_DIR", `/Users/dev/Developer/${"w".repeat(80)}/.argent`);
    const deep = macosListenSocket(long, false);
    expect(deep?.path).toMatch(/\/C\/argent-[0-9a-f]{12}\/[0-9a-f]{16}\.sock$/);
    expect(Buffer.byteLength(deep!.path)).toBeLessThanOrEqual(103);
    vi.stubEnv("ARGENT_HOME_DIR", "/Users/dev/other-home");
    expect(macosListenSocket(long, false)?.path).not.toBe(deep!.path);
    // A container path cannot be renamed, so a long one has no socket at all.
    expect(macosListenSocket(long, true)).toBeNull();
  });
});

describe("prepareSocketDir", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-socket-dir-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("creates a private directory and refuses one that others can open", () => {
    prepareSocketDir(path.join(dir, "own", "app.sock"));
    expect(fs.statSync(path.join(dir, "own")).mode & 0o777).toBe(0o700);
    fs.mkdirSync(path.join(dir, "shared"), { mode: 0o777 });
    fs.chmodSync(path.join(dir, "shared"), 0o777);
    expect(() => prepareSocketDir(path.join(dir, "shared", "app.sock"))).toThrow(
      /belongs to another user or others can open it/
    );
  });
});

describe("the kind of a Mac app id", () => {
  let home = "";
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "argent-macos-kind-"));
    vi.stubEnv("HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const file = () => path.join(home, ".argent", "macos-apps.json");
  /** As argent writes the record: a new file renamed into place. */
  const record = (content: unknown) => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const tmp = `${file()}.tmp`;
    fs.writeFileSync(tmp, typeof content === "string" ? content : JSON.stringify(content));
    fs.renameSync(tmp, file());
  };
  const kind = (bundleId: string) => resolveDevice(`macos-app-${bundleId}`).kind;

  it("is catalyst only for a bundle id whose last start argent recorded as Mac Catalyst", () => {
    expect(kind("com.example.app")).toBe("app");
    record([
      { bundleId: "com.example.app", catalyst: true },
      { bundleId: "com.example.appkit", catalyst: false },
      { bundleId: "com.example.old" },
    ]);
    expect(resolveDevice("macos-app-com.example.app")).toEqual({
      id: "macos-app-com.example.app",
      platform: "macos",
      kind: "catalyst",
    });
    expect(kind("com.example.appkit")).toBe("app");
    expect(kind("com.example.old")).toBe("app");
    expect(kind("com.example.never")).toBe("app");
    expect(resolveDevice("macos-app-bad_id").kind).toBe("app");

    // The newest start wins: the same bundle id rebuilt as an AppKit app, and back.
    record([{ bundleId: "com.example.app", catalyst: false }]);
    expect(kind("com.example.app")).toBe("app");
    record([{ bundleId: "com.example.app", catalyst: true }]);
    expect(kind("com.example.app")).toBe("catalyst");
  });

  it.each([
    ["a torn file", '[{ "bundleId": "com.example.app", "catalyst": tr'],
    ["no list", { bundleId: "com.example.app", catalyst: true }],
    ["damaged entries", [null, 7, { bundleId: "com.example.app", catalyst: "yes" }]],
  ])("is app for %s", (_label, content) => {
    record([{ bundleId: "com.example.app", catalyst: true }]);
    expect(kind("com.example.app")).toBe("catalyst");
    record(content);
    expect(kind("com.example.app")).toBe("app");
  });

  it("is app once the file is gone", () => {
    record([{ bundleId: "com.example.app", catalyst: true }]);
    expect(kind("com.example.app")).toBe("catalyst");
    fs.rmSync(file());
    expect(kind("com.example.app")).toBe("app");
  });
});
