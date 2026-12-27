import { comparable, quoted, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { isCalendarEvent } from "./covered";
import { isNamedWithoutExtension, type Match } from "./find";
import type { MacApp } from "./screen";

/** Clicks on a text that is no control, as a sentence of a page. */

const TEXT_ROLES: ReadonlySet<string> = new Set(["text", "heading"]);
const NAME_CUT = 200;
const MOST_NAMED = 3;

const textOf = ({ label, value }: LeanNode) => label ?? value ?? "";

export function isPlainText({ role, actionable }: LeanNode): boolean {
  return TEXT_ROLES.has(role) && !actionable;
}

/** Throws when the step would click a text that only has the asked words somewhere in it. */
export function requireNamedText(
  app: MacApp,
  asked: string,
  node: LeanNode,
  matches: readonly Match[]
): void {
  const best = matches[0];
  if (!best || best.closeness < 2) return;
  if (!isPlainText(node) && !isCalendarEvent(app, node)) return;
  if (isNamedWithoutExtension(node, comparable(asked))) return;
  const alike = matches.filter((match) => match.closeness === best.closeness);
  const texts = [...new Set(alike.map((match) => textOf(match.node)))].slice(0, MOST_NAMED);
  const names = texts.map((text) => quoted(text, NAME_CUT)).join(" or ");
  throw new Error(
    `${JSON.stringify(asked)} fits only a part of the text ${names}, so nothing was clicked: name the text in full to click it`
  );
}
