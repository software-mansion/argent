import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readApkNativeAbis } from "../src/utils/apk-package";
import { abiFit } from "../src/tools/reinstall-app/android-abi";

/** A zip with one stored, empty entry per name. */
function zip(names: string[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length;
  }
  const dir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, eocd]);
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "apk-abis-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function apk(names: string[]): string {
  const path = join(dir, `${Math.random().toString(36).slice(2)}.apk`);
  writeFileSync(path, zip(names));
  return path;
}

describe("readApkNativeAbis", () => {
  it("lists the ABIs of lib/<abi>/lib*.so", async () => {
    const path = apk([
      "AndroidManifest.xml",
      "classes.dex",
      "lib/x86_64/libapp.so",
      "lib/arm64-v8a/libapp.so",
      "lib/arm64-v8a/libc++_shared.so",
    ]);
    await expect(readApkNativeAbis(path)).resolves.toEqual(["arm64-v8a", "x86_64"]);
  });

  it("is empty for an app with no native code", async () => {
    await expect(readApkNativeAbis(apk(["AndroidManifest.xml", "classes.dex"]))).resolves.toEqual(
      []
    );
  });

  it("does not count what no Android version counts: unsafe names, other places", async () => {
    const path = apk([
      "lib/x86_64/",
      "lib/x86_64/lib app.so",
      "lib/libapp.so",
      "assets/lib/arm64-v8a/libapp.so",
    ]);
    await expect(readApkNativeAbis(path)).resolves.toEqual([]);
  });

  it("keeps an ABI that no device runs: its library still fails the install", async () => {
    await expect(readApkNativeAbis(apk(["lib/mips/libapp.so"]))).resolves.toEqual(["mips"]);
    await expect(
      readApkNativeAbis(apk(["lib/mips/libapp.so", "lib/x86_64/libapp.so"]))
    ).resolves.toEqual(["mips", "x86_64"]);
  });

  // Android 16 and later, and a debuggable app before that, count these.
  it.each(["wrap.sh", "gdbserver", "foo.txt", "app.so"])(
    "counts a file in lib/<abi>/ that is not named lib*.so: %s",
    async (name) => {
      await expect(readApkNativeAbis(apk([`lib/x86_64/${name}`]))).resolves.toEqual(["x86_64"]);
    }
  );

  it("counts a file in a subdirectory under the whole path, which no device runs", async () => {
    // Before Android 14 the path up to the last slash is taken for the ABI.
    await expect(readApkNativeAbis(apk(["lib/arm64-v8a/sub/libapp.so"]))).resolves.toEqual([
      "arm64-v8a/sub",
    ]);
  });

  it("rejects a file that is not a zip", async () => {
    const path = join(dir, "not.apk");
    writeFileSync(path, "not a zip");
    await expect(readApkNativeAbis(path)).rejects.toThrow(/not a zip/);
  });
});

describe("abiFit", () => {
  const emulator = ["x86_64", "arm64-v8a"];
  const phone = ["arm64-v8a", "armeabi-v7a", "armeabi"];

  it.each([
    [[], emulator, "native"],
    [["x86_64"], emulator, "native"],
    [["x86_64", "arm64-v8a"], emulator, "native"],
    [["arm64-v8a"], emulator, "translated"],
    [["armeabi-v7a"], ["x86", "armeabi-v7a", "armeabi"], "translated"],
    [["armeabi-v7a"], emulator, "none"],
    [["arm64-v8a"], phone, "native"],
    [["armeabi-v7a"], phone, "native"],
    [["x86_64"], phone, "none"],
    [["x86"], ["x86_64", "x86", "arm64-v8a"], "native"],
    [["mips"], phone, "none"],
    [["mips"], emulator, "none"],
    [["mips", "arm64-v8a"], phone, "native"],
    [["arm64-v8a/sub"], phone, "none"],
    [["arm64-v8a"], [], "native"],
  ])("%j on %j is %s", (apkAbis, deviceAbis, kind) => {
    expect(abiFit(apkAbis, deviceAbis).kind).toBe(kind);
  });

  it("names the device's ABI and the one it translates", () => {
    expect(abiFit(["armeabi-v7a", "arm64-v8a"], emulator)).toEqual({
      kind: "translated",
      deviceAbi: "x86_64",
      appAbi: "arm64-v8a",
    });
  });
});
