import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { DeviceInfo, Registry, ToolCapability, ToolDefinition } from "@argent/registry";
import type { UiTree } from "../ui-tree/index";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { InvalidToolInputError, UnsupportedOperationError } from "../../utils/capability";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { getDescribeTapPoint } from "../describe/contract";
import { iosRequires } from "../describe/platforms/ios";
import { androidRequires } from "../describe/platforms/android";
import { readIosUiTree } from "../ui-tree/ios";
import { readAndroidScreen } from "../ui-tree/android";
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
  closed?: boolean;
}

type Action = "get" | "accept" | "dismiss" | "press";

const CLOSE_CHECK_MS = 2_000;
const CLOSE_POLL_MS = 400;

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
};

const zodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
  action: z
    .enum(["get", "accept", "dismiss", "press"])
    .optional()
    .describe(
      'get: read the dialog. accept: press its affirmative button (Allow While Using App, Allow, OK). dismiss: press its negative button (Don\'t Allow, Deny, Cancel), or Wait on an "isn\'t responding" dialog, else a lone OK, else Android back; never Delete or another action. press: press `button`. Default "press" with `button`, else "get".'
    ),
  button: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Button label to press with action "press". The choices of an action sheet or an Android list dialog are buttons, except check box and radio button choices in a dialog with buttons.'
    ),
});

type Params = z.infer<typeof zodSchema>;

function present(alert: FoundAlert): Result {
  return {
    present: true,
    ...(alert.title !== undefined ? { title: alert.title } : {}),
    ...(alert.message !== undefined ? { message: alert.message } : {}),
    buttons: alert.buttons.map((b) => b.label),
    source: alert.source,
  };
}

function defaultAction(params: Pick<Params, "action" | "button">): Action {
  return params.action ?? (params.button ? "press" : "get");
}

function actionOf(params: Params): Action {
  const action = defaultAction(params);
  if (params.button && action !== "press") {
    throw new InvalidToolInputError(`\`button\` needs action "press", not "${action}".`);
  }
  return action;
}

function chooseButton(alert: FoundAlert, action: Action, label: string | undefined): AlertButton {
  if (action === "press") {
    if (!label) {
      throw new InvalidToolInputError('action "press" needs `button`, one of the alert\'s labels.');
    }
    return findButtonByLabel(alert, label);
  }
  return pickButton(alert, action === "dismiss" ? "dismiss" : "accept");
}

function sameAlert(a: FoundAlert, b: FoundAlert | undefined): boolean {
  if (!b) return false;
  const labels = (alert: FoundAlert) => alert.buttons.map((button) => button.label).join("\n");
  return a.title === b.title && a.message === b.message && labels(a) === labels(b);
}

async function pressButton(registry: Registry, udid: string, button: AlertButton): Promise<void> {
  if (button.key) {
    await registry.invokeTool("button", { udid, button: button.key });
    return;
  }
  await registry.invokeTool("gesture-tap", { udid, ...getDescribeTapPoint(button.frame) });
}

export function nonEmptyTree(tree: UiTree): UiTree {
  if (tree.roots.every((root) => root.children.length === 0)) {
    throw new Error(
      "The accessibility tree is empty, so it is unknown whether a dialog shows. Call alert again in a moment."
    );
  }
  return tree;
}

async function readOrSkip(
  read: () => Promise<FoundAlert | undefined>
): Promise<{ alert: FoundAlert | undefined } | undefined> {
  try {
    return { alert: await read() };
  } catch {
    return undefined;
  }
}

async function closedAfterPress(
  alert: FoundAlert,
  read: () => Promise<FoundAlert | undefined>
): Promise<boolean | undefined> {
  const deadline = Date.now() + CLOSE_CHECK_MS;
  let readOnce = false;
  do {
    await sleep(CLOSE_POLL_MS);
    const after = await readOrSkip(read);
    if (after) {
      readOnce = true;
      if (!sameAlert(alert, after.alert)) return true;
    }
  } while (Date.now() < deadline);
  return readOnce ? false : undefined;
}

export async function handleAlert(
  registry: Registry,
  params: Params,
  read: () => Promise<FoundAlert | undefined>
): Promise<Result> {
  const action = actionOf(params);
  const alert = await read();
  if (action === "get") return alert ? present(alert) : { present: false, buttons: [] };
  if (!alert) {
    throw new InvalidToolInputError(
      `No alert is showing, so nothing was pressed. Check with action "get" after the step that should open it.`
    );
  }
  const button = chooseButton(alert, action, params.button);
  await pressButton(registry, params.udid, button);
  const closed = await closedAfterPress(alert, read);
  return { ...present(alert), pressed: button.label, ...(closed !== undefined ? { closed } : {}) };
}

export function createAlertTool(registry: Registry): ToolDefinition<Params, Result> {
  return {
    id: "alert",
    description: `Read or answer the dialog on screen: a permission prompt, a system alert, or an app alert.
Use when a dialog blocks the app, instead of describe + gesture-tap.
Returns { present, title, message, buttons, source, pressed, closed }. closed: false means the same dialog still showed after the tap; check it with get before pressing again. accept, dismiss, and press fail when no dialog shows; accept and dismiss fail with the button list when nothing matches.`,
    zodSchema,
    hideFromMcp: true,
    searchHint: "alert dialog permission prompt allow deny dismiss accept popup system",
    interaction: {
      startedMsg: ({ params }) => `Alert ${defaultAction(params)}`,
      completedMsg: ({ params }) => `Alert ${defaultAction(params)} done`,
      failedMsg: ({ params, failureSignal }) =>
        `Failed to ${defaultAction(params)} the alert: ${failureSignal.error_code}`,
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
          const read = async () =>
            findIosAlert(nonEmptyTree(await readIosUiTree(registry, device)));
          return handleAlert(registry, params, read);
        },
      },
      android: {
        requires: androidRequires,
        handler: async (_services, params, device) => {
          const read = async () => {
            const screen = await readAndroidScreen(registry, device);
            nonEmptyTree(screen.tree);
            return findAndroidAlert(screen);
          };
          return handleAlert(registry, params, read);
        },
      },
    }),
  };
}
