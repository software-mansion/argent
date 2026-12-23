import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { simulatorServerRef, type SimulatorServerApi } from "../../blueprints/simulator-server";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../blueprints/chromium-cdp";
import { iosDeviceRunnerRef, type IosDeviceRunnerApi } from "../../blueprints/ios-device-runner";
import { isAndroidTv } from "../../utils/adb";
import { isIosPhysicalDevice } from "../../utils/device-info";
import { macosScreenshotPng, resolveMacosApp } from "../../utils/macos-input";
import { captureRunnerScreenshotPng } from "../../utils/ios-device/runner-commands";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { captureVegaScreenshotPng } from "../../utils/vega-screen";
import { webDriverScreenshotPng } from "../../utils/webdriver/actions";
import { requireWebDriverDevice } from "../../utils/webdriver/sessions";
import {
  FIRST_FRAME_WAIT_MS,
  httpScreenshot,
  resolveCapturePanel,
} from "../../utils/simulator-client";
import { settleWithin, sleepOrAbort } from "../../utils/timing";
import { downscalePngInPlace, tvScreenshot } from "../screenshot";
import type { ActionEnv } from "./flow-actions";

/**
 * A decoded capture, used only to detect motion between two reads. Never an
 * artifact — the temp PNG is deleted as soon as it is decoded.
 */
export interface PixelFrame {
  width: number;
  height: number;
  data: Buffer;
  /**
   * Foldable iOS simulators only: the panel the device renders to could not
   * be resolved, so this capture is of the cover panel. The idle wait reports
   * it with its outcome.
   */
  warning?: string;
}

/** What {@link comparePixels} saw between two captures. */
type PixelChange = "still" | "localized" | "moving";

// Motion detection only needs to see a region of the screen change, and a
// quarter-scale frame decodes ~16x faster. Chromium rasterizes at this scale in
// the compositor, the simulator-server scales inside its own process before it
// replies and the tvOS route downscales with `sips`, so those three leave only
// a small PNG to decode here. Vega is the exception and pays the most:
// `captureVegaScreenshotPng` (utils/vega-screen.ts) decodes the emulator's
// native-resolution PNG, resamples it and writes it back out before `capturePng`
// decodes it a second time — a full-resolution decode per poll whatever this is
// set to, on the shared tool-server's event loop.
const CAPTURE_SCALE = 0.25;

// A Mac capture's scale is in pixels per POINT. A Retina window is 2 px/pt, so
// twice CAPTURE_SCALE is the same quarter of the backing pixels the Chromium
// route captures at dpr 2; on a 1x display it is half the linear size.
const MACOS_CAPTURE_SCALE = CAPTURE_SCALE * 2;

// Per-pixel RGB tolerance, owned by this comparison and deliberately NOT
// screenshot-diff's 0.1: the two have different noise floors. That one holds a
// baseline PNG stored across sessions, machines and OS versions against a live
// capture, so it must tolerate real drift. This one holds two captures one poll
// apart from ONE session through one lossless encoder, where a static screen
// normally reads back byte-identical.
//
// The margin is load-bearing because spatially uniform change is
// all-or-nothing: in a cross-fade every pixel moves by the same amount, so it
// clears the gate on all of them or on none and MOTION_FRACTION is never
// consulted. The gate is a Euclidean RGB distance of `threshold * 441.7` — 13.25
// here against 44.2 at screenshot-diff's tolerance — and a fade goes unseen when
// it moves less than that per 200ms sample. For a full-contrast cross-fade that
// is ~6.7s here, but only ~2s at the borrowed tolerance, which would call any
// slower cross-fade settled mid-animation.
const PIXEL_THRESHOLD = 0.03;
const MAX_RGB_DISTANCE_SQUARED = 255 * 255 * 3;
const PIXEL_THRESHOLD_SQUARED = PIXEL_THRESHOLD * PIXEL_THRESHOLD * MAX_RGB_DISTANCE_SQUARED;

// The screen is MOVING when more than this fraction of pixels changed AND more
// than MOTION_MIN_PIXELS of them did. Sized for motion worth waiting out: a
// transition, a scroll, a fade, a carousel. Anything smaller is reported as
// `localized` rather than resetting the settle, because a caret or a spinner
// never stops, and holding a flow for the full timeout over one is worse than
// telling the author about it.
//
// This fraction is NOT what bounds spatially uniform change (a fade, dim, tint
// or scrim): that clears the per-pixel gate on every pixel or on none, so
// loosening the fraction does not widen the rate blind spot described above.
export const MOTION_FRACTION = 0.002;

// The smallest change that may be called MOVING, whatever the frame measures.
// The ceiling scales with the frame while the localized floor below does not, so
// without it the band between them closes as the frame shrinks: 0.002 of a
// 100x75 Chromium capture is 15 pixels, leaving [10, 15) to hold indicators that
// measure 50-66.
//
// A closed band is not a lost warning but the opposite verdict: `moving` leaves
// the pixel half of the hold unheld, so the step runs to its deadline and then
// reports "the screen never held still ... a video, a looping animation, a
// carousel" about exactly the spinner the band exists to name separately.
// Measured before the floor, a 57-pixel indicator read `moving` on 400x300,
// 500x400 and 700x520 CSS windows and `localized` only at 1200x800.
//
// A hundred clears every indicator measured for the floor below (50-66) by half
// again, and on the smallest frame above is still only 1.3% of the capture,
// where a transition or a scroll moves a large share.
const MOTION_MIN_PIXELS = 100;

// ...and the floor itself is capped at this share of the frame, so it can never
// do to a small frame what the fraction alone did: make one verdict
// unreachable. Without the cap a frame of exactly MOTION_MIN_PIXELS could change
// every pixel it has and still not be called moving. It only binds under ~1000
// pixels — too small to hold an indicator at all, and two orders of magnitude
// below any real capture.
const MOTION_MIN_PIXELS_FRAME_SHARE = 0.1;

// Below the motion threshold but at or above this many CHANGED PIXELS, the
// change is LOCALIZED: too small to be the screen moving, too large to be
// capture noise. A spinner and a caret both sit in that gap — which is how a
// still-loading screen used to report as settled with nothing said about it.
//
// A COUNT, not a fraction, because what these indicators have in common is a
// size in captured pixels rather than a share of the frame. Measured at
// CAPTURE_SCALE: a live spinner changed 50-66 pixels on an iPhone 16 Pro
// (302x656) and 57 on a Pixel 5 (270x585), and a blinking caret 50 on a Pixel 7
// (162k pixels) — all within a factor of two of each other while the frames they
// sat in differ by more. The fraction this replaced (0.005% of frame area) was
// derived from phone-sized frames alone and drifted toward them as the window
// grew, with nothing in the number to say where it would swallow them.
//
// The floor is not zero because a capture pair is not guaranteed byte-identical
// on every backend. A change smaller than ten pixels stays invisible, which is
// the residual limit of comparing whole frames.
const LOCALIZED_MOTION_MIN_PIXELS = 10;

// Top band excluded from the comparison on a device with a system status bar,
// as a fraction of frame height. The same 6% screenshot-diff ignores
// (DEFAULT_IGNORE_TOP_NORMALIZED_Y) and the Android flow tree matches by
// stripping the com.android.systemui status bar.
//
// It has to be masked here rather than left to the run-level `pinStatusBar`,
// which is not enough on its own for two measured reasons. The pin lands AFTER
// the run starts — the simulator repaints the clock and animates the battery
// fill 100-450ms in — so a fragment whose first step is this one compares a real
// clock against a pinned one and calls a static screen moving (23 false spinner
// warnings in 43 runs on an iPhone 16 Pro; 0 in 10 behind a `wait: 2000`). And a
// nested `tool: flow-execute` clears the pin on its way out without the outer
// run ever re-pinning.
const STATUS_BAR_MASK_FRACTION = 0.06;

/**
 * The fraction of the frame {@link comparePixels} must ignore for this device,
 * because the system paints it and the app does not.
 *
 * Only a phone or tablet puts a status bar in the capture. A Chromium window's
 * top band is page content, and Vega, tvOS and Android TV all render
 * full-screen, so masking any of those would blind the check to real motion for
 * nothing.
 *
 * Neither TV is distinguishable by its platform tag — tvOS is tagged `ios` and
 * leanback is tagged `android` — so each takes the runtime probe its platform
 * provides, the same pairing `await-screen-idle` resolves once per call. Both
 * are memoized per device, and this is resolved once per step, not per poll.
 *
 * `ios-remote` is an iOS simulator driven through sim-remote and has the same
 * status bar, so it masks like a local one. It is not probed for tvOS: the probe
 * reads the LOCAL simulator list, which cannot see a device on another machine,
 * so it would answer "not a TV" without having looked. A WebDriver device is a
 * phone or tablet on a hub, so it masks too.
 */
export async function statusBarMaskFraction(device: ActionEnv["device"]): Promise<number> {
  if (device.platform === "android") {
    return (await isAndroidTv(device.id)) ? 0 : STATUS_BAR_MASK_FRACTION;
  }
  if (device.platform === "ios-remote" || device.platform === "webdriver") {
    return STATUS_BAR_MASK_FRACTION;
  }
  if (device.platform !== "ios") return 0;
  // Physical devices always have a status bar. Do not ask simctl. The UDID is not a simulator UUID.
  if (device.kind === "device") return STATUS_BAR_MASK_FRACTION;
  return (await isTvOsSimulator(device.id)) ? 0 : STATUS_BAR_MASK_FRACTION;
}

// `httpScreenshot` may spend its full first-frame wait before it even returns
// a file path. Leave a separate completion margin for reading, decoding, and
// removing that PNG. Warm captures get the tighter bound below.
const FIRST_CAPTURE_COMPLETION_MARGIN_MS = 500;
export const FIRST_PIXEL_CAPTURE_TIMEOUT_MS =
  FIRST_FRAME_WAIT_MS + FIRST_CAPTURE_COMPLETION_MARGIN_MS;
export const PIXEL_CAPTURE_TIMEOUT_MS = 2_000;

/**
 * Ceiling for a physical-iOS settle capture. The runner PNG path is slower than the other routes.
 */
const IOS_DEVICE_PIXEL_CAPTURE_TIMEOUT_MS = 4_000;

/**
 * Ceiling for a warm capture on a remote simulator or a WebDriver device. Every
 * capture is a round trip to another machine, where a local one reads a stream
 * on this one.
 */
const REMOTE_PIXEL_CAPTURE_TIMEOUT_MS = 4_000;

/**
 * Per-capture bound — a ceiling, not a wait, so granting more than a route needs
 * costs nothing until it is actually spent.
 *
 * Only a simulator-server-backed capture can spend {@link FIRST_FRAME_WAIT_MS}
 * polling for its stream's first frame. Chromium answers from CDP and Vega
 * shells out to the emulator console, so neither has a stream to warm up. A tvOS
 * simulator shells out too, but is not distinguishable from an iOS one without
 * an async runtime probe, so it keeps the wider ceiling it will not use.
 */
export function pixelCaptureTimeoutMs(device: ActionEnv["device"], firstCapture: boolean): number {
  if (isIosPhysicalDevice(device)) {
    return IOS_DEVICE_PIXEL_CAPTURE_TIMEOUT_MS;
  }
  // Every remote capture is a MoQ round trip to another machine, which the
  // localhost warm bound does not allow for. `waitForIdle` needs two
  // comparable captures per interval, so one timed-out read costs a whole
  // settle round. The first capture keeps the wider first-capture ceiling as
  // unused headroom, like a tvOS simulator: the MoQ request never enters the
  // first-frame poll that ceiling is sized for.
  if ((device.platform === "ios-remote" || device.platform === "webdriver") && !firstCapture) {
    return REMOTE_PIXEL_CAPTURE_TIMEOUT_MS;
  }
  // A Mac app captures on request, so it has no stream to warm up either.
  const warmFromTheStart =
    device.platform === "chromium" || device.platform === "vega" || device.platform === "macos";
  return firstCapture && !warmFromTheStart
    ? FIRST_PIXEL_CAPTURE_TIMEOUT_MS
    : PIXEL_CAPTURE_TIMEOUT_MS;
}

/**
 * Chromium's downscale, taken from the compositor rather than from `sharp`.
 *
 * The `screenshot` tool's Chromium route resizes the captured PNG with `sharp`,
 * an optional dependency nothing in this repo installs — so asking it for a
 * quarter-scale frame returned a full-resolution one, and a settle decoded a
 * 2400x2558 PNG into a 23MB buffer twice a second, blocking the shared
 * tool-server's event loop for ~79ms of every 200ms round.
 * `Page.captureScreenshot`'s own `clip.scale` is applied while rasterizing, so
 * the small frame is the only one that ever exists. `clip` is measured in CSS
 * pixels but its scale composes with the page's device scale factor, so passing
 * CAPTURE_SCALE straight through lands on the same quarter every other route
 * applies: measured on a 900x613 viewport at dpr 2, 1800x1226 and ~25ms of
 * blocking decode per poll became 450x307 and ~3ms.
 *
 * A `clip` is measured from the top of the DOCUMENT, not of the window, so its
 * origin has to follow the scroll — `{ x: 0, y: 0 }` on a scrolled document is
 * off-screen and rasterizes as a blank rectangle. Two blank rectangles compare
 * as identical, so that origin made this check vote "still" on every interval of
 * a visibly animating screen, and vote it silently: the capture succeeded, so
 * nothing warned. `Page.getLayoutMetrics` is a browser-side read of the frame's
 * own layout — unlike the `Runtime.evaluate` behind the cached viewport, it does
 * not need a live main world, so it survives the mid-navigation renderer this
 * check runs against. A page whose scrolling lives in an inner element reports
 * no document scroll and clips at the origin, which is already right for it.
 *
 * The viewport SIZE is still the cached one, because refreshing it costs a
 * `Runtime.evaluate` per poll. A window resized mid-step therefore clips against
 * the previous size for the rest of it.
 */
async function captureChromiumPng(env: ActionEnv): Promise<Buffer> {
  const ref = chromiumCdpRef(env.device);
  const api = (await env.registry.resolveService(ref.urn, ref.options)) as ChromiumCdpApi;
  const { width, height } = api.getViewport();
  const { x, y } = await chromiumScrollOffset(api);
  const shot = (await api.cdp.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
    clip: { x, y, width, height, scale: CAPTURE_SCALE },
  })) as { data?: string };
  if (!shot.data) throw new Error("Page.captureScreenshot returned no data");
  return Buffer.from(shot.data, "base64");
}

/** What `Page.getLayoutMetrics` reports about where the window sits in the page. */
interface CssViewportMetrics {
  pageX?: number;
  pageY?: number;
}

/**
 * Where the window's top-left corner sits in document coordinates, in CSS
 * pixels — the origin {@link captureChromiumPng} must clip from.
 *
 * `cssVisualViewport` is preferred because it also carries a pinch-zoom offset;
 * `cssLayoutViewport` is the fallback for a protocol that predates it. A read
 * that fails or answers with nothing usable falls back to the document origin,
 * which is the unscrolled answer and no worse than not asking.
 */
async function chromiumScrollOffset(api: ChromiumCdpApi): Promise<{ x: number; y: number }> {
  try {
    const metrics = (await api.cdp.send("Page.getLayoutMetrics")) as {
      cssVisualViewport?: CssViewportMetrics;
      cssLayoutViewport?: CssViewportMetrics;
      layoutViewport?: CssViewportMetrics;
    };
    const vp = metrics.cssVisualViewport ?? metrics.cssLayoutViewport ?? metrics.layoutViewport;
    const x = vp?.pageX;
    const y = vp?.pageY;
    return {
      x: typeof x === "number" && Number.isFinite(x) ? x : 0,
      y: typeof y === "number" && Number.isFinite(y) ? y : 0,
    };
  } catch {
    return { x: 0, y: 0 };
  }
}

/**
 * Capture one downscaled screenshot to a temp file, routed exactly as the
 * `screenshot` tool routes it: tvOS and Vega through their own shells (neither
 * has a simulator-server backend), a WebDriver device through its hub, and
 * everything else through the simulator-server both iOS and Android share.
 * Chromium and macOS do not appear here - they answer with bytes, never a file
 * (see captureChromiumPng, capturePng). Nor does HarmonyOS, which a `snapshot`
 * step captures through the `screenshot` tool (flow-visual.ts).
 *
 * The `screenshot` tool itself is deliberately not reused: it registers every
 * capture as an artifact, and a settle takes tens of them per step.
 */
async function captureFile(
  env: ActionEnv,
  budgetMs: number
): Promise<{ path: string; warning?: string }> {
  if (env.device.platform === "vega") {
    return { path: await captureVegaScreenshotPng({ scale: CAPTURE_SCALE }) };
  }
  if (env.device.platform === "webdriver") {
    const device = requireWebDriverDevice(env.device.id);
    return { path: await webDriverScreenshotPng(device, CAPTURE_SCALE) };
  }
  if (isIosPhysicalDevice(env.device)) {
    return { path: await captureIosDeviceFile(env, budgetMs) };
  }
  // Shape alone cannot tell tvOS from iOS — both are 8-4-4-4-12 UUIDs tagged
  // `platform: "ios"` — so ask the runtime, which is memoized per UDID.
  if (env.device.platform === "ios" && (await isTvOsSimulator(env.device.id))) {
    // This one DOES take the signal, unlike the simulator-server arm below.
    // `tvScreenshot` forwards it to `execFileAsync`, and without it a wedged
    // `xcrun simctl io screenshot` is never killed — the round abandons the
    // promise and the next poll 200ms later spawns another, so a stuck
    // subprocess becomes a growing pile of them. The cost is a temp file left
    // behind when a severed capture never returns its path.
    return {
      path: await tvScreenshot(env.device.id, CAPTURE_SCALE, captureAbortSignal(env, budgetMs)),
    };
  }
  const ref = simulatorServerRef(env.device);
  const api = (await env.registry.resolveService(ref.urn, ref.options)) as SimulatorServerApi;
  // On a foldable the capture is of the panel resolved now, and says so when
  // nothing resolved it (see `resolveCapturePanel`).
  const panel = await resolveCapturePanel(api);
  // Deliberately NOT threading env.signal into this capture: the
  // simulator-server writes its temp PNG to disk before replying, and the reply
  // is the only place the path is learned — severing the fetch on abort would
  // orphan that file. Cancellation stays responsive regardless, because callers
  // abandon this promise via settleWithin; the capture runs to completion on its
  // own bounds, learns the path, and the `finally` in capturePixels removes the
  // file.
  const { path } = await httpScreenshot(api, undefined, undefined, CAPTURE_SCALE, panel?.screen);
  return { path, ...(panel?.warning !== undefined ? { warning: panel.warning } : {}) };
}

/**
 * Physical-iOS settle capture through the on-device runner.
 */
async function captureIosDeviceFile(env: ActionEnv, budgetMs: number): Promise<string> {
  // The runner is already up mid-flow.
  const ref = iosDeviceRunnerRef(env.device);
  const runner = (await env.registry.resolveService(ref.urn, ref.options)) as IosDeviceRunnerApi;
  const png = await captureRunnerScreenshotPng(runner, budgetMs);
  const file = path.join(
    os.tmpdir(),
    `argent-ios-device-settle-${env.device.id.slice(0, 8)}-${process.hrtime.bigint()}.png`
  );
  await fs.writeFile(file, png);
  // Same best-effort sips path as the screenshot tool.
  await downscalePngInPlace(file, CAPTURE_SCALE, captureAbortSignal(env, budgetMs));
  return file;
}

/**
 * One capture as PNG bytes. Every route but Chromium's and macOS's writes a temp
 * file, which is scratch and never an artifact — it is removed as soon as it has
 * been read, whether or not the read worked.
 */
async function capturePng(
  env: ActionEnv,
  budgetMs: number
): Promise<{ png: Buffer; warning?: string }> {
  if (env.device.platform === "chromium") return { png: await captureChromiumPng(env) };
  if (env.device.platform === "macos") {
    // The app window, which has no status bar to mask. A refusal (the flag is
    // off) throws, which the soft capture turns into "no pixels".
    const app = await resolveMacosApp(env.registry, env.device, "flow-execute");
    return {
      png: await macosScreenshotPng(app, { scale: MACOS_CAPTURE_SCALE, timeoutMs: budgetMs }),
    };
  }
  const { path: file, warning } = await captureFile(env, budgetMs);
  try {
    return { png: await fs.readFile(file), ...(warning !== undefined ? { warning } : {}) };
  } finally {
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

/**
 * One capture as decoded pixels, or `undefined` when the pixels could not be
 * read (any capture or decode failure). Soft by design — the caller treats it as
 * the ABSENCE of visual evidence, never as evidence of stillness.
 */
async function capturePixels(env: ActionEnv, budgetMs: number): Promise<PixelFrame | undefined> {
  try {
    const captured = await capturePng(env, budgetMs);
    const png = PNG.sync.read(captured.png);
    return {
      width: png.width,
      height: png.height,
      data: png.data,
      ...(captured.warning !== undefined ? { warning: captured.warning } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * One capture bounded by both its own per-capture budget and the caller's
 * deadline. Every way of not getting a frame collapses to `undefined` — the
 * caller has one response to all of them, so distinguishing them here would only
 * invent a difference it cannot act on. Abort is the caller's to notice: it
 * holds the signal and checks it either side of this call.
 */
export async function capturePixelsWithin(
  env: ActionEnv,
  deadline: number,
  firstCapture: boolean
): Promise<PixelFrame | undefined> {
  const budget = Math.min(deadline - Date.now(), pixelCaptureTimeoutMs(env.device, firstCapture));
  if (budget <= 0) return undefined;
  const result = await settleWithin(capturePixels(env, budget), budget, env.signal);
  return result.type === "value" ? result.value : undefined;
}

/**
 * The signal a shell-out capture is bounded by: the run's own abort, plus this
 * capture's budget, so the subprocess dies with the round that stopped waiting
 * for it rather than outliving the whole step.
 */
function captureAbortSignal(env: ActionEnv, budgetMs: number): AbortSignal {
  const bound = AbortSignal.timeout(budgetMs);
  return env.signal ? AbortSignal.any([env.signal, bound]) : bound;
}

/**
 * How much of the screen changed between two captures.
 *
 * - `moving` — the screen is in motion and has not settled.
 * - `localized` — something small never stopped: a spinner, a caret, a
 *   progress dot. Not enough to call the screen unsettled, but the caller
 *   reports it, because a spinner means the screen never finished loading and
 *   nothing else here can see the difference.
 * - `still`.
 *
 * Alpha is ignored — a screen capture is opaque.
 *
 * `maskTopFraction` excludes that fraction of rows at the top of the frame, both
 * from the count and from the total the fractions are taken against — see
 * {@link statusBarMaskFraction} for which devices need it and why.
 *
 * Different dimensions count as motion, but that is NOT how a device rotation is
 * caught: the Android capture keeps its portrait shape across one, so rotation
 * registers through content change like anything else. On Chromium the branch is
 * effectively unreachable — the clip is built from the cached viewport, so a
 * resize does not change the captured dimensions until something refreshes it.
 */
export function comparePixels(
  a: PixelFrame,
  b: PixelFrame,
  maskTopFraction = 0,
  maskBottomFraction = 0
): PixelChange {
  if (a.width !== b.width || a.height !== b.height) return "moving";
  const { start, end } = unmaskedBytes(a, maskTopFraction, maskBottomFraction);
  const total = (end - start) / 4;
  if (total <= 0) return "still";
  const limit = Math.min(a.data.length, b.data.length, end);
  let changed = 0;
  for (let o = start; o + 2 < limit; o += 4) {
    const dr = a.data[o] - b.data[o];
    const dg = a.data[o + 1] - b.data[o + 1];
    const db = a.data[o + 2] - b.data[o + 2];
    if (dr * dr + dg * dg + db * db > PIXEL_THRESHOLD_SQUARED) changed++;
  }
  const motionThreshold = Math.max(
    total * MOTION_FRACTION,
    Math.min(MOTION_MIN_PIXELS, total * MOTION_MIN_PIXELS_FRAME_SHARE)
  );
  if (changed > motionThreshold) return "moving";
  return changed >= LOCALIZED_MOTION_MIN_PIXELS ? "localized" : "still";
}

/**
 * The part of `frame` inside `region` (a normalized frame), below the top
 * `maskTopFraction` of the screen: the end check of `scroll-to` compares only
 * the scrolled region, so a banner that moves elsewhere does not keep it going.
 */
export function cropPixels(
  frame: PixelFrame,
  region: { x: number; y: number; width: number; height: number },
  maskTopFraction = 0
): PixelFrame {
  const x0 = Math.max(0, Math.floor(region.x * frame.width));
  const x1 = Math.min(frame.width, Math.ceil((region.x + region.width) * frame.width));
  const y0 = Math.max(0, Math.floor(Math.max(region.y, maskTopFraction) * frame.height));
  const y1 = Math.min(frame.height, Math.ceil((region.y + region.height) * frame.height));
  const width = Math.max(0, x1 - x0);
  const height = Math.max(0, y1 - y0);
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    const from = ((y0 + row) * frame.width + x0) * 4;
    frame.data.copy(data, row * width * 4, from, from + width * 4);
  }
  return { width, height, data };
}

function unmaskedBytes(
  frame: PixelFrame,
  maskTopFraction: number,
  maskBottomFraction: number
): { start: number; end: number } {
  const maskedRows = Math.min(frame.height, Math.floor(frame.height * maskTopFraction));
  const maskedBottomRows = Math.min(
    frame.height - maskedRows,
    Math.floor(frame.height * maskBottomFraction)
  );
  return {
    start: maskedRows * frame.width * 4,
    end: (frame.height - maskedBottomRows) * frame.width * 4,
  };
}

function identicalPixels(
  a: PixelFrame,
  b: PixelFrame,
  maskTopFraction: number,
  maskBottomFraction: number
): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  const { start, end } = unmaskedBytes(a, maskTopFraction, maskBottomFraction);
  return a.data.subarray(start, end).equals(b.data.subarray(start, end));
}

const SNAPSHOT_SETTLE_POLL_MS = 100;
const SNAPSHOT_SETTLE_TIMEOUT_MS = 3_000;

// An app can take a few hundred milliseconds to start reacting to a step that
// can change the screen (a tap, a launch), and longer on an Android emulator,
// so two identical frames inside this window after one prove nothing.
const SNAPSHOT_QUIET_AFTER_ACTION_MS = 300;
const ANDROID_SNAPSHOT_QUIET_AFTER_ACTION_MS = 400;

// A caret- or spinner-sized change ends the settle once it has lasted this many
// polls: a small control animating (a switch, a checkmark) finishes first, and a
// caret or a spinner that never stops still lets the snapshot go ahead.
const SNAPSHOT_LOCALIZED_POLLS = 3;

// An eased or low-contrast fade can change less than PIXEL_THRESHOLD per poll.
// For this long after the last action, a frame that is not byte-identical to the
// one before must also not be moving against the one SNAPSHOT_SLOW_START_POLLS
// polls earlier, so such a frame settles only after that many captures in a row
// (a failed capture starts the count again). The steps between the action and
// the snapshot (an await, slow captures) use up part of it.
const SNAPSHOT_SLOW_START_WINDOW_MS = 2_000;
const SNAPSHOT_SLOW_START_POLLS = 3;

// The home indicator (iOS) or gesture bar (Android) at the bottom of a phone
// capture, which the system fades after an app comes to the front.
const HOME_INDICATOR_MASK_FRACTION = 0.02;

/**
 * Whether a snapshot settles on captures rather than on the UI tree: on a local
 * iOS simulator or an Android emulator, where a capture comes from the
 * simulator-server stream and costs a few milliseconds. Everything else keeps
 * the tree settle, physical phones included: a slow phone can deliver a touch
 * to the app after the quiet window has ended.
 */
export async function settlesOnPixels(device: ActionEnv["device"]): Promise<boolean> {
  if (device.platform === "android") return device.kind === "emulator";
  if (device.platform !== "ios" || isIosPhysicalDevice(device)) return false;
  return !(await isTvOsSimulator(device.id));
}

/**
 * Wait until two captures one poll apart show the same screen, and a quiet
 * window ({@link SNAPSHOT_QUIET_AFTER_ACTION_MS}) has passed since the run's
 * last action, for at most {@link SNAPSHOT_SETTLE_TIMEOUT_MS}. Soon after an
 * action, two captures that differ slightly also have to hold against a capture
 * from {@link SNAPSHOT_SLOW_START_POLLS} polls earlier. `blind` means no two
 * captures could be compared.
 */
export async function settleOnPixels(
  env: ActionEnv
): Promise<"still" | "moving" | "aborted" | "blind"> {
  const deadline = Date.now() + SNAPSHOT_SETTLE_TIMEOUT_MS;
  const lastActionAt = env.lastActionAt ?? 0;
  const quietAfter =
    lastActionAt +
    (env.device.platform === "android"
      ? ANDROID_SNAPSHOT_QUIET_AFTER_ACTION_MS
      : SNAPSHOT_QUIET_AFTER_ACTION_MS);
  const maskTopFraction = await statusBarMaskFraction(env.device);
  const maskBottomFraction = maskTopFraction > 0 ? HOME_INDICATOR_MASK_FRACTION : 0;
  const compare = (a: PixelFrame, b: PixelFrame) =>
    comparePixels(a, b, maskTopFraction, maskBottomFraction);
  const identical = (a: PixelFrame, b: PixelFrame) =>
    identicalPixels(a, b, maskTopFraction, maskBottomFraction);
  const mayStillBeChanging = (recent: PixelFrame[], frame: PixelFrame) => {
    if (Date.now() - lastActionAt >= SNAPSHOT_SLOW_START_WINDOW_MS) return false;
    if (recent.length < SNAPSHOT_SLOW_START_POLLS) return true;
    return compare(recent[0], frame) === "moving";
  };

  const first = await capturePixelsWithin(env, deadline, true);
  let recent = first ? [first] : [];
  let compared = false;
  let localizedPolls = 0;
  while (Date.now() < deadline) {
    if (!(await sleepOrAbort(SNAPSHOT_SETTLE_POLL_MS, env.signal))) return "aborted";
    const frame = await capturePixelsWithin(env, deadline, false);
    if (env.signal?.aborted) return "aborted";
    if (!frame) {
      recent = [];
      continue;
    }
    const previous = recent.at(-1);
    if (previous) {
      compared = true;
      const change = compare(previous, frame);
      localizedPolls = change === "localized" ? localizedPolls + 1 : 0;
      const settled =
        (change === "still" || localizedPolls >= SNAPSHOT_LOCALIZED_POLLS) &&
        (identical(previous, frame) || !mayStillBeChanging(recent, frame));
      if (settled && Date.now() >= quietAfter) return "still";
    }
    recent = [...recent, frame].slice(-SNAPSHOT_SLOW_START_POLLS);
  }
  return compared ? "moving" : "blind";
}
