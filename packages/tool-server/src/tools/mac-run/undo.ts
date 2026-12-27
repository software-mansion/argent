import { LOOKING } from "./run";
import { isRedo, isUndo, type MacStep } from "./steps";

/** Which steps acted, so that "undo that" takes back a direct change itself and never by command+z. */

/** What a step changed without the app, so that the Undo of the app does not know of it. */
export interface DirectChange {
  text: string;
  /** Takes back exactly this change and tells so. Throws, and changes nothing, when it can't. */
  takeBack(): Promise<string>;
}

export type UndoReply =
  | { status: "done"; step: number; text: string }
  /** The last step went through the app, so its own Undo is the right one. */
  | { status: "none" }
  | { status: "failed"; step: number; reason: string };

interface Act {
  step: number;
  change?: DirectChange;
}

const ONLY_SHOWS: ReadonlySet<string> = new Set([...LOOKING, "open", "scroll"]);

export class UndoLog {
  private readonly acts: Act[] = [];
  private lastUndone?: string;

  /** Throws for an Undo or a Redo of the app that would hit something else than the user means. */
  requireRightUndo(step: MacStep): void {
    const last = this.acts.at(-1)?.change;
    if (last && isUndo(step)) {
      throw new Error(
        `the last change, ${last.text}, did not go through the app, so its Undo would take back something else`
      );
    }
    if (this.lastUndone && isRedo(step)) {
      throw new Error(
        `${this.lastUndone}, which the app knows nothing of, so its Redo would do something else`
      );
    }
  }

  /** In doubt a step counts as one that acted, also when it failed. */
  note(step: MacStep, number: number, change?: DirectChange): void {
    if (ONLY_SHOWS.has(step.action) || isUndo(step)) return;
    this.lastUndone = undefined;
    this.acts.push({ step: number, change });
  }

  /** The Undo of the app has taken back the last step. */
  noteUndone(step: MacStep): void {
    if (isUndo(step)) this.acts.pop();
  }

  /** Takes back the last change if it was a direct one. */
  async undo(): Promise<UndoReply> {
    const last = this.acts.at(-1);
    if (!last?.change) return { status: "none" };
    try {
      const text = await last.change.takeBack();
      this.acts.pop();
      this.lastUndone = text;
      return { status: "done", step: last.step, text };
    } catch (err) {
      const reason = `${last.change.text} was not taken back: ${(err as Error).message}`;
      return { status: "failed", step: last.step, reason };
    }
  }
}
