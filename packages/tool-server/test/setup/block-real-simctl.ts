import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

// After an Xcode install or update, Xcode's `simctl` and `devicectl` wrappers
// start Xcode's component install on every call until it has run once, and
// each install asks for an administrator password. stub-xcode-first-launch.ts
// answers "installed" for argent's own check, so a test that reaches a real
// `xcrun simctl` would start one: a full run fired about 300 password prompts.
// No unit test wants a real simulator anyway, so on macOS a shim found first on
// PATH refuses both commands and passes every other `xcrun` call through.
// A test that runs its own fake `xcrun` puts it ahead of this one on PATH.
const XCRUN_SHIM = `#!/bin/sh
case "$1" in
  simctl | devicectl)
    echo "xcrun $1: refused in argent unit tests (see test/setup/block-real-simctl.ts)" >&2
    exit 1
    ;;
esac
exec /usr/bin/xcrun "$@"
`;

if (process.platform === "darwin") {
  // One directory per shim version, shared by every test file and run and never
  // removed, so a file whose afterAll does not run leaves nothing behind. The
  // rename makes a concurrent first write safe.
  const digest = createHash("sha256").update(XCRUN_SHIM).digest("hex").slice(0, 12);
  const shimDir = path.join(os.tmpdir(), `argent-test-xcrun-${digest}`);
  const shim = path.join(shimDir, "xcrun");
  if (!fs.existsSync(shim)) {
    fs.mkdirSync(shimDir, { recursive: true });
    const partial = `${shim}.${process.pid}`;
    fs.writeFileSync(partial, XCRUN_SHIM, { mode: 0o755 });
    fs.renameSync(partial, shim);
  }
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}${path.delimiter}${savedPath ?? ""}`;

  // Runs after assert-env-restored.ts's check; see vitest.config.ts.
  afterAll(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });
}
