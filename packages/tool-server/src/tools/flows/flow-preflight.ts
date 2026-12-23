import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  canonicalFlowPath,
  canonicalToolArgs,
  canonicalToolId,
  classifyOnDiskSpelling,
  describeParamIssues,
  FAILURE_CODES,
  getFailureSignal,
  MAX_RUN_DEPTH,
  nestedFlowTarget,
  pickE2eFile,
  ToolParamAliasError,
  toolParamAliases,
  type FailureCode,
  type NestedFlowTarget,
  type ToolDefinition,
} from "@argent/registry";
import {
  blockSteps,
  chromiumLaunchSpec,
  escapeInline,
  flowNameCasingError,
  flowPathCasingError,
  holdsReferenceMarker,
  hostFileArgumentStat,
  intoStep,
  parseFlow,
  parseFlowCollecting,
  precedesLeadingLaunch,
  runTargetName,
  secretVarProblem,
  unknownToolMessage,
  unsetVarProblem,
  usesDevices,
  type FlowFile,
  type FlowStep,
  type Launch,
  type StepLevel,
} from "./flow-utils";
import {
  resolveRunTarget,
  resolveSavedTest,
  type ProjectAccess,
  type ResolvedFlowFile,
} from "./project-access";
import { locateScript, typeScriptScriptRefusal } from "./flow-script-step";
import { mergeScriptEnv } from "./script/flow-script-executor";
import type { FlowVars } from "./flow-vars";
import { DEVICE_BIND_KEYS, DEVICE_BIND_LIST_KEYS } from "./flow-device-keys";
import { bindDeviceArgsTo, stepOutsideDeviceBlocks } from "./flow-device";

/** The input schemas of a tool a `tool:` step can call. */
type CallableTool = Pick<ToolDefinition, "inputSchema" | "zodSchema">;

/** A tool's input schemas by tool id, or undefined for a tool this tool-server lacks. */
export type ToolSchemaLookup = (tool: string) => CallableTool | undefined;

interface LeadingLaunchEnv {
  schemas: ToolSchemaLookup;
  project: ProjectAccess;
}

/**
 * Yield every parsed step, recursing into a block directive's children through
 * {@link blockSteps}: this is the sole feeder of
 * `assertUploadSelfContained`, so a block absent from the recursion would
 * carry an uploaded flow's nested `run:`, `script:` or `snapshot` past the
 * preflight.
 *
 * Each step arrives with its AUTHORED position - its place in the file as
 * written, every entry counted, `echo` included. A pre-run refusal has no report
 * line to point at, so the file is the one thing its reader can count against;
 * the CLI and MCP renderers number differently again, and already disagree with
 * each other. {@link refusedArgReason} says which counting its number uses.
 *
 * A `run:` target is deliberately not followed: the fragment resolves at run
 * time, so reading it here would duplicate that lookup.
 * `execRunStep` repeats the pass where the fragment loads.
 */
export function* walkSteps(
  steps: FlowStep[],
  within = "",
  levels: StepLevel[] = [],
  label = "step"
): Generator<{ step: FlowStep; where: string; at: StepLevel[] }> {
  for (const [i, step] of steps.entries()) {
    const where = `${label} ${i + 1}${within}`;
    const at = [...levels, { step: i + 1 }];
    yield { step, where, at };
    const inner = blockSteps(step);
    if (inner) {
      yield* walkSteps(
        inner,
        ` of the ${step.kind}: block at ${where}`,
        intoStep(at, step.kind === "device" ? { device: step.device } : { [step.kind]: true })
      );
    }
  }
}

/** {@link walkSteps} over a file's `steps:`, then its `shutdown:`. */
export function* walkFlow(
  flow: FlowFile,
  within = "",
  levels: StepLevel[] = []
): Generator<{ step: FlowStep; where: string; at: StepLevel[] }> {
  yield* walkSteps(flow.steps, within, levels);
  if (!flow.shutdown) return;
  for (const visit of walkSteps(flow.shutdown, within, levels, "shutdown step")) {
    const at = [...visit.at];
    at[levels.length] = { ...at[levels.length]!, shutdown: true };
    yield { ...visit, at };
  }
}

/**
 * A key a tool refuses reaching it through a `tool:` step: a retired key, with
 * the guidance that tool declares, or one the tool does not take at all.
 */
interface RefusedArgUse {
  where: string;
  tool: string;
  key: string;
  guidance?: string;
}

/**
 * The guidance a schema property carries if - and only if - it is a RETIRED
 * field, else undefined (an empty string is retired with no guidance).
 *
 * A retired field is declared `z.never().optional()`, which serializes to a
 * `not: {}` with no `type`. Matched by SHAPE and never by field name, so a key
 * retired on any tool later is refused with no edit here - the same test
 * `isRetiredField` applies on the CLI's flag paths.
 */
function retiredKeyGuidance(prop: unknown): string | undefined {
  const schema = prop as { not?: Record<string, unknown>; description?: string } | undefined;
  if (!schema?.not || Object.keys(schema.not).length > 0) return undefined;
  // Minus the "Retired: " label - every caller already says retired.
  return (schema.description ?? "").replace(/^Retired:\s*/, "");
}

/** The device keys the runner binds to the run device, whatever a `tool:` step wrote. */
const BOUND_KEYS: readonly string[] = [...DEVICE_BIND_KEYS, ...DEVICE_BIND_LIST_KEYS];

/** The device key run-sequence binds in each of its steps; it forwards the others as written. */
const SEQUENCE_BOUND_KEYS: readonly string[] = ["udid"];

/** The schema properties a tool declares. */
function argProps(def: CallableTool): Record<string, unknown> {
  return (def.inputSchema?.properties ?? {}) as Record<string, unknown>;
}

/**
 * Is `key` one `invokeTool` refuses as unknown: not declared, not a former
 * name the tool still takes, not a device key the caller binds (`bound`), on a
 * schema with no catchall of its own.
 */
function isUnknownArg(
  def: CallableTool,
  tool: string,
  key: string,
  bound: readonly string[]
): boolean {
  if (def.zodSchema?.def.catchall?._zod.def.type !== "never") return false;
  if (bound.includes(key)) return false;
  return !Object.hasOwn(argProps(def), key) && !Object.hasOwn(toolParamAliases(tool), key);
}

/**
 * Nested `unrecognized_keys` issues from the tool's own Zod schema, so
 * preflight and `invokeTool` share one source of truth. Top-level unknown keys
 * are checked separately above (where former param names, bound device keys,
 * and retired-field guidance live).
 */
function* nestedUnrecognizedKeysIn(
  def: CallableTool,
  args: Record<string, unknown>
): Generator<string> {
  const parsed = def.zodSchema?.safeParse(args);
  if (!parsed || parsed.success) return;
  for (const issue of parsed.error.issues) {
    if (issue.code !== "unrecognized_keys" || issue.path.length === 0) continue;
    const prefix = issue.path.join(".");
    for (const k of (issue as { keys?: readonly string[] }).keys ?? []) {
      yield `${prefix}.${k}`;
    }
  }
}

/**
 * The retired keys in one invocation's args, and the unknown ones unless
 * `bound` is undefined.
 */
function* refusedArgsIn(
  def: CallableTool,
  tool: string,
  args: Record<string, unknown>,
  where: string,
  bound: readonly string[] | undefined
): Generator<RefusedArgUse> {
  const props = argProps(def);
  for (const key of Object.keys(args)) {
    const guidance = retiredKeyGuidance(props[key]);
    if (guidance !== undefined) yield { where, tool, key, guidance };
    else if (bound && isUnknownArg(def, tool, key, bound)) yield { where, tool, key };
  }
  if (bound) {
    for (const nestedKey of nestedUnrecognizedKeysIn(def, args)) {
      yield { where, tool, key: nestedKey };
    }
  }
}

/**
 * The tool invocations a `tool:` step's args carry inline, each with the
 * position naming it. Matched by SHAPE - a `{ tool, args }` entry, in an arg's
 * array (run-sequence's `steps`) or as an arg itself - never by the carrying
 * tool's name.
 *
 * Only under a key the carrying tool DECLARES: an undeclared key is itself
 * the refusal, or a schema with a catchall passes it through unread, so the
 * invocation it looks like is never made.
 *
 * One level only: those args are forwarded verbatim to the named tool, and no
 * tool that batches others allows a batching tool among them.
 */
function* nestedInvocations(
  props: Record<string, unknown>,
  args: Record<string, unknown>
): Generator<{ tool: string; args: Record<string, unknown>; at: string }> {
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(props, key)) continue;
    const entries = Array.isArray(value) ? value : [value];
    for (const [i, entry] of entries.entries()) {
      const call = entry as { tool?: unknown; args?: unknown } | null | undefined;
      if (typeof call?.tool !== "string") continue;
      if (typeof call.args !== "object" || call.args === null || Array.isArray(call.args)) continue;
      yield {
        tool: call.tool,
        args: call.args as Record<string, unknown>,
        at: Array.isArray(value) ? `step ${i + 1}` : `\`${key}\``,
      };
    }
  }
}

/**
 * The retired or unknown keys the raw `tool:` steps in these steps pass - in
 * their own args, or in an invocation those args carry inline (a recorded
 * run-sequence batch).
 *
 * The typed directives refuse a retired spelling at parse time (`swipe.settle`),
 * but a recorded `tool:` step carries its args opaquely - the parser knows no
 * tool schemas - so the same key reached `registry.invokeTool` and failed only
 * there, with every earlier step already run against the device. Callers use
 * this to move that refusal to load time.
 *
 * An unknown key is looked for inline only in run-sequence's steps, the one
 * carrier known to dispatch them: elsewhere a `{ tool, args }` object is plain
 * data, not a nested tool dispatch.
 *
 * An unknown tool is skipped: that step already fails on its own, with a better
 * message than a missing schema could produce here.
 */
function* refusedToolArgs(schemas: ToolSchemaLookup, flow: FlowFile): Generator<RefusedArgUse> {
  for (const { step, where } of walkFlow(flow)) {
    if (step.kind !== "tool") continue;
    const def = schemas(step.name);
    if (!def) continue;
    yield* refusedArgsIn(def, step.name, step.args, where, BOUND_KEYS);
    const dispatches = canonicalToolId(step.name) === "run-sequence";
    for (const call of nestedInvocations(argProps(def), step.args)) {
      const nestedDef = schemas(call.tool);
      if (!nestedDef) continue;
      // Spelled like walkSteps' block position, so both nestings read alike:
      // "step 1 of the run-sequence step at step 2".
      yield* refusedArgsIn(
        nestedDef,
        call.tool,
        call.args,
        `${call.at} of the ${step.name} step at ${where}`,
        dispatches ? SEQUENCE_BOUND_KEYS : undefined
      );
    }
  }
}

/** The first of {@link refusedToolArgs}: the one a run refuses the file over. */
function findRefusedToolArg(schemas: ToolSchemaLookup, flow: FlowFile): RefusedArgUse | undefined {
  for (const use of refusedToolArgs(schemas, flow)) return use;
  return undefined;
}

/**
 * The refusal text for {@link findRefusedToolArg}'s hit, shared by both callers.
 * The position carries its counting rule, since "step 2" alone is ambiguous: the
 * CLI renderers would call that same step step 1 (see {@link walkSteps}).
 * Qualified once at the end of `use.where`, not once per nesting level.
 */
function refusedArgReason(use: RefusedArgUse): string {
  const where = `${use.where} as written (echo included)`;
  if (use.guidance === undefined) {
    return `${where} passes \`${escapeInline(use.key)}\`, a key ${escapeInline(use.tool)} does not take: remove it`;
  }
  return `${where} passes ${use.tool}'s retired \`${use.key}\` key${use.guidance ? `: ${use.guidance}` : ""}`;
}

/**
 * The refusal for the first `script:` step in these steps that this host cannot
 * run, or undefined: a TypeScript file, on a Node.js that does not run
 * TypeScript (see `typeScriptScriptRefusal`).
 *
 * Nothing a step does changes that answer, so it is asked before any of them
 * runs, a `when:` block's included. Left to the step, the refusal lands after
 * earlier steps have seeded data and driven the device, and a step under a
 * `when:` guard passes or errors by the branch the device happens to take.
 */
async function findUnrunnableScript(flow: FlowFile): Promise<string | undefined> {
  for (const { step } of walkFlow(flow)) {
    if (step.kind !== "script") continue;
    const refusal = await typeScriptScriptRefusal(step.path);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}

/**
 * Why a loaded `run:` fragment is refused before any of its steps runs, or
 * undefined: the root flow's load-time gates, applied to the fragment at the
 * only moment its steps exist. One function for both callers:
 * `execRunStep`, which charges the refusal to the `run:` step, and
 * {@link scanLeadingLaunch}, which must not follow a launch into a fragment
 * the executor refuses.
 */
export async function fragmentLoadRefusal(
  schemas: ToolSchemaLookup,
  fragment: FlowFile,
  target: string
): Promise<string | undefined> {
  const shown = escapeInline(target);
  if (usesDevices(fragment)) return fragmentDevicesReason(target);
  const refusedArg = findRefusedToolArg(schemas, fragment);
  if (refusedArg) return `fragment "${shown}" ${refusedArgReason(refusedArg)}`;
  const unrunnableScript = await findUnrunnableScript(fragment);
  return unrunnableScript ? `fragment "${shown}" cannot run. ${unrunnableScript}` : undefined;
}

/**
 * Why the `run:` fragment `target`, which declares devices, is refused.
 * When another fragment runs it, `chain` lists the display names from the
 * root test to it, since `target` is spelled as that fragment wrote it.
 */
function fragmentDevicesReason(target: string, chain?: string[]): string {
  const via = chain ? `, reached through ${chain.join(" → ")},` : "";
  return `fragment "${escapeInline(target)}"${via} declares devices. A run: fragment runs on the device of the block that runs it, so it cannot declare devices or hold device blocks`;
}

/** Every {@link refusedToolArgs} hit in a `run:` fragment, as `e2e-check` reports them. */
function fragmentArgRefusals(
  schemas: ToolSchemaLookup,
  fragment: FlowFile,
  target: string
): string[] {
  const shown = escapeInline(target);
  return [...refusedToolArgs(schemas, fragment)].map(
    (use) => `fragment "${shown}" ${refusedArgReason(use)}`
  );
}

/**
 * One `run:` chain entry: the cycle guard compares canonical (realpath'd)
 * paths; error messages render the human-readable display names.
 */
export interface RunStackEntry {
  canonical: string;
  display: string;
}

/**
 * `runDisplayName` against a root name rather than a scope, so
 * {@link scanLeadingLaunch} — which walks the same chain before any scope
 * exists — attributes a hop exactly as the executor will.
 */
export function runDisplayFor(target: string, rootDisplay: string): string {
  const stem = runTargetName(target);
  if (stem !== rootDisplay) return stem;
  // Parse guarantees the target ends in lowercase ".yaml", so slicing the
  // extension off never truncates a real path segment.
  const spelled = target.slice(0, -".yaml".length);
  return spelled === stem ? `./${stem}` : escapeInline(spelled);
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Why a run is refused. `cycleAt` is the stack index a cycle closes on, and
 * `tooDeep` marks a stack past {@link MAX_RUN_DEPTH}.
 */
export interface RunRefusal {
  refusal: string;
  cycleAt?: number;
  tooDeep?: true;
}

/**
 * A `run:` target resolved against the top of `stack` and passed through
 * `execRunStep`'s guards (cycle, depth, on-disk casing), or the reason that
 * fails the `run:` step. `display` names the fragment in reports.
 */
export async function guardRunHop(
  project: ProjectAccess,
  stack: RunStackEntry[],
  rootDisplay: string,
  target: string
): Promise<RunRefusal | { hop: ResolvedFlowFile; display: string }> {
  // Reasons quote the target escaped. A YAML error keeps its line breaks (its
  // code frame is multi-line); a file system error quotes the path, so it is
  // escaped.
  const shown = escapeInline(target);
  const display = runDisplayFor(target, rootDisplay);

  // One resolution through the project seam: on this host, or in the files
  // the client sent with an uploaded flow (a member carries its text, which
  // `read` in {@link loadRunHop} hands over). A target the client did not send fails this
  // step with the reason.
  let hop: ResolvedFlowFile;
  try {
    hop = await resolveRunTarget(project, path.dirname(stack[stack.length - 1]!.canonical), target);
  } catch (err) {
    return { refusal: `could not load fragment "${shown}": ${escapeInline(errMsg(err))}` };
  }
  const { canonical, spelling } = hop;

  // The cycle guard deliberately runs before the depth guard. A loop that
  // happens to close on the MAX_RUN_DEPTH-th hop is still a loop, and reporting
  // it as "max run depth exceeded" would send the author looking for excessive
  // nesting instead of the repeated reference — and would drop the chain, the
  // one piece of output that identifies the offending edge. The depth guard
  // immediately below still stops the recursion.
  const cycleAt = stack.findIndex((entry) => entry.canonical === canonical);
  if (cycleAt !== -1) {
    return {
      refusal: `cyclic e2e test reference: ${[...stack.map((entry) => entry.display), display].join(" → ")}`,
      cycleAt,
    };
  }

  if (stack.length >= MAX_RUN_DEPTH) {
    return { refusal: "max run depth exceeded", tooDeep: true };
  }

  // The canonical path above resolves the spelling by the FILESYSTEM's rules,
  // and a case-insensitive one (APFS, NTFS) opens a file really named
  // "frag.yaml" for `run: Frag.yaml`. Every expanded step is then attributed to
  // a fragment no directory entry carries, and the identical tree fails with
  // ENOENT on a case-sensitive volume (Linux CI). Only a case-folded verdict
  // refuses: a basename matching nothing at all is an ordinary missing fragment,
  // which the read's own ENOENT reports far better, and an unreadable listing
  // vouches for nothing so it must refuse nothing.
  const suppliedBase = path.posix.basename(target);
  if (spelling.state === "case_folded") {
    // Quote a replacement target only when parseRunTarget would accept one —
    // `addressable` tests the same FLOW_FILE_NAME_PATTERN that gate applies —
    // keeping the target's own directory prefix so the hint is a line the author
    // can paste. An on-disk ".YAML" is reachable by no run: target at all, so
    // that fork asks for the rename it really needs.
    const recovery = spelling.addressable
      ? `reference it as "${escapeInline(target.slice(0, target.length - suppliedBase.length))}${spelling.actual}"`
      : `rename "${spelling.actual}" to "${suppliedBase}" to compose it — e2e test files must be ` +
        `lowercase .yaml`;
    return {
      refusal:
        `mis-cased fragment reference "${shown}": no directory entry is named "${suppliedBase}" ` +
        `(this filesystem matched it case-insensitively to "${spelling.actual}"), so the fragment ` +
        `name keying its step reports is one nothing on disk carries and a case-sensitive ` +
        `checkout could not find the file at all — ${recovery}`,
    };
  }
  return { hop, display };
}

/**
 * The fragment a {@link guardRunHop} hop names, read and parsed, or the reason
 * that fails the `run:` step.
 */
export async function loadRunHop(
  hop: ResolvedFlowFile,
  target: string
): Promise<{ refusal: string } | { fragment: FlowFile }> {
  const read = await readRunHop(hop, target);
  if ("refusal" in read) return read;
  try {
    return { fragment: parseFlow(read.text) };
  } catch (err) {
    return { refusal: fragmentParseRefusal(target, err) };
  }
}

function fragmentParseRefusal(target: string, err: unknown): string {
  return `could not load fragment "${escapeInline(target)}": ${errMsg(err)}`;
}

/** The text of the fragment a {@link guardRunHop} hop names, or the reason it cannot be read. */
async function readRunHop(
  hop: ResolvedFlowFile,
  target: string
): Promise<{ refusal: string } | { text: string }> {
  const shown = escapeInline(target);
  // There is deliberately NO path fence on the host read. A `run:` target is
  // reachable exactly when the tool-server user can read it, the same reach the
  // front door already grants: an operator can point e2e_test_path at any YAML on
  // the host, so restricting composition below that only breaks documented
  // layouts — a fragment shared sideways (`../shared/login.yaml`), and a flows
  // dir symlinked to a tree kept outside the project. The one route that
  // carries untrusted content, an uploaded flow, never reads from this host:
  // assertUploadSelfContained refuses its `run:` steps unless the client sent
  // their fragments, and then the resolution above is a lookup of what the
  // client resolved on its own disk, fenced to the roots the client chose: the
  // project, its .argent/flows, the root flow's directory, and the project of a
  // flow saved under .argent/flows. Over a link each layout above works alone,
  // but a sideways fragment of a flows dir symlinked outside the project lands
  // under none of those roots, so the client refuses it and the run stops
  // before step 1.
  //
  // A missing file reports the same ENOENT shape on both sides, so a reason
  // reads the same whichever machine lacked the fragment.
  let text: string | null;
  try {
    text = await hop.read();
  } catch (err) {
    return { refusal: `could not load fragment "${shown}": ${escapeInline(errMsg(err))}` };
  }
  if (text === null) {
    return {
      refusal: `could not load fragment "${shown}": ENOENT: no such file or directory, open '${escapeInline(hop.canonical)}'`,
    };
  }
  return { text };
}

/**
 * `e2e-execute`'s refusal of a nested run of `root` inside the runs `enclosing`
 * it: a cycle, or a run stack past {@link MAX_RUN_DEPTH}.
 */
export function nestedRunRefusal(
  enclosing: readonly RunStackEntry[],
  root: RunStackEntry
): RunRefusal | undefined {
  const cycleAt = enclosing.findIndex((entry) => entry.canonical === root.canonical);
  if (cycleAt !== -1) {
    return {
      refusal: `cyclic e2e test reference: ${[...enclosing, root].map((entry) => entry.display).join(" → ")}`,
      cycleAt,
    };
  }
  if (enclosing.length >= MAX_RUN_DEPTH)
    return { refusal: "max run depth exceeded", tooDeep: true };
  return undefined;
}

/** {@link scanLeadingLaunch}'s "keep scanning the parent" outcome. */
const NO_EXECUTABLE_STEP = "no-executable-step";

/**
 * The launch the RUN begins with, following a leading `run:` — a fragment whose
 * first step composes a standalone flow starts with that flow's launch, and the runner
 * has to know that before step 1 to boot a chromium app for it (and to refuse a
 * prerequisite that launch would invalidate). `flow` names the flow whose first
 * step IS the launch, so a rejection can point at the right file. Null when the
 * run doesn't begin with a launch, or when the chain can't be read (a broken
 * `run:` target is reported by `execRunStep` when it executes).
 */
export async function leadingLaunch(
  flow: FlowFile,
  stack: RunStackEntry[],
  env: LeadingLaunchEnv
): Promise<{ app: Launch; flow: string } | null> {
  // The root of this run is the top of the seed; the entries below it are
  // the runs that enclose it.
  const found = await scanLeadingLaunch(flow, stack, stack.at(-1)!.display, env);
  return found === NO_EXECUTABLE_STEP ? null : found;
}

/**
 * {@link leadingLaunch}'s recursion, plus the third outcome it needs internally:
 * {@link NO_EXECUTABLE_STEP} — this flow, and everything its leading `run:`s
 * pulled in, contribute no executable step. That is not a reason to give up on
 * the run: `execRunStep` inlines such a fragment and carries straight on
 * to the *parent's* next step, so the scan resumes there too. Abandoning the
 * whole scan instead would make `[run: <echo-only frag>, run: <e2e>]` look
 * launch-free while the run really does launch first thing — the chromium hoist
 * would skip and the prerequisite guard would wave through a run that destroys
 * the state it just asked the caller to establish.
 *
 * The walk below IS the executor's, run ahead of time: it takes the same
 * `runStack` (seeded with the enclosing runs and the root flow) and the same
 * `rootDisplay` the hops are named against, and resolves each hop through the same
 * {@link ProjectAccess.resolveFlowFile} `execRunStep` uses, then applies
 * the same cycle, depth, and on-disk-casing guards and the same load-time
 * gates ({@link fragmentLoadRefusal}). A chain the executor refuses never
 * reaches its launch, so any hop it would error on stays `null` (give up)
 * here, never transparent. Anything unreadable is `null` too — a fragment the
 * client did not send included: the executor reports that when it executes
 * the step. A leading `device:` block is read through, as its first steps run
 * first.
 */
async function scanLeadingLaunch(
  flow: FlowFile,
  stack: RunStackEntry[],
  rootDisplay: string,
  env: LeadingLaunchEnv
): Promise<{ app: Launch; flow: string } | typeof NO_EXECUTABLE_STEP | null> {
  const top = stack[stack.length - 1]!;
  for (const step of flow.steps) {
    if (precedesLeadingLaunch(step)) continue;
    if (step.kind === "device") {
      const inner = await scanLeadingLaunch(
        { ...flow, steps: step.steps },
        stack,
        rootDisplay,
        env
      );
      if (inner !== NO_EXECUTABLE_STEP) return inner;
      continue;
    }
    if (step.kind === "launch") return { app: step.app, flow: top.display };
    if (step.kind !== "run") return null;
    let nested: FlowFile;
    let canonical: string;
    try {
      const hop = await resolveRunTarget(env.project, path.dirname(top.canonical), step.flow);
      canonical = hop.canonical;
      if (stack.some((entry) => entry.canonical === canonical)) return null;
      if (stack.length >= MAX_RUN_DEPTH) return null;
      if (hop.spelling.state === "case_folded") return null;
      const text = await hop.read();
      if (text === null) return null;
      nested = parseFlow(text);
    } catch {
      return null;
    }
    if ((await fragmentLoadRefusal(env.schemas, nested, step.flow)) !== undefined) return null;
    const inner = await scanLeadingLaunch(
      nested,
      [...stack, { canonical, display: runDisplayFor(step.flow, rootDisplay) }],
      rootDisplay,
      env
    );
    if (inner !== NO_EXECUTABLE_STEP) return inner;
  }
  return NO_EXECUTABLE_STEP;
}

/** A root e2e test refused at load time: the failure code and text `e2e-execute` throws. */
export interface PreflightRefusal {
  code: FailureCode;
  message: string;
}

/** The {@link findRefusedToolArg} refusal of the root e2e test `flowName`. */
export function refusedArgRefusal(
  schemas: ToolSchemaLookup,
  flow: FlowFile,
  flowName: string
): PreflightRefusal | undefined {
  return refusedArgRefusals(schemas, flow, flowName)[0];
}

/** Every {@link refusedToolArgs} hit in the root e2e test `flowName`, as `e2e-check` reports them. */
function refusedArgRefusals(
  schemas: ToolSchemaLookup,
  flow: FlowFile,
  flowName: string
): PreflightRefusal[] {
  return [...refusedToolArgs(schemas, flow)].map((use) => ({
    code: FAILURE_CODES.FLOW_FILE_INVALID,
    message: `E2E test "${flowName}" ${refusedArgReason(use)}`,
  }));
}

/**
 * The refusal of the multi-device e2e test `flowName` when a step that acts on
 * a device stands outside every `device:` block, so no device is named for it.
 */
export function deviceBlockRefusal(
  schemas: ToolSchemaLookup,
  flow: FlowFile,
  flowName: string
): PreflightRefusal | undefined {
  const outside = stepOutsideDeviceBlocks({ getTool: schemas }, flow);
  if (!outside) return undefined;
  const names = Object.keys(flow.devices ?? {}).join(", ");
  return {
    code: FAILURE_CODES.FLOW_FILE_INVALID,
    message:
      `E2E test "${flowName}" was not run. Its ${outside.where} (counting every step as written) ` +
      (outside.scopes
        ? `scopes to devices outside a device block, so it would act on every device of the host. `
        : `acts on a device outside a device block. `) +
      `Put it in a \`device:\` block that names one of ${names}.`,
  };
}

/**
 * The refusal of the multi-device e2e test `flowName` when a `run:` step
 * reaches, through its chain of fragments, a fragment that declares devices.
 * `execRunStep` refuses that fragment only when its step loads it, after the
 * blocks before it have acted on their devices, so the chain is read here
 * first. A one-device test reads its fragments only as they load. The walk takes
 * the executor's run stack (`seed`) and resolves and guards each hop as it
 * does ({@link guardRunHop}, {@link loadRunHop}). A hop those guards refuse
 * (cycle, depth, casing) or that does not read or parse is left to the `run:`
 * step, as {@link leadingLaunch} leaves it. The other load-time refusals of
 * {@link fragmentLoadRefusal} do not stop the walk: the test fails either way.
 */
export async function devicesFragmentRefusal(
  flow: FlowFile,
  seed: RunStackEntry[],
  project: ProjectAccess,
  flowName: string
): Promise<PreflightRefusal | undefined> {
  if (!flow.devices) return undefined;
  const walk: DevicesFragmentWalk = {
    project,
    rootAt: seed.length - 1,
    rootDisplay: seed.at(-1)!.display,
    walkedAt: new Map(),
  };
  for (const { step, where } of walkFlow(flow)) {
    if (step.kind !== "run") continue;
    const reason = await devicesFragmentBehind(walk, seed, step.flow);
    if (reason === undefined) continue;
    return {
      code: FAILURE_CODES.FLOW_FILE_INVALID,
      message: `E2E test "${flowName}" was not run. Its ${where} (counting every step as written) cannot run: ${reason}.`,
    };
  }
  return undefined;
}

/** What one {@link devicesFragmentRefusal} call shares across the fragments it reads. */
interface DevicesFragmentWalk {
  project: ProjectAccess;
  /** The root test's index in every run stack of the walk. */
  rootAt: number;
  rootDisplay: string;
  /** The shallowest stack length each fragment, by canonical path, was walked at. */
  walkedAt: Map<string, number>;
}

/**
 * Why the fragment `target`, run from the top of `stack`, or a fragment its
 * own `run:` steps reach, is refused for declaring devices, or undefined.
 */
async function devicesFragmentBehind(
  walk: DevicesFragmentWalk,
  stack: RunStackEntry[],
  target: string
): Promise<string | undefined> {
  const guarded = await guardRunHop(walk.project, stack, walk.rootDisplay, target);
  if ("refusal" in guarded) return undefined;
  const { hop, display } = guarded;
  // A fragment resolves its `run:` targets from its own directory, so a walk
  // at a stack no shallower than an earlier one finds nothing new. Only two
  // guards depend on the stack: a cycle closes on a fragment already walked,
  // and the depth guard refuses more the deeper the stack is.
  const walkedAt = walk.walkedAt.get(hop.canonical);
  if (walkedAt !== undefined && walkedAt <= stack.length) return undefined;
  walk.walkedAt.set(hop.canonical, stack.length);
  const loaded = await loadRunHop(hop, target);
  if ("refusal" in loaded) return undefined;
  if (usesDevices(loaded.fragment)) {
    if (stack.length === walk.rootAt + 1) return fragmentDevicesReason(target);
    const chain = stack.slice(walk.rootAt).map((entry) => entry.display);
    return fragmentDevicesReason(target, [...chain, display]);
  }
  const inner = [...stack, { canonical: hop.canonical, display }];
  for (const { step } of walkFlow(loaded.fragment)) {
    if (step.kind !== "run") continue;
    const reason = await devicesFragmentBehind(walk, inner, step.flow);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** The {@link findUnrunnableScript} refusal of the root e2e test `flowName`. */
export async function unrunnableScriptRefusal(
  flow: FlowFile,
  flowName: string
): Promise<PreflightRefusal | undefined> {
  const reason = await findUnrunnableScript(flow);
  if (!reason) return undefined;
  return {
    code: FAILURE_CODES.FLOW_SCRIPT_TYPESCRIPT_UNSUPPORTED,
    message: `E2E test "${flowName}" was not run. ${reason}`,
  };
}

/**
 * The refusal of the root e2e test `flowName` when a step references a var
 * that `vars`, the file's defaults under the run's own, does not set. Every
 * var is known before the first step, so this is an authoring mistake. With
 * no `platform`, a launch url var counts only when every entry needs it. A
 * multi-device test gives the platform of each name in `devicePlatforms`.
 */
export function unsetVarRefusal(
  flow: FlowFile,
  flowName: string,
  vars: FlowVars,
  platform?: string,
  devicePlatforms?: Readonly<Record<string, string>>
): PreflightRefusal | undefined {
  const problem = unsetVarProblem([...flow.steps, ...(flow.shutdown ?? [])], vars, {
    platform,
    devicePlatforms,
  });
  if (!problem) return undefined;
  return {
    code: FAILURE_CODES.FLOW_FILE_INVALID,
    message: `E2E test "${flowName}" was not run. ${problem}`,
  };
}

/**
 * Why the `run:` fragment `target` is refused when it loads: a step references
 * a var that `vars`, the fragment's defaults under its callers' and the run's,
 * does not set.
 */
export function fragmentUnsetVarProblem(
  fragment: FlowFile,
  target: string,
  vars: FlowVars,
  platform?: string
): string | undefined {
  return unsetVarProblem([...fragment.steps, ...(fragment.shutdown ?? [])], vars, {
    label: `Fragment "${escapeInline(target)}" step`,
    platform,
  });
}

/**
 * Does this leading launch declare a chromium target — i.e. would the
 * {@link pinnedToChromium} exemption be any use to the caller staring at the
 * refusal? Pinned to an instance, a launch naming no chromium app doesn't
 * attach, it errors ({@link noChromiumAppReason}), so an ios/android/vega-only
 * launch must not advertise the pin. A multi-platform map counts: pinning is
 * what picks chromium out of it (only the *boot* hoist demands an unambiguous
 * one). A bare string names no platform and is the native bundle-id shape, so it
 * counts under `--platform chromium` alone.
 */
function chromiumPinnable(app: Launch, platform: string | undefined): boolean {
  if (typeof app === "string") return platform === "chromium";
  return chromiumLaunchSpec(app) !== null;
}

/**
 * The refusal of a root e2e test `flowName` that declares `executionPrerequisite`
 * while its leading `run:` chain reaches a launch ({@link leadingLaunch}).
 * `platform` is the run's `--platform`.
 */
export async function leadingLaunchRefusal(
  flow: FlowFile,
  seed: RunStackEntry[],
  env: LeadingLaunchEnv,
  flowName: string,
  platform: string | undefined
): Promise<PreflightRefusal | undefined> {
  const leading = await leadingLaunch(flow, seed, env);
  if (!leading) return undefined;
  // Offer the pin only where it is a real way out (see
  // chromiumPinnable): the guard also fires for unpinned runs of every
  // platform and for pinned native ones, and sending the caller of an
  // android flow after a chromium id would only misdirect.
  // A multi-device test takes no plain device to pin.
  const pinRemedy =
    !flow.devices && chromiumPinnable(leading.app, platform)
      ? ` Or pin the run to a chromium instance you have already brought to that state (--device chromium-cdp-<port>), where the leading launch only attaches.`
      : "";
  return {
    code: FAILURE_CODES.FLOW_E2E_HAS_PREREQUISITE,
    message: `An e2e test whose leading run: chain reaches a launch step must not declare executionPrerequisite — it launches its own app and controls its start state. Drop the leading launch in "${leading.flow}" to make it a fragment, or drop executionPrerequisite from "${flowName}".${pinRemedy}`,
  };
}

/** One problem `e2e-check` reports; `code` is the failure code `e2e-execute` would give. */
export interface CheckProblem {
  at?: StepLevel[];
  code?: string;
  message: string;
}

/** The device id the check binds in place of the run device. */
const CHECK_DEVICE_ID = "e2e-check-device";

/**
 * Why `registry.invokeTool` would refuse a `tool:` step's args, with its text,
 * after the runner binds the device keys. A retired or unknown key is left to
 * {@link refusedToolArgs}, and an arg holding a var or output reference is
 * not judged: its value, and a whole reference's JSON type, are known only
 * when the step runs.
 */
function toolArgsRefusal(
  tool: string,
  def: CallableTool,
  stepArgs: Record<string, unknown>
): string | undefined {
  const toolId = canonicalToolId(tool);
  let args: Record<string, unknown>;
  try {
    args = { ...canonicalToolArgs(toolId, stepArgs) };
  } catch (err) {
    if (!(err instanceof ToolParamAliasError)) throw err;
    return `Invalid params for tool "${toolId}": ${err.message}`;
  }
  const props = argProps(def);
  for (const key of Object.keys(args)) {
    if (
      retiredKeyGuidance(props[key]) !== undefined ||
      isUnknownArg(def, toolId, key, BOUND_KEYS)
    ) {
      delete args[key];
    }
  }
  args = bindDeviceArgsTo(def.inputSchema, CHECK_DEVICE_ID, args);
  const parsed = def.zodSchema?.safeParse(args);
  if (!parsed || parsed.success) return undefined;
  const issues = parsed.error.issues.filter((issue) => {
    if (issue.code === "unrecognized_keys") return false;
    const key = String(issue.path[0]);
    if (BOUND_KEYS.includes(key)) return false;
    const value = args[key];
    return !holdsReferenceMarker(typeof value === "string" ? value : (JSON.stringify(value) ?? ""));
  });
  if (issues.length === 0) return undefined;
  return `Invalid params for tool "${toolId}": ${describeParamIssues({ issues }, args)}`;
}

/**
 * Why one step fails when it runs, for what can be told without a device: a
 * tool this tool-server does not offer, args its tool refuses, a missing
 * script file, or a var holding a secret where a secret cannot go. `flowDir`
 * is the directory of the file the step is in.
 */
async function stepProblem(
  walk: CheckWalk,
  step: FlowStep,
  flowDir: string,
  vars: VarScope | undefined
): Promise<string | undefined> {
  if (step.kind === "script") {
    const located = await locateScript(flowDir, step.path);
    return "refused" in located ? located.refused.reason : undefined;
  }
  if (step.kind !== "tool") return vars && secretVarProblem(step, scopeVars(vars));
  const def = walk.schemas(step.name);
  return def
    ? toolArgsRefusal(step.name, def, step.args)
    : unknownToolMessage(step.name, walk.callableTools());
}

/**
 * The vars where a walk is, as a run keeps them: the test files' defaults
 * (a fragment's own fill only the names its callers leave unset) and the
 * run's own. A walk has none in a nested test whose `vars` argument is a
 * reference, known only when the step runs, and judges no var there.
 */
interface VarScope {
  fileVars: FlowVars;
  runVars: FlowVars;
}

/** The vars in effect in `scope`: the test files' defaults, under the run's own. */
function scopeVars(scope: VarScope): FlowVars {
  return mergeScriptEnv(scope.fileVars, scope.runVars);
}

/**
 * The run's own vars of the test a `tool: e2e-execute` step runs: its `vars`
 * argument, or undefined when the step resolves it from a reference. A value
 * that holds a reference still sets its name.
 */
function nestedRunVars(args: Record<string, unknown>): FlowVars | undefined {
  const { vars } = args;
  if (vars === undefined) return {};
  if (typeof vars !== "object" || vars === null || Array.isArray(vars)) return undefined;
  if (!Object.values(vars).every((value) => typeof value === "string")) return undefined;
  return mergeScriptEnv(vars as FlowVars);
}

/** What one {@link checkFlow} call shares across the files it follows. */
interface CheckWalk {
  schemas: ToolSchemaLookup;
  /** The tools a `tool:` step can name, for the suggestion on one that names none. */
  callableTools: () => readonly string[];
  project: ProjectAccess;
  /** The deepest stack length each `<reach>:<canonical path>` was walked at. */
  reached: Map<string, number>;
  problems: CheckProblem[];
}

function report(
  walk: Pick<CheckWalk, "problems">,
  at: StepLevel[] | undefined,
  message: string,
  code?: string
): void {
  walk.problems.push({
    ...(at !== undefined && { at }),
    ...(code !== undefined && { code }),
    message,
  });
}

/**
 * The flow in `text`, or undefined after reporting each bad step under
 * `prefix` (unless `quiet`), with its code when `withCode`. A file error
 * throws.
 */
function parseReported(
  walk: Pick<CheckWalk, "problems">,
  text: string,
  {
    prefix,
    quiet = false,
    withCode = false,
  }: { prefix: StepLevel[]; quiet?: boolean; withCode?: boolean }
): FlowFile | undefined {
  const parsed = parseFlowCollecting(text);
  if ("flow" in parsed) return parsed.flow;
  if (quiet) return undefined;
  for (const { at, error } of parsed.stepErrors) {
    const code = withCode ? getFailureSignal(error)?.error_code : undefined;
    report(walk, [...prefix, ...at], errMsg(error), code);
  }
  return undefined;
}

/**
 * Whether to walk a file reached this way at stack length `depth`: always the
 * first time, and again when deeper, where its own `run:` chains can pass
 * {@link MAX_RUN_DEPTH}.
 */
function reach(
  walk: CheckWalk,
  kind: "test" | "fragment",
  canonical: string,
  depth: number
): "first" | "deeper" | undefined {
  const key = `${kind}:${canonical}`;
  const deepest = walk.reached.get(key);
  if (deepest !== undefined && depth <= deepest) return undefined;
  walk.reached.set(key, depth);
  return deepest === undefined ? "first" : "deeper";
}

/**
 * The stack index of the file a walk revisits deeper (`floor`), or undefined
 * on a first walk, for its child reached as `visit`.
 */
function childFloor(
  floor: number | undefined,
  visit: "first" | "deeper",
  stack: RunStackEntry[]
): number | undefined {
  return visit === "first" ? undefined : (floor ?? stack.length);
}

/**
 * Whether a refusal is new in a walk that revisits the file at stack index
 * `floor`: only a run past the depth limit, or a cycle closing below it.
 */
function isNewRefusal(floor: number | undefined, refusal: RunRefusal): boolean {
  return (
    floor === undefined ||
    refusal.tooDeep === true ||
    (refusal.cycleAt !== undefined && refusal.cycleAt < floor)
  );
}

/**
 * The checks `e2e-execute` runs on the test it is called for, then the files
 * its steps reach. A nested test's problems go on the step `edge.at` that runs
 * it, without a code: there they fail only that step. A revisit (`floor` set)
 * only follows the references. `runVars` are the run's own vars, undefined
 * when they are known only when the step that runs the test does.
 */
async function checkTest(
  walk: CheckWalk,
  flow: FlowFile,
  flowName: string,
  stack: RunStackEntry[],
  runVars: FlowVars | undefined,
  edge?: { at: StepLevel[]; prefix: StepLevel[] },
  floor?: number
): Promise<void> {
  const vars = runVars && { fileVars: mergeScriptEnv(flow.vars), runVars };
  if (floor !== undefined) {
    return followReferences(walk, flow, stack, flowName, edge?.prefix ?? [], vars, floor);
  }
  const refusals = [
    deviceBlockRefusal(walk.schemas, flow, flowName),
    ...refusedArgRefusals(walk.schemas, flow, flowName),
    await unrunnableScriptRefusal(flow, flowName),
    vars && unsetVarRefusal(flow, flowName, scopeVars(vars)),
    flow.executionPrerequisite
      ? await leadingLaunchRefusal(
          flow,
          stack,
          { schemas: walk.schemas, project: walk.project },
          flowName,
          undefined
        )
      : undefined,
  ];
  for (const refusal of refusals) {
    if (refusal) report(walk, edge?.at, refusal.message, edge ? undefined : refusal.code);
  }
  await followReferences(walk, flow, stack, flowName, edge?.prefix ?? [], vars, undefined);
}

/**
 * Follow every `run:` and nested `tool: e2e-execute` step in `flow`,
 * `shutdown:` and `when:` blocks included. A first walk (`floor` unset) also
 * checks each step.
 */
async function followReferences(
  walk: CheckWalk,
  flow: FlowFile,
  stack: RunStackEntry[],
  rootDisplay: string,
  prefix: StepLevel[],
  vars: VarScope | undefined,
  floor: number | undefined
): Promise<void> {
  const flowDir = path.dirname(stack[stack.length - 1]!.canonical);
  for (const { step, at } of walkFlow(flow, "", prefix)) {
    if (floor === undefined) {
      const problem = await stepProblem(walk, step, flowDir, vars);
      if (problem !== undefined) report(walk, at, problem);
    }
    if (step.kind === "run") {
      await followRun(walk, step.flow, stack, rootDisplay, at, vars, floor);
    } else if (step.kind === "tool" && canonicalToolId(step.name) === "e2e-execute") {
      const target = nestedFlowTarget(step.args);
      if (target) {
        const runVars = nestedRunVars(step.args);
        await followNested(walk, step.name, target, stack, at, runVars, floor);
      }
    }
  }
}

/** A `run:` fragment gets the checks `execRunStep` makes when it loads one. */
async function followRun(
  walk: CheckWalk,
  target: string,
  stack: RunStackEntry[],
  rootDisplay: string,
  at: StepLevel[],
  vars: VarScope | undefined,
  floor: number | undefined
): Promise<void> {
  const guarded = await guardRunHop(walk.project, stack, rootDisplay, target);
  if ("refusal" in guarded) {
    if (isNewRefusal(floor, guarded)) report(walk, at, guarded.refusal);
    return;
  }
  const { hop, display } = guarded;
  const visit = reach(walk, "fragment", hop.canonical, stack.length + 1);
  if (visit === undefined) return;
  const inner = childFloor(floor, visit, stack);
  const read = await readRunHop(hop, target);
  if ("refusal" in read) {
    if (inner === undefined) report(walk, at, read.refusal);
    return;
  }
  const prefix = intoStep(at, { run: target });
  let fragment: FlowFile | undefined;
  try {
    fragment = parseReported(walk, read.text, { prefix, quiet: inner !== undefined });
  } catch (err) {
    if (inner === undefined) report(walk, at, fragmentParseRefusal(target, err));
    return;
  }
  if (fragment === undefined) return;
  const fragmentVars = vars && {
    fileVars: mergeScriptEnv(fragment.vars, vars.fileVars),
    runVars: vars.runVars,
  };
  if (inner === undefined) {
    const argRefusals = fragmentArgRefusals(walk.schemas, fragment, target);
    for (const refusal of argRefusals) report(walk, at, refusal);
    const refusal =
      argRefusals.length > 0
        ? undefined
        : ((await fragmentLoadRefusal(walk.schemas, fragment, target)) ??
          (fragmentVars && fragmentUnsetVarProblem(fragment, target, scopeVars(fragmentVars))));
    if (refusal !== undefined) report(walk, at, refusal);
  }
  await followReferences(
    walk,
    fragment,
    [...stack, { canonical: hop.canonical, display }],
    rootDisplay,
    prefix,
    fragmentVars,
    inner
  );
}

/** A nested test gets the checks `e2e-execute` makes on this host for the call the step makes. */
async function followNested(
  walk: CheckWalk,
  toolName: string,
  target: NestedFlowTarget,
  stack: RunStackEntry[],
  at: StepLevel[],
  runVars: FlowVars | undefined,
  floor: number | undefined
): Promise<void> {
  const nested = await readNestedTest(walk.project, target, toolName);
  if ("refusal" in nested) {
    if (floor === undefined) report(walk, at, nested.refusal);
    return;
  }
  const entry: RunStackEntry = { canonical: nested.canonical, display: nested.flowName };
  const nesting = nestedRunRefusal(stack, entry);
  if (nesting !== undefined) {
    if (isNewRefusal(floor, nesting)) report(walk, at, nesting.refusal);
    return;
  }
  const visit = reach(walk, "test", nested.canonical, stack.length + 1);
  if (visit === undefined) return;
  const inner = childFloor(floor, visit, stack);
  const prefix = intoStep(at, { e2e: target.kind === "name" ? target.name : target.path });
  let flow: FlowFile | undefined;
  try {
    flow = parseReported(walk, nested.text, { prefix, quiet: inner !== undefined });
  } catch (err) {
    if (inner === undefined) report(walk, at, errMsg(err));
    return;
  }
  if (flow === undefined) return;
  await checkTest(walk, flow, nested.flowName, [...stack, entry], runVars, { at, prefix }, inner);
}

/**
 * The test a nested `tool: e2e-execute` step names, found and read as
 * `e2e-execute` finds and reads it, or the reason it fails.
 */
async function readNestedTest(
  project: ProjectAccess,
  target: NestedFlowTarget,
  toolName: string
): Promise<{ refusal: string } | { canonical: string; flowName: string; text: string }> {
  // An upload names a nested test only by name: assertUploadSelfContained refuses the rest.
  if (project.mode === "client" && target.kind === "name") {
    try {
      const hop = await resolveSavedTest(project, target.paths);
      if (hop.spelling.state === "case_folded") {
        return { refusal: flowNameCasingError(target.name, hop.spelling).message };
      }
      const text = await hop.read();
      if (text === null) {
        return { refusal: `ENOENT: no such file or directory, open '${hop.canonical}'` };
      }
      return { canonical: hop.canonical, flowName: target.name, text };
    } catch (err) {
      return { refusal: errMsg(err) };
    }
  }
  let filePath: string;
  let flowName: string;
  if (target.kind === "name") {
    flowName = target.name;
    const picked = await pickE2eFile(target.paths);
    filePath = picked.path;
    const dirs = picked.exists
      ? [path.dirname(filePath)]
      : target.paths.map((candidate) => path.dirname(candidate));
    for (const dir of dirs) {
      const spelling = await classifyOnDiskSpelling(dir, `${flowName}.yaml`);
      if (spelling.state === "case_folded") {
        return { refusal: flowNameCasingError(flowName, spelling).message };
      }
    }
  } else {
    filePath = target.path;
    const stat = await hostFileArgumentStat(toolName, "e2e_test_path", filePath);
    if ("refusal" in stat) return stat;
    const spelling = await classifyOnDiskSpelling(path.dirname(filePath), path.basename(filePath));
    if (spelling.state !== "listed") {
      return { refusal: flowPathCasingError(filePath, spelling).message };
    }
    flowName = path.basename(filePath, ".yaml");
  }
  const canonical = await canonicalFlowPath(filePath);
  try {
    return { canonical, flowName, text: await fs.readFile(canonical, "utf8") };
  } catch (err) {
    return { refusal: errMsg(err) };
  }
}

/**
 * The e2e test in `text`, or the problems that keep it from parsing, each
 * with its code: one for a file error, else one for each step that does not parse.
 */
export function parseForCheck(text: string): { flow: FlowFile } | { problems: CheckProblem[] } {
  const parsing: { problems: CheckProblem[] } = { problems: [] };
  try {
    const flow = parseReported(parsing, text, { prefix: [], withCode: true });
    if (flow !== undefined) return { flow };
  } catch (err) {
    report(parsing, undefined, errMsg(err), getFailureSignal(err)?.error_code);
  }
  return parsing;
}

/**
 * The problems `e2e-execute` would refuse the e2e test for before it touches
 * a device, and those of the `run:` fragments and nested tests its steps
 * reach, collected instead of thrown, plus the steps that would fail (see
 * {@link stepProblem}). `canonical` is the test's path where `project` has it.
 * `vars` are the run's own, as `e2e-execute` takes them.
 */
export async function checkFlow(input: {
  flow: FlowFile;
  flowName: string;
  canonical: string;
  schemas: ToolSchemaLookup;
  callableTools: () => readonly string[];
  project: ProjectAccess;
  vars?: FlowVars;
}): Promise<CheckProblem[]> {
  const { flow, flowName, canonical, schemas, callableTools, project, vars } = input;
  const walk: CheckWalk = { schemas, callableTools, project, reached: new Map(), problems: [] };
  reach(walk, "test", canonical, 1);
  await checkTest(walk, flow, flowName, [{ canonical, display: flowName }], mergeScriptEnv(vars));
  return walk.problems;
}
