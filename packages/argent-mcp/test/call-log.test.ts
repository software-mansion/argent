import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCallLog, rotate } from "../src/call-log.js";

let dir: string;
let file: string;

const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const entries = (p: string) =>
  fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-call-log-"));
  file = path.join(dir, "home", "mcp-calls.log");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("createCallLog", () => {
  it("creates the directory and the log readable only by the owner", async () => {
    await createCallLog(file)({ event: "a" });

    expect(modeOf(path.dirname(file))).toBe(0o700);
    expect(modeOf(file)).toBe(0o600);
    expect(entries(file)).toEqual([{ event: "a" }]);
  });

  it("narrows a log that an older version left readable by others", async () => {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"event":"old"}\n', { mode: 0o644 });
    fs.chmodSync(file, 0o644);

    await createCallLog(file)({ event: "new" });

    expect(modeOf(file)).toBe(0o600);
    expect(entries(file)).toEqual([{ event: "old" }, { event: "new" }]);
  });

  it("moves a log at the cap to .1 and writes the entry to a fresh log", async () => {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"event":"old"}\n'.repeat(10), { mode: 0o644 });
    fs.writeFileSync(`${file}.1`, '{"event":"older"}\n');
    const write = createCallLog(file, 100);

    await write({ event: "new" });

    expect(entries(`${file}.1`)).toHaveLength(10);
    expect(entries(`${file}.1`)[0]).toEqual({ event: "old" });
    expect(modeOf(`${file}.1`)).toBe(0o600);
    expect(entries(file)).toEqual([{ event: "new" }]);
    expect(modeOf(file)).toBe(0o600);
  });

  it("rotates once the writes of this process reach the cap", async () => {
    const write = createCallLog(file, 100);
    for (let i = 0; i < 10; i++) await write({ event: "e", i });

    expect(entries(`${file}.1`).length + entries(file).length).toBe(10);
    expect(fs.statSync(`${file}.1`).size).toBeGreaterThanOrEqual(100);
    expect(entries(file).at(-1)).toEqual({ event: "e", i: 9 });
  });

  it("does not move a fresh log over the .1 that another process just made", async () => {
    const a = createCallLog(file, 100);
    const b = createCallLog(file, 100);
    for (let i = 0; i < 5; i++) await b({ event: "b", i });
    // The log is at the cap: `a` rotates it, and `b` still counts it as full.
    for (let i = 0; i < 2; i++) await a({ event: "a", i });

    await b({ event: "b", i: 5 });

    expect(entries(`${file}.1`).filter((e) => e.event === "b")).toHaveLength(5);
    expect(entries(file)).toEqual([
      { event: "a", i: 0 },
      { event: "a", i: 1 },
      { event: "b", i: 5 },
    ]);
  });

  it("keeps a full .1 when another process rotated between the stat and the rename", () => {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"event":"full"}\n'.repeat(10));
    const measured = fs.statSync(file);
    // Another process moves the full log to .1, and a third starts a fresh one.
    fs.renameSync(file, `${file}.1`);
    fs.writeFileSync(file, '{"event":"fresh"}\n');

    rotate(file, measured);

    expect(entries(`${file}.1`)).toHaveLength(10);
    expect(entries(file)).toEqual([{ event: "fresh" }]);
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(["mcp-calls.log", "mcp-calls.log.1"]);
  });

  it("leaves a log its owner made read-only alone", async () => {
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"event":"old"}\n');
    fs.chmodSync(file, 0o444);

    await createCallLog(file)({ event: "new" });

    expect(modeOf(file)).toBe(0o400);
    expect(entries(file)).toEqual([{ event: "old" }]);
  });
});
