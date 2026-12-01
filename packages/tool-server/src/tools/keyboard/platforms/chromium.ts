import { FAILURE_CODES, type Registry } from "@argent/registry";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../../blueprints/chromium-cdp";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import { fillChromium } from "../../fill/chromium";
import { CHROMIUM_NAMED_KEYS, charToChromiumKey } from "../chromium-keys";
import type { KeyboardParams, KeyboardResult } from "../types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isOutsideAscii = (char: string) => char.codePointAt(0)! >= 0x80;

async function runChromium(api: ChromiumCdpApi, params: KeyboardParams): Promise<KeyboardResult> {
  const delay = params.delayMs ?? 50;
  let keysPressed = 0;

  // ../index.ts rejects a request carrying both `text` and `key`, so at most
  // one of the two blocks below runs.
  if (params.text) {
    for (const char of params.text) {
      const desc = charToChromiumKey(char);
      if (!desc) {
        if (!isOutsideAscii(char)) {
          throw new InvalidToolInputError(`No CDP key descriptor for character "${char}"`, {
            error_code: FAILURE_CODES.KEYBOARD_CHARACTER_UNSUPPORTED,
            failure_stage: "keyboard_char_chromium",
            error_kind: "unsupported",
          });
        }
        await api.cdp.send("Input.insertText", { text: char });
        keysPressed++;
        await sleep(delay);
        continue;
      }
      await api.dispatchKeyEvent({
        type: "keyDown",
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
      });
      // Without the `char` event the focused input receives no value.
      await api.dispatchKeyEvent({ type: "char", text: desc.text });
      await api.dispatchKeyEvent({
        type: "keyUp",
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
      });
      keysPressed++;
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
      await api.dispatchKeyEvent({
        type: "keyDown",
        // Chromium needs carriage-return text for Enter's default form submission.
        ...(named.key === "Enter" ? { text: "\r" } : {}),
        key: named.key,
        code: named.code,
        windowsVirtualKeyCode: named.windowsVirtualKeyCode,
      });
      await sleep(delay);
      await api.dispatchKeyEvent({
        type: "keyUp",
        key: named.key,
        code: named.code,
        windowsVirtualKeyCode: named.windowsVirtualKeyCode,
      });
      keysPressed++;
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
        if (params.text) {
          for (const char of params.text) {
            if (!charToChromiumKey(char)) {
              throw new InvalidToolInputError(`No CDP key descriptor for character "${char}"`, {
                error_code: FAILURE_CODES.KEYBOARD_CHARACTER_UNSUPPORTED,
                failure_stage: "keyboard_char_chromium",
                error_kind: "unsupported",
              });
            }
          }
        }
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
