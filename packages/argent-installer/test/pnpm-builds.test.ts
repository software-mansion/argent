import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as p from "@clack/prompts";
import { settlePnpmInstall } from "../src/pnpm-builds.js";
import { PACKAGE_NAME } from "../src/constants.js";

vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

// Stands in for pnpm: `exec` fails while a build is undecided from version 11
// on, and `approve-builds !<name>` decides one, as the real command does.
const FAKE_PNPM = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const [command, ...args] = process.argv.slice(2);
const version = process.env.FAKE_PNPM_VERSION;
fs.appendFileSync(process.env.FAKE_PNPM_LOG, [command, ...args].join(" ") + "\\n");
let root = process.cwd();
while (!fs.existsSync(path.join(root, "node_modules/.modules.yaml"))) root = path.dirname(root);
const file = path.join(root, "node_modules/.modules.yaml");
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const nameOf = (id) => id.slice(0, id.indexOf("@", 1));
if (command === "--version") console.log(version);
if (command === "approve-builds") {
  state.ignoredBuilds = state.ignoredBuilds.filter((id) => !args.includes("!" + nameOf(id)));
  fs.writeFileSync(file, JSON.stringify(state));
}
if (command === "exec" && parseInt(version) >= 11 && state.ignoredBuilds.length > 0) {
  console.error("ERR_PNPM_IGNORED_BUILDS");
  process.exit(1);
}
if (command === "exec" && process.env.FAKE_PNPM_EXEC_ERROR) {
  console.error(process.env.FAKE_PNPM_EXEC_ERROR);
  process.exit(1);
}
`;

// The fake is a POSIX script; Windows would need a .cmd shim.
describe.skipIf(process.platform === "win32")("settlePnpmInstall", () => {
  let root: string;
  let calls: string;

  const write = (file: string, content: string | object): void => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  };
  const ignore = (...ignoredBuilds: string[]): void =>
    write("node_modules/.modules.yaml", { ignoredBuilds });
  const pnpmCalls = (): string[] => fs.readFileSync(calls, "utf8").trim().split("\n");
  const printed = (fn: (message: string) => void): string =>
    vi.mocked(fn).mock.calls.map(String).join("\n");

  beforeEach(() => {
    vi.mocked(p.log.info).mockClear();
    vi.mocked(p.log.warn).mockClear();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "argent-pnpm-builds-"));
    calls = path.join(root, "calls.log");
    write("bin/pnpm", FAKE_PNPM);
    fs.chmodSync(path.join(root, "bin/pnpm"), 0o755);
    vi.stubEnv("PATH", `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv("FAKE_PNPM_LOG", calls);
    vi.stubEnv("FAKE_PNPM_VERSION", "11.15.1");
    vi.stubEnv("FAKE_PNPM_EXEC_ERROR", "");

    write("package.json", { devDependencies: { [PACKAGE_NAME]: "1.0.0" } });
    // pnpm's layout: a link into the store, with dependencies as siblings there.
    const store = "node_modules/.pnpm/argent/node_modules";
    write(`${store}/${PACKAGE_NAME}/package.json`, {
      bin: { argent: "cli.js" },
      dependencies: { "tree-sitter-typescript": "1", "@scope/quic": "1" },
      optionalDependencies: { "node-pty": "1" },
    });
    write(`${store}/${PACKAGE_NAME}/cli.js`, "");
    write(`${store}/@scope/quic/package.json`, {});
    write(`${store}/node-pty/package.json`, {});
    write(`${store}/tree-sitter-typescript/package.json`, {
      dependencies: { "tree-sitter-javascript": "1" },
    });
    fs.mkdirSync(path.join(root, "node_modules/@swmansion"));
    fs.symlinkSync(
      path.join(root, store, PACKAGE_NAME),
      path.join(root, "node_modules", PACKAGE_NAME)
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("denies the builds of Argent's direct and transitive dependencies on pnpm 11", async () => {
    ignore(
      "node-pty@1.1.0",
      "@scope/quic@1.6.14",
      "tree-sitter-javascript@0.23.1(tree-sitter@0.21.1)"
    );

    await expect(settlePnpmInstall(root)).resolves.toBeNull();

    expect(pnpmCalls()).toContain("approve-builds !@scope/quic !node-pty !tree-sitter-javascript");
    expect(printed(p.log.info)).toContain("@scope/quic, node-pty, tree-sitter-javascript");
    expect(p.log.warn).not.toHaveBeenCalled();
  });

  it("finds pnpm's record at the workspace root when a member package has Argent", async () => {
    write("packages/app/package.json", { devDependencies: { [PACKAGE_NAME]: "1.0.0" } });
    fs.mkdirSync(path.join(root, "packages/app/node_modules/@swmansion"), { recursive: true });
    fs.renameSync(
      path.join(root, "node_modules", PACKAGE_NAME),
      path.join(root, "packages/app/node_modules", PACKAGE_NAME)
    );
    ignore("node-pty@1.1.0");

    await expect(settlePnpmInstall(path.join(root, "packages/app"))).resolves.toBeNull();

    expect(pnpmCalls()).toContain("approve-builds !node-pty");
  });

  it("leaves other packages undecided and warns that pnpm exec argent fails", async () => {
    write("package.json", {
      devDependencies: { [PACKAGE_NAME]: "1.0.0", "@scope/quic": "1" },
    });
    ignore("node-pty@1.1.0", "esbuild@0.25.0", "@scope/quic@1.6.14");

    await expect(settlePnpmInstall(root)).resolves.toBeNull();

    expect(pnpmCalls()).toContain("approve-builds !node-pty");
    expect(printed(p.log.warn)).toContain("build scripts of: @scope/quic, esbuild");
  });

  it("records nothing on pnpm 10, where skipped builds are not an error", async () => {
    vi.stubEnv("FAKE_PNPM_VERSION", "10.28.0");
    ignore("node-pty@1.1.0");

    await expect(settlePnpmInstall(root)).resolves.toBeNull();

    expect(pnpmCalls()).toEqual(["--version", "exec argent --version"]);
    expect(p.log.info).not.toHaveBeenCalled();
  });

  it("shows pnpm's error when something else blocks pnpm exec", async () => {
    vi.stubEnv("FAKE_PNPM_EXEC_ERROR", "ERR_PNPM_OUTDATED_LOCKFILE");
    ignore();

    await expect(settlePnpmInstall(root)).resolves.toBeNull();

    expect(printed(p.log.warn)).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
  });

  it("returns the error when Argent itself does not start", async () => {
    vi.stubEnv("FAKE_PNPM_EXEC_ERROR", "exec failed");
    ignore();
    write(`node_modules/${PACKAGE_NAME}/cli.js`, 'throw new Error("broken build")');

    const error = await settlePnpmInstall(root);

    expect(error?.message).toContain("broken build");
  });
});
