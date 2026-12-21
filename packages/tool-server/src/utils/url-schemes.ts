import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The URL's scheme as the URL spells it, or undefined when it has none. */
export function writtenUrlScheme(url: string): string | undefined {
  return /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1];
}

/** The URL's scheme, lowercased for comparison, or undefined when it has none. */
export function urlScheme(url: string): string | undefined {
  return writtenUrlScheme(url)?.toLowerCase();
}

/** `http` and `https`: links the system routes to a browser or an associated app. */
export function isWebScheme(scheme: string): boolean {
  return scheme === "http" || scheme === "https";
}

const IOS_SIMULATOR_APPLE_APP_SCHEMES = new Set(["sms", "maps"]);

/**
 * A scheme that Messages or Maps takes on an iOS simulator, also when another
 * app declares it. The simulator has no Mail, Phone, or FaceTime, so it offers
 * a `mailto`, `tel`, or `facetime` link to the app that declares the scheme.
 */
export function isIosSimulatorAppleAppScheme(scheme: string): boolean {
  return IOS_SIMULATOR_APPLE_APP_SCHEMES.has(scheme);
}

/**
 * The URL schemes an app bundle's Info.plist declares in CFBundleURLTypes,
 * lowercased. Throws when the file cannot be read, so a read failure is not
 * reported as a missing scheme.
 */
export async function declaredUrlSchemes(infoPlistPath: string): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "plutil",
      ["-extract", "CFBundleURLTypes", "json", "-o", "-", infoPlistPath],
      { timeout: 10_000 }
    ));
  } catch (err) {
    // A plist without the key: plutil names the key path it could not find.
    if (/No value at that key path/i.test((err as { stderr?: string }).stderr ?? "")) return [];
    throw err;
  }
  const types: unknown = JSON.parse(stdout);
  return (Array.isArray(types) ? (types as Array<{ CFBundleURLSchemes?: unknown }>) : [])
    .flatMap((t) => (Array.isArray(t?.CFBundleURLSchemes) ? t.CFBundleURLSchemes : []))
    .filter((scheme): scheme is string => typeof scheme === "string")
    .map((scheme) => scheme.toLowerCase());
}
