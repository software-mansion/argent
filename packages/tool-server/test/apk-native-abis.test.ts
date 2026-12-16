import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readApkNativeAbis } from "../src/utils/apk-package";
import { abiFit } from "../src/tools/reinstall-app/android-abi";

/** A zip with one stored entry per name, empty unless `contents` has it. */
function zip(names: string[], contents: Record<string, Buffer> = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const nameBuf = Buffer.from(name);
    const data = contents[name] ?? Buffer.alloc(0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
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

function chunk(type: number, header: Buffer, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt16LE(type, 0);
  head.writeUInt16LE(8 + header.length, 2);
  head.writeUInt32LE(8 + header.length + body.length, 4);
  return Buffer.concat([head, header, body]);
}

/**
 * A binary AndroidManifest.xml that is one `<application>` element, with
 * `android:debuggable` when `debuggable` is given. `named: false` strips the
 * attribute's name, as a shrinker does, and leaves only its resource id.
 */
function manifest(debuggable?: boolean, { named = true } = {}): Buffer {
  const strings = [named ? "debuggable" : "", "application"];
  const offsets = Buffer.alloc(strings.length * 4);
  const data: Buffer[] = [];
  let at = 0;
  strings.forEach((text, i) => {
    offsets.writeUInt32LE(at, i * 4);
    const entry = Buffer.concat([
      Buffer.from([text.length, text.length]),
      Buffer.from(text),
      Buffer.from([0]),
    ]);
    data.push(entry);
    at += entry.length;
  });
  const poolHeader = Buffer.alloc(20);
  poolHeader.writeUInt32LE(strings.length, 0);
  poolHeader.writeUInt32LE(1 << 8, 8); // UTF-8
  poolHeader.writeUInt32LE(28 + offsets.length, 12);
  const pool = chunk(0x0001, poolHeader, Buffer.concat([offsets, ...data]));

  const resourceMap = Buffer.alloc(4);
  resourceMap.writeUInt32LE(0x0101000f, 0);

  const attrs = debuggable === undefined ? 0 : 1;
  const element = Buffer.alloc(20 + attrs * 20);
  element.writeUInt32LE(0xffffffff, 0); // no namespace
  element.writeUInt32LE(1, 4); // "application"
  element.writeUInt16LE(20, 8);
  element.writeUInt16LE(20, 10);
  element.writeUInt16LE(attrs, 12);
  if (attrs) {
    element.writeUInt32LE(0, 20 + 4); // name: string 0
    element.writeUInt32LE(0xffffffff, 20 + 8); // no raw string value
    element.writeUInt8(0x12, 20 + 15); // TYPE_INT_BOOLEAN
    element.writeUInt32LE(debuggable ? 0xffffffff : 0, 20 + 16);
  }
  const body = Buffer.concat([
    pool,
    chunk(0x0180, Buffer.alloc(0), resourceMap),
    chunk(0x0102, Buffer.alloc(8), element),
  ]);
  const file = Buffer.alloc(8);
  file.writeUInt16LE(0x0003, 0);
  file.writeUInt16LE(8, 2);
  file.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([file, body]);
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "apk-abis-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function apk(names: string[], manifestXml?: Buffer): string {
  const path = join(dir, `${Math.random().toString(36).slice(2)}.apk`);
  writeFileSync(
    path,
    manifestXml
      ? zip(["AndroidManifest.xml", ...names], { "AndroidManifest.xml": manifestXml })
      : zip(names)
  );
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

  it("does not count what the package manager does not: other names, other places", async () => {
    const path = apk([
      "lib/x86_64/gdbserver",
      "lib/x86_64/data.so.txt",
      "lib/x86_64/nested/libapp.so",
      "lib/x86_64/lib app.so",
      "lib/x/liba.so",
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

  it.each([
    ["debuggable", manifest(true), ["x86_64"]],
    [
      "debuggable, with the attribute's name stripped",
      manifest(true, { named: false }),
      ["x86_64"],
    ],
    ["release", manifest(false), []],
    ["release by default", manifest(), []],
  ])("counts any file in lib/<abi>/ only for a debuggable app: %s", async (_name, xml, abis) => {
    await expect(readApkNativeAbis(apk(["lib/x86_64/wrap.sh"], xml))).resolves.toEqual(abis);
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
