import { setTimeout as sleep } from "node:timers/promises";
import type { DeviceInfo, Registry } from "@argent/registry";
import { axServiceRef, type AXServiceApi } from "../../blueprints/ax-service";
import type { PlatformImpl } from "../../utils/cross-platform-tool";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { findIosAlert } from "../alert/find-alert";
import { adaptAxTree } from "../ui-tree/ios";
import type { OpenUrlParams, OpenUrlServices, OpenUrlToolResult, PendingAlert } from "./types";

const CHECK_BUDGET_MS = 4_000;
const ALERT_WAIT_MS = 500;
const ALERT_POLL_MS = 100;
const OPEN_IN_PROMPT = /^Open in /;

const PENDING_ALERT_NOTE =
  'iOS asks whether to open the app, so the URL has not opened. Answer with `alert`: action "accept" opens it, "dismiss" cancels it.';

type Impl = PlatformImpl<OpenUrlServices, OpenUrlParams, OpenUrlToolResult>;

async function withinMs<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  const cancel = new AbortController();
  const timeUp = sleep(ms, undefined, { signal: cancel.signal }).catch(() => undefined);
  try {
    return await Promise.race([work, timeUp]);
  } finally {
    cancel.abort();
  }
}

async function axService(registry: Registry, device: DeviceInfo): Promise<AXServiceApi> {
  const ref = axServiceRef(device);
  return registry.resolveService<AXServiceApi>(ref.urn, ref.options);
}

async function readOpenPrompt(ax: AXServiceApi): Promise<PendingAlert | undefined> {
  try {
    const alert = findIosAlert(adaptAxTree(await ax.tree()));
    if (alert?.source !== "system" || !OPEN_IN_PROMPT.test(alert.title ?? "")) return undefined;
    return {
      ...(alert.title !== undefined ? { title: alert.title } : {}),
      ...(alert.message !== undefined ? { message: alert.message } : {}),
      buttons: alert.buttons.map((button) => button.label),
    };
  } catch {
    return undefined;
  }
}

function alertVisible(ax: AXServiceApi): Promise<boolean> {
  return ax
    .foregroundApp()
    .then((front) => front.alertVisible)
    .catch(() => false);
}

async function waitForOpenPrompt(
  registry: Registry,
  device: DeviceInfo
): Promise<PendingAlert | undefined> {
  if (await isTvOsSimulator(device.id)) return undefined;
  const ax = await axService(registry, device);
  const deadline = Date.now() + ALERT_WAIT_MS;
  let visible = await alertVisible(ax);
  while (!visible && Date.now() + ALERT_POLL_MS < deadline) {
    await sleep(ALERT_POLL_MS);
    visible = await alertVisible(ax);
  }
  return visible ? readOpenPrompt(ax) : undefined;
}

async function pendingOpenPrompt(
  registry: Registry,
  url: string,
  device: DeviceInfo
): Promise<PendingAlert | undefined> {
  if (/^https?:/i.test(url)) return undefined;
  const wait = waitForOpenPrompt(registry, device).catch(() => undefined);
  return withinMs(CHECK_BUDGET_MS, wait);
}

export function reportingPendingAlert(registry: Registry, impl: Impl): Impl {
  return {
    ...impl,
    handler: async (services, params, device, options) => {
      const result = await impl.handler(services, params, device, options);
      // The native-devtools precheck stopped the tool before it opened anything.
      if (!("opened" in result)) return result;
      const pendingAlert = await pendingOpenPrompt(registry, params.url, device);
      if (!pendingAlert) return result;
      return { ...result, opened: false, note: PENDING_ALERT_NOTE, pendingAlert };
    },
  };
}
