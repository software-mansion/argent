import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { argentHomeDir } from "@argent/configuration-core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { argentHomeDir as fatalHandlersHomeDir } from "../src/fatal-handlers.js";

const OBSERVE_SCRIPT = path.resolve(import.meta.dirname, "../scripts/observe.cjs");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-home-dir-"));
const children: ChildProcess[] = [];

function observedLogPath(env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [OBSERVE_SCRIPT], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, ARGENT_MCP_LOG: undefined },
    });
    children.push(child);
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      const match = /Waiting for calls at (.+) \.\.\./.exec(stdout);
      if (match) resolve(match[1]!);
    });
    child.on("error", reject);
    child.on("exit", () => reject(new Error(`observe.cjs exited without a log path: ${stdout}`)));
  });
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  vi.unstubAllEnvs();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("the argentHomeDir copies", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "  "],
    ["absolute", path.join(tmpDir, "absolute-home")],
    ["relative", path.relative(process.cwd(), path.join(tmpDir, "relative-home"))],
  ])("resolve the same home as configuration-core (%s)", async (_label, value) => {
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("ARGENT_HOME_DIR", value);

    expect(fatalHandlersHomeDir()).toBe(argentHomeDir());
    expect(await observedLogPath(process.env)).toBe(path.join(argentHomeDir(), "mcp-calls.log"));
  });
});
