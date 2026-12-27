import { setTimeout as sleep } from "node:timers/promises";
import { macosPressKeys, macosTypeText } from "../../utils/macos-input";
import { hasEventForms } from "./event-form";
import { textFocus } from "./focus";
import { isOffered, unclearDay } from "./offered-event";
import type { MacApp } from "./screen";

/**
 * The small form that takes a new event as one line. Calendar lists the event it reads from the
 * line, and Return takes it from that list. Without the list, Return closes the form and Calendar
 * makes no event.
 */

const LINE_FIELD = "QuickEventCell";
const LIST_OPENS_MS = 1_500;
const LIST_CHANGES_MS = 800;
const POLL_MS = 20;

async function lineIn(app: MacApp): Promise<string | undefined> {
  const { identifier, text } = await textFocus(app, { whole: true });
  return identifier === LINE_FIELD ? text?.trim() || undefined : undefined;
}

async function chosenEvent(app: MacApp): Promise<string[]> {
  const { chosen } = await app.api.call<{ chosen?: string[] | null }>("Input.suggestion");
  return chosen ?? [];
}

type Offer = "typed" | "other" | "none";

async function offerFor(app: MacApp, line: string): Promise<{ offer: Offer; chosen: string[] }> {
  const deadline = Date.now() + LIST_OPENS_MS;
  while (true) {
    const chosen = await chosenEvent(app);
    if (isOffered(chosen, line)) return { offer: "typed", chosen };
    if (Date.now() >= deadline) return { offer: chosen.length > 0 ? "other" : "none", chosen };
    await sleep(POLL_MS);
  }
}

async function typeOver(app: MacApp, text: string): Promise<void> {
  await macosPressKeys(app.api, "command+a", { settle: false });
  await macosTypeText(app.api, text, { settle: true });
  const now = await lineIn(app);
  if (now === text) return;
  throw new Error(
    `the small form holds ${JSON.stringify(now ?? "")} in place of ${JSON.stringify(text)}, so no Return was sent: check the form`
  );
}

/** The start of a line that a step left alone in the form, by app. Return would make an event of it. */
const startsLeft = new Map<string, string>();

function startOf(line: string): string {
  const [word = ""] = line.split(/\s/, 1);
  return word === line ? word.slice(0, 1) : word;
}

export const forgetStart = ({ udid }: MacApp) => startsLeft.delete(udid);

/** Fails while the form holds only the start of a line that a step was typing. */
export async function requireWholeLine(app: MacApp): Promise<void> {
  const start = startsLeft.get(app.udid);
  if (start === undefined) return;
  if ((await lineIn(app)) !== start) return;
  throw new Error(
    `the small form holds only ${JSON.stringify(start)}, the start of the line, so no Return was sent and no event was made: type the whole line again with \`| replace\``
  );
}

/** Calendar does not open a closed list for the event that it had, so it gets the start alone. */
async function offerAnother(app: MacApp, line: string): Promise<void> {
  const start = startOf(line);
  startsLeft.set(app.udid, start);
  await typeOver(app, start);
  const deadline = Date.now() + LIST_CHANGES_MS;
  while ((await chosenEvent(app)).length === 0 && Date.now() < deadline) await sleep(POLL_MS);
}

async function typeAgain(app: MacApp, line: string): Promise<void> {
  await offerAnother(app, line);
  await typeOver(app, line);
  forgetStart(app);
}

function requireClearDay(line: string): void {
  const day = unclearDay(line);
  if (day === undefined) return;
  throw new Error(
    `${JSON.stringify(day)} can be another day, or end up in the title, so no Return was sent and no event was made: type the whole line again with \`| replace\`, the month as a word, and the year`
  );
}

/** Waits before a Return until Calendar offers the event of the line. */
export async function letEventBeOffered(app: MacApp, signal?: AbortSignal): Promise<void> {
  if (!hasEventForms(app)) return;
  await requireWholeLine(app);
  const line = await lineIn(app);
  if (line === undefined) return;
  requireClearDay(line);
  if ((await offerFor(app, line)).offer === "typed") return;
  signal?.throwIfAborted();
  await typeAgain(app, line);
  signal?.throwIfAborted();
  const { offer, chosen } = await offerFor(app, line);
  if (offer === "typed") return;
  const offered =
    offer === "other" ? `reads ${JSON.stringify(chosen.join(", "))}` : "reads no event";
  throw new Error(
    `Calendar ${offered} from ${JSON.stringify(line)}, so no Return was sent and no event was made: the line is still in the small form`
  );
}
