import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The suite-wide stub always answers `argent-cloud`; resolve for real instead.
vi.unmock("../src/utils/argent-cloud-bin");

import { forgetArgentCloudBin } from "../src/utils/argent-cloud-bin";
import { simctlPbcopy } from "../src/utils/cloud-ios";

// `argent-cloud simctl pbcopy` reads the text from stdin until it closes. A
// stand-in CLI that does the same shows the text arrives and stdin is closed:
// without either, it would not exit and the call would time out.
describe.skipIf(process.platform === "win32")("simctlPbcopy", () => {
  let dir: string;
  let envBin: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "argent-pbcopy-"));
    const bin = join(dir, "argent-cloud");
    writeFileSync(bin, `#!/bin/sh\necho "$@" > "${dir}/args"\ncat > "${dir}/stdin"\n`);
    chmodSync(bin, 0o755);
    // On PATH, an installed `argent-cloud` would be found first.
    envBin = process.env.ARGENT_DEV_CLOUD_BIN;
    process.env.ARGENT_DEV_CLOUD_BIN = bin;
    forgetArgentCloudBin();
  });

  afterEach(() => {
    if (envBin === undefined) delete process.env.ARGENT_DEV_CLOUD_BIN;
    else process.env.ARGENT_DEV_CLOUD_BIN = envBin;
    forgetArgentCloudBin();
    rmSync(dir, { recursive: true, force: true });
  });

  it("hands the text to the CLI on stdin and closes it", async () => {
    const text = "line one\nżółw 🐢 'quoted'";
    await simctlPbcopy("remote:ABCD1234", text);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toBe(text);
    expect(readFileSync(join(dir, "args"), "utf8").trim()).toBe("simctl pbcopy ABCD1234");
  });
});
