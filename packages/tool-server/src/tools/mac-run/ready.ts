import { setTimeout as sleep } from "node:timers/promises";
import type { MacApp } from "./screen";

/** When an app that has just started takes its first command. */

export interface Readiness {
  /** macOS says that the launch is finished. */
  launched: boolean;
  hasMainWindow: boolean;
  /** How long the main thread of the app took to answer. */
  answerMs: number;
  /** The processor time the app has used, null when macOS doesn't tell it. */
  cpuMs: number | null;
}

const POLL_MS = 20;
/** The app has to be at rest this long, since it also pauses between two parts of its start. */
const AT_REST_MS = 80;
const QUICK_ANSWER_MS = 10;
/** The part of a processor that an app at rest still uses, also for its answers here. */
const REST_CPU_SHARE = 0.3;
const GIVE_UP_MS = 600;

/** An app that does not answer at all is given up on after a second. */
const NO_ANSWER_MS = 900;

/** How far an app that shows no window is with its start. */
export async function startOf({ api }: MacApp): Promise<{ isOver: boolean; answers: boolean }> {
  const { launched, answerMs } = await api.call<Readiness>("App.readiness", {});
  const answers = answerMs < NO_ANSWER_MS;
  return { isOver: launched && answers, answers };
}

interface Look extends Readiness {
  at: number;
}

const look = async ({ api }: MacApp): Promise<Look> => ({
  ...(await api.call<Readiness>("App.readiness", {})),
  at: Date.now(),
});

function isAtRest(now: Look, before: Look): boolean {
  if (!now.launched || !now.hasMainWindow || now.answerMs > QUICK_ANSWER_MS) return false;
  if (now.cpuMs === null || before.cpuMs === null) return false;
  return now.cpuMs - before.cpuMs <= (now.at - before.at) * REST_CPU_SHARE;
}

/** Whether the app has come to rest after its start. False when it doesn't soon, or when that tells too little. */
export async function comesToRest(app: MacApp, signal?: AbortSignal): Promise<boolean> {
  try {
    const deadline = Date.now() + GIVE_UP_MS;
    let before = await look(app);
    let restSince = before.at;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      await sleep(POLL_MS);
      const now = await look(app);
      if (!isAtRest(now, before)) restSince = now.at;
      if (now.at - restSince >= AT_REST_MS) return true;
      before = now;
    }
    return false;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
