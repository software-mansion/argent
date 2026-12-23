import { FAILURE_CODES, type Registry } from "@argent/registry";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../../blueprints/chromium-cdp";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import { typeInDialog } from "../../../utils/chromium-dialog";
import { dialogOpenError } from "../../../chromium-server";
import { fillChromium } from "../../fill/chromium";
import { CHROMIUM_NAMED_KEYS, charToChromiumKey } from "../chromium-keys";
import type { KeyboardParams, KeyboardResult } from "../types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type KeyEvent = Parameters<ChromiumCdpApi["dispatchKeyEvent"]>[0];

const isOutsideAscii = (char: string) => char.codePointAt(0)! >= 0x80;

function assertTypeable(char: string): void {
  if (charToChromiumKey(char) || isOutsideAscii(char)) return;
  throw new InvalidToolInputError(`No CDP key descriptor for character "${char}"`, {
    error_code: FAILURE_CODES.KEYBOARD_CHARACTER_UNSUPPORTED,
    failure_stage: "keyboard_char_chromium",
    error_kind: "unsupported",
  });
}

async function runChromium(api: ChromiumCdpApi, params: KeyboardParams): Promise<KeyboardResult> {
  const inDialog = await typeInDialog(api, params);
  if (inDialog) return { typed: params.text ?? params.key ?? "", keys: inDialog.keys };

  const delay = params.delayMs ?? 50;
  let keysPressed = 0;
  const total = params.text ? [...params.text].length : (params.repeat ?? 1);
  // Sends one key's events. A key can open a dialog, after which the page gets
  // no more of them: the key itself counts, the ones after it do not.
  const press = async (events: KeyEvent[], gap = 0): Promise<void> => {
    if (keysPressed > 0) {
      const dialog = api.dialogs?.current();
      if (dialog) {
        throw dialogOpenError(
          dialog,
          "chromium_dialog_during_typing",
          `It opened after ${keysPressed} of ${total} keys, and the rest were not typed. Call describe to see its buttons.`
        );
      }
    }
    for (const [i, event] of events.entries()) {
      if (i > 0) {
        if (gap > 0) await sleep(gap);
        if (api.dialogs?.current()) break;
      }
      await api.dispatchKeyEvent(event);
    }
    keysPressed++;
  };

  // ../index.ts rejects a request carrying both `text` and `key`, so at most
  // one of the two blocks below runs.
  if (params.text) {
    for (const char of params.text) {
      const desc = charToChromiumKey(char);
      if (!desc) {
        assertTypeable(char);
        await api.cdp.send("Input.insertText", { text: char });
        keysPressed++;
        await sleep(delay);
        continue;
      }
      const { key, code, windowsVirtualKeyCode } = desc;
      await press([
        { type: "keyDown", key, code, windowsVirtualKeyCode },
        // Without the `char` event the focused input receives no value.
        { type: "char", text: desc.text },
        { type: "keyUp", key, code, windowsVirtualKeyCode },
      ]);
      await sleep(delay);
    }
  }

  if (params.key) {
    const lower = params.key.toLowerCase();
    // Own-property check: "constructor" would otherwise pass the falsy guard
    // with a garbage value and dispatch a broken CDP event.
    const named = Object.hasOwn(CHROMIUM_NAMED_KEYS, lower)
      ? CHROMIUM_NAMED_KEYS[lower]
      : undefined;
    if (!named) {
      // `key` is a free string, so an unknown name is a caller mistake → 400
      // (as on Android), in the KEYBOARD_KEY_UNSUPPORTED bucket (#420).
      throw new InvalidToolInputError(
        `Unknown key "${params.key}". Supported: ${Object.keys(CHROMIUM_NAMED_KEYS).join(", ")}`,
        {
          error_code: FAILURE_CODES.KEYBOARD_KEY_UNSUPPORTED,
          failure_stage: "keyboard_named_key_chromium",
          error_kind: "unsupported",
        }
      );
    }
    const count = params.repeat ?? 1;
    for (let i = 0; i < count; i++) {
      const { key, code, windowsVirtualKeyCode } = named;
      await press(
        [
          {
            type: "keyDown",
            // Chromium needs carriage-return text for Enter's default form submission.
            ...(key === "Enter" ? { text: "\r" } : {}),
            key,
            code,
            windowsVirtualKeyCode,
          },
          { type: "keyUp", key, code, windowsVirtualKeyCode },
        ],
        delay
      );
      if (i < count - 1) await sleep(delay);
    }
  }

  return { typed: params.text ?? params.key ?? "", keys: keysPressed };
}

export function makeChromiumImpl(
  registry: Registry
): PlatformImpl<Record<string, unknown>, KeyboardParams, KeyboardResult> {
  return {
    handler: async (_services, params, device) => {
      if (params.clear) {
        for (const char of params.text ?? "") assertTypeable(char);
        await fillChromium(registry, device, "");
        if (!params.text && !params.key) {
          return { typed: "", keys: 0, cleared: true };
        }
      }
      const ref = chromiumCdpRef(device);
      const chromium = await registry.resolveService<ChromiumCdpApi>(ref.urn, ref.options);
      const result = await runChromium(chromium, params);
      return params.clear ? { ...result, cleared: true } : result;
    },
  };
}
