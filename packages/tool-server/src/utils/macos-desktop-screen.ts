import { setTimeout as sleep } from "node:timers/promises";
import { getFailureSignal } from "@argent/registry";
import type { MacosAppApi } from "../blueprints/macos-app";
import {
  projectMacosDescribeTree,
  readMacosTree,
  type MacosTreeRead,
} from "../tools/describe/platforms/macos";
import type { DescribeTreeData } from "../tools/describe/contract";
import { leanSnapshot, type LeanSnapshot } from "../tools/describe/platforms/macos-desktop-changes";
import {
  LeanRefs,
  buildLeanTree,
  leanHeader,
  renderLean,
  walkLean,
  type LeanNode,
} from "../tools/describe/platforms/macos-desktop-lean";
import { DESKTOP_NO_WINDOW_STAGE } from "./macos-desktop";
import { hideFields } from "./macos-secret-fields";

/**
 * The screen of each Mac app that argent drives from outside its process: its
 * reads as lean elements, their refs, and what the agent last read.
 */

interface DesktopState {
  refs: LeanRefs;
  /** When the refs were last read, as a time of `Date.now()`. */
  readAt: number;
  /** What the agent last read of the app: a describe, or the changes of an action. */
  snapshot?: LeanSnapshot;
  /** The agent has read the app at least once. */
  wasRead: boolean;
  /** Windows that went behind another one, as the agent last read them. */
  windowsBehind: LeanSnapshot[];
  /** The process whose first read has waited for the app to fill its window. */
  filledPid?: number;
  /** A sequence runs: its steps report no changes, the sequence does once. */
  batching: boolean;
  /** Reads leave out what fields for a secret hold, also where they show it. */
  hidesSecrets?: boolean;
}

const states = new Map<string, DesktopState>();

export function desktopState(app: MacosAppApi): DesktopState {
  let state = states.get(app.bundleId);
  if (!state) {
    state = { refs: new LeanRefs(), readAt: 0, wasRead: false, windowsBehind: [], batching: false };
    states.set(app.bundleId, state);
  }
  return state;
}

/** Test seam. */
export function resetMacosDesktopState(): void {
  states.clear();
}

export interface DesktopLeanRead {
  read: MacosTreeRead;
  data: DescribeTreeData;
  nodes: LeanNode[];
}

/**
 * One tree read as lean elements with their refs. `menus` goes into closed
 * menus of the menu bar too: all of them, or the top-level menus it names.
 */
export async function readDesktopLean(
  app: MacosAppApi,
  menus?: "all" | string[]
): Promise<DesktopLeanRead> {
  const read = await readMacosTree(app, undefined, { menuBar: true, menus });
  const data = projectMacosDescribeTree(read);
  const nodes = buildLeanTree(data.tree);
  const state = desktopState(app);
  if (state.hidesSecrets) hideFields(nodes);
  state.refs.assign(nodes);
  state.readAt = Date.now();
  return { read, data, nodes };
}

const FILL_TIMEOUT_MS = 3_000;
const FILL_POLL_MS = 100;

function countLean(nodes: readonly LeanNode[]): number {
  let count = 0;
  walkLean(nodes, () => count++);
  return count;
}

/** Whether the windows show something to act on, and every web page in them has loaded a part. */
export function isFilled(nodes: readonly LeanNode[]): boolean {
  let controls = 0;
  let hasEmptyPage = false;
  walkLean(nodes, (node) => {
    if (node.actionable && node.role !== "group" && !node.menuPath) controls++;
    if (node.axRole === "AXWebArea" && node.children.length === 0) hasEmptyPage = true;
  });
  return controls > 0 && !hasEmptyPage;
}

/**
 * A read of an app that may have just started: some apps show an empty window
 * for a second or two, and Electron builds its tree on the first request. Waits
 * once per process, and then until two reads agree.
 */
export async function readFilledDesktopLean(
  app: MacosAppApi,
  menus?: "all" | string[]
): Promise<DesktopLeanRead> {
  const state = desktopState(app);
  const pid = app.handshake()?.pid;
  let lean = await readDesktopLean(app, menus);
  const mayFill = lean.read.outOfProcess === true && state.filledPid !== pid;
  state.filledPid = pid;
  if (!mayFill || isFilled(lean.nodes)) return lean;
  const deadline = Date.now() + FILL_TIMEOUT_MS;
  let earlierCount = -1;
  while (Date.now() < deadline) {
    const count = countLean(lean.nodes);
    if (isFilled(lean.nodes) && count === earlierCount) break;
    earlierCount = count;
    await sleep(FILL_POLL_MS);
    lean = await readDesktopLean(app, menus);
  }
  return lean;
}

/** All that a read shows, to tell one screen from the next. */
export function leanFingerprint(nodes: readonly LeanNode[]): string {
  const parts: string[] = [];
  walkLean(nodes, ({ role, label, value, flags }) =>
    parts.push(role, label ?? "", value ?? "", ...flags)
  );
  return parts.join("\u0000");
}

const STILL_POLL_MS = 50;

/** Waits until the app has shown the same for `stillMs`, for `timeoutMs` at most. */
export async function waitForStillDesktop(
  app: MacosAppApi,
  { stillMs, timeoutMs }: { stillMs: number; timeoutMs: number }
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let shown = "";
  let since = Date.now();
  while (Date.now() < deadline && Date.now() - since < stillMs) {
    const now = leanFingerprint((await readDesktopLean(app)).nodes);
    if (now !== shown) since = Date.now();
    shown = now;
    await sleep(STILL_POLL_MS);
  }
}

/** Records what the agent has now read, so the next action reports changes against it. */
export function rememberDesktopRead(app: MacosAppApi, nodes: readonly LeanNode[]): void {
  const state = desktopState(app);
  state.snapshot = leanSnapshot(nodes);
  state.wasRead = true;
}

/** Whether a read failed because the app has no open window. */
export function isNoWindow(err: unknown): boolean {
  return getFailureSignal(err)?.failure_stage === DESKTOP_NO_WINDOW_STAGE;
}

/** The whole screen of an app that was just started, or undefined while it has no window. */
export async function readFirstScreen(app: MacosAppApi): Promise<string | undefined> {
  try {
    return await readDesktopScreen(app);
  } catch (err) {
    if (!isNoWindow(err)) throw err;
    rememberDesktopRead(app, []);
    return undefined;
  }
}

/** The whole screen of the app as lean text, recorded as what the agent has read. */
export async function readDesktopScreen(app: MacosAppApi): Promise<string> {
  const { nodes } = await readFilledDesktopLean(app);
  rememberDesktopRead(app, nodes);
  return renderLean(leanHeader(app.bundleId, nodes), nodes).text;
}
