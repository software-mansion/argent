import { mkdtemp, mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { container } = vi.hoisted(() => ({ container: { path: "" } }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(
    (
      _file: string,
      args: string[],
      _opts: unknown,
      cb: (e: null, out: { stdout: string; stderr: string }) => void
    ) => cb(null, { stdout: args.includes("get_app_container") ? container.path : "", stderr: "" })
  ),
}));

vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: readonly string[]) => ["simctl", ...args]),
}));

vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDep: vi.fn(async () => {}),
  ensureDeps: vi.fn(async () => {}),
}));

import { execFile } from "node:child_process";
import { clearAppDataTool } from "../src/tools/clear-app-data";

const iosUdid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const metadata = ".com.apple.mobile_container_manager.metadata.plist";

beforeEach(async () => {
  container.path = await mkdtemp(join(tmpdir(), "clear-app-data-"));
  await mkdir(join(container.path, "Documents"), { recursive: true });
  await mkdir(join(container.path, "Library/Preferences"), { recursive: true });
  await writeFile(join(container.path, metadata), "");
  await writeFile(join(container.path, "Documents/notes.db"), "data");
  await writeFile(join(container.path, "Library/Preferences/com.example.app.plist"), "prefs");
  vi.mocked(execFile).mockClear();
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
});
