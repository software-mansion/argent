import { chmod, mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";

const { container, simctlError, androidOut } = vi.hoisted(() => ({
  container: { path: "" },
  simctlError: { current: null as Error | null },
  androidOut: { current: "Success\n" },
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(
    (
      _file: string,
      args: string[],
      _opts: unknown,
      cb: (e: Error | null, out?: { stdout: string; stderr: string }) => void
    ) => {
      if (simctlError.current) return cb(simctlError.current);
      return cb(null, {
        stdout: args.includes("get_app_container") ? container.path : "",
        stderr: "",
      });
    }
  ),
}));

vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: readonly string[]) => ["simctl", ...args]),
}));

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell: vi.fn(async () => androidOut.current),
}));

vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDep: vi.fn(async () => {}),
  ensureDeps: vi.fn(async () => {}),
}));

import { execFile } from "node:child_process";
import { clearAppDataTool } from "../src/tools/clear-app-data";

const iosUdid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const appUuid = "11111111-1111-1111-1111-111111111111";
const metadata = ".com.apple.mobile_container_manager.metadata.plist";

let simRoot = "";

beforeEach(async () => {
  simctlError.current = null;
  androidOut.current = "Success\n";
  simRoot = await mkdtemp(join(tmpdir(), "clear-app-data-"));
  container.path = join(simRoot, "data", "Containers", "Data", "Application", appUuid);
  await mkdir(join(container.path, "Documents"), { recursive: true });
  await mkdir(join(container.path, "Library/Preferences"), { recursive: true });
  await writeFile(join(container.path, metadata), "");
  await writeFile(join(container.path, "Documents/notes.db"), "data");
  await writeFile(join(container.path, "Library/Preferences/com.example.app.plist"), "prefs");
  vi.mocked(execFile).mockClear();
});

afterEach(async () => {
  if (simRoot) {
    await chmod(container.path, 0o700).catch(() => {});
    await rm(simRoot, { recursive: true, force: true });
    simRoot = "";
  }
});

function simctlVerbs(): string[] {
  return vi.mocked(execFile).mock.calls.map(([, args]) => (args as string[])[1]!);
}

describe("clear-app-data on an iOS simulator", () => {
  it("empties the container but keeps the metadata that ties it to the app", async () => {
    await expect(
      clearAppDataTool.execute({} as never, { udid: iosUdid, bundleId: "com.example.app" })
    ).resolves.toEqual({ bundleId: "com.example.app", cleared: true });

    expect((await readdir(container.path)).sort()).toEqual(
      [metadata, "Documents", "Library", "SystemData", "tmp"].sort()
    );
    expect(await readdir(join(container.path, "Documents"))).toEqual([]);
    expect(await readdir(join(container.path, "Library/Preferences"))).toEqual([]);
  });

  it("resets the privacy permissions of the app so its prompts show again", async () => {
    await clearAppDataTool.execute({} as never, { udid: iosUdid, bundleId: "com.example.app" });
    const privacy = vi
      .mocked(execFile)
      .mock.calls.map(([, args]) => args as string[])
      .find((args) => args[1] === "privacy");
    expect(privacy).toEqual(["simctl", "privacy", iosUdid, "reset", "all", "com.example.app"]);
  });

  it("refuses an app without a data container before stopping it", async () => {
    container.path = "(null)";
    await expect(
      clearAppDataTool.execute({} as never, { udid: iosUdid, bundleId: "com.apple.Preferences" })
    ).rejects.toThrow("com.apple.Preferences has no data container");
    expect(simctlVerbs()).toEqual(["get_app_container"]);
  });

  it("refuses an app whose data path resolves to the shared simulator data root", async () => {
    const sharedDataRoot = join(simRoot, "data");
    await mkdir(join(sharedDataRoot, "Library/Preferences"), { recursive: true });
    await writeFile(join(sharedDataRoot, "Library/Preferences/com.example.shared.plist"), "keep");
    container.path = sharedDataRoot;

    await expect(
      clearAppDataTool.execute({} as never, { udid: iosUdid, bundleId: "com.example.shared" })
    ).rejects.toThrow("com.example.shared does not have a dedicated app data container");

    expect(simctlVerbs()).toEqual(["get_app_container"]);
    expect(await readdir(join(sharedDataRoot, "Containers/Data/Application"))).toEqual([appUuid]);
    expect(await readdir(join(sharedDataRoot, "Library/Preferences"))).toEqual([
      "com.example.shared.plist",
    ]);
  });

  it("refuses a container path that symlinks to the shared simulator data root", async () => {
    const sharedDataRoot = join(simRoot, "data");
    const symlinkedContainer = join(
      simRoot,
      "data",
      "Containers",
      "Data",
      "Application",
      "22222222-2222-2222-2222-222222222222"
    );
    await symlink(sharedDataRoot, symlinkedContainer);
    container.path = symlinkedContainer;

    await expect(
      clearAppDataTool.execute({} as never, { udid: iosUdid, bundleId: "com.example.symlink" })
    ).rejects.toThrow("com.example.symlink does not have a dedicated app data container");
    expect(simctlVerbs()).toEqual(["get_app_container"]);
    expect(await readdir(join(sharedDataRoot, "Containers/Data/Application"))).toContain(appUuid);
  });

  it("refuses a container directory missing the MobileContainerManager metadata plist", async () => {
    await rm(join(container.path, metadata));
    await expect(
      clearAppDataTool.execute({} as never, { udid: iosUdid, bundleId: "com.example.app" })
    ).rejects.toThrow("com.example.app does not have a dedicated app data container");
    expect(simctlVerbs()).toEqual(["get_app_container"]);
    expect(await readdir(join(container.path, "Documents"))).toEqual(["notes.db"]);
  });

  it("uses SIGKILL on simctl timeouts and classifies them as timeout failures", async () => {
    simctlError.current = Object.assign(new Error("Command timed out"), { killed: true });

    const err = await clearAppDataTool
      .execute({} as never, { udid: iosUdid, bundleId: "com.example.app" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FailureError);
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.IOS_CLEAR_APP_DATA_FAILED,
      error_kind: "timeout",
    });

    const opts = vi.mocked(execFile).mock.calls[0]?.[2] as { killSignal?: string };
    expect(opts.killSignal).toBe("SIGKILL");
  });

  it.skipIf(process.getuid?.() === 0)(
    "wraps container filesystem errors as structured FailureErrors",
    async () => {
      await chmod(container.path, 0o500);

      const err = await clearAppDataTool
        .execute({} as never, { udid: iosUdid, bundleId: "com.example.app" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(FailureError);
      expect(getFailureSignal(err)).toMatchObject({
        error_code: FAILURE_CODES.IOS_CLEAR_APP_DATA_FAILED,
        failure_stage: "ios_clear_app_data_empty_container",
      });
    }
  );
});

describe("clear-app-data on Android", () => {
  const serial = "emulator-5554";

  it("succeeds when pm clear prints Success alongside stderr warnings", async () => {
    androidOut.current = "WARNING: linker: unused DT entry\nSuccess\n";

    await expect(
      clearAppDataTool.execute({} as never, { udid: serial, bundleId: "com.example.app" })
    ).resolves.toEqual({ bundleId: "com.example.app", cleared: true });
  });

  it("fails when pm clear does not print a Success line", async () => {
    androidOut.current = "Failed\n";

    const err = await clearAppDataTool
      .execute({} as never, { udid: serial, bundleId: "com.example.app" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FailureError);
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.ANDROID_CLEAR_APP_DATA_FAILED,
    });
  });
});
