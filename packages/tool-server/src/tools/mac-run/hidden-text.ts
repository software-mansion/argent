import type { LeanNode } from "../describe/platforms/macos-desktop-lean";
import { HIDDEN, hidesText } from "../../utils/macos-secret-fields";
import type { Risk } from "./consent";
import type { TextFocus } from "./focus";
import { nameOfStep, type MacStep } from "./steps";
import { wholeOf } from "./whole-text";

/** What a field for a secret holds. No reply of `mac-live` tells it, and none what a step typed there. */

export const isForSecret = ({ secure, label }: TextFocus) =>
  secure === true || hidesText({ label: label ?? undefined });

export const tellsNoContent = (node: LeanNode) =>
  new Error(`the ${node.role} "${node.label ?? ""}" is for a secret, so nothing tells its content`);

const hiddenName = ({ action }: MacStep) => `${action} ${HIDDEN}`;

/** How a report names a step that put a text into a field for a secret. */
export const secretStepName = (step: MacStep) =>
  ["type", "key"].includes(step.action) ? hiddenName(step) : nameOfStep(step);

/** The question before a step that puts a text into a field for a secret. */
export function withoutSecret(risk: Risk, step: MacStep): Risk {
  const what = risk.what.replaceAll(nameOfStep(step), hiddenName(step));
  return { ...risk, what, ...(risk.to !== undefined && { to: HIDDEN }) };
}

/** What was last copied out of a field for a secret, as long as the clipboard can hold it. */
let copied: string | undefined;

export function noteCopied(focus: TextFocus): void {
  copied = isForSecret(focus) ? wholeOf(focus) : undefined;
}

export const holdsCopiedSecret = (clipboard: string) =>
  clipboard.trim() !== "" && copied?.includes(clipboard.trim()) === true;
