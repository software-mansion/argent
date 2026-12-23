import { FAILURE_CODES } from "@argent/registry";
import type { ChromiumCdpApi } from "../blueprints/chromium-cdp";
import { dialogOpenError, type JsDialog } from "../chromium-server";
import type { DescribeFrame, DescribeNode, DescribeTreeData } from "../tools/describe/contract";
import { InvalidToolInputError } from "./capability";

// Chromium draws a JavaScript dialog outside the page and reports no geometry
// for it, so Argent lays one out itself: `describe` shows these frames, and
// `gesture-tap` maps a point in them back to the button.
const DIALOG_FRAME: DescribeFrame = { x: 0.25, y: 0.35, width: 0.5, height: 0.3 };
const MESSAGE_FRAME: DescribeFrame = { x: 0.27, y: 0.37, width: 0.46, height: 0.08 };
const PROMPT_FRAME: DescribeFrame = { x: 0.27, y: 0.47, width: 0.46, height: 0.06 };
const DISMISS_FRAME: DescribeFrame = { x: 0.45, y: 0.57, width: 0.12, height: 0.06 };
const ACCEPT_FRAME: DescribeFrame = { x: 0.61, y: 0.57, width: 0.12, height: 0.06 };

const DIALOG_HINT =
  "A JavaScript dialog blocks the page, so the page itself cannot be read, tapped, or captured until the dialog is answered. " +
  "Tap a button below or press enter (accept) or escape (dismiss) with keyboard; keyboard text fills a prompt. " +
  "screenshot fails while the dialog is open. The frames are Argent's own, not where the browser draws the dialog.";

interface DialogButton {
  label: string;
  frame: DescribeFrame;
  accept: boolean;
}

// The labels are the ones Chrome shows in English.
function buttonsOf(dialog: JsDialog): DialogButton[] {
  const leaving = dialog.type === "beforeunload";
  const accept = { label: leaving ? "Leave" : "OK", frame: ACCEPT_FRAME, accept: true };
  if (dialog.type === "alert") return [accept];
  return [{ label: "Cancel", frame: DISMISS_FRAME, accept: false }, accept];
}

export function dialogTree(dialog: JsDialog): DescribeTreeData {
  const leaving = dialog.type === "beforeunload";
  const children: DescribeNode[] = [];
  const message = leaving ? "Leave site? Changes you made may not be saved." : dialog.message;
  if (message) children.push({ role: "text", label: message, frame: MESSAGE_FRAME, children: [] });
  if (dialog.type === "prompt") {
    children.push({
      role: "input",
      label: "Prompt text",
      ...(dialog.promptText ? { value: dialog.promptText } : {}),
      frame: PROMPT_FRAME,
      focused: true,
      clickable: true,
      children: [],
    });
  }
  for (const { label, frame } of buttonsOf(dialog)) {
    children.push({ role: "button", label, frame, clickable: true, children: [] });
  }
  return {
    tree: {
      role: "html",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "dialog",
          label: `JavaScript ${dialog.type} dialog`,
          frame: DIALOG_FRAME,
          children,
        },
      ],
    },
    source: "cdp-dialog",
    hint: DIALOG_HINT,
  };
}

const contains = (f: DescribeFrame, x: number, y: number) =>
  x >= f.x && x <= f.x + f.width && y >= f.y && y <= f.y + f.height;

/** Taps the open dialog. False when none is open, so the tap belongs to the page. */
export async function tapDialog(api: ChromiumCdpApi, x: number, y: number): Promise<boolean> {
  const dialog = api.dialogs?.current();
  if (!dialog) return false;
  const button = buttonsOf(dialog).find((b) => contains(b.frame, x, y));
  if (button) {
    await api.dialogs!.answer(button.accept);
    return true;
  }
  // The prompt's field always has focus.
  if (dialog.type === "prompt" && contains(PROMPT_FRAME, x, y)) return true;
  throw dialogOpenError(
    dialog,
    "chromium_dialog_tap_missed",
    "The point is not on one of its buttons, so nothing was tapped. Call describe to see them."
  );
}

/** Replaces the text of the open prompt. False when no dialog is open. */
export function fillDialog(api: ChromiumCdpApi, text: string): boolean {
  const dialog = api.dialogs?.current();
  if (!dialog) return false;
  if (dialog.type !== "prompt") throw noTextFieldError(dialog);
  dialog.promptText = text;
  dialog.edited = true;
  return true;
}

/** Types into or answers the open dialog. Undefined when none is open. */
export async function typeInDialog(
  api: ChromiumCdpApi,
  params: { text?: string; key?: string; repeat?: number }
): Promise<{ keys: number } | undefined> {
  const dialog = api.dialogs?.current();
  if (!dialog) return undefined;
  if (params.text) {
    // Chromium opens a prompt with its default text selected.
    fillDialog(api, (dialog.edited ? dialog.promptText : "") + params.text);
    return { keys: [...params.text].length };
  }
  const repeat = params.repeat ?? 1;
  switch (params.key?.toLowerCase()) {
    case "enter":
    case "escape":
      await api.dialogs!.answer(params.key.toLowerCase() === "enter");
      return { keys: 1 };
    case "backspace": {
      const kept = [...dialog.promptText];
      const removed = dialog.edited ? repeat : kept.length;
      fillDialog(api, kept.slice(0, Math.max(0, kept.length - removed)).join(""));
      return { keys: repeat };
    }
    default:
      throw dialogOpenError(
        dialog,
        "chromium_dialog_key",
        `It takes the keys enter (accept), escape (dismiss), and backspace in a prompt, not "${params.key}". Nothing was pressed.`
      );
  }
}

function noTextFieldError(dialog: JsDialog): InvalidToolInputError {
  return new InvalidToolInputError(
    dialogOpenError(
      dialog,
      "chromium_dialog_text",
      "It has no text field, so nothing was typed. Answer it first: press enter to accept or escape to dismiss."
    ).message,
    {
      error_code: FAILURE_CODES.CHROMIUM_DIALOG_OPEN,
      failure_stage: "chromium_dialog_text",
      error_kind: "unsupported",
    }
  );
}
