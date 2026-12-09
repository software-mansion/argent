import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const dist = path.resolve(import.meta.dirname, "..", "dist");

// `argent-cloud` is proprietary: Argent depends on it, but none of its code may
// be bundled into Argent's tarball. Every bundle loads it at run time instead.
const BUNDLES_THAT_LOAD_IT = ["tool-server.cjs", "cli-cmds.mjs", "installer.mjs"];
// Strings only `argent-cloud`'s own index.js has.
// (`@swmansion/argent-cloud-sdk` is a separate, bundled package.)
const ITS_CODE = [
  "PLATFORM_PACKAGES",
  "class ArgentCloudBinaryError",
  "@swmansion/argent-cloud-darwin-",
  "@swmansion/argent-cloud-linux-",
];

function bundles(): string[] {
  return fs
    .readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(c|m)?js$/.test(f))
    .map((f) => path.join(dist, f));
}

// The bundles exist only after `bun run build` in this package (or
// `pack:mcp`); a workspace-wide `tsc --build` makes none.
const built = BUNDLES_THAT_LOAD_IT.filter((f) => fs.existsSync(path.join(dist, f)));

describe.skipIf(built.length === 0)("argent-cloud stays external", () => {
  it("loads argent-cloud at run time from the bundles that use it", () => {
    for (const file of built) {
      const code = fs.readFileSync(path.join(dist, file), "utf8");
      expect(code, file).toMatch(/import\(\s*["']argent-cloud["']\s*\)/);
    }
  });

  it("bundles none of argent-cloud's code", () => {
    for (const file of bundles()) {
      const code = fs.readFileSync(file, "utf8");
      for (const marker of ITS_CODE)
        expect(code.includes(marker), `${file}: ${marker}`).toBe(false);
    }
  });
});
