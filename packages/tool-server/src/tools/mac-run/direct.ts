import { agendaAppName, agendaBundleId, mayUseAgenda, requireAgenda, runAgenda } from "./agenda";
import { agendaRequestOf } from "./agenda-line";
import { NeedsConsent, type Risk } from "./consent";
import { runFiles } from "./files";
import { filesRequestOf } from "./files-line";
import type { Outcome } from "./outcome";
import type { DirectChange } from "./undo";

/** The steps that change something without the window of its app, for whoever asked for them. */

export type DirectWay = "files" | "events" | "reminders";

export interface DirectResult {
  /** What a new read showed. Missing when nothing was changed. */
  proof?: string;
  note?: string;
  change?: DirectChange;
  outcome?: Outcome;
}

export interface DirectContext {
  agreed?: Risk;
  signal?: AbortSignal;
  /** The folder that Finder shows in front. */
  frontFolder: () => Promise<string | null | undefined>;
  /** What is selected in Finder. */
  selectedPaths: () => Promise<string[]>;
}

/** The ways that macOS has not refused. */
export async function directWays(): Promise<DirectWay[]> {
  const [events, reminders] = await Promise.all([mayUseAgenda("event"), mayUseAgenda("reminder")]);
  return [
    "files",
    ...(events ? ["events" as const] : []),
    ...(reminders ? ["reminders" as const] : []),
  ];
}

export function requireAllowed(line: string, isAllowed: boolean): void {
  const request = agendaRequestOf(line);
  if (isAllowed || request?.act === "askAgain") return;
  const app = request ? agendaAppName(request) : "Finder";
  throw new Error(`the direct way is off: use ${app} itself`);
}

/** Throws when the step can't run now or needs a yes. It asks nobody and changes nothing. */
export async function requireDirect(line: string, isAllowed: boolean): Promise<void> {
  requireAllowed(line, isAllowed);
  const request = agendaRequestOf(line);
  if (request) return requireAgenda(request);
  const files = filesRequestOf(line)!;
  if (files.act !== "trash") return;
  const what = `${files.names.join(", ")} to the Trash`;
  throw new NeedsConsent({ kind: "delete", what, on: files.names });
}

/** The app whose entries the step changes. */
export function directBundleId(line: string): string | undefined {
  const request = agendaRequestOf(line);
  return request && agendaBundleId(request);
}

export async function runDirect(line: string, context: DirectContext): Promise<DirectResult> {
  const request = agendaRequestOf(line);
  if (request) return runAgenda(request, context);
  const { agreed, signal, frontFolder, selectedPaths } = context;
  return runFiles(filesRequestOf(line)!, {
    agreed,
    signal,
    selectedPaths,
    frontFolder: await frontFolder(),
  });
}
