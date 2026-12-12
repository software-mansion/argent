import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { configFilePath } from "../src/paths.js";
import { readConfigObject, getAtPath, setAtPath, deleteAtPath } from "../src/config.js";
import {
  getConfigValue,
  getConfigValueByKey,
  getConfigValueAtScope,
  setConfigValue,
  unsetConfigValue,
  listConfig,
  coerceCliValue,
  getAdditionalIosDeviceSets,
  getAndroidSdkRoot,
  getAndroidAdbServerPort,
  getE2eBaselinesDirectory,
  isAutoUpdateEnabled,
  clearRememberedAgent,
  getRememberedAgent,
  UnknownConfigKeyError,
  ConfigScopeError,
  ConfigValidationError,
  ConfigManagedElsewhereError,
} from "../src/config-access.js";
import {
  CONFIG_SCHEMA,
  describeExpectedValue,
  getConfigDefinition,
  MIN_SCRIPT_HEAP_LIMIT_MB,
  MIN_SCRIPT_TIMEOUT_MS,
  type ConfigDefinition,
} from "../src/config-schema.js";

// Sandbox both scopes: `homeDir` for global (~/.argent), `cwd` for the project
// root (a tmp dir seeded with a `.git` marker so resolveProjectRoot stops there).
let homeDir: string;
let projectDir: string;

beforeEach(() => {
  homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-home-")));
  projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-project-")));
  fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(homeDir, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

const opts = () => ({ homeDir, cwd: projectDir });

describe("dotted-path helpers", () => {
  it("gets, sets, and deletes nested leaves", () => {
    const obj: Record<string, unknown> = {};
    setAtPath(obj, "ios.deviceSet", "/tmp/set");
    expect(obj).toEqual({ ios: { deviceSet: "/tmp/set" } });
    expect(getAtPath(obj, "ios.deviceSet")).toBe("/tmp/set");
    expect(deleteAtPath(obj, "ios.deviceSet")).toBe(true);
    // The emptied parent goes with it, so unset restores the prior document.
    expect(obj).toEqual({});
    expect(deleteAtPath(obj, "ios.deviceSet")).toBe(false);
  });

  it("refuses prototype-polluting segments", () => {
    const obj: Record<string, unknown> = {};
    expect(() => setAtPath(obj, "__proto__.polluted", true)).toThrow(/forbidden/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("getConfigValue — scope merge (lens.agent = prioritize-local)", () => {
  it("returns null-equivalent (undefined) when neither scope is set", () => {
    expect(getConfigValueByKey("lens.agent", opts())).toBeUndefined();
  });

  it("reads the global value when only global is set", () => {
    setConfigValue("lens.agent", "claude", "global", opts());
    expect(getConfigValueByKey("lens.agent", opts())).toBe("claude");
  });

  it("project overrides global under prioritize-local", () => {
    setConfigValue("lens.agent", "claude", "global", opts());
    setConfigValue("lens.agent", "codex", "project", opts());
    expect(getConfigValueByKey("lens.agent", opts())).toBe("codex");
    // Each scope's file holds only its own value.
    expect(readConfigObject("global", opts())).toEqual({ lens: { agent: "claude" } });
    expect(readConfigObject("project", opts())).toEqual({ lens: { agent: "codex" } });
  });

  it("writes project config under <project-root>/.argent/config.json", () => {
    setConfigValue("lens.agent", "codex", "project", opts());
    expect(fs.existsSync(configFilePath("project", opts()))).toBe(true);
    expect(configFilePath("project", opts())).toBe(path.join(projectDir, ".argent", "config.json"));
  });
});

describe("recordings.directory — schema entry", () => {
  it("is unset by default (the client then uses its built-in .argent/recordings)", () => {
    expect(getConfigValueByKey("recordings.directory", opts())).toBeUndefined();
  });

  it("accepts a path at either scope and trims it", () => {
    expect(setConfigValue("recordings.directory", "  ~/Movies/argent  ", "global", opts())).toBe(
      "~/Movies/argent"
    );
    expect(setConfigValue("recordings.directory", "clips", "project", opts())).toBe("clips");
  });

  it("project scope wins over global (prioritize-local)", () => {
    setConfigValue("recordings.directory", "/global/recordings", "global", opts());
    setConfigValue("recordings.directory", "/project/recordings", "project", opts());
    expect(getConfigValueByKey("recordings.directory", opts())).toBe("/project/recordings");
    unsetConfigValue("recordings.directory", "project", opts());
    expect(getConfigValueByKey("recordings.directory", opts())).toBe("/global/recordings");
  });

  it("rejects a non-string value", () => {
    expect(() => setConfigValue("recordings.directory", 42, "global", opts())).toThrow(
      ConfigValidationError
    );
  });
});

describe("setConfigValue — validation", () => {
  it("rejects an unknown key", () => {
    expect(() => setConfigValue("nope.nope", "x", "global", opts())).toThrow(UnknownConfigKeyError);
  });

  it("rejects a project write for a global-only value via ConfigScopeError", () => {
    // A settable, global-only definition supplied through the registry param,
    // so this checks the scope rule alone: a shipped global-only key — today
    // `scripts.maxTimeoutMs` and `scripts.heapLimitMb`, covered further down —
    // brings its own value parsing along, and would decide the case here on
    // whichever rule refused first.
    const registry: ConfigDefinition[] = [
      {
        key: "test.onlyGlobal",
        description: "test",
        scopes: ["global"],
        parse: (r) => (typeof r === "boolean" ? r : undefined),
        merge: "prioritize-restrictive",
      },
    ];
    expect(() => setConfigValue("test.onlyGlobal", true, "project", opts(), registry)).toThrow(
      ConfigScopeError
    );
    // Global scope is accepted.
    expect(() => setConfigValue("test.onlyGlobal", true, "global", opts(), registry)).not.toThrow();
  });

  it("refuses to set a manageCommand-delegated key (telemetry)", () => {
    expect(() => setConfigValue("telemetry.enabled", false, "global", opts())).toThrow(
      ConfigManagedElsewhereError
    );
    expect(() => unsetConfigValue("telemetry.enabled", "global", opts())).toThrow(
      ConfigManagedElsewhereError
    );
  });

  it("rejects an invalid value shape", () => {
    // lens.agent expects a non-blank string.
    expect(() => setConfigValue("lens.agent", 42, "global", opts())).toThrow(ConfigValidationError);
    expect(() => setConfigValue("lens.agent", "   ", "global", opts())).toThrow(
      ConfigValidationError
    );
  });
});

describe("unsetConfigValue", () => {
  it("removes a stored value and reports whether anything was removed", () => {
    setConfigValue("lens.agent", "claude", "global", opts());
    expect(unsetConfigValue("lens.agent", "global", opts())).toBe(true);
    expect(getConfigValueByKey("lens.agent", opts())).toBeUndefined();
    expect(unsetConfigValue("lens.agent", "global", opts())).toBe(false);
  });

  it("a no-op unset never materializes the scope's config file", () => {
    const projectConfig = configFilePath("project", opts());
    expect(fs.existsSync(projectConfig)).toBe(false);
    // Nothing is stored at the project scope, so this removes nothing…
    expect(unsetConfigValue("lens.agent", "project", opts())).toBe(false);
    // …and must not create <project-root>/.argent/config.json to prove it.
    expect(fs.existsSync(projectConfig)).toBe(false);
  });
});

describe("clearRememberedAgent", () => {
  it("clears a project-scope agent that shadows the global one", () => {
    setConfigValue("lens.agent", "claude", "global", opts());
    setConfigValue("lens.agent", "codex", "project", opts());
    expect(clearRememberedAgent(opts())).toEqual(["global", "project"]);
    expect(getRememberedAgent(opts())).toBeNull();
  });

  it("reports only the scopes it changed", () => {
    setConfigValue("lens.agent", "codex", "project", opts());
    expect(clearRememberedAgent(opts())).toEqual(["project"]);
    expect(clearRememberedAgent(opts())).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "clears the global agent and names the project file it cannot write",
    () => {
      setConfigValue("lens.agent", "claude", "global", opts());
      setConfigValue("lens.agent", "codex", "project", opts());
      const projectArgentDir = path.join(projectDir, ".argent");
      fs.chmodSync(projectArgentDir, 0o555);
      try {
        expect(() => clearRememberedAgent(opts())).toThrow(
          new RegExp(`^Could not write ${configFilePath("project", opts())}: EACCES[^\\n]*$`)
        );
      } finally {
        fs.chmodSync(projectArgentDir, 0o755);
      }
      expect(getConfigValueAtScope("lens.agent", "global", opts())).toBeUndefined();
    }
  );
});

describe("setConfigValue — return value", () => {
  it("returns the normalized (stored) value, not the raw input", () => {
    // asString trims, so the stored/returned value is the trimmed form.
    expect(setConfigValue("lens.agent", "  codex  ", "global", opts())).toBe("codex");
    expect(getConfigValueByKey("lens.agent", opts())).toBe("codex");
  });
});

describe("autoUpdate.enabled", () => {
  it("defaults on and accepts a machine-wide opt-out", () => {
    expect(getConfigValueByKey("autoUpdate.enabled", opts())).toBe(true);
    setConfigValue("autoUpdate.enabled", false, "global", opts());
    expect(getConfigValueByKey("autoUpdate.enabled", opts())).toBe(false);
    expect(() => setConfigValue("autoUpdate.enabled", true, "project", opts())).toThrow(
      ConfigScopeError
    );
  });

  it.each([
    { userHome: undefined, movedHome: undefined, enabled: true },
    { userHome: false, movedHome: undefined, enabled: false },
    { userHome: false, movedHome: true, enabled: false },
    { userHome: undefined, movedHome: false, enabled: false },
    { userHome: true, movedHome: false, enabled: false },
    { userHome: false, movedHome: false, enabled: false },
  ])(
    "under ARGENT_HOME_DIR, reads and gates the same (~/.argent $userHome, moved home $movedHome)",
    ({ userHome, movedHome, enabled }) => {
      vi.stubEnv("HOME", homeDir);
      vi.stubEnv("USERPROFILE", homeDir);
      vi.stubEnv("ARGENT_HOME_DIR", path.join(homeDir, "moved-home"));
      try {
        if (userHome !== undefined) {
          setConfigValue("autoUpdate.enabled", userHome, "global", { homeDir });
        }
        if (movedHome !== undefined) setConfigValue("autoUpdate.enabled", movedHome, "global");
        const cwd = { cwd: projectDir };
        expect(isAutoUpdateEnabled()).toBe(enabled);
        expect(getConfigValueByKey("autoUpdate.enabled", cwd)).toBe(enabled);
        const entry = listConfig(cwd).find((e) => e.key === "autoUpdate.enabled")!;
        expect(entry.effective).toBe(enabled);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it("ignores ~/.argent under ARGENT_HOME_DIR for keys without userHomeOptOut", () => {
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("USERPROFILE", homeDir);
    vi.stubEnv("ARGENT_HOME_DIR", path.join(homeDir, "moved-home"));
    try {
      setConfigValue("lens.agent", "claude", "global", { homeDir });
      expect(getConfigValueByKey("lens.agent", { cwd: projectDir })).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("listConfig", () => {
  it("reports every schema entry with per-scope and effective values", () => {
    setConfigValue("lens.agent", "claude", "global", opts());
    setConfigValue("lens.agent", "codex", "project", opts());
    const entries = listConfig(opts());
    const lens = entries.find((e) => e.key === "lens.agent")!;
    expect(lens.global).toBe("claude");
    expect(lens.project).toBe("codex");
    expect(lens.effective).toBe("codex");
    const telemetry = entries.find((e) => e.key === "telemetry.enabled")!;
    expect(telemetry.manageCommand).toBe("argent telemetry");
    expect(telemetry.scopes).toEqual(["project", "global"]);
  });

  it("lists a home-rooted project's values once, as global", () => {
    setConfigValue("lens.agent", "codex", "global", opts());
    const cwd = path.join(homeDir, "Downloads");
    fs.mkdirSync(cwd);
    const lens = listConfig({ homeDir, cwd }).find((e) => e.key === "lens.agent")!;
    expect(lens.global).toBe("codex");
    expect(lens.project).toBeUndefined();
    expect(lens.effective).toBe("codex");
  });
});

describe("telemetry.enabled — opt-out default", () => {
  it("reads as true (the opt-out default) when nothing is stored", () => {
    expect(getConfigValueByKey("telemetry.enabled", opts())).toBe(true);
    const entry = listConfig(opts()).find((e) => e.key === "telemetry.enabled")!;
    expect(entry.effective).toBe(true);
    expect(entry.global).toBeUndefined();
  });

  it("reflects a persisted opt-out from the global config file", () => {
    // Written by hand — `setConfigValue` refuses manageCommand-delegated keys,
    // matching how `argent telemetry disable` owns this write in production.
    fs.mkdirSync(path.join(homeDir, ".argent"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".argent", "config.json"),
      JSON.stringify({ telemetry: { enabled: false } })
    );
    expect(getConfigValueByKey("telemetry.enabled", opts())).toBe(false);
  });

  it("reflects a ~/.argent opt-out when ARGENT_HOME_DIR moves the home", () => {
    fs.mkdirSync(path.join(homeDir, ".argent"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".argent", "config.json"),
      JSON.stringify({ telemetry: { enabled: false } })
    );
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("USERPROFILE", homeDir);
    vi.stubEnv("ARGENT_HOME_DIR", path.join(homeDir, "moved-home"));
    try {
      expect(getConfigValueByKey("telemetry.enabled", { cwd: projectDir })).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("coerceCliValue", () => {
  it("parses JSON scalars and arrays, falling back to a bare string", () => {
    expect(coerceCliValue("true")).toBe(true);
    expect(coerceCliValue("42")).toBe(42);
    expect(coerceCliValue('["a","b"]')).toEqual(["a", "b"]);
    expect(coerceCliValue("/tmp/device-set")).toBe("/tmp/device-set");
    expect(coerceCliValue("claude")).toBe("claude");
  });
});

describe("android.sdkRoot — project wins, ~ expands", () => {
  it("reads as null when unset and rejects a relative path", () => {
    expect(getAndroidSdkRoot(opts())).toBeNull();
    for (const relative of ["sdk", "~sdk", "./sdk"]) {
      expect(() => setConfigValue("android.sdkRoot", relative, "global", opts())).toThrow(
        ConfigValidationError
      );
    }
  });

  it("returns the project value over the global one, with ~ expanded to home", () => {
    setConfigValue("android.sdkRoot", "/opt/global-sdk", "global", opts());
    expect(getAndroidSdkRoot(opts())).toBe(path.resolve("/opt/global-sdk"));
    setConfigValue("android.sdkRoot", "~/Android/Sdk", "project", opts());
    expect(getAndroidSdkRoot(opts())).toBe(path.join(homeDir, "Android/Sdk"));
  });
});

describe("android.adbServerPort — project wins, a TCP port only", () => {
  it("reads as null when unset and rejects anything but a port", () => {
    expect(getAndroidAdbServerPort(opts())).toBeNull();
    for (const bad of [0, 65536, 5037.5, "5038", -1]) {
      expect(() => setConfigValue("android.adbServerPort", bad, "global", opts())).toThrow(
        ConfigValidationError
      );
    }
  });

  it("returns the project value over the global one", () => {
    setConfigValue("android.adbServerPort", 5038, "global", opts());
    expect(getAndroidAdbServerPort(opts())).toBe(5038);
    setConfigValue("android.adbServerPort", 6000, "project", opts());
    expect(getAndroidAdbServerPort(opts())).toBe(6000);
  });
});

describe("e2e.baselinesDirectory, a directory inside the Git repository of the project", () => {
  const writeProjectConfig = (projectRoot: string, value: string) => {
    fs.mkdirSync(path.join(projectRoot, ".argent"), { recursive: true });
    fs.writeFileSync(
      path.join(projectRoot, ".argent", "config.json"),
      JSON.stringify({ e2e: { baselinesDirectory: value } })
    );
  };

  it("accepts a relative path only", () => {
    expect(getE2eBaselinesDirectory(projectDir)).toBeNull();
    for (const bad of ["/abs/shots", "~/shots", "C:\\shots"]) {
      expect(() => setConfigValue("e2e.baselinesDirectory", bad, "project", opts())).toThrow(
        ConfigValidationError
      );
    }
    setConfigValue("e2e.baselinesDirectory", "testing/baselines", "project", opts());
    expect(getE2eBaselinesDirectory(projectDir)).toBe(
      path.join(projectDir, "testing", "baselines")
    );
  });

  it("reaches a submodule beside an app in a subdirectory of the repository", () => {
    const app = path.join(projectDir, "app");
    writeProjectConfig(app, "../testing/baselines");
    expect(getE2eBaselinesDirectory(app)).toBe(path.join(projectDir, "testing", "baselines"));
  });

  it("refuses a directory whose real path is outside the repository", () => {
    writeProjectConfig(projectDir, "../outside");
    expect(() => getE2eBaselinesDirectory(projectDir)).toThrow(/outside/);
    writeProjectConfig(projectDir, "..shots");
    expect(getE2eBaselinesDirectory(projectDir)).toBe(path.join(projectDir, "..shots"));
    fs.symlinkSync(homeDir, path.join(projectDir, "link"));
    writeProjectConfig(projectDir, "link/shots");
    expect(() => getE2eBaselinesDirectory(projectDir)).toThrow(/outside/);
  });
});

describe("ios.additionalDeviceSets — additive union across scopes", () => {
  it("reads as an empty list when neither scope is set", () => {
    expect(getAdditionalIosDeviceSets(opts())).toEqual([]);
    expect(getConfigValueByKey("ios.additionalDeviceSets", opts())).toBeUndefined();
  });

  it("unions the scopes additively: global baseline first, project extras after, deduped", () => {
    setConfigValue("ios.additionalDeviceSets", ["/tmp/sets/a", "/tmp/sets/b"], "global", opts());
    setConfigValue("ios.additionalDeviceSets", ["/tmp/sets/b", "/tmp/sets/c"], "project", opts());
    expect(getConfigValueByKey("ios.additionalDeviceSets", opts())).toEqual([
      "/tmp/sets/a",
      "/tmp/sets/b",
      "/tmp/sets/c",
    ]);
    // Each scope's file holds only its own entries — the union is read-time.
    expect(readConfigObject("global", opts())).toEqual({
      ios: { additionalDeviceSets: ["/tmp/sets/a", "/tmp/sets/b"] },
    });
    expect(readConfigObject("project", opts())).toEqual({
      ios: { additionalDeviceSets: ["/tmp/sets/b", "/tmp/sets/c"] },
    });
  });

  it("rejects a non-array value; normalizes entries (trims, drops blanks/non-strings)", () => {
    expect(() =>
      setConfigValue("ios.additionalDeviceSets", "/tmp/sets/a", "global", opts())
    ).toThrow(ConfigValidationError);
    expect(
      setConfigValue("ios.additionalDeviceSets", ["  /tmp/sets/a ", "", 42], "global", opts())
    ).toEqual(["/tmp/sets/a"]);
  });

  it("getAdditionalIosDeviceSets expands ~ and resolves relative entries per scope", () => {
    setConfigValue("ios.additionalDeviceSets", ["~/DeviceSets/ci", "shared"], "global", opts());
    setConfigValue("ios.additionalDeviceSets", ["device-sets/e2e", "/abs/set"], "project", opts());
    expect(getAdditionalIosDeviceSets(opts())).toEqual([
      path.join(homeDir, "DeviceSets/ci"),
      // Relative global entries resolve against home…
      path.join(homeDir, "shared"),
      // …while relative project entries resolve against the project root.
      path.join(projectDir, "device-sets/e2e"),
      path.resolve("/abs/set"),
    ]);
  });

  it("adds Radon IDE's device set when it exists, without duplicating a configured entry", () => {
    const radonSet = path.join(homeDir, "Library/Caches/com.swmansion.radon-ide/Devices/iOS");
    fs.mkdirSync(radonSet, { recursive: true });
    expect(getAdditionalIosDeviceSets(opts())).toEqual([radonSet]);
    setConfigValue("ios.additionalDeviceSets", ["/abs/set", radonSet], "global", opts());
    expect(getAdditionalIosDeviceSets(opts())).toEqual([path.resolve("/abs/set"), radonSet]);
    // The config value itself stays exactly what the user set.
    expect(getConfigValueByKey("ios.additionalDeviceSets", opts())).toEqual(["/abs/set", radonSet]);
  });

  it("drops duplicates that only converge after normalization", () => {
    setConfigValue("ios.additionalDeviceSets", ["~/DeviceSets/ci"], "global", opts());
    setConfigValue(
      "ios.additionalDeviceSets",
      [path.join(homeDir, "DeviceSets", "ci")],
      "project",
      opts()
    );
    expect(getAdditionalIosDeviceSets(opts())).toEqual([path.join(homeDir, "DeviceSets/ci")]);
  });

  it("strips trailing separators so slash-suffixed spellings dedup too", () => {
    setConfigValue("ios.additionalDeviceSets", ["~/DeviceSets/ci/"], "global", opts());
    setConfigValue(
      "ios.additionalDeviceSets",
      [path.join(homeDir, "DeviceSets", "ci"), "~"],
      "project",
      opts()
    );
    expect(getAdditionalIosDeviceSets(opts())).toEqual([
      path.join(homeDir, "DeviceSets/ci"),
      // Bare `~` resolves to home without a trailing separator either.
      homeDir,
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "resolves a home-rooted project's relative entries once when HOME is a symlink",
    () => {
      const linkedHome = path.join(projectDir, "home");
      fs.symlinkSync(homeDir, linkedHome);
      setConfigValue("ios.additionalDeviceSets", ["sets"], "global", { homeDir: linkedHome });
      // Physical, like process.cwd().
      const cwd = path.join(homeDir, "Downloads");
      fs.mkdirSync(cwd);
      expect(getAdditionalIosDeviceSets({ homeDir: linkedHome, cwd })).toEqual([
        path.join(linkedHome, "sets"),
      ]);
    }
  );
});

describe("getConfigValue — direct definition + custom-typed default", () => {
  it("applies the schema default when no scope contributes a value", () => {
    const def: ConfigDefinition<string> = {
      key: "demo.value",
      description: "demo",
      scopes: ["project", "global"],
      parse: (r) => (typeof r === "string" && r.trim() ? r.trim() : undefined),
      merge: "prioritize-local",
      default: "fallback",
    };
    expect(getConfigValue(def, opts())).toBe("fallback");
  });
});

describe("every schema entry can describe itself", () => {
  it("says what value it expects", () => {
    for (const def of CONFIG_SCHEMA) {
      expect(describeExpectedValue(def), `key: ${def.key}`).toBeTruthy();
    }
  });

  it("offers an example for every key a user may set", () => {
    for (const def of CONFIG_SCHEMA) {
      if (def.manageCommand) continue;
      expect(def.example, `key: ${def.key}`).toBeTruthy();
    }
  });

  it("offers examples that are actually accepted", () => {
    // An example that its own validator rejects would hand the user a command
    // reproducing the error it exists to fix.
    for (const def of CONFIG_SCHEMA) {
      if (!def.example) continue;
      expect(def.parse(coerceCliValue(def.example)), `key: ${def.key}`).not.toBeUndefined();
    }
  });
});

describe("deleteAtPath prunes only what it emptied", () => {
  it("removes a container the delete emptied", () => {
    const obj: Record<string, unknown> = { ios: { additionalDeviceSets: ["/a"] } };
    expect(deleteAtPath(obj, "ios.additionalDeviceSets")).toBe(true);
    expect(obj).toEqual({});
  });

  it("stops at the first ancestor that still holds something", () => {
    const obj: Record<string, unknown> = { ios: { deviceSet: "x", additionalDeviceSets: ["/a"] } };
    expect(deleteAtPath(obj, "ios.additionalDeviceSets")).toBe(true);
    expect(obj).toEqual({ ios: { deviceSet: "x" } });
  });

  it("unwinds a chain deeper than one level", () => {
    const obj: Record<string, unknown> = { a: { b: { c: { d: 1 } } } };
    expect(deleteAtPath(obj, "a.b.c.d")).toBe(true);
    expect(obj).toEqual({});
  });

  it("keeps a sibling group intact while unwinding", () => {
    const obj: Record<string, unknown> = { a: { b: { c: 1 } }, keep: { x: 1 } };
    expect(deleteAtPath(obj, "a.b.c")).toBe(true);
    expect(obj).toEqual({ keep: { x: 1 } });
  });

  it("leaves an empty array sibling alone", () => {
    const obj: Record<string, unknown> = { a: { list: [], gone: 1 } };
    expect(deleteAtPath(obj, "a.gone")).toBe(true);
    expect(obj).toEqual({ a: { list: [] } });
  });

  it("empties the root object rather than removing it", () => {
    const obj: Record<string, unknown> = { lens: { agent: "claude" } };
    expect(deleteAtPath(obj, "lens.agent")).toBe(true);
    expect(obj).toEqual({});
  });

  it("changes nothing when the path does not resolve", () => {
    const obj: Record<string, unknown> = { ios: { deviceSet: "x" } };
    expect(deleteAtPath(obj, "ios.missing")).toBe(false);
    expect(deleteAtPath(obj, "nope.missing")).toBe(false);
    expect(obj).toEqual({ ios: { deviceSet: "x" } });
  });
});

describe("flow script host bounds", () => {
  it("refuses a heap limit too small for a Node process to start", () => {
    expect(() => setConfigValue("scripts.heapLimitMb", 2, "global", opts())).toThrow(
      ConfigValidationError
    );
    expect(() => setConfigValue("scripts.heapLimitMb", 16, "global", opts())).toThrow(
      ConfigValidationError
    );
    expect(setConfigValue("scripts.heapLimitMb", MIN_SCRIPT_HEAP_LIMIT_MB, "global", opts())).toBe(
      MIN_SCRIPT_HEAP_LIMIT_MB
    );
  });

  it("refuses a ceiling the step spends on starting its own process", () => {
    expect(() => setConfigValue("scripts.maxTimeoutMs", 30, "global", opts())).toThrow(
      ConfigValidationError
    );
    expect(() => setConfigValue("scripts.maxTimeoutMs", 99, "global", opts())).toThrow(
      ConfigValidationError
    );
    expect(setConfigValue("scripts.maxTimeoutMs", MIN_SCRIPT_TIMEOUT_MS, "global", opts())).toBe(
      MIN_SCRIPT_TIMEOUT_MS
    );
  });

  it.each([
    ["scripts.heapLimitMb", MIN_SCRIPT_HEAP_LIMIT_MB],
    ["scripts.maxTimeoutMs", MIN_SCRIPT_TIMEOUT_MS],
  ])("says what %s wants when it refuses one", (key, min) => {
    const def = getConfigDefinition(key)!;
    expect(describeExpectedValue(def)).toContain(`at least ${min}`);
  });

  it.each(["scripts.maxTimeoutMs", "scripts.heapLimitMb"])(
    "keeps %s out of project scope, so repository content cannot raise its own ceiling",
    (key) => {
      const def = getConfigDefinition(key)!;
      expect(def.scopes).toEqual(["global"]);
      expect(() => setConfigValue(key, 60_000, "project", opts())).toThrow();
    }
  );
});
