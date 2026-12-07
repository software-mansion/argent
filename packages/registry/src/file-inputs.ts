/**
 * File-input wire contract — the INPUT-side counterpart of {@link ArtifactHandle}.
 *
 * Artifacts move files the tool-server *produced* out to the client; this
 * module's types move files the client *owns* (saved screenshots, flow YAMLs)
 * in. A tool declares its caller-supplied paths in
 * {@link ToolDefinition.fileInputs}; the declaration is surfaced through
 * `GET /tools`, so the client knows — without tool-specific logic — which args
 * name files on *its* filesystem.
 *
 * The client replaces each declared arg with a {@link FileInputWire} carrying
 * the path, its stat, and (only when routed to a remote tool-server) the
 * base64 content. The tool-server resolves it back to a server-readable path
 * *before* zod validation: materialized from the inlined content whenever the
 * client sent it (a linked client), otherwise used in place when the path on
 * its own disk matches the recorded stat (an unlinked client ⇒ zero copies,
 * mirroring the artifact gate). Tools therefore always execute against a plain
 * local path.
 *
 * {@link ClientFileDirective} is the reverse: a tool whose output belongs in
 * the *client's* project (e.g. a recorded flow YAML) returns the content plus
 * the client-side destination path, and the client writes it.
 */

import type { OnDiskSpelling } from "./flow-file-refs";

/** Discriminant key identifying a client-file wrapper inside tool args. */
export const FILE_INPUT_MARKER = "__argentFileInput" as const;

/** What the client sends in place of a declared file-path arg. */
export interface FileInputWire {
  [FILE_INPUT_MARKER]: true;
  /**
   * Absolute path on the CLIENT machine. Also probed on the tool-server's own
   * filesystem — a hit (existence for directories, size/mtime match for files)
   * means client and server are co-located (or share a checkout) and the path
   * is used in place with no copy, unless the wrapper carries `content`.
   */
  path: string;
  /** stat of `path` on the client, for the server-side co-location probe. */
  size?: number;
  mtimeMs?: number;
  /**
   * Base64 file bytes, inlined only when the client is routed to an external
   * tool-server (`argent link` / ARGENT_TOOLS_URL), so unlinked local calls
   * never pay the encoding cost. When present, the server uses these bytes
   * even if a host file at `path` matches the stat.
   */
  content?: string;
  /**
   * The client had readable content but deliberately did not inline it, so the
   * server can explain *why* an absent-on-host file has no bytes instead of
   * guessing ("size-limit" = over the client's inline-content cap).
   */
  contentOmitted?: "size-limit";
  /**
   * Upload ID returned by `POST /upload`. Set together with
   * {@link contentHash} for remote `kind: "tar-upload"` inputs — the client
   * tars the file or directory and streams it ahead of the call, avoiding the
   * base64-in-JSON body limit. Absent for co-located sessions (the server
   * reads the path in place).
   */
  uploadId?: string;
  /**
   * SHA-256 hex digest of the streamed tarball bytes. Required whenever
   * {@link uploadId} is set; the server recomputes the digest while receiving
   * `POST /upload` and rejects a mismatch before extraction.
   */
  contentHash?: string;
  /**
   * The client's real path of `path`, sent with `members` (a `collect` spec
   * routed to a remote tool-server): the runner anchors the flow's `run:`
   * targets beside it, as a co-located run anchors them beside its realpath.
   */
  canonical?: string;
  /** How `path`'s basename is spelled in its directory on the client, sent with {@link canonical}. */
  spelling?: OnDiskSpelling;
  /**
   * For an e2e test sent with {@link canonical}: the client directory that
   * holds the baselines of a run of it (`baselineDirFor`). Absent from an
   * older client, whose baselines are beside {@link canonical}.
   */
  baselineDir?: string;
  /**
   * The project files the file at `path` makes the tool-server read, collected
   * by the client for a `collect` spec, and sent only when the call is routed
   * to a remote tool-server. Absent from an older client, and from every call
   * without a link.
   */
  members?: FileInputMember[];
}

/**
 * One project file sent with a `collect` wire: its bytes travel like a
 * file input's (inline `content`, or `uploadId` + `contentHash` through
 * `POST /upload`), or `state` says why it carries none.
 */
export interface FileInputMember extends Omit<FileInputWire, typeof FILE_INPUT_MARKER | "members"> {
  role: "flow" | "baseline" | "tool";
  /**
   * How the tool-server looks the member up. For `flow`: the directory of the
   * file that names the target, a NUL, and the target as written, which is
   * exactly the pair the runner resolves; for the flow of a nested
   * `tool: flow-execute` step, each directory of its `paths`
   * (`NestedFlowTarget`) the client looked in, a NUL and `<name>.yaml`. For
   * `baseline`: the absolute client path
   * `<dir>/__baselines__/<key>/<name>.png`. For `tool`: a file argument
   * of a `tool:` step ({@link isClientFileArgument}), as the step spells it.
   * One path is sent once: a `tool` member also serves as the baseline at
   * that path.
   */
  key: string;
  /**
   * No bytes: `missing` = nothing at `canonical`; `refused` = the client does
   * not send it (`error` says why); `listed` = a baseline sent by name only,
   * for a run that updates baselines and never reads them.
   */
  state?: "missing" | "refused" | "listed";
  error?: string;
}

/**
 * How the server treats a declared file input:
 * - `"file"`    — resolved to a server-readable path (in place, or
 *                 materialized from `content`); the call fails with a clear
 *                 error when neither is possible.
 * - `"directory"` — a tree that cannot travel over the wire (e.g. a project
 *                 root). Must exist on the tool-server host; otherwise the
 *                 call fails with remote-mode guidance instead of silently
 *                 reading nothing.
 * - `"probe"`   — advisory only. The arg passes through unchanged; the tool
 *                 learns via `ctx.fileInputs` whether the path exists on the
 *                 server host and adapts (e.g. flow recording switches to
 *                 client-side persistence).
 * - `"tar-upload"` — a file or directory the client owns (e.g. an iOS `.app`
 *                 bundle, an Android `.apk`, a Vega `.vpkg`). Co-located: used
 *                 in place when path + stat match. Remote: the client tars the
 *                 path, streams it to `POST /upload`, and the server always
 *                 extracts from the upload (even if the path also exists
 *                 locally) into a hash-prefixed temp dir.
 */
export type FileInputKind = "file" | "directory" | "probe" | "tar-upload";

/**
 * Declaration of one file-boundary arg on a {@link ToolDefinition}. Shipped
 * verbatim to the client in `GET /tools`, so it must stay JSON-serializable
 * and dumb: `path` is a template over the tool's own string args
 * (`"${baselinePath}"`, `"${project_root}/.argent/flows/${name}.yaml"`).
 */
export interface FileInputSpec {
  /** Arg name the resolved wrapper lands in (must be a string param, may be one the agent never sets). */
  target: string;
  /** Client-side path template; `${param}` substitutes the tool's string args. */
  path: string;
  /**
   * Client-DERIVED `file` targets only: templates tried in order in place of
   * `path`. The client wraps the first whose file exists, or the first when
   * none does. Clients that do not know the field use `path`.
   */
  paths?: string[];
  kind: FileInputKind;
  optional?: boolean;
  /**
   * Client-DERIVED targets only: skip this spec whenever the named param is
   * set — it is an alternate source that supersedes this template (e.g.
   * flow-execute's e2e_test_file spec is skipped when e2e_test_path is set). The
   * client then does not derive/wrap `target`, and the server drops a derived
   * wrapper an older client still sent, so a dual-source misuse is diagnosed
   * by the tool's own validation instead of by this spec's file resolution.
   * A caller-authored target needs {@link unwrapWhenSet}.
   */
  skipWhenSet?: string;
  /**
   * Server-side: unwrap this spec's wrapper back to its client path string —
   * neither resolved nor dropped — whenever the named param is set. The
   * complement of {@link skipWhenSet} for a CALLER-authored target with an
   * alternate source param (e.g. flow-execute's e2e_test_path vs name): both on
   * the wire is a dual-source misuse the tool's own exactly-one validation
   * must diagnose, so the boundary must not resolve the wrapper (the error
   * would hinge on whether an unused file exists) and must not drop it (which
   * would erase the caller's mistake and silently run the other source).
   * Unwrapping hands zod both params as plain strings. Clients ignore this
   * field.
   */
  unwrapWhenSet?: string;
  /**
   * `"flow"`: the file is a flow, and over a link the client also sends, on
   * the same wire, every flow file its `run:` steps reach, the flow each of
   * its nested `tool: flow-execute` steps names (with that flow's own files),
   * the snapshot baselines of each run, and the file arguments of its `tool:`
   * steps ({@link FileInputWire.members}). `"step"`: on flow-add-step's
   * `project_root` probe, the client sends the files that the one step it
   * records (`command` + `args`) makes the tool-server read, and the
   * recording file and the sibling the recorder checks a nested flow against.
   * The call's `project_root` bounds what the client sends. Clients that do
   * not know the field send the file alone.
   */
  collect?: "flow" | "step";
}

/** A {@link FileInputMember} as the tool-server resolved it. */
export interface ResolvedMember {
  role: FileInputMember["role"];
  /** `present`: the bytes arrived (`text` for a flow, `hostPath` for a baseline or a tool file). */
  state: "present" | "missing" | "refused" | "listed";
  /** Set for a flow: its real path and spelling on the client. */
  canonical?: string;
  spelling?: OnDiskSpelling;
  /** Set for a flow by a client that sends it: see {@link FileInputWire.baselineDir}. */
  baselineDir?: string;
  text?: string;
  /** A baseline's or a tool file's bytes, materialized on this host. */
  hostPath?: string;
  error?: string;
}

/** Per-target resolution outcome, passed to the tool via `ctx.fileInputs`. */
export interface ResolvedFileInput {
  /** The client-side path as originally sent in the wrapper. */
  clientPath: string;
  /** True when the path was usable on the tool-server's own filesystem. */
  presentOnHost: boolean;
  /** True when the value was materialized from uploaded content. */
  viaUpload: boolean;
  /**
   * True only when the wire carried BOTH client stat fields and the host file
   * matched both — the strong same-file evidence a containment gate can
   * require; absent for directory/probe kinds and for stat-less wrappers
   * (which `presentOnHost` deliberately still accepts).
   */
  statVerified?: boolean;
  /** From a `collect` wire: the client's real path and spelling of `clientPath`. */
  canonical?: string;
  spelling?: OnDiskSpelling;
  /** From a `collect` wire: see {@link FileInputWire.baselineDir}. */
  baselineDir?: string;
  /** From a `collect` wire: each member by its key. Present (possibly empty) only when the wire had members. */
  members?: Record<string, ResolvedMember>;
}

/** Path-safe flow-name charset: no separators, no "..", no spaces. */
const FLOW_NAME_CHARSET = "[A-Za-z0-9_-]+";

/**
 * The one authoritative flow-name pattern — shared by the tool-server's flow
 * tools and the CLI so the contract cannot drift between packages.
 */
export const FLOW_NAME_PATTERN = new RegExp(`^${FLOW_NAME_CHARSET}$`);

/** `<flow-name>.yaml` filename check, derived from the same charset. */
export const FLOW_FILE_NAME_PATTERN = new RegExp(`^${FLOW_NAME_CHARSET}\\.yaml$`);

/**
 * The extensions a flow `script:` target may carry, in lowercase.
 *
 * `.mjs` and `.mts` pin the module type against a project's `package.json`
 * `type` field, so one script file behaves the same way in every project it is
 * copied into. `.js` and `.ts` do not — Node reads their module type from that
 * field — and are here because they are what a project already writes.
 * `.cjs` and `.cts` stay out: a script that wants CommonJS in an ES module
 * project is not a case worth a fifth and sixth spelling. Node's error for
 * `require` in such a project advises `.cjs` all the same, so the parser's
 * refusal of the two (`parseScriptPath`) and the failed step's own reason
 * (`cjsRenameNote`) both say to use `import` instead.
 *
 * Node runs the two TypeScript ones by stripping the types, with no type check
 * and no `tsconfig.json`, and only where its build has the support
 * (`cannotRunTypeScript`, flow-script-step.ts in the tool-server).
 */
export const SCRIPT_FILE_EXTENSIONS = [".mjs", ".mts", ".js", ".ts"] as const;

/**
 * `<name><extension>` filename check for a flow `script:` target. Shares the
 * charset of the flow-name patterns above, so a name legal in a `run:` target
 * stays legal in a `script:` path. The charset has no dot, which also keeps a
 * declaration file (`seed.d.ts`) out.
 */
export const SCRIPT_FILE_NAME_PATTERN = new RegExp(
  `^${FLOW_NAME_CHARSET}(?:${SCRIPT_FILE_EXTENSIONS.map((ext) => `\\${ext}`).join("|")})$`
);

/** Discriminant key identifying a client-write directive inside a tool result. */
export const CLIENT_FILE_MARKER = "__argentClientFile" as const;

/**
 * A file the CLIENT must persist: returned by tools whose output belongs in
 * the agent's project rather than on the tool-server host. The client writes
 * `content` to `path` and rewrites the directive to that path string, so the
 * rendered result reads the same as a server-side write used to.
 */
export interface ClientFileDirective {
  [CLIENT_FILE_MARKER]: true;
  /** Absolute CLIENT-side destination path (the client validates it before writing). */
  path: string;
  content: string;
  /** `base64`: `content` is binary (a snapshot baseline); absent: UTF-8 text. */
  encoding?: "base64";
}

export function isFileInputWire(value: unknown): value is FileInputWire {
  return (
    !!value &&
    typeof value === "object" &&
    (value as Record<string, unknown>)[FILE_INPUT_MARKER] === true &&
    typeof (value as FileInputWire).path === "string"
  );
}

export function isClientFileDirective(value: unknown): value is ClientFileDirective {
  return (
    !!value &&
    typeof value === "object" &&
    (value as Record<string, unknown>)[CLIENT_FILE_MARKER] === true &&
    typeof (value as ClientFileDirective).path === "string" &&
    typeof (value as ClientFileDirective).content === "string"
  );
}

/**
 * Interpolate a {@link FileInputSpec.path} template from string args.
 * Returns null when any referenced param is missing or not a non-empty
 * string — callers treat that as "spec does not apply to this call".
 * Grammar: `${name}` only, no nesting, no defaults.
 */
export function interpolateFileInputPath(
  template: string,
  args: Record<string, unknown>
): string | null {
  let missing = false;
  const out = template.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, name: string) => {
    const v = args[name];
    if (typeof v !== "string" || v.length === 0) {
      missing = true;
      return "";
    }
    return v;
  });
  return missing ? null : out;
}

/**
 * The names a file argument of a `tool:` step may have to travel over a link,
 * in any case of letters: the files the tools take (`screenshot-diff` PNGs, a
 * `e2e_test_path`, `audio-input` audio files). The tool-server refuses another
 * one before the first step, and the client sends no other one.
 */
export const TOOL_FILE_EXTENSIONS = [
  ".png",
  ".yaml",
  ".wav",
  ".mp3",
  ".m4a",
  ".aac",
  ".caf",
  ".aif",
  ".aiff",
  ".flac",
] as const;

export function hasToolFileExtension(file: string): boolean {
  const name = file.toLowerCase();
  return TOOL_FILE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

/** A file input a `tool:` step fills, and the path its args fill in. */
export interface ToolStepFile {
  spec: FileInputSpec;
  path: string;
}

/**
 * The file inputs of `specs` (a tool's declaration) that a `tool:` step's args
 * fill in: a spec applies when every `${param}` it names is a non-empty string
 * and no superseding source is set, as when the client wraps a call.
 */
export function toolStepFiles(
  specs: readonly FileInputSpec[] | undefined,
  args: Record<string, unknown>
): ToolStepFile[] {
  const files: ToolStepFile[] = [];
  for (const spec of specs ?? []) {
    if (spec.skipWhenSet !== undefined && args[spec.skipWhenSet] !== undefined) continue;
    const filled = interpolateFileInputPath(spec.path, args);
    if (filled !== null) files.push({ spec, path: filled });
  }
  return files;
}

/**
 * An unexpanded `~`, variable, command or URL: `~/app`, `$HOME/app`, `$1/app`,
 * `$(pwd)/app`, `` `pwd`/app ``, `%USERPROFILE%\app`, `file:///app`. A scheme has
 * two letters or more, so `D:dir` is not one.
 */
const UNEXPANDED_PATH = /^~|\$[A-Za-z0-9_{(]|`|%[A-Za-z_][A-Za-z0-9_]*%|^[A-Za-z][A-Za-z0-9+.-]+:/;

export function isUnexpandedPath(p: string): boolean {
  return UNEXPANDED_PATH.test(p);
}

/**
 * A file the client sends for a `tool:` step over a link: a `file` input whose
 * path is one argument of the step as written (not a path the tool builds out
 * of several, such as `e2e_test_file`), absolute, with a
 * {@link TOOL_FILE_EXTENSIONS} name. The client and the runner both decide it
 * here, so the runner finds every file it reads among the members.
 */
export function isClientFileArgument({ spec, path }: ToolStepFile): boolean {
  return (
    spec.kind === "file" &&
    spec.path === `\${${spec.target}}` &&
    path.startsWith("/") &&
    hasToolFileExtension(path)
  );
}
