import { z } from "zod";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type {
  DeviceInfo,
  Registry,
  ServiceRef,
  ToolCapability,
  ToolDefinition,
} from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import {
  assertSupported,
  InvalidToolInputError,
  UnsupportedOperationError,
} from "../../utils/capability";
import { isAndroidTv } from "../../utils/adb";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { isRemoteTvOsSimulator } from "../../utils/sim-remote";
import { redactSecretsFromError, resolveSecretPlaceholders } from "../../utils/secrets";
import { noteTypedSecrets } from "../../utils/typed-secrets";
import { iosRequires } from "../describe/platforms/ios";
import { androidRequires } from "../describe/platforms/android";
import { fillIos } from "./ios";
import { fillAndroid } from "./android";
import { fillChromium } from "./chromium";
import { fillByDeviceKeys } from "./keys";
import type { FillParams, FillResult } from "./types";
import { elementTargetFields, hasElementTarget } from "../../utils/element-target";
import { sleep } from "../../utils/timing";
import { isIosPhysicalDevice, resolveDevice } from "../../utils/device-info";
import { chromiumCdpRef } from "../../blueprints/chromium-cdp";
import { FOCUS_POLL_MS, FOCUS_WAIT_MS, focusTarget } from "./target";

export type { FillResult } from "./types";

// No Vega and no TV: a TV field is reached and typed through the focus engine,
// which has no way to replace a field's text. tvOS and Android TV share their
// platform with phones, so the handlers probe and refuse them before acting.
const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
};

const zodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
  text: z
    .string()
    .describe(
      'The text the focused field must hold afterwards; "" clears it. Supports `{{secret:<NAME>}}` placeholders like `keyboard`.'
    ),
  ...elementTargetFields,
});

type Params = z.infer<typeof zodSchema>;

async function tvKind(device: DeviceInfo): Promise<string | undefined> {
  if (device.platform === "ios" && !isIosPhysicalDevice(device)) {
    return (await isTvOsSimulator(device.id)) ? "tvOS" : undefined;
  }
  if (device.platform === "ios-remote") {
    return (await isRemoteTvOsSimulator(device.id)) ? "tvOS" : undefined;
  }
  if (device.platform === "android") {
    return (await isAndroidTv(device.id)) ? "Android TV" : undefined;
  }
  return undefined;
}

/** Refuses a device fill does not support before anything taps it. */
async function assertFillable(device: DeviceInfo): Promise<void> {
  assertSupported("fill", capability, device);
  const tv = await tvKind(device);
  if (tv) throw new UnsupportedOperationError("fill", device, tv);
}

function isNoFocusedField(err: unknown): boolean {
  return getFailureSignal(err)?.error_code === FAILURE_CODES.FILL_NO_FOCUSED_FIELD;
}

type FillAttempt = { result: FillResult } | { noFocus: unknown };

async function attemptFill(fill: () => Promise<FillResult>): Promise<FillAttempt> {
  try {
    return { result: await fill() };
  } catch (err) {
    if (isNoFocusedField(err)) return { noFocus: err };
    throw err;
  }
}

async function fillOnceFocused(fill: () => Promise<FillResult>): Promise<FillResult> {
  const deadline = Date.now() + FOCUS_WAIT_MS;
  let attempt = await attemptFill(fill);
  while ("noFocus" in attempt && Date.now() < deadline) {
    await sleep(FOCUS_POLL_MS);
    attempt = await attemptFill(fill);
  }
  if ("noFocus" in attempt) throw attempt.noFocus;
  return attempt.result;
}

export function createFillTool(registry: Registry): ToolDefinition<Params, FillResult> {
  const dispatch = dispatchByPlatform<
    Record<string, unknown>,
    Record<string, unknown>,
    FillParams,
    FillResult
  >({
    toolId: "fill",
    capability,
    ios: {
      requires: iosRequires,
      handler: async (_services, params, device) => {
        if (await isTvOsSimulator(device.id)) {
          throw new UnsupportedOperationError("fill", device, "tvOS");
        }
        return fillIos(registry, device, params.text);
      },
    },
    iosRemote: {
      requires: ["sim-remote"],
      handler: async (_services, params, device) => {
        if (await isRemoteTvOsSimulator(device.id)) {
          throw new UnsupportedOperationError("fill", device, "tvOS");
        }
        return fillIos(registry, device, params.text);
      },
    },
    iosDevice: {
      requires: ["xcrun"],
      handler: async (_services, params, device) => {
        // Nothing on a physical iPhone reads a field back.
        await fillByDeviceKeys(registry, device, params.text);
        return { verified: false };
      },
    },
    android: {
      requires: androidRequires,
      handler: async (_services, params, device) => {
        if (await isAndroidTv(device.id)) {
          throw new UnsupportedOperationError("fill", device, "Android TV");
        }
        return fillAndroid(registry, device, params.text);
      },
    },
    chromium: {
      handler: async (_services, params, device) => fillChromium(registry, device, params.text),
    },
  });

  return {
    id: "fill",
    description: `Set a text field to exactly \`text\`, replacing what it holds; "" clears it. Pass the field's \`ref\` or \`selector\` to tap it first, or fill the focused field.
Use when entering text into a field: one call instead of a tap and \`keyboard\`. Use \`keyboard\` for named keys such as enter.
Returns { verified }, never the text: true when the field was read back holding the text, false on a physical iPhone, where nothing can read it back.
Fails with FILL_TARGET_NOT_TEXT_FIELD when \`ref\` or \`selector\` names no enabled text field, FILL_TARGET_NOT_FOCUSED when the field that had focus keeps it after the tap, the ELEMENT_* codes of \`gesture-tap\` for \`ref\` or \`selector\`, FILL_NO_FOCUSED_FIELD when nothing editable has focus, FILL_NOT_VERIFIED when the field does not read back the text or the device does not answer in time, FILL_UNSUPPORTED_FIELD for a field that cannot take the text (a date or time input, a newline in a single-line field; on Chromium also text over the field's maxlength, text a number input does not hold as a number, whitespace around an email address, or focus in a cross-origin frame, a closed shadow root or an <embed>; nothing is changed). Fails if the device's ax-service or devtools helper predates fill; update argent. Works on iOS, Android, and Chromium, except TV targets.`,
    zodSchema,
    alwaysLoad: true,
    searchHint: "fill set replace clear text field input form ref selector",
    interaction: {
      // Never quote `text`: it may be a credential, and these messages reach
      // the event log.
      startedMsg: () => "Filling the focused field",
      completedMsg: () => "Filled the focused field",
      failedMsg: ({ failureSignal }) => `Failed to fill the field: ${failureSignal.error_code}`,
    },
    capability,
    services: (params): Record<string, ServiceRef> => {
      const device = resolveDevice(params.udid);
      return device.platform === "chromium" && hasElementTarget(params)
        ? { chromium: chromiumCdpRef(device) }
        : {};
    },
    execute: async (services, params, options) => {
      // Resolved here, after every logging boundary, as `keyboard` does.
      const { text, secrets } = resolveSecretPlaceholders(params.text, {
        clientSecrets: options?.clientSecrets,
      });
      noteTypedSecrets(params.udid, secrets);
      try {
        const fill = () => dispatch(services, { udid: params.udid, text }, options);
        if (!hasElementTarget(params)) return await fill();
        if (params.ref !== undefined && params.selector !== undefined) {
          throw new InvalidToolInputError("fill takes ref or selector, not both.");
        }
        const device = resolveDevice(params.udid);
        await assertFillable(device);
        await focusTarget(registry, device, services, params, options);
        return await fillOnceFocused(fill);
      } catch (err) {
        throw redactSecretsFromError(err, secrets);
      }
    },
  };
}
