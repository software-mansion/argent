// Feature-flag storage for argent: booleans in `~/.argent/flags.json` (global) and
// `<project-root>/.argent/flags.json` (project), where a project entry shadows the
// global one. The `enable`/`disable`/`flags` commands live in `@argent/cli` and
// wrap the primitives below.
//
// FLAG_REGISTRY gates only which names `argent enable` accepts; reads load whatever
// booleans are stored, so dropping a registry entry never errors on a flags.json
// that still contains it.

import * as fs from "node:fs";
import * as path from "node:path";
import { argentHomeDir } from "./home.js";
import { writeFileAtomicSync } from "./write-file.js";

export type FlagScope = "global" | "project";

interface FlagsFile {
  flags?: Record<string, boolean>;
}

// `description` is shown by `argent flags` and in `enable`/`disable` --help.
export interface FlagDefinition {
  readonly name: string;
  readonly description: string;
  // Opt-OUT flag: on until explicitly disabled, so `argent disable <name>` persists
  // an explicit `false` instead of unsetting. Only `isFeatureEnabled` applies it.
  readonly defaultEnabled?: boolean;
  // Only `argent enable` / `argent disable` change it: the `set-flag` tool
  // refuses, so nothing an agent reads can talk it into the change.
  readonly cliOnly?: boolean;
  // The MCP server reads it, on the machine of the editor and once, when it
  // starts. A change applies after that server restarts, and with a linked
  // tool-server the `set-flag` tool refuses it: it would write the wrong machine.
  readonly readByClient?: boolean;
  // The flag follows the caller: an argent client sends its own value with every
  // call, and the tool-server applies it to that call alone, so a linked client's
  // choice holds on a remote tool-server without changing it for other callers.
  // A call without the value (an older client) falls back to the tool-server's
  // own files. Only `isCallerFeatureEnabled` applies it.
  readonly perCaller?: boolean;
}

// Adding an entry here is the only change needed for `argent enable <name>` to
// accept it and `argent flags` to document it.
export const FLAG_REGISTRY: readonly FlagDefinition[] = [
  {
    name: "disable-auto-screenshot",
    description: "Disable the automatic screenshot captured after interaction tools.",
    readByClient: true,
  },
  {
    name: "always-auto-screenshot",
    description:
      "Always attach an automatic screenshot in MCP responses after every interaction tool. By default, MCP captures a post-action screenshot adaptively when the screen needs visual inspection (unsettled, sparse/unlabeled/degraded tree, unchanged tree after an action, or visual-spatial gestures).",
    readByClient: true,
  },
  {
    name: "disable-auto-describe",
    description: "Disable the accessibility element tree appended after interaction tools.",
    readByClient: true,
  },
  {
    name: "argent-lens",
    description:
      "Argent Lens — the propose_variant / await_user_selection tools and the Electron preview window for staging UI design variants and letting a human pick among them. Off by default while the feature is in development.",
  },
  {
    name: "artifacts-list-endpoint",
    description: "Expose GET /artifacts for remote artifact inventory consumers.",
  },
  {
    name: "tool-server-event-log",
    description: "Write structured tool-server lifecycle events to a JSONL file.",
  },
  {
    name: "boot-sound",
    description:
      "Default boot-device's `sound` argument to true so Android emulators boot with audio " +
      "output instead of muted. Only the argument's default changes — an explicit " +
      "`sound: false` on a call still boots muted.",
  },
  {
    name: "microinteractions",
    description:
      "Amplify device actions with matching animations of the host window, so what happens on the guest is also visible on the desktop. Purely cosmetic, macOS only, and never affects whether the underlying action succeeds. Off by default.",
  },
  {
    name: "harmonyos",
    description:
      "HarmonyOS support: list, boot and drive HarmonyOS phones and DevEco Studio emulators over `hdc`. Off by default while the platform is experimental.",
  },
  {
    name: "forward-secrets",
    description:
      "Over `argent link` or ARGENT_TOOLS_URL, resolve each `{{secret:NAME}}` a call names on this machine and send the value with the call, so a remote tool-server can type a secret it does not hold. The linked tool-server then receives every secret of this machine that a call names, so link only one you trust with all of them. Values go only over https:// with the certificate checked, or to a loopback address. Off by default.",
    cliOnly: true,
  },
  {
    name: "ios-audio-always-inserted",
    description:
      "Insert the iOS audio hook (libArgentAudio.dylib) into every app an armed simulator launches, so " +
      "audio-input works without restart-app. Dormant until the app opens audio. " +
      "On by default; `argent disable ios-audio-always-inserted` inserts it only on the first audio tool call, " +
      "for apps launched after that call.",
    defaultEnabled: true,
  },
  {
    name: "video-watermark",
    description:
      "Overlay the argent corner watermark on recorded screen videos. On by default; turn it off with `argent disable video-watermark`. " +
      "Read on the machine that makes the call, so it also holds on a tool-server reached through `argent link`.",
    defaultEnabled: true,
    perCaller: true,
  },
  {
    name: "whats-new",
    description:
      "After an update, tell the agent the highlights of the new Argent version on its first tool call. " +
      "On by default; turn it off with `argent disable whats-new`.",
    defaultEnabled: true,
    readByClient: true,
  },
  {
    name: "macos-apps",
    description:
      "Control native Mac apps, including Mac Catalyst. " +
      "Adds the macos platform to list-devices and boot-device, and the file-panel and menu-bar tools. " +
      "On by default; turn it off with `argent disable macos-apps`.",
    defaultEnabled: true,
  },
];

export function getFlagDefinition(
  name: string,
  registry: readonly FlagDefinition[] = FLAG_REGISTRY
): FlagDefinition | undefined {
  return registry.find((def) => def.name === name);
}

// `.argent` is a marker itself so later runs from a subdir find the dir the first
// run created.
const PROJECT_MARKERS = [".argent", ".git", "package.json"];

export interface FlagsPathOptions {
  cwd?: string;
  homeDir?: string;
}

/**
 * Nearest ancestor of `startDir` (inclusive) carrying a {@link PROJECT_MARKERS} entry,
 * or `null` if the walk reaches the filesystem root. Unlike {@link resolveProjectRoot},
 * the "no project" case stays distinct, so callers can warn or fall back to a global
 * location instead of silently anchoring at `startDir`.
 */
export function findProjectRoot(startDir: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    for (const marker of PROJECT_MARKERS) {
      if (fs.existsSync(path.join(current, marker))) return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function resolveProjectRoot(startDir: string): string {
  return findProjectRoot(startDir) ?? path.resolve(startDir);
}

export function getFlagsPath(scope: FlagScope, options: FlagsPathOptions = {}): string {
  if (scope === "global") {
    return path.join(argentHomeDir({ homeDir: options.homeDir }), "flags.json");
  }
  const cwd = options.cwd ?? process.cwd();
  return path.join(resolveProjectRoot(cwd), ".argent", "flags.json");
}

function readFlagsFile(filePath: string): Record<string, boolean> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const flags = (parsed as FlagsFile).flags;
  if (!flags || typeof flags !== "object" || Array.isArray(flags)) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(flags)) {
    if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

function writeFlagsFile(filePath: string, flags: Record<string, boolean>): void {
  // Drop the file (and `.argent` once empty) so disable-after-enable leaves a clean
  // tree; sibling files like tool-server.json keep the dir alive when present.
  if (Object.keys(flags).length === 0) {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
    const parent = path.dirname(filePath);
    try {
      if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
        fs.rmdirSync(parent);
      }
    } catch {
      // non-fatal
    }
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Concurrent read-modify-write is last-writer-wins.
  writeFileAtomicSync(filePath, JSON.stringify({ flags } satisfies FlagsFile, null, 2) + "\n");
}

export function readFlags(
  scope: FlagScope,
  options: FlagsPathOptions = {}
): Record<string, boolean> {
  return readFlagsFile(getFlagsPath(scope, options));
}

export function setFlag(
  name: string,
  value: boolean,
  scope: FlagScope,
  options: FlagsPathOptions = {}
): void {
  const filePath = getFlagsPath(scope, options);
  const current = readFlagsFile(filePath);
  current[name] = value;
  writeFlagsFile(filePath, current);
}

// Returns true when an entry existed; the next scope (or the default) then applies.
export function unsetFlag(name: string, scope: FlagScope, options: FlagsPathOptions = {}): boolean {
  const filePath = getFlagsPath(scope, options);
  const current = readFlagsFile(filePath);
  // hasOwn, not `in`: `in` reports never-stored names like "toString" as present.
  if (!Object.hasOwn(current, name)) return false;
  delete current[name];
  writeFlagsFile(filePath, current);
  return true;
}

// Effective value: project overrides global, then the caller's `default` (false).
// Storage-only — for a flag's declared default use `isFeatureEnabled`.
export function isFlagEnabled(
  name: string,
  options: FlagsPathOptions & { default?: boolean } = {}
): boolean {
  // hasOwn, not `in`: prototype keys ("toString", …) would resolve to a truthy
  // Object.prototype member for a flag that was never set.
  const projectFlags = readFlags("project", options);
  if (Object.hasOwn(projectFlags, name)) return projectFlags[name]!;
  const globalFlags = readFlags("global", options);
  if (Object.hasOwn(globalFlags, name)) return globalFlags[name]!;
  return options.default ?? false;
}

// Registry-aware read: an unset flag resolves to its declared `defaultEnabled`.
// Runtime features should use this; `isFlagEnabled` is the storage primitive.
export function isFeatureEnabled(
  name: string,
  options: FlagsPathOptions = {},
  registry: readonly FlagDefinition[] = FLAG_REGISTRY
): boolean {
  return isFlagEnabled(name, {
    ...options,
    default: getFlagDefinition(name, registry)?.defaultEnabled ?? false,
  });
}

/** The caller's effective value of every `perCaller` flag, to send with a call. */
export function callerFlagValues(
  options: FlagsPathOptions = {},
  registry: readonly FlagDefinition[] = FLAG_REGISTRY
): Record<string, boolean> {
  const values: Record<string, boolean> = {};
  for (const def of registry) {
    if (def.perCaller) values[def.name] = isFeatureEnabled(def.name, options, registry);
  }
  return values;
}

/** The wire form of the client flags header: `name=1,name=0`. */
export function encodeClientFlags(values: Readonly<Record<string, boolean>>): string {
  return Object.entries(values)
    .map(([name, value]) => `${name}=${value ? 1 : 0}`)
    .join(",");
}

/**
 * Reads the client flags header, keeping only the flags this registry marks
 * `perCaller`: a newer client may send a flag this tool-server does not know,
 * and a client must never set a flag the tool-server owns. Throws with the
 * reason, phrased to follow "The <header> header", when the header is malformed.
 */
export function decodeClientFlags(
  header: string,
  registry: readonly FlagDefinition[] = FLAG_REGISTRY
): Record<string, boolean> {
  const values: Record<string, boolean> = {};
  if (header.trim() === "") return values;
  for (const entry of header.split(",")) {
    const match = /^\s*([^=\s]+)=([01])\s*$/.exec(entry);
    if (!match) {
      throw new Error(`must be comma-separated name=1 or name=0 entries, got "${entry.trim()}"`);
    }
    if (getFlagDefinition(match[1]!, registry)?.perCaller) values[match[1]!] = match[2] === "1";
  }
  return values;
}

/**
 * `isFeatureEnabled` for a flag that follows the caller: the value the caller
 * sent with the call wins, and the tool-server's own files decide otherwise.
 */
export function isCallerFeatureEnabled(
  name: string,
  clientFlags: Readonly<Record<string, boolean>> | undefined,
  options: FlagsPathOptions = {},
  registry: readonly FlagDefinition[] = FLAG_REGISTRY
): boolean {
  if (
    clientFlags &&
    Object.hasOwn(clientFlags, name) &&
    getFlagDefinition(name, registry)?.perCaller
  ) {
    return clientFlags[name]!;
  }
  return isFeatureEnabled(name, options, registry);
}
