import { FAILURE_CODES, FailureError, TypedEventEmitter, getFailureSignal } from "@argent/registry";
import type { CDPClient } from "../utils/debugger/cdp-client";
import { connectCdp, primePageSession } from "./cdp-session";
import { ClipboardSyncState, setClipboardText } from "./clipboard";
import { createDialogWatcher, type DialogWatcher } from "./dialogs";
import { FpsTracker } from "./fps";
import { sendButton, sendKey, sendRotate, sendTouch, sendWheel } from "./input";
import { goBack, goForward, navigate, reload } from "./navigation";
import { ScreencastManager } from "./screencast";
import { captureScreenshot, copyScreenshotToClipboard } from "./screenshot";
import { createTabsManager } from "./tabs";
import { createNetworkManager } from "./network";
import type {
  ButtonType,
  ChromiumServer,
  KeyDirection,
  Point,
  Rotation,
  ScreencastFrame,
  ScreencastOpts,
  ScreencastSession,
  ScreenshotOpts,
  ServerEvents,
  TouchType,
  ViewportSize,
} from "./types";
import { readViewport } from "./viewport";

export type {
  ChromiumServer,
  MediaReady,
  ScreencastFrame,
  ScreencastOpts,
  ScreencastSession,
  ScreenshotOpts,
} from "./types";

interface CreateChromiumServerOpts {
  /** Argent device id; screenshot filename prefix. */
  deviceId: string;
  /** CDP port from the Chromium process's --remote-debugging-port. */
  port: number;
  /** How long the page may take to answer before the connect fails (default 10 s). */
  answerTimeoutMs?: number;
  /**
   * When the page does not answer, leave it for a blank page instead of
   * failing: the only way past a dialog that opened before the connect, for a
   * caller that navigates next anyway. Electron keeps the page blocked, so
   * there the connect still fails.
   */
  leaveBlockedPage?: boolean;
  /** With every tab closed, open a blank one instead of failing. */
  openTabIfNone?: boolean;
}

const PAGE_ANSWER_TIMEOUT_MS = 10_000;

/**
 * Fails when the page does not answer a no-op in time. A page under a dialog
 * answers no command, so each setup step would otherwise wait out its own
 * timeout. Chromium does not tell a new session about a dialog that is already
 * open, so nothing separates it from a page busy in one long task.
 */
async function assertPageAnswers(cdp: CDPClient, timeoutMs: number): Promise<void> {
  try {
    await cdp.send("Runtime.evaluate", { expression: "0" }, timeoutMs);
  } catch (err) {
    if (getFailureSignal(err)?.error_code !== FAILURE_CODES.DEBUGGER_CDP_REQUEST_TIMEOUT) throw err;
    throw new FailureError(
      `The page did not answer for ${timeoutMs / 1000} s. A JavaScript dialog (alert, confirm, or prompt) that ` +
        "opened before Argent connected to the page may block it, or the page is busy. Chromium does not let Argent " +
        "answer such a dialog: ask the user to close it, or discard the page's state with open-url (in Electron, " +
        "restart the app instead). If no dialog is open, retry once, then restart the app.",
      {
        error_code: FAILURE_CODES.DEBUGGER_CDP_REQUEST_TIMEOUT,
        failure_stage: "chromium_page_not_answering",
        failure_area: "tool_server",
        error_kind: "timeout",
      }
    );
  }
}

/** Compose the per-device ChromiumServer; every subsystem shares one CDP session. */
export async function createChromiumServer(
  opts: CreateChromiumServerOpts
): Promise<ChromiumServer> {
  const { cdp, wsUrl, target } = await connectCdp(opts.port, {
    openTabIfNone: opts.openTabIfNone,
  });
  // Taps wait for a real size: a dialog that keeps it from being read also
  // rejects every input, and the size is read once the dialog is answered.
  let viewport: ViewportSize = { width: 0, height: 0, devicePixelRatio: 1 };
  const answerTimeoutMs = opts.answerTimeoutMs ?? PAGE_ANSWER_TIMEOUT_MS;
  const events = new TypedEventEmitter<ServerEvents>();
  const fps = new FpsTracker(events);
  const screencast = new ScreencastManager(cdp, events, fps);
  const clipboardSync = new ClipboardSyncState();

  cdp.events.on("disconnected", (err) => {
    events.emit("terminated", err ?? new Error(`Chromium CDP on port ${opts.port} disconnected`));
  });

  // Declared before `tabs` so a tab switch can re-attach it to the new page.
  const network = createNetworkManager({ cdp });

  // The manager re-points `cdp` in place on a tab switch, so every subsystem
  // that captured `cdp` follows the new page automatically.
  const tabs = createTabsManager({
    cdp,
    port: opts.port,
    initialTargetId: target.id,
    onActivated: async () => {
      prepared = false;
      await dialogs?.activeTabChanged();
      await preparePage();
    },
    networkThrottled: () => network.throttled(),
    dialogIn: (targetId) => dialogs?.inTab(targetId),
  });

  let dialogs: DialogWatcher | undefined;
  let prepared = false;
  let preparing: Promise<void> | undefined;

  /**
   * Set up the page the session is on. Under a dialog the page answers nothing,
   * so this returns with `prepared` false and runs again when the dialog closes.
   */
  async function preparePage(): Promise<void> {
    try {
      await assertPageAnswers(cdp, answerTimeoutMs);
      await primePageSession(cdp);
      viewport = await readViewport(cdp);
      // Starts recording on the page.
      await network.reattach();
      prepared = true;
    } catch (err) {
      if (!dialogs?.blocked()) throw err;
    }
  }

  function prepareIfNeeded(): Promise<void> {
    if (prepared) return Promise.resolve();
    preparing ??= preparePage()
      .catch(() => {})
      .finally(() => (preparing = undefined));
    return preparing;
  }

  try {
    dialogs = await createDialogWatcher({
      cdp,
      port: opts.port,
      activeTargetId: tabs.activeTargetId,
      onUnblocked: () => void prepareIfNeeded(),
    });
    cdp.blockedReason = (method) => dialogs?.blockedReason(method);
    try {
      await preparePage();
    } catch (err) {
      const blocked = getFailureSignal(err)?.failure_stage === "chromium_page_not_answering";
      if (!opts.leaveBlockedPage || !blocked) throw err;
      await cdp.send("Page.navigate", { url: "about:blank" });
      await preparePage();
    }
  } catch (err) {
    await dialogs?.dispose();
    await cdp.disconnect();
    throw err;
  }

  const watcher = dialogs;
  const server: ChromiumServer = {
    port: opts.port,
    cdp,
    pageWebSocketUrl: wsUrl,
    network,
    getViewport: () => viewport,
    refreshViewport: async () => {
      viewport = await readViewport(cdp);
      return viewport;
    },
    captureScreenshot: (opts2?: ScreenshotOpts) =>
      captureScreenshot({ cdp, deviceId: opts.deviceId }, opts2),
    copyScreenshotToClipboard: (opts2?: { rotation?: Rotation }) =>
      copyScreenshotToClipboard({ cdp, deviceId: opts.deviceId }, opts2),
    sendTouch: (touchType: TouchType, point: Point, secondPoint?: Point | null) =>
      sendTouch(cdp, viewport, touchType, point, secondPoint),
    sendKey: (direction, key) => sendKey(cdp, direction, key),
    sendButton: (button: ButtonType, direction: KeyDirection) => sendButton(cdp, button, direction),
    sendRotate: (direction: Rotation) => sendRotate(cdp, viewport, direction),
    sendWheel: (point: Point, dx: number, dy: number) => sendWheel(cdp, viewport, point, dx, dy),
    setClipboardSync: async (enabled: boolean) => {
      // No native bridge yet, and nothing records the flag either — `set` is
      // empty, by the reasoning in `ClipboardSyncState`'s own docstring. What
      // this buys is that the call resolves, so the WS `clipboardSync` route
      // needs no not-yet-implemented branch.
      clipboardSync.set(enabled);
    },
    setClipboardText: (text: string) => setClipboardText(cdp, text),
    startScreencast: (opts2?: ScreencastOpts): Promise<ScreencastSession> =>
      screencast.start(opts2),
    getLastFrame: (): ScreencastFrame | null => screencast.getLastFrame(),
    navigate: async (url: string) => {
      await navigate(cdp, url);
      // A route swap can change layout dimensions.
      try {
        viewport = await readViewport(cdp);
      } catch {
        /* viewport read can race a still-loading page; leave the cached one */
      }
    },
    reload: () => reload(cdp),
    goBack: async () => {
      await goBack(cdp);
    },
    goForward: async () => {
      await goForward(cdp);
    },
    setFpsReporting: (enabled: boolean) => fps.setEnabled(enabled),
    tabs,
    dialogs: watcher && {
      ...watcher,
      answer: async (accept) => {
        await watcher.answer(accept);
        if (!watcher.blocked()) await prepareIfNeeded();
      },
    },
    evaluate: async (
      expression: string,
      options?: { returnByValue?: boolean }
    ): Promise<unknown> => {
      if (options?.returnByValue) {
        const out = (await cdp.send(
          "Runtime.evaluate",
          { expression, returnByValue: true },
          10_000
        )) as { result?: { value?: unknown } };
        return out.result?.value;
      }
      return cdp.evaluate(expression, { timeout: 10_000 });
    },
    events,
    dispose: async () => {
      try {
        await screencast.forceStop();
      } catch {
        /* ignore */
      }
      fps.dispose();
      network.dispose();
      await dialogs?.dispose();
      try {
        await cdp.disconnect();
      } catch {
        /* ignore */
      }
    },
  };
  return server;
}

// Consumed by the chromium-cdp blueprint.
export { ensureCdpReachable, discoverPrimaryPage } from "./cdp-session";
export { dialogOpenError } from "./dialogs";
export type { JsDialog } from "./dialogs";
export type { TabInfo } from "./tabs";
export type { NetworkRequestRecord } from "./network";
