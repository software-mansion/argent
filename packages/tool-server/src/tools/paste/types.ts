import type { z } from "zod";
import type { pasteZodSchema } from "./schema";

export type PasteParams = z.infer<typeof pasteZodSchema>;

/**
 * What a platform handler gets: `text` resolved, and `hasSecrets` set when it
 * held a `{{secret:…}}` placeholder. The schema has no such key and zod drops
 * unknown ones, so only `execute` can set it.
 */
export type PasteDispatchParams = PasteParams & { hasSecrets?: boolean };

export interface PasteResult {
  pasted: true;
  /**
   * Set when the text was typed instead of pasted: a secret, on a simulator
   * Device Hub has opened.
   */
  via?: "keyboard";
  /** iOS simulator: the field was empty and now holds the text (true), or does not (false). */
  verified?: boolean;
  /** Set with `verified: false`: why the field may not hold the text. */
  warning?: string;
}

/**
 * No declared services: each branch resolves simulator-server lazily, after
 * rejecting a TV target.
 */
export type PasteServices = Record<string, never>;
