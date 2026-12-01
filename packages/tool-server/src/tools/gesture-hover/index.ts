import { z } from "zod";
import type { ServiceRef, ToolCapability, ToolContext, ToolDefinition } from "@argent/registry";
import { assertSupported } from "../../utils/capability";
import { resolveDevice } from "../../utils/device-info";
import {
  MACOS_HOVER_DURATION_MS,
  macosAppServices,
  macosHover,
  macosHoverLeave,
  requireMacosApp,
} from "../../utils/macos-input";

type Result = { hovered: true; timestampMs: number } | { left: true; timestampMs: number };

// Mac apps only: their in-app library keeps argent's pointer over the app
// between calls.
const capability: ToolCapability = {
  macos: { app: true, catalyst: true },
};

const MAX_DURATION_MS = 2000;

function hoverDescription(params: Params, tense: "present" | "past"): string {
  if (params.leave) {
    return `${tense === "present" ? "Moving" : "Moved"} the pointer out of the window`;
  }
  const at = `(${Math.round((params.x ?? 0) * 100)}%, ${Math.round((params.y ?? 0) * 100)}%)`;
  return `${tense === "present" ? "Hovering" : "Hovered"} at ${at}`;
}

const zodSchema = z
  .object({
    udid: z.string().describe("Mac app device ID from `list-devices`."),
    x: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Horizontal fraction of the area reported by `describe`, measured from the left. Required unless `leave` is true."
      ),
    y: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Vertical fraction of the area reported by `describe`, measured from the top. Required unless `leave` is true."
      ),
    durationMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_DURATION_MS)
      .optional()
      .describe(
        `Approximate move duration in milliseconds from Argent's last pointer position (default ${MACOS_HOVER_DURATION_MS}). Use 0 to move directly. The pointer also moves directly when there is no starting position, such as immediately after \`leave\`.`
      ),
    leave: z
      .boolean()
      .optional()
      .describe(
        "Set true to move the pointer out of the window and clear the hover. Omit `x`, `y`, and `durationMs`."
      ),
  })
  .refine(
    (p) =>
      p.leave === true
        ? p.x === undefined && p.y === undefined && p.durationMs === undefined
        : p.x !== undefined && p.y !== undefined,
    {
      message:
        "Pass x and y to hover over a point, or leave: true alone to move the pointer out of the window.",
    }
  );

type Params = z.infer<typeof zodSchema>;

export const gestureHoverTool: ToolDefinition<Params, Result> = {
  id: "gesture-hover",
  description: `Move Argent's pointer in a Mac app to check hover effects, such as controls that appear on hover. Standard macOS tooltips are unavailable. Use \`gesture-tap\` directly to click a visible control. It moves the pointer before clicking.
The pointer stays in place until another pointer action or until the user clicks, scrolls, or presses a key in the app. If user input interrupts the move, the call fails with \`MACOS_APP_POINTER_TAKEN_OVER\`. Retry once the user finishes.
On \`MACOS_APP_LIBRARY_OUTDATED\`, run \`restart-app\` to reload the library, then retry.`,
  zodSchema,
  searchHint:
    "hover mouse over mouseover pointer rollover mouseEnter mouse enter leave highlight reveal mac app",
  featureFlag: "macos-apps",
  interaction: {
    startedMsg: ({ params }) => hoverDescription(params, "present"),
    completedMsg: ({ params }) => hoverDescription(params, "past"),
    failedMsg: ({ params, failureSignal }) =>
      `Failed to ${params.leave ? "move the pointer out" : "hover"}: ${failureSignal.error_code}`,
  },
  capability,
  services: (params): Record<string, ServiceRef> => {
    const device = resolveDevice(params.udid);
    return device.platform === "macos" ? macosAppServices(device) : {};
  },
  async execute(services, params, ctx?: ToolContext) {
    const device = resolveDevice(params.udid);
    // A flow step skips the HTTP capability gate.
    assertSupported("gesture-hover", capability, device);
    const app = requireMacosApp(services, "gesture-hover", device);
    const timestampMs = Date.now();
    if (params.leave) {
      await macosHoverLeave(app);
      return { left: true, timestampMs };
    }
    // The refine guarantees both when leave is not set.
    await macosHover(app, params.x!, params.y!, {
      durationMs: params.durationMs,
      signal: ctx?.signal,
    });
    return { hovered: true, timestampMs };
  },
};
