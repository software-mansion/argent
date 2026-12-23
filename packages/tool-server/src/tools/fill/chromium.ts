import type { DeviceInfo, Registry } from "@argent/registry";
import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import { chromiumCdpRef, type ChromiumCdpApi } from "../../blueprints/chromium-cdp";
import { fillDialog } from "../../utils/chromium-dialog";
import {
  noFocusedFieldError,
  notVerifiedError,
  pageNotAnsweringError,
  pageNotFinishedError,
  unsupportedFieldError,
} from "./errors";
import type { FillResult } from "./types";

/** What the page script answers. Never text: only a verdict. */
interface PageFillAnswer {
  status: "ok" | "no_focus" | "unsupported" | "error";
  detail?: string;
  verified?: boolean;
}

/**
 * The page script. It finds the focused editable — through open shadow roots
 * and same-origin frames — selects its content and replaces it with the
 * page's own editing commands, so the page sees a user edit: `input` fires,
 * React's value tracker and rich-text editors update. A text control the
 * command did not edit, so it fired no `input` and still holds its old text
 * (a focused field hidden by `display: none`), gets the native value setter
 * and `input` and `change` events instead. A control the browser keeps from
 * holding the text (maxlength, the value sanitization of a number or email
 * input) is refused before anything changes.
 *
 * The comparison happens in the page, after a task boundary so an editor that
 * restores its model on a microtask has done so. Only a boolean comes
 * back; the field may be a password.
 *
 * Exported for the script test, which runs it against a mock document.
 */
export function buildChromiumFillScript(text: string): string {
  // A JSON literal survives embedding: quotes, newlines and unicode come back intact.
  return `(async () => {
  const text = ${JSON.stringify(text)};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const deepActive = (doc) => {
      let el = doc.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      return el;
    };
    let el = deepActive(document);
    while (el && /^(i?frame|object)$/.test(String(el.tagName).toLowerCase())) {
      // An <object> showing an image or a plugin has no document to descend into.
      if (!el.contentWindow) break;
      let inner = null;
      try { inner = el.contentDocument; } catch (e) { inner = null; }
      // A cross-origin or sandboxed frame hides its document.
      if (!inner) return { status: "unsupported", detail: "focus is in a cross-origin frame, which fill cannot reach" };
      el = deepActive(inner);
    }
    if (!el || el.tagName === undefined) return { status: "no_focus" };
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    const tag = String(el.tagName).toLowerCase();
    if (tag === "embed") return { status: "unsupported", detail: "focus is in an <embed>, which fill cannot reach" };
    const type = tag === "input" ? String(el.type || "text").toLowerCase() : null;
    if (type !== null && /^(date|time|month|week|datetime-local)$/.test(type)) {
      return { status: "unsupported", detail: "a " + type + " input holds a structured value" };
    }
    const control =
      tag === "textarea" ||
      (tag === "input" && !/^(button|checkbox|radio|file|submit|reset|image|range|color|hidden)$/.test(type));
    if (!control) {
      // Focus in a closed shadow root stops at its host. An element that can
      // host one is focusable itself only as a tab stop, an editing host or a
      // box the user can scroll; one with focus that is none of these, or whose
      // selection is in its shadow tree, holds it in a closed shadow root. The
      // browser shows such a selection collapsed before the host, or in place
      // when the page set it there, even in an editing host's own text. In a
      // focused page, which :focus needs, an editing host focused itself
      // matches :focus-visible; one whose focus is in its shadow tree does not.
      const scrolls = (style) =>
        (/^(auto|scroll)$/.test(style.overflowY) && el.scrollHeight > el.clientHeight) ||
        (/^(auto|scroll)$/.test(style.overflowX) && el.scrollWidth > el.clientWidth);
      const inShadow = (node, offset) => {
        if (node == null) return false;
        if (node === el.parentNode && node.childNodes[offset] === el) return true;
        for (let root = node.getRootNode(); root.host; root = root.host.getRootNode()) if (root.host === el) return true;
        return false;
      };
      const selectionInShadow = () => {
        if (el.shadowRoot) return false;
        const sel = el.getRootNode().getSelection();
        return inShadow(sel.anchorNode, sel.anchorOffset) && inShadow(sel.focusNode, sel.focusOffset);
      };
      const focusInShadow = () => {
        if (el.isContentEditable !== true) return false;
        try {
          return el.matches(":focus") && !el.matches(":focus-visible");
        } catch (e) {
          // Chromium before 86 has no :focus-visible.
          return false;
        }
      };
      const closedHost =
        /-|^(article|aside|blockquote|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(tag) &&
        ((!el.hasAttribute("tabindex") &&
          (el.isContentEditable !== true || (el.parentElement !== null && el.parentElement.isContentEditable === true)) &&
          !scrolls(win.getComputedStyle(el))) ||
          selectionInShadow() ||
          focusInShadow());
      if (closedHost) return { status: "unsupported", detail: "focus is in a closed shadow root, which fill cannot reach" };
      if (el.isContentEditable !== true) return { status: "no_focus" };
    }
    if (control && el.disabled === true) return { status: "unsupported", detail: "it is disabled" };
    if (control && el.readOnly === true) return { status: "unsupported", detail: "it is read-only" };
    // An <input> holds one line and drops a newline.
    if (tag === "input" && /[\\r\\n]/.test(text)) {
      return { status: "unsupported", detail: "a single-line input cannot hold a newline" };
    }
    // A textarea or an editable element stores a CR or CRLF as one LF.
    const want = text.replace(/\\r\\n?/g, "\\n");
    // Typed text stops at maxlength, which the value setter ignores.
    const limited = tag === "textarea" || /^(text|search|url|tel|email|password)$/.test(type);
    if (limited && el.maxLength >= 0 && want.length > el.maxLength) {
      return { status: "unsupported", detail: "the text is longer than its maxlength of " + el.maxLength };
    }
    // A number input holds only a valid number and an email input drops the
    // whitespace around an address, typed or set. A detached input of the
    // same type applies the browser's own sanitization; outside an HTML
    // document only the XHTML namespace makes it an input.
    if (type === "number" || type === "email") {
      const probe = doc.createElementNS("http://www.w3.org/1999/xhtml", "input");
      probe.type = type;
      probe.multiple = el.multiple === true;
      probe.value = text;
      if (probe.value !== text) {
        return {
          status: "unsupported",
          detail: type === "number" ? "a number input holds only a valid number" : "an email input drops the whitespace around an address",
        };
      }
    }
    if (!control) {
      // designMode or <body contenteditable>: the whole document is the field.
      let host = el;
      while (host.parentElement && host.parentElement.isContentEditable === true) host = host.parentElement;
      if (host === doc.body || host === doc.documentElement) {
        return { status: "unsupported", detail: "the whole document is editable" };
      }
    }
    const trimEnd = (s) => s.replace(/[\\u200b\\ufeff]/g, "").replace(/\\n+$/, "");
    const read = () =>
      control ? String(el.value == null ? "" : el.value) : trimEnd(String(el.innerText == null ? el.textContent || "" : el.innerText));
    // A number input showing text it cannot parse reads as "".
    const badInput = () => el.validity != null && el.validity.badInput === true;
    // Chrome stores an edited email address's non-ASCII domain in ASCII, by
    // UTS #46 transitional processing: the URL parser's, once its deviations
    // (ß, ς, ZWNJ, ZWJ) are mapped.
    const asciiEmail = (a) => {
      const at = a.indexOf("@");
      if (at < 0 || !/[^\\x00-\\x7f]/.test(a)) return a;
      const host = a.slice(at + 1).replace(/[\\u00df\\u1e9e]/g, "ss").replace(/\\u03c2/g, "\\u03c3").replace(/[\\u200c\\u200d]/g, "");
      // A link parses its href with the URL parser even where a page's own URL
      // global shadows the builtin. The ".a" label keeps a numeric last label
      // from parsing as IPv4.
      const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "a");
      link.href = "http://" + host + ".a";
      // Unparsable, or not a bare host: it has a user, a port or a path.
      if (link.href !== "http://" + link.hostname + "/") return a;
      return a.slice(0, at + 1) + link.hostname.slice(0, -2);
    };
    const sameText = (got) => {
      if (type !== "email") return got === want;
      const split = (s) => (el.multiple === true ? s.split(",") : [s]);
      const wants = split(want);
      const gots = split(got);
      return gots.length === wants.length && gots.every((g, i) => g === wants[i] || g === asciiEmail(wants[i]));
    };
    const matches = () => (control ? sameText(read()) && !badInput() : read() === trimEnd(want));
    const settle = async () => {
      for (let i = 0; i < 10; i++) {
        await sleep(i === 0 ? 0 : 50);
        if (matches()) return true;
      }
      return false;
    };

    const before = read();
    // The browser fires input synchronously for an edit it performed. The
    // window's capture phase sees it unless a page listener added there
    // earlier stops it.
    let edited = false;
    const onInput = () => { edited = true; };
    win.addEventListener("input", onInput, true);
    try {
      if (control) {
        try { el.select(); } catch (e) { /* no selection API */ }
      } else {
        const sel = doc.getSelection();
        const range = doc.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      try {
        if (text === "") {
          if (read() !== "" || badInput()) doc.execCommand("delete");
        } else {
          doc.execCommand("insertText", false, text);
        }
      } catch (e) {
        // An SVG document has no editing commands; a control still has its setter.
        if (!control) throw e;
      }
    } finally {
      win.removeEventListener("input", onInput, true);
    }
    let verified = await settle();
    // An edit that did not happen fires no input and leaves the old text.
    // Anything else is the browser's or the page's own rewrite, which the
    // setter must not override, even when the rewrite equals the old text.
    if (!verified && control && !edited && read() === before) {
      const proto = tag === "textarea" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, text);
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
      el.dispatchEvent(new win.Event("change", { bubbles: true }));
      verified = await settle();
    }
    return { status: "ok", verified: verified };
  } catch (e) {
    return { status: "error" };
  }
})()`;
}

/**
 * How long a no-op evaluation may take before fill decides the page is blocked:
 * as long as any CDP command gets. A page busy in one long task answers no
 * command, like a page under a JavaScript dialog, and a fresh CDP session gets
 * no signal that tells them apart. So a page busy past this fails like a
 * dialog, changing nothing, and a retry after its task ends fills it.
 */
const PAGE_ANSWER_TIMEOUT_MS = 10_000;
const FILL_TIMEOUT_MS = 10_000;

async function withTimeoutError<T>(send: () => Promise<T>, timeoutError: () => Error): Promise<T> {
  try {
    return await send();
  } catch (err) {
    if (getFailureSignal(err)?.error_code === FAILURE_CODES.DEBUGGER_CDP_REQUEST_TIMEOUT) {
      throw timeoutError();
    }
    throw err;
  }
}

export async function fillChromium(
  registry: Registry,
  device: DeviceInfo,
  text: string
): Promise<FillResult> {
  const ref = chromiumCdpRef(device);
  // A page under a JavaScript dialog queues every evaluation and runs it when
  // the dialog closes. Connecting touches no field, and a no-op goes first, so
  // a blocked page is sent nothing that edits a field.
  const api = await withTimeoutError(
    () =>
      registry.resolveService<ChromiumCdpApi>(ref.urn, {
        ...ref.options,
        answerTimeoutMs: PAGE_ANSWER_TIMEOUT_MS,
      }),
    () => pageNotAnsweringError("fill_chromium_connect", PAGE_ANSWER_TIMEOUT_MS)
  );
  if (fillDialog(api, text)) return { verified: true };
  await withTimeoutError(
    () => api.cdp.send("Runtime.evaluate", { expression: "0" }, PAGE_ANSWER_TIMEOUT_MS),
    () => pageNotAnsweringError("fill_chromium_page_blocked", PAGE_ANSWER_TIMEOUT_MS)
  );
  const out = (await withTimeoutError(
    () =>
      api.cdp.send(
        "Runtime.evaluate",
        { expression: buildChromiumFillScript(text), awaitPromise: true, returnByValue: true },
        FILL_TIMEOUT_MS
      ),
    () => pageNotFinishedError("fill_chromium_timeout")
  )) as { result?: { value?: PageFillAnswer } };
  const answer = out.result?.value;
  switch (answer?.status) {
    case "ok":
      if (answer.verified === true) {
        return { verified: true };
      }
      throw notVerifiedError("fill_chromium_not_verified");
    case "no_focus":
      throw noFocusedFieldError("fill_chromium_no_focus");
    case "unsupported":
      throw unsupportedFieldError(answer.detail ?? "unsupported field", "fill_chromium_field");
    default:
      // The page threw, or the evaluation itself failed. The exception text is
      // dropped on purpose: it could quote the field.
      throw new FailureError("fill could not run in the page; nothing is known about the field.", {
        error_code: FAILURE_CODES.FILL_NOT_VERIFIED,
        failure_stage: "fill_chromium_script",
        failure_area: "tool_server",
        error_kind: "unknown",
        failure_command: "cdp",
      });
  }
}
