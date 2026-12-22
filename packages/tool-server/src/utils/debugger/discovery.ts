import { existsSync } from "node:fs";
import { FAILURE_CODES, FailureError, type Registry } from "@argent/registry";

export interface CDPTarget {
  id: string;
  title: string;
  description: string;
  /**
   * The bundle id or package name the app registered with. Metro 0.76 has no
   * such field and sends it as `description`.
   */
  appId?: string;
  webSocketDebuggerUrl: string;
  deviceName?: string;
  /** Legacy inspector-proxy only. Its synthetic reload page reports "don't use". */
  vm?: string;
  reactNative?: {
    logicalDeviceId?: string;
    capabilities?: {
      nativePageReloads?: boolean;
      prefersFuseboxFrontend?: boolean;
      nativeSourceCodeFetching?: boolean;
    };
  };
}

interface MetroInfo {
  port: number;
  projectRoot: string;
  targets: CDPTarget[];
}

/**
 * The legacy inspector-proxy advertises a synthetic page next to each real one
 * ("React Native Experimental (Improved Chrome Reloads)") flagged with this vm.
 * It is not a JS runtime. Filtering it here rather than at selection time also
 * makes a list holding only the decoy read as "no targets".
 */
const DECOY_VM = "don't use";

/**
 * Expo CLI sends `encodeURI(projectRoot)` and RN CLI 20.2 the pathname of a
 * file URL, so a space arrives as "%20" and a non-ASCII letter as its UTF-8
 * escapes. Older RN CLIs send the raw path, which may hold a literal "%": a
 * value that exists on disk as sent, or that does not decode, is kept as is.
 */
function decodeProjectRoot(raw: string): string {
  if (!raw.includes("%") || existsSync(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * A bare fetch TypeError would escape as an opaque 500; report the "not
 * running" failure the caller (and the metro-debugger skill) acts on. Metro can
 * also die between reads (accepted /status, gone before the body or before
 * /json/list), so every read reports it.
 */
function metroNotRunningError(port: number, stage: string, err: unknown): FailureError {
  return new FailureError(
    `Metro at port ${port} is not running (got: ${err instanceof Error ? err.message : String(err)}). ` +
      `Do not retry in a loop — the result will not change until Metro is started. ` +
      `Start Metro with the project's own start script if it has one (else \`npx react-native start\` or \`npx expo start\`) or ask the user, ` +
      `wait for it to report ready, then retry once.`,
    {
      error_code: FAILURE_CODES.DEBUGGER_METRO_NOT_RUNNING,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "network",
    }
  );
}

async function listTargets(port: number): Promise<CDPTarget[]> {
  let listRes: Response;
  try {
    listRes = await fetch(`http://localhost:${port}/json/list`);
  } catch (err) {
    throw metroNotRunningError(port, "debugger_discover_metro_list", err);
  }
  // Anything answering "packager-status:running" reaches this parse, so a
  // non-array body (an HTML error page, or a bare JSON string whose `.length`
  // would sail through the caller's check) must land on the same clean failure
  // as an empty list, not a TypeError deeper in target selection.
  const parsed = await listRes.json().catch(() => null);
  return (Array.isArray(parsed) ? (parsed as CDPTarget[]) : []).filter((t) => t?.vm !== DECOY_VM);
}

export function noAppAttachedError(port: number): FailureError {
  return new FailureError(
    `Metro at port ${port} has no CDP targets — is a React Native app connected? ` +
      `Launch or restart the RN app on the target device (launch-app / restart-app), ` +
      `then call debugger-connect: it waits for the app to attach. On Android, a missing ` +
      `port reverse-proxy is the most common cause (see the metro-debugger skill's Android prerequisites). ` +
      `On a physical iPhone, the app needs Local Network access (Settings > Privacy & Security > ` +
      `Local Network) to reach Metro.`,
    {
      error_code: FAILURE_CODES.DEBUGGER_METRO_NO_TARGETS,
      failure_stage: "debugger_discover_metro_targets",
      failure_area: "tool_server",
      error_kind: "network",
    }
  );
}

const APP_ATTACH_WAIT_MS = 15_000;
const APP_ATTACH_POLL_MS = 250;

const appWaits = new Map<number, Promise<CDPTarget[]>>();
const expiredWaitAt = new Map<number, number>();
let appLaunchedAt = -Infinity;

const APP_LAUNCH_TOOLS = new Set(["launch-app", "restart-app", "open-url"]);

/** Allow a full wait again after each app launch, also one that an E2E test makes. */
export function waitInFullAfterAppLaunch(registry: Registry): void {
  registry.events.on("toolCompleted", (toolId) => {
    if (APP_LAUNCH_TOOLS.has(toolId)) appLaunchedAt = Date.now();
  });
}

/** Whether a call is waiting for an app to attach to the Metro on `port`. */
export function isWaitingForApp(port: number): boolean {
  return appWaits.has(port);
}

export function __resetAppWaitsForTesting(): void {
  appWaits.clear();
  expiredWaitAt.clear();
  appLaunchedAt = -Infinity;
}

function waitLimit(port: number): number {
  const expiredAt = expiredWaitAt.get(port);
  if (expiredAt === undefined || appLaunchedAt >= expiredAt) return APP_ATTACH_WAIT_MS;
  return Math.min(APP_ATTACH_WAIT_MS, Date.now() - expiredAt);
}

/**
 * Poll until an app attaches; empty when none does. After a wait that found
 * none, the next one lasts at most the time since then, so calls in a row return
 * soon. A launch through Argent allows the full time again, also to a wait in
 * progress.
 */
async function pollForTargets(port: number): Promise<CDPTarget[]> {
  const limit = Date.now() + waitLimit(port);
  const deadline = () => Math.max(limit, appLaunchedAt + APP_ATTACH_WAIT_MS);
  let targets: CDPTarget[] = [];
  while (targets.length === 0 && Date.now() < deadline()) {
    await new Promise((resolve) => setTimeout(resolve, APP_ATTACH_POLL_MS));
    targets = await listTargets(port);
  }
  if (targets.length > 0) expiredWaitAt.delete(port);
  else expiredWaitAt.set(port, Date.now());
  return targets;
}

function waitForTargets(port: number): Promise<CDPTarget[]> {
  const inProgress = appWaits.get(port);
  if (inProgress) return inProgress;
  const wait = pollForTargets(port).finally(() => appWaits.delete(port));
  appWaits.set(port, wait);
  return wait;
}

export async function discoverMetro(
  port: number,
  { waitForApp = false }: { waitForApp?: boolean } = {}
): Promise<MetroInfo> {
  let statusRes: Response;
  try {
    statusRes = await fetch(`http://localhost:${port}/status`);
  } catch (err) {
    throw metroNotRunningError(port, "debugger_discover_metro_status", err);
  }

  let statusText: string;
  try {
    statusText = await statusRes.text();
  } catch (err) {
    throw metroNotRunningError(port, "debugger_discover_metro_status_body", err);
  }
  if (!statusText.includes("packager-status:running")) {
    throw new FailureError(
      `Metro at port ${port} is not running (got: ${statusText.slice(0, 100)}). ` +
        `Something else is listening on this port — it did not answer like Metro. ` +
        `Do not retry in a loop; find the port Metro actually runs on (or start it), then retry once.`,
      {
        error_code: FAILURE_CODES.DEBUGGER_METRO_NOT_RUNNING,
        failure_stage: "debugger_discover_metro_status",
        failure_area: "tool_server",
        error_kind: "network",
      }
    );
  }

  // Optional: only source-map / file:line resolution needs it, and its absence
  // costs a location rather than yielding a wrong one (source fragments fail
  // closed; SourceMapsRegistry takes no project root — it fetches the map a
  // Debugger.scriptParsed names, drains it and keeps nothing, so it has no
  // source path to resolve against). Legacy Metro (RN 0.72, which Vega forks)
  // never sends it, and hard-failing there would also take down evaluate,
  // console logs and the network inspector.
  const projectRoot = decodeProjectRoot(statusRes.headers.get("X-React-Native-Project-Root") ?? "");

  let targets = await listTargets(port);
  if (!targets.length && waitForApp) targets = await waitForTargets(port);

  if (!targets.length) {
    throw noAppAttachedError(port);
  }

  return { port, projectRoot, targets };
}
