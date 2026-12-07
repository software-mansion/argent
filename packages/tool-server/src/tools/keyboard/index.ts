import { z } from "zod";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type { Registry, ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../utils/capability";
import { resolveDevice } from "../../utils/device-info";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { isRemoteTvOsSimulator } from "../../utils/sim-remote";
import { isAndroidTv } from "../../utils/adb";
import { invokeSubTool } from "../../utils/sub-invoke";
import { sleepOrAbort } from "../../utils/timing";
import {
  resolveTargetOnDevice,
  targetSchema,
  verifyTargetFocused,
  type ResolvedTarget,
} from "../../utils/resolve-target";
import {
  SECRET_PLACEHOLDER_MARKER,
  redactSecretsFromError,
  resolveSecretPlaceholders,
} from "../../utils/secrets";
import { noteTypedSecrets } from "../../utils/typed-secrets";
import type { KeyboardParams, KeyboardResult } from "./types";
import { makeIosImpl, makeIosRemoteImpl } from "./platforms/ios";
import { makeIosDeviceImpl } from "./platforms/ios-device";
import { makeAndroidImpl } from "./platforms/android";
import { makeChromiumImpl } from "./platforms/chromium";
import { makeMacosImpl } from "./platforms/macos";
import { vegaImpl } from "./platforms/vega";
import { harmonyImpl } from "./platforms/harmony";

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
  vega: { vvd: true },
  harmony: { device: true },
  macos: { app: true, catalyst: true },
};

// `text` and `key` are at-most-one, and the advertised JSON Schema cannot say
// so: `not` is one of the top-level combinators #782 banned repo-wide, and
// `tool-input-schema-contract.test.ts` fails any tool declaring one — the
// Messages API rejects such a request with a 400 that fails EVERY tool in it.
// The check therefore runs in `execute`, and the constraint reaches a client
// only as prose: both fields' `.describe()` restate it, so a caller reading
// either parameter alone still sees it.
const zodSchema = z.object({
  udid: z.string().describe("Target device id from `list-devices`."),
  text: z
    .string()
    .optional()
    .describe(
      "Text to type. Cannot be combined with `key` (use `run-sequence`). " +
        "Supports `{{secret:NAME}}` (first match wins, read fresh from the MCP server's working dir: `ARGENT_SECRET_NAME` env, `NAME` in `.argent/secrets.env`, `ARGENT_SECRET_NAME` in `.env.local`/`.env`, `NAME` in `~/.argent/secrets.env`; ask user to configure missing secrets without sharing values; skips auto-screenshot)."
    ),
  key: z
    .string()
    .optional()
    .describe(
      "Named key. Cannot be combined with `text` or `clear` (use `run-sequence`): enter, escape, backspace, tab, space, arrow-up/down/left/right, f1-f12. " +
        "Not for Apple/Android TV (use `tv-remote`). Physical iOS: enter/backspace only.<flag:harmonyos> HarmonyOS: enter, backspace, space, arrow-left/right.</flag:harmonyos><flag:macos-apps> Mac: also delete (forward delete), home, end, page-up/down, command+a.</flag:macos-apps>"
    ),
  target: targetSchema
    .optional()
    .describe(
      "Optional input field selector `{ text?, identifier?, role?, index? }` resolved to an editable field and tapped at center to focus before clearing or typing (must match the field itself, not a static label; use `clear: true` to replace existing text rather than inserting at the center caret; prefer `identifier` when available, especially on web/Android Chrome or when re-targeting a filled mobile field whose placeholder disappears once typed into)."
    ),
  clear: z
    .boolean()
    .optional()
    .describe(
      "Clear focused field before typing `text`, or alone (cannot combine with `key`). Fails without editable focus. Physical iOS: deletes up to 100 chars, unverified. Unsupported on <flag:macos-apps>Mac, </flag:macos-apps><flag:harmonyos>HarmonyOS, </flag:harmonyos>TV, or Vega."
    ),
  submit: z
    .boolean()
    .optional()
    .describe(
      "Press enter after typing `text` (requires `text`; cannot combine with `key`; unsupported on Apple/Android TV). Skipped with a warning when iOS readback returns `verified: false`; on known multiline fields (`textarea`/`AXTextArea`), still sends enter (for chat composers that send on return) but omits `submitted: true` with a warning."
    ),
  repeat: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Repeat `key` N times (e.g. `{ key: "backspace", repeat: 12 }`). Only with `key`.'),
  delayMs: z.number().optional().describe("Delay in ms between keys (default 50)."),
});

type Params = z.infer<typeof zodSchema>;

// TV is a `runtimeKind`, not a `platform` — a tvOS sim dispatches as "ios" and
// an Android TV as "android" by id shape — so those two branches probe the kind
// at runtime and route a TV target to the focus-driven backend. A non-TV target
// types over the simulator-server on iOS but over `adb shell input` on Android:
// the HID transport is silently dropped on `hw.keyboard = no` AVDs (#449).
// Nothing is declared in `services`, because the registry resolves declared
// services before `execute` — the TV probe is async, and simulator-server would
// then be spawned even for a tvOS udid it cannot drive.
export function createKeyboardTool(registry: Registry): ToolDefinition<Params, KeyboardResult> {
  const dispatch = dispatchByPlatform<
    Record<string, unknown>,
    Record<string, unknown>,
    KeyboardParams,
    KeyboardResult,
    Record<string, unknown>,
    Record<string, unknown>,
    Record<string, unknown>,
    Record<string, unknown>
  >({
    toolId: "keyboard",
    capability,
    ios: makeIosImpl(registry),
    iosDevice: makeIosDeviceImpl(registry),
    iosRemote: makeIosRemoteImpl(registry),
    android: makeAndroidImpl(registry),
    chromium: makeChromiumImpl(registry),
    vega: vegaImpl,
    harmony: harmonyImpl,
    macos: makeMacosImpl(registry),
  });
  return {
    id: "keyboard",
    description: `Type text or press a named key on the focused field (pass \`target\` to resolve and focus a field automatically, or tap first; unfocused input is dropped).
Use when entering text, submitting forms (\`submit: true\`), or pressing named keys (enter, escape, backspace, arrows).
Returns { typed, keys, resolved?, cleared?, submitted?, verified?, warning?, reactivated? }. Fails if a key/character is unsupported, \`target\` is missing/ambiguous, or the input backend is unreachable (partial typing is not rolled back; re-read before retrying). On iOS sim, typing into an empty field verifies readback (\`verified: false\` warns). React Native: a tap outside may only dismiss the keyboard; on fields that submit on return, \`submit: true\` or \`key: "enter"\` submits without an extra tap.`,
    zodSchema,
    alwaysLoad: true,
    searchHint:
      "type text keyboard input named key enter escape arrow tv vega fire tv <flag:harmonyos>harmony harmonyos </flag:harmonyos>search field hid leanback",
    interaction: {
      // Never quote the parameters: `text` may hold a plaintext credential and
      // `key` is an unvalidated free string here, yet these messages reach the
      // event log before `execute` runs.
      //
      // That ordering also makes `startedMsg` word requests `execute` then
      // rejects (text+key, `{ key: "" }`), while `completedMsg` runs only after
      // a success and sees neither. Both see the empty request, a no-op.
      startedMsg: ({ params }) => {
        const focus = params.target ? "Focusing field and " : "";
        const submit = params.submit ? " and submitting" : "";
        if (params.clear && params.key === undefined) {
          return params.text !== undefined
            ? `${focus}Clearing field and entering text${submit}`
            : `${focus}Clearing field`;
        }
        if (params.text === undefined) {
          return (params.repeat ?? 1) > 1
            ? `${focus}Pressing a key ${params.repeat} times`
            : `${focus}Pressing a key`;
        }
        if (params.key === undefined) return `${focus}Entering text${submit}`;
        return `${focus}Entering text and pressing a key`;
      },
      completedMsg: ({ params }) => {
        const focus = params.target ? "Focused field and " : "";
        const submit = params.submit ? " and submitted" : "";
        if (params.clear) {
          return params.text !== undefined
            ? `${focus}Cleared field and entered text${submit}`
            : `${focus}Cleared field`;
        }
        if (params.text !== undefined) return `${focus}Entered text${submit}`;
        return (params.repeat ?? 1) > 1
          ? `${focus}Pressed a key ${params.repeat} times`
          : `${focus}Pressed a key`;
      },
      failedMsg: ({ failureSignal }) => `Failed to use keyboard: ${failureSignal.error_code}`,
    },
    capability,
    // Typing time grows with text length on several backends and can outlast the MCP
    // fetch timeout, whose abort replays the call: the text would be typed twice.
    longRunning: true,
    services: () => ({}),
    execute: async (services, params, options) => {
      // A combined call has no meaning a caller can rely on: `key: "enter"` reads
      // as "type, then submit", `key: "backspace"` just as naturally as "delete,
      // then type" — and whichever order a backend picks, the other reading
      // silently corrupts the field (#579). Rejected ahead of the secret
      // resolution and the dispatch below, so a combined request resolves no
      // `ARGENT_SECRET_*` value and reaches no device.
      if (params.text !== undefined && params.key !== undefined) {
        // `undefined`, not truthiness: the rule is about the shape of the
        // request, so `{ text: "", key: "enter" }` is rejected too.
        throw new InvalidToolInputError(
          // Says what did NOT happen, so the caller retries instead of first
          // inspecting the field. The example is literal because an ellipsis is
          // non-ASCII and the Android backend rejects it.
          //
          // The TV caveat is static, not probed: this guard runs above the
          // dispatch, so the target kind is unknown here — yet without it the
          // prescribed `{ key: "enter" }` is a retry that cannot succeed on a
          // TV, where `key` is rejected outright (platforms/tv.ts).
          "keyboard takes `text` or `key`, not both — nothing was typed. To type and then press " +
            'a key, send two `keyboard` steps in one `run-sequence`: { text: "hello" } followed by ' +
            '{ key: "enter" }. On a TV target (Apple TV / Android TV) `key` is not supported at ' +
            "all — type with `text` and move focus with `tv-remote` (up/down/left/right/select)." +
            // One `run-sequence` and two bare calls are NOT equivalent once the
            // text carries a placeholder, and this message is where an agent
            // converts a combined secret call. Syntactic check, so the guard
            // still resolves nothing.
            (params.text.includes(SECRET_PLACEHOLDER_MARKER)
              ? " This `text` carries a `" +
                SECRET_PLACEHOLDER_MARKER +
                "...}}` placeholder, so keep both steps in that ONE `run-sequence` rather than " +
                "splitting them into two bare calls: the auto-screenshot skip is decided per tool " +
                'call from the whole request, and a separate { key: "enter" } call carries no ' +
                "placeholder — its screenshot is taken after the key lands and can capture the " +
                "still-visible secret."
              : ""),
          {
            error_code: FAILURE_CODES.KEYBOARD_TEXT_AND_KEY_COMBINED,
            failure_stage: "keyboard_text_and_key_combined",
          }
        );
      }
      // An empty `key` is rejected, an empty `text` is not: `key` names one
      // member of a closed set and `""` is not a member, while `text` is a
      // payload whose empty value means the same as omitting it (the no-op).
      //
      // Without this the empty name slips between both layers — this tool
      // decides `key` by presence, every backend dispatches it by truthiness
      // (`if (params.key)`) — so `{ key: "" }` reached a device, pressed
      // nothing, and returned `{ typed: "", keys: 0 }`, which the caller cannot
      // tell apart from a real press.
      if (params.key === "") {
        throw new InvalidToolInputError(
          // Names the omission as the alternative: a caller that sent an empty
          // string usually built the value from something absent.
          "`key` is an empty string, which names no key — nothing was pressed. Pass a named key " +
            "(enter, escape, backspace, tab, space, arrow-up, arrow-down, arrow-left, arrow-right, " +
            "f1–f12), or omit `key` if there is nothing to press.",
          {
            // The same code an unknown name gets: one telemetry bucket for
            // every unusable `key` value.
            error_code: FAILURE_CODES.KEYBOARD_KEY_UNSUPPORTED,
            failure_stage: "keyboard_named_key_empty",
            error_kind: "unsupported",
          }
        );
      }
      if (params.clear && params.key !== undefined) {
        throw new InvalidToolInputError(
          "keyboard `clear: true` cannot be combined with `key`, so nothing was changed. " +
            "Pass `clear: true` alone to empty the field, or with `text` to replace its contents.",
          {
            failure_stage: "keyboard_clear_and_key_combined",
          }
        );
      }
      if (params.repeat !== undefined && params.key === undefined) {
        throw new InvalidToolInputError(
          "`repeat` only applies to `key`, not `text` or an empty request — nothing was typed. " +
            'Pass a named `key` (e.g. { key: "backspace", repeat: 5 }), or omit `repeat`.',
          {
            failure_stage: "keyboard_repeat_without_key",
          }
        );
      }
      if (params.submit && params.key !== undefined) {
        throw new InvalidToolInputError(
          "keyboard `submit: true` cannot be combined with `key` — nothing was typed. " +
            "Pass `submit: true` with `text` to type and press enter, or pass `key` alone.",
          {
            failure_stage: "keyboard_submit_and_key_combined",
          }
        );
      }
      if (params.submit && params.text === undefined) {
        throw new InvalidToolInputError(
          'keyboard `submit: true` requires `text` — nothing was pressed. Pass `{ key: "enter" }` to press enter without typing.',
          {
            failure_stage: "keyboard_submit_without_text",
          }
        );
      }

      const device = resolveDevice(params.udid);
      const needsTvCheck = Boolean(params.submit || (params.clear && params.target));
      const isTv =
        needsTvCheck &&
        ((device.platform === "ios" &&
          device.kind !== "device" &&
          (await isTvOsSimulator(device.id))) ||
          (device.platform === "ios-remote" && (await isRemoteTvOsSimulator(device.id))) ||
          (device.platform === "android" && (await isAndroidTv(device.id))));

      if (params.submit && isTv) {
        throw new InvalidToolInputError(
          "keyboard `submit: true` is not supported on Apple TV / Android TV — nothing was typed. Type with `text` and submit with `tv-remote`.",
          {
            error_code: FAILURE_CODES.KEYBOARD_KEY_UNSUPPORTED,
            failure_stage: "keyboard_submit_tv_unsupported",
            error_kind: "unsupported",
          }
        );
      }

      // Check unsupported `clear: true` platforms BEFORE tapping `target` so a
      // refused call never sends a stray focus tap.
      if (
        params.clear &&
        params.target &&
        (isTv ||
          device.platform === "macos" ||
          device.platform === "harmony" ||
          device.platform === "vega")
      ) {
        throw new InvalidToolInputError(
          `keyboard \`clear: true\` is not supported on ${isTv ? "TV" : device.platform} — nothing was changed.`,
          {
            error_code: FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION,
            failure_stage: "keyboard_clear_unsupported",
            error_kind: "unsupported",
          }
        );
      }

      // Validate and resolve secret placeholders BEFORE tapping `target` so an
      // unknown `{{secret:...}}` name never sends a stray focus tap or raises the
      // keyboard. Secrets are noted only right before dispatching the keystrokes.
      const resolvedSecrets =
        params.text !== undefined
          ? resolveSecretPlaceholders(params.text, { clientSecrets: options?.clientSecrets })
          : undefined;

      let resolved: ResolvedTarget | undefined;
      let tapReactivated: true | undefined;
      let tapWarning: string | undefined;
      if (params.target) {
        resolved = await resolveTargetOnDevice(registry, device, params.target, {
          signal: options?.signal,
          mode: "editable",
        });
        if (options?.signal?.aborted) {
          const err = new Error("Keyboard input was cancelled.");
          err.name = "AbortError";
          throw err;
        }
        const tapResult = (await invokeSubTool(registry, options, "gesture-tap", {
          udid: params.udid,
          x: resolved.x,
          y: resolved.y,
        })) as { reactivated?: true; warning?: string } | undefined;
        if (tapResult?.reactivated) tapReactivated = true;
        if (tapResult?.warning) tapWarning = tapResult.warning;
        // Give the OS time to focus the field and raise the keyboard before clear/type.
        if (!(await sleepOrAbort(200, options?.signal))) {
          const err = new Error("Keyboard input was cancelled.");
          err.name = "AbortError";
          throw err;
        }
        // Verify focus actually landed on the targeted field before clearing or
        // typing (plain text or secrets) so input never lands in another field.
        if (
          !(await verifyTargetFocused(registry, device, resolved, params.target, options?.signal))
        ) {
          throw new InvalidToolInputError(
            "Target field did not gain input focus after tapping — nothing was typed or cleared. Tap the field explicitly and verify it is focused before typing.",
            {
              error_code: FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED,
              failure_stage: "keyboard_target_not_focused",
            }
          );
        }
      }

      const runDispatch = async (callParams: KeyboardParams) => {
        try {
          return await dispatch(services, callParams, options);
        } catch (err) {
          // `clear: true` reuses the hidden `fill` clearing primitives; avoid telling an
          // MCP agent to retry a tool name (`fill`) that is not in its catalog.
          if (
            callParams.clear &&
            err instanceof Error &&
            getFailureSignal(err)?.error_code?.startsWith("FILL_")
          ) {
            err.message = err.message
              .replace(/\bthe fill\b/g, "clearing the field")
              .replace(/\bfill\b/g, "keyboard");
          }
          throw err;
        }
      };

      const mergeMeta = (result: KeyboardResult): KeyboardResult => ({
        ...result,
        ...(resolved ? { resolved } : {}),
        ...(tapReactivated && !result.reactivated ? { reactivated: true as const } : {}),
        ...(tapWarning && !result.warning ? { warning: tapWarning } : {}),
      });

      const MULTILINE_ROLES = new Set(["textarea", "axtextarea"]);

      const maybeSubmit = async (result: KeyboardResult): Promise<KeyboardResult> => {
        if (!params.submit) {
          return mergeMeta(result);
        }
        // Never submit when readback failed (e.g., truncated password on iOS sim).
        if (result.verified === false) {
          const skipNote =
            "Skipped Enter (`submit: true`) because typed text failed readback verification.";
          return mergeMeta({
            ...result,
            warning: result.warning ? `${result.warning} ${skipNote}` : skipNote,
          });
        }
        const enterRes = await runDispatch({
          udid: params.udid,
          key: "enter",
          delayMs: params.delayMs,
        });
        if (resolved && MULTILINE_ROLES.has(resolved.role.toLowerCase())) {
          const multilineNote = `Pressed Enter in multiline field (${resolved.role}), which may insert a newline rather than submitting the form.`;
          const combinedWarning = [result.warning, enterRes.warning, multilineNote]
            .filter(Boolean)
            .join(" ");
          return mergeMeta({
            ...result,
            keys: result.keys + enterRes.keys,
            ...(enterRes.reactivated ? { reactivated: true as const } : {}),
            warning: combinedWarning,
          });
        }
        const combinedWarning = [result.warning, enterRes.warning].filter(Boolean).join(" ");
        return mergeMeta({
          ...result,
          keys: result.keys + enterRes.keys,
          submitted: true as const,
          ...(enterRes.reactivated ? { reactivated: true as const } : {}),
          ...(combinedWarning ? { warning: combinedWarning } : {}),
        });
      };

      // Resolve inside `execute`: after every logging boundary (agent
      // transcript, mcp-calls.log, the event log and recorded flow YAMLs all
      // see only the placeholder) and before the dispatch, so run-sequence and
      // flow `type` steps are covered for free.
      if (params.text === undefined || !resolvedSecrets) {
        return maybeSubmit(await runDispatch(params));
      }
      const { text, secrets } = resolvedSecrets;
      if (secrets.length === 0) {
        return maybeSubmit(await runDispatch(params));
      }
      // Before the keys go out: a failure partway leaves part of a value typed.
      noteTypedSecrets(params.udid, secrets);
      try {
        const result = await maybeSubmit(await runDispatch({ ...params, text }));
        // Echo the placeholder form, never the resolved value.
        return { ...result, typed: params.text };
      } catch (err) {
        // A backend error can quote its input (e.g. the Android `input text`
        // command line) — scrub the resolved values before it propagates.
        throw redactSecretsFromError(err, secrets);
      }
    },
  };
}
