import * as crypto from "crypto";
import * as path from "path";
import { existsSync, promises as fs } from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { argentHomeDir } from "@argent/configuration-core";

const execFileAsync = promisify(execFile);

const COMPILE_TIMEOUT_MS = 180_000;

interface SwiftHelper {
  name: string;
  sourceDir: string;
  sourceFile: string;
  signingIdentifier: string;
}

/**
 * Compile a single-file macOS helper once per source revision. The key is the
 * source alone, not the compiler version: macOS ties a privacy grant to the
 * binary, so a rebuild after an Xcode update would ask the user again for nothing.
 */
export async function buildSwiftHelper(helper: SwiftHelper): Promise<string> {
  const swift = path.join(helper.sourceDir, helper.sourceFile);
  const plist = path.join(helper.sourceDir, "Info.plist");
  const key = crypto
    .createHash("sha256")
    .update(await fs.readFile(swift))
    .update(await fs.readFile(plist))
    .digest("hex")
    .slice(0, 16);
  const dir = path.join(argentHomeDir(), helper.name, key);
  const binary = path.join(dir, helper.name);
  if (existsSync(binary)) return binary;

  await fs.mkdir(dir, { recursive: true });
  // Unique per build, renamed into place: two builds at once each finish
  // their own file and the last rename wins with an identical one.
  const staging = `${binary}.${crypto.randomUUID()}`;
  try {
    // The embedded Info.plist gives the bare executable the usage string that
    // macOS needs to show its permission prompt.
    const embedPlist = ["-sectcreate", "__TEXT", "__info_plist", plist];
    await execFileAsync(
      "xcrun",
      ["swiftc", "-O", swift, "-o", staging, ...embedPlist.flatMap((arg) => ["-Xlinker", arg])],
      { timeout: COMPILE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }
    );
    await execFileAsync("codesign", ["-s", "-", "-f", "-i", helper.signingIdentifier, staging], {
      timeout: 30_000,
    });
    await fs.rename(staging, binary);
  } catch (err) {
    await fs.rm(staging, { force: true }).catch(() => {});
    throw err;
  }
  return binary;
}
