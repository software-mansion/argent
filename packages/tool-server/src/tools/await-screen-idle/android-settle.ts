import type { Registry } from "@argent/registry";
import {
  readAndroidWindowFrames,
  type AndroidWindowFrames,
} from "../../utils/android-window-frames";
import { sleepOrAbort } from "../../utils/timing";
import type { PollDescribeTreeResult } from "../../utils/poll-describe-tree";
import type { DescribeNode, DescribeTreeData } from "../describe/contract";
import { describeAndroid } from "../describe/platforms/android";

const READ_INTERVAL_MS = 100;
/** Reads overlap: over a slow adb link the answer takes longer than the read on the phone. */
const MAX_READS_IN_FLIGHT = 3;
/** For a tree whose windows are where the window manager laid them out. */
const ARRIVED_HOLD_MS = 400;
/** Accessibility shows a window that slides in at its start, and up to 540 ms later at its end. */
const MOVING_HOLD_MS = 600;
/** The app may still be working on the action, or the keyboard may still be starting. */
const UNCHANGED_HOLD_MS = 1_000;
/** When the time is up, a tree that held this long still counts. */
const DEADLINE_HOLD_MS = 250;
const MAX_WINDOW_READS_IN_FLIGHT = 3;
/** On top of the time limit after an action, for a page that still scrolls or slides then. */
const MOVING_PAGE_EXTRA_MS = 2_500;

/** By device, the elements of the last page that never stopped in the extra time. */
const restlessPages = new Map<string, Set<string>>();

function elementsOf(root: DescribeNode, keyOf: (node: DescribeNode) => string): Set<string> {
  const keys = new Set<string>();
  const visit = (node: DescribeNode): void => {
    keys.add(keyOf(node));
    node.children.forEach(visit);
  };
  visit(root);
  return keys;
}

const nameOf = ({ role, label }: DescribeNode): string => `${role} ${label}`;

function placeOf(node: DescribeNode): string {
  const { x, y, width, height } = node.frame;
  return [nameOf(node), x, y, width, height].join(" ");
}

function isMostlyNew(elements: Set<string>, known: Set<string>): boolean {
  return [...elements].filter((element) => !known.has(element)).length > elements.size / 2;
}

function isRestlessPage(serial: string, tree: DescribeNode): boolean {
  const known = restlessPages.get(serial);
  return known !== undefined && !isMostlyNew(elementsOf(tree, nameOf), known);
}

interface AndroidSettleArgs {
  registry: Registry;
  serial: string;
  timeoutMs: number;
  minStableMs: number;
  signal?: AbortSignal;
  mayOutlastTimeout: boolean;
  /** The screen as Argent last saw it before the action. */
  before: string | undefined;
  signatureOf: (data: DescribeTreeData) => string;
  beforeRead: () => void;
}

export interface AndroidSettleResult extends PollDescribeTreeResult<true> {
  lastReadAt: number;
  slowestReadMs: number;
  signature: string | undefined;
  changedAt: number;
}

export async function settleAndroid(args: AndroidSettleArgs): Promise<AndroidSettleResult> {
  const { registry, serial, signal, signatureOf } = args;
  const startedAt = Date.now();
  let deadline = startedAt + args.timeoutMs;
  let extended = false;
  let pageMoved = false;

  let lastData: DescribeTreeData | null = null;
  let lastError: string | undefined;
  let signature: string | undefined;
  let changedAt = 0;
  let lastReadAt = 0;
  let slowestReadMs = 0;
  let polls = 0;
  let newestRead = 0;
  let inFlight = 0;
  let mayOverlap = false;
  let windows: (AndroidWindowFrames & { signature: string; sentAt: number }) | undefined;
  let windowReadsInFlight = 0;
  let askedWindowsFor: string | undefined;

  const read = async (): Promise<void> => {
    const index = ++polls;
    const sentAt = Date.now();
    inFlight += 1;
    args.beforeRead();
    try {
      const data = await describeAndroid(registry, serial, undefined, false, {
        waitForIdleMs: 0,
        overlap: true,
      });
      if (index < newestRead) return;
      newestRead = index;
      lastReadAt = Date.now();
      slowestReadMs = Math.max(slowestReadMs, lastReadAt - sentAt);
      mayOverlap = data.source.startsWith("android-devtools");
      const previous = lastData;
      lastData = data;
      lastError = undefined;
      const next = data.tree.children.length > 0 ? signatureOf(data) : undefined;
      if (next !== signature) {
        const sameAsBefore = signature === undefined && next === args.before;
        signature = next;
        pageMoved =
          previous !== null &&
          isMostlyNew(elementsOf(data.tree, placeOf), elementsOf(previous.tree, placeOf));
        changedAt = sameAsBefore ? startedAt : lastReadAt;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      inFlight -= 1;
    }
  };

  const readWindows = async (current: string): Promise<void> => {
    const sentAt = Date.now();
    askedWindowsFor = current;
    windowReadsInFlight += 1;
    const read = await readAndroidWindowFrames(serial);
    windowReadsInFlight -= 1;
    if (windows && windows.sentAt > sentAt) return;
    windows = { splash: false, frames: new Set(), ...read, signature: current, sentAt };
    if (windows.splash) askedWindowsFor = undefined;
  };

  const haveArrived = (): boolean =>
    lastData?.windowBounds?.every((bounds) => windows?.frames.has(bounds)) === true;

  const holdMs = (): number => {
    if (args.minStableMs === 0) return 0;
    if (signature === args.before || lastData?.awaitsKeyboard) {
      return Math.max(args.minStableMs, UNCHANGED_HOLD_MS);
    }
    return Math.max(args.minStableMs, haveArrived() ? ARRIVED_HOLD_MS : MOVING_HOLD_MS);
  };

  const askForWindows = (current: string): void => {
    const due = current !== args.before || Date.now() - changedAt >= UNCHANGED_HOLD_MS / 2;
    if (due && askedWindowsFor !== current && windowReadsInFlight < MAX_WINDOW_READS_IN_FLIGHT) {
      void readWindows(current);
    }
  };

  const isSettled = (): boolean => {
    if (signature === undefined) return false;
    askForWindows(signature);
    if (windows?.signature !== signature || windows.splash || lastData?.loading) return false;
    return lastReadAt - changedAt >= holdMs();
  };

  const isSettledAtDeadline = (): boolean =>
    signature !== undefined &&
    signature !== args.before &&
    windows?.splash === false &&
    !lastData?.loading &&
    !lastData?.awaitsKeyboard &&
    haveArrived() &&
    lastReadAt - changedAt >= Math.max(args.minStableMs, DEADLINE_HOLD_MS);

  const isPageMoving = (): boolean =>
    pageMoved && !lastData?.loading && Date.now() - changedAt < ARRIVED_HOLD_MS;

  const extendDeadline = (): void => {
    if (!args.mayOutlastTimeout || extended || Date.now() < deadline) return;
    if (isSettledAtDeadline() || !isPageMoving()) return;
    if (lastData && isRestlessPage(serial, lastData.tree)) return;
    extended = true;
    deadline += MOVING_PAGE_EXTRA_MS;
  };

  const rememberRestlessPage = (): void => {
    if (lastData) restlessPages.set(serial, elementsOf(lastData.tree, nameOf));
  };

  let settled = false;
  let nextReadAt = startedAt;
  while (!settled && !signal?.aborted && Date.now() < deadline) {
    if (Date.now() >= nextReadAt && inFlight < (mayOverlap ? MAX_READS_IN_FLIGHT : 1)) {
      nextReadAt = Date.now() + READ_INTERVAL_MS;
      void read();
    }
    await sleepOrAbort(10, signal);
    if (signal?.aborted) break;
    settled = isSettled();
    if (!settled) extendDeadline();
  }

  settled ||= !signal?.aborted && isSettledAtDeadline();
  if (extended && !settled && !signal?.aborted) rememberRestlessPage();

  return {
    result: settled ? true : undefined,
    aborted: signal?.aborted === true,
    polls,
    elapsedMs: Date.now() - startedAt,
    lastData,
    lastError,
    lastAttempt: inFlight > 0 ? "unsettled" : lastError ? "error" : "tree",
    lastReadAt,
    slowestReadMs,
    signature,
    changedAt,
  };
}
