import { FAILURE_CODES } from "@argent/registry";
import type { Registry } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import { iosDeviceRunnerRef, type IosDeviceRunnerApi } from "../../../blueprints/ios-device-runner";
import { requireCurrentIosDeviceApp } from "../../../utils/ios-device/app-session";
import { RunnerCommandError } from "../../../utils/ios-device/runner-client";
import {
  pressKeyboardDelete,
  pressKeyboardReturn,
  typeText,
  type MutationReply,
} from "../../../utils/ios-device/runner-commands";
import { fillByDeviceKeys } from "../../fill/keys";
import type { KeyboardParams, KeyboardResult } from "../types";

/**
 * The runner probes keyboard focus before typing and answers
 * TEXT_INPUT_NOT_FOCUSED when nothing has it. Map that to a caller-mistake
 * rejection with the action that fixes it; every other error passes through.
 */
async function mapNotFocused(send: Promise<MutationReply>): Promise<MutationReply> {
  try {
    return await send;
  } catch (error) {
    if (error instanceof RunnerCommandError && error.code === "TEXT_INPUT_NOT_FOCUSED") {
      throw new InvalidToolInputError(
        "Nothing on screen has keyboard focus. Tap the text field first, then retype.",
        {
          error_code: FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED,
          failure_stage: "keyboard_input_not_focused_ios_device",
          error_kind: "validation",
        }
      );
    }

    throw error;
  }
}

/**
 * Type into the focused element on a physical iOS device.
 * The named keys are `enter` and `backspace`.
 */
export function makeIosDeviceImpl(
  registry: Registry
): PlatformImpl<Record<string, unknown>, KeyboardParams, KeyboardResult> {
  return {
    requires: ["xcrun"],
    handler: async (_services, params, device) => {
      const key = params.key?.trim().toLowerCase();

      // Gate on the raw key. A whitespace-only name would otherwise succeed as a no-op.
      if (params.key && key !== "enter" && key !== "backspace") {
        throw new InvalidToolInputError(
          `Named key '${params.key}' is not supported on physical iOS devices: only 'enter' and 'backspace'. ` +
            "Type text into the focused field, or use gesture-tap to press on-screen keys.",
          {
            error_code: FAILURE_CODES.KEYBOARD_KEY_UNSUPPORTED,
            failure_stage: "keyboard_named_key_ios_device",
            error_kind: "unsupported",
          }
        );
      }

      // The schema refuses an empty request, but `{{secret:NAME}}` with an empty
      // value passes it and resolves to "" here: return before resolving the runner.
      if (!params.text && !key && !params.clear) {
        return {
          typed: "",
          keys: 0,
        };
      }

      // XCTest types whole strings and has no per-keycode HID surface. delayMs is ignored.
      let keys = 0;
      let reactivated = false;

      if (params.clear) {
        // No `cleared` here: 100 deletes before the caret and nothing reads the field back.
        const cleared = await fillByDeviceKeys(registry, device, "");
        reactivated ||= cleared.reactivated;
        if (!params.text) {
          return {
            typed: "",
            keys: 0,
            ...(reactivated ? { reactivated: true as const } : {}),
          };
        }
      }

      const bundleId = requireCurrentIosDeviceApp(device.id);
      const ref = iosDeviceRunnerRef(device);
      const api = await registry.resolveService<IosDeviceRunnerApi>(ref.urn, ref.options);

      if (params.text) {
        // Secret placeholders are already resolved by the execute wrapper.
        const typed = await mapNotFocused(typeText(api, bundleId, params.text));
        reactivated ||= typed.reactivated;
        keys += params.text.length;
      }

      const count = params.repeat ?? 1;

      if (key === "enter") {
        for (let i = 0; i < count; i++) {
          const pressed = await mapNotFocused(pressKeyboardReturn(api, bundleId));
          reactivated ||= pressed.reactivated;
          keys += 1;
        }
      }

      if (key === "backspace") {
        for (let i = 0; i < count; i++) {
          const pressed = await mapNotFocused(pressKeyboardDelete(api, bundleId));
          reactivated ||= pressed.reactivated;
          keys += 1;
        }
      }

      return {
        typed: params.text ?? params.key ?? "",
        keys,
        ...(reactivated ? { reactivated: true as const } : {}),
      };
    },
  };
}
