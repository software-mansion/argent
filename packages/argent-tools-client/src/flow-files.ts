/**
 * The flow half of the INPUT-side file boundary: the files a `collect` file
 * input sends over a link (see `file-inputs.ts` for the generic wire, upload
 * and directive code). {@link collectFlowMembers} walks the flow's `run:`
 * closure, the file arguments of its `tool:` steps, the flows its nested
 * `tool: flow-execute` steps run and the snapshot baselines of each run on
 * THIS machine; {@link collectStepMembers} does the same for the one step a
 * `flow-add-step` call records. Both return the wire's `members`, each one
 * inline, uploaded, listed by name, or with the state that tells the
 * tool-server why it was not sent.
 */

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import * as path from "node:path";

import { parse as parseYaml } from "yaml";

import { getE2eBaselinesDirectory } from "@argent/configuration-core";

import {
  FAILURE_CODES,
  FLOW_FILE_NAME_PATTERN,
  FLOW_NAME_PATTERN,
  MAX_RUN_DEPTH,
  TOOL_FILE_EXTENSIONS,
  baselineDirFor,
  canonicalFlowPath,
  canonicalToolArgs,
  canonicalToolId,
  classifyOnDiskSpelling,
  e2eDirFor,
  e2eDirProject,
  e2eDirsFor,
  e2eRunFallbackDirs,
  e2eShadowWarning,
  pickE2eFile,
  collectFlowRequests,
  flowMemberKey,
  flowYamlSource,
  hasToolFileExtension,
  isClientFileArgument,
  nestedFlowTarget,
  toolParamAliases,
  toolStepFiles,
  type FileInputMember,
  type NestedFlowTarget,
} from "@argent/registry";

import { ToolInvocationError } from "./errors.js";
import {
  callerPath,
  readFileInputWire,
  uploadFile,
  type FileInputSpec,
  type FileInputWire,
  type PrepareFileInputsOptions,
} from "./file-inputs.js";

/**
 * Inline member bytes, summed over a call, up to which members ride in the
 * call body; past it each member goes through `POST /upload`, so a proxy's
 * body limit never sees a large closure.
 */
const INLINE_MEMBERS_BYTES = 256 * 1024;

/** `ARGENT_E2E_FILES_LOG=1` turns the `[e2e-files]` lines on; `ARGENT_FLOW_FILES_LOG` is its old name. */
export function filesLogEnabled(): boolean {
  return (process.env.ARGENT_E2E_FILES_LOG ?? process.env.ARGENT_FLOW_FILES_LOG) === "1";
}

/** `inner` is `outer` or lies under it; both absolute and normalized. */
function isWithin(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
}

/** Escapes control characters, so a name cannot forge a log line. */
function printable(text: string): string {
  return [...text]
    .map((c) =>
      c < " " || c === "\x7f" ? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}` : c
    )
    .join("");
}

/** An absolute path with no `..` segment, as the tool-server requires. */
function isResolvedAbsolute(value: unknown): value is string {
  return (
    typeof value === "string" && path.isAbsolute(value) && !value.split(/[\\/]+/).includes("..")
  );
}

/**
 * The tool-server's own shape rules for the flow a call names: `project_root`
 * absolute with no `..` segment, and exactly one of `e2e_test_path` (the same,
 * named `<flow-name>.yaml`) and `name` (a flow name). The tool-server refuses
 * any other call before step 1, and roots taken from its arguments could
 * reach past the project, so such a call sends none of the flow's files.
 */
function namesValidFlow(args: Record<string, unknown>): boolean {
  let canonical: Record<string, unknown>;
  try {
    canonical = canonicalToolArgs("e2e-execute", args);
  } catch {
    return false;
  }
  const { project_root, e2e_test_path: testPath, name } = canonical;
  if (!isResolvedAbsolute(project_root)) return false;
  if (name === undefined) {
    return isResolvedAbsolute(testPath) && FLOW_FILE_NAME_PATTERN.test(path.basename(testPath));
  }
  return testPath === undefined && typeof name === "string" && FLOW_NAME_PATTERN.test(name);
}

/**
 * `<P>` for a file under `<P>/.argent/e2e/` or `<P>/.argent/flows/`, the
 * innermost such `<P>`. Null for a relative path, where an empty `<P>` is not
 * the filesystem root.
 */
function savedFlowProject(file: string): string | null {
  if (!path.isAbsolute(file)) return null;
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const project = e2eDirProject(dir);
    if (project !== null) return project;
  }
  return null;
}

/**
 * How `spelled` resolves on this machine. `canonical` is its realpath, or, when
 * it does not resolve, the host's name for it ({@link canonicalFlowPath}), so a
 * missing fragment fails its step with the text of a co-located run. `fence` is
 * where the kernel's lookup ends, for the root fence: the realpath, or the
 * first component it cannot resolve, beside the realpath of its parent. The
 * lookup stops there, so a `..` after a missing directory leads nowhere:
 * `x/../a.yaml` with no `x` is missing, whatever `a.yaml` is. `missing` is the
 * kernel's ENOENT; `error` is any other refusal (a link loop, a file used as a
 * directory).
 */
async function landing(
  spelled: string
): Promise<{ canonical: string; fence: string; missing?: true; error?: string }> {
  try {
    const canonical = await realpath(spelled);
    return { canonical, fence: canonical };
  } catch (err) {
    const failure =
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? { missing: true as const }
        : { error: (err as Error).message };
    const canonical = await canonicalFlowPath(spelled);
    let at = spelled;
    for (;;) {
      const parent = path.dirname(at);
      if (parent === at) return { canonical, fence: spelled, ...failure };
      const real = await realpath(parent).catch(() => null);
      if (real !== null) {
        return { canonical, fence: path.join(real, path.basename(at)), ...failure };
      }
      at = parent;
    }
  }
}

/**
 * The directories a flow's closure may come from, as real paths: the project
 * (`project_root`) and its `.argent/e2e` and `.argent/flows` (which may be
 * symlinks to a tree elsewhere), the directory of the root flow as spelled and
 * as its real file, and the project of a root flow saved under
 * `<P>/.argent/e2e/` or `<P>/.argent/flows/`, by either path, since the CLI
 * sends its working directory as `project_root`.
 */
async function closureRoots(
  rootPath: string,
  rootCanonical: string,
  projectRoot: unknown
): Promise<string[]> {
  const candidates: string[] = [];
  if (typeof projectRoot === "string" && path.isAbsolute(projectRoot)) {
    candidates.push(projectRoot, ...e2eDirsFor(projectRoot));
  }
  candidates.push(path.dirname(rootPath), path.dirname(rootCanonical));
  for (const file of [rootPath, rootCanonical]) {
    const project = savedFlowProject(file);
    if (project !== null) candidates.push(project);
  }
  const real: string[] = [];
  for (const candidate of candidates) {
    const resolved = await realpath(candidate).catch(() => null);
    if (resolved !== null && !real.includes(resolved)) real.push(resolved);
  }
  // A root inside another root adds no reach; a refusal names the outermost.
  return real.filter((root) => !real.some((other) => other !== root && isWithin(root, other)));
}

/**
 * One `run:` target as the runner will resolve it: beside the real file that
 * names it. Sent only from inside `roots`, and only as a YAML file within the
 * 32 MiB cap; anything else is a `refused` member with the reason, and a
 * target with nothing there a `missing` one. `text` is the file's content, for
 * the walk to read its own targets.
 */
async function readFlowMember(
  anchorDir: string,
  target: string,
  roots: string[],
  budget: { inline: number },
  opts: PrepareFileInputsOptions
): Promise<{ member: FileInputMember; text?: string; sent: string }> {
  const spelled = anchorDir + path.sep + target;
  const { canonical, fence, missing, error } = await landing(spelled);
  const spelling = await classifyOnDiskSpelling(
    path.dirname(spelled),
    path.posix.basename(target),
    FLOW_FILE_NAME_PATTERN
  );
  const member: FileInputMember = {
    role: "flow",
    key: flowMemberKey(anchorDir, target),
    path: spelled,
    canonical,
    spelling,
  };
  const refuse = (reason: string) => ({
    member: { ...member, state: "refused" as const, error: reason },
    sent: `refused (${reason})`,
  });
  if (!roots.some((root) => isWithin(fence, root))) {
    return refuse(`${target} is outside every root this client serves (${roots.join(", ")})`);
  }
  if (error !== undefined) return refuse(error);
  if (missing) return { member: { ...member, state: "missing" }, sent: "missing" };
  const st = await stat(canonical).catch((err: NodeJS.ErrnoException) => err);
  if (st instanceof Error) {
    if (st.code !== "ENOENT") return refuse(st.message);
    return { member: { ...member, state: "missing" }, sent: "missing" };
  }
  if (st.isDirectory()) return refuse("EISDIR: illegal operation on a directory, read");
  // A `.yaml` name that links to a file that is not YAML (a `.env`) would
  // send that file; a link to a `.yml` flow is an ordinary layout.
  if (!/\.ya?ml$/i.test(path.basename(canonical))) {
    return refuse(`${target} links to a file that is not a YAML file`);
  }
  const sent = await sendBytes(member, canonical, budget, opts);
  return { ...sent, text: sent.bytes?.toString("utf8") };
}

/**
 * A file argument of a `tool:` step, read as the step spells it. Sent only
 * from inside `roots`, and only when the file it really is also has a
 * {@link TOOL_FILE_EXTENSIONS} name, so a link named like an image cannot send
 * a `.env`. Nothing there, or a file where a directory should be, is a
 * `missing` member; a directory or a file that cannot be read is `refused`.
 */
async function readToolMember(
  file: string,
  roots: string[],
  budget: { inline: number },
  opts: PrepareFileInputsOptions
): Promise<{ member: FileInputMember; sent: string }> {
  const member: FileInputMember = { role: "tool", key: file, path: file };
  const refuse = (reason: string) => ({
    member: { ...member, state: "refused" as const, error: reason },
    sent: `refused (${reason})`,
  });
  const { canonical } = await landing(file);
  if (!roots.some((root) => isWithin(canonical, root))) {
    return refuse(`${file} is outside every root this client serves (${roots.join(", ")})`);
  }
  if (!hasToolFileExtension(canonical)) {
    return refuse(`${file} links to a file that is not one of ${TOOL_FILE_EXTENSIONS.join(", ")}`);
  }
  const st = await stat(canonical).catch((err: NodeJS.ErrnoException) => err);
  if (st instanceof Error) {
    if (st.code === "ENOENT" || st.code === "ENOTDIR") {
      return { member: { ...member, state: "missing" }, sent: "missing" };
    }
    return refuse(st.message);
  }
  if (st.isDirectory()) return refuse("EISDIR: illegal operation on a directory, read");
  return sendBytes(member, canonical, budget, opts);
}

/** The platform whose baselines a compare run reads, when the call names it. */
function callPlatform(args: Record<string, unknown>): string | undefined {
  if (typeof args.device === "string" && args.device.startsWith("chromium-cdp-")) return "chromium";
  if (typeof args.platform !== "string") return undefined;
  // The baseline key folds a remote simulator into `ios` (authoringPlatform).
  return args.platform === "ios-remote" ? "ios" : args.platform;
}

/** The project's `e2e.baselinesDirectory`, refused as a validation failure when it leaves the repository. */
function configuredBaselinesDirectory(projectRoot: string): string | null {
  try {
    return getE2eBaselinesDirectory(projectRoot);
  } catch (err) {
    throw new ToolInvocationError(err instanceof Error ? err.message : String(err), {
      errorCode: FAILURE_CODES.FLOW_PROJECT_ROOT_INVALID,
      errorKind: "validation",
    });
  }
}

/**
 * What a baseline at `file` (an entry of a baseline directory) is to this
 * client: `ok` (`real` is its real path), `missing` (a link to nothing), or
 * `refused` with the reason. Outside the roots, a `.png` name that links to
 * another kind of file, and, for a read, a directory are refused; for a
 * write, a link to nothing and anything but a regular file are refused too.
 */
async function baselineEntry(
  file: string,
  roots: string[],
  forWrite: boolean
): Promise<
  { state: "ok"; real: string } | { state: "missing" } | { state: "refused"; error: string }
> {
  const { canonical, error } = await landing(file);
  if (!roots.some((root) => isWithin(canonical, root))) {
    return {
      state: "refused",
      error: `${file} is outside every root this client serves (${roots.join(", ")})`,
    };
  }
  if (error !== undefined) return { state: "refused", error };
  const st = await stat(canonical).catch((err: NodeJS.ErrnoException) => err);
  if (st instanceof Error) {
    if (st.code !== "ENOENT") return { state: "refused", error: st.message };
    return forWrite
      ? { state: "refused", error: `${file} is a symbolic link to a missing file` }
      : { state: "missing" };
  }
  if (!canonical.endsWith(".png")) {
    return { state: "refused", error: `${file} links to a file that is not a PNG file` };
  }
  if (forWrite && !st.isFile()) return { state: "refused", error: `${file} is not a regular file` };
  if (st.isDirectory()) {
    return { state: "refused", error: "EISDIR: illegal operation on a directory, read" };
  }
  return st.isFile() ? { state: "ok", real: canonical } : { state: "missing" };
}

/**
 * A member's bytes, read from `real`: inline while the call's inline budget
 * lasts, else through `POST /upload`. A file over the 32 MiB cap, or one that
 * cannot be read, is a `refused` member with the reason.
 */
async function sendBytes(
  member: FileInputMember,
  real: string,
  budget: { inline: number },
  opts: PrepareFileInputsOptions
): Promise<{ member: FileInputMember; sent: string; bytes?: Buffer }> {
  const read = await readFileInputWire(real, { includeContent: true });
  if (read?.contentOmitted) {
    const error = `${real} is larger than the 32 MiB cap on a file sent to the tool-server`;
    return { member: { ...member, state: "refused", error }, sent: `refused (${error})` };
  }
  if (read?.content === undefined) {
    // The wire read keeps no error; read once more for the one a host read
    // would report (EACCES and the like).
    const error = await readFile(real).then(
      () => `${real} could not be read on this client`,
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );
    return { member: { ...member, state: "refused", error }, sent: `refused (${error})` };
  }
  const bytes = Buffer.from(read.content, "base64");
  const size = read.size ?? 0;
  if (budget.inline + size <= INLINE_MEMBERS_BYTES || !opts.uploadEndpoint) {
    budget.inline += size;
    return { member: { ...member, ...read }, sent: `inline ${size}`, bytes };
  }
  const uploaded = await uploadFile(real, opts.uploadEndpoint, opts.signal);
  return {
    member: { ...member, size: read.size, mtimeMs: read.mtimeMs, ...uploaded },
    sent: `upload ${size}`,
    bytes,
  };
}

/**
 * One run whose files a call sends: the call's root flow, or a flow that a
 * nested `tool: flow-execute` step runs. `canonical` and `text` are its root
 * flow file; `baselineDir` holds its baselines; `hop` is how deep the runner
 * nests that file; `updates` says whether the run writes its baselines, and
 * `platform` whose baselines a compare run reads ({@link callPlatform}).
 */
interface MemberRun {
  canonical: string;
  text: string;
  baselineDir: string;
  hop: number;
  updates: boolean;
  platform: string | undefined;
  /**
   * A step line of a recording: its snapshots write their baselines, and a
   * snapshot the recording took before compares with that image, of any
   * platform, since the client does not know the step's.
   */
  recording?: true;
}

/**
 * Whether a nested run updates its baselines: when its step says so, and,
 * when the step does not say, when the run that starts it does, as the runner
 * dispatches it.
 */
function nestedRunUpdates(parentUpdates: boolean, args: Record<string, unknown>): boolean {
  return args.updateBaselines === true || (parentUpdates && args.updateBaselines === undefined);
}

/**
 * Collects the members of one call: each flow by its key, each file argument
 * of a `tool:` step by its path and each baseline once, in the order they are
 * found, inline while the call's budget lasts and through `POST /upload`
 * after it, and logs each under `ARGENT_E2E_FILES_LOG=1`.
 */
function memberCollector(roots: string[], opts: PrepareFileInputsOptions) {
  const members: FileInputMember[] = [];
  const flows = new Map<string, { member: FileInputMember; text?: string }>();
  const tools = new Set<string>();
  const runs = new Set<string>();
  // Each baseline directory a run keys its snapshots in: the snapshot name
  // prefixes a compare run reads, whether a run of the call updates it, and
  // whether a recorded step writes there the baselines it may also compare.
  const baselineDirs = new Map<
    string,
    { prefixes: Set<string>; updates: boolean; recording: boolean }
  >();
  // Each `e2e.baselinesDirectory` a run keys its baselines under. It may be
  // outside `roots` (a submodule beside the project), and is a root for the
  // baselines alone: getE2eBaselinesDirectory keeps it in the repository.
  const configuredDirs = new Set<string>();
  const budget = { inline: 0 };
  // A scan reads files to find the secrets they name and sends none of them.
  const logging = filesLogEnabled() && opts.scanOnly !== true;
  const log = opts.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const emit = (member: FileInputMember, sent: string): void => {
    members.push(member);
    const [label, subject] =
      member.role === "flow" ? ["e2e test", member.canonical] : [member.role, member.key];
    if (logging) log(printable(`[e2e-files] ${label} ${subject}: ${sent}`));
  };

  /**
   * The directory of the baselines of a run of the e2e test at `canonical`, as
   * the runner keys it: `flowName` keys it when the file's stem cannot.
   */
  function runBaselineDir(canonical: string, flowName: string): string {
    return baselineDirFor(canonical, flowName, (project) => {
      if (opts.scanOnly) return null;
      const dir = configuredBaselinesDirectory(project);
      if (dir !== null) configuredDirs.add(dir);
      return dir;
    });
  }

  /**
   * The flow that `target` names beside `anchorDir`, sent once
   * ({@link readFlowMember}). With `onlyPresent`, a flow with no bytes to
   * send is neither sent nor kept, and undefined is returned.
   */
  async function flow(
    anchorDir: string,
    target: string
  ): Promise<{ member: FileInputMember; text?: string }>;
  async function flow(
    anchorDir: string,
    target: string,
    onlyPresent: true
  ): Promise<{ member: FileInputMember; text: string } | undefined>;
  async function flow(
    anchorDir: string,
    target: string,
    onlyPresent?: true
  ): Promise<{ member: FileInputMember; text?: string } | undefined> {
    const key = flowMemberKey(anchorDir, target);
    const known = flows.get(key);
    if (known !== undefined) return onlyPresent && known.text === undefined ? undefined : known;
    const { member, text, sent } = await readFlowMember(anchorDir, target, roots, budget, opts);
    if (onlyPresent && text === undefined) return undefined;
    const entry = { member, ...(text === undefined ? {} : { text }) };
    flows.set(key, entry);
    emit(member, sent);
    return entry;
  }

  /**
   * The file arguments of a `tool:` step: the arguments its tool declares as
   * a `file` input, at an absolute path with a {@link TOOL_FILE_EXTENSIONS}
   * name ({@link isClientFileArgument}), each path once, as spelled. A nested
   * flow is not a file argument the runner reads for its tool.
   */
  async function toolFiles(step: { tool: string; args: Record<string, unknown> }): Promise<void> {
    if (opts.scanOnly) return;
    if (canonicalToolId(step.tool) === "e2e-execute") return;
    for (const file of toolStepFiles(opts.toolFileInputs?.(step.tool), step.args)) {
      // An input whose superseding param is also set stays unread: the
      // tool's own validation refuses the call.
      const { unwrapWhenSet } = file.spec;
      if (unwrapWhenSet !== undefined && step.args[unwrapWhenSet] !== undefined) continue;
      if (!isClientFileArgument(file) || tools.has(file.path)) continue;
      tools.add(file.path);
      const read = await readToolMember(file.path, roots, budget, opts);
      emit(read.member, read.sent);
    }
  }

  /**
   * The saved test a nested step names: the first of its `paths` that has
   * bytes to send, as the tool-server picks among them.
   */
  async function savedTest(
    target: Extract<NestedFlowTarget, { kind: "name" }>
  ): Promise<{ member: FileInputMember; text?: string }> {
    for (const candidate of target.paths) {
      const found = await flow(path.dirname(candidate), path.basename(candidate), true);
      if (found !== undefined) return found;
    }
    // None has bytes: each is sent, so the tool-server says why.
    let first: { member: FileInputMember; text?: string } | undefined;
    for (const candidate of target.paths) {
      first ??= await flow(path.dirname(candidate), path.basename(candidate));
    }
    return first!;
  }

  /** The run of the flow that a nested step names, when the flow was sent and the runner nests that deep. */
  async function nestedRun(
    target: Extract<NestedFlowTarget, { kind: "name" }>,
    hop: number,
    updates: boolean,
    platform: string | undefined
  ): Promise<MemberRun | undefined> {
    const { member, text } = await savedTest(target);
    if (text === undefined || hop >= MAX_RUN_DEPTH) return undefined;
    const baselineDir = runBaselineDir(member.canonical!, target.name);
    member.baselineDir = baselineDir;
    return { canonical: member.canonical!, text, baselineDir, hop, updates, platform };
  }

  /**
   * The run of the flow a nested step names by `e2e_test_path`, read only in a
   * scan: a local runner runs it from its path, while an upload carries only
   * the flows a nested step names by `name`.
   */
  async function pathRun(
    target: Extract<NestedFlowTarget, { kind: "e2e_test_path" }>,
    hop: number,
    updates: boolean,
    platform: string | undefined
  ): Promise<MemberRun | undefined> {
    const { member, text } = await flow(path.dirname(target.path), path.basename(target.path));
    if (text === undefined || hop >= MAX_RUN_DEPTH) return undefined;
    const baselineDir = runBaselineDir(member.canonical!, path.basename(target.path, ".yaml"));
    return { canonical: member.canonical!, text, baselineDir, hop, updates, platform };
  }

  /**
   * A `run:` target beside the file that names it, or, when nothing is there,
   * in the first other e2e test dir of the project that has it
   * ({@link e2eRunFallbackDirs}), as the runner resolves it.
   */
  async function runTarget(
    anchorDir: string,
    target: string
  ): Promise<{ member: FileInputMember; text?: string }> {
    const found = await flow(anchorDir, target);
    if (found.member.spelling?.state !== "absent") return found;
    for (const dir of e2eRunFallbackDirs(anchorDir, target)) {
      const other = await flow(dir, target, true);
      if (other !== undefined) return other;
    }
    return found;
  }

  /**
   * The files of `start` and of every run it nests: per run, every file a
   * `run:` step of its root flow or of a file it reaches names, in breadth
   * order, each resolution once per run, as deep as the runner resolves
   * ({@link MAX_RUN_DEPTH}, nested runs counted). Every branch of a `when:`
   * counts, since which one runs is decided on the device. The file
   * arguments of the `tool:` steps of those files, and the flow each nested
   * `tool: e2e-execute` step names by `name`, whose run is walked the same
   * way. A scan also walks the flow a nested step names by `e2e_test_path`
   * ({@link pathRun}). The snapshots of a run key the
   * baselines of that run, sent by {@link sendBaselines}.
   */
  async function walk(start: MemberRun[]): Promise<void> {
    const queue = [...start];
    for (let run = queue.shift(); run !== undefined; run = queue.shift()) {
      const id = [run.canonical, run.baselineDir, run.updates, run.platform ?? ""].join("\0");
      if (runs.has(id)) continue;
      runs.add(id);
      const snapshots = new Set<string>();
      const visited = new Set<string>();
      const files = [{ canonical: run.canonical, text: run.text, hop: run.hop }];
      for (let file = files.shift(); file !== undefined; file = files.shift()) {
        let doc: unknown;
        try {
          // The runner's parse; its warnings belong to the run, not to this terminal.
          doc = parseYaml(flowYamlSource(file.text), { logLevel: "error" });
        } catch {
          continue;
        }
        const requests = collectFlowRequests(doc);
        for (const name of requests.snapshots) snapshots.add(name);
        for (const step of requests.toolSteps) await toolFiles(step);
        const anchorDir = path.dirname(file.canonical);
        for (const target of requests.runTargets) {
          const key = flowMemberKey(anchorDir, target);
          if (visited.has(key)) continue;
          visited.add(key);
          const { member, text } = await runTarget(anchorDir, target);
          if (text !== undefined && file.hop + 1 < MAX_RUN_DEPTH) {
            files.push({ canonical: member.canonical!, text, hop: file.hop + 1 });
          }
        }
        // The runner binds its own device into a nested step, so the nested
        // run compares on the platform of the run that starts it.
        for (const { target, args } of requests.nested) {
          const updates = nestedRunUpdates(run.updates, args);
          const next =
            target.kind === "name"
              ? await nestedRun(target, file.hop + 1, updates, run.platform)
              : opts.scanOnly
                ? await pathRun(target, file.hop + 1, updates, run.platform)
                : undefined;
          if (next !== undefined) queue.push(next);
        }
      }
      if (snapshots.size === 0) continue;
      const entry = baselineDirs.get(run.baselineDir) ?? {
        prefixes: new Set<string>(),
        updates: false,
        recording: false,
      };
      baselineDirs.set(run.baselineDir, entry);
      if (run.updates || run.recording) entry.updates = true;
      if (run.recording) entry.recording = true;
      if (!run.updates) {
        const platform = run.platform === undefined ? "" : `${run.platform}-`;
        for (const name of snapshots) entry.prefixes.add(`${name}__${platform}`);
      }
    }
  }

  /**
   * The snapshot baselines of the runs, from the directory of each run
   * ({@link runBaselineDir}), where the runner keys them. A run that compares
   * reads the baselines of its own snapshots only (`<snapshot>__*.png`, crops
   * included), of one platform when its call names it, so those go with their
   * bytes. A run that updates baselines never reads one, so every other
   * `.png` there goes by name only (`listed`), for the runner to say whether a
   * write replaced one; the directory of such a run is one where a baseline
   * in the result may be written (`baselineDirs`). A directory outside the
   * roots and the configured directories sends nothing and takes no write. A
   * baseline already sent as the file argument of a `tool:` step is not sent
   * twice.
   */
  async function sendBaselines(): Promise<void> {
    if (opts.scanOnly) return;
    const configured = await Promise.all(
      [...configuredDirs].map(async (d) => (await landing(d)).fence)
    );
    const fence = [...roots, ...configured];
    for (const [dir, { prefixes, updates, recording }] of baselineDirs) {
      const real = (await landing(dir)).fence;
      if (!fence.some((root) => isWithin(real, root))) continue;
      if (updates) opts.baselineDirs?.push(dir);
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names.sort()) {
        if (!name.endsWith(".png")) continue;
        const compared = [...prefixes].some((prefix) => name.startsWith(prefix));
        if (!updates && !compared) continue;
        const file = path.join(dir, name);
        if (tools.has(file)) continue;
        const member: FileInputMember = { role: "baseline", key: file, path: file };
        // A recorded step may write the baseline it compares, so that one is
        // checked as a write target too.
        const entry = await baselineEntry(file, fence, updates && (!compared || recording));
        if (entry.state === "refused") {
          emit({ ...member, state: "refused", error: entry.error }, `refused (${entry.error})`);
        } else if (entry.state === "missing") {
          emit({ ...member, state: "missing" }, "missing");
        } else if (!compared) {
          emit({ ...member, state: "listed" }, "listed");
        } else {
          const sent = await sendBytes(member, entry.real, budget, opts);
          emit(sent.member, sent.sent);
        }
      }
    }
  }

  return { members, flow, toolFiles, nestedRun, walk, sendBaselines, runBaselineDir };
}

/**
 * The project files the flow at `rootPath` makes the runner read, sent with
 * its wire: the files of its run and of each run it nests
 * ({@link memberCollector}), then the snapshot baselines of those runs. The
 * targets, snapshot names, tool steps and nested flows come from the
 * registry's {@link collectFlowRequests}; the tool-server's
 * test/flows/flow-collect-parity.test.ts holds this walk to the runner's parse.
 * `canonical` and `spelling` describe the root flow itself. Nothing is
 * collected for arguments the tool-server refuses ({@link namesValidFlow}).
 */
export async function collectFlowMembers(
  rootPath: string,
  rootBytes: Buffer,
  args: Record<string, unknown>,
  opts: PrepareFileInputsOptions
): Promise<Pick<FileInputWire, "canonical" | "spelling" | "baselineDir" | "members">> {
  if (!namesValidFlow(args)) return {};
  const canonical = await canonicalFlowPath(rootPath);
  const spelling = await classifyOnDiskSpelling(
    path.dirname(rootPath),
    path.basename(rootPath),
    FLOW_FILE_NAME_PATTERN
  );
  const collector = memberCollector(
    opts.scanOnly
      ? [path.parse(path.resolve(rootPath)).root]
      : await closureRoots(rootPath, canonical, args.project_root),
    opts
  );
  const baselineDir = collector.runBaselineDir(canonical, path.basename(rootPath, ".yaml"));
  await collector.walk([
    {
      canonical,
      text: rootBytes.toString("utf8"),
      baselineDir,
      hop: 0,
      updates: args.updateBaselines === true,
      platform: callPlatform(args),
    },
  ]);
  await collector.sendBaselines();
  return { canonical, spelling, baselineDir, members: collector.members };
}

/**
 * The step a `flow-add-step` call runs and records: its `command`, with
 * `args` parsed from the JSON text of an object, or `{}` when the call has no
 * `args`. Undefined for any other `command` or `args`: no step runs with them.
 */
function recordedStep(
  args: Record<string, unknown>
): { tool: string; args: Record<string, unknown> } | undefined {
  const { command, args: text } = args;
  if (typeof command !== "string") return undefined;
  if (text === undefined) return { tool: command, args: {} };
  if (typeof text !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = canonicalToolArgs(command, JSON.parse(text));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return { tool: command, args: parsed as Record<string, unknown> };
}

/**
 * The step of a call that sends `step` (one YAML step, as it is under
 * `steps:`), as the text of an e2e test file of that one step. JSON is YAML
 * and keeps each string as it is. Undefined for any other call, and for a
 * text that is not one step or holds itself: the tool-server refuses it
 * before anything runs.
 */
function stepLineFlowText(args: Record<string, unknown>): string | undefined {
  if (typeof args.step !== "string") return undefined;
  let value: unknown;
  try {
    value = parseYaml(args.step, { logLevel: "error" });
  } catch {
    return undefined;
  }
  if (Array.isArray(value)) {
    if (value.length !== 1) return undefined;
    value = value[0];
  }
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return JSON.stringify({ version: 2, steps: [value] });
  } catch {
    // A cyclic alias: the step holds itself.
    return undefined;
  }
}

/**
 * The project files the one step a `flow-add-step` call records makes the
 * tool-server read, as a replay of that step over a link reads them: the file
 * arguments of the step, and for a nested `flow-execute`, the flow it names
 * with the files of its run ({@link memberCollector}) and the baselines of
 * that run. The recorder also resolves the recording file
 * `<project_root>/.argent/e2e/<name>.yaml` for its real directory, and the
 * sibling `<name>.yaml` there, which a nested flow is recorded as a `run:`
 * step of only when it is the flow that ran. An `e2e_test_path` the recorder
 * rewrites to that sibling's name (it is a file in the recording's
 * directory, or in the project's other e2e test directory) is sent under its
 * own spelling too, for the recorder's on-disk
 * spelling check, and its run as the name the recorder runs it by. Nothing
 * for a call without a valid `name` and an absolute `project_root` free of
 * `..`, which the tool-server refuses, or whose
 * step does not parse. `recordingDirFor` is where the tool-server records:
 * `.argent/flows/` for one that predates `.argent/e2e/`.
 *
 * A call that sends `step` gets the same walk as a replay of that step from
 * the recording file, with the recording itself, whose real path anchors the
 * step on the tool-server. Its snapshots write their baselines, and one the
 * recording took before compares with that image, so their directory takes
 * the writes and their baselines go with their bytes. A scan finds the
 * placeholders of the e2e tests the step's `run:` steps reach.
 */
export async function collectStepMembers(
  args: Record<string, unknown>,
  opts: PrepareFileInputsOptions,
  recordingDirFor: (projectRoot: string) => string = e2eDirFor
): Promise<FileInputMember[]> {
  const { name, project_root: projectRoot } = args;
  const line = stepLineFlowText(args);
  const step = line === undefined ? recordedStep(args) : undefined;
  if (
    (line === undefined && step === undefined) ||
    typeof name !== "string" ||
    !FLOW_NAME_PATTERN.test(name) ||
    !isResolvedAbsolute(projectRoot)
  ) {
    return [];
  }
  const recording = path.join(recordingDirFor(projectRoot), `${name}.yaml`);
  const canonical = (await landing(recording)).canonical;
  const collector = memberCollector(
    opts.scanOnly
      ? [path.parse(recording).root]
      : await closureRoots(recording, canonical, projectRoot),
    opts
  );
  if (line !== undefined) {
    const baselineDir = collector.runBaselineDir(canonical, name);
    // The tool-server anchors the step on the recording's real file, and keys
    // its baselines in the directory the client names.
    if (!opts.scanOnly) {
      const self = await collector.flow(path.dirname(recording), path.basename(recording));
      self.member.baselineDir = baselineDir;
    }
    await collector.walk([
      {
        canonical,
        text: line,
        baselineDir,
        hop: 0,
        updates: false,
        platform: undefined,
        recording: true,
      },
    ]);
    await collector.sendBaselines();
    return collector.members;
  }
  if (step === undefined) return [];
  await collector.toolFiles(step);
  if (canonicalToolId(step.tool) === "e2e-execute") {
    const self = await collector.flow(path.dirname(recording), path.basename(recording));
    let runArgs = step.args;
    const named = nestedFlowTarget(runArgs);
    if (named?.kind === "e2e_test_path") {
      const stem = path.basename(named.path, ".yaml");
      const base = path.basename(named.path);
      const dir = path.resolve(path.dirname(named.path));
      const recordingDir = path.dirname(recording);
      // The project's other e2e test directory too: the recorder accepts a
      // test there as the same name, and records it by its path.
      const dirs = [recordingDir, ...e2eRunFallbackDirs(recordingDir, base)];
      if (dirs.some((d) => path.resolve(d) === dir)) {
        await collector.flow(path.dirname(named.path), base);
        runArgs = { ...runArgs, name: stem };
        delete runArgs.e2e_test_path;
      }
    }
    const target = nestedFlowTarget(runArgs);
    if (target?.kind === "name") {
      await collector.flow(path.dirname(self.member.canonical!), `${target.name}.yaml`);
      const run = await collector.nestedRun(
        target,
        0,
        runArgs.updateBaselines === true,
        callPlatform(runArgs)
      );
      if (run !== undefined) await collector.walk([run]);
    }
  }
  await collector.sendBaselines();
  return collector.members;
}

/**
 * The args of an `e2e-execute` or `e2e-read-prerequisite` call by `name` for a
 * tool-server that predates `.argent/e2e/`: its `flow_file` spec has no
 * `paths`, so it reads only `.argent/flows/`. When the test is in
 * `.argent/e2e/`, the call names it by `e2e_test_path` instead, as `argent e2e
 * run` does. Any other call is returned unchanged.
 */
export async function nameToE2ePathForOlderServer(
  tool: string,
  fileInputs: readonly FileInputSpec[] | undefined,
  args: unknown
): Promise<unknown> {
  const id = canonicalToolId(tool);
  if (id !== "e2e-execute" && id !== "e2e-read-prerequisite") return args;
  const spec = fileInputs?.find((s) => s.target === "flow_file");
  if (spec === undefined || spec.kind !== "file" || spec.paths?.length) return args;
  const target = nestedFlowTarget(args);
  if (target?.kind !== "name") return args;
  const picked = await pickE2eFile(target.paths);
  if (!picked.exists || picked.legacy) return args;
  const { name: _name, ...rest } = args as Record<string, unknown>;
  return { ...rest, e2e_test_path: picked.path };
}

/**
 * `args` for a tool-server that predates a param rename, which lists the tool
 * (`meta`) with the param under its former name only: that param under the
 * former name. Any other call is returned unchanged.
 */
export function formerParamsForOlderServer(
  meta: { name: string; inputSchema: Record<string, unknown> },
  args: unknown
): unknown {
  const listed = meta.inputSchema.properties;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  if (typeof listed !== "object" || listed === null) return args;
  const record = args as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  for (const [former, current] of Object.entries(toolParamAliases(meta.name))) {
    if (record[current] === undefined || current in listed || !(former in listed)) continue;
    out ??= { ...record };
    out[former] = out[current];
    delete out[current];
  }
  return out ?? args;
}

/**
 * The args of an `e2e-add-step` call for a tool-server that predates the
 * rename, which lists the tool as `flow-add-step` (`listedId` is the id it
 * lists a tool under): `command` by that id, so `e2e-execute` reaches its
 * `flow-execute`. Such a tool-server records into, and runs a nested test
 * from, `.argent/flows/` only, so a nested test named by `name` that is in
 * `.argent/e2e/` is refused here, before anything runs. Any other call is
 * returned unchanged.
 */
export async function stepForOlderServer(
  args: unknown,
  listedId: (tool: string) => string | undefined
): Promise<unknown> {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  const record = args as Record<string, unknown>;
  if (typeof record.command !== "string") return args;
  const command = listedId(record.command) ?? record.command;
  const step = recordedStep({ ...record, command });
  const target =
    step && canonicalToolId(step.tool) === "e2e-execute" && nestedFlowTarget(step.args);
  if (target && target.kind === "name") {
    const picked = await pickE2eFile(target.paths);
    if (picked.exists && !picked.legacy) {
      throw new Error(
        `Cannot record a nested ${record.command} of "${target.name}": the tool-server runs an ` +
          `older argent that records and runs nested e2e tests only from .argent/flows/, and ` +
          `"${target.name}" is ${picked.path}. Upgrade the tool-server to record it, or run it ` +
          `with e2e-execute outside the recording.`
      );
    }
  }
  return command === record.command ? args : { ...record, command };
}

/**
 * The warning an `e2e-execute` or `e2e-read-prerequisite` call by `name` owes
 * when the test it runs hides a legacy test of the same name
 * ({@link e2eShadowWarning}). A tool-server that reads the test in place
 * returns it; over a link, or to a tool-server that predates `.argent/e2e/`,
 * the client picks the file and owes it instead. A relative `project_root` is
 * resolved as the file input sends it ({@link callerPath}).
 */
export async function e2eShadowWarningFor(
  tool: string,
  args: unknown
): Promise<string | undefined> {
  const id = canonicalToolId(tool);
  if (id !== "e2e-execute" && id !== "e2e-read-prerequisite") return undefined;
  const root = (args as { project_root?: unknown } | null)?.project_root;
  const target = nestedFlowTarget(
    typeof root === "string" ? { ...(args as object), project_root: callerPath(root) } : args
  );
  if (target?.kind !== "name") return undefined;
  const picked = await pickE2eFile(target.paths);
  return picked.shadowed === undefined ? undefined : e2eShadowWarning(picked.path, picked.shadowed);
}
