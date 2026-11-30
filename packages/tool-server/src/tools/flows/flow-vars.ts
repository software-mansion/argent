import { SECRET_PLACEHOLDER_RE } from "@argent/configuration-core";
import {
  OUTPUT_REFERENCE_MARKER,
  scanReferences,
  StepReferenceError,
  type Reference,
  type ReferenceSyntax,
} from "./flow-output";

/**
 * `{{var:NAME}}` and `{{var:NAME ?? FALLBACK}}` references to the vars of a
 * run: the inputs of an e2e test. The file's `vars:` sets defaults, and the run
 * (`--var`, the `vars` argument of `e2e-execute`) overrides them. Every script
 * step also receives them as environment variables, except those `exportedVars`
 * in flow-script-step.ts leaves out.
 *
 * A var's value is literal text or `{{secret:NAME}}` placeholders, never
 * another reference, so substitution is a single pass. A var may hold a
 * placeholder (unlike a script's output): the e2e test file or whoever starts
 * the run wrote it, and they may name any secret anyway. The placeholder then
 * resolves where the step uses it, as if the step spelled it.
 */

const VAR_REFERENCE_MARKER = "{{var:";

/** The vars of a run, by name. */
export type FlowVars = Record<string, string>;

/** A var name is an environment variable name, since scripts receive each var as one. */
export const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const MAX_LISTED_NAMES = 20;

const VAR_SYNTAX: ReferenceSyntax = {
  marker: VAR_REFERENCE_MARKER,
  name: VAR_NAME_RE,
  grammar:
    "write `{{var:NAME}}` or `{{var:NAME ?? FALLBACK}}`, where NAME is a var of the e2e test, " +
    "e.g. `{{var:USER_NAME}}` or `{{var:USER_NAME ?? guest}}`",
};

/** A reference the run's vars cannot resolve, or a var value that cannot go where it was put. */
export class VarReferenceError extends StepReferenceError {}

export function holdsVarMarker(text: string): boolean {
  return text.includes(VAR_REFERENCE_MARKER);
}

/** Why `text` holds a malformed var reference, or undefined. */
export function varReferenceProblem(text: string): string | undefined {
  try {
    scanReferences(text, VAR_SYNTAX);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/** The names `text` references without a fallback. Assumes {@link varReferenceProblem} passed. */
export function requiredVarNames(text: string): string[] {
  if (!holdsVarMarker(text)) return [];
  return scanReferences(text, VAR_SYNTAX)
    .filter((ref) => ref.fallback === undefined)
    .map((ref) => ref.path);
}

/**
 * Why `value` cannot be a var's value, or undefined: anything that opens with
 * `{{` other than a whole `{{secret:NAME}}` placeholder. Keeping references
 * out of a value is what makes substitution one pass.
 */
export function varValueProblem(value: string): string | undefined {
  if (!value.replace(new RegExp(SECRET_PLACEHOLDER_RE.source, "g"), "").includes("{{")) {
    return undefined;
  }
  return "takes only literal text and {{secret:NAME}} placeholders, not another reference";
}

/** The value of `name`. On Windows, where scripts get the vars as environment variables, the case of a name does not matter. */
function lookupVar(vars: FlowVars, name: string): string | undefined {
  if (Object.hasOwn(vars, name)) return vars[name];
  if (process.platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  const match = Object.keys(vars).find((key) => key.toLowerCase() === lower);
  return match === undefined ? undefined : vars[match];
}

/** The names in `vars` that `name` refers to: itself, or on Windows any casing of it. */
export function namesOfVar(vars: FlowVars, name: string): string[] {
  if (process.platform !== "win32") return Object.hasOwn(vars, name) ? [name] : [];
  const lower = name.toLowerCase();
  return Object.keys(vars).filter((key) => key.toLowerCase() === lower);
}

export function varIsSet(vars: FlowVars, name: string): boolean {
  return lookupVar(vars, name) !== undefined;
}

/** The names `text` references whose value holds a `{{secret:NAME}}` placeholder. */
export function secretVarNames(text: string, vars: FlowVars): string[] {
  if (!holdsVarMarker(text)) return [];
  return scanReferences(text, VAR_SYNTAX)
    .map((ref) => ref.path)
    .filter((name) => new RegExp(SECRET_PLACEHOLDER_RE.source).test(lookupVar(vars, name) ?? ""));
}

/** Why `name` is not set, naming the vars that are. */
export function missingVarReason(name: string, vars: FlowVars): string {
  const names = Object.keys(vars).sort();
  if (names.length === 0) return `the run sets no vars, and ${name} is not one of them`;
  const listed = names.slice(0, MAX_LISTED_NAMES).join(", ");
  const more =
    names.length > MAX_LISTED_NAMES ? `, and ${names.length - MAX_LISTED_NAMES} more` : "";
  return `the run sets no var ${name} (vars: ${listed}${more})`;
}

function resolveRef(ref: Reference, vars: FlowVars): { value: unknown; text: string } {
  const value = lookupVar(vars, ref.path);
  if (value !== undefined) return { value, text: value };
  if (ref.fallback) return ref.fallback;
  throw new VarReferenceError(`${ref.source} has no value: ${missingVarReason(ref.path, vars)}`);
}

/**
 * `text` with each var reference replaced by its value. A `{{secret:NAME}}`
 * placeholder must sit whole inside one var's value or whole in the text
 * around the references: one that the values form with each other or with the
 * text is refused, since a var can be filled from a script's output (a nested
 * run's `vars`), and an output never names a secret. An `{{output:...}}`
 * reference a value takes part in is refused too: outputs resolve after vars,
 * and a value is inserted as text, never read for a reference.
 */
export function resolveVarText(text: string, vars: FlowVars): string {
  if (!holdsVarMarker(text)) return text;
  const refs = scanReferences(text, VAR_SYNTAX);
  let resolved = "";
  let copied = 0;
  const spans: Array<{ from: number; to: number; ref: Reference }> = [];
  for (const ref of refs) {
    resolved += text.slice(copied, ref.start);
    const value = resolveRef(ref, vars).text;
    spans.push({ from: resolved.length, to: resolved.length + value.length, ref });
    resolved += value;
    copied = ref.end;
  }
  resolved += text.slice(copied);
  for (const match of resolved.matchAll(SECRET_PLACEHOLDER_RE)) {
    const from = match.index;
    const to = from + match[0].length;
    const touching = spans.filter((s) => s.from < to && s.to > from);
    if (touching.length === 0) continue;
    if (touching.length === 1 && touching[0]!.from <= from && touching[0]!.to >= to) continue;
    throw new VarReferenceError(
      `${touching[0]!.ref.source} would form a {{secret:...}} placeholder with the text or ` +
        "the var next to it. Write the whole placeholder in one var's value or in the e2e test file"
    );
  }
  for (
    let at = resolved.indexOf(OUTPUT_REFERENCE_MARKER);
    at !== -1;
    at = resolved.indexOf(OUTPUT_REFERENCE_MARKER, at + 1)
  ) {
    const close = resolved.indexOf("}}", at + OUTPUT_REFERENCE_MARKER.length);
    const end = close === -1 ? resolved.length : close + 2;
    const touching = spans.find((s) => s.from < end && s.to > at);
    if (touching) {
      throw new VarReferenceError(
        `${touching.ref.source} would form an {{output:...}} reference with the text or the ` +
          "var next to it. A var's value is inserted as text, never read for a reference"
      );
    }
  }
  return resolved;
}

/**
 * A `tool:` argument: a string that is exactly one reference becomes its
 * value, which keeps the JSON type of a fallback; any other string resolves as
 * text.
 */
export function resolveVarValue(text: string, vars: FlowVars): unknown {
  if (!holdsVarMarker(text)) return text;
  const refs = scanReferences(text, VAR_SYNTAX);
  const only = refs.length === 1 ? refs[0]! : undefined;
  if (!only || only.start !== 0 || only.end !== text.length) return resolveVarText(text, vars);
  return resolveRef(only, vars).value;
}
