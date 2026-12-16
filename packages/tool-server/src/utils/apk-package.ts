import { open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

/**
 * Read the package name from an APK without the Android SDK: find
 * AndroidManifest.xml in the zip, then take the `package` attribute of the
 * first start element of the binary XML. Throws when the file is not a zip or
 * has no readable manifest.
 */
export async function readApkPackageName(apkPath: string): Promise<string> {
  return parseManifestPackage(await readZipEntry(apkPath, "AndroidManifest.xml"));
}

type FileHandle = Awaited<ReturnType<typeof open>>;

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await file.read(buf, 0, length, position);
  return buf.subarray(0, bytesRead);
}

interface ZipDirectoryEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

async function* zipDirectory(file: FileHandle): AsyncGenerator<ZipDirectoryEntry> {
  // The end-of-central-directory record sits in the last 22 bytes plus an
  // optional comment of up to 64 KiB.
  const { size } = await file.stat();
  const tailStart = Math.max(0, size - (22 + 0xffff));
  const tail = await readAt(file, tailStart, size - tailStart);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error("not a zip archive");
  const entryCount = tail.readUInt16LE(eocd + 10);
  const dir = await readAt(file, tail.readUInt32LE(eocd + 16), tail.readUInt32LE(eocd + 12));

  let p = 0;
  for (let i = 0; i < entryCount && p + 46 <= dir.length; i++) {
    if (dir.readUInt32LE(p) !== 0x02014b50) return;
    const nameLength = dir.readUInt16LE(p + 28);
    yield {
      name: dir.toString("utf8", p + 46, p + 46 + nameLength),
      method: dir.readUInt16LE(p + 10),
      compressedSize: dir.readUInt32LE(p + 20),
      localOffset: dir.readUInt32LE(p + 42),
    };
    p += 46 + nameLength + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
  }
}

export async function readZipEntry(zipPath: string, entryName: string): Promise<Buffer> {
  const file = await open(zipPath, "r");
  try {
    for await (const entry of zipDirectory(file)) {
      if (entry.name !== entryName) continue;
      const local = await readAt(file, entry.localOffset, 30);
      const dataStart = entry.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
      const data = await readAt(file, dataStart, entry.compressedSize);
      if (entry.method === 0) return data;
      if (entry.method === 8) return inflateRawSync(data);
      throw new Error(`unsupported zip compression method ${entry.method}`);
    }
    throw new Error(`no ${entryName} in the archive`);
  } finally {
    await file.close();
  }
}

/** `android:debuggable`, for a manifest whose attribute names were stripped. */
const DEBUGGABLE_RESOURCE_ID = 0x0101000f;
/** What the package manager takes for a native library's file name. */
const SAFE_FILE_NAME = /^[A-Za-z0-9+,\-.=_]+$/;
/** `lib/` + an ABI of two characters + `/lib` + one character + `.so`. */
const MIN_LIBRARY_PATH_LENGTH = 14;

/**
 * The ABI directories an APK has native code in, sorted; empty for an app
 * with none, which runs on any device. This counts what the package manager
 * counts before it compares ABIs (`ValidLibraryPathLastSlash` in AOSP's
 * `ApkParsing.cpp`): a file directly in `lib/<abi>/`, named `lib*.so` unless
 * the app is debuggable, where any file counts (`wrap.sh`, `gdbserver`). The
 * directory name is not checked against known ABIs: a library for one no
 * device runs still makes the install fail with INSTALL_FAILED_NO_MATCHING_ABIS.
 */
export async function readApkNativeAbis(apkPath: string): Promise<string[]> {
  const found = new Set<string>();
  const names: string[] = [];
  const file = await open(apkPath, "r");
  try {
    for await (const { name } of zipDirectory(file)) names.push(name);
  } finally {
    await file.close();
  }
  // An unreadable manifest counts as a release build, as a missing attribute does.
  const debuggable = await readZipEntry(apkPath, "AndroidManifest.xml")
    .then(parseManifestDebuggable)
    .catch(() => false);
  for (const name of names) {
    if (name.length < MIN_LIBRARY_PATH_LENGTH) continue;
    const match = /^lib\/([^/]+)\/([^/]+)$/.exec(name);
    if (!match || !SAFE_FILE_NAME.test(match[2]!)) continue;
    if (!debuggable && !(match[2]!.startsWith("lib") && match[2]!.endsWith(".so"))) continue;
    found.add(match[1]!);
  }
  return [...found].sort();
}

const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const RES_XML_END_ELEMENT_TYPE = 0x0103;
const UTF8_FLAG = 1 << 8;
const NO_STRING = 0xffffffff;
const TYPE_STRING = 0x03;
const TYPE_INT_BOOLEAN = 0x12;

interface XmlElement {
  kind: "start" | "end";
  name: string;
  attrs: Record<string, string>;
}

/** The start and end elements of a binary XML file, in document order. */
function* xmlElements(xml: Buffer): Generator<XmlElement> {
  let strings: string[] = [];
  // Skip the 8-byte RES_XML_TYPE file header, then walk the chunks.
  for (let p = xml.readUInt16LE(2); p + 8 <= xml.length;) {
    const type = xml.readUInt16LE(p);
    const chunkSize = xml.readUInt32LE(p + 4);
    if (chunkSize < 8) break;
    const ext = p + xml.readUInt16LE(p + 2);
    if (type === RES_STRING_POOL_TYPE) {
      strings = readStringPool(xml, p);
    } else if (type === RES_XML_START_ELEMENT_TYPE) {
      yield {
        kind: "start",
        name: strings[xml.readUInt32LE(ext + 4)] ?? "",
        attrs: readAttrs(xml, ext, strings),
      };
    } else if (type === RES_XML_END_ELEMENT_TYPE) {
      yield { kind: "end", name: strings[xml.readUInt32LE(ext + 4)] ?? "", attrs: {} };
    }
    p += chunkSize;
  }
}

function readAttrs(xml: Buffer, ext: number, strings: string[]): Record<string, string> {
  const attrStart = ext + xml.readUInt16LE(ext + 8);
  const attrSize = xml.readUInt16LE(ext + 10);
  const attrCount = xml.readUInt16LE(ext + 12);
  const attrs: Record<string, string> = {};
  for (let i = 0; i < attrCount; i++) {
    const attr = attrStart + i * attrSize;
    const name = strings[xml.readUInt32LE(attr + 4)];
    const raw = xml.readUInt32LE(attr + 8);
    const index =
      raw !== NO_STRING
        ? raw
        : xml[attr + 15] === TYPE_STRING
          ? xml.readUInt32LE(attr + 16)
          : NO_STRING;
    const value = strings[index];
    if (name && value !== undefined) attrs[name] = value;
  }
  return attrs;
}

/** Package attribute of the root `<manifest>` element of a binary AndroidManifest.xml. */
export function parseManifestPackage(xml: Buffer): string {
  for (const element of xmlElements(xml)) {
    // Only the root element carries the package.
    if (element.attrs.package) return element.attrs.package;
    break;
  }
  throw new Error("no package attribute in AndroidManifest.xml");
}

/**
 * `android:debuggable` of the `<application>` element of a binary
 * AndroidManifest.xml. The attribute is found by its resource id, as the
 * platform finds it, or by its name when the file has no resource map.
 */
function parseManifestDebuggable(xml: Buffer): boolean {
  let strings: string[] = [];
  let resourceIds: number[] = [];
  for (let p = xml.readUInt16LE(2); p + 8 <= xml.length;) {
    const type = xml.readUInt16LE(p);
    const chunkSize = xml.readUInt32LE(p + 4);
    if (chunkSize < 8) break;
    const ext = p + xml.readUInt16LE(p + 2);
    if (type === RES_STRING_POOL_TYPE) {
      strings = readStringPool(xml, p);
    } else if (type === RES_XML_RESOURCE_MAP_TYPE) {
      resourceIds = [];
      for (let q = ext; q + 4 <= p + chunkSize; q += 4) resourceIds.push(xml.readUInt32LE(q));
    } else if (
      type === RES_XML_START_ELEMENT_TYPE &&
      strings[xml.readUInt32LE(ext + 4)] === "application"
    ) {
      const attrStart = ext + xml.readUInt16LE(ext + 8);
      const attrSize = xml.readUInt16LE(ext + 10);
      const attrCount = xml.readUInt16LE(ext + 12);
      for (let i = 0; i < attrCount; i++) {
        const attr = attrStart + i * attrSize;
        const nameIndex = xml.readUInt32LE(attr + 4);
        const isDebuggable =
          resourceIds.length > 0
            ? resourceIds[nameIndex] === DEBUGGABLE_RESOURCE_ID
            : strings[nameIndex] === "debuggable";
        if (!isDebuggable) continue;
        return xml[attr + 15] === TYPE_INT_BOOLEAN && xml.readUInt32LE(attr + 16) !== 0;
      }
      return false;
    }
    p += chunkSize;
  }
  return false;
}

const MAIN_ACTION = "android.intent.action.MAIN";
const LAUNCHER_CATEGORY = "android.intent.category.LAUNCHER";

/**
 * The `android:name` of the first activity or activity-alias with a MAIN /
 * LAUNCHER intent filter, as the manifest spells it, or null when none has one.
 */
export function parseManifestLauncherActivity(xml: Buffer): string | null {
  let activity: string | null = null;
  let main = false;
  let launcher = false;
  for (const { kind, name, attrs } of xmlElements(xml)) {
    if (kind === "start") {
      if (name === "activity" || name === "activity-alias") activity = attrs.name ?? null;
      if (name === "intent-filter") main = launcher = false;
      if (name === "action" && attrs.name === MAIN_ACTION) main = true;
      if (name === "category" && attrs.name === LAUNCHER_CATEGORY) launcher = true;
    } else if (name === "intent-filter" && main && launcher && activity) {
      return activity;
    } else if (name === "activity" || name === "activity-alias") {
      activity = null;
    }
  }
  return null;
}

function readStringPool(xml: Buffer, chunk: number): string[] {
  const count = xml.readUInt32LE(chunk + 8);
  const utf8 = (xml.readUInt32LE(chunk + 16) & UTF8_FLAG) !== 0;
  const stringsStart = chunk + xml.readUInt32LE(chunk + 20);
  const offsets = chunk + xml.readUInt16LE(chunk + 2);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let p = stringsStart + xml.readUInt32LE(offsets + i * 4);
    if (utf8) {
      // UTF-16 length, then UTF-8 byte length; each is 1 byte, or 2 with the high bit set.
      p += xml[p]! & 0x80 ? 2 : 1;
      const len = xml[p]! & 0x80 ? ((xml[p]! & 0x7f) << 8) | xml[p + 1]! : xml[p]!;
      p += xml[p]! & 0x80 ? 2 : 1;
      out.push(xml.toString("utf8", p, p + len));
    } else {
      const head = xml.readUInt16LE(p);
      const len = head & 0x8000 ? ((head & 0x7fff) << 16) | xml.readUInt16LE(p + 2) : head;
      p += head & 0x8000 ? 4 : 2;
      out.push(xml.toString("utf16le", p, p + len * 2));
    }
  }
  return out;
}
