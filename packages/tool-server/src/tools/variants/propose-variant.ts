import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import { variantProposalStore } from "../../utils/variant-proposals";
import { captureElementFrame } from "../../utils/match-element-frame";
import { InvalidToolInputError } from "../../utils/capability";
import { isCloudAndroidSerial } from "../../utils/cloud-android/leases";
import { isRemoteAdbSerial } from "../../utils/remote-adb/leases";

const zodSchema = z.object({
  element: z
    .string()
    .min(1)
    .max(200)
    .describe(
      'Human name of the on-screen element this variant targets, e.g. "Foo button" or ' +
        '"profile header". Repeated calls with the same element accumulate multiple variants ' +
        "on it. Used as the default screen matcher when `match` is omitted."
    ),
  udid: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Device id (iOS udid / Android serial) the variants were captured on. The preview window " +
        "streams THIS device directly; pass the same udid you screenshotted/described with, so " +
        "the human never has to pick a simulator. Set it on the first propose_variant of a round; " +
        "later calls may omit it (the last non-empty value wins)."
    ),
  match: z
    .object({
      by: z
        .enum(["text", "label", "identifier", "role"])
        .describe(
          "How the preview window locates the live element in the running app's accessibility tree: " +
            "`text` (fuzzy contains on label/value/identifier), `label` (exact a11y label), " +
            "`identifier` (exact testID / accessibilityIdentifier / resource-id), `role` (e.g. Button)."
        ),
      value: z.string().min(1).describe("Value to match against, per `by`."),
    })
    .strict()
    .optional()
    .describe(
      "Optional precise matcher so the floating variant bubble anchors to the right element on " +
        "the streamed screen. Defaults to { by: 'text', value: element }. Get exact " +
        "labels/identifiers from the `describe` tool first for reliable anchoring."
    ),
  variant: z
    .object({
      name: z
        .string()
        .min(1)
        .max(120)
        .describe('Short variant name shown on the chip, e.g. "Bold CTA".'),
      summary: z
        .string()
        .min(1)
        .max(2_000)
        .describe("One- or two-sentence description of what this variant changes and why."),
      code: z
        .string()
        .max(20_000)
        .optional()
        .describe("Optional inline code/JSX for the variant, shown when the chip is expanded."),
      filePath: z
        .string()
        .max(1_000)
        .optional()
        .describe("Optional path to a file containing the variant implementation."),
      previewImage: z
        .string()
        .min(1)
        .max(2_000)
        .describe(
          "Required preview of how the variant looks, shown on the floating card. An http(s) " +
            "URL, a data: URI, or a local image file path (e.g. a screenshot path returned by " +
            "the screenshot tool after you rendered the variant)."
        ),
      frame: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
        })
        .strict()
        .optional()
        .describe(
          "Normalized [0..1] bounds (fractions of screen width/height) of the target element AS IT " +
            "APPEARS IN THIS VARIANT. Read the matched node's `frame` from `describe({ raw: true })` AFTER applying " +
            "this variant. The preview window crops the screenshot to these bounds, so each variant " +
            "shows its own re-laid-out element instead of every variant sharing one stale frame. The " +
            "element moves/resizes between variants, so capture it per variant. Omit if unknown."
        ),
    })
    .strict()
    .describe("The variant being proposed for `element`."),
});

type Params = z.infer<typeof zodSchema>;

export function createProposeVariantTool(registry: Registry): ToolDefinition<Params> {
  return {
    id: "propose_variant",
    description: `Stage ONE design variant for ONE on-screen element, then return immediately (non-blocking).

Use when you have produced multiple alternative designs for an element and want the human to pick; load skill \`argent-lens\` (or call \`get-skill\`) first.
Call this once per variant: e.g. propose_variant("Foo", v1), propose_variant("Foo", v2),
propose_variant("Bar", v1)…  Variants accumulate per element and across elements. The agent is NOT
blocked: keep proposing and keep working. Each element appears live in the Argent Lens window (a
native window that opens automatically) as a floating card beside the streamed simulator, with a thin
line connecting it to the matched on-screen element; you don't open or display anything yourself. Pass
variant.previewImage (e.g. a screenshot path) to show how each variant looks.

When you have proposed every variant for every element, you are done staging. The human reviews them
in the Argent Lens window and sends back their picks and comments. If an \`await_user_selection\` tool
is available, call it once to block until they submit; otherwise just end your turn and their feedback
arrives as a follow-up message (this is the case in an \`argent lens\` CLI session).

Returns { round, elementId, variantId, element, variantCount, totalElements }: confirmation only;
it does not wait for the user.`,
    zodSchema,
    searchHint: "propose design variant alternative option for element non-blocking ab choice",
    featureFlag: "argent-lens",
    interaction: {
      startedMsg: () => "Presenting variant options",
      completedMsg: () => "Presented variant options",
      failedMsg: ({ failureSignal }) =>
        `Failed to present variant options: ${failureSignal.error_code}`,
    },
    services: () => ({}),
    async execute(_services, params) {
      if (params.udid && isCloudAndroidSerial(params.udid)) {
        throw new InvalidToolInputError(
          `The Lens preview does not show Argent Cloud emulators such as ${params.udid}. Propose the variants on a local device.`
        );
      }
      if (params.udid && isRemoteAdbSerial(params.udid)) {
        throw new InvalidToolInputError(
          `The Lens preview does not show cloud devices such as ${params.udid}. Propose the variants on a local device.`
        );
      }
      // Describe NOW — the variant is on screen at propose time — so each variant
      // crops to its own layout instead of inheriting the first variant's frame.
      // Best-effort: failure leaves the frame undefined and the preview UI falls back.
      let frame = params.variant.frame;
      if (!frame && params.udid) {
        const match = params.match ?? { by: "text" as const, value: params.element };
        const captured = await captureElementFrame(registry, params.udid, match);
        if (captured) frame = captured;
      }
      const res = variantProposalStore.proposeVariant({
        ...params,
        variant: { ...params.variant, frame },
      });
      // In an `argent lens` CLI session await_user_selection is hidden and the
      // user's feedback arrives as a message instead.
      const finish = variantProposalStore.isCliSession()
        ? "end your turn — the user's feedback will arrive as a message"
        : "call await_user_selection once";
      return {
        ...res,
        hint:
          res.variantCount === 1
            ? `Staged the first variant for "${res.element}". Propose more variants (for this or ` +
              `other elements), then ${finish} when done.`
            : `"${res.element}" now has ${res.variantCount} variants. Keep proposing, then ` +
              `${finish} when every element is covered.`,
      };
    },
  };
}
