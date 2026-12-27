import { HiddenApp, thisMac } from "../../live/hidden-app";
import { startsQuietly } from "../../live/spare-app";
import {
  findInstalledMacosApp,
  startMacosAppBehind,
  startMacosAppQuietly,
} from "../../utils/macos-desktop";
import { namesApp } from "./actions";
import type { MacStep } from "./steps";

/** An app that is starting behind the one in front, before the step that opens it. */
export interface AppAhead {
  isStarted: Promise<boolean>;
  /** The start of an app that quits again when no step opens it. */
  hidden?: Pick<HiddenApp, "quit" | "leaveOpen">;
}

/** By bundle ID. */
export type StartedAhead = Map<string, AppAhead>;

async function installedAs(name: string) {
  const app = await findInstalledMacosApp(name).catch(() => undefined);
  return !app || "closest" in app ? undefined : app;
}

/** Starts an app that isn't running. A failure shows once the app is opened. */
export async function startAhead(name: string, startedAhead: StartedAhead): Promise<boolean> {
  const app = await installedAs(name);
  if (!app) return false;
  const isStarted = startMacosAppBehind(app.path).catch(() => false);
  startedAhead.set(app.bundleId, { isStarted });
  return isStarted;
}

/** The same without a window, for an app that is known to start and quit without a sign of it. */
export async function startHidden(
  name: string,
  startedAhead: StartedAhead,
  signal: AbortSignal
): Promise<boolean> {
  const app = await installedAs(name);
  if (!app || signal.aborted || !startsQuietly(app.bundleId)) return false;
  const known = startedAhead.get(app.bundleId);
  if (known) return known.isStarted;
  const hidden = new HiddenApp(app.bundleId, thisMac, () => startMacosAppQuietly(app.path));
  const isStarted = hidden.start().catch(() => false);
  startedAhead.set(app.bundleId, { isStarted, hidden });
  return isStarted;
}

/** Tells whether the app of an `open` step is still starting, and leaves it to the user from now on. */
export async function takeAhead(bundleId: string, startedAhead: StartedAhead): Promise<boolean> {
  const ahead = startedAhead.get(bundleId);
  startedAhead.delete(bundleId);
  const isStarted = (await ahead?.isStarted) === true;
  ahead?.hidden?.leaveOpen();
  return isStarted;
}

/** Quits the hidden apps that no step has opened, unless somebody has seen them. */
export async function quitUnopened(startedAhead: StartedAhead): Promise<void> {
  const quits: Promise<void>[] = [];
  for (const [bundleId, { hidden }] of startedAhead) {
    if (!hidden) continue;
    startedAhead.delete(bundleId);
    quits.push(hidden.quit().catch(() => undefined));
  }
  await Promise.all(quits);
}

/** The app that an `open` step names, also the one that it opens a file with. */
export function appToOpen(step: MacStep): string | undefined {
  if (step.action !== "open") return undefined;
  return namesApp(step) ? step.text : step.with;
}
