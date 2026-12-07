import type { ResolvedTarget, TargetSelector } from "../../utils/resolve-target";

export interface KeyboardParams {
  udid: string;
  text?: string;
  /**
   * Rejected alongside `text` in ./index.ts, so a backend sees at most one of
   * the two. Not valid on TV targets.
   */
  key?: string;
  /** Semantic element to focus/tap before clearing or typing. */
  target?: TargetSelector;
  /** Clear the focused field before typing `text` (or alone). Rejected alongside `key` in ./index.ts. */
  clear?: boolean;
  /** Press enter/return after typing `text`. Requires `text` and cannot combine with `key`. */
  submit?: boolean;
  /** Number of times to press `key` (1–100, default 1). Rejected without `key` in ./index.ts. */
  repeat?: number;
  delayMs?: number;
}

export interface KeyboardResult {
  typed: string;
  keys: number;
  /** Set when `target` was resolved and tapped to focus the field before typing. */
  resolved?: ResolvedTarget;
  /** Set when `clear: true` emptied the focused field. */
  cleared?: true;
  /** Set when `submit: true` pressed enter after typing `text`. */
  submitted?: true;
  /**
   * Physical iOS only: the target app was backgrounded and the runner
   * re-fronted it to deliver this input, so the foreground screen changed as
   * a side effect. Set only when true.
   */
  reactivated?: true;
  /**
   * iOS simulator only, and only when the focused field was empty before
   * typing: whether it held the typed text right after typing (before any
   * `submit: true` Enter press; a secure field checks bullet count). A capital
   * iOS put at the start of a word still counts as the typed text. Absent when
   * no such check ran.
   */
  verified?: boolean;
  /** Warning from readback verification (`verified: false`), `submit: true` skips/caveats, or Enter dispatch. */
  warning?: string;
}
