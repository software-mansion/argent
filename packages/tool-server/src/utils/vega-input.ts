/**
 * Vega input injection over host `adb`, no bundled binary.
 *
 * The stock on-device `inputd-cli` is run over `adb shell` against the target's
 * serial: `emulator-<consolePort>` for the VVD, the adb serial for a `vega-` device.
 * Its `button_press` / `send_text` drive the `inputmgr-key-injection` device,
 * producing real remote events the Cartesian focus engine acts on — unlike QMP
 * `send-key`, which reaches the QEMU virtual *keyboard* and is ignored there.
 *
 * A lower-level channel than the automation toolkit, and the one proven on the
 * CI VVD (where the toolkit may never attach).
 */
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { shellQuote } from "./adb";
import { InvalidToolInputError } from "./capability";
import { vegaShell } from "./vega-bridge";
import { resolveVegaTarget } from "./vega-target";

// TV-remote button → Linux input KEY_ name accepted by `inputd-cli button_press`.
// Verified on-device: select must be KEY_ENTER (KEY_SELECT is a no-op) and home
// KEY_HOMEPAGE (KEY_HOME is inert).
export const REMOTE_KEYCODES = {
  up: "KEY_UP",
  down: "KEY_DOWN",
  left: "KEY_LEFT",
  right: "KEY_RIGHT",
  select: "KEY_ENTER",
  back: "KEY_BACK",
  home: "KEY_HOMEPAGE",
  menu: "KEY_MENU",
  playPause: "KEY_PLAYPAUSE",
  rewind: "KEY_REWIND",
  fastForward: "KEY_FASTFORWARD",
  next: "KEY_NEXTSONG",
  previous: "KEY_PREVIOUSSONG",
  volumeUp: "KEY_VOLUMEUP",
  volumeDown: "KEY_VOLUMEDOWN",
  mute: "KEY_MUTE",
} as const;

export type RemoteButton = keyof typeof REMOTE_KEYCODES;

// The `tv-remote` tool's schema enum; order follows the map above (D-pad first)
// so tool help reads naturally.
export const REMOTE_BUTTONS = Object.keys(REMOTE_KEYCODES) as RemoteButton[];

// Named keys (the keyboard tool's `key` vocabulary) → KEY_ names.
export const NAMED_KEYCODES: Record<string, string> = {
  "enter": "KEY_ENTER",
  "return": "KEY_ENTER",
  // Back is the TV analog of Escape; KEY_ESC is inert for the focus engine.
  "escape": "KEY_BACK",
  "esc": "KEY_BACK",
  "backspace": "KEY_BACKSPACE",
  "delete": "KEY_DELETE",
  "tab": "KEY_TAB",
  "space": "KEY_SPACE",
  "arrow-up": "KEY_UP",
  "arrow-down": "KEY_DOWN",
  "arrow-left": "KEY_LEFT",
  "arrow-right": "KEY_RIGHT",
  // Vega names function keys KEY_FN_F<n>, not KEY_F<n> (SDK 0.22.6759 key table).
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `KEY_FN_F${i + 1}`])),
};

// Key down-to-up time of one press. The default `short` press holds the key for
// about 200 ms. The device queues key events, so the presses need no sleep
// between them: 30 ms holds keep every focus move on a Fire TV device and on the
// VVD, and 12 presses take 1.5 s instead of 7.8 s.
const PRESS_HOLD_MS = 30;
// send_text waits 100 ms between characters by default. 10 ms types the same
// text, 26 characters in 3.1 s instead of 5.4 s on a Fire TV device.
const TEXT_INTERVAL_MS = 10;

/** Map a path of buttons to the `inputd-cli` KEY_ codes. */
export function remoteButtonsToKeycodes(buttons: RemoteButton[]): string[] {
  return buttons.map((b) => REMOTE_KEYCODES[b]);
}

// The dev-shell service exposing `inputd-cli` over `adb shell` runs only while
// the VVD's developer mode is ON; with it off every `inputd-cli` command fails,
// `get_screen_size` included — so that probe doubles as the developer-mode and
// liveness gate.
//
// Not `vega device info`'s `inDeveloperMode`: it needs the `vega`/`kepler` CLI
// this adb-only path avoids, and it lags the live state by seconds after a
// toggle.
const SCREEN_SIZE_RE = /\d+\s*x\s*\d+/;
// Distinguishes "developer mode is off" from a generic dead channel, so the
// error can point at the actual fix.
const DEV_SHELL_DOWN_RE = /dev\.shell\.service|developer.?mode/i;

function inputUnavailableError(out: string): FailureError {
  const detail = out.trim().slice(0, 200);
  const message = DEV_SHELL_DOWN_RE.test(out)
    ? `Vega input is unavailable: the on-device developer shell isn't running, so ` +
      `'inputd-cli' can't be reached over adb — this means the device's developer mode is off. ` +
      `Enable it (\`vsm developer-mode enable\`, e.g. via \`vega device shell\`) and retry. ` +
      `Device output: ${detail}`
    : `Vega input channel is not usable: 'inputd-cli get_screen_size' returned no ` +
      `"<W> x <H>" over adb shell. Device output: ${detail}`;
  return new FailureError(message, {
    error_code: FAILURE_CODES.VEGA_INPUT_UNAVAILABLE,
    failure_stage: "vega_input_inject",
    failure_area: "tool_server",
    error_kind: "unsupported",
  });
}

/**
 * Run `inputd-cli` subcommands on the device in a single shell round trip,
 * gated on the channel being live (see the note above).
 *
 * The device-side `case` gate skips the presses unless `get_screen_size` printed
 * "<W> x <H>", so a dead channel fails fast instead of sleeping through
 * thousands of no-op presses. Presses are best-effort with output discarded, so
 * only `get_screen_size` reaches the captured stdout the caller re-checks.
 *
 * Callers must pass shell-safe subcommands: KEY_ codes come from the whitelisted
 * maps above; free text is wrapped with `shellQuote` before it reaches here.
 */
async function injectViaInputd(udid: string, subcommands: string[]): Promise<void> {
  if (subcommands.length === 0) return;
  const { serial } = await resolveVegaTarget(udid);
  const presses = subcommands.map((s) => `inputd-cli ${s} >/dev/null 2>&1 || true`).join("; ");
  const script =
    `sz=$(inputd-cli get_screen_size 2>&1); printf '%s\\n' "$sz"; ` +
    `case "$sz" in *[0-9]*x*[0-9]*) ${presses} ;; esac`;
  // `tv-remote` admits up to 64 buttons × repeat 50 (~3200 presses), so a fixed
  // timeout would SIGKILL the adb child mid-sequence and leave a schema-valid
  // call partially injected. Budget the per-press hold and exec overhead, over a
  // base for the probe and adb round-trip.
  const PER_PRESS_BUDGET_MS = PRESS_HOLD_MS + 200;
  const timeoutMs = 15_000 + subcommands.length * PER_PRESS_BUDGET_MS;
  const out = await vegaShell(serial, script, { timeoutMs });
  if (!SCREEN_SIZE_RE.test(out)) throw inputUnavailableError(out);
}

function pressOf(code: string): string {
  return `button_press ${code} --holdDuration ${PRESS_HOLD_MS}`;
}

/** Inject a path of D-pad/remote buttons via the on-device `inputd-cli`. */
export async function injectVegaButtons(udid: string, buttons: RemoteButton[]): Promise<void> {
  await injectViaInputd(udid, remoteButtonsToKeycodes(buttons).map(pressOf));
}

/** Press a named key (keyboard tool `key` vocabulary) `repeat` times in one round trip. */
export async function injectVegaNamedKey(udid: string, name: string, repeat = 1): Promise<void> {
  const lower = name.toLowerCase();
  // Own-property check: `name` is free text, so "constructor" would otherwise
  // pass the falsy guard with `Object.prototype.constructor`.
  const code = Object.hasOwn(NAMED_KEYCODES, lower) ? NAMED_KEYCODES[lower] : undefined;
  if (!code) {
    // Caller input error (HTTP 400); KEYBOARD_KEY_UNSUPPORTED matches the other
    // keyboard backends (#420).
    throw new InvalidToolInputError(
      `Unknown Vega key "${name}". Supported: ${Object.keys(NAMED_KEYCODES).join(", ")}`,
      {
        error_code: FAILURE_CODES.KEYBOARD_KEY_UNSUPPORTED,
        failure_stage: "vega_named_key",
        error_kind: "unsupported",
      }
    );
  }
  await injectViaInputd(
    udid,
    Array.from({ length: repeat }, () => pressOf(code))
  );
}

/** Type text into the focused field via `inputd-cli send_text`. */
export async function injectVegaText(udid: string, text: string): Promise<void> {
  // send_text reads the rest of the line, so an embedded newline would silently
  // truncate the text. Caller input error (HTTP 400), as on Android.
  if (/[\n\r]/.test(text)) {
    throw new InvalidToolInputError("Vega keyboard text must not contain newlines", {
      error_code: FAILURE_CODES.VEGA_TEXT_INVALID,
      failure_stage: "vega_text_newline",
      error_kind: "validation",
    });
  }
  await injectViaInputd(udid, [`send_text ${shellQuote(text)} --interval ${TEXT_INTERVAL_MS}`]);
}

// Touch: `inputd-cli touch` and `inputd-cli swipe` inject multi-touch contacts.
// Apps act on them only on a device that has a touchscreen input, so every gesture
// first checks for one (see below).

/**
 * Whether an `/proc/bus/input/devices` listing has a touchscreen: a multi-touch
 * device whose `ABS` bitmap has ABS_MT_POSITION_X (53) and ABS_MT_POSITION_Y (54),
 * and that is not a software (uinput) device under `/devices/virtual/`. Every Vega
 * image has software multi-touch devices for injection, also a Fire TV whose apps
 * ignore touch; a device with a touchscreen also has one on a bus (virtio on the VVD).
 *
 * The kernel prints the 64-bit bitmap as unpadded hex words, most significant first,
 * and drops leading zero words. A word is 64 bits, or 32 bits for a 32-bit reader
 * (the shell of an armv7 image on a 64-bit kernel), so two words are 32-bit words,
 * and one word holds bits 53 and 54 only when it is 64 bits wide.
 */
export function hasMultiTouchInput(devices: string): boolean {
  for (const block of devices.split(/\n\s*\n/)) {
    const sysfs = /^S: Sysfs=(\S+)/m.exec(block)?.[1] ?? "";
    if (sysfs.startsWith("/devices/virtual/")) continue;
    const abs = /^B: ABS=([0-9a-f ]+)$/im.exec(block);
    if (!abs) continue;
    const words = abs[1]!.trim().split(/\s+/);
    const wordBits = words.length > 1 ? 32 : 64;
    let bits = 0n;
    for (const word of words) bits = (bits << BigInt(wordBits)) | BigInt(`0x${word}`);
    if (((bits >> 53n) & 1n) === 1n && ((bits >> 54n) & 1n) === 1n) return true;
  }
  return false;
}

// Per udid, with a short life: the adb serial in a `vega-` id can later lead to
// another device (a reused forwarded port). A failed probe is not stored, so a transport hiccup cannot disable touch.
const TOUCH_TTL_MS = 5 * 60_000;
const touchCache = new Map<string, { touch: boolean; checkedAt: number }>();

/**
 * Whether apps on the Vega device act on injected touch. Keyed by udid, so a cached
 * verdict costs no device lookup.
 */
export async function vegaTouchWorks(udid: string, signal?: AbortSignal): Promise<boolean> {
  const cached = touchCache.get(udid);
  if (cached && Date.now() - cached.checkedAt < TOUCH_TTL_MS) return cached.touch;
  const { serial } = await resolveVegaTarget(udid);
  const devices = await vegaShell(serial, "cat /proc/bus/input/devices", {
    timeoutMs: 10_000,
    signal,
  });
  const touch = hasMultiTouchInput(devices);
  touchCache.set(udid, { touch, checkedAt: Date.now() });
  return touch;
}

/** Test-only: forget the touch verdicts. */
export function __resetVegaTouchCacheForTests(): void {
  touchCache.clear();
}

export async function assertVegaTouch(
  udid: string,
  toolId: string,
  signal?: AbortSignal
): Promise<void> {
  if (await vegaTouchWorks(udid, signal)) return;
  throw new InvalidToolInputError(
    `${toolId} does not work on this Vega device: it has no touchscreen input, so its apps ` +
      "ignore injected touch. Use `tv-remote` D-pad moves from `[focused]` instead.",
    {
      error_code: FAILURE_CODES.VEGA_INPUT_UNAVAILABLE,
      failure_stage: "vega_touch_unavailable",
      error_kind: "unsupported",
    }
  );
}

// A normalized [0,1] coordinate becomes a device pixel in the device shell, from
// `get_screen_size` (W, H), so no host round trip is needed. 1 maps to the last
// pixel, W - 1.
function px(fraction: number, axis: "W" | "H"): string {
  const n = Math.round(Math.min(1, Math.max(0, fraction)) * 10_000);
  return `$(((${axis} - 1) * ${n} / 10000))`;
}

export interface VegaPoint {
  x: number;
  y: number;
}

// Each touch command reports a failure on stdout; the rest of its output is dropped.
const FAILED_MARK = "argent-input-failed";
function checked(command: string): string {
  return `${command} >/dev/null 2>&1 || echo ${FAILED_MARK}`;
}

/**
 * Run `inputd-cli` lines that use W and H in one shell round trip. W and H come from
 * the `<W> x <H>` token of `get_screen_size`, so other digits in its output do not
 * shift them.
 */
async function injectWithScreenSize(
  udid: string,
  body: string,
  budgetMs: number,
  signal?: AbortSignal
): Promise<void> {
  const { serial } = await resolveVegaTarget(udid);
  const script =
    `sz=$(inputd-cli get_screen_size 2>&1); printf '%s\\n' "$sz"; ` +
    `set -- $(printf '%s' "$sz" | grep -o '[0-9][0-9]* *x *[0-9][0-9]*' | head -n 1 | ` +
    `tr -c '0-9' ' '); W=$1; H=$2; ` +
    `case "$W.$H" in *[0-9].*[0-9]) ${body} ;; esac`;
  const out = await vegaShell(serial, script, { timeoutMs: 15_000 + budgetMs, signal });
  if (!SCREEN_SIZE_RE.test(out)) throw inputUnavailableError(out);
  if (out.includes(FAILED_MARK)) {
    throw new FailureError(`inputd-cli could not inject the touch: ${out.trim().slice(0, 200)}`, {
      error_code: FAILURE_CODES.VEGA_INPUT_UNAVAILABLE,
      failure_stage: "vega_touch_inject",
      failure_area: "tool_server",
      error_kind: "subprocess",
    });
  }
}

/**
 * Tap at normalized [0,1] screen coordinates. A multi-tap holds each touch 50 ms
 * with no gap: the default `short` hold puts two taps about 270 ms apart, which a
 * double-tap recognizer does not pair.
 */
export async function injectVegaTap(
  udid: string,
  x: number,
  y: number,
  clickCount = 1,
  signal?: AbortSignal
): Promise<void> {
  const hold = clickCount > 1 ? "--holdDuration 50" : "short";
  const taps = Array.from({ length: clickCount }, () =>
    checked(`inputd-cli touch ${px(x, "W")} ${px(y, "H")} ${hold}`)
  ).join("; ");
  await injectWithScreenSize(udid, taps, clickCount * 1_000, signal);
}

function holdCommand(p: VegaPoint, holdMs: number): string {
  const ms = Math.max(1, Math.round(holdMs));
  return checked(`inputd-cli touch ${px(p.x, "W")} ${px(p.y, "H")} --holdDuration ${ms}`);
}

export interface VegaSwipeOptions {
  /** Move fast and release at once (momentum); otherwise a slower drag that ends still. */
  fling: boolean;
  /** Wait after the first touch, so a long-press activates before the move. */
  holdStart?: boolean;
}

function swipeCommand(tracks: Array<{ from: VegaPoint; to: VegaPoint }>, opts: VegaSwipeOptions) {
  if (tracks.length === 0 || tracks.length > 4) {
    throw new InvalidToolInputError("Vega swipes take 1 to 4 fingers.");
  }
  const coords = tracks
    .map((t) => `${px(t.from.x, "W")} ${px(t.from.y, "H")} ${px(t.to.x, "W")} ${px(t.to.y, "H")}`)
    .join(" ");
  const flags = [
    // inputd's default pace is too slow for a fling recognizer; 10 us per step
    // with no delayed release gives a fling.
    opts.fling ? "--interval 10" : "--interval 2000 --delay-release",
    opts.holdStart ? "--delay-start" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return checked(`inputd-cli swipe ${coords} ${flags}`);
}

// `inputd-cli swipe` moves at a fixed pace, so the speed of a track grows with its
// length. Measured on a 1920x1080 Vega TV: a 330 px track reaches the fling speed of
// React Native Gesture Handler, a 275 px track does not.
const MIN_FLING_LENGTH = 0.35; // In screen heights; 378 px at 1080p.
const ASPECT = 16 / 9;

/**
 * The end point of a fling that starts at `from` towards `to`, moved along that
 * direction to at least {@linkcode MIN_FLING_LENGTH} and kept on the screen.
 */
export function flingEnd(from: VegaPoint, to: VegaPoint): VegaPoint {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx * ASPECT, dy);
  if (length === 0 || length >= MIN_FLING_LENGTH) return to;
  // The largest t that keeps the point on the screen along each axis.
  const room = (start: number, delta: number) =>
    delta > 0 ? (1 - start) / delta : delta < 0 ? -start / delta : Infinity;
  const t = Math.min(MIN_FLING_LENGTH / length, room(from.x, dx), room(from.y, dy));
  return { x: from.x + dx * t, y: from.y + dy * t };
}

/** One `inputd-cli swipe` with up to 4 fingers, each a straight track. */
export async function injectVegaSwipe(
  udid: string,
  tracks: Array<{ from: VegaPoint; to: VegaPoint }>,
  opts: VegaSwipeOptions,
  signal?: AbortSignal
): Promise<void> {
  await injectWithScreenSize(udid, swipeCommand(tracks, opts), 5_000, signal);
}

/**
 * Two-finger strokes played back to back in one round trip, for a gesture that is
 * not a straight line (a rotation played as chords). Gaps between separate shell
 * calls would end the gesture for the recognizer.
 */
export async function injectVegaStrokes(
  udid: string,
  strokes: Array<Array<{ from: VegaPoint; to: VegaPoint }>>,
  signal?: AbortSignal
): Promise<void> {
  const body = strokes.map((tracks) => swipeCommand(tracks, { fling: false })).join("; ");
  await injectWithScreenSize(udid, body, strokes.length * 5_000, signal);
}

export interface VegaTouchEvent {
  type: "Down" | "Move" | "Up";
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  delayMs?: number;
}

/**
 * Plays a gesture-custom train with the gestures `inputd-cli` has. It takes a start
 * and an end point per finger, not a path, so:
 * - every point the same: one press-and-hold for the summed delays;
 * - a held Move at the Down point (delay >= 300 ms) then a move: long-press, then drag;
 * - otherwise: a drag from the Down point(s) to the Up point(s).
 * Intermediate Move points are dropped. The train must start with Down and end with Up.
 */
export async function injectVegaTrain(
  udid: string,
  events: VegaTouchEvent[],
  signal?: AbortSignal
): Promise<void> {
  const first = events[0];
  const last = events.at(-1);
  if (first?.type !== "Down" || last?.type !== "Up") {
    throw new InvalidToolInputError(
      "On Vega, a gesture-custom train must start with Down and end with Up (no held finger)."
    );
  }
  const same = (a: VegaTouchEvent, b: VegaTouchEvent) =>
    Math.abs(a.x - b.x) < 0.005 && Math.abs(a.y - b.y) < 0.005;
  const total = events.slice(1).reduce((t, e) => t + (e.delayMs ?? 16), 0);
  const twoFinger = first.x2 !== undefined && first.y2 !== undefined;
  const secondStill = events.every(
    (e) =>
      Math.abs((e.x2 ?? first.x2 ?? 0) - (first.x2 ?? 0)) < 0.005 &&
      Math.abs((e.y2 ?? first.y2 ?? 0) - (first.y2 ?? 0)) < 0.005
  );
  if (events.every((e) => same(e, first)) && secondStill) {
    // `inputd-cli touch` takes one point, so it cannot hold two fingers still.
    if (twoFinger) {
      throw new InvalidToolInputError(
        "On Vega, gesture-custom cannot hold two fingers still. Use one finger, or move them."
      );
    }
    const holdMs = Math.max(total, 50);
    await injectWithScreenSize(udid, holdCommand(first, holdMs), holdMs, signal);
    return;
  }
  const second = events[1];
  const holdStart =
    second !== undefined && second !== last && same(second, first) && (second.delayMs ?? 0) >= 300;
  const tracks = [{ from: { x: first.x, y: first.y }, to: { x: last.x, y: last.y } }];
  if (first.x2 !== undefined && first.y2 !== undefined) {
    tracks.push({
      from: { x: first.x2, y: first.y2 },
      to: { x: last.x2 ?? first.x2, y: last.y2 ?? first.y2 },
    });
  }
  await injectVegaSwipe(udid, tracks, { fling: false, holdStart }, signal);
}
