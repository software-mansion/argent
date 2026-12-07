import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  FLAG_REGISTRY,
  callerFlagValues,
  decodeClientFlags,
  encodeClientFlags,
  findProjectRoot,
  getFlagDefinition,
  getFlagsPath,
  isFlagEnabled,
  isCallerFeatureEnabled,
  isFeatureEnabled,
  readFlags,
  resolveProjectRoot,
  setFlag,
  unsetFlag,
  type FlagDefinition,
} from "../src/flags.js";

// Hermetic registry for getFlagDefinition's injectable-registry path so the
// test never depends on which flags ship in the production FLAG_REGISTRY.
const TEST_REGISTRY: readonly FlagDefinition[] = [
  { name: "my-feature-flag", description: "Primary test flag." },
  { name: "opt-out-flag", description: "On by default.", defaultEnabled: true },
];

// All tests redirect global+project storage into tmp dirs by mutating
// process.env.HOME (consumed by os.homedir()) and process.cwd().

let tmpHome: string;
let tmpProject: string;
let originalHome: string | undefined;
let originalUserProfile: string | undefined;
let originalCwd: string;

function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

beforeEach(() => {
  // realpath unwraps macOS's /var → /private/var tmpdir symlink so the path
  // we hand back from getFlagsPath matches what process.cwd() reports after
  // chdir().
  tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-flags-home-")));
  tmpProject = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-flags-proj-")));
  // Drop a marker so resolveProjectRoot stops here instead of walking up to
  // the actual user's repo and writing into it.
  fs.writeFileSync(path.join(tmpProject, "package.json"), "{}");

  originalHome = process.env.HOME;
  originalUserProfile = process.env.USERPROFILE;
  originalCwd = process.cwd();
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.chdir(tmpProject);
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpProject, { recursive: true, force: true });
});

describe("getFlagsPath", () => {
  it("defaults global path under ~/.argent/flags.json", () => {
    expect(getFlagsPath("global")).toBe(path.join(tmpHome, ".argent", "flags.json"));
  });

  it("project path lives at <project-root>/.argent/flags.json", () => {
    expect(getFlagsPath("project")).toBe(path.join(tmpProject, ".argent", "flags.json"));
  });

  it("respects explicit cwd / homeDir overrides", () => {
    const altHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "argent-flags-alt-home-"))
    );
    const altProj = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "argent-flags-alt-proj-"))
    );
    fs.writeFileSync(path.join(altProj, "package.json"), "{}");
    try {
      expect(getFlagsPath("global", { homeDir: altHome })).toBe(
        path.join(altHome, ".argent", "flags.json")
      );
      expect(getFlagsPath("project", { cwd: altProj })).toBe(
        path.join(altProj, ".argent", "flags.json")
      );
    } finally {
      fs.rmSync(altHome, { recursive: true, force: true });
      fs.rmSync(altProj, { recursive: true, force: true });
    }
  });
});

describe("resolveProjectRoot", () => {
  it("walks up to the nearest marker", () => {
    const nested = path.join(tmpProject, "a", "b", "c");
    fs.mkdirSync(nested, { recursive: true });
    expect(resolveProjectRoot(nested)).toBe(tmpProject);
  });

  it("returns startDir when no marker exists in ancestry", () => {
    // A bare tmpdir guaranteed to have no project markers between it and /
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-flags-noroot-")));
    try {
      expect(resolveProjectRoot(bare)).toBe(bare);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });

  it("treats existing .argent as a marker", () => {
    fs.rmSync(path.join(tmpProject, "package.json"));
    const argentDir = path.join(tmpProject, ".argent");
    fs.mkdirSync(argentDir);
    const nested = path.join(tmpProject, "sub");
    fs.mkdirSync(nested);
    expect(resolveProjectRoot(nested)).toBe(tmpProject);
  });

  it("treats existing .git as a marker", () => {
    fs.rmSync(path.join(tmpProject, "package.json"));
    fs.mkdirSync(path.join(tmpProject, ".git"));
    const nested = path.join(tmpProject, "sub");
    fs.mkdirSync(nested);
    expect(resolveProjectRoot(nested)).toBe(tmpProject);
  });
});

describe("findProjectRoot", () => {
  it("returns the marker directory when one exists", () => {
    const nested = path.join(tmpProject, "a", "b");
    fs.mkdirSync(nested, { recursive: true });
    expect(findProjectRoot(nested)).toBe(tmpProject);
  });

  it("returns null when no marker exists in ancestry (unlike resolveProjectRoot)", () => {
    const bare = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-flags-noroot-")));
    try {
      expect(findProjectRoot(bare)).toBeNull();
      expect(resolveProjectRoot(bare)).toBe(bare);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("setFlag / unsetFlag / readFlags", () => {
  it("writes the flag to disk and reads it back", () => {
    setFlag("alpha", true, "global");
    expect(readFlags("global")).toEqual({ alpha: true });

    const file = readJsonFile(getFlagsPath("global"));
    expect(file).toEqual({ flags: { alpha: true } });
  });

  it("preserves other flags when setting one", () => {
    setFlag("alpha", true, "global");
    setFlag("beta", false, "global");
    expect(readFlags("global")).toEqual({ alpha: true, beta: false });
  });

  it("overwrites a flag with a new value", () => {
    setFlag("alpha", true, "global");
    setFlag("alpha", false, "global");
    expect(readFlags("global")).toEqual({ alpha: false });
  });

  it("unsetFlag removes the entry and reports whether it existed", () => {
    setFlag("alpha", true, "global");
    setFlag("beta", true, "global");
    expect(unsetFlag("alpha", "global")).toBe(true);
    expect(readFlags("global")).toEqual({ beta: true });
    expect(unsetFlag("missing", "global")).toBe(false);
  });

  it("removes the file (and empty .argent dir) when the last flag is unset", () => {
    setFlag("alpha", true, "global");
    unsetFlag("alpha", "global");
    expect(fs.existsSync(getFlagsPath("global"))).toBe(false);
    expect(fs.existsSync(path.join(tmpHome, ".argent"))).toBe(false);
  });

  it("keeps the .argent dir when sibling state lives next to flags.json", () => {
    setFlag("alpha", true, "global");
    const sibling = path.join(tmpHome, ".argent", "tool-server.json");
    fs.writeFileSync(sibling, "{}");
    unsetFlag("alpha", "global");
    expect(fs.existsSync(getFlagsPath("global"))).toBe(false);
    expect(fs.existsSync(sibling)).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, ".argent"))).toBe(true);
  });

  it("never writes through a link planted at the temp file path", () => {
    const victim = path.join(tmpHome, "victim");
    fs.writeFileSync(victim, "untouched");
    const flagsPath = getFlagsPath("global");
    fs.mkdirSync(path.dirname(flagsPath), { recursive: true });
    fs.symlinkSync(victim, `${flagsPath}.${process.pid}.tmp`);
    setFlag("alpha", true, "global");
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    expect(readFlags("global")).toEqual({ alpha: true });
  });

  it("project + global live in separate files", () => {
    setFlag("alpha", true, "global");
    setFlag("alpha", false, "project");
    expect(readFlags("global")).toEqual({ alpha: true });
    expect(readFlags("project")).toEqual({ alpha: false });
  });

  it("recovers from malformed JSON by treating storage as empty", () => {
    const file = getFlagsPath("global");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "not json");
    expect(readFlags("global")).toEqual({});
    setFlag("alpha", true, "global");
    expect(readFlags("global")).toEqual({ alpha: true });
  });

  it("ignores non-boolean values in the stored flags object", () => {
    const file = getFlagsPath("global");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({ flags: { real: true, bogus: "yes", numeric: 1, nested: {} } })
    );
    expect(readFlags("global")).toEqual({ real: true });
  });

  it("treats missing .argent dir as empty without throwing", () => {
    expect(readFlags("global")).toEqual({});
    expect(readFlags("project")).toEqual({});
  });

  it("writes are atomic — no .tmp leftover in the .argent dir", () => {
    setFlag("alpha", true, "global");
    setFlag("beta", true, "global");
    const dir = path.join(tmpHome, ".argent");
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes(".tmp"));
    expect(leftovers).toEqual([]);
  });
});

describe("isFlagEnabled", () => {
  it("returns false for an unknown flag", () => {
    expect(isFlagEnabled("unknown")).toBe(false);
  });

  it("project value overrides global value (explicit false masks global true)", () => {
    setFlag("alpha", true, "global");
    setFlag("alpha", false, "project");
    expect(isFlagEnabled("alpha")).toBe(false);

    setFlag("beta", false, "global");
    setFlag("beta", true, "project");
    expect(isFlagEnabled("beta")).toBe(true);
  });

  it("falls through to global when project does not set it", () => {
    setFlag("alpha", true, "global");
    expect(isFlagEnabled("alpha")).toBe(true);
  });

  it("falls through to project-only when global is unset", () => {
    setFlag("alpha", true, "project");
    expect(isFlagEnabled("alpha")).toBe(true);
  });

  it("respects explicit cwd / homeDir options instead of process state", () => {
    setFlag("alpha", true, "global", { homeDir: tmpHome });
    expect(isFlagEnabled("alpha", { homeDir: tmpHome, cwd: tmpProject })).toBe(true);
  });
});

describe("prototype-named flags (Object.prototype keys)", () => {
  // Names like "toString"/"constructor"/"valueOf" also exist on
  // Object.prototype. A naive `name in obj` check would treat these as set
  // (returning a truthy prototype member) even when storage is empty — these
  // guard that hasOwn semantics are used throughout.
  const protoNames = ["toString", "constructor", "valueOf", "hasOwnProperty"];

  for (const name of protoNames) {
    it(`isFlagEnabled("${name}") is false (and a real boolean) when unset`, () => {
      const result = isFlagEnabled(name);
      expect(result).toBe(false);
      expect(typeof result).toBe("boolean");
    });

    it(`unsetFlag("${name}") on storage without it returns false and is a no-op`, () => {
      setFlag("real", true, "global");
      expect(unsetFlag(name, "global")).toBe(false);
      expect(readFlags("global")).toEqual({ real: true });
    });

    it(`set/unset round trip works for a flag literally named "${name}"`, () => {
      setFlag(name, true, "global");
      expect(readFlags("global")).toEqual({ [name]: true });
      expect(isFlagEnabled(name)).toBe(true);
      expect(unsetFlag(name, "global")).toBe(true);
      expect(isFlagEnabled(name)).toBe(false);
    });
  }
});

describe("FLAG_REGISTRY / getFlagDefinition", () => {
  it("getFlagDefinition returns the entry or undefined", () => {
    expect(getFlagDefinition("my-feature-flag", TEST_REGISTRY)?.description).toBe(
      "Primary test flag."
    );
    expect(getFlagDefinition("nope", TEST_REGISTRY)).toBeUndefined();
  });

  it("getFlagDefinition defaults to the shipped registry", () => {
    for (const flag of FLAG_REGISTRY) {
      expect(getFlagDefinition(flag.name)).toEqual(flag);
    }
  });

  it("every shipped registry entry has a non-empty name and description", () => {
    // Guards against a half-filled entry being added to the production registry.
    for (const def of FLAG_REGISTRY) {
      expect(def.name).toMatch(/^[a-zA-Z][a-zA-Z0-9._-]*$/);
      expect(def.description.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("opt-out (default-on) flags", () => {
  it("isFlagEnabled honors a caller-supplied default for an unset flag", () => {
    expect(isFlagEnabled("opt-out-flag")).toBe(false); // storage-only default is off
    expect(isFlagEnabled("opt-out-flag", { default: true })).toBe(true);
  });

  it("isFeatureEnabled reads an unset opt-out flag as ON via its declared default", () => {
    expect(isFeatureEnabled("opt-out-flag", {}, TEST_REGISTRY)).toBe(true);
    // an opt-in flag (no defaultEnabled) still reads off when unset
    expect(isFeatureEnabled("my-feature-flag", {}, TEST_REGISTRY)).toBe(false);
  });

  it("isFeatureEnabled reads an explicit false as OFF (the disable case)", () => {
    setFlag("opt-out-flag", false, "global");
    expect(isFeatureEnabled("opt-out-flag", {}, TEST_REGISTRY)).toBe(false);
  });

  it("isFeatureEnabled reads an explicit true as ON", () => {
    setFlag("opt-out-flag", true, "global");
    expect(isFeatureEnabled("opt-out-flag", {}, TEST_REGISTRY)).toBe(true);
  });

  it("project scope overrides the ON default for an opt-out flag", () => {
    setFlag("opt-out-flag", false, "project");
    expect(isFeatureEnabled("opt-out-flag", {}, TEST_REGISTRY)).toBe(false);
  });

  it("the shipped video-watermark flag is declared opt-out (on by default)", () => {
    expect(isFeatureEnabled("video-watermark")).toBe(true); // unset ⇒ on
  });

  it("the shipped ios-audio-always-inserted flag is on by default and off once disabled", () => {
    expect(getFlagDefinition("ios-audio-always-inserted")?.defaultEnabled).toBe(true);
    expect(isFeatureEnabled("ios-audio-always-inserted")).toBe(true); // unset ⇒ on
    setFlag("ios-audio-always-inserted", false, "global"); // what `argent disable` stores
    expect(isFeatureEnabled("ios-audio-always-inserted")).toBe(false);
  });

  it("the shipped macos-apps flag is declared opt-out (on by default)", () => {
    expect(isFeatureEnabled("macos-apps")).toBe(true); // unset ⇒ on
    setFlag("macos-apps", false, "global");
    expect(isFeatureEnabled("macos-apps")).toBe(false);
  });
});

describe("per-caller flags", () => {
  // One flag that follows the caller and one the tool-server owns.
  const CALLER_REGISTRY: readonly FlagDefinition[] = [
    {
      name: "caller-flag",
      description: "Follows the caller.",
      defaultEnabled: true,
      perCaller: true,
    },
    { name: "server-flag", description: "Owned by the tool-server." },
  ];

  it("decodes only the flags the registry marks perCaller", () => {
    expect(
      decodeClientFlags("caller-flag=0,server-flag=1,flag-from-a-newer-client=1", CALLER_REGISTRY)
    ).toEqual({ "caller-flag": false });
    expect(decodeClientFlags(" caller-flag=1 ", CALLER_REGISTRY)).toEqual({ "caller-flag": true });
    expect(decodeClientFlags("", CALLER_REGISTRY)).toEqual({});
  });

  it("the shipped registry lets a caller set video-watermark and nothing it owns", () => {
    expect(decodeClientFlags("video-watermark=0,argent-lens=1,macos-apps=0")).toEqual({
      "video-watermark": false,
    });
  });

  it.each([
    ["a value other than 0 or 1", "caller-flag=yes"],
    ["an entry without a name", "=1"],
    ["an entry without a value", "caller-flag"],
    ["a name argent enable would refuse", "Caller_Flag=1"],
    ["an empty entry", "caller-flag=1,,server-flag=0"],
  ])("throws on %s", (_label, header) => {
    expect(() => decodeClientFlags(header, CALLER_REGISTRY)).toThrow(
      /^must be comma-separated name=1 or name=0 entries, got "/
    );
  });

  it("round-trips the caller's stored values through the header", () => {
    setFlag("caller-flag", false, "global");
    const values = callerFlagValues({}, CALLER_REGISTRY);
    expect(values).toEqual({ "caller-flag": false });
    expect(decodeClientFlags(encodeClientFlags(values), CALLER_REGISTRY)).toEqual(values);
  });

  it("lets the caller's value win over the tool-server's files for a perCaller flag", () => {
    setFlag("caller-flag", true, "global");
    expect(
      isCallerFeatureEnabled("caller-flag", { "caller-flag": false }, {}, CALLER_REGISTRY)
    ).toBe(false);
    setFlag("caller-flag", false, "global");
    expect(
      isCallerFeatureEnabled("caller-flag", { "caller-flag": true }, {}, CALLER_REGISTRY)
    ).toBe(true);
  });

  it("falls back to the tool-server's files when the caller sent no value", () => {
    expect(isCallerFeatureEnabled("caller-flag", undefined, {}, CALLER_REGISTRY)).toBe(true);
    setFlag("caller-flag", false, "project");
    expect(isCallerFeatureEnabled("caller-flag", {}, {}, CALLER_REGISTRY)).toBe(false);
  });

  it("ignores a caller's value for a flag the tool-server owns", () => {
    expect(
      isCallerFeatureEnabled("server-flag", { "server-flag": true }, {}, CALLER_REGISTRY)
    ).toBe(false);
  });
});
