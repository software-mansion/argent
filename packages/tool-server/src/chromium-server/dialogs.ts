import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import { CDPClient } from "../utils/debugger/cdp-client";
import { sleep } from "../utils/timing";
import { browserWebSocketUrl } from "./cdp-session";

type JsDialogType = "alert" | "confirm" | "prompt" | "beforeunload";

export interface JsDialog {
  type: JsDialogType;
  message: string;
  /** What a prompt returns when it is accepted: the page's default until text is typed. */
  promptText: string;
  /** False while `promptText` is still the page's default, which typing replaces. */
  edited: boolean;
}

export interface ChromiumDialogs {
  /** The dialog open in the active tab. */
  current(): JsDialog | undefined;
  /** The dialog open in any tab, by target id. */
  inTab(targetId: string): JsDialog | undefined;
  /** Accept or dismiss the active tab's dialog, then wait until the page runs again or opens the next one. */
  answer(accept: boolean): Promise<void>;
}

export interface DialogWatcher extends ChromiumDialogs {
  /** Why the active tab cannot answer `method` now. */
  blockedReason(method: string): FailureError | undefined;
  /** Whether any dialog blocks the active tab, its own or one in another tab. */
  blocked(): boolean;
  /** Call after a tab switch. Resolves once it is known whether another tab's dialog blocks the new tab. */
  activeTabChanged(): Promise<void>;
  dispose(): Promise<void>;
}

interface DialogWatcherDeps {
  /** The active page's client, whose waiting requests a dialog settles. */
  cdp: CDPClient;
  port: number;
  activeTargetId: () => string;
  /** The active tab runs again after a dialog. */
  onUnblocked: () => void;
}

interface OpenDialog extends JsDialog {
  /** False during {@link BEFOREUNLOAD_GRACE_MS}. */
  shown: boolean;
}

interface TargetInfo {
  targetId: string;
  type: string;
  subtype?: string;
  url: string;
}

/** Electron opens a beforeunload dialog and cancels it itself within a few milliseconds. */
const BEFOREUNLOAD_GRACE_MS = 100;

/**
 * How long the active tab may leave a no-op unanswered, while another tab has a
 * dialog open, before that dialog counts as blocking it. Tabs that share a
 * renderer process (a popup and its opener) stop together.
 */
const SHARED_PROCESS_PROBE_MS = 1_000;

/** Bound on the wait for the page to run again after an answer. */
const RESUME_TIMEOUT_MS = 2_000;

const PROBE_REQUEST_TIMEOUT_MS = 10 * 60_000;

// Seen to go unanswered under a dialog. The browser process answers the others,
// such as cookies, history, and `Page.bringToFront`.
const PAGE_METHODS_NEEDING_PAGE = new Set([
  "Page.enable",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Network.enable",
  "Network.emulateNetworkConditions",
  "Network.streamResourceContent",
  "Network.getResponseBody",
]);

// Chromium closes an open dialog, unanswered, when one of these leaves the page.
const NAVIGATION_METHODS = new Set(["Page.navigate", "Page.reload", "Page.navigateToHistoryEntry"]);

function needsPage(method: string): boolean {
  return (
    /^(Runtime|DOM|Accessibility|Input|Emulation|Log|Profiler|Debugger)\./.test(method) ||
    PAGE_METHODS_NEEDING_PAGE.has(method) ||
    NAVIGATION_METHODS.has(method)
  );
}

const MAX_QUOTED_MESSAGE = 200;

function quoted(message: string): string {
  if (!message) return "";
  const cut =
    message.length > MAX_QUOTED_MESSAGE ? `${message.slice(0, MAX_QUOTED_MESSAGE)}…` : message;
  return ` (${JSON.stringify(cut)})`;
}

export function dialogOpenError(dialog: JsDialog, stage: string, detail: string): FailureError {
  return new FailureError(
    `A JavaScript ${dialog.type} dialog${quoted(dialog.message)} is open and blocks the page. ${detail}`,
    {
      error_code: FAILURE_CODES.CHROMIUM_DIALOG_OPEN,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "unsupported",
    }
  );
}

const HOW_TO_ANSWER =
  "Call describe to see its buttons and tap one, or press enter to accept or escape to dismiss with keyboard.";

/**
 * Tracks the JavaScript dialogs of every tab on one browser-level connection.
 *
 * Chromium lets a CDP session answer a dialog only if the session had the Page
 * domain enabled when the dialog opened. The active page's own session is
 * replaced on a tab switch and does not exist for the other tabs, so this keeps
 * one session per tab for as long as the server lives.
 *
 * It attaches to each discovered target instead of using `Target.setAutoAttach`:
 * without `waitForDebuggerOnStart`, auto-attach leaves a `window.open` popup and
 * its opener stuck (seen on Chrome 159 and Electron 44).
 *
 * Resolves to undefined when the browser endpoint is not available; dialogs then
 * go unseen, and a blocked page times out.
 */
export async function createDialogWatcher(
  deps: DialogWatcherDeps
): Promise<DialogWatcher | undefined> {
  const { cdp, activeTargetId } = deps;
  const dialogs = new Map<string, OpenDialog>();
  const sessionByTarget = new Map<string, string>();
  const targetBySession = new Map<string, string>();
  const attaching = new Map<string, Promise<void>>();
  const waitingForDialog = new Set<() => void>();
  let blockedByOtherTab = false;
  let probeRun = 0;

  let browser: CDPClient;
  try {
    browser = new CDPClient(await browserWebSocketUrl(deps.port), { sendOrigin: false });
    await browser.connect();
  } catch {
    return undefined;
  }

  const shownIn = (targetId: string): OpenDialog | undefined => {
    const dialog = dialogs.get(targetId);
    return dialog?.shown ? dialog : undefined;
  };

  const inAnotherTab = (): OpenDialog | undefined => {
    for (const [targetId, dialog] of dialogs) {
      if (dialog.shown && targetId !== activeTargetId()) return dialog;
    }
    return undefined;
  };

  function reasonFor(method: string, sent: boolean): FailureError | undefined {
    if (!needsPage(method)) return undefined;
    const stage = sent ? "chromium_dialog_interrupted" : "chromium_dialog_blocked";
    const own = shownIn(activeTargetId());
    if (own) {
      const effect = !sent
        ? ""
        : NAVIGATION_METHODS.has(method)
          ? "The navigation waits for the answer: accept leaves the page, dismiss stays. "
          : "What was already sent to the page finishes when the dialog is answered, so do not send it again. ";
      return dialogOpenError(own, stage, effect + HOW_TO_ANSWER);
    }
    const other = blockedByOtherTab ? inAnotherTab() : undefined;
    return (
      other &&
      dialogOpenError(
        other,
        stage,
        "It is in another tab that shares this tab's process. Call chromium-tabs list to find the tab with `dialog`, select it, then answer the dialog there."
      )
    );
  }

  function interruptActivePage(): void {
    const own = shownIn(activeTargetId());
    cdp.settlePending((method) => {
      // The dialog is what the input did, so the input itself succeeded.
      if (method.startsWith("Input.")) return "delivered";
      // Only a beforeunload dialog holds a navigation; a page can open the
      // others while the next page is still loading.
      if (NAVIGATION_METHODS.has(method) && own?.type !== "beforeunload") return undefined;
      return reasonFor(method, true);
    });
  }

  /** Finds out whether the active tab still runs while another tab has a dialog. */
  async function probeActiveTab(): Promise<void> {
    const run = ++probeRun;
    const sessionId = sessionByTarget.get(activeTargetId());
    if (!sessionId || shownIn(activeTargetId()) || !inAnotherTab()) return;
    let answered = false;
    // On the watcher's own session, which no dialog verdict settles, so an
    // answer that comes late still says the tab runs again.
    const probe = browser
      .send("Runtime.evaluate", { expression: "0" }, PROBE_REQUEST_TIMEOUT_MS, sessionId)
      .then(
        () => {
          answered = true;
          if (run === probeRun) clearBlockedByOtherTab();
        },
        () => {}
      );
    await Promise.race([probe, sleep(SHARED_PROCESS_PROBE_MS)]);
    if (answered || run !== probeRun || !inAnotherTab()) return;
    blockedByOtherTab = true;
    interruptActivePage();
  }

  function clearBlockedByOtherTab(): void {
    if (!blockedByOtherTab) return;
    blockedByOtherTab = false;
    deps.onUnblocked();
  }

  function show(targetId: string, dialog: OpenDialog): void {
    if (dialogs.get(targetId) !== dialog) return;
    dialog.shown = true;
    for (const wake of [...waitingForDialog]) wake();
    if (targetId === activeTargetId()) interruptActivePage();
    else void probeActiveTab();
  }

  function onClosed(targetId: string): void {
    dialogs.delete(targetId);
    if (targetId === activeTargetId()) {
      deps.onUnblocked();
      void probeActiveTab();
    } else if (!inAnotherTab()) {
      probeRun++;
      clearBlockedByOtherTab();
    }
  }

  function attach(target: TargetInfo): Promise<void> {
    const { targetId } = target;
    const skip =
      target.type !== "page" ||
      // A prerendered page: it is announced again once it is shown.
      Boolean(target.subtype) ||
      target.url.startsWith("devtools://") ||
      sessionByTarget.has(targetId);
    if (skip) return Promise.resolve();
    const running = attaching.get(targetId);
    if (running) return running;
    const started = browser
      .send("Target.attachToTarget", { targetId, flatten: true })
      .then(
        (out) => {
          const { sessionId } = out as { sessionId: string };
          sessionByTarget.set(targetId, sessionId);
          targetBySession.set(sessionId, targetId);
          // Not awaited: the browser starts reporting dialogs when it gets
          // this, and a page already under a dialog answers only later.
          browser.send("Page.enable", {}, undefined, sessionId).catch(() => {});
        },
        () => {}
      )
      .finally(() => attaching.delete(targetId));
    attaching.set(targetId, started);
    return started;
  }

  function detach(targetId: string | undefined): void {
    if (targetId === undefined) return;
    const sessionId = sessionByTarget.get(targetId);
    if (sessionId) targetBySession.delete(sessionId);
    sessionByTarget.delete(targetId);
    if (dialogs.has(targetId)) onClosed(targetId);
  }

  browser.events.on("event", (method, params, sessionId) => {
    switch (method) {
      case "Target.targetCreated":
      case "Target.targetInfoChanged":
        void attach(params.targetInfo as TargetInfo);
        return;
      case "Target.targetDestroyed":
        detach(params.targetId as string);
        return;
      case "Target.detachedFromTarget":
        detach(targetBySession.get(params.sessionId as string));
        return;
    }
    const targetId = sessionId && targetBySession.get(sessionId);
    if (!targetId) return;
    if (method === "Page.javascriptDialogOpening") {
      const dialog: OpenDialog = {
        type: params.type as JsDialogType,
        message: (params.message as string | undefined) ?? "",
        promptText: (params.defaultPrompt as string | undefined) ?? "",
        edited: false,
        shown: false,
      };
      dialogs.set(targetId, dialog);
      if (dialog.type === "beforeunload") {
        setTimeout(() => show(targetId, dialog), BEFOREUNLOAD_GRACE_MS);
      } else {
        show(targetId, dialog);
      }
    } else if (method === "Page.javascriptDialogClosed") {
      onClosed(targetId);
    }
  });
  browser.events.on("disconnected", () => {
    dialogs.clear();
    blockedByOtherTab = false;
  });

  try {
    // The targets that exist are announced before this is answered.
    await browser.send("Target.setDiscoverTargets", { discover: true });
    await attaching.get(activeTargetId());
  } catch {
    await browser.disconnect().catch(() => {});
    return undefined;
  }

  async function answer(accept: boolean): Promise<void> {
    const targetId = activeTargetId();
    const dialog = shownIn(targetId);
    const sessionId = sessionByTarget.get(targetId);
    if (!dialog || !sessionId) throw dialogGoneError();
    let wake = () => {};
    const nextDialog = new Promise<void>((resolve) => (wake = resolve));
    waitingForDialog.add(wake);
    try {
      await browser.send(
        "Page.handleJavaScriptDialog",
        { accept, ...(dialog.type === "prompt" ? { promptText: dialog.promptText } : {}) },
        undefined,
        sessionId
      );
      const resumed = browser
        .send("Runtime.evaluate", { expression: "0" }, RESUME_TIMEOUT_MS, sessionId)
        .catch(() => {});
      await Promise.race([resumed, nextDialog]);
    } catch (err) {
      // Chromium answers this when a person closed the dialog first.
      if (getFailureSignal(err)?.error_code === FAILURE_CODES.DEBUGGER_CDP_PROTOCOL_ERROR) {
        if (dialogs.get(targetId) === dialog) onClosed(targetId);
        throw dialogGoneError();
      }
      throw err;
    } finally {
      waitingForDialog.delete(wake);
    }
  }

  return {
    current: () => shownIn(activeTargetId()),
    inTab: shownIn,
    answer,
    blockedReason: (method) => reasonFor(method, false),
    blocked: () => shownIn(activeTargetId()) !== undefined || blockedByOtherTab,
    activeTabChanged: () => {
      blockedByOtherTab = false;
      return probeActiveTab();
    },
    dispose: () => browser.disconnect().catch(() => {}),
  };
}

function dialogGoneError(): FailureError {
  return new FailureError(
    "The JavaScript dialog closed before Argent could answer it, so nothing was pressed. Call describe to see the page.",
    {
      error_code: FAILURE_CODES.CHROMIUM_DIALOG_OPEN,
      failure_stage: "chromium_dialog_gone",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}
