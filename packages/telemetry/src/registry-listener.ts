import { FAILURE_CODES, getFailureSignalOrFallback, type Registry } from "@argent/registry";
import { track } from "./index.js";
import type { Platform, TelemetryDeviceKind } from "./events.js";
import { aiTelemetryFromMeta, type AiTelemetryProps } from "./ai-identity.js";

// Filled by the HTTP layer so registry lifecycle events carry platform and
// coarse AI-client context without raw params.
interface InvocationMeta extends AiTelemetryProps {
  /** Vendor label of the external provider supplying the target device. */
  device_provider?: string;
  platform?: Platform;
  device_kind?: TelemetryDeviceKind;
  /** The caller opted out of telemetry: nothing is recorded or counted for the invocation. */
  telemetryOff?: true;
}

interface AttachHandle {
  /** Idempotent unsubscribe. */
  detach: () => void;
  recordInvocation: (toolInvocationId: string, meta: InvocationMeta) => () => void;
  /** Counter exposed for the `toolserver:stop` payload. */
  getTotalToolCalls: () => number;
}

export function attachRegistryTelemetry(registry: Registry): AttachHandle {
  const activeMetaByInvocationId = new Map<string, InvocationMeta>();
  let totalToolCalls = 0;

  function consumeActiveMeta(toolInvocationId: string): InvocationMeta {
    const meta = activeMetaByInvocationId.get(toolInvocationId);
    if (meta) activeMetaByInvocationId.delete(toolInvocationId);
    return meta ?? {};
  }

  const onInvoked = (
    toolId: string,
    toolInvocationId: string,
    _msg: string,
    calledAs?: string
  ): void => {
    const meta = activeMetaByInvocationId.get(toolInvocationId) ?? {};
    if (meta.telemetryOff) return;
    totalToolCalls += 1;
    track("tool:invoke", {
      tool: toolId,
      ...(calledAs ? { alias_used: true } : {}),
      tool_invocation_id: toolInvocationId,
      ...(meta.device_provider ? { device_provider: meta.device_provider } : {}),
      ...(meta.platform ? { platform: meta.platform } : {}),
      ...(meta.device_kind ? { device_kind: meta.device_kind } : {}),
      ...aiTelemetryFromMeta(meta),
    });
  };

  const onCompleted = (
    toolId: string,
    toolInvocationId: string,
    durationMs: number,
    _msg: string,
    calledAs?: string
  ): void => {
    const meta = consumeActiveMeta(toolInvocationId);
    if (meta.telemetryOff) return;
    track("tool:complete", {
      tool: toolId,
      ...(calledAs ? { alias_used: true } : {}),
      tool_invocation_id: toolInvocationId,
      ...(meta.device_provider ? { device_provider: meta.device_provider } : {}),
      ...(meta.platform ? { platform: meta.platform } : {}),
      ...(meta.device_kind ? { device_kind: meta.device_kind } : {}),
      duration_ms: durationMs,
      ...aiTelemetryFromMeta(meta),
    });
  };

  const onFailed = (
    toolId: string,
    toolInvocationId: string,
    error: Error,
    durationMs = 0,
    _msg?: string,
    calledAs?: string
  ): void => {
    const meta = consumeActiveMeta(toolInvocationId);
    if (meta.telemetryOff) return;
    const signal = getFailureSignalOrFallback(error, {
      error_code: FAILURE_CODES.REGISTRY_TOOL_FAILURE_UNCLASSIFIED,
      failure_stage: "registry_tool_failed_event",
      failure_area: "registry",
      error_kind: "unknown",
    });
    track("tool:fail", {
      tool: toolId,
      ...(calledAs ? { alias_used: true } : {}),
      tool_invocation_id: toolInvocationId,
      ...(meta.device_provider ? { device_provider: meta.device_provider } : {}),
      ...(meta.platform ? { platform: meta.platform } : {}),
      ...(meta.device_kind ? { device_kind: meta.device_kind } : {}),
      duration_ms: durationMs,
      ...signal,
      ...aiTelemetryFromMeta(meta),
    });
  };

  registry.events.on("toolInvoked", onInvoked);
  registry.events.on("toolCompleted", onCompleted);
  registry.events.on("toolFailed", onFailed);

  function recordInvocation(toolInvocationId: string, meta: InvocationMeta): () => void {
    activeMetaByInvocationId.set(toolInvocationId, meta);
    return () => {
      if (activeMetaByInvocationId.get(toolInvocationId) === meta) {
        activeMetaByInvocationId.delete(toolInvocationId);
      }
    };
  }

  return {
    detach: () => {
      registry.events.off("toolInvoked", onInvoked);
      registry.events.off("toolCompleted", onCompleted);
      registry.events.off("toolFailed", onFailed);
      activeMetaByInvocationId.clear();
    },
    recordInvocation,
    getTotalToolCalls: () => totalToolCalls,
  };
}
