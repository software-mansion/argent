/**
 * How the result of an action reaches an agent: `ok`, plus the fields that say
 * more than the call itself. The tool-server result stays as it is for the CLI
 * and the SDK.
 */

type Fields = Record<string, unknown>;

/** Per tool: the field that only confirms the action, and what it echoes or counts. */
const ROUTINE_FIELDS: Record<string, readonly string[]> = {
  "gesture-tap": ["tapped", "timestampMs"],
  "gesture-swipe": ["swiped", "timestampMs"],
  "gesture-scroll": ["scrolled", "timestampMs"],
  "gesture-drag": ["dragged", "timestampMs"],
  "gesture-hover": ["hovered", "left", "timestampMs"],
  "gesture-pinch": ["pinched", "timestampMs"],
  "gesture-rotate": ["rotated", "timestampMs"],
  "gesture-custom": ["events"],
  "button": ["pressed"],
  "keyboard": ["typed", "keys", "cleared"],
  "paste": ["pasted"],
  "rotate": ["orientation"],
  "launch-app": ["launched", "bundleId"],
  "restart-app": ["restarted", "bundleId"],
  "open-url": ["opened", "url"],
};

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function saysNothingNew(value: unknown, args: unknown): boolean {
  if (value === true || value === "" || typeof value === "number") return true;
  return isFields(args) && Object.values(args).includes(value);
}

/** What `result` tells beyond the call, or undefined for a result this module does not know. */
function newsOf(toolId: string, result: unknown, args: unknown): Fields | undefined {
  const routine = ROUTINE_FIELDS[toolId];
  if (!routine || !isFields(result) || result[routine[0]!] === false) return undefined;
  if (!routine.some((key) => key in result)) return undefined;
  return Object.fromEntries(
    Object.entries(result).filter(
      ([key, value]) => !(routine.includes(key) && saysNothingNew(value, args))
    )
  );
}

function sequenceReceipt(result: unknown, args: unknown): string | undefined {
  if (!isFields(result) || !Array.isArray(result.steps) || !isFields(args)) return undefined;
  const { completed, total, steps, ...rest } = result;
  if (completed !== total || Object.keys(rest).length > 0) return undefined;
  const sent = Array.isArray(args.steps) ? args.steps : [];
  const lines = [`ok, ${String(total)} steps`];
  for (const [index, step] of steps.entries()) {
    if (!isFields(step) || typeof step.tool !== "string" || !("result" in step)) return undefined;
    const news =
      newsOf(step.tool, step.result, isFields(sent[index]) ? sent[index].args : undefined) ??
      step.result;
    if (isFields(news) && Object.keys(news).length === 0) continue;
    lines.push(`step ${index + 1} ${step.tool}: ${JSON.stringify(news)}`);
  }
  return lines.join("\n");
}

/** The receipt for an action that went as asked. Undefined: show the result as it is. */
export function actionReceipt(toolId: string, result: unknown, args: unknown): string | undefined {
  if (toolId === "run-sequence") return sequenceReceipt(result, args);
  const news = newsOf(toolId, result, args);
  if (news === undefined) return undefined;
  return Object.keys(news).length === 0 ? "ok" : `ok ${JSON.stringify(news)}`;
}
