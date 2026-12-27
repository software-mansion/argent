/** What the index holds. The shapes are those of `argent-macos-helper desktop-index`. */

export interface MenuItem {
  /** Titles from the menu bar down. */
  path: string[];
  handle: number;
  enabled?: false;
  marked?: true;
  key?: string;
}

export interface AppMenus {
  app: { pid: number; bundleId: string; name: string; path: string };
  items: MenuItem[];
  /** Other names of the titles, in the languages the Mac knows. */
  aliases: Record<string, string[]>;
}

export interface Named {
  names: string[];
}

export interface Catalog {
  apps: Array<Named & { path: string; bundleId: string }>;
  folders: Array<Named & { path: string }>;
  panes: Array<Named & { id: string; settings: Array<Named & { words: string }> }>;
}

export type HitKind = "menu" | "app" | "setting" | "folder" | "shortcut";

export interface CommandHit {
  /** The `mac-run` line that does it. */
  line: string;
  label: string;
  /** What else it is called, in the languages the Mac knows. */
  names?: string[];
  /** The app whose menu it is. That app has to be in front first. */
  app?: string;
  kind: HitKind;
  /** From 0 to 1. `RUNS_ALONE` in `find.ts` is the score from which a hit is right without a model. */
  score: number;
  /** Nothing is lost by it, and it can be taken back. */
  reversible: boolean;
  /** Score, reversibility and state all allow it to run without a model. */
  runnable: boolean;
  /** What follows the word `expect` in the step that proves it. Missing when no check is known. */
  expect?: string;
  /** What keeps it from running, such as "disabled" or "already so". */
  blocked?: string;
}
