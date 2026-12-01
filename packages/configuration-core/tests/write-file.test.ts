import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { writeFileAtomicSync } from "../src/write-file.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

let dir: string;
let file: string;

function failRenameWithEbusy(): void {
  vi.mocked(fs.renameSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
  });
}

function leftoverTempFiles(): string[] {
  return fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-write-file-"));
  file = path.join(dir, "link.json");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("writeFileAtomicSync on a mount point", () => {
  it("writes an own regular file in place when rename reports EBUSY", () => {
    fs.writeFileSync(file, "old contents that are longer", { mode: 0o644 });
    failRenameWithEbusy();
    writeFileAtomicSync(file, "new", 0o600);
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(leftoverTempFiles()).toEqual([]);
  });

  it("lets root write a mounted file of another user in place", () => {
    fs.writeFileSync(file, "old");
    vi.spyOn(process, "getuid").mockReturnValue(0);
    failRenameWithEbusy();
    writeFileAtomicSync(file, "new");
    expect(fs.readFileSync(file, "utf8")).toBe("new");
  });

  it("does not write through a link when rename reports EBUSY", () => {
    const victim = path.join(dir, "victim");
    fs.writeFileSync(victim, "untouched");
    fs.symlinkSync(victim, file);
    failRenameWithEbusy();
    expect(() => writeFileAtomicSync(file, "new")).toThrow(/EBUSY/);
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    expect(leftoverTempFiles()).toEqual([]);
  });

  it("does not write a file of another user when rename reports EBUSY", () => {
    fs.writeFileSync(file, "untouched");
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    failRenameWithEbusy();
    expect(() => writeFileAtomicSync(file, "new")).toThrow(/EBUSY/);
    expect(fs.readFileSync(file, "utf8")).toBe("untouched");
  });
});
