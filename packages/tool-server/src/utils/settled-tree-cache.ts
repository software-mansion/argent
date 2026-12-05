import type { DescribeTreeData } from "../tools/describe/contract";
import { resolveDevice } from "./device-info";

/**
 * Short-lived hand-off of the tree `await-screen-idle` just settled on so the
 * immediately following post-action auto-describe (`x-argent-reuse-settled-tree: 1`)
 * does not pay a duplicate accessibility/DOM round-trip.
 *
 * Safety invariants:
 * - Opt-in only: `describe` consumes the cache only when `reuseSettledTree` is
 *   explicitly set by the post-action auto-capture path; deliberate agent
 *   `describe` calls always read live from the device.
 * - Single-use: `consumeSettledTree` removes the entry on read.
 * - Short TTL (`SETTLED_TREE_TTL_MS`), measured from when the settled read
 *   completed (`capturedAt`), not when `await-screen-idle` returned.
 * - Explicit allowlist (`NON_MUTATING_SCREEN_TOOLS`): every other tool bumps
 *   the device's generation (or global generation when unscoped), invalidating
 *   cached entries and rejecting in-flight reads from before the mutation.
 */
export const SETTLED_TREE_TTL_MS = 1_500;

interface CachedEntry {
  data: DescribeTreeData;
  capturedAt: number;
}

const entries = new Map<string, CachedEntry>();
const deviceGen = new Map<string, number>();
let globalGen = 0;

/**
 * Only these tools are guaranteed never to alter a device's visible screen.
 * Every other tool invalidates the settled-tree cache rather than trusting
 * `readOnly` (tools like `debugger-evaluate` or waits can span UI changes).
 */
const NON_MUTATING_SCREEN_TOOLS = new Set([
  "describe",
  "await-screen-idle",
  "screenshot",
  "screenshot-diff",
  "list-devices",
  "foreground-app",
  "debugger-status",
  "react-profiler-status",
]);

export function currentMutationToken(deviceId: string): { global: number; device: number } {
  return { global: globalGen, device: deviceGen.get(deviceId) ?? 0 };
}

/**
 * Record a freshly settled tree when no mutation occurred since `token` was
 * captured. Stale, partial, or empty trees are never cached.
 */
export function recordSettledTree(
  deviceId: string,
  data: DescribeTreeData,
  token: { global: number; device: number },
  capturedAt: number = Date.now()
): void {
  if (data.stale || data.partial || data.tree.children.length === 0) return;
  if (globalGen !== token.global || (deviceGen.get(deviceId) ?? 0) !== token.device) return;
  entries.set(deviceId, { data, capturedAt });
}

/**
 * Consume a freshly settled tree for `deviceId` if one exists and is within
 * `SETTLED_TREE_TTL_MS` of when it was read. Returns `undefined` otherwise.
 */
export function consumeSettledTree(
  deviceId: string,
  now: number = Date.now()
): DescribeTreeData | undefined {
  const entry = entries.get(deviceId);
  if (!entry) return undefined;
  entries.delete(deviceId);
  if (now - entry.capturedAt > SETTLED_TREE_TTL_MS) return undefined;
  return entry.data;
}

/**
 * Extract the canonical single-device id from tool args for scoped cache
 * invalidation, or `undefined` when the call is unscoped or multi-device
 * (which falls back to global invalidation).
 */
export function deviceIdForInvalidation(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const rec = args as Record<string, unknown>;
  const raw =
    typeof rec.udid === "string"
      ? rec.udid
      : typeof rec.device_id === "string"
        ? rec.device_id
        : typeof rec.device === "string"
          ? rec.device
          : undefined;
  if (!raw) return undefined;
  try {
    return resolveDevice(raw).id;
  } catch {
    return undefined;
  }
}

/**
 * Invalidate cached settled trees when a screen-mutating tool starts or ends.
 * Pass `deviceId` when the tool targets a single device; omit it for tools that
 * can affect multiple devices (e.g. `stop-all-simulator-servers`).
 */
export function invalidateSettledTree(deviceId?: string): void {
  if (deviceId) {
    entries.delete(deviceId);
    deviceGen.set(deviceId, (deviceGen.get(deviceId) ?? 0) + 1);
    return;
  }
  entries.clear();
  globalGen += 1;
}

export function shouldInvalidateSettledTree(toolId: string): boolean {
  return !NON_MUTATING_SCREEN_TOOLS.has(toolId);
}

/** Test helper: clears all entries and resets generations. */
export function resetSettledTreeCache(): void {
  entries.clear();
  deviceGen.clear();
  globalGen = 0;
}
