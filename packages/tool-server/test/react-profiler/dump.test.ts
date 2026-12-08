import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  getDebugDir,
  writeDump,
  writeDumpCompact,
  writeSessionDumps,
  readCpuProfile,
  readCommitTree,
} from "../../src/utils/react-profiler/debug/dump";
import { redirectTmpdir } from "../helpers/tmpdir-env";

// getDebugDir() resolves join(os.tmpdir(), "argent-profiler-cwd"). Point the
// tmpdir at a scratch dir per test so the fixed dump filenames below
// (test-dump.json, cpu-profile.json, …) land somewhere this run owns: against
// the machine-wide /tmp/argent-profiler-cwd a concurrent run writes and unlinks
// those very names underneath us.
const debugDir = () => join(tmpdir(), "argent-profiler-cwd");

let restoreTmpdir: () => void = () => {};
let scratch = "";

beforeEach(async () => {
  scratch = await fs.mkdtemp(join(tmpdir(), "argent-profiler-dump-test-"));
  restoreTmpdir = redirectTmpdir(scratch);
});

afterEach(async () => {
  restoreTmpdir();
  await fs.rm(scratch, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ── getDebugDir ────────────────────────────────────────────────────────

describe("getDebugDir", () => {
  it("returns a path inside os.tmpdir()", async () => {
    const dir = await getDebugDir();
    expect(dir).toBe(debugDir());
  });

  it("creates the directory on disk", async () => {
    const dir = await getDebugDir();
    const stat = await fs.stat(dir);
    expect(stat.isDirectory()).toBe(true);
  });

  it("is idempotent — succeeds even if directory already exists", async () => {
    await getDebugDir();
    // Second call must not throw.
    await expect(getDebugDir()).resolves.toBe(debugDir());
  });

  it("never writes inside the current working directory", async () => {
    const dir = await getDebugDir();
    expect(dir.startsWith(process.cwd())).toBe(false);
  });
});

// ── writeDump ─────────────────────────────────────────────────────────

describe("writeDump", () => {
  it("writes pretty-printed JSON and returns the file path", async () => {
    const dir = await getDebugDir();
    const data = { hello: "world", n: 42 };
    const filePath = await writeDump(dir, "test-dump.json", data);

    expect(filePath).toBe(join(dir, "test-dump.json"));
    const raw = await fs.readFile(filePath!, "utf8");
    expect(JSON.parse(raw)).toEqual(data);
    // Pretty-printed: should contain newlines and indentation.
    expect(raw).toContain("\n");
    expect(raw).toContain("  ");

    await fs.unlink(filePath!);
  });

  it("serialises Map values as plain objects", async () => {
    const dir = await getDebugDir();
    const data = {
      m: new Map([
        ["a", 1],
        ["b", 2],
      ]),
    };
    const filePath = await writeDump(dir, "test-map.json", data);

    const raw = await fs.readFile(filePath!, "utf8");
    expect(JSON.parse(raw)).toEqual({ m: { a: 1, b: 2 } });

    await fs.unlink(filePath!);
  });

  it("returns null and does not throw when the directory does not exist", async () => {
    const result = await writeDump("/nonexistent/path", "out.json", {});
    expect(result).toBeNull();
  });
});

// ── writeDumpCompact ──────────────────────────────────────────────────

describe("writeDumpCompact", () => {
  it("writes compact JSON (no indentation) and returns the file path", async () => {
    const dir = await getDebugDir();
    const data = { hello: "world", n: 42 };
    const filePath = await writeDumpCompact(dir, "test-compact.json", data);

    expect(filePath).toBe(join(dir, "test-compact.json"));
    const raw = await fs.readFile(filePath!, "utf8");
    expect(JSON.parse(raw)).toEqual(data);
    // Compact: single line, no indentation.
    expect(raw.trim().split("\n")).toHaveLength(1);

    await fs.unlink(filePath!);
  });

  it("compact output is smaller than pretty-printed for the same data", async () => {
    const dir = await getDebugDir();
    const data = { key: "value", nested: { a: 1, b: 2, c: [1, 2, 3] } };

    const prettyPath = await writeDump(dir, "cmp-pretty.json", data);
    const compactPath = await writeDumpCompact(dir, "cmp-compact.json", data);

    const prettySize = (await fs.stat(prettyPath!)).size;
    const compactSize = (await fs.stat(compactPath!)).size;
    expect(compactSize).toBeLessThan(prettySize);

    await fs.unlink(prettyPath!);
    await fs.unlink(compactPath!);
  });

  it("serialises Map values as plain objects", async () => {
    const dir = await getDebugDir();
    const data = { m: new Map([["x", 10]]) };
    const filePath = await writeDumpCompact(dir, "test-map-compact.json", data);

    const raw = await fs.readFile(filePath!, "utf8");
    expect(JSON.parse(raw)).toEqual({ m: { x: 10 } });

    await fs.unlink(filePath!);
  });

  it("returns null and does not throw when the directory does not exist", async () => {
    const result = await writeDumpCompact("/nonexistent/path", "out.json", {});
    expect(result).toBeNull();
  });
});

// ── writeSessionDumps ─────────────────────────────────────────────────

describe("writeSessionDumps", () => {
  it("leaves no CPU file when the CPU profile cannot be written", async () => {
    const dir = await getDebugDir();
    // A BigInt cannot be serialized, like a CPU dump that hits a full disk.
    const dumps = await writeSessionDumps(
      dir,
      "20261208-100000",
      { samples: [1n] },
      { commits: [] }
    );

    expect(dumps.cpuProfilePath).toBeNull();
    expect(dumps.commitsPath).toBe(join(dir, "react-profiler-20261208-100000_commits.json"));
    expect(await fs.readdir(dir)).toEqual(["react-profiler-20261208-100000_commits.json"]);
  });

  it("gives concurrent stops in the same second their own ids and files", async () => {
    const dir = await getDebugDir();
    const all = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        writeSessionDumps(dir, "20261208-100000", { stop: i }, { commits: [], stop: i })
      )
    );

    expect(new Set(all.map((d) => d.sessionId)).size).toBe(4);
    for (const [i, d] of all.entries()) {
      expect(JSON.parse(await fs.readFile(d.cpuProfilePath!, "utf8"))).toEqual({ stop: i });
      expect((await readCommitTree(d.commitsPath!)) as unknown).toEqual({ commits: [], stop: i });
    }
    expect((await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

// ── readCpuProfile ────────────────────────────────────────────────────

describe("readCpuProfile", () => {
  it("reads and parses a CPU profile written by writeDumpCompact", async () => {
    const dir = await getDebugDir();
    const profile = {
      nodes: [
        {
          id: 1,
          callFrame: {
            functionName: "foo",
            scriptId: "1",
            url: "index.js",
            lineNumber: 1,
            columnNumber: 0,
          },
          hitCount: 5,
        },
      ],
      startTime: 1000,
      endTime: 2000,
      samples: [1],
      timeDeltas: [1000],
    };

    const filePath = await writeDumpCompact(dir, "cpu-profile.json", profile);
    const read = await readCpuProfile(filePath!);

    expect(read.startTime).toBe(1000);
    expect(read.endTime).toBe(2000);
    expect(read.nodes[0]?.callFrame.functionName).toBe("foo");
    expect(read.samples).toEqual([1]);

    await fs.unlink(filePath!);
  });

  it("throws when the file does not exist", async () => {
    await expect(readCpuProfile("/nonexistent/cpu.json")).rejects.toThrow();
  });

  it("throws an actionable error for a truncated dump", async () => {
    const dir = await getDebugDir();
    const filePath = join(dir, "cpu-profile-truncated.json");
    await fs.writeFile(filePath, '{"nodes":[{"id":1,"callFrame":{"functionName":"fo', "utf8");

    const error = await readCpuProfile(filePath).catch((e: unknown) => e);
    expect(getFailureSignal(error)?.error_code).toBe(FAILURE_CODES.PROFILER_REACT_DUMP_INVALID);
    expect((error as Error).message).toContain("Rerun react-profiler-start/stop");
    expect((error as Error).cause).toBeInstanceOf(SyntaxError);
  });
});

// ── readCommitTree ────────────────────────────────────────────────────

describe("readCommitTree", () => {
  it("reads and parses a commit tree written by writeDumpCompact", async () => {
    const dir = await getDebugDir();
    const tree = {
      commits: [
        {
          commitIndex: 0,
          timestamp: 100,
          componentName: "App",
          actualDuration: 5,
          selfDuration: 2,
          commitDuration: 5,
          didRender: true,
          changeDescription: null,
        },
      ],
      meta: {
        detectedArchitecture: "bridgeless" as const,
        anyCompilerOptimized: false,
        hotCommitIndices: [0],
        totalReactCommits: 1,
      },
    };

    const filePath = await writeDumpCompact(dir, "commit-tree.json", tree);
    const read = await readCommitTree(filePath!);

    expect(read.commits).toHaveLength(1);
    expect(read.commits[0]?.componentName).toBe("App");
    expect(read.meta?.detectedArchitecture).toBe("bridgeless");
    expect(read.meta?.hotCommitIndices).toEqual([0]);

    await fs.unlink(filePath!);
  });

  it("handles a commit tree without meta", async () => {
    const dir = await getDebugDir();
    const tree = { commits: [] };
    const filePath = await writeDumpCompact(dir, "commit-tree-bare.json", tree);
    const read = await readCommitTree(filePath!);

    expect(read.commits).toEqual([]);
    expect(read.meta).toBeUndefined();

    await fs.unlink(filePath!);
  });

  it("throws when the file does not exist", async () => {
    await expect(readCommitTree("/nonexistent/commits.json")).rejects.toThrow();
  });

  it("throws an actionable error for a truncated dump", async () => {
    const dir = await getDebugDir();
    const filePath = join(dir, "commit-tree-truncated.json");
    await fs.writeFile(filePath, '{"commits":[{"commitIndex":0', "utf8");

    const error = await readCommitTree(filePath).catch((e: unknown) => e);
    expect(getFailureSignal(error)?.error_code).toBe(FAILURE_CODES.PROFILER_REACT_DUMP_INVALID);
    expect((error as Error).message).toContain("Rerun react-profiler-start/stop");
    expect((error as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it.each([
    ["null", "null"],
    ["an array", "[]"],
    ["an object without commits", '{"meta":{}}'],
    ["commits that are not an array", '{"commits":{}}'],
  ])("throws an actionable error when the dump is %s", async (_label, contents) => {
    const dir = await getDebugDir();
    const filePath = join(dir, "commit-tree-malformed.json");
    await fs.writeFile(filePath, contents, "utf8");

    const error = await readCommitTree(filePath).catch((e: unknown) => e);
    expect(getFailureSignal(error)?.error_code).toBe(FAILURE_CODES.PROFILER_REACT_DUMP_INVALID);
    expect((error as Error).message).toContain("Rerun react-profiler-start/stop");
  });
});
