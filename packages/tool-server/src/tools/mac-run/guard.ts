import { comparable, walkLean, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { readNodes, sheetIn, stateOf, type AppState, type MacApp } from "./screen";
import type { MacStep } from "./steps";

/** Stops a script that no longer meets the screen it was written for. */

/** Keys that answer an alert. */
const ANSWER_KEYS =
  /^(?:enter|return|escape|esc|space|tab|shift\+tab|(?:arrow-)?(?:up|down|left|right)|(?:command|cmd)\+(?:\.|period|d|delete|backspace))$/i;

function onlyAnswers(step: MacStep): boolean {
  const presses = step.text.trim().split(/\s+/);
  return step.action === "key" && presses.every((press) => ANSWER_KEYS.test(press));
}

/** Whether the step sends keys or a command to whatever takes them now. */
function actsUnseen({ action }: MacStep): boolean {
  return ["key", "type", "replace", "menu"].includes(action);
}

type Alert = NonNullable<AppState["alert"]>;

export const ALERT_OPEN = "an alert is open, ";

export function alertText({ text, buttons }: Alert): string {
  return `${ALERT_OPEN}"${text}" (${buttons.join(", ")})`;
}

const MESSAGE_ROLES: ReadonlySet<string> = new Set([
  "AXWindow",
  "AXGroup",
  "AXScrollArea",
  "AXImage",
  "AXStaticText",
  "AXButton",
  "AXProgressIndicator",
  "AXBusyIndicator",
]);

/** What a window says that holds nothing but texts and buttons. */
function messageIn(window: LeanNode | undefined): Alert | undefined {
  const texts: string[] = [];
  const buttons: string[] = [];
  let isMessage = window?.axRole === "AXWindow";
  walkLean(window ? [window] : [], ({ axRole, label, value, inToolbar }) => {
    if (!MESSAGE_ROLES.has(axRole) || inToolbar) isMessage = false;
    const shown = value ?? label;
    if (shown && axRole === "AXStaticText") texts.push(shown);
    if (shown && axRole === "AXButton") buttons.push(shown);
  });
  if (!isMessage || texts.length === 0 || buttons.length === 0) return undefined;
  return { text: texts.join(" "), buttons };
}

/**
 * The alert that is open now. Finder tells of a failure in an ordinary window, so one
 * that came to the front since `before` counts as well.
 */
async function openMessage(
  before: AppState | undefined,
  app: MacApp,
  nodes?: readonly LeanNode[]
): Promise<Alert | undefined> {
  const { alert, title } = await stateOf(app);
  if (alert) return alert;
  if (!before?.title || title === before.title) return undefined;
  return messageIn((nodes ?? (await readNodes(app)))[0]);
}

/** The alert that has opened since `before`, the state ahead of the last step that acted. */
export async function alertSince(
  before: AppState | undefined,
  app: MacApp
): Promise<Alert | undefined> {
  const alert = await openMessage(before, app);
  return alert?.text === before?.alert?.text ? undefined : alert;
}

/** An alert in a window of its own is all that a read shows. A sheet shows its window as well. */
export async function alertHiding(
  text: string,
  nodes: readonly LeanNode[],
  before: AppState | undefined,
  app: MacApp
): Promise<Alert | undefined> {
  const alert = await openMessage(before, app, nodes);
  const showsWindow = nodes.some((root) => root.role !== "sheet" && sheetIn([root]));
  const wasInAlert =
    before?.alert && comparable(alertText(before.alert)).includes(comparable(text));
  return showsWindow || wasInAlert ? undefined : alert;
}

/**
 * Throws when the step would act on something else than its author meant: another
 * app has come to the front since the script opened its own, or an alert is open
 * that the step before cannot have been expected to open. Answers with the state of the app.
 */
export async function requireExpectedScreen(
  app: MacApp,
  step: MacStep,
  { inFront, mayOpenAlert }: { inFront: boolean; mayOpenAlert: boolean }
): Promise<AppState> {
  const state = await stateOf(app);
  const { alert, otherInFront } = state;
  if (inFront && otherInFront) {
    throw new Error(
      `${otherInFront} came to the front and the script acts on ${app.name}. Start with \`open ${otherInFront}\` to go on there`
    );
  }
  if (!alert || !actsUnseen(step) || (onlyAnswers(step) && mayOpenAlert)) return state;
  throw new Error(`${alertText(alert)}, so nothing was sent`);
}

/** The sheet that the element is in. */
export function sheetAround(target: LeanNode, nodes: readonly LeanNode[]): LeanNode | undefined {
  const sheet = sheetIn(nodes);
  return sheet && holdsNode(sheet, target) ? sheet : undefined;
}

/** The sheet that keeps clicks from the element: it lies over the window the element is in. */
export function sheetOver(target: LeanNode, nodes: readonly LeanNode[]): LeanNode | undefined {
  const window = nodes.find((root) => holdsNode(root, target));
  const sheet = window && sheetIn([window]);
  return sheet && !holdsNode(sheet, target) ? sheet : undefined;
}

function holdsNode(root: LeanNode, wanted: LeanNode): boolean {
  let found = false;
  walkLean([root], (node) => {
    if (node === wanted) found = true;
  });
  return found;
}
