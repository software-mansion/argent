import {
  FAILURE_CODES,
  FailureError,
  TypedEventEmitter,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { classifyDevice } from "../utils/device-info";
import { watchMachine } from "../utils/sim-remote";

export const REMOTE_MACHINE_NAMESPACE = "RemoteMachine";

// One Argent Cloud login drives one machine, so one service stands for it.
const REMOTE_MACHINE_URN = `${REMOTE_MACHINE_NAMESPACE}:argent-cloud`;

/**
 * What a service of an Argent Cloud simulator declares as its dependencies, and
 * nothing for any other device.
 *
 * A service keyed by the simulator's UDID would otherwise outlive the lease it
 * was started under: the next lease can hand out the same UDID on a simulator
 * restored from its template, with the tunnels, the launchd environment and the
 * daemons the service set up all gone. As a dependent of the machine it is torn
 * down when the login stops driving that machine, and its factory runs again on
 * the next call.
 */
export function remoteMachineDependency(context: DeviceInfo | string): Record<string, string> {
  const deviceId = typeof context === "string" ? context : context.id;
  return classifyDevice(deviceId) === "ios-remote" ? { remoteMachine: REMOTE_MACHINE_URN } : {};
}

/** The machine an Argent Cloud login drives, for as long as it drives it. */
export const remoteMachineBlueprint: ServiceBlueprint<Record<string, never>, string> = {
  namespace: REMOTE_MACHINE_NAMESPACE,

  getURN() {
    return REMOTE_MACHINE_URN;
  },

  async factory(_deps, _payload, _options, signal) {
    const watch = await watchMachine(signal);
    const events = new TypedEventEmitter<ServiceEvents>();
    let disposed = false;

    watch.ended.then(
      () => {
        if (!disposed) events.emit("terminated");
      },
      (err: unknown) => {
        if (disposed) return;
        // The watch broke rather than reported a change. What it guarded can
        // no longer be trusted either way.
        events.emit(
          "terminated",
          new FailureError(
            `Lost track of the Argent Cloud machine: ${err instanceof Error ? err.message : String(err)}`,
            {
              error_code: FAILURE_CODES.REMOTE_MACHINE_WATCH_LOST,
              error_kind: "subprocess",
              failure_area: "tool_server",
              failure_stage: "remote_machine_watch",
            }
          )
        );
      }
    );

    return {
      api: {},
      dispose: async () => {
        disposed = true;
        watch.stop();
      },
      events,
    };
  },
};
