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

/** The URL schemes an app bundle's Info.plist declares in CFBundleURLTypes, lowercased. */
export async function declaredUrlSchemes(infoPlistPath: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      "plutil",
      ["-extract", "CFBundleURLTypes", "json", "-o", "-", infoPlistPath],
      { timeout: 10_000 }
    );
    const types = JSON.parse(stdout) as Array<{ CFBundleURLSchemes?: unknown }>;
    return types
      .flatMap((t) => (Array.isArray(t?.CFBundleURLSchemes) ? t.CFBundleURLSchemes : []))
      .filter((scheme): scheme is string => typeof scheme === "string")
      .map((scheme) => scheme.toLowerCase());
  } catch {
    return [];
  }
}
