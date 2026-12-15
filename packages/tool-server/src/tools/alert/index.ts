import { z } from "zod";
import type { DeviceInfo, Registry, ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { InvalidToolInputError, UnsupportedOperationError } from "../../utils/capability";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { getDescribeTapPoint } from "../describe/contract";
import { iosRequires } from "../describe/platforms/ios";
import { androidRequires } from "../describe/platforms/android";
import { readIosUiTree } from "../ui-tree/ios";
import { readAndroidUiTree } from "../ui-tree/android";
import {
  findAndroidAlert,
  findButtonByLabel,
  findIosAlert,
  pickButton,
  type AlertButton,
  type FoundAlert,
} from "./find-alert";

interface Result {
  present: boolean;
  title?: string;
  message?: string;
  buttons: string[];
  source?: FoundAlert["source"];
  pressed?: string;
}

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
};

const zodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
  action: z
    .enum(["get", "accept", "dismiss", "press"])
    .default("get")
    .describe(
      'get: read the dialog. accept: press its affirmative button (Allow While Using App, Allow, OK). dismiss: press its negative button (Don\'t Allow, Deny, Cancel). press: press `button`. Default "get".'
    ),
  button: z.string().min(1).optional().describe('Button label to press with action "press".'),
});

type Params = z.infer<typeof zodSchema>;

function present(alert: FoundAlert, pressed?: AlertButton): Result {
  return {
    present: true,
    ...(alert.title !== undefined ? { title: alert.title } : {}),
    ...(alert.message !== undefined ? { message: alert.message } : {}),
    buttons: alert.buttons.map((b) => b.label),
    source: alert.source,
    ...(pressed ? { pressed: pressed.label } : {}),
  };
}

function chooseButton(alert: FoundAlert, params: Params): AlertButton {
  if (params.action === "press") {
    if (!params.button) {
      throw new InvalidToolInputError('action "press" needs `button`, one of the alert\'s labels.');
    }
    return findButtonByLabel(alert, params.button);
  }
  return pickButton(alert, params.action === "dismiss" ? "dismiss" : "accept");
}

async function handleAlert(
  registry: Registry,
  params: Params,
  alert: FoundAlert | undefined
): Promise<Result> {
  if (params.action === "get") return alert ? present(alert) : { present: false, buttons: [] };
  if (!alert) {
    throw new InvalidToolInputError(
      `No alert is showing, so nothing was pressed. Check with action "get" after the step that should open it.`
    );
  }
  const button = chooseButton(alert, params);
  await registry.invokeTool("gesture-tap", {
    udid: params.udid,
    ...getDescribeTapPoint(button.frame),
  });
  return present(alert, button);
}

export function createAlertTool(registry: Registry): ToolDefinition<Params, Result> {
  return {
    id: "alert",
    description: `Read or answer the dialog on screen: a permission prompt, a system alert, or an app alert.
Use instead of describe + gesture-tap when a dialog blocks the app.
Returns { present, title, message, buttons, source, pressed }. accept, dismiss, and press fail when no dialog shows; accept and dismiss fail with the button list when no button matches.`,
    zodSchema,
    searchHint: "alert dialog permission prompt allow deny dismiss accept popup system",
    interaction: {
      startedMsg: ({ params }) => `Alert ${params.action ?? "get"}`,
      completedMsg: ({ params }) => `Alert ${params.action ?? "get"} done`,
      failedMsg: ({ params, failureSignal }) =>
        `Failed to ${params.action ?? "get"} the alert: ${failureSignal.error_code}`,
    },
    capability,
    services: () => ({}),
    execute: dispatchByPlatform({
      toolId: "alert",
      capability,
      ios: {
        requires: iosRequires,
        handler: async (_services, params, device: DeviceInfo) => {
          if (await isTvOsSimulator(device.id)) {
            throw new UnsupportedOperationError("alert", device, "tvOS");
          }
          const tree = await readIosUiTree(registry, device);
          return handleAlert(registry, params, findIosAlert(tree));
        },
      },
      android: {
        requires: androidRequires,
        handler: async (_services, params, device) => {
          const tree = await readAndroidUiTree(registry, device);
          return handleAlert(registry, params, findAndroidAlert(tree));
        },
      },
    }),
  };
}
