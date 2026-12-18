import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { declaredUrlSchemes } from "../src/utils/url-schemes";

// Real plutil: a missing CFBundleURLTypes key means no schemes, while a plist
// that cannot be read must not pass as one that declares none.
describe.runIf(process.platform === "darwin")("declaredUrlSchemes", () => {
  let dir: string;
  const plist = (body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${body}</dict></plist>\n`;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "url-schemes-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads the declared schemes, lowercased", async () => {
    const file = path.join(dir, "with.plist");
    await writeFile(
      file,
      plist(
        "<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key>" +
          "<array><string>MyApp</string><string>other</string></array></dict></array>"
      )
    );

    expect(await declaredUrlSchemes(file)).toEqual(["myapp", "other"]);
  });

  it("returns no schemes for a plist without CFBundleURLTypes", async () => {
    const file = path.join(dir, "without.plist");
    await writeFile(file, plist("<key>CFBundleIdentifier</key><string>dev.example</string>"));

    expect(await declaredUrlSchemes(file)).toEqual([]);
  });

  it("throws for a plist it cannot read", async () => {
    await expect(declaredUrlSchemes(path.join(dir, "missing.plist"))).rejects.toThrow();
  });
});
