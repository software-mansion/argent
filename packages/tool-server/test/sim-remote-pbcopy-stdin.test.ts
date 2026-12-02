import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { simctlPbcopy } from "../src/utils/sim-remote";

// `sim-remote simctl pbcopy` reads the text from stdin until it closes. A
// stand-in CLI that does the same shows the text arrives and stdin is closed:
// without either, it would not exit and the call would time out.
describe.skipIf(process.platform === "win32")("simctlPbcopy", () => {
  let dir: string;
  let path: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "argent-pbcopy-"));
    writeFileSync(
      join(dir, "sim-remote"),
      `#!/bin/sh\necho "$@" > "${dir}/args"\ncat > "${dir}/stdin"\n`
    );
    chmodSync(join(dir, "sim-remote"), 0o755);
    path = process.env.PATH;
    process.env.PATH = `${dir}${delimiter}${path ?? ""}`;
  });

  afterEach(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });

  it("hands the text to the CLI on stdin and closes it", async () => {
    const text = "line one\nżółw 🐢 'quoted'";
    await simctlPbcopy("remote:ABCD1234", text);
    expect(readFileSync(join(dir, "stdin"), "utf8")).toBe(text);
    expect(readFileSync(join(dir, "args"), "utf8").trim()).toBe("simctl pbcopy ABCD1234");
  });
});
