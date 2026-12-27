import { PIECE_SEPARATOR } from "../describe/platforms/macos-desktop-labels";
import { walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { findMatches, isRef, type Query } from "./find";
import { nameOfStep, writeStep, type MacStep } from "./steps";

/** The scripts that ran in this tool-server, kept so that a task can be saved and run again without a model. */

export interface RanStep {
  /** The step with each ref replaced by the text and the role that lead to the same element. */
  step: MacStep;
  /** Why the step cannot run again. */
  problem?: string;
}

export interface RanScript {
  /** The steps that ran, up to the one that failed. */
  steps: RanStep[];
  passed: boolean;
}

const MAX_SCRIPTS = 50;
const scripts: RanScript[] = [];

export function rememberScript(script: RanScript): void {
  scripts.push(script);
  if (scripts.length > MAX_SCRIPTS) scripts.shift();
}

/** The last `count` scripts, oldest first. */
export function lastScripts(count: number): RanScript[] {
  return scripts.slice(-count);
}

/** Test seam. */
export function forgetScripts(): void {
  scripts.length = 0;
}

type Named = Pick<MacStep, "text" | "role" | "nth">;

function nodeOf(nodes: readonly LeanNode[], ref: string): LeanNode | undefined {
  let found: LeanNode | undefined;
  walkLean(nodes, (node) => {
    if (node.ref === ref) found = node;
  });
  return found;
}

function textsToFind({ label }: LeanNode): string[] {
  const pieces = label?.split(PIECE_SEPARATOR) ?? [];
  return pieces.map((piece) => piece.trim()).filter(Boolean);
}

/** The text and the role that lead to the element of a ref on this read. */
function nameOfRef(nodes: readonly LeanNode[], ref: string, use: Query["use"]): Named | undefined {
  const node = nodeOf(nodes, ref);
  if (!node) return undefined;
  const { role } = node;
  const placeOf = (text: string) =>
    findMatches(nodes, { text: text || undefined, role, use }).findIndex(
      (match) => match.node === node
    );
  const texts = textsToFind(node);
  const exact = texts.find((text) => placeOf(text) === 0);
  if (exact !== undefined) return { text: exact, role };
  const text = texts[0] ?? "";
  const place = placeOf(text);
  return place < 0 ? undefined : { text, role, nth: place + 1 };
}

/** The end of a drag takes only a text. */
function textOfRef(nodes: readonly LeanNode[], ref: string): string | undefined {
  const node = nodeOf(nodes, ref);
  const leadsToIt = (text: string) => findMatches(nodes, { text, use: "press" })[0]?.node === node;
  return node && textsToFind(node).find(leadsToIt);
}

const POINT_PROBLEM = "it names a point of a picture, which can look different next time";
const REF_PROBLEM = "no text or role leads to its element";

const isRefTarget = (target: MacStep["to"]): target is string =>
  typeof target === "string" && isRef(target);

export function holdsRef({ text, to, into }: MacStep): boolean {
  return [text, to, into].some(isRefTarget);
}

function withoutRefs(step: MacStep, nodes: readonly LeanNode[]): MacStep | undefined {
  const written = { ...step };
  if (isRef(step.text)) {
    const named = nameOfRef(nodes, step.text, step.action === "expect" ? "see" : "press");
    if (!named) return undefined;
    Object.assign(written, named);
  }
  if (isRefTarget(step.into)) {
    const named = nameOfRef(nodes, step.into, "field");
    if (!named) return undefined;
    const { text, ...rest } = named;
    Object.assign(written, rest, { into: text || undefined });
  }
  if (isRefTarget(step.to)) {
    written.to = textOfRef(nodes, step.to);
    if (!written.to) return undefined;
  }
  return written;
}

/** The step as it can run again on another read, where every ref is another one. */
export function repeatable(step: MacStep, nodes: readonly LeanNode[]): RanStep {
  if (step.point || Array.isArray(step.to)) return { step, problem: POINT_PROBLEM };
  const written = withoutRefs(step, nodes);
  return written ? { step: written } : { step, problem: REF_PROBLEM };
}

/** Steps that only look, and prove nothing. */
const LOOKING: ReadonlySet<string> = new Set(["open", "read", "scroll", "screenshot"]);

function onlyLooks({ steps }: RanScript): boolean {
  return steps.every(({ step }) => LOOKING.has(step.action) && step.as === undefined);
}

/**
 * The scripts without the ones that only looked: the model had to read something
 * first, and the script it wrote then opens what it needs.
 */
function withoutLooks(ran: readonly RanScript[]): RanScript[] {
  return ran.filter((script, index) => {
    const next = ran[index + 1];
    return !onlyLooks(script) || (next && next.steps[0]?.step.action !== "open");
  });
}

function withVars(step: MacStep, vars: readonly [string, string][]): MacStep {
  const named = (value: unknown): unknown =>
    typeof value === "string"
      ? vars.reduce((text, [name, literal]) => text.replaceAll(literal, `{{var:${name}}}`), value)
      : value;
  const entries = Object.entries(step).map(([key, value]) => [
    key,
    key === "action" ? value : named(value),
  ]);
  return {
    ...(Object.fromEntries(entries) as MacStep),
    body: step.body?.map((inner) => withVars(inner, vars)),
  };
}

/** One script that does what `ran` did, with each value of `vars` replaced by a reference to its name. */
export function scriptToRepeat(ran: readonly RanScript[], vars: Record<string, string>): string {
  if (ran.length === 0) throw new Error("no mac-run script ran on this tool-server yet");
  if (!ran.at(-1)!.passed)
    throw new Error("the last mac-run script stopped early or left an edit open");
  const steps = withoutLooks(ran)
    .flatMap((script) => script.steps)
    .filter(({ step, problem }) => step.action !== "screenshot" && !(problem && step.optional));
  const unusable = steps.find(({ problem }) => problem);
  if (unusable) {
    throw new Error(`${nameOfStep(unusable.step)} can't run again: ${unusable.problem}`);
  }
  const longestFirst = Object.entries(vars).sort(([, a], [, b]) => b.length - a.length);
  const script = steps.map(({ step }) => writeStep(withVars(step, longestFirst))).join("\n");
  const unused = Object.keys(vars).find((name) => !script.includes(`{{var:${name}}}`));
  if (unused)
    throw new Error(`no step holds the value of ${unused}: ${JSON.stringify(vars[unused])}`);
  return script;
}

export function provesItsEnd(script: string): boolean {
  return /^\s*expect\b/m.test(script);
}
