import { ServiceState } from "@argent/registry";
import { NATIVE_DEVTOOLS_NAMESPACE } from "../../src/blueprints/native-devtools";

type Resolve = (urn: string, options?: unknown) => Promise<unknown>;

const isLibrary = (urn: string): boolean => urn.startsWith(`${NATIVE_DEVTOOLS_NAMESPACE}:`);

/**
 * An app's Argent library, connected, that finds no cover and no control the
 * accessibility tree leaves out, and no screen transition or motion that
 * would drop a touch.
 */
const LIBRARY = {
  isConnected: () => true,
  queryViewHierarchy: async (
    _bundleId: string,
    method: string,
    params?: { points?: unknown[] }
  ): Promise<unknown> => {
    if (method === "ViewHierarchy.hitTestPoints") {
      return { results: (params?.points ?? []).map(() => ({ self: true })), controls: [] };
    }
    return {};
  },
};

/**
 * Gives a fake registry an iOS simulator app whose Argent library is
 * connected, as in an app Argent launched. Without it, every read of an
 * injectable app carries `hitCheckMissing`, and a step waits for the library.
 * Changes `registry` in place, so a test can keep the reference it gave out.
 */
export function withConnectedLibrary<R extends object>(registry: R): R {
  const target = registry as {
    resolveService?: Resolve;
    getServiceState?: (urn: string) => unknown;
  };
  const resolve = target.resolveService;
  const state = target.getServiceState;
  target.getServiceState = (urn) =>
    isLibrary(urn) ? ServiceState.RUNNING : state?.call(registry, urn);
  target.resolveService = async (urn, options) =>
    isLibrary(urn) ? LIBRARY : resolve!.call(registry, urn, options);
  return registry;
}
