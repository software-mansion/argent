import { FAILURE_CODES } from "@argent/registry";
import type { FailureError, Registry } from "@argent/registry";
import type { MacosAppApi } from "../../../blueprints/macos-app";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { macosFailure } from "../../../utils/macos-apps";
import { macosPressKey, macosTypeText, resolveMacosApp } from "../../../utils/macos-input";
import { noFocusedFieldError } from "../../fill/errors";
import type { KeyboardParams, KeyboardResult } from "../types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The library's answer for the responder that takes the next key: whether it
 * edits text, whether that text is empty, and whether all of it is selected.
 */
interface MacosTextFocus {
  takesText?: boolean;
  empty?: boolean | null;
  allSelected?: boolean | null;
}

async function textFocus(app: MacosAppApi): Promise<MacosTextFocus> {
  try {
    return ((await app.call("Input.textFocus", {})) ?? {}) as MacosTextFocus;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!/Unsupported method: Input\.textFocus/.test(message)) throw err;
    throw macosFailure(
      `The argent library running in ${app.bundleId} is older than this argent and cannot tell ` +
        `whether a text field has focus, so nothing was cleared. Restart the app with ` +
        `restart-app to load the current library, then retry.`,
      FAILURE_CODES.MACOS_APP_LIBRARY_OUTDATED,
      "keyboard_clear_macos_focus",
      "unsupported",
      err
    );
  }
}

function clearFailed(message: string, stage: string): FailureError {
  return macosFailure(message, FAILURE_CODES.FILL_NOT_VERIFIED, stage, "unknown");
}

/**
 * Selects the focused field's text and deletes it, as a user would. Each key
 * waits for the library to confirm the field: with a list focused, Command-A
 * selects every row and Backspace deletes them in apps such as Mail.
 */
async function clearField(app: MacosAppApi): Promise<void> {
  const before = await textFocus(app);
  if (before.takesText !== true) throw noFocusedFieldError("keyboard_clear_macos_no_focus");
  if (before.empty === true) return;
  await macosPressKey(app, "command+a");
  const selected = await textFocus(app);
  if (selected.takesText !== true) {
    throw clearFailed(
      "After command+a, the focus is no longer in a text field, so nothing was deleted. Read " +
        "the screen before retrying.",
      "keyboard_clear_macos_focus_moved"
    );
  }
  if (selected.allSelected !== true) {
    throw clearFailed(
      "command+a did not select all the text of the focused field, so nothing was deleted. The " +
        "app may have no Edit > Select All menu item. Delete the text with key backspace instead.",
      "keyboard_clear_macos_select"
    );
  }
  if (selected.empty === true) return;
  await macosPressKey(app, "backspace");
  const after = await textFocus(app);
  if (after.takesText !== true || after.empty !== true) {
    throw clearFailed(
      "The field was not read back empty after command+a and backspace. Read it before retrying.",
      "keyboard_clear_macos_not_empty"
    );
  }
}

/**
 * Mac app: the app can stay in the background. No character is refused: one
 * without a US key is inserted instead (`macosTypeText`). `key` also takes
 * modifiers (`command+a`).
 */
export function makeMacosImpl(
  registry: Registry
): PlatformImpl<Record<string, unknown>, KeyboardParams, KeyboardResult> {
  return {
    handler: async (_services, params, device) => {
      const app = await resolveMacosApp(registry, device, "keyboard");
      if (params.clear) {
        await clearField(app);
        if (!params.text) return { typed: "", keys: 0, cleared: true };
        const { count: keys } = await macosTypeText(app, params.text, { delayMs: params.delayMs });
        return { typed: params.text, keys, cleared: true };
      }
      // ../index.ts rejects a request carrying both, so at most one runs.
      if (params.text) {
        const { count: keys } = await macosTypeText(app, params.text, { delayMs: params.delayMs });
        return { typed: params.text, keys };
      }
      if (params.key) {
        const count = params.repeat ?? 1;
        const delay = params.delayMs ?? 50;
        for (let i = 0; i < count; i++) {
          await macosPressKey(app, params.key);
          if (i < count - 1) await sleep(delay);
        }
        return { typed: params.key, keys: count };
      }
      return { typed: "", keys: 0 };
    },
  };
}
