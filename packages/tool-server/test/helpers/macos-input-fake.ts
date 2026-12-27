import { vi } from "vitest";
import { isFlagEnabled } from "@argent/configuration-core";
import { FAILURE_CODES, Registry } from "@argent/registry";
import {
  actsOnApp,
  macosAppRef,
  type MacosAppApi,
  type MacosAppConnection,
  type MacosRelaunchObserver,
} from "../../src/blueprints/macos-app";
import { resolveDevice } from "../../src/utils/device-info";
import { macosFailure } from "../../src/utils/macos-apps";

export const MAC_ID = "macos-app-com.example.Probe";
export const MAC_BUNDLE_ID = "com.example.Probe";
export const MAC_PID = 4321;
export const MAC_URN = macosAppRef(resolveDevice(MAC_ID)).urn;

export interface LibraryCall {
  method: string;
  params: Record<string, unknown>;
  opts?: { timeoutMs?: number; runLate?: boolean; connection?: MacosAppConnection };
}

type Handlers = Record<string, (params: Record<string, unknown>) => unknown>;

/**
 * A stand-in for the in-app library of a Mac app: `handlers` answer by method,
 * anything else answers `{}`. Each reply resolves a microtask later, and
 * `overlapped()` says whether a request went out before the previous one
 * answered. `connect()` hands out the current connection, which
 * `closeConnection()` closes: a call bound to it then fails without reaching
 * the handlers. `relaunch()` plays argent restarting the app: the observers'
 * `beforeQuit`, then a new connection (to process `pid`) and their
 * `afterLaunch`; `refuseQuit()` plays a quit the app refused, and `launch()`
 * argent starting the app again after it quit by itself.
 */
export function fakeMacosApp(handlers: Handlers = {}) {
  const calls: LibraryCall[] = [];
  let pending = 0;
  let overlapped = false;
  const makeConnection = (pid: number) => {
    const state = { open: true };
    const conn: MacosAppConnection = {
      pid,
      get isOpen() {
        return state.open;
      },
    };
    return { conn, state };
  };
  let current = makeConnection(MAC_PID);
  const connection = current.conn;
  const observers = new Set<MacosRelaunchObserver>();
  const call = async function (
    this: Pick<MacosAppApi, "acted"> | void,
    method: string,
    params: Record<string, unknown> = {},
    opts?: LibraryCall["opts"]
  ) {
    if (opts?.connection && !opts.connection.isOpen) {
      throw macosFailure(
        `The connection to ${MAC_BUNDLE_ID} that ${method} was bound to has closed.`,
        FAILURE_CODES.MACOS_APP_CONNECTION_LOST,
        "macos_app_connection",
        "unknown"
      );
    }
    if (this && actsOnApp(method, params)) this.acted = (this.acted ?? 0) + 1;
    if (pending > 0) overlapped = true;
    pending++;
    calls.push({ method, params, ...(opts ? { opts } : {}) });
    try {
      await Promise.resolve();
      return handlers[method]?.(params) ?? {};
    } finally {
      pending--;
    }
  };
  const app = {
    bundleId: MAC_BUNDLE_ID,
    call: vi.fn(call),
    connect: vi.fn(async () => current.conn),
    handshake: vi.fn(() =>
      current.state.open
        ? { bundleId: MAC_BUNDLE_ID, pid: current.conn.pid, platform: "macos", protocol: 1 }
        : null
    ),
    observeRelaunch: vi.fn((observer: MacosRelaunchObserver) => {
      observers.add(observer);
      return () => observers.delete(observer);
    }),
  } as unknown as MacosAppApi;
  return {
    app,
    calls,
    connection,
    closeConnection: () => {
      current.state.open = false;
    },
    /** The connection calls go over now: a relaunch replaces it. */
    currentConnection: () => current.conn,
    observerCount: () => observers.size,
    relaunch: async (pid = MAC_PID, betweenQuitAndLaunch: () => Promise<void> = async () => {}) => {
      for (const observer of [...observers]) await observer.beforeQuit();
      current.state.open = false;
      await betweenQuitAndLaunch();
      current = makeConnection(pid);
      for (const observer of [...observers]) await observer.afterLaunch(current.conn);
    },
    /** argent starts the app after it quit by itself: no quit, just a new connection. */
    launch: async (pid = MAC_PID) => {
      current.state.open = false;
      current = makeConnection(pid);
      for (const observer of [...observers]) await observer.afterLaunch(current.conn);
    },
    refuseQuit: async () => {
      for (const observer of [...observers]) await observer.beforeQuit();
      for (const observer of [...observers]) await observer.afterLaunch(current.conn);
    },
    overlapped: () => overlapped,
  };
}

/**
 * A registry with `tools`, gated on the real flags, whose services are `app`
 * and `services` (by URN). Every URN a tool resolves is recorded, so a test can
 * prove a Mac id reaches no other backend.
 */
export function macosToolRegistry(
  app: MacosAppApi,
  tools: (registry: Registry) => unknown[],
  services: Record<string, unknown> = {}
) {
  const registry = new Registry({ isFlagEnabled: (flag) => isFlagEnabled(flag) });
  const urns: string[] = [];
  vi.spyOn(registry, "resolveService").mockImplementation(async (urn: string) => {
    urns.push(urn);
    if (urn === MAC_URN) return app as never;
    if (urn in services) return services[urn] as never;
    throw new Error(`a Mac id reached ${urn}`);
  });
  for (const tool of tools(registry)) registry.registerTool(tool as never);
  return { registry, urns };
}

export const errorOf = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error("expected a failure, and nothing failed");
    },
    (e: unknown) => e as Error
  );
