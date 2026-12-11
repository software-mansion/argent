import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LogFileWriter, type RichLogEntry } from "../../src/utils/debugger/log-file-writer";
import { secretRedactor } from "../../src/utils/secrets";
import { readLogFile } from "../helpers/read-log-file";
import { scopeTempHome } from "../helpers/temp-home";

scopeTempHome("argent-log-writer-home-");

let writer: LogFileWriter;

function makeEntry(id: number, overrides: Partial<Omit<RichLogEntry, "marker">> = {}) {
  return {
    id,
    timestamp: new Date(1710000000000 + id * 1000).toISOString(),
    level: overrides.level ?? "log",
    message: overrides.message ?? `Log message ${id}`,
    stackTrace: overrides.stackTrace,
  };
}

describe("LogFileWriter", () => {
  beforeEach(() => {
    writer = new LogFileWriter(9999);
  });

  afterEach(() => {
    writer.close();
  });

  it("creates a flat log file in ~/.argent/tmp", () => {
    const filePath = writer.getFilePath();
    expect(filePath).toMatch(/\.argent\/tmp\/argent-logs-9999-\d+-p\d+\.log$/);
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it("gives writers created in the same millisecond on one port separate files", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1710000000000);
    const writers = [new LogFileWriter(9999), new LogFileWriter(9999), new LogFileWriter(9999)];
    now.mockRestore();
    const paths = new Set([writer, ...writers].map((w) => w.getFilePath()));
    for (const w of writers) w.close();
    expect(paths.size).toBe(4);
  });

  it("writes entries as flat text lines", () => {
    writer.write(makeEntry(0));
    writer.write(makeEntry(1));

    const content = fs.readFileSync(writer.getFilePath(), "utf-8");
    const lines = content.split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);

    expect(lines[0]).toMatch(/^\[L:0\] .+ LOG\s+- \| Log message 0$/);
    expect(lines[1]).toMatch(/^\[L:1\] .+ LOG\s+- \| Log message 1$/);
  });

  it("returns RichLogEntry with marker from write()", () => {
    const result = writer.write(makeEntry(0));
    expect(result.marker).toBe("[L:0]");

    const result2 = writer.write(makeEntry(1));
    expect(result2.marker).toBe("[L:1]");
  });

  it("tracks stats correctly", () => {
    writer.write(makeEntry(0, { level: "log" }));
    writer.write(makeEntry(1, { level: "warn" }));
    writer.write(makeEntry(2, { level: "error" }));
    writer.write(makeEntry(3, { level: "log" }));

    const stats = writer.getStats();
    expect(stats.totalEntries).toBe(4);
    expect(stats.byLevel).toEqual({ log: 2, warn: 1, error: 1 });
    expect(stats.fileSizeBytes).toBeGreaterThan(0);
    expect(stats.file).toBe(writer.getFilePath());
  });

  it("clusters messages by first 80 chars", () => {
    for (let i = 0; i < 10; i++) {
      writer.write(makeEntry(i, { message: "Repeated message" }));
    }
    writer.write(makeEntry(10, { message: "Unique message" }));

    const clusters = writer.getClusters();
    expect(clusters).toHaveLength(2);
    expect(clusters[0].message).toBe("Repeated message");
    expect(clusters[0].count).toBe(10);
    expect(clusters[0].firstId).toBe(0);
    expect(clusters[0].lastId).toBe(9);
    expect(clusters[1].message).toBe("Unique message");
    expect(clusters[1].count).toBe(1);
  });

  it("merges two messages sharing their first 80 chars, keeping the first arrival's text", () => {
    const shared = "P".repeat(80);
    writer.write(makeEntry(0, { message: `${shared}ALPHA` }));
    writer.write(makeEntry(1, { message: `${shared}BETA` }));

    const clusters = writer.getClusters();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].message).toBe(`${shared}ALPHA`);
    expect(clusters[0].count).toBe(2);
  });

  it("truncates the cluster message to 200 chars, still verbatim in the flat line", () => {
    const long = "L".repeat(311);
    writer.write(makeEntry(0, { message: long }));

    const clusters = writer.getClusters();
    expect(clusters[0].message).toBe(long.slice(0, 200));

    const content = fs.readFileSync(writer.getFilePath(), "utf-8");
    expect(content).toContain(clusters[0].message);
  });

  it("keeps in the cluster message the newlines the flat line collapses", () => {
    writer.write(makeEntry(0, { message: "first line\nsecond line" }));

    const clusters = writer.getClusters();
    expect(clusters[0].message).toBe("first line\nsecond line");

    const content = fs.readFileSync(writer.getFilePath(), "utf-8");
    expect(content).not.toContain(clusters[0].message);
    expect(content).toContain("first line second line");
  });

  it("clusters are sorted by count descending", () => {
    for (let i = 0; i < 20; i++) writer.write(makeEntry(i, { message: "frequent" }));
    for (let i = 20; i < 25; i++) writer.write(makeEntry(i, { message: "medium" }));
    writer.write(makeEntry(25, { message: "rare" }));

    const clusters = writer.getClusters();
    expect(clusters[0].message).toBe("frequent");
    expect(clusters[0].count).toBe(20);
    expect(clusters[1].message).toBe("medium");
    expect(clusters[1].count).toBe(5);
    expect(clusters[2].message).toBe("rare");
    expect(clusters[2].count).toBe(1);
  });

  it("handles empty log state", () => {
    const stats = writer.getStats();
    expect(stats.totalEntries).toBe(0);
    expect(stats.byLevel).toEqual({});
    expect(stats.fileSizeBytes).toBe(0);

    const clusters = writer.getClusters();
    expect(clusters).toEqual([]);
  });

  it("handles high volume without crashing", () => {
    for (let i = 0; i < 5000; i++) {
      writer.write(
        makeEntry(i, {
          level: i % 3 === 0 ? "error" : "log",
          message: `msg-${i % 100}`,
        })
      );
    }

    const stats = writer.getStats();
    expect(stats.totalEntries).toBe(5000);
    expect(stats.byLevel.error).toBeGreaterThan(0);

    const clusters = writer.getClusters(20);
    expect(clusters).toHaveLength(20);
    // All 100 unique messages, top 20 by count
    expect(clusters[0].count).toBe(50);
  });

  it("limits clusters to requested count", () => {
    for (let i = 0; i < 30; i++) {
      writer.write(makeEntry(i, { message: `msg-${i}` }));
    }
    const clusters = writer.getClusters(5);
    expect(clusters).toHaveLength(5);
  });

  it("includes source info in clusters from stack trace", () => {
    writer.write(
      makeEntry(0, {
        message: "From source",
        stackTrace: {
          callFrames: [
            {
              functionName: "fetchUser",
              scriptId: "1",
              url: "http://localhost:8081/src/api/user.ts?platform=ios",
              lineNumber: 42,
              columnNumber: 10,
            },
          ],
        },
      })
    );

    const clusters = writer.getClusters();
    expect(clusters[0].sourceFile).toBe("src/api/user.ts");
    expect(clusters[0].sourceLine).toBe(42);
  });

  it("close() deletes the file", () => {
    const filePath = writer.getFilePath();
    expect(fs.existsSync(filePath)).toBe(true);

    writer.close();
    expect(fs.existsSync(filePath)).toBe(false);
  });

  const dayAgo = (Date.now() - 24 * 60 * 60 * 1000) / 1000;
  const twoDaysAgo = (Date.now() - 48 * 60 * 60 * 1000) / 1000;

  it("a new writer deletes a dead process's argent-logs files idle for over 24h, keeping fresher ones", () => {
    const dir = path.dirname(writer.getFilePath());
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const stale = path.join(dir, `argent-logs-1-1-p${deadPid}.log`);
    const fresh = path.join(dir, `argent-logs-2-2-p${deadPid}.log`);
    fs.writeFileSync(stale, "");
    fs.writeFileSync(fresh, "");
    fs.utimesSync(stale, dayAgo - 60, dayAgo - 60);
    fs.utimesSync(fresh, dayAgo + 60, dayAgo + 60);

    new LogFileWriter(9998).close();

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("a new writer's sweep spares a live writer's file however long it has been quiet", () => {
    const filePath = writer.getFilePath();
    fs.utimesSync(filePath, twoDaysAgo, twoDaysAgo);

    new LogFileWriter(9998).close();

    expect(fs.existsSync(filePath)).toBe(true);
  });

  it("a new writer's sweep spares quiet files of other live processes, signalable or not", () => {
    const dir = path.dirname(writer.getFilePath());
    // pid 1 refuses a non-root signal with EPERM.
    const others = [process.ppid, 1].map((pid) => path.join(dir, `argent-logs-1-1-p${pid}.log`));
    for (const other of others) {
      fs.writeFileSync(other, "");
      fs.utimesSync(other, twoDaysAgo, twoDaysAgo);
    }

    new LogFileWriter(9998).close();

    expect(others.map((other) => fs.existsSync(other))).toEqual([true, true]);
  });

  it("a kept file outlives the sweep for 24h from the close, then is swept", () => {
    const filePath = writer.getFilePath();
    fs.utimesSync(filePath, twoDaysAgo, twoDaysAgo);
    writer.close({ keepFile: true });

    new LogFileWriter(9998).close();
    expect(fs.existsSync(filePath)).toBe(true);

    fs.utimesSync(filePath, twoDaysAgo, twoDaysAgo);
    new LogFileWriter(9998).close();
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("constructs when the log directory cannot be listed", () => {
    const dir = path.dirname(writer.getFilePath());
    fs.chmodSync(dir, 0o300);
    try {
      expect(() => new LogFileWriter(9998).close()).not.toThrow();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  it("close() is idempotent", () => {
    writer.close();
    expect(() => writer.close()).not.toThrow();
  });

  it("write() throws after close", () => {
    writer.close();
    expect(() => writer.write(makeEntry(0))).toThrow("LogFileWriter is closed");
  });

  it("writes only the top frame's file:line to the flat file, and keeps the source in clusters", () => {
    const stackTrace = {
      callFrames: [
        {
          functionName: "render",
          scriptId: "5",
          url: "http://localhost:8081/src/App.tsx",
          lineNumber: 10,
          columnNumber: 5,
        },
      ],
    };
    writer.write(makeEntry(0, { stackTrace }));

    const lines = readLogFile(writer);
    expect(lines.map((l) => l.source)).toEqual(["src/App.tsx:10"]);
    expect(fs.readFileSync(writer.getFilePath(), "utf-8")).not.toContain("render");

    const clusters = writer.getClusters();
    expect(clusters[0].sourceFile).toBe("src/App.tsx");
    expect(clusters[0].sourceLine).toBe(10);
  });

  it("collapses newlines in message to spaces in flat file", () => {
    writer.write(makeEntry(0, { message: "Error:\nstacktrace here" }));

    const content = fs.readFileSync(writer.getFilePath(), "utf-8");
    const lines = content.split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Error: stacktrace here");
  });

  it("bundle URL as sourceFile → cluster.sourceFile is undefined", () => {
    writer.write(
      makeEntry(0, {
        message: "Bundle source",
        stackTrace: {
          callFrames: [
            {
              functionName: "",
              scriptId: "1",
              url: "http://localhost:8081/index.bundle?platform=ios&dev=true",
              lineNumber: 1,
              columnNumber: 0,
            },
          ],
        },
      })
    );

    const clusters = writer.getClusters();
    expect(clusters[0].sourceFile).toBeUndefined();
  });

  it("valid source URL → cluster.sourceFile is clean relative path (no port, no query)", () => {
    writer.write(
      makeEntry(0, {
        message: "API call",
        stackTrace: {
          callFrames: [
            {
              functionName: "fetchUser",
              scriptId: "1",
              url: "http://localhost:8081/src/api/user.ts?platform=ios",
              lineNumber: 42,
              columnNumber: 10,
            },
          ],
        },
      })
    );

    const clusters = writer.getClusters();
    expect(clusters[0].sourceFile).toBe("src/api/user.ts");
  });

  describe("with secret redactor", () => {
    it("cuts raw messages before rendering placeholders so markers never split and non-secret prefixes never false-match", () => {
      const redact = secretRedactor(
        [
          { name: "CLIENT_TOK", value: "tok-from-client-99" },
          { name: "DEMO_PASSWORD", value: "password" },
          { name: "CODE", value: "1234" },
        ],
        { wholeValues: true }
      );
      const redactedWriter = new LogFileWriter(9998, { getRedactor: () => redact });
      try {
        // Secret spanning the 299-char recent-entry cut: replaced cleanly, not sliced mid-marker.
        redactedWriter.write(makeEntry(0, { message: `${"x".repeat(293)} tok-from-client-99` }));
        // Non-secret ending in " pa" at char 299: must not false-match DEMO_PASSWORD=password.
        redactedWriter.write(makeEntry(1, { message: `${"Q".repeat(296)} page 12 of 40 done` }));
        // Secret spanning the 200-char cluster cut: replaced cleanly, not sliced mid-marker.
        redactedWriter.write(makeEntry(2, { message: `${"y".repeat(193)} tok-from-client-99` }));
        // Non-secret ending in " 12" at char 200: must not false-match CODE=1234.
        redactedWriter.write(makeEntry(3, { message: `${"z".repeat(197)} 12 of 40` }));

        const recent = redactedWriter.getRecent(10);
        expect(recent[0]?.message).toBe(`${"x".repeat(293)} {{secret:CLIENT_TOK}}…`);
        expect(recent[1]?.message).toBe(`${"Q".repeat(296)} pa…`);

        const clusters = redactedWriter.getClusters(10);
        expect(clusters.find((c) => c.firstId === 2)?.message).toBe(
          `${"y".repeat(193)} {{secret:CLIENT_TOK}}`
        );
        expect(clusters.find((c) => c.firstId === 3)?.message).toBe(`${"z".repeat(197)} 12`);
      } finally {
        redactedWriter.close();
      }
    });

    it("keeps distinct values of one secret in separate clusters", () => {
      const redact = secretRedactor(
        [
          { name: "PIN", value: "4821" },
          { name: "PIN", value: "8099" },
        ],
        { wholeValues: true }
      );
      const redactedWriter = new LogFileWriter(9997, { getRedactor: () => redact });
      try {
        redactedWriter.write(makeEntry(0, { message: "line 4821 failed" }));
        redactedWriter.write(makeEntry(1, { message: "line 8099 failed" }));

        const clusters = redactedWriter.getClusters(10);
        expect(clusters).toHaveLength(2);
        expect(clusters.map((c) => c.count)).toEqual([1, 1]);
        expect(clusters.every((c) => c.message === "line {{secret:PIN}} failed")).toBe(true);
      } finally {
        redactedWriter.close();
      }
    });

    it("redacts sourceFile after cleanSourceUrl without percent-encoding placeholders", () => {
      const redact = secretRedactor([{ name: "APIKEY", value: "zq7SECRETval991" }], {
        wholeValues: true,
      });
      const redactedWriter = new LogFileWriter(9996, { getRedactor: () => redact });
      try {
        redactedWriter.write(
          makeEntry(0, {
            message: "hi",
            stackTrace: {
              callFrames: [
                {
                  functionName: "f",
                  scriptId: "1",
                  url: "http://127.0.0.1/zq7SECRETval991/app.js?k=zq7SECRETval991",
                  lineNumber: 9,
                  columnNumber: 1,
                },
              ],
            },
          })
        );
        expect(redactedWriter.getClusters()[0]?.sourceFile).toBe("{{secret:APIKEY}}/app.js");
        const content = fs.readFileSync(redactedWriter.getFilePath(), "utf8");
        expect(content).toContain("{{secret:APIKEY}}/app.js:9 | hi");
        expect(content).not.toContain("%7B%7Bsecret:");
      } finally {
        redactedWriter.close();
      }
    });
  });
});

// Mode bits do not bite on Windows, nor for uid 0.
const CAN_MAKE_UNWRITABLE = process.platform !== "win32" && process.getuid?.() !== 0;

describe.skipIf(!CAN_MAKE_UNWRITABLE)("LogFileWriter whose log file cannot be created", () => {
  let dir: string;
  let unwritableWriter: LogFileWriter;

  beforeEach(() => {
    dir = path.join(os.homedir(), ".argent", "tmp");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o555);
    unwritableWriter = new LogFileWriter(9998);
  });

  afterEach(() => {
    fs.chmodSync(dir, 0o755);
    unwritableWriter.close();
  });

  it("keeps only the bounded in-memory copy of a line it could not write", () => {
    unwritableWriter.write(makeEntry(0, { message: "unreadable line" }));

    expect(fs.existsSync(unwritableWriter.getFilePath())).toBe(false);

    const retainedLines = Object.values(unwritableWriter as unknown as Record<string, unknown>)
      .filter((value): value is unknown[] => Array.isArray(value))
      .flat();
    expect(retainedLines).toEqual([]);

    expect(unwritableWriter.getStats().totalEntries).toBe(1);
    expect(unwritableWriter.getClusters()[0].message).toBe("unreadable line");
    expect(unwritableWriter.getRecent(1)[0].message).toBe("unreadable line");
  });
});

describe.skipIf(!CAN_MAKE_UNWRITABLE)("LogFileWriter under an unwritable ~/.argent", () => {
  let argentDir: string;

  beforeEach(() => {
    argentDir = path.join(os.homedir(), ".argent");
    fs.mkdirSync(argentDir, { recursive: true });
    fs.chmodSync(argentDir, 0o500);
  });

  afterEach(() => {
    fs.chmodSync(argentDir, 0o700);
  });

  it("counts entries without a file instead of throwing when the log directory cannot be created", () => {
    let unwritable: LogFileWriter | undefined;
    expect(() => {
      unwritable = new LogFileWriter(9998);
    }).not.toThrow();
    const w = unwritable as LogFileWriter;

    expect(fs.existsSync(path.dirname(w.getFilePath()))).toBe(false);
    expect(w.hasFile()).toBe(false);
    expect(w.write(makeEntry(0)).marker).toBe("[L:0]");
    expect(w.getStats().totalEntries).toBe(1);
    expect(w.getStats().fileSizeBytes).toBe(0);
    w.close();
  });
});
