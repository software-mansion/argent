import { comparable, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { PIECE_SEPARATOR } from "../describe/platforms/macos-desktop-labels";
import { showsSameDay } from "./day-text";
import { showsText } from "./find";

/** Whether a control is in the state that a step expects of it. */

export const ON: ReadonlySet<string> = new Set(["on", "checked", "true", "1", "yes"]);
export const OFF: ReadonlySet<string> = new Set(["off", "unchecked", "false", "0", "no"]);
const FLAGS: ReadonlySet<string> = new Set(["selected", "enabled", "disabled", "focused"]);

/** What tells by a mark whether it is on, so that without one it is off. */
const MARKED_ROLES: ReadonlySet<string> = new Set(["AXCheckBox", "AXRadioButton", "AXMenuItem"]);

export function isStateWord(state: string): boolean {
  const wanted = comparable(state);
  return ON.has(wanted) || OFF.has(wanted) || FLAGS.has(wanted);
}

const PIECE_ENDS = / \| |[,:;()]\s*| - /;

/** Whether a text is the state, or ends with it set off from the name: "Wi-Fi, On", and not "Turn on". */
function saysState(text: string | undefined, wanted: string): boolean {
  if (!text) return false;
  const joined = text.split(PIECE_SEPARATOR).map(comparable);
  const lastPiece = comparable(text).split(PIECE_ENDS).filter(Boolean).at(-1);
  return joined.includes(wanted) || lastPiece === wanted;
}

function isInStateWord(node: LeanNode, wanted: string): boolean {
  const { axRole, role, flags, focused, value, label } = node;
  if (wanted === "enabled") return !flags.includes("disabled");
  if (wanted === "focused") return focused;
  if (flags.includes(wanted)) return true;
  if (ON.has(wanted) && flags.includes("checked")) return true;
  if (wanted === "selected" && role === "radio") return flags.includes("checked");
  if (MARKED_ROLES.has(axRole)) {
    return OFF.has(wanted) && !flags.includes("checked") && !flags.includes("mixed");
  }
  return saysState(value, wanted) || saysState(label, wanted);
}

export function isInState(node: LeanNode, state: string): boolean {
  if (isStateWord(state)) return isInStateWord(node, comparable(state));
  const wanted = comparable(state);
  const isSameDay = showsSameDay(node, state);
  if (isSameDay !== undefined) return isSameDay;
  return (
    node.flags.includes(wanted) ||
    [node.value, node.label].some((text) => showsText(comparable(text ?? ""), wanted))
  );
}
