import { randomUUID } from "node:crypto";
import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import type { ChromiumCdpApi } from "../../../blueprints/chromium-cdp";
import type { CDPClient } from "../../../utils/debugger/cdp-client";
import type { DescribeNode, DescribeTreeData } from "../contract";

// `unknown`, not `validation`: these failures come from uncontrolled renderer
// output, not from a schema we own.
const DESCRIBE_FAILURE = {
  error_code: FAILURE_CODES.CHROMIUM_DESCRIBE_FAILED,
  failure_area: "tool_server",
  error_kind: "unknown",
} as const;

/**
 * Caps on the in-page walk. `maxNodes` bounds the payload a runaway SPA would
 * otherwise serialize past CDP's single Runtime.evaluate reply; `maxDepth` only
 * bounds recursion — React DOMs (React Native Web, navigator/provider stacks)
 * routinely nest 25+ levels before leaf text, so a shallower cap silently clips
 * real content. Flow callers keep more of the tree and raise both.
 */
export interface ChromiumWalkLimits {
  maxDepth: number;
  /** The units the elements in the window may take. */
  maxNodes: number;
  /**
   * The units the fill outside the window may bring the total to; at most `maxNodes`.
   * Default: `maxNodes`.
   */
  fillNodes?: number;
  /**
   * The runner read: give each node the runner can address `cover`, the element that a tap
   * at the node's centre reaches when that is an unrelated element. The host names it.
   */
  hitTest?: boolean;
  /**
   * The runner read: the states as the other platforms give them. `checkable` and `checked`
   * for a checkbox, a radio, `aria-checked`, and `aria-pressed` (none when mixed), `selected`
   * for `aria-selected`, and `disabled` for `:disabled` or `aria-disabled`, with
   * `ariaDisabled` when only `aria-disabled` holds (a click still reaches the control). A
   * checkbox or a radio is named by its labels, never by its form value.
   */
  states?: boolean;
  /**
   * The runner read: the root's `scrollPosition` holds the scroll offsets, in CSS pixels, of
   * the page and of each scroller the walk keeps, in page order. A scroller's entry starts
   * with its frame on the screen (`x,y,w,h@left,top`).
   */
  scrollPositions?: boolean;
}

/** What covers a node of the runner read (`hitTest`), as the page sends it. */
export interface ChromiumCover {
  role: string;
  label?: string;
  identifier?: string;
}

const DEFAULT_WALK_LIMITS: ChromiumWalkLimits = { maxDepth: 60, maxNodes: 5000 };

// Interpolated into the in-page script, so it must come out a plain positive
// integer literal: no caller can smuggle in text or a cap-disabling NaN.
function intForScript(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

// In-page script returning a JSON tree shaped like `DescribeNode`, with frames
// normalized to fractions of window.innerWidth/innerHeight — the same contract as
// iOS/Android, so the frame-centre tap math is shared.
//
// The walk does not spend the node budget in page order: on a long page that would go to
// the elements above the window. A selection picks the elements first (every element in
// the window, then the ones nearest to it) and the walk visits only those, in page order.
// See "Window-first selection" below.
export const buildDescribeDomScript = ({
  maxDepth,
  maxNodes,
  fillNodes,
  hitTest,
  states,
  scrollPositions,
}: ChromiumWalkLimits) => `(() => {
  const MAX_DEPTH = ${intForScript(maxDepth, DEFAULT_WALK_LIMITS.maxDepth)};
  const MAX_NODES = ${intForScript(maxNodes, DEFAULT_WALK_LIMITS.maxNodes)};
  // The units the fill outside the window may bring the total to.
  const FILL_NODES = Math.min(MAX_NODES, ${intForScript(fillNodes ?? maxNodes, DEFAULT_WALK_LIMITS.maxNodes)});
  const HIT_TEST = ${hitTest === true};
  const STATES = ${states === true};
  const SCROLL_POSITIONS = ${scrollPositions === true};
  // The scroll offsets of the scrollers the walk keeps, in page order (SCROLL_POSITIONS).
  const scrollOffsets = [];
  // A page that replaced Map gets a linear nodeMap, too slow for a map of every element
  // the selection queues: such a page gets the walk in page order.
  const SELECT = typeof nodeMap().size === "number";
  // Seeds: a grid of hit-test points, GRID_PX screen pixels apart, at most
  // GRID_MAX_POINTS inside the window, plus edge and corner points.
  const GRID_PX = 200;
  const GRID_MAX_POINTS = 28;
  const CORNER_PX = 12;
  // A button floating 16 to 24 pixels from a corner (an action button, a chat launcher,
  // back to top), whose parent can be anywhere.
  const FLOAT_PX = 40;
  // Long lists: a block parent with LAZY_MIN or more children whose LAZY_SAMPLE sampled
  // rects follow block order gets its children in the window by binary search, and the
  // rest read outward by index as the selection needs them.
  const LAZY_MIN = 64;
  const LAZY_SAMPLE = 16;
  // The children with a box outside the window that the search looks past at each end
  // of a long list in the window.
  const LAZY_OUT = 64;
  const BLOCK_DISPLAYS = /^(block|flow-root|list-item|inline-block|table|inline-table|table-row-group|table-header-group|table-footer-group)$/;
  // The selection left out elements outside the window only.
  let cutOutsideWindow = false;
  let nodeBudget = MAX_NODES;
  // The node budget ran out: the walk stops there.
  let truncated = false;
  // An element the walk would emit was past MAX_DEPTH: the walk left it out
  // and went on with its siblings.
  let depthCut = false;
  // Cut points so far: a depth cut, the element where the node budget ran out,
  // and each element the walk skipped after that. A node is marked
  // \`cutInside\` when its text lost something to a cut (see \`walk\`).
  let cutCount = 0;
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (!w || !h) return JSON.stringify({ tree: null, error: "viewport is zero" });

  // A page script's global named after a DOM interface (\`function Node\`, \`var Element =
  // 5\`, a top-level \`class HTMLElement\`) is in scope here, so these shadow it with the
  // builtins, taken from elements the document makes: no page binding replaces document.
  let docProto = Object.getPrototypeOf(document);
  while (!Object.getOwnPropertyDescriptor(docProto, "createElementNS")) {
    docProto = Object.getPrototypeOf(docProto);
  }
  const made = (ns, tag) =>
    Object.getPrototypeOf(docProto.createElementNS.call(document, ns, tag)).constructor;
  const HTMLInputElement = made("http://www.w3.org/1999/xhtml", "input");
  const HTMLTextAreaElement = made("http://www.w3.org/1999/xhtml", "textarea");
  const HTMLImageElement = made("http://www.w3.org/1999/xhtml", "img");
  const SVGSVGElement = made("http://www.w3.org/2000/svg", "svg");
  const HTMLSlotElement = made("http://www.w3.org/1999/xhtml", "slot");
  const HTMLElement = Object.getPrototypeOf(HTMLInputElement);
  const Element = Object.getPrototypeOf(HTMLElement);
  const Node = Object.getPrototypeOf(Element);

  // Native prototype accessors, captured once. HTMLFormElement (and HTMLObject/Embed)
  // is [LegacyOverrideBuiltins]: a control named the same as an inherited member shadows
  // it on the <form>, so el.children returns the control element (not iterable) and
  // el.getAttribute returns an element (not a function) — both throw and abort the whole
  // walk, the exact crash class this walker must avoid. A prototype accessor is never
  // shadowed by a form's named properties, so EVERY inherited member read on a possibly-
  // clobbered element (methods and getters alike) goes through these via .call(el).
  //
  // protoGetter reads the accessor's getter defensively: if the descriptor is ever
  // absent (a page can delete/redefine a DOM prototype member), it falls back to a
  // direct property read so one missing accessor degrades a single node instead of a
  // \`.get\` on \`undefined\` throwing at script top and aborting the entire describe.
  function protoGetter(proto, prop) {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    return d && d.get ? d.get : function () { return this[prop]; };
  }
  const getChildNodes = protoGetter(Node.prototype, "childNodes");
  const getNodeType = protoGetter(Node.prototype, "nodeType");
  const getNodeValue = protoGetter(Node.prototype, "nodeValue");
  const getTextContent = protoGetter(Node.prototype, "textContent");
  const getTagName = protoGetter(Element.prototype, "tagName");
  const getLocalName = protoGetter(Element.prototype, "localName");
  const getNamespaceURI = protoGetter(Element.prototype, "namespaceURI");
  const getChildrenEls = protoGetter(Element.prototype, "children");
  const getShadowRoot = protoGetter(Element.prototype, "shadowRoot");
  const getAssignedSlot = protoGetter(Element.prototype, "assignedSlot");
  const getParentNode = protoGetter(Node.prototype, "parentNode");
  const getPreviousSibling = protoGetter(Node.prototype, "previousSibling");
  const getScrollHeight = protoGetter(Element.prototype, "scrollHeight");
  const getClientHeight = protoGetter(Element.prototype, "clientHeight");
  const getScrollWidth = protoGetter(Element.prototype, "scrollWidth");
  const getScrollLeft = protoGetter(Element.prototype, "scrollLeft");
  const getScrollTop = protoGetter(Element.prototype, "scrollTop");
  const getClientWidth = protoGetter(Element.prototype, "clientWidth");
  const getClientLeft = protoGetter(Element.prototype, "clientLeft");
  const getClientTop = protoGetter(Element.prototype, "clientTop");
  const getOffsetWidth = protoGetter(HTMLElement.prototype, "offsetWidth");
  const getOffsetHeight = protoGetter(HTMLElement.prototype, "offsetHeight");
  const getOffsetLeft = protoGetter(HTMLElement.prototype, "offsetLeft");
  const getOffsetTop = protoGetter(HTMLElement.prototype, "offsetTop");
  const getOffsetParent = protoGetter(HTMLElement.prototype, "offsetParent");
  const getLabels = protoGetter(HTMLInputElement.prototype, "labels");
  const getAttr = Element.prototype.getAttribute;
  const hasAttr = Element.prototype.hasAttribute;
  const getBCR = Element.prototype.getBoundingClientRect;
  const getClientRects = Element.prototype.getClientRects;
  const matchesSel = Element.prototype.matches;
  // Document's named getter is [LegacyOverrideBuiltIns] (like a form's): a
  // <form name="activeElement"> shadows document.activeElement, so both focus
  // reads go through prototype accessors.
  const getOwnerDocument = protoGetter(Node.prototype, "ownerDocument");
  const getActiveElement = protoGetter(docProto, "activeElement");
  const getDocBody = protoGetter(docProto, "body");
  const getScrollingElement = protoGetter(docProto, "scrollingElement");
  const getRootNode = Node.prototype.getRootNode;
  const nodeContains = Node.prototype.contains;
  const docElementsFromPoint = docProto.elementsFromPoint;
  const docGetElementById = docProto.getElementById;
  const slotAssignedNodes = HTMLSlotElement.prototype.assignedNodes;
  // A document's named getter can shadow elementsFromPoint; a shadow root has none.
  function elementsAt(root, x, y) {
    return getNodeType.call(root) === 9
      ? docElementsFromPoint.call(root, x, y)
      : root.elementsFromPoint(x, y);
  }
  // .labels is a per-class accessor (HTMLInputElement/TextArea/Select), so capture each
  // class's own getter; typeof guards cover the test harness's partial mock DOM.
  const inputLabels =
    typeof HTMLInputElement === "undefined" ? null : protoGetter(HTMLInputElement.prototype, "labels");
  const textAreaLabels =
    typeof HTMLTextAreaElement === "undefined" ? null : protoGetter(HTMLTextAreaElement.prototype, "labels");
  const selectLabels =
    typeof HTMLSelectElement === "undefined" ? null : protoGetter(HTMLSelectElement.prototype, "labels");

  function scrollOffset(el) {
    return Math.round(getScrollLeft.call(el)) + "," + Math.round(getScrollTop.call(el));
  }

  function frameKey(f) {
    const r = (n) => Math.round(n * 1000) / 1000;
    return r(f.x) + "," + r(f.y) + "," + r(f.width) + "," + r(f.height);
  }

  function nodeRole(el) {
    const r = getAttr.call(el, "role");
    if (r) return r;
    const t = getTagName.call(el).toLowerCase();
    return t;
  }

  // Text of the <label for=...> / wrapping <label> elements associated with a form control.
  function controlLabelText(el) {
    let get = null;
    if (inputLabels && el instanceof HTMLInputElement) get = inputLabels;
    else if (textAreaLabels && el instanceof HTMLTextAreaElement) get = textAreaLabels;
    else if (selectLabels && el instanceof HTMLSelectElement) get = selectLabels;
    if (!get) return "";
    const labels = get.call(el);
    if (!labels) return "";
    const parts = [];
    for (const l of labels) {
      const txt = labelText(l, el).trim();
      if (txt) parts.push(txt);
    }
    return parts.join(" ");
  }

  // Per document or shadow root, aria-labelledby id -> its target and, once read, its
  // trimmed text for controls that read it alike; null for a missing id.
  const labelTargets = nodeMap();
  const NAME_MAX = 200;

  // A blank aria-labelledby name or aria-label falls through to the next source.
  function accessibleName(el) {
    const labelledBy = getAttr.call(el, "aria-labelledby");
    if (labelledBy) {
      // Its ids name elements in el's own tree. A document's named getter can shadow
      // getElementById; a shadow root has none.
      const root = getRootNode.call(el);
      let targets = labelTargets.get(root);
      if (!targets) labelTargets.set(root, (targets = Object.create(null)));
      const ids = labelledBy.split(/\\s+/);
      const parts = [];
      for (const id of ids) {
        let target = targets[id];
        if (target === undefined) {
          const ref =
            getNodeType.call(root) === 9
              ? docGetElementById.call(root, id)
              : root.getElementById(id);
          target = targets[id] = ref ? { ref, text: null } : null;
        }
        if (!target) continue;
        let text;
        if (readsAsSelf(el, target.ref)) text = labelText(target.ref, el).trim();
        else {
          if (target.text === null) target.text = labelText(target.ref, null).trim();
          text = target.text;
        }
        if (text) parts.push(text);
      }
      const name = parts.join(" ");
      if (name) return name.slice(0, NAME_MAX);
    }
    const aria = (getAttr.call(el, "aria-label") || "").trim();
    if (aria) return aria.slice(0, NAME_MAX);
    const lbl = controlLabelText(el);
    if (lbl) return lbl.slice(0, NAME_MAX);
    if (STATES && isCheckInput(el)) {
      const t = checkInputName(el) || getAttr.call(el, "title");
      return t ? t.slice(0, NAME_MAX) : null;
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.placeholder) return el.placeholder.slice(0, NAME_MAX);
      // Chrome never names a text field by its value; describe does, so a filled one reads.
      // Never fall through to a secret field's value: with no aria label or
      // placeholder (a floating/uncontrolled-label pattern) the typed secret
      // would become the node's label and reach every describe consumer.
      if (el.value && !isSecretField(el)) return el.value.slice(0, NAME_MAX);
    }
    if (el instanceof HTMLImageElement && el.alt) return el.alt.slice(0, NAME_MAX);
    // getAttribute, not el.title: a <form> with a control named "title" clobbers the
    // .title property to return that element (not a string), and .slice() then throws,
    // aborting the whole describe. getAttribute always yields string | null.
    const t = getAttr.call(el, "title");
    if (t) return t.slice(0, NAME_MAX);
    return null;
  }

  // A <br> separates the words around it unless it is display:none (what a
  // display:contents <br> computes to), which leaves them joined on screen.
  // The nodeType check comes first: the Element getters throw on a Comment. An SVG
  // br or a createElementNS "BR" fails the name/namespace check and renders inline.
  function isRenderedBr(node) {
    return (
      getNodeType.call(node) === 1 &&
      getLocalName.call(node) === "br" &&
      getNamespaceURI.call(node) === "http://www.w3.org/1999/xhtml" &&
      window.getComputedStyle(node).display !== "none"
    );
  }

  // Whether an element is a non-atomic inline box, whose words Chromium runs on into its
  // neighbours' and whose overflow and transforms it ignores.
  function isInlineBox(style) {
    return /^(inline|ruby|ruby-text|inline list-item)$/.test(style.display);
  }

  // JS \\s, minus U+FEFF: a zero-width no-break space must not collapse to a visible one.
  const WHITESPACE = /[^\\S\\uFEFF]+/g;

  // An element's text children in the case its style's text-transform lays them out in,
  // and a rendered <br> as a space. Not in a ::first-letter's case: finding the block whose
  // first letter a text holds would cost every text a climb through its ancestors' styles.
  function ownText(el, style) {
    let s = "";
    for (const child of getChildNodes.call(el)) {
      // nodeType/nodeValue via the prototype getters, keeping the "every inherited
      // read goes through a captured getter" invariant whole: a child can be a
      // clobbering <form> whose named control shadows these to a control element.
      // (=== 3 already made a clobbered nodeType safe; this removes the lone
      // directly-read member so no read's safety rests on the comparison semantics.)
      if (getNodeType.call(child) === 3) {
        s += caseText(getNodeValue.call(child), style, () => laidBefore(child));
      } else if (isRenderedBr(child)) s += " ";
    }
    return s.replace(WHITESPACE, " ").trim();
  }

  // Chrome hides for any aria-hidden value but "false" and "undefined", in any ASCII case.
  function isAriaHidden(el) {
    const v = getAttr.call(el, "aria-hidden");
    return !!v && !/^(false|undefined)$/i.test(v);
  }

  // A node's children in the flat tree: an open shadow root's in place of the host's,
  // and a <slot>'s assigned nodes, else its fallback content.
  function flatChildNodes(node) {
    if (getNodeType.call(node) === 1) {
      const shadow = getShadowRoot.call(node);
      if (shadow) return getChildNodes.call(shadow);
      if (isSlot(node)) {
        const assigned = slotAssignedNodes.call(node);
        if (assigned.length) return assigned;
      }
    }
    return getChildNodes.call(node);
  }

  // An element's element children in the flat tree, but a closed root's host gives its
  // light children.
  function flatChildElements(el) {
    const shadow = getShadowRoot.call(el);
    if (shadow) return shadow.children;
    const assigned = isSlot(el) ? slotAssignedNodes.call(el) : [];
    return assigned.length
      ? assigned.filter((n) => getNodeType.call(n) === 1)
      : getChildrenEls.call(el);
  }

  function isSlot(el) {
    return (
      getLocalName.call(el) === "slot" && getNamespaceURI.call(el) === "http://www.w3.org/1999/xhtml"
    );
  }

  // An aria-labelledby target's text (text and CDATA) in the flat tree, read by a subset
  // of Chrome's accessible-name rules. A text field reads as its value, uncased (a
  // secret's as bullets), else its aria-label, title or placeholder. Another element
  // reads as what a <select> shows, a range widget's value (a range input's too) or a
  // listbox's aria-selected options; else as its aria-label, an <img>'s or image input's
  // alt, an SVG element's <title> or a button input's value; else as its ::before, content
  // and ::after, or as its title if those are blank (not an <img> with an alt). A
  // non-inline element, an <img> (but a presentational alt=""), an <svg> with content, an
  // SVG <style> or a <br> parts the words around it, and an SVG <style>'s text never
  // counts. Nor does the text of a <noscript>, or of a <script> or <style> with no box,
  // which parts words only under display:none. A shown target leaves out its display:none,
  // visibility:hidden or collapse, aria-hidden and inert subtrees, and SVG elements SVG
  // never renders (one it does not know, <metadata>, <script>); a hidden one reads them
  // all, and there any <svg> parts words, as does every element under display:none, which
  // has no layout to run inline in. Neither reads what layout skips: a closed <details>
  // past its first <summary>, a rendered <progress> or <meter>'s content, a
  // content-visibility:hidden box's content, a hidden chosen option, or a hidden ::before
  // or ::after (or any in an aria-hidden target). Laid-out text and ::before/::after
  // strings take their text-transform case, and a block container's first letter its
  // ::first-letter's. In its own target, the control being named (self) is no embedded
  // control and reads as selfText says.
  // Iterative: the target's depth has no MAX_DEPTH bound. The walk stops once more than
  // NAME_MAX non-whitespace characters are in, which settles the name accessibleName cuts.
  function labelText(root, self) {
    const rootStyle = window.getComputedStyle(root);
    let shown = rootStyle.visibility === "visible";
    let ariaHidden = false;
    let inert = false;
    // How many display:none elements enclose the walk's position.
    let unrendered = 0;
    for (let n = root; !unrendered && n && getNodeType.call(n) === 1; n = getParentNode.call(n)) {
      if (isInert(n)) inert = true;
      if (window.getComputedStyle(n).display === "none") {
        unrendered = 1;
        shown = false;
      } else if (isAriaHidden(n)) {
        shown = false;
        ariaHidden = true;
      }
    }
    const rootOptions = chosenOptions(root);
    const own = root === self ? selfText(root, true) : shownText(root, !unrendered, rootOptions);
    if (own !== null) return own;
    if (shown && inert) return "";
    let s = "";
    // Characters read into s that trim() keeps; a lower bound, as s only gains them.
    let seen = 0;
    const read = (text) => {
      s += text;
      seen += text.replace(/\\s/g, "").length;
    };
    // The laid-out style whose text-transform cases the text nodes being read, or null.
    let textCase = null;
    // Whether the element whose children are read is an inline box.
    let inInline = false;
    // The last laid-out character, which capitalize's first word depends on. As in Blink,
    // layout reads back through inline flow, and anything else is a space: the start of a
    // box that is not inline flow, a replaced element, and the end of a block-level box
    // in a block container (an anonymous block follows it). null until something is laid
    // out in an inline-flow root, whose first character runs on from what precedes it.
    let laid = isFlow(root, rootStyle) ? null : " ";
    const prevLaid = () => (laid === null ? (laid = laidBefore(root)) : laid);
    const lay = (text) => {
      if (text) laid = lastChar(text);
    };
    // The block containers, outermost first, whose ::first-letter is the next letter laid
    // out, or null. OUTSIDE stands for those of the root's ancestors, found when needed.
    const rootBox = unrendered ? 0 : letterBox(root, rootStyle);
    let letters = unrendered
      ? null
      : isFlow(root, rootStyle)
        ? [OUTSIDE]
        : rootBox === 1
          ? [OUTSIDE, root]
          : rootBox
            ? [root]
            : null;
    // Laid-out text in a style's case, its first letter in its ::first-letter's if it holds
    // the pending one.
    const caseLaid = (text, style) => {
      if (!letters || !/\\S/.test(text)) return caseText(text, style, prevLaid);
      const blocks = letters;
      letters = null;
      let letter = null;
      for (let i = blocks.length - 1; !letter && i >= 0; i--) {
        if (blocks[i] !== OUTSIDE) letter = firstLetterStyle(blocks[i]);
        else for (const block of openLetters(root)) if (!letter) letter = firstLetterStyle(block);
      }
      const m = letter && FIRST_LETTER.exec(text);
      if (!m) return caseText(text, style, prevLaid);
      // Only whitespace is laid out before a first letter.
      const head = caseText(m[0], letter, () => " ");
      return head + caseText(text.slice(m[0].length), style, () => lastChar(head));
    };
    // Takes what an element lays out: its last character, and an end to a pending first
    // letter.
    const layOut = (el) => {
      const end = lastLaid(el, inInline);
      if (end !== null) {
        laid = end;
        letters = null;
      }
    };
    // A ::before or ::after: its name read, and its strings laid out in its case.
    const readPseudo = (pseudo, parentStyle) => {
      if (!pseudo.inline) {
        laid = " ";
        letters = null;
      }
      const strings = caseLaid(pseudo.strings, pseudo.style);
      read(pseudo.alt === null ? strings : pseudo.alt);
      lay(strings);
      if (pseudo.block && !isInlineBox(parentStyle)) laid = " ";
    };
    // Nodes, SPACE where a non-inline element's content ends (BLOCK where a block-level
    // one's ends in a block container), RENDERED where a display:none element's does, and
    // functions that finish an element's text.
    const SPACE = {};
    const BLOCK = {};
    const RENDERED = {};
    const stack = [];
    // A listbox's chosen options, each read only when it is laid out and shown.
    const pushOptions = (options, rendered) => {
      for (let i = options.length - 1; i >= 0; i--) {
        const style = window.getComputedStyle(options[i]);
        if (rendered && style.display !== "none" && style.visibility === "visible") {
          if (!isAriaHidden(options[i])) stack.push(SPACE, options[i]);
        }
      }
    };
    // An element's ::before, shown children and ::after, or its title if those are blank;
    // only the title when empty.
    const pushContent = (el, style, rendered, empty) => {
      const html = getNamespaceURI.call(el) === "http://www.w3.org/1999/xhtml";
      const tag = getLocalName.call(el);
      const title = getAttr.call(el, "title");
      const start = s.length;
      if (title && !(html && tag === "img" && hasAttr.call(el, "alt"))) {
        stack.push(() => {
          if (!s.slice(start).replace(WHITESPACE, "")) {
            s = s.slice(0, start) + " " + title + " ";
          }
        });
      }
      if (
        empty ||
        (rendered && html && /^(progress|meter)$/.test(tag)) ||
        (rendered &&
          style.contentVisibility === "hidden" &&
          !isInlineBox(style) &&
          style.display !== "contents")
      ) {
        return;
      }
      if (rendered && !ariaHidden && html && !REPLACED.test(tag)) {
        const before = pseudoText(el, "::before");
        if (before) readPseudo(before, style);
        const from = s.length;
        // A spaced pseudo-element is parted only from the element's other text, and a
        // block-level one also from what follows the element.
        stack.push(() => {
          const after = pseudoText(el, "::after");
          const filled = !!s.slice(from).replace(WHITESPACE, "");
          if (before && before.spaced && (filled || after)) {
            s = s.slice(0, from) + " " + s.slice(from);
          }
          if (after) {
            if (after.spaced && (filled || before)) s += " ";
            readPseudo(after, style);
          }
          if ((before && before.block) || (after && after.block)) s += " ";
        });
      }
      if (rendered && html && tag === "details" && closedDetails(el)) {
        for (const child of getChildNodes.call(el)) {
          if (
            getNodeType.call(child) === 1 &&
            getLocalName.call(child) === "summary" &&
            getNamespaceURI.call(child) === "http://www.w3.org/1999/xhtml"
          ) {
            stack.push(child);
            break;
          }
        }
      } else {
        const kids = flatChildNodes(el);
        // Layout cases text; display:none content reads as authored.
        const kidsCase = rendered && CASED.test(style.textTransform) ? style : null;
        const kidsInline = style.display === "contents" ? inInline : isInlineBox(style);
        if (kidsCase !== textCase || kidsInline !== inInline) {
          const outerCase = textCase;
          const outerInline = inInline;
          stack.push(() => {
            textCase = outerCase;
            inInline = outerInline;
          });
          textCase = kidsCase;
          inInline = kidsInline;
        }
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    };
    if (rootOptions) pushOptions(rootOptions, !unrendered);
    else pushContent(root, rootStyle, !unrendered, false);
    while (stack.length) {
      const node = stack.pop();
      if (typeof node === "function") {
        node();
        continue;
      }
      // Past the cap only the open elements' functions, which can insert a space, still
      // change the cut name.
      if (seen > NAME_MAX) continue;
      if (node === SPACE || node === BLOCK) {
        s += " ";
        if (node === BLOCK) laid = " ";
        continue;
      }
      if (node === RENDERED) {
        unrendered--;
        continue;
      }
      const type = getNodeType.call(node);
      if (type === 3 || type === 4) {
        const value = getNodeValue.call(node);
        const text = unrendered ? value : caseLaid(value, textCase);
        read(text);
        lay(text);
        continue;
      }
      if (type !== 1) continue;
      const style = window.getComputedStyle(node);
      const ns = getNamespaceURI.call(node);
      const tag = getLocalName.call(node);
      const svg = ns === "http://www.w3.org/2000/svg";
      if (
        shown &&
        (style.display === "none" ||
          (svg &&
            (tag === "metadata" ||
              tag === "script" ||
              Object.prototype.toString.call(node) === "[object SVGElement]")))
      ) {
        continue;
      }
      if (shown && (style.visibility !== "visible" || isAriaHidden(node) || isInert(node))) {
        // Laid out but not read: an in-flow block-level box still parts the words around it.
        if (
          isBlockLevel(style) &&
          style.cssFloat === "none" &&
          !/^(absolute|fixed)$/.test(style.position)
        ) {
          s += " ";
        }
        layOut(node);
        continue;
      }
      if (isRenderedBr(node)) {
        s += " ";
        laid = " ";
        if (!unrendered) letters = null;
        continue;
      }
      const rendered = !unrendered && style.display !== "none";
      const flow = isFlow(node, style);
      const blockEnd = isBlockLevel(style) && !inInline;
      if (!flow) laid = " ";
      if (!flow && rendered) {
        const box = letterBox(node, style);
        if (box === 1 && letters) letters.push(node);
        else letters = box ? [node] : null;
      }
      const options = chosenOptions(node);
      const content = node === self ? selfText(node, false) : shownText(node, rendered, options);
      if (content !== null) {
        read(" " + content + " ");
        if (rendered) layOut(node);
        continue;
      }
      if (options) {
        s += " ";
        stack.push(SPACE);
        pushOptions(options, rendered);
        continue;
      }
      // A shown <svg> holding at most whitespace reads as nothing: SVG drops that text.
      const emptySvg = svg && tag === "svg" && shown && !hasContent(node);
      // A <noscript> has no box while scripts run, nor a <script> or <style> undisplayed.
      const noBox =
        ns === "http://www.w3.org/1999/xhtml" &&
        (tag === "noscript" ||
          (/^(script|style)$/.test(tag) && (style.display === "none" || unrendered)));
      const svgStyle = svg && tag === "style";
      const img =
        ns === "http://www.w3.org/1999/xhtml" &&
        tag === "img" &&
        (getAttr.call(node, "alt") !== "" || !!getAttr.call(node, "title"));
      if (
        (!isInlineBox(style) && !noBox) ||
        img ||
        (svg && tag === "svg" && !emptySvg) ||
        svgStyle ||
        unrendered
      ) {
        s += " ";
        stack.push(rendered && blockEnd ? BLOCK : SPACE);
      }
      if (style.display === "none") {
        unrendered++;
        stack.push(RENDERED);
      }
      if (!noBox && !svgStyle) pushContent(node, style, rendered, emptySvg);
    }
    return s.replace(WHITESPACE, " ");
  }

  // Whether a node has an element child, or a text or CDATA child that is not all whitespace.
  function hasContent(node) {
    for (const child of getChildNodes.call(node)) {
      const type = getNodeType.call(child);
      if (type === 1) return true;
      if ((type === 3 || type === 4) && getNodeValue.call(child).replace(WHITESPACE, "")) {
        return true;
      }
    }
    return false;
  }

  // What an element reads as in place of its content, or null: a text field's value (a
  // secret's as bullets), else its aria-label, title or placeholder; what a <select>
  // shows; a range widget's value; else, unless it is a listbox with chosen options, its
  // alt text or a button input's value.
  function shownText(el, rendered, options) {
    if (isTextField(el)) {
      return fieldText(el) || altText(el) || getAttr.call(el, "title") || el.placeholder;
    }
    const control = controlText(el);
    if (control !== null) return control;
    const range = rangeText(el, rendered);
    if (range !== null) return range;
    if (options) return null;
    const alt = altText(el);
    return alt !== null ? alt : buttonText(el);
  }

  // What the control being named reads as in place of its content, in its own
  // aria-labelledby target, or null: its alt text or a button input's value; for a text
  // field its title or placeholder, else, as the target itself, its value; for a <select>
  // its title, never its options.
  function selfText(el, isTarget) {
    const alt = altText(el);
    if (alt !== null) return alt;
    if (isTextField(el)) {
      return getAttr.call(el, "title") || el.placeholder || (isTarget ? fieldText(el) : "");
    }
    if (isHtml(el, "select")) return getAttr.call(el, "title") || "";
    return buttonText(el);
  }

  // Whether target can read differently for el than for other controls: only when it
  // holds el and el reads otherwise as itself.
  function readsAsSelf(el, target) {
    if (!nodeContains.call(target, el)) return false;
    return selfText(el, target === el) !== shownText(el, true, chosenOptions(el));
  }

  function fieldText(el) {
    return isSecretField(el) ? "\\u2022".repeat(el.value.length) : el.value;
  }

  function buttonText(el) {
    const button = isHtml(el, "input") && /^(button|submit|reset|image)$/.test(el.type);
    return button && el.value ? el.value : null;
  }

  // What a text field (never a password, one-time code or card field) or a single-choice
  // <select> holds now, or null for other elements.
  function formValue(el) {
    if (isTextField(el)) return isSecretField(el) ? "" : el.value;
    if (!isHtml(el, "select") || el.multiple) return null;
    const option = el.selectedOptions[0];
    return option ? option.label : "";
  }

  // A password, one-time code or card field, whose typed value describe never reads out.
  function isSecretField(el) {
    return isPassword(el) || isSecretAutofill(el);
  }

  // An autocomplete token naming a one-time code or a card detail (cc-number, cc-csc, ...).
  function isSecretAutofill(el) {
    const tokens = (getAttr.call(el, "autocomplete") || "").toLowerCase().split(/\\s+/);
    return tokens.some((t) => t === "one-time-code" || t.startsWith("cc-"));
  }

  function isTextField(el) {
    if (getNamespaceURI.call(el) !== "http://www.w3.org/1999/xhtml") return false;
    const tag = getLocalName.call(el);
    return (
      tag === "textarea" ||
      (tag === "input" && /^(text|search|email|url|tel|number|password)$/.test(el.type))
    );
  }

  // What a <select> or <textarea> shows, which its child text is not; null for others.
  function controlText(el) {
    if (getNamespaceURI.call(el) !== "http://www.w3.org/1999/xhtml") return null;
    const tag = getLocalName.call(el);
    if (tag === "textarea") return el.value || el.placeholder;
    if (tag !== "select") return null;
    let chosen = "";
    for (const option of el.selectedOptions) chosen += option.label + " ";
    return chosen;
  }

  // An element's aria-label, or an <img>'s or image input's alt, when it has one that is not
  // blank; else an SVG element's first <title> child's text, which Chrome takes even when
  // blank.
  function altText(el) {
    const ns = getNamespaceURI.call(el);
    const tag = getLocalName.call(el);
    const img =
      ns === "http://www.w3.org/1999/xhtml" &&
      (tag === "img" || (tag === "input" && el.type === "image"));
    const t = getAttr.call(el, "aria-label") || (img && getAttr.call(el, "alt"));
    if (t && t.trim()) return t;
    if (ns !== "http://www.w3.org/2000/svg") return null;
    for (const child of getChildNodes.call(el)) {
      if (
        getNodeType.call(child) === 1 &&
        getLocalName.call(child) === "title" &&
        getNamespaceURI.call(child) === "http://www.w3.org/2000/svg"
      ) {
        return getTextContent.call(child) || null;
      }
    }
    return null;
  }

  function isInert(el) {
    return (
      getNamespaceURI.call(el) === "http://www.w3.org/1999/xhtml" && hasAttr.call(el, "inert")
    );
  }

  // The roles Chrome knows; it passes over any other token. It also passes over an option,
  // listitem or treeitem outside its context, and an unnamed form or region; this takes them.
  const ROLES = Object.create(null);
  for (const role of (
    "alert alertdialog application article banner blockquote button caption cell checkbox " +
    "code columnheader combobox comment complementary contentinfo definition deletion dialog " +
    "directory document emphasis feed figure form generic grid gridcell group heading image " +
    "img insertion link list listbox listitem log main mark marquee math menu menubar " +
    "menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph " +
    "presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar " +
    "search searchbox sectionfooter sectionheader separator slider spinbutton status strong " +
    "subscript suggestion superscript switch tab table tablist tabpanel term textbox time " +
    "timer toolbar tooltip tree treegrid treeitem graphics-document graphics-object " +
    "graphics-symbol " +
    "doc-abstract doc-acknowledgments doc-afterword doc-appendix doc-backlink " +
    "doc-biblioentry doc-bibliography doc-biblioref doc-chapter doc-colophon doc-conclusion " +
    "doc-cover doc-credit doc-credits doc-dedication doc-endnote doc-endnotes doc-epigraph " +
    "doc-epilogue doc-errata doc-example doc-footnote doc-foreword doc-glossary doc-glossref " +
    "doc-index doc-introduction doc-noteref doc-notice doc-pagebreak doc-pagefooter " +
    "doc-pageheader doc-pagelist doc-part doc-preface doc-prologue doc-pullquote doc-qna " +
    "doc-subtitle doc-tip doc-toc"
  ).split(" ")) {
    ROLES[role] = true;
  }

  // The first token of an element's role that Chrome knows, lowercased, else "".
  function ariaRole(el) {
    const role = getAttr.call(el, "role");
    for (const token of role ? role.trim().split(/\\s+/) : []) {
      const r = token.toLowerCase();
      if (ROLES[r] === true) return r;
    }
    return "";
  }

  // A range widget's value as Chrome reads it: its aria-valuetext, else its aria-valuenow
  // held to aria-valuemin and aria-valuemax, to 6 significant digits. A value that does
  // not parse reads as 0, and a missing aria-valuenow as Chrome's default for the role.
  // A rendered <progress> or <meter>, and a range input, is one unless its role is another:
  // a <progress> reads its aria-valuenow unheld, else its value if it has one, and a
  // <meter>'s or range input's min, max and value stand in for the missing attributes (a
  // range input's min and max are 0 and 100 unless they parse). null for other roles, and
  // for a progressbar without a value.
  function rangeText(el, rendered) {
    const tag = getLocalName.call(el);
    const html = getNamespaceURI.call(el) === "http://www.w3.org/1999/xhtml";
    let native = "";
    if (html && rendered && /^(progress|meter)$/.test(tag)) native = tag;
    else if (html && tag === "input" && el.type === "range") native = "range";
    const implicit = native === "progress" ? "progressbar" : native === "range" ? "slider" : native;
    const role = ariaRole(el) || implicit;
    if (!/^(slider|scrollbar|spinbutton|meter|progressbar)$/.test(role)) return null;
    const text = getAttr.call(el, "aria-valuetext");
    if (text !== null) return text;
    const num = (name, missing, invalid = 0) => {
      const v = getAttr.call(el, name);
      if (v === null) return missing;
      return /^[+-]?(\\d+\\.?\\d*|\\.\\d+)(e[+-]?\\d+)?$/i.test(v) ? Number(v) : invalid;
    };
    let v = num("aria-valuenow", null);
    if (native === "progress") {
      if (v === null) {
        if (!hasAttr.call(el, "value")) return null;
        v = el.value;
      }
    } else {
      const lo = native === "range" ? num("min", 0, 0) : 0;
      const own =
        native === "range"
          ? { min: lo, max: Math.max(lo, num("max", 100, 100)), value: el.valueAsNumber }
          : el;
      const spin = role === "spinbutton";
      const min = num("aria-valuemin", native ? own.min : spin ? -Infinity : 0);
      const max = num("aria-valuemax", native ? own.max : spin ? Infinity : 100);
      if (v !== null) v = Math.max(min, Math.min(max, v));
      else if (native) v = own.value;
      else if (role === "progressbar") return null;
      else v = role === "meter" ? min : spin ? 0 : (min + max) / 2;
    }
    const p = v.toPrecision(6);
    return /^[^e]*\\.[^e]*$/.test(p) ? p.replace(/\\.?0+$/, "") : p;
  }

  // A listbox's option children with aria-selected="true", or null when it is not a
  // listbox or has none.
  function chosenOptions(el) {
    if (ariaRole(el) !== "listbox") return null;
    const chosen = [];
    for (const child of flatChildNodes(el)) {
      if (
        getNodeType.call(child) === 1 &&
        ariaRole(child) === "option" &&
        /^true$/i.test(getAttr.call(child, "aria-selected") || "")
      ) {
        chosen.push(child);
      }
    }
    return chosen.length ? chosen : null;
  }

  // Whether a <details> hides its content: closed, unless the page shows its
  // ::details-content or makes it display:contents.
  function closedDetails(el) {
    if (hasAttr.call(el, "open")) return false;
    const content = window.getComputedStyle(el, "::details-content");
    return content.contentVisibility !== "visible" && content.display !== "contents";
  }

  // What a ::before or ::after shows, or null: the strings of its content outside
  // functions (counters, url()), and its alt text after a "/" (else null), which names it
  // in their place. Alt text and a non-inline box's text are spaced (a display:contents
  // or math box is inline); block marks a block-level box; style is the box's own.
  function pseudoText(el, which) {
    const style = window.getComputedStyle(el, which);
    if (style.display === "none" || style.visibility !== "visible") return null;
    const v = style.content;
    let text = "";
    let alt = null;
    let depth = 0;
    for (let i = 0; i < v.length; i++) {
      const c = v[i];
      if (c === "(") depth++;
      else if (c === ")") depth--;
      else if (c === "/" && !depth) alt = "";
      else if (c === '"') {
        let str = "";
        // Computed strings escape only '"', the backslash (code 92) and, in hex, controls.
        for (i++; i < v.length && v[i] !== '"'; i++) {
          if (v.charCodeAt(i) !== 92) {
            str += v[i];
            continue;
          }
          let hex = "";
          while (hex.length < 6 && /[0-9a-f]/i.test(v[i + 1] || "")) hex += v[++i];
          if (!hex) str += v[++i];
          else {
            str += String.fromCodePoint(parseInt(hex, 16));
            if (v[i + 1] === " ") i++;
          }
        }
        if (depth) continue;
        if (alt === null) text += str;
        else alt += str;
      }
    }
    if (!(alt === null ? text : alt)) return null;
    const d = style.display;
    const inline = isInlineBox(style) || /^(contents|math)$/.test(d);
    return {
      strings: text,
      alt,
      inline,
      spaced: alt !== null || !inline,
      block: /^(block|flex|grid|table|flow-root|list-item|-webkit-box)( |$)/.test(d),
      style,
    };
  }

  const REPLACED = /^(img|input|video|audio|canvas|iframe|object|embed|progress|meter)$/;

  // The last character a node lays out, or null if it lays out nothing. A <br>, a replaced
  // element or <svg> (but a broken <img> with an alt), the start of a box and the end of a
  // block-level box in a block container (inline false: the node's parent does not run
  // inline) are a space.
  function lastLaid(start, inline) {
    // Triples: a kind (a node, its ::before or ::after, or the start of a box), the node,
    // and whether the node's or the pseudo-element's parent runs inline.
    const stack = [0, start, inline];
    while (stack.length) {
      const inl = stack.pop();
      const node = stack.pop();
      const kind = stack.pop();
      if (kind === 3) return " ";
      if (kind) {
        const p = pseudoText(node, kind === 1 ? "::before" : "::after");
        const end = p && pseudoEnd(p, inl);
        if (end) return end;
        continue;
      }
      const type = getNodeType.call(node);
      if (type === 3 || type === 4) {
        const text = getNodeValue.call(node);
        if (text) return lastChar(text);
        continue;
      }
      if (type !== 1) continue;
      const style = window.getComputedStyle(node);
      if (style.display === "none") continue;
      const html = getNamespaceURI.call(node) === "http://www.w3.org/1999/xhtml";
      const tag = getLocalName.call(node);
      if (html && tag === "img") {
        const alt = !node.naturalWidth && getAttr.call(node, "alt");
        return alt ? lastChar(alt) : " ";
      }
      if ((html && (tag === "br" || REPLACED.test(tag))) || tag === "svg") return " ";
      const control = controlText(node);
      if (control !== null) return lastChar(control.trimEnd()) || " ";
      const inlineBox = isInlineBox(style);
      if (!inlineBox && style.display !== "contents") {
        if (isBlockLevel(style) && !inl) return " ";
        stack.push(3, null, false);
      }
      const kidsInline = style.display === "contents" ? inl : inlineBox;
      if (html) stack.push(1, node, inlineBox);
      for (const child of flatChildNodes(node)) stack.push(0, child, kidsInline);
      if (html) stack.push(2, node, inlineBox);
    }
    return null;
  }

  // 1 for a block-level block container, whose ::first-letter can be in a block-level
  // child's, 2 for another block container, else 0.
  function letterBox(el, style) {
    const tag = getLocalName.call(el);
    if (getNamespaceURI.call(el) !== "http://www.w3.org/1999/xhtml" || REPLACED.test(tag)) {
      return 0;
    }
    if (/^(block|list-item|flow-root)$/.test(style.display)) return 1;
    return /^(inline-block|table-cell|table-caption)$/.test(style.display) ? 2 : 0;
  }

  // Stands for the root's ancestors in a labelText walk's pending first letters.
  const OUTSIDE = {};

  // An element's ancestors, innermost first, whose first letter is still to come at its
  // start: block containers it starts, up through block-level ones, past nothing laid out
  // but whitespace text.
  function openLetters(el) {
    const blocks = [];
    for (let node = el; ; ) {
      const parent = flatParent(node);
      if (!parent || getNodeType.call(parent) !== 1) return blocks;
      const style = window.getComputedStyle(parent);
      const inline = isInlineBox(style);
      const laidOut = someBefore(parent, node, (kid) => {
        const type = getNodeType.call(kid);
        const blank = (type === 3 || type === 4) && !/\\S/.test(getNodeValue.call(kid));
        return !blank && lastLaid(kid, inline) !== null;
      });
      if (laidOut) return blocks;
      const before =
        getNamespaceURI.call(parent) === "http://www.w3.org/1999/xhtml" &&
        pseudoText(parent, "::before");
      if (before && (/\\S/.test(before.strings) || !before.inline)) return blocks;
      if (!isFlow(parent, style)) {
        const box = letterBox(parent, style);
        if (box) blocks.push(parent);
        if (box !== 1) return blocks;
      }
      node = parent;
    }
  }

  // A block's ::first-letter style when its text-transform differs from the block's, which
  // takes a ::first-letter rule; else null.
  function firstLetterStyle(el) {
    const style = window.getComputedStyle(el, "::first-letter");
    return style.textTransform !== window.getComputedStyle(el).textTransform ? style : null;
  }

  // A text's first letter, with the whitespace and punctuation before it.
  const FIRST_LETTER = /^[\\s\\p{P}]*[^\\s\\p{P}]\\p{M}*/u;

  // The last character a ::before or ::after lays out, as lastLaid finds it, or null.
  function pseudoEnd(pseudo, parentInline) {
    if (pseudo.block && !parentInline) return " ";
    return pseudo.strings ? lastChar(pseudo.strings) : pseudo.inline ? null : " ";
  }

  // The last character laid out before an inline-flow element: in what precedes it in the
  // flat tree, up through the inline flow it runs in.
  function laidBefore(el) {
    for (let node = el; ; ) {
      const parent = flatParent(node);
      if (!parent || getNodeType.call(parent) !== 1) return " ";
      const style = window.getComputedStyle(parent);
      const inline = isInlineBox(style);
      let last = null;
      if (someBefore(parent, node, (kid) => (last = lastLaid(kid, inline)) !== null)) return last;
      const before =
        getNamespaceURI.call(parent) === "http://www.w3.org/1999/xhtml" &&
        pseudoText(parent, "::before");
      const end = before && pseudoEnd(before, inline);
      if (end) return end;
      if (!isFlow(parent, style)) return " ";
      node = parent;
    }
  }

  // Whether test holds for a node before another among a parent's flat children, nearest
  // first. A childNodes list is stepped by previousSibling: indexing a long one once per
  // target is quadratic.
  function someBefore(parent, node, test) {
    const kids = flatChildNodes(parent);
    const light = getParentNode.call(node);
    if (light && getChildNodes.call(light) === kids) {
      for (let kid = getPreviousSibling.call(node); kid; kid = getPreviousSibling.call(kid)) {
        if (test(kid)) return true;
      }
      return false;
    }
    for (let i = Array.prototype.indexOf.call(kids, node) - 1; i >= 0; i--) {
      if (test(kids[i])) return true;
    }
    return false;
  }

  // Whether an element runs in inline flow, which layout reads the previous character back
  // through: display:contents, or an inline box that is not replaced.
  function isFlow(el, style) {
    if (style.display === "contents") return true;
    const tag = getLocalName.call(el);
    const ns = getNamespaceURI.call(el);
    return (
      isInlineBox(style) &&
      !(ns === "http://www.w3.org/1999/xhtml" && REPLACED.test(tag)) &&
      !(ns === "http://www.w3.org/2000/svg" && tag === "svg")
    );
  }

  // A string's last code point.
  function lastChar(text) {
    const pair = text.slice(-2);
    return pair.codePointAt(0) > 0xffff ? pair : text.slice(-1);
  }

  // Whether a box is block-level, not inline-level.
  function isBlockLevel(style) {
    return !/^(inline|ruby|contents|math)/.test(style.display);
  }

  const CASED = /^(uppercase|lowercase|capitalize)/;
  // Text as a style's text-transform cases it under its lang; prev gives the character
  // before it, which decides whether capitalize starts a word there. As in Blink, a lang
  // cases by its first 2 letters when a "-", "_", "@" or the end follows them: tr_TR as
  // Turkish, but tr.UTF-8 and tur as no lang.
  function caseText(text, style, prev) {
    const mode = style && CASED.exec(style.textTransform);
    if (!mode) return text;
    if (mode[1] === "capitalize") return capitalize(text, prev());
    const lang = /^"([a-z]{2})([-_@].*)?"$/i.exec(style.webkitLocale || "");
    if (mode[1] === "uppercase") return lang ? text.toLocaleUpperCase(lang[1]) : text.toUpperCase();
    return lang ? text.toLocaleLowerCase(lang[1]) : text.toLowerCase();
  }

  // Blink's capitalize: each ICU word of prev + text starts in its first code unit's
  // single-character title case. Text is kept as is where Intl.Segmenter is missing or is
  // a page's own that misbehaves.
  let wordSegmenter = null;
  function capitalize(text, prev) {
    try {
      if (!wordSegmenter) wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
      let out = "";
      let at = 0;
      for (const { index } of wordSegmenter.segment(prev + text)) {
        if (index < prev.length) continue;
        const i = index - prev.length;
        out += text.slice(at, i) + titleCase(text[i]);
        at = i + 1;
      }
      return out + text.slice(at);
    } catch {
      return text;
    }
  }

  // A code unit's simple title case, which JS lacks: a DŽ, LJ, NJ or DZ digraph's is its
  // mixed-case form, Georgian Mkhedruli's is itself (not Mtavruli), a Greek letter with
  // ypogegrammeni's is its prosgegrammeni form, and otherwise it is the uppercase when
  // that is one character.
  function titleCase(c) {
    const code = c.charCodeAt(0);
    if (code >= 0x1c4 && code <= 0x1cc) return String.fromCharCode(code + 1 - ((code - 0x1c4) % 3));
    if (code >= 0x1f1 && code <= 0x1f3) return String.fromCharCode(0x1f2);
    if (code >= 0x10d0 && code <= 0x10ff) return c;
    if (code >= 0x1f80 && code <= 0x1faf && code % 16 < 8) return String.fromCharCode(code + 8);
    if (code === 0x1fb3 || code === 0x1fc3 || code === 0x1ff3) return String.fromCharCode(code + 9);
    const upper = c.toUpperCase();
    return upper.length === 1 ? upper : c;
  }

  function isInteractive(el) {
    const tag = getTagName.call(el).toLowerCase();
    if (tag === "a" && el.href) return true;
    if (tag === "button") return true;
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (tag === "summary" || tag === "details") return true;
    if (hasAttr.call(el, "onclick")) return true;
    const role = getAttr.call(el, "role");
    if (role && /^(button|link|tab|menuitem|checkbox|radio|switch|option)$/i.test(role)) return true;
    const tabIndex = getAttr.call(el, "tabindex");
    if (tabIndex !== null && tabIndex !== "-1") return true;
    return false;
  }

  function isDisabled(el) {
    if (STATES) return matches(el, ":disabled") || getAttr.call(el, "aria-disabled") === "true";
    if (hasAttr.call(el, "disabled")) return true;
    if (getAttr.call(el, "aria-disabled") === "true") return true;
    return false;
  }

  function isChecked(el) {
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
      return el.checked;
    }
    const v = getAttr.call(el, "aria-checked");
    if (v === "true") return true;
    return false;
  }

  function isCheckInput(el) {
    return el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio");
  }

  // The on/off state (STATES): true or false, or null for an element with none or a mixed
  // one (an indeterminate checkbox, aria-checked or aria-pressed "mixed").
  function toggleState(el) {
    if (isCheckInput(el)) return el.type === "checkbox" && el.indeterminate ? null : el.checked;
    for (const attr of ["aria-checked", "aria-pressed"]) {
      const v = getAttr.call(el, attr);
      if (v === "true") return true;
      if (v === "false") return false;
      if (v === "mixed") return null;
    }
    return null;
  }

  // A checkbox's or a radio's name from its <label> elements (STATES), as iOS Safari and
  // Android Chrome name it; null with none.
  function checkInputName(el) {
    const parts = [];
    for (const label of getLabels.call(el) || []) {
      const text = labelText(label, readsAsSelf(el, label) ? el : null).trim();
      if (text) parts.push(text);
    }
    return parts.length > 0 ? parts.join(" ").slice(0, NAME_MAX) : null;
  }

  function isPassword(el) {
    return el instanceof HTMLInputElement && el.type === "password";
  }

  function isScrollable(el, style) {
    const oy = style.overflowY;
    const ox = style.overflowX;
    if (oy === "auto" || oy === "scroll" || ox === "auto" || ox === "scroll") {
      if (
        getScrollHeight.call(el) > getClientHeight.call(el) ||
        getScrollWidth.call(el) > getClientWidth.call(el)
      )
        return true;
    }
    return false;
  }

  function normRect(r) {
    const x = Math.max(0, Math.min(1, r.left / w));
    const y = Math.max(0, Math.min(1, r.top / h));
    const right = Math.max(0, Math.min(1, r.right / w));
    const bottom = Math.max(0, Math.min(1, r.bottom / h));
    return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
  }

  // Clip windows carry viewport-px bounds and, for oblique strips, a visible polygon.
  // A null window means only the viewport, which normRect already clamps to.
  function intersect(a, b) {
    if (!a) return b;
    if (!b) return a;
    return {
      left: Math.max(a.left, b.left),
      top: Math.max(a.top, b.top),
      right: Math.min(a.right, b.right),
      bottom: Math.min(a.bottom, b.bottom),
    };
  }

  // Overflow clips a descendant only when the clipper is on its containing-block chain,
  // so an absolute or fixed box takes the clip in force at its containing block. Each
  // entry is the clip a child with that position gets.
  const NO_CLIP = { flow: null, abs: null, fixed: null };
  const NO_AREA = { left: 0, top: 0, right: 0, bottom: 0 };
  // Content a box skips paints nowhere, whatever its position.
  const SKIPPED = { flow: NO_AREA, abs: NO_AREA, fixed: NO_AREA };

  // What the read keeps for each element it looks at: one map to a slot number, and the
  // slot's data in arrays: its DOMRect (read once: the selection, hidden(), boxless() and
  // the frame read it for the same layout), its selection state, the style the selection
  // read (for walk() to reuse), and the values of the slot maps below. Not a map for each
  // kind of data: a map of 5000 elements holds about 115 KB to the end of a read, and all a
  // read holds that long goes to old space, where it brings the next full GC nearer. Plain
  // arrays, not typed ones: V8 counts a typed array's memory outside the heap toward the
  // next full GC too. Set up with the selection; no slots without it.
  const slotOf = SELECT ? nodeMap() : null;
  const slotRect = [];
  const slotSel = [];
  const slotStyle = [];
  function slotFor(el) {
    let s = slotOf.get(el);
    if (s === undefined) {
      s = slotOf.size;
      slotOf.set(el, s);
      slotRect.push(null);
      slotSel.push(0);
      slotStyle.push(null);
    }
    return s;
  }
  function rectOf(el) {
    if (!slotOf) return getBCR.call(el);
    const s = slotFor(el);
    return slotRect[s] || (slotRect[s] = getBCR.call(el));
  }
  // An element-keyed map on the slots: a value array by slot number, no table of its own. A
  // plain map without the selection.
  const UNSET = {};
  function slotMap() {
    if (!slotOf) return nodeMap();
    const vals = [];
    const at = (k) => {
      const s = slotOf.get(k);
      return s !== undefined && s < vals.length ? vals[s] : UNSET;
    };
    return {
      has: (k) => at(k) !== UNSET,
      get: (k) => {
        const v = at(k);
        return v === UNSET ? undefined : v;
      },
      set: (k, v) => {
        const s = slotFor(k);
        while (vals.length <= s) vals.push(UNSET);
        vals[s] = v;
      },
    };
  }

  // An element-keyed map. A page's top-level \`class Map\` shadows only the bare name,
  // but \`var Map = ...\` replaces globalThis.Map (with Immutable.Map, say, whose set
  // returns a copy); unless it keeps object keys in place, a linear list stands in.
  function nodeMap() {
    try {
      const m = new globalThis.Map();
      const k = {};
      m.set(k, 1);
      if (m.has(k) && m.get(k) === 1 && !m.has({})) return m;
    } catch (e) {
      /* not a usable Map */
    }
    const keys = [];
    const vals = [];
    return {
      has: (k) => keys.indexOf(k) >= 0,
      get: (k) => vals[keys.lastIndexOf(k)],
      set: (k, v) => void (keys.push(k), vals.push(v)),
    };
  }

  // A slotted element paints where its <slot> sits in the shadow tree, so it takes the
  // clips in force there; each host's shadow tree is walked before its light children.
  const slotClips = nodeMap();
  // A rendered legend takes its fieldset's own clips, wherever in the DOM it sits.
  const legendClips = nodeMap();
  // Elements hidden() pruned, each with the clips it was walked under.
  const pruned = nodeMap();
  // The clips a slot in a pruned element gives its nodes, found down its path from there
  // as walk() finds them: null where it paints nothing, undefined outside pruned elements.
  // Memoized: a slot's nodes share it.
  const prunedSlots = nodeMap();
  function prunedSlotClips(slot) {
    if (prunedSlots.has(slot)) return prunedSlots.get(slot);
    const path = [];
    let n = slot;
    for (; n && !pruned.has(n); n = getParentNode.call(n)) path.push(n);
    let clips;
    if (n) {
      path.push(n);
      clips = pruned.get(n);
    }
    for (let i = path.length - 1; clips && i >= 0; i--) {
      const style = window.getComputedStyle(path[i]);
      if (style.display === "none" || (style.display !== "contents" && style.opacity === "0")) {
        clips = null;
      } else {
        if (inTopLayer(path[i], style)) clips = NO_CLIP;
        clips = childClips(path[i], style, clips, ownClip(clips, style));
      }
    }
    prunedSlots.set(slot, clips);
    return clips;
  }

  // Each walked element's scrollers, its own last when it scrolls; the elements a
  // scroller cuts are anchored once the whole tree has been walked.
  const chains = slotMap();
  const cuts = [];
  // Each emitted node's unclipped extent and the scrollers measured against it.
  const extents = nodeMap();
  // Each emitted node's cut points: those that came while its walk ran.
  const cutsIn = nodeMap();

  // An element's parent in the flat tree: its slot, else its parent, a shadow root's host.
  function flatParent(n) {
    const p = (getNodeType.call(n) === 1 && getAssignedSlot.call(n)) || getParentNode.call(n);
    return p && getNodeType.call(p) === 11 ? p.host : p;
  }

  // The innermost scroller along an axis on a walked element's chain.
  function chainScroller(el, axis) {
    const chain = chains.get(el) || [];
    for (let i = chain.length - 1; i >= 0; i--) if (chain[i][axis]) return chain[i].el;
    return null;
  }

  // The scroller a wheel at (x, y) scrolls along an axis: the innermost on the
  // painted element's chain, the one Chrome latches to. Null where that is unknown:
  // over a frame, whose own document may take the wheel, or where a scroll container
  // short of that scroller, scrollable or not, keeps the wheel with its
  // overscroll-behavior on the axis. \`stop\` is the element that settled it: that frame
  // or container (\`kept\`), else the walked element whose chain was read.
  function wheelScroller(x, y, axis) {
    let hit = elementsAt(document, x, y)[0];
    for (let sr = hit && getShadowRoot.call(hit); sr; sr = getShadowRoot.call(hit)) {
      const deeper = sr.elementsFromPoint(x, y)[0];
      if (!deeper || deeper === hit) break;
      hit = deeper;
    }
    if (hit && /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(htmlTag(hit))) {
      return { scroller: null, stop: hit, kept: true };
    }
    const overscroll = axis === "sx" ? "overscrollBehaviorX" : "overscrollBehaviorY";
    let scroller;
    let stop = null;
    for (let n = hit; n; n = flatParent(n)) {
      if (scroller === undefined && chains.has(n)) {
        stop = n;
        scroller = chainScroller(n, axis);
        if (!scroller) break;
      }
      if (n === scroller) return { scroller, stop };
      const st = getNodeType.call(n) === 1 && window.getComputedStyle(n);
      const contains = st && (st[overscroll] === "contain" || st[overscroll] === "none");
      const clips = (o) => o !== "visible" && o !== "clip";
      if (contains && (clips(st.overflowX) || clips(st.overflowY))) {
        return { scroller: null, stop: n, kept: true };
      }
    }
    return { scroller: null, stop };
  }

  // Every cut under one cutter probes the same points.
  const probed = Object.create(null);
  function wheelProbe(x, y, axis) {
    const key = axis + x + "," + y;
    return probed[key] || (probed[key] = wheelScroller(x, y, axis));
  }

  // What a wheel at (x, y) that missed the movers landed on: the frame or container
  // keeping it, else the largest box around the point whose content wheels the same
  // scroller, short of a mover or one holding a mover (\`holders\`).
  function wheelBlocker(probe, holders, axis, x, y) {
    const over = (el) => {
      const b = getBCR.call(el);
      return b.left <= x && x <= b.right && b.top <= y && y <= b.bottom ? b : null;
    };
    let n = probe.stop;
    if (!n) return null;
    let box = over(n);
    if (probe.kept) return box;
    const target = chainScroller(n, axis);
    for (let p = flatParent(n); p && getNodeType.call(p) === 1; p = flatParent(p)) {
      if (holders.includes(p)) break;
      if (!chains.has(p) || chainScroller(p, axis) !== target) break;
      box = over(p) || box;
    }
    return box;
  }

  // Region q less rect b: the bands of q above, below, left and right of b.
  function outside(q, b) {
    const top = Math.max(q.top, b.top);
    const bottom = Math.min(q.bottom, b.bottom);
    return [
      { left: q.left, top: q.top, right: q.right, bottom: Math.min(q.bottom, b.top) },
      { left: q.left, top: Math.max(q.top, b.bottom), right: q.right, bottom: q.bottom },
      { left: q.left, top, right: Math.min(q.right, b.left), bottom },
      { left: Math.max(q.left, b.right), top, right: q.right, bottom },
    ].filter((v) => v.right - v.left >= 1 && v.bottom - v.top >= 1);
  }

  // A point where a wheel scrolls the element (visible part r) against a scroller
  // cutting it along the axis: one on its chain from the outermost cutter in, of
  // scrollers \`scs\`. Elsewhere the wheel may move an overlay's scroller, the element's
  // own, or one holding the cutter. The shown part of the innermost cutter's window is
  // tried first, its points farthest along the axis first: content scrolling under the
  // point mid-wheel takes the rest of it. A 3x3 grid of each window is tried, then,
  // for a few rounds, the parts of it left beside the boxes its missed points landed
  // on, so a strip too thin for the grid is still found. With no such point on screen,
  // the centre of the cut window \`win\` across the element.
  function wheelAnchor(r, scs, cutters, win, axis) {
    const movers = scs.slice(scs.indexOf(cutters[0])).filter((s) => s[axis]);
    const away = ([x, y]) =>
      axis === "sx" ? Math.max(r.left - x, x - r.right) : Math.max(r.top - y, y - r.bottom);
    const holders = [];
    for (const m of movers) for (let n = m.el; n; n = flatParent(n)) holders.push(n);
    // elementsFromPoint hits what meets the 1px box right of and below a point, a wheel
    // the box that holds it once edges snap to pixels: a point keeps that 1px box in q
    // where it can, and half a pixel past q's start.
    const span = (lo, hi, f) => Math.max(Math.min(lo + (hi - lo) * f, hi - 1), lo + 0.5);
    const at = (q, f, g) => [span(q.left, q.right, f), span(q.top, q.bottom, g)];
    // Probes past the grids, each an elementsFromPoint and a walk up its path.
    let spare = 24;
    for (let i = cutters.length - 1; i >= 0; i--) {
      let regions = [intersect(cutters[i].shown, { left: 0, top: 0, right: w, bottom: h })];
      for (let round = 0; round < 4 && regions.length; round++) {
        const points = [];
        for (const q of regions) {
          for (const f of [0.1, 0.5, 0.9]) {
            if (round) points.push([axis === "sx" ? at(q, f, 0.5) : at(q, 0.5, f), q]);
            else for (const g of [0.1, 0.5, 0.9]) points.push([at(q, f, g), q]);
          }
        }
        points.sort((a, b) => away(b[0]) - away(a[0]));
        const boxes = [];
        const blocked = [];
        for (const [[x, y], q] of points) {
          if (round && spare-- <= 0) break;
          const probe = wheelProbe(x, y, axis);
          if (movers.some((m) => m.el === probe.scroller)) return { x: x / w, y: y / h };
          const box = wheelBlocker(probe, holders, axis, x, y);
          if (box) {
            boxes.push(box);
            blocked.push(q);
          }
        }
        // Bounded: each box can split every part in four.
        regions = regions
          .filter((q) => blocked.includes(q))
          .flatMap((q) =>
            boxes.reduce((parts, b) => parts.flatMap((v) => outside(v, b)).slice(0, 8), [q])
          )
          .slice(0, 8);
      }
    }
    const [x, y] = [(r.left + r.right) / 2, (r.top + r.bottom) / 2];
    if (movers.some((m) => m.el === wheelProbe(x, y, axis).scroller)) {
      return { x: x / w, y: y / h };
    }
    return axis === "sx"
      ? { x: (win.left + win.right) / 2 / w, y: (r.top + r.bottom) / 2 / h }
      : { x: (r.left + r.right) / 2 / w, y: (win.top + win.bottom) / 2 / h };
  }

  // An XHTML document keeps tagName lowercase.
  function htmlTag(el) {
    return getTagName.call(el).toUpperCase();
  }

  // False for a pseudo-class this Chromium lacks.
  function matches(el, sel) {
    try {
      return matchesSel.call(el, sel);
    } catch (e) {
      return false;
    }
  }

  // A top-layer box (modal dialog, open popover, fullscreen element) escapes every clip.
  function inTopLayer(el, style) {
    if (style.position !== "fixed" && style.position !== "absolute") return false;
    return [":modal", ":popover-open", ":fullscreen"].some((sel) => matches(el, sel));
  }

  // An open customizable select draws every child but a leading <button> in its
  // top-layer ::picker(select).
  function inPicker(el, child, i) {
    if (htmlTag(el) !== "SELECT" || !matches(el, ":open")) return false;
    return i > 0 || htmlTag(child) !== "BUTTON";
  }

  // A display: contents element has no box to position: its own text is in flow.
  function ownClip(clips, style) {
    if (style.display === "contents") return clips.flow;
    if (style.position === "absolute") return clips.abs;
    if (style.position === "fixed") return clips.fixed;
    return clips.flow;
  }

  function isSet(v) {
    return Boolean(v) && v !== "none";
  }

  // content-visibility: auto or hidden applies paint containment that computed contain omits.
  function paintContained(style) {
    return (
      /paint|strict|content/.test(style.contain || "") ||
      /auto|hidden/.test(style.contentVisibility || "")
    );
  }

  // Whether an element is the containing block of fixed descendants. Chromium ignores
  // transforms on inline boxes, and containment wherever it ignores overflow.
  function containsFixed(el, style) {
    // Computed will-change keeps the author's case and -webkit- aliases.
    const hints = (style.willChange || "")
      .split(",")
      .map((t) => t.trim().toLowerCase().replace(/^-webkit-/, ""));
    const hinted = (...props) => props.some((p) => hints.includes(p));
    if (isSet(style.filter) || isSet(style.backdropFilter) || hinted("filter", "backdrop-filter")) {
      return true;
    }
    if (isInlineBox(style)) return false;
    if (
      isSet(style.transform) ||
      isSet(style.translate) ||
      isSet(style.rotate) ||
      isSet(style.scale) ||
      isSet(style.perspective) ||
      style.transformStyle === "preserve-3d" ||
      hinted("transform", "translate", "rotate", "scale", "perspective", "transform-style")
    ) {
      return true;
    }
    return (
      overflowApplies(el, style) &&
      (/layout/.test(style.contain || "") || paintContained(style) || hinted("contain"))
    );
  }

  // A computed transform's 2D part as [a, b, c, d, e, f], or null for none.
  function matrix2d(v) {
    const m = /^matrix(3d)?\\(([^)]*)\\)$/.exec(v || "");
    if (!m) return null;
    const n = m[2].split(",").map(parseFloat);
    return m[1] ? [n[0], n[1], n[4], n[5], n[12], n[13]] : n;
  }

  function multiply(p, q) {
    return [
      p[0] * q[0] + p[2] * q[1],
      p[1] * q[0] + p[3] * q[1],
      p[0] * q[2] + p[2] * q[3],
      p[1] * q[2] + p[3] * q[3],
      p[0] * q[4] + p[2] * q[5] + p[4],
      p[1] * q[4] + p[3] * q[5] + p[5],
    ];
  }

  // The 2D matrix of translate, rotate, scale and transform, applied in that order.
  function transformMatrix(style) {
    let t = [1, 0, 0, 1, 0, 0];
    if (isSet(style.translate)) {
      const [tx = 0, ty = 0] = style.translate.split(" ").map((v) => parseFloat(v) || 0);
      t = multiply(t, [1, 0, 0, 1, tx, ty]);
    }
    // Only a rotation about z is 2D: "45deg" or "z 45deg".
    const rot = /^(?:z )?(-?[\\d.]+)deg$/.exec(style.rotate || "");
    if (rot) {
      const a = (parseFloat(rot[1]) * Math.PI) / 180;
      t = multiply(t, [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]);
    }
    if (isSet(style.scale)) {
      const [sx = 1, sy = sx] = style.scale.split(" ").map(parseFloat);
      t = multiply(t, [sx, 0, 0, sy, 0, 0]);
    }
    const m = matrix2d(style.transform);
    return m ? multiply(t, m) : t;
  }

  // A nested <svg>'s rect bounds its content, not its viewport: its x/y/width/height in
  // the parent's user space, moved by its own transforms about its transform-origin.
  function nestedSvgViewport(el, style) {
    if (!(el instanceof SVGSVGElement) || !el.ownerSVGElement) return null;
    const parent = el.parentNode;
    const m = parent.getScreenCTM && parent.getScreenCTM();
    if (!m) return null;
    const x = el.x.animVal.value;
    const y = el.y.animVal.value;
    const w = el.width.animVal.value;
    const h = el.height.animVal.value;
    const t = transformMatrix(style);
    const [ox = 0, oy = 0] = (style.transformOrigin || "").split(" ").map((v) => parseFloat(v) || 0);
    const xs = [];
    const ys = [];
    for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
      const qx = t[0] * (px - ox) + t[2] * (py - oy) + t[4] + ox;
      const qy = t[1] * (px - ox) + t[3] * (py - oy) + t[5] + oy;
      xs.push(m.a * qx + m.c * qy + m.e);
      ys.push(m.b * qx + m.d * qy + m.f);
    }
    return {
      left: Math.min(...xs),
      top: Math.min(...ys),
      right: Math.max(...xs),
      bottom: Math.max(...ys),
    };
  }

  const IDENTITY = [1, 0, 0, 1, 0, 0];

  // The 2D linear part of the transforms an element renders under, its own included: style
  // is its own, and base its flat parent's when the caller has it. An HTML inline box
  // ignores its own, a top-layer box its ancestors'. Memoized, and climbed without
  // recursion: display: contents chains can nest thousands deep.
  const linears = slotMap();
  function linearTransform(el, style, base) {
    if (linears.has(el)) return linears.get(el);
    const chain = [el];
    let t = base;
    let n = base ? null : flatParent(el);
    while (!t) {
      if (!n || getNodeType.call(n) !== 1) t = IDENTITY;
      else if (linears.has(n)) t = linears.get(n);
      else {
        chain.push(n);
        n = flatParent(n);
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i];
      const st = n === el ? style : window.getComputedStyle(n);
      if (t !== IDENTITY && inTopLayer(n, st)) t = IDENTITY;
      if (
        (isSet(st.transform) || isSet(st.rotate) || isSet(st.scale)) &&
        st.display !== "contents" &&
        !(n instanceof HTMLElement && isInlineBox(st))
      ) {
        t = multiply(t, transformMatrix(st));
      }
      linears.set(n, t);
    }
    return t;
  }

  // The map from layout px, measured from el's w x h border box's top-left, to viewport
  // px: el's linear transform, sized and placed to fill its rendered rect r.
  function boxMap(el, style, r, w, h) {
    // A quarter turn's computed cosine (about 6e-17) would carry an infinite edge across.
    const [a, b, c, d] = linearTransform(el, style).map((v) => (Math.abs(v) < 1e-9 ? 0 : v));
    const spanX = Math.abs(a) * w + Math.abs(c) * h;
    const spanY = Math.abs(b) * w + Math.abs(d) * h;
    const kx = spanX > 0 ? r.width / spanX : 1;
    const ky = spanY > 0 ? r.height / spanY : 1;
    const m = [a * kx, b * ky, c * kx, d * ky];
    return m.concat([
      r.left - Math.min(0, m[0] * w) - Math.min(0, m[2] * h),
      r.top - Math.min(0, m[1] * w) - Math.min(0, m[3] * h),
    ]);
  }

  // The viewport bounds of a layout rect under boxMap's m. An infinite edge stays
  // infinite on whichever axis it maps to.
  function mapRect(m, rect) {
    const term = (k, v) => (k ? k * v : 0);
    const xs = [];
    const ys = [];
    for (const x of [rect.left, rect.right]) {
      for (const y of [rect.top, rect.bottom]) {
        xs.push(term(m[0], x) + term(m[2], y) + m[4]);
        ys.push(term(m[1], x) + term(m[3], y) + m[5]);
      }
    }
    return {
      left: Math.min(...xs),
      top: Math.min(...ys),
      right: Math.max(...xs),
      bottom: Math.max(...ys),
    };
  }

  // Clip a convex polygon against one edge. The signed distance is positive inside.
  function clipEdge(points, distance) {
    const kept = [];
    let prev = points[points.length - 1];
    if (!prev) return kept;
    let from = distance(prev);
    for (const next of points) {
      const to = distance(next);
      if ((from < 0) !== (to < 0)) {
        const t = from / (from - to);
        kept.push([prev[0] + t * (next[0] - prev[0]), prev[1] + t * (next[1] - prev[1])]);
      }
      if (to >= 0) kept.push(next);
      prev = next;
      from = to;
    }
    return kept;
  }

  // An oblique strip has an infinite bounding rect on both viewport axes. Keep the
  // visible polygon through nested clips and take its bounds only for the reported frame.
  function clipBox(clip, m, box) {
    const [a, b, c, d, tx, ty] = m;
    const obliqueStrip = (box.top === -Infinity && c && d) || (box.left === -Infinity && a && b);
    const polygon = clip && clip.polygon;
    if (!obliqueStrip && !polygon) return intersect(clip, mapRect(m, box));

    const det = a * d - b * c;
    if (!det) return { ...NO_AREA };
    const view = intersect(clip, { left: 0, top: 0, right: w, bottom: h });
    if (view.right <= view.left || view.bottom <= view.top) return { ...NO_AREA };
    let points = polygon || [
      [view.left, view.top],
      [view.right, view.top],
      [view.right, view.bottom],
      [view.left, view.bottom],
    ];
    // Invert the box map to compare viewport points with each finite layout edge.
    const localX = ([x, y]) => (d * (x - tx) - c * (y - ty)) / det;
    const localY = ([x, y]) => (a * (y - ty) - b * (x - tx)) / det;
    if (Number.isFinite(box.left)) points = clipEdge(points, (p) => localX(p) - box.left);
    if (Number.isFinite(box.right)) points = clipEdge(points, (p) => box.right - localX(p));
    if (Number.isFinite(box.top)) points = clipEdge(points, (p) => localY(p) - box.top);
    if (Number.isFinite(box.bottom)) points = clipEdge(points, (p) => box.bottom - localY(p));
    if (points.length < 3) return { ...NO_AREA };
    // A box touching only a slanted edge spans both viewport axes but paints no area.
    const [x0, y0] = points[0];
    let twiceArea = 0;
    for (let i = 2; i < points.length; i++) {
      const [x1, y1] = points[i - 1];
      const [x2, y2] = points[i];
      twiceArea += (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    }
    if (Math.abs(twiceArea) < 1e-9) return { ...NO_AREA };
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    return {
      left: Math.min(...xs),
      top: Math.min(...ys),
      right: Math.max(...xs),
      bottom: Math.max(...ys),
      polygon: points,
    };
  }

  function visibleBox(el, style, r, clip) {
    if (!clip || !clip.polygon) return intersect(r, clip);
    if (el instanceof HTMLElement) {
      const width = getOffsetWidth.call(el);
      const height = getOffsetHeight.call(el);
      if (width && height) {
        return clipBox(clip, boxMap(el, style, r, width, height), {
          left: 0, top: 0, right: width, bottom: height,
        });
      }
    }
    return clipBox(clip, IDENTITY, r);
  }

  // Padding box, scrollbars excluded, in layout px from the border box's top-left, and
  // boxMap's m from those to viewport px. A non-HTML clipper has no offset* to measure by:
  // an outer <svg> clips at its content box, a <foreignObject> at its rect. That rect, a
  // nested <svg>'s viewport and a quirks-mode body's box come in viewport px, with the
  // identity.
  function paddingBox(el, style) {
    const vp = nestedSvgViewport(el, style);
    if (vp) return { ...vp, m: IDENTITY };
    const r = getBCR.call(el);
    // A quirks-mode body reports the viewport's client size, so its own borders measure it.
    if (htmlTag(el) === "BODY" && getOwnerDocument.call(el).compatMode === "BackCompat") {
      const border = (side) => parseFloat(style["border" + side + "Width"]) || 0;
      return {
        left: r.left + border("Left"),
        top: r.top + border("Top"),
        right: r.right - border("Right"),
        bottom: r.bottom - border("Bottom"),
        m: IDENTITY,
      };
    }
    if (!(el instanceof HTMLElement)) {
      if (!(el instanceof SVGSVGElement)) {
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, m: IDENTITY };
      }
      const px = (prop) => parseFloat(style[prop]) || 0;
      const inset = (side) => px("border" + side + "Width") + px("padding" + side);
      const borderBox = style.boxSizing === "border-box";
      const lw = px("width") + (borderBox ? 0 : inset("Left") + inset("Right"));
      const lh = px("height") + (borderBox ? 0 : inset("Top") + inset("Bottom"));
      return {
        left: inset("Left"),
        top: inset("Top"),
        right: lw - inset("Right"),
        bottom: lh - inset("Bottom"),
        m: boxMap(el, style, r, lw, lh),
      };
    }
    const left = getClientLeft.call(el);
    const top = getClientTop.call(el);
    return {
      left,
      top,
      right: left + getClientWidth.call(el),
      bottom: top + getClientHeight.call(el),
      m: boxMap(el, style, r, getOffsetWidth.call(el), getOffsetHeight.call(el)),
    };
  }

  // How far, in layout px, overflow-clip-margin moves a clip edge out of the clip box (the
  // padding box, or an outer <svg>'s content box). It applies only where the axis clips by
  // overflow: clip or by paint containment, and to overflow: clip only when both axes do.
  function clipMargin(el, style, overflow, side) {
    if (overflow !== "clip" && overflow !== "visible") return 0;
    if (!paintContained(style) && (style.overflowX !== "clip" || style.overflowY !== "clip")) {
      return 0;
    }
    const v = style.overflowClipMargin || "";
    const len = parseFloat(v.replace(/^[a-z-]+/, "")) || 0;
    const padding = parseFloat(style["padding" + side]) || 0;
    let box = el instanceof SVGSVGElement ? padding : 0;
    if (v.startsWith("content-box")) box -= padding;
    if (v.startsWith("border-box")) box += parseFloat(style["border" + side + "Width"]) || 0;
    return box + len;
  }

  // The root's overflow clips the viewport, not its box, and so does the body's unless
  // the root's is set or either has containment; the viewport is left to the clamp.
  // Chromium ignores overflow on inline HTML boxes and on table rows, row groups and
  // columns.
  function overflowApplies(el, style) {
    const tag = htmlTag(el);
    if (tag === "HTML") return false;
    if (tag === "BODY") {
      const doc = getOwnerDocument.call(el);
      const rootStyle = doc && doc.documentElement && window.getComputedStyle(doc.documentElement);
      if (!rootStyle) return false;
      const contained = (st) => isSet(st.contain) || paintContained(st);
      const rootClips = rootStyle.overflowX !== "visible" || rootStyle.overflowY !== "visible";
      if (!rootClips && !contained(rootStyle) && !contained(style)) return false;
    }
    if (el.namespaceURI === "http://www.w3.org/2000/svg") return true;
    return !isInlineBox(style) && !/^table-(row|column|header|footer)/.test(style.display);
  }

  // Whether content-visibility: hidden skips an element's content.
  function skipsContent(el, style) {
    return (
      style.display !== "contents" &&
      style.contentVisibility === "hidden" &&
      overflowApplies(el, style)
    );
  }

  function childClips(el, style, clips, clip, legend) {
    if (style.display === "contents") return clips;
    if (skipsContent(el, style)) return clipsWithin(el, style, clips, NO_AREA);
    let inner = clip;
    if (overflowApplies(el, style)) {
      const paint = paintContained(style);
      const cx = paint || style.overflowX !== "visible";
      const cy = paint || style.overflowY !== "visible";
      if (cx || cy) {
        const p = paddingBox(el, style);
        if (legend) belowLegend(el, p, style, legend);
        const ox = style.overflowX;
        const oy = style.overflowY;
        const box = {
          left: cx ? p.left - clipMargin(el, style, ox, "Left") : -Infinity,
          top: cy ? p.top - clipMargin(el, style, oy, "Top") : -Infinity,
          right: cx ? p.right + clipMargin(el, style, ox, "Right") : Infinity,
          bottom: cy ? p.bottom + clipMargin(el, style, oy, "Bottom") : Infinity,
        };
        inner = clipBox(clip, p.m, box);
        // inner.scrollers lists, outermost first, the clippers on the chain that a user
        // can scroll content past, with the axes they scroll along and the part of their
        // window the clips above leave showing.
        const sx =
          (ox === "auto" || ox === "scroll") && getScrollWidth.call(el) > getClientWidth.call(el);
        const sy =
          (oy === "auto" || oy === "scroll") &&
          getScrollHeight.call(el) > getClientHeight.call(el);
        const scrollers = clip && clip.scrollers;
        inner.scrollers =
          sx || sy
            ? (scrollers || []).concat([{ el, sx, sy, win: mapRect(p.m, box), shown: inner }])
            : scrollers;
      }
    }
    return clipsWithin(el, style, clips, inner);
  }

  // The clips children get when \`el\` clips its content to \`inner\`.
  function clipsWithin(el, style, clips, inner) {
    const fixedBlock = containsFixed(el, style) || getTagName.call(el) === "foreignObject";
    return {
      flow: inner,
      abs: fixedBlock || style.position !== "static" ? inner : clips.abs,
      fixed: fixedBlock ? inner : clips.fixed,
    };
  }

  // A fieldset's rendered legend, which its overflow never clips: the first <legend>
  // among its flat-tree children, seen through display:contents boxes (slots included),
  // that generates a box and is neither floated nor out of flow. A display:contents
  // fieldset has none; the fieldset around it takes the legend. Under a box that may host
  // a closed root, which can slot it anywhere in its shadow tree, a legend counts only
  // where layout put it. A stack, not recursion: those boxes can nest thousands deep.
  function renderedLegend(el, style) {
    if (!isHtml(el, "fieldset") || style.display === "contents") return null;
    const stack = [];
    const push = (kids, unsure) => {
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], unsure]);
    };
    push(flatChildElements(el), false);
    while (stack.length) {
      const [kid, unsure] = stack.pop();
      const ks = window.getComputedStyle(kid);
      if (ks.display === "contents") {
        push(flatChildElements(kid), unsure || (!getShadowRoot.call(kid) && canHostShadow(kid)));
      } else if (
        isHtml(kid, "legend") &&
        ks.display !== "none" &&
        ks.cssFloat === "none" &&
        ks.position !== "absolute" &&
        ks.position !== "fixed" &&
        (!unsure || laidOutAsLegend(el, style, kid, ks))
      ) {
        return kid;
      }
    }
    return null;
  }

  // Whether layout put legend where a fieldset's rendered legend goes: over its
  // block-start border, short of the padding its flow content starts past. Offsets,
  // unlike rects, ignore transforms and scrolling.
  function laidOutAsLegend(el, style, legend, ls) {
    const px = (st, prop) => parseFloat(st[prop]) || 0;
    const op = getOffsetParent.call(legend);
    // The fieldset's padding edges in the legend's offset coordinates.
    let left = 0;
    let top = 0;
    if (op !== el) {
      if (!op || op !== getOffsetParent.call(el)) return false;
      left = getOffsetLeft.call(el) + px(style, "borderLeftWidth");
      top = getOffsetTop.call(el) + px(style, "borderTopWidth");
    }
    const right =
      left + getOffsetWidth.call(el) - px(style, "borderLeftWidth") - px(style, "borderRightWidth");
    const rel = ls.position === "relative";
    const x = getOffsetLeft.call(legend) - (rel ? px(ls, "left") : 0);
    const y = getOffsetTop.call(legend) - (rel ? px(ls, "top") : 0);
    const wm = style.writingMode;
    // How far past the block-start padding edge the legend's border box starts.
    const [into, pad] =
      wm === "horizontal-tb"
        ? [y - top, px(style, "paddingTop")]
        : wm.endsWith("rl")
          ? [right - x - getOffsetWidth.call(legend), px(style, "paddingRight")]
          : [x - left, px(style, "paddingLeft")];
    return into < pad;
  }

  // A fieldset's overflow (but not its paint containment) clips its content no nearer
  // its block-start side than where its rendered legend's margin box ends, as laid out: the
  // legend's border box at the fieldset's block-start edge, centred on a thicker border. A
  // relative or sticky offset or a transform moves only where the legend paints.
  function belowLegend(el, p, style, legend) {
    const ls = window.getComputedStyle(legend);
    const px = (st, prop) => parseFloat(st[prop]) || 0;
    // How far past the border-box edge the legend's margin box ends, unscaled.
    const end = (border, size, margin) =>
      Math.max(0, (px(style, border) - size) / 2) + size + px(ls, margin);
    const wm = style.writingMode;
    if (wm === "horizontal-tb") {
      if (style.overflowY === "visible") return;
      const h = getOffsetHeight.call(legend);
      p.top = Math.max(p.top, end("borderTopWidth", h, "marginBottom"));
    } else if (style.overflowX !== "visible") {
      const w = getOffsetWidth.call(legend);
      if (wm.endsWith("rl")) {
        p.right = Math.min(
          p.right,
          getOffsetWidth.call(el) - end("borderRightWidth", w, "marginLeft")
        );
      } else {
        p.left = Math.max(p.left, end("borderLeftWidth", w, "marginRight"));
      }
    }
  }

  // Painted extent of an element's own inline TEXT. A box-less element (display:contents,
  // or a zero-width box whose text overflows) has a 0x0 border box yet its text still
  // paints; a Range over its own text measures that. Measure ONLY the element's direct
  // text-node children — NOT selectNodeContents(el) over the whole subtree, which also
  // spans the still-laid-out boxes of visibility:hidden / opacity:0 element descendants
  // (they keep a layout box but paint nothing), oversizing the frame and mis-placing the
  // tap point. Null when an ancestor transform (e.g. scale(0)) or display:none
  // collapses the paint. walk() consults this only when the element has its own text.
  function contentBox(el) {
    try {
      let box = null;
      for (const child of getChildNodes.call(el)) {
        // nodeType via the prototype getter (clobber-safe, like ownText); own text only.
        if (getNodeType.call(child) !== 3) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        const r = range.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (!box) {
          box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        } else {
          if (r.left < box.left) box.left = r.left;
          if (r.top < box.top) box.top = r.top;
          if (r.right > box.right) box.right = r.right;
          if (r.bottom > box.bottom) box.bottom = r.bottom;
        }
      }
      if (!box || box.right <= box.left || box.bottom <= box.top) return null;
      return box;
    } catch (e) {
      return null;
    }
  }

  function overflowClips(style) {
    return style.overflowX !== "visible" || style.overflowY !== "visible";
  }

  // An element has no box of its own when it is display:contents (renders children
  // but generates no box) or its border box is zero-area. We give such elements a
  // frame spanning their children rather than their own 0x0 rect.
  function boxless(el, style) {
    if (style.display === "contents") return true;
    const r = rectOf(el);
    return r.width <= 0 || r.height <= 0;
  }

  function hidden(el, style) {
    if (style.display === "none") return true;
    // display:contents has no box, so box-only properties don't apply — it lays
    // its children out normally. Never prune it for opacity:0 (opacity affects a
    // box, of which there is none, so descendants still paint) or for its 0x0
    // rect; walk() descends and promotes the visible content.
    if (style.display === "contents") return false;
    if (style.opacity === "0") return true;
    // visibility:hidden or collapse is deliberately NOT hard-pruned here: visibility
    // inherits but a descendant can override it back to visible, so cutting the subtree
    // would drop painted content. walk() descends and suppresses only this element's own
    // paint (see \`invisibleSelf\`), pruning it only if no visible descendant survives.
    const r = rectOf(el);
    if (r.width > 0 && r.height > 0) return false;
    // Zero-area box: prune it only when it clips its overflow (a collapsed
    // overflow:hidden container hides its in-flow content). With the default
    // overflow:visible, or overflow Chromium ignores, abs-positioned / overflowing /
    // floated descendants still paint, so walk() must descend and promote them
    // instead of cutting the subtree.
    return overflowApplies(el, style) && overflowClips(style);
  }

  // Whether the page hit-tests el or its content outside \`clip\`, where the clip would
  // cut it: content slotted into a closed shadow root paints where its unseen slot sits,
  // which may escape its host's clips. Chrome hit-tests clipped content across its
  // clippers' borders too, so a point must lie outside their border boxes; and integer
  // client sizes put a clip edge up to a pixel inside the true one, so more than a pixel
  // outside.
  function paintsOutside(el, clip) {
    const r = getBCR.call(el);
    const v = intersect(r, { left: 0, top: 0, right: w, bottom: h });
    // Nothing in view outside the clip to probe.
    if (v.left >= v.right || v.top >= v.bottom) return false;
    if (
      v.left >= clip.left &&
      v.right <= clip.right &&
      v.top >= clip.top &&
      v.bottom <= clip.bottom
    ) {
      return false;
    }
    if (laidOutByParent(el, r)) return false;
    const b = clipperBorders(getParentNode.call(el)) || clip;
    const e = {
      left: Math.min(clip.left, b.left) - 1,
      top: Math.min(clip.top, b.top) - 1,
      right: Math.max(clip.right, b.right) + 1,
      bottom: Math.max(clip.bottom, b.bottom) + 1,
    };
    const cx = (v.left + v.right) / 2;
    const cy = (v.top + v.bottom) / 2;
    return [
      [(v.left + Math.min(v.right, e.left)) / 2, cy],
      [(Math.max(v.left, e.right) + v.right) / 2, cy],
      [cx, (v.top + Math.min(v.bottom, e.top)) / 2],
      [cx, (Math.max(v.top, e.bottom) + v.bottom) / 2],
    ].some(
      ([x, y]) =>
        x >= v.left &&
        x < v.right &&
        y >= v.top &&
        y < v.bottom &&
        (x < e.left || x >= e.right || y < e.top || y >= e.bottom) &&
        carriesHit(el, x, y)
    );
  }

  // Whether layout shows el where its parent's box puts it, so no closed root slotted it
  // past the clips; this spares a hit test, a pass over every paint layer. offsetParent
  // skips a closed tree's boxes, and past a fixed one gives that box's offsetParent, so
  // a box containing absolute descendants is el's offsetParent unless a closed root put
  // el in a fixed or top-layer box, the only way out of that box's clips. Under any other
  // box, el must lie in its border box or scrollable overflow and name no slot. Missed:
  // default-slotted content a closed root's absolute box (or a fixed box a transform
  // contains) shows within that overflow.
  function laidOutByParent(el, r) {
    if (!(el instanceof HTMLElement)) return false;
    const op = getOffsetParent.call(el);
    if (!op) return false;
    const parent = parentBox(getParentNode.call(el));
    const o = parent.overflow;
    if (!o) return op === parent.box;
    if (hasAttr.call(el, "slot")) return false;
    return r.left >= o.left && r.top >= o.top && r.right <= o.right && r.bottom <= o.bottom;
  }

  // The box n's children lie in and, unless it contains absolute descendants, its border
  // box and scrollable overflow in viewport px. Memoized: siblings share it.
  const parentBoxes = nodeMap();
  function parentBox(n) {
    if (parentBoxes.has(n)) return parentBoxes.get(n);
    let box = n;
    let style = window.getComputedStyle(box);
    while (style.display === "contents") {
      box = flatParent(box);
      style = window.getComputedStyle(box);
    }
    const found = { box, overflow: null };
    if (style.position === "static" && !containsFixed(box, style)) {
      const p = paddingBox(box, style);
      const b = getBCR.call(box);
      const left = p.left - getScrollLeft.call(box);
      const top = p.top - getScrollTop.call(box);
      const s = mapRect(p.m, {
        left,
        top,
        right: left + getScrollWidth.call(box),
        bottom: top + getScrollHeight.call(box),
      });
      // Integer scroll sizes, like client sizes, put an edge up to a pixel short.
      found.overflow = {
        left: Math.min(b.left, s.left) - 1,
        top: Math.min(b.top, s.top) - 1,
        right: Math.max(b.right, s.right) + 1,
        bottom: Math.max(b.bottom, s.bottom) + 1,
      };
    }
    parentBoxes.set(n, found);
    return found;
  }

  // Whether attachShadow accepts el: a custom element or one of the DOM spec's listed
  // HTML elements.
  function canHostShadow(el) {
    if (getNamespaceURI.call(el) !== "http://www.w3.org/1999/xhtml") return false;
    const name = getLocalName.call(el);
    return (
      name.includes("-") ||
      /^(article|aside|blockquote|body|div|footer|h[1-6]|header|main|nav|p|section|span)$/.test(
        name
      )
    );
  }

  function isHtml(el, name) {
    return (
      getLocalName.call(el) === name && getNamespaceURI.call(el) === "http://www.w3.org/1999/xhtml"
    );
  }

  // The border boxes of n and its flat-tree ancestors that clip their content,
  // intersected; null when none does. Memoized: siblings share every ancestor.
  const clipperBoxes = nodeMap();
  function clipperBorders(n) {
    if (!n || getNodeType.call(n) !== 1) return null;
    if (clipperBoxes.has(n)) return clipperBoxes.get(n);
    const st = window.getComputedStyle(n);
    const own =
      overflowApplies(n, st) && (overflowClips(st) || paintContained(st)) ? getBCR.call(n) : null;
    const borders = intersect(clipperBorders(flatParent(n)), own);
    clipperBoxes.set(n, borders);
    return borders;
  }

  // The elements hit at (x, y) in root's tree and the open shadow trees under it. A tree
  // lists a host for anything its shadow tree paints, a fixed popup included, so each
  // host gives way to its shadow root's hits, which list it only where its own box is
  // hit; the rest of root's tree there is root's own list's.
  function hitsAt(root, x, y) {
    const hits = [];
    for (const hit of elementsAt(root, x, y)) {
      const sr = getRootNode.call(hit) === root && getShadowRoot.call(hit);
      if (!sr) {
        hits.push(hit);
        continue;
      }
      for (const n of hitsAt(sr, x, y)) {
        if (n === hit || getRootNode.call(n) !== root) hits.push(n);
      }
    }
    return hits;
  }

  // Whether an element hit at (x, y) is in el's flat tree and el's own painting puts it
  // there: no box between them is fixed or absolute, which would paint by its own
  // containing block, escaping el's clips. Each point's carriers are found once: stacked
  // content probes the same points.
  const carriersAt = Object.create(null);
  function carriesHit(el, x, y) {
    const key = x + "," + y;
    let carriers = carriersAt[key];
    if (!carriers) {
      carriers = carriersAt[key] = nodeMap();
      // A loop, not recursion: a hit can sit under thousands of display:contents boxes.
      for (const hit of hitsAt(document, x, y)) {
        for (let n = hit; n && !carriers.has(n); n = carrierParent(n)) carriers.set(n, true);
      }
    }
    return carriers.has(el);
  }

  // The element that carries whatever n carries: its flat parent, unless n is fixed or
  // absolute. Memoized: every probe point can hit a page's whole ancestor stack.
  const carrierParents = nodeMap();
  function carrierParent(n) {
    if (carrierParents.has(n)) return carrierParents.get(n);
    const position = window.getComputedStyle(n).position;
    const p = position === "fixed" || position === "absolute" ? null : flatParent(n);
    const carrier = p && getNodeType.call(p) === 1 ? p : null;
    carrierParents.set(n, carrier);
    return carrier;
  }

  // Smallest normalized box covering every surviving child frame — the frame we give
  // a box-less wrapper we still emit, since it has no rect of its own.
  function unionFrame(children) {
    let minX = 1;
    let minY = 1;
    let maxRight = 0;
    let maxBottom = 0;
    for (const c of children) {
      // A child clipped or scrolled out of view has no extent to cover.
      if (c.frame.width <= 0 || c.frame.height <= 0) continue;
      minX = Math.min(minX, c.frame.x);
      minY = Math.min(minY, c.frame.y);
      maxRight = Math.max(maxRight, c.frame.x + c.frame.width);
      maxBottom = Math.max(maxBottom, c.frame.y + c.frame.height);
    }
    if (maxRight <= minX || maxBottom <= minY) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
    return { x: minX, y: minY, width: maxRight - minX, height: maxBottom - minY };
  }

  // Whether an element past MAX_DEPTH holds something the walk would emit: not
  // hidden(), and an element inside it, or text, a name, a tap or an id of its own.
  function emitsPastDepth(el, style) {
    if (getChildrenEls.call(el).length > 0) return true;
    const shadow = getShadowRoot.call(el);
    if (shadow && shadow.children.length > 0) return true;
    if (style.visibility !== "visible") return false;
    return Boolean(
      ownText(el, style) ||
        accessibleName(el) ||
        isInteractive(el) ||
        getAttr.call(el, "id") ||
        getAttr.call(el, "data-testid") ||
        getAttr.call(el, "data-test-id")
    );
  }

  function walk(el, depth, clips = NO_CLIP, unseenSlot = false, base = IDENTITY, lazyParent = false) {
    if (truncated && !SELECT) {
      cutCount++;
      return null;
    }
    if (!(el instanceof Element)) return null;
    // The selection left it out (not one it skipped as hidden or past the depth cap):
    // a cut in the window, or outside it. No style read: the walk stops here. A child of a
    // lazily read parent that was never queued lies outside the window by block order.
    const elSlot = SELECT ? slotOf.get(el) : undefined;
    const selSt = elSlot === undefined ? SEL_NONE : slotSel[elSlot];
    if (SELECT && depth <= MAX_DEPTH && selSt < SEL_ADMITTED) {
      const d = selSt === SEL_IN ? 0 : selSt === SEL_OUT || lazyParent ? 1 : boxDist(el, 1);
      if (d === 0) {
        truncated = true;
        cutCount++;
      } else {
        cutOutsideWindow = true;
      }
      return null;
    }
    const style = (elSlot !== undefined && slotStyle[elSlot]) || window.getComputedStyle(el);
    if (depth > MAX_DEPTH) {
      // A hidden or empty element there is no cut: the walk would emit nothing for it.
      if (!hidden(el, style) && emitsPastDepth(el, style)) {
        depthCut = true;
        cutCount++;
      }
      return null;
    }
    const t = linearTransform(el, style, base);
    // An element the selection admitted passed hidden() there.
    if (selSt !== SEL_ADMITTED && hidden(el, style)) {
      pruned.set(el, clips);
      return null;
    }
    // Charge the node budget only for elements that can actually EMIT. A
    // visibility:hidden or collapse element paints nothing itself and is descended
    // into purely to catch a descendant that overrides visibility back to visible
    // (see hidden()); it is otherwise promoted/dropped. Counting it would let a
    // large fully-hidden subtree (a closed drawer/modal) exhaust the budget and
    // truncate genuinely visible content elsewhere in the tree. Its visible
    // descendants, if any, still consume the budget themselves.
    if (SELECT) {
      // Admitted (checked at the top).
    } else if (style.visibility === "visible") {
      if (nodeBudget <= 0) {
        truncated = true;
        cutCount++;
        return null;
      }
      nodeBudget--;
    }
    const cutsBefore = cutCount;
    // Whether a cut left out text this node's flow text holds: a child the cut
    // dropped, a cut a promoted child does not account for, or a child whose own
    // text lost some. Not a child with an id or a password: the flow flatten keeps
    // its text off this node, so a cut inside it shortens only its own.
    let lostText = false;
    const took = (c, before) => {
      const cuts = cutCount - before;
      if (cuts === 0) return;
      if (!c || cuts > (cutsIn.get(c) || 0)) lostText = true;
      else if (c.cutInside && !c.identifier && !c.password) lostText = true;
    };

    const topLayer = inTopLayer(el, style);
    if (topLayer) clips = NO_CLIP;
    // A modal's backdrop takes the taps of the whole window.
    if (HIT_TEST && topLayer) coversWindow = true;
    let clip = ownClip(clips, style);
    if (unseenSlot && clip && paintsOutside(el, clip)) {
      clips = NO_CLIP;
      clip = null;
    }
    const kids = getChildrenEls.call(el);
    const legend = renderedLegend(el, style);
    if (legend) legendClips.set(legend, clipsWithin(el, style, clips, clip));
    const inner = childClips(el, style, clips, clip, legend);
    if (htmlTag(el) === "SLOT") slotClips.set(el, inner);
    chains.set(el, inner.flow && inner.flow.scrollers);

    // Pierce open shadow roots — closed roots are unreachable by design.
    // Web-components-heavy apps (VS Code, every Lit/Polymer SPA) put their
    // interactive content under .shadowRoot, so without this descent describe
    // returns an empty body.
    // getShadowRoot via the prototype: a <form> with a control named "shadowRoot"
    // would otherwise return that control, and we'd re-walk its light-DOM children as
    // shadow content and duplicate the subtree. A real ShadowRoot is a DocumentFragment
    // (never a form), so its own .children read is safe.
    const shadowResults = [];
    const shadow = getShadowRoot.call(el);
    if (shadow) {
      for (const child of shadow.children) {
        const kidClips = legendClips.has(child) ? legendClips.get(child) : inner;
        const before = cutCount;
        const c = walk(child, depth + 1, kidClips, false, t);
        took(c, before);
        if (c) shadowResults.push(c);
      }
    }

    const childResults = [];
    const lazyRec = SELECT ? lazyParents.get(el) : undefined;
    const lazyEl = !!lazyRec;
    // A lazily read parent: walk only the children the selection read (a range by index,
    // plus out-of-order ones); the rest lie outside the window by block order.
    let order = null;
    if (lazyRec && (lazyRec.lo > 0 || lazyRec.hi < kids.length)) {
      cutOutsideWindow = true;
      order = [];
      const extra = lazyRec.extra.filter((i) => i < lazyRec.lo || i >= lazyRec.hi).sort((x, y) => x - y);
      let k = 0;
      while (k < extra.length && extra[k] < lazyRec.lo) order.push(extra[k++]);
      for (let i = lazyRec.lo; i < lazyRec.hi; i++) order.push(i);
      while (k < extra.length) order.push(extra[k++]);
    }
    // An element with no open shadow root may have a closed one, whose slots the walker
    // cannot see.
    const closedHost = !shadow && canHostShadow(el);
    // A closed <details> lays out only its first <summary> child.
    const closed = isHtml(el, "details") && closedDetails(el);
    const summary = closed ? Array.prototype.find.call(kids, (k) => isHtml(k, "summary")) : null;
    const kidCount = order ? order.length : kids.length;
    for (let q = 0; q < kidCount; q++) {
      const i = order ? order[q] : q;
      const slot = getAssignedSlot.call(kids[i]);
      const unwalked = slot && !slotClips.has(slot) ? prunedSlotClips(slot) : undefined;
      // Of what a slot in a pruned element holds, only content escaping its clips paints.
      const shown = unwalked && ownClip(unwalked, window.getComputedStyle(kids[i]));
      if (
        unwalked === null ||
        (shown && (shown.right <= shown.left || shown.bottom <= shown.top))
      ) {
        continue;
      }
      const kidClips =
        closed && kids[i] !== summary
          ? SKIPPED
          : inPicker(el, kids[i], i)
            ? NO_CLIP
            : legendClips.has(kids[i])
              ? legendClips.get(kids[i])
              : slot && slotClips.has(slot)
                ? slotClips.get(slot)
                : unwalked || inner;
      const kidBase = slot ? linears.get(slot) : t;
      const before = cutCount;
      const c = walk(kids[i], depth + 1, kidClips, closedHost && !slot, kidBase, lazyEl);
      took(c, before);
      if (c) childResults.push(c);
    }
    childResults.push(...shadowResults);

    // A visibility:hidden or collapse element paints nothing itself, but a descendant can
    // override visibility back to visible, so walk() descended instead of pruning (see
    // hidden()). Suppress this element's own paint — its text / name / interactivity are
    // invisible — and treat it as box-less so it contributes no box of its own: it
    // survives only through, and is framed by, whatever visible descendants it has.
    const invisibleSelf = style.visibility !== "visible";
    const text = invisibleSelf || closed || skipsContent(el, style) ? "" : ownText(el, style);
    const name = invisibleSelf ? null : accessibleName(el);
    const clickable = invisibleSelf ? false : isInteractive(el);
    // A state the runner read gives (STATES): the wrapper that holds it is not pruned.
    const stateful =
      STATES &&
      !invisibleSelf &&
      (toggleState(el) !== null || getAttr.call(el, "aria-selected") === "true");
    const role = nodeRole(el);
    // getAttribute, not el.id: like .title, a named form control can clobber the .id
    // property to a DOM node, which would then break JSON.stringify of the tree.
    // Computed here (before promotion) because an id / data-testid is agent-visible
    // targeting info: a wrapper that carries one is not a pure layer, so neither
    // promotion path below may drop it.
    const id =
      getAttr.call(el, "id") ||
      getAttr.call(el, "data-testid") ||
      getAttr.call(el, "data-test-id");
    const bl = invisibleSelf || boxless(el, style);

    // A box-less element has no rect of its own. Its visible extent is whatever its
    // children span; with no surviving child, fall back to the painted extent of its own
    // inline TEXT — but only when it has its own text. A Range over a wrapper whose
    // element children were all pruned as invisible still measures their
    // visibility:hidden / opacity:0 layout boxes (non-zero though nothing paints), which
    // would resurrect an empty wrapper with a real frame; own text is the only inline
    // content not already represented by childResults. If the frame is still zero-area it
    // paints nothing — e.g. a transform: scale(0) subtree, whose descendants all collapse
    // — so it is invisible and dropped. A box-less wrapper with one child and nothing of
    // its own (no clickable / name / text / identifier) is just a layer, so promote the
    // child. (Clickable / named / identified box-less nodes fall through and are emitted
    // with this child- or content-spanning frame.)
    let selfFrame;
    let clipBounds;
    let cut;
    const scs = clip && clip.scrollers;
    // Unclipped extent: a box-less element's spans its children under the same scrollers.
    let r = null;
    if (bl) {
      selfFrame = unionFrame(childResults);
      for (const c of scs ? childResults : []) {
        const e = extents.get(c);
        if (!e || e.scs !== scs) continue;
        r = !r
          ? e.r
          : {
              left: Math.min(r.left, e.r.left),
              top: Math.min(r.top, e.r.top),
              right: Math.max(r.right, e.r.right),
              bottom: Math.max(r.bottom, e.r.bottom),
            };
      }
      if (text && selfFrame.width <= 0 && selfFrame.height <= 0) {
        const box = contentBox(el);
        if (box) {
          selfFrame = normRect(visibleBox(null, style, box, clip));
          r = box;
        }
      }
      if (childResults.length === 0 && selfFrame.width <= 0 && selfFrame.height <= 0) {
        return null;
      }
      if (
        !clickable &&
        !name &&
        !text &&
        !id &&
        !stateful &&
        childResults.length === 1 &&
        (role === "div" || invisibleSelf)
      ) {
        // Only a pure layout wrapper (a plain div, e.g. a display:contents RNW
        // wrapper) or a visibility:hidden element with no meaningful paint of
        // its own is promoted away. A box-less element with a SEMANTIC role
        // (list, nav, section, listitem, ...) is kept so its role isn't lost —
        // mirroring the role === "div" gate on the boxed structural collapse
        // below.
        if (HIT_TEST && coverSource(selfFrame, childResults, t !== base, style)) {
          coverSources.push(el, childResults[0]);
          coverBoxes.push(el, selfFrame);
        }
        return childResults[0];
      }
    } else {
      r = rectOf(el);
      selfFrame = normRect(visibleBox(el, style, r, clip));
    }
    if (scs && r && selfFrame.width > 0 && selfFrame.height > 0) {
      // Integer client sizes put a clip edge up to a pixel inside the true one.
      const cutsX = scs.filter(
        (s) => s.sx && (s.win.left > r.left + 1 || s.win.right < r.right - 1)
      );
      const cutsY = scs.filter(
        (s) => s.sy && (s.win.top > r.top + 1 || s.win.bottom < r.bottom - 1)
      );
      if (cutsX.length || cutsY.length) {
        // The part of each cutter's window that the clips above it leave showing.
        const win = {
          left: Math.max(0, ...cutsX.map((s) => s.shown.left)),
          top: Math.max(0, ...cutsY.map((s) => s.shown.top)),
          right: Math.min(w, ...cutsX.map((s) => s.shown.right)),
          bottom: Math.min(h, ...cutsY.map((s) => s.shown.bottom)),
        };
        clipBounds = normRect(win);
        const vis = intersect(visibleBox(bl ? null : el, style, r, clip), {
          left: 0, top: 0, right: w, bottom: h,
        });
        cut = { r: vis, scs, win, cutsX, cutsY };
      }
    }

    const scrollable = isScrollable(el, style);
    // Prune structural wrappers with no info that just add a layer. Keep them
    // if they're roots/clickable/named/identified/have text — or scroll their
    // content: an RN-web ScrollView renders as exactly this shape (a scroller
    // div wrapping a single content-container div), and pruning it would drop
    // the node scroll gestures and flow 'within' selectors anchor to.
    if (
      depth > 0 &&
      childResults.length === 1 &&
      !clickable &&
      !name &&
      !text &&
      !id &&
      !scrollable &&
      !stateful &&
      role === "div"
    ) {
      if (HIT_TEST && coverSource(selfFrame, childResults, t !== base, style)) {
        // Its own box too: a backdrop around a dialog panel takes the taps around it.
        coverSources.push(el, childResults[0]);
        coverBoxes.push(el, selfFrame);
      }
      return childResults[0];
    }
    const node = {
      role,
      frame: selfFrame,
      children: childResults,
    };
    // The node's text holds only what came before a cut.
    if (lostText) node.cutInside = true;
    if (cutCount > cutsBefore) cutsIn.set(node, cutCount - cutsBefore);
    if (scs && r) extents.set(node, { r, scs });
    if (clipBounds) {
      node.clipBounds = clipBounds;
      if (cut) cuts.push({ ...cut, node });
    }
    if (name) node.label = name;
    else if (stateful && !text) {
      // Named by the text inside it, as Chrome names a button or a tab from its
      // content. The text stays on the child too, which a text check takes first.
      const inner = labelText(el, null).replace(/\\s+/g, " ").trim();
      if (inner) {
        node.label = inner.slice(0, NAME_MAX);
        node.borrowedLabel = true;
      }
    }
    // A form control shows its current value, not its child text; its name stays the label.
    const field = invisibleSelf ? null : formValue(el);
    const value = field !== null ? field : text;
    if (value && value !== name) node.value = value.slice(0, 200);
    if (id) node.identifier = id;
    if (clickable) node.clickable = true;
    if (isDisabled(el)) node.disabled = true;
    if (STATES) {
      // Disabled by aria-disabled alone. A control that matches :disabled (also one in a
      // disabled fieldset) gets no click event; an aria-disabled one does, and the page can
      // act on it.
      if (node.disabled && !matches(el, ":disabled")) node.ariaDisabled = true;
      const on = toggleState(el);
      if (on !== null) node.checkable = true;
      if (on === true) node.checked = true;
      // A toggle's "0" or "1" value reads as its state (isToggleValue); on the web it is
      // text the control shows, such as a page number, so it becomes the name.
      if (on !== null && !node.label && (node.value === "0" || node.value === "1")) {
        node.label = node.value;
        delete node.value;
      }
      if (getAttr.call(el, "aria-selected") === "true") node.selected = true;
    } else if (isChecked(el)) node.checked = true;
    if (isPassword(el)) node.password = true;
    if (getLocalName.call(el) === "input" && el.type === "range") node.adjustable = true;
    if (scrollable) {
      node.scrollable = true;
      if (inner.flow) node.clipFrame = normRect(inner.flow);
      if (SCROLL_POSITIONS) scrollOffsets.push(frameKey(selfFrame) + "@" + scrollOffset(el));
    }
    // Input focus: el is its document's activeElement. Deliberately emitted to
    // EVERY describe consumer (the agent-facing tool as much as the flow type
    // directive's focus wait) — where the caret is is useful targeting info.
    // The body is excluded — it's the default holder when nothing is focused,
    // and its screen-spanning frame would satisfy any overlap check. A host
    // <iframe>/<frame> is excluded too: it is the outer document's
    // activeElement whenever focus merely sits anywhere inside its
    // subdocument, so it does not mark where the caret is.
    if (!invisibleSelf) {
      const tag = getTagName.call(el);
      if (tag !== "IFRAME" && tag !== "FRAME") {
        const doc = getOwnerDocument.call(el);
        if (doc && getActiveElement.call(doc) === el && getDocBody.call(doc) !== el) {
          node.focused = true;
        }
      }
    }
    if (HIT_TEST) {
      // linearTransform gives a new matrix for an element's own transform, rotate or scale.
      if (coverSource(selfFrame, childResults, t !== base, style)) coverSources.push(el, node);
      if (!invisibleSelf && addressable(node)) hitCandidates.push(el, node);
    }
    return node;
  }

  // ---- Window-first selection ----
  // The walk would spend the node budget in page order, and on a long page the budget
  // goes to the elements above the window. So the elements are picked first:
  // 1. Seeds: hit tests on a grid over the window. Each hit and its ancestors (across
  //    shadow hosts and slots) are in the window, whatever their own boxes say: this
  //    finds a fixed, sticky, moved or slotted element whose parent is far away.
  // 2. From the root, a child only after its parent (a slotted light child only after
  //    its slot): elements in the window (distance 0: seeds, and boxes in the window)
  //    first, in page order, then the rest nearest first, with the walk's budget rule
  //    (one unit for each visible element that hidden() keeps). The window may take
  //    MAX_NODES units, the fill outside it stops at FILL_NODES in all.
  // 3. walk() visits only the picked elements and keeps page order.
  // Each element's state (slotSel): not queued, queued in the window, queued outside
  // it, picked, or skipped (hidden, or past the depth cap: walk() handles it as before).
  const SEL_NONE = 0;
  const SEL_IN = 1;
  const SEL_OUT = 2;
  const SEL_ADMITTED = 3;
  const SEL_SKIPPED = 4;
  const selOf = (el) => {
    const s = slotOf.get(el);
    return s === undefined ? SEL_NONE : slotSel[s];
  };
  // Parents whose children the selection read lazily (long lists): the children read,
  // by index ([lo, hi), plus out-of-order ones in extra).
  const lazyParents = nodeMap();
  const seeds = nodeMap();
  // The seed grid is running: each top hit marks its chain.
  let seeding = false;
  // Each seeded element's parent -> its seeded children (a lazily read parent queues them).
  const seedKids = nodeMap();
  // The distance of an element's box from the window; a box with no area takes pd, its
  // parent's.
  function boxDist(e, pd) {
    const r = rectOf(e);
    if (r.width <= 0 || r.height <= 0) return pd;
    let dx = r.right < 0 ? -r.right : r.left > w ? r.left - w : 0;
    let dy = r.bottom < 0 ? -r.bottom : r.top > h ? r.top - h : 0;
    // A box above, left of or right of the window counts its scrollable overflow too
    // (such as the rest of a page under a body of height: 100%, or a right-to-left strip
    // scrolled to its end). Overflow runs past the bottom edge, and past the right edge
    // or, right to left, the left one: either side counts, so that no style is read.
    if (r.bottom < 0 || r.right < 0 || r.left > w) {
      const sw = Math.max(r.width, getScrollWidth.call(e));
      const left = r.right - sw;
      const right = r.left + sw;
      const bottom = r.top + Math.max(r.height, getScrollHeight.call(e));
      dx = right < 0 ? -right : left > w ? left - w : 0;
      dy = bottom < 0 ? -bottom : r.top > h ? r.top - h : 0;
    }
    return dx + dy;
  }
  function markChain(e) {
    while (e && getNodeType.call(e) === 1 && !seeds.has(e)) {
      seeds.set(e, true);
      const slot = getAssignedSlot.call(e);
      if (slot) markChain(slot);
      let p = getParentNode.call(e);
      if (p && getNodeType.call(p) === 11) p = p.host;
      if (p) {
        if (seedKids.has(p)) seedKids.get(p).push(e);
        else seedKids.set(p, [e]);
      }
      e = p;
    }
  }
  // Every element under the point, through open shadow roots. Collects the ones no hit
  // marked before in \`fresh\` while it is set.
  let fresh = null;
  function hitAll(root, x, y) {
    let list;
    try {
      list = elementsAt(root, x, y);
    } catch (err) {
      return;
    }
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (!seeds.has(e)) {
        if (fresh) fresh.push(e);
        markChain(e);
      }
      const sr = getShadowRoot.call(e);
      if (sr && getRootNode.call(e) === root) hitAll(sr, x, y);
    }
  }
  // The topmost element only, through open shadow roots; returns the deepest hit.
  const docElementFromPoint = docProto.elementFromPoint;
  function hitTop(root, x, y) {
    let e;
    try {
      e = getNodeType.call(root) === 9 ? docElementFromPoint.call(root, x, y) : root.elementFromPoint(x, y);
    } catch (err) {
      return null;
    }
    if (!e) return null;
    if (seeding && !seeds.has(e)) markChain(e);
    const sr = getShadowRoot.call(e);
    if (sr && sr !== root) return hitTop(sr, x, y) || e;
    return e;
  }
  // ---- Covers (HIT_TEST, the runner read) ----
  // The runner taps a node at its centre, where the browser sends the click to the top hit
  // (hitTop: stacking, pointer-events, inert, a modal dialog, open shadow roots). A node the
  // runner can address (a frame with an area, and an id, a name, text, a tap or focus) is
  // covered when that element, in the flat tree, is not:
  // - inside the node, or inside the control the node is part of (its nearest interactive
  //   ancestor: an icon next to the text of a link takes the same click);
  // - the node's ancestor (a gap in wrapped text, a child with pointer-events: none);
  // - inside a <label> whose control is the node, or the control of a <label> the node is
  //   in (the browser sends a label's click to its control).
  // And no node is covered where unsure:
  // - a node with pointer-events: none takes no tap at all (unless the whole page has it, as
  //   a modal sets on the body);
  // - a wrapped inline node whose centre lies between its line boxes is not at that point;
  // - a hit that shows nothing there (paintsAt: a stretched link, a transparent file input
  //   over its button) hides nothing.
  //
  // A hit test costs up to 0.2 ms on a long page (the browser looks through the siblings
  // after the hit), and far more on a pathological one, so only a node whose centre lies
  // where an element that paints over the flow (paintsOver) paints, and that element is not
  // the node's ancestor (it paints below its own content), is hit tested, each point once,
  // within HIT_POINTS and HIT_MS; the nodes past that get no cover. So a cover inside a
  // positioned element that is no source itself, over that element's other content, is one
  // the runner misses: a painted ::before or ::after (a later sibling's fixed ::before
  // included) inside an app root at position: absolute. Content that overflows its box onto
  // the next element in the flow, and grid items placed in one cell, are covers the runner
  // does not see either.
  // Each walked element that can be tested, and its node, in pairs.
  const hitCandidates = [];
  // The elements that paint over the flow and their nodes, in pairs, inner ones first.
  const coverSources = [];
  // The elements that paint over the flow and gave way to their only child, so the walk
  // emits no node for them, and their normalized boxes, in pairs.
  const coverBoxes = [];
  // A top layer element is open: its backdrop covers the window.
  let coversWindow = false;
  // Whether an element is out of the flow or moved off its place in it, so it can paint
  // over another element: positioned (relative only with an offset), sticky, translated,
  // floated, or pulled by a negative margin. (A transform, rotate or scale the caller reads
  // off linearTransform.) Not grid placement: pages lay out by named areas, and two items
  // in one cell are rare. Each computed style read costs about 0.1 us, so this reads few,
  // and only for an element on screen.
  const OFFSETS = ["top", "right", "bottom", "left"];
  function paintsOver(style) {
    const p = style.position;
    if (p === "absolute" || p === "fixed" || p === "sticky") return true;
    if (p === "relative" && OFFSETS.some((k) => style[k] !== "auto" && style[k] !== "0px")) {
      return true;
    }
    if (isSet(style.translate) || isSet(style.cssFloat)) return true;
    const margin = style.margin;
    return Boolean(margin) && margin.indexOf("-") >= 0;
  }
  // Whether a walked element that shows on screen (its frame, or a child's) paints over
  // the flow.
  function coverSource(frame, kids, transformed, style) {
    let shown = frame.width > 0 && frame.height > 0;
    for (let i = 0; !shown && i < kids.length; i++) {
      shown = kids[i].frame.width > 0 && kids[i].frame.height > 0;
    }
    return shown && (transformed || paintsOver(style));
  }
  const HIT_POINTS = 300;
  // A safety net for a pathological page: a time cap makes marks differ between reads
  // under load, so the point cap is the limit a normal page meets.
  const HIT_MS = 50;
  const perf = globalThis.performance;
  const now = perf && typeof perf.now === "function" ? () => perf.now() : () => Date.now();
  // Hit tests run so far: one per point, and one per look under a clear hit (paintsAt).
  let hitPoints = 0;
  // Looks under a clear hit, capped apart: each reads every element at the point.
  const STACK_WALKS = 100;
  let stackWalks = 0;
  // After the walk: hit test each candidate whose centre lies in the bounding box of an
  // element that paints over the flow (its node's subtree), in tree order until the budget
  // runs out.
  function stampCovers() {
    if (!hitCandidates.length) return;
    // Each source element, and the box of its node's subtree.
    const owners = [];
    const boxes = [];
    const isOwner = nodeMap();
    if (!coversWindow) {
      const memo = nodeMap();
      for (let i = 0; i < coverSources.length; i += 2) {
        const b = subtreeBox(coverSources[i + 1], memo);
        if (!b) continue;
        owners.push(coverSources[i]);
        boxes.push(b);
        isOwner.set(coverSources[i], true);
      }
      for (let i = 0; i < coverBoxes.length; i += 2) {
        const f = coverBoxes[i + 1];
        owners.push(coverBoxes[i]);
        boxes.push({ left: f.x, top: f.y, right: f.x + f.width, bottom: f.y + f.height });
        isOwner.set(coverBoxes[i], true);
      }
    }
    const until = now() + HIT_MS;
    for (let i = 0; i < hitCandidates.length; i += 2) {
      const el = hitCandidates[i];
      const f = hitCandidates[i + 1].frame;
      const cx = f.x + f.width / 2;
      const cy = f.y + f.height / 2;
      // A point outside the window hits nothing.
      if (cx < 0 || cx >= 1 || cy < 0 || cy >= 1) continue;
      let under = coversWindow;
      let inside = null;
      for (let k = 0; k < boxes.length && !under; k++) {
        const b = boxes[k];
        if (cx < b.left || cx > b.right || cy < b.top || cy > b.bottom) continue;
        // The source elements el is in (or is) paint below it.
        if (!inside) {
          inside = nodeMap();
          for (let n = el, d = 0; n && d < 4096; n = flatParent(n), d++) {
            if (getNodeType.call(n) !== 1) break;
            if (isOwner.has(n)) inside.set(n, true);
          }
        }
        under = !inside.has(owners[k]);
      }
      if (!under) continue;
      if (hitPoints >= HIT_POINTS || now() > until) return;
      stampCover(el, hitCandidates[i + 1]);
    }
  }
  // The normalized bounding box of a node's frames and its descendants' frames, or null.
  function subtreeBox(n, memo) {
    if (memo.has(n)) return memo.get(n);
    const f = n.frame;
    let b = null;
    if (f.width > 0 && f.height > 0) {
      b = { left: f.x, top: f.y, right: f.x + f.width, bottom: f.y + f.height };
    }
    for (let k = 0; k < n.children.length; k++) {
      const c = subtreeBox(n.children[k], memo);
      if (!c) continue;
      if (!b) {
        b = { left: c.left, top: c.top, right: c.right, bottom: c.bottom };
        continue;
      }
      if (c.left < b.left) b.left = c.left;
      if (c.top < b.top) b.top = c.top;
      if (c.right > b.right) b.right = c.right;
      if (c.bottom > b.bottom) b.bottom = c.bottom;
    }
    memo.set(n, b);
    return b;
  }
  const centreHits = Object.create(null);
  const coverData = nodeMap();
  const labelControl = protoGetter(made("http://www.w3.org/1999/xhtml", "label").prototype, "control");
  // A node the runner emits as a leaf: an on-screen frame, and something to select it by.
  function addressable(node) {
    const f = node.frame;
    if (!(f.width > 0 && f.height > 0)) return false;
    return Boolean(
      node.identifier ||
        node.label ||
        node.value ||
        node.clickable ||
        node.focused ||
        node.checkable ||
        node.selected
    );
  }
  function stampCover(el, node) {
    const f = node.frame;
    const x = (f.x + f.width / 2) * w;
    const y = (f.y + f.height / 2) * h;
    const key = x + "," + y;
    let at = centreHits[key];
    if (at === undefined) {
      hitPoints++;
      at = centreHits[key] = hitTop(document, x, y);
    }
    if (!at || at === el) return;
    // The control the tap acts on: el, else its nearest interactive ancestor.
    let control = null;
    let inert = false;
    const chain = nodeMap();
    for (let n = el, i = 0; n && getNodeType.call(n) === 1 && i < 4096; n = flatParent(n), i++) {
      if (n === at) return;
      if (isHtml(n, "label") && labelControl.call(n) === at) return;
      if (!control && isInteractive(n)) control = n;
      if (hasAttr.call(n, "inert")) inert = true;
      chain.set(n, true);
    }
    for (let n = at, i = 0; n && getNodeType.call(n) === 1 && i < 4096; n = flatParent(n), i++) {
      if (n === el || n === control) return;
      if (isHtml(n, "label") && labelControl.call(n) === el) return;
    }
    if (!takesTaps(el) || !occupies(el, x, y) || !paintsAt(at, el, x, y, chain, inert)) return;
    node.cover = coverOf(at);
  }
  // Whether el takes taps: an element with pointer-events: none (a toast) is no target a
  // cover hides. Unless it inherits that from the body or the root, as a modal turns the
  // whole page off under it, and it is in the page's flow: then the modal's layer covers
  // it. A fixed, sticky or absolute one (a toast over the modal) the hit test skips, so
  // what it reaches says nothing of what is drawn over it.
  function takesTaps(el) {
    let style = window.getComputedStyle(el);
    if (style.pointerEvents !== "none") return true;
    let positioned = false;
    for (let n = el, i = 0; n && i < 4096; i++) {
      if (isHtml(n, "body") || isHtml(n, "html")) return !positioned;
      const p = style.position;
      if (p === "fixed" || p === "sticky" || p === "absolute") positioned = true;
      n = flatParent(n);
      if (!n || getNodeType.call(n) !== 1) return false;
      style = window.getComputedStyle(n);
      if (style.pointerEvents !== "none") return false;
    }
    return false;
  }
  // Whether el is at the point: a wrapped inline element's box centre can lie in a gap
  // between its line boxes, where whatever the tap reaches covers nothing of it.
  function occupies(el, x, y) {
    let rects;
    try {
      rects = getClientRects.call(el);
    } catch (err) {
      return true;
    }
    if (!rects || rects.length < 2) return true;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
    }
    return false;
  }
  // Whether something over el shows at the point. First the hit and its ancestors below the
  // one it shares with el (chain): from that ancestor down, an element at opacity 0 hides
  // itself and what is inside it, so only one before it paints (paintsHere), and the hit's
  // own text counts while the hit shows. Else what lies between the hit and el: a modal's
  // backdrop is often a sibling under a clear full-window container, the hit. Not for an
  // inert el: the browser leaves it out of the elements at the point, so the look would go
  // past it to what lies below it.
  function paintsAt(at, el, x, y, chain, inert) {
    const above = [];
    for (let n = at, i = 0; n && !chain.has(n) && i < 4096; n = flatParent(n), i++) {
      if (getNodeType.call(n) !== 1) break;
      above.push(n);
    }
    const seen = nodeMap();
    let invisible = false;
    for (let i = above.length - 1; i >= 0; i--) {
      const n = above[i];
      seen.set(n, true);
      const style = window.getComputedStyle(n);
      if (style.opacity === "0") invisible = true;
      if (!invisible && paintsHere(n, style, x, y)) return true;
    }
    if (!invisible && ownTextAt(at, x, y)) return true;
    if (inert || stackWalks >= STACK_WALKS) return false;
    stackWalks++;
    hitPoints++;
    let stack;
    try {
      stack = elementsAt(document, x, y);
    } catch (err) {
      return false;
    }
    for (let i = 0; i < stack.length && i < 4096; i++) {
      const e = stack[i];
      if (chain.has(e)) return false;
      if (!seen.has(e) && showsAt(e, el, x, y, chain)) return true;
    }
    return false;
  }
  // Whether an element under the hit paints at the point: not inside el (its own content), and
  // neither it nor an ancestor below the one it shares with el at opacity 0.
  function showsAt(e, el, x, y, chain) {
    for (let n = e, i = 0; n && i < 4096; n = flatParent(n), i++) {
      if (n === el || getNodeType.call(n) !== 1) return false;
      if (chain.has(n)) break;
      if (window.getComputedStyle(n).opacity === "0") return false;
    }
    return paintsHere(e, window.getComputedStyle(e), x, y);
  }
  // Whether an element paints at the point: a pseudo-element of it paints a box (where, the
  // script cannot measure), or its border box holds the point and it is replaced content, a
  // form field, outside HTML (an SVG shape), or its box is not clear.
  function paintsHere(e, style, x, y) {
    if (pseudoPaints(e, style)) return true;
    const r = getBCR.call(e);
    if (!(x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) return false;
    return (
      getNamespaceURI.call(e) !== "http://www.w3.org/1999/xhtml" ||
      REPLACED.test(getLocalName.call(e)) ||
      isHtml(e, "select") ||
      isHtml(e, "textarea") ||
      !clearBox(style, r, x, y)
    );
  }
  // A ::before or ::after with a box that is not clear, or a top layer element's ::backdrop
  // (it spans the window).
  const pseudoPainted = nodeMap();
  function pseudoPaints(e, style) {
    if (pseudoPainted.has(e)) return pseudoPainted.get(e);
    let paints = false;
    for (const pseudo of ["::before", "::after"]) {
      const ps = window.getComputedStyle(e, pseudo);
      if (isSet(ps.content) && ps.content !== "normal" && !clearBox(ps)) paints = true;
    }
    if (!paints && inTopLayer(e, style)) {
      paints = !clearBox(window.getComputedStyle(e, "::backdrop"));
    }
    pseudoPainted.set(e, paints);
    return paints;
  }
  // A box with no background, shadow, backdrop filter or drawn border. With the border box r,
  // a border counts only where it holds the point (x, y): a frame paints nothing inside it.
  function clearBox(s, r, x, y) {
    if (!clearColor(s.backgroundColor)) return false;
    if (isSet(s.backgroundImage) || isSet(s.boxShadow) || isSet(s.backdropFilter)) return false;
    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      const width = parseFloat(s["border" + side + "Width"]);
      if (!(width > 0) || /^(none|hidden)$/.test(s["border" + side + "Style"])) continue;
      if (clearColor(s["border" + side + "Color"])) continue;
      if (
        !r ||
        (side === "Top" && y <= r.top + width) ||
        (side === "Bottom" && y >= r.bottom - width) ||
        (side === "Left" && x <= r.left + width) ||
        (side === "Right" && x >= r.right - width)
      ) {
        return false;
      }
    }
    return true;
  }
  function clearColor(c) {
    return !c || c === "transparent" || /^rgba\\(.*,\\s*0\\)$|\\/\\s*0\\)$/.test(c);
  }
  // Whether a text node of el's own is at the point.
  function ownTextAt(el, x, y) {
    try {
      for (const child of getChildNodes.call(el)) {
        if (getNodeType.call(child) !== 3 || !String(getNodeValue.call(child)).trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        const rects = range.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
        }
      }
    } catch (err) {
      return false;
    }
    return false;
  }
  // The cover's role, name (else its own text) and id, as the walk reads them for a node.
  function coverOf(el) {
    if (coverData.has(el)) return coverData.get(el);
    const cover = { role: nodeRole(el) };
    const label = accessibleName(el) || ownText(el, window.getComputedStyle(el)).slice(0, NAME_MAX);
    if (label) cover.label = label;
    const id =
      getAttr.call(el, "id") ||
      getAttr.call(el, "data-testid") ||
      getAttr.call(el, "data-test-id");
    if (id) cover.identifier = id;
    coverData.set(el, cover);
    return cover;
  }

  // Whether el or a composed ancestor is an overlay: fixed, sticky, transformed, or in the
  // top layer. Under one, the topmost hit can hide elements whose ancestors lie far away.
  const overlayMemo = nodeMap();
  function overlayed(el) {
    const path = [];
    let found = null;
    let e = el;
    while (e && getNodeType.call(e) === 1) {
      if (overlayMemo.has(e)) {
        found = overlayMemo.get(e);
        break;
      }
      path.push(e);
      const st = window.getComputedStyle(e);
      if (
        st.position === "fixed" ||
        st.position === "sticky" ||
        (st.transform && st.transform !== "none") ||
        (st.translate && st.translate !== "none") ||
        (st.rotate && st.rotate !== "none") ||
        (st.scale && st.scale !== "none") ||
        inTopLayer(e, st)
      ) {
        found = e;
        break;
      }
      const slot = getAssignedSlot.call(e);
      let p = slot || getParentNode.call(e);
      if (p && getNodeType.call(p) === 11) p = p.host;
      e = p;
    }
    for (let i = 0; i < path.length; i++) overlayMemo.set(path[i], found);
    return found;
  }
  // Each overlay hit so far -> whether its first whole-stack hit test found an
  // out-of-flow element (fixed, absolute, sticky, transformed) that no hit had marked.
  // Only such an overlay is hit through again: in-flow content under an overlay is in
  // the window by its own box anyway.
  const escalatedBy = nodeMap();
  function hitAt(root, x, y) {
    const deep = hitTop(root, x, y);
    const over = deep ? overlayed(deep) : null;
    if (!over) return;
    if (escalatedBy.has(over)) {
      if (escalatedBy.get(over)) hitAll(root, x, y);
      return;
    }
    fresh = [];
    hitAll(root, x, y);
    let productive = false;
    for (let i = 0; i < fresh.length && !productive; i++) {
      const st = window.getComputedStyle(fresh[i]);
      productive =
        st.position === "fixed" ||
        st.position === "absolute" ||
        st.position === "sticky" ||
        (st.transform && st.transform !== "none") ||
        (st.translate && st.translate !== "none");
    }
    fresh = null;
    escalatedBy.set(over, productive);
  }
  function seedGrid() {
    // The spacing is in screen pixels, so a zoomed-out page (a desktop page on a phone)
    // gets as many points as a page at scale 1. A large window spreads the same number
    // of points wider.
    const vv = window.visualViewport;
    const scale = vv && vv.scale > 0 && vv.scale < 1 ? vv.scale : 1;
    const step = Math.max(GRID_PX / scale, Math.sqrt((w * h) / GRID_MAX_POINTS));
    const cols = Math.max(1, Math.ceil(w / step));
    const rows = Math.max(1, Math.ceil(h / step));
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) hitAt(document, ((i + 0.5) * w) / cols, ((j + 0.5) * h) / rows);
    }
    // A row of points 1px inside the top and bottom edges and a column 1px inside the
    // left and right ones (fixed and sticky bars).
    for (let i = 0; i < cols; i++) {
      hitAt(document, ((i + 0.5) * w) / cols, 1);
      hitAt(document, ((i + 0.5) * w) / cols, h - 1);
    }
    for (let j = 0; j < rows; j++) {
      hitAt(document, 1, ((j + 0.5) * h) / rows);
      hitAt(document, w - 1, ((j + 0.5) * h) / rows);
    }
    // The four corners, inset (app bar buttons, the first cell of a sticky header row).
    const c = Math.min(CORNER_PX, w / 4, h / 4);
    hitAt(document, c, c);
    hitAt(document, w - c, c);
    hitAt(document, c, h - c);
    hitAt(document, w - c, h - c);
    const f = Math.min(FLOAT_PX, w / 4, h / 4);
    hitAt(document, f, f);
    hitAt(document, w - f, f);
    hitAt(document, f, h - f);
    hitAt(document, w - f, h - f);
  }

  function select() {
    // In the window (distance 0): a stack, so these go in page order (the order walk()
    // visits them: shadow children, then light children). Outside it: a binary heap by
    // (distance, sequence), nearest first. Both are parallel arrays (element, depth,
    // cursor; the heap also distance and sequence), not an object per entry: what a read
    // keeps to its end goes to old space and brings the next full garbage collection
    // nearer on a page read in a loop. A cursor is a lazily read parent's next child by
    // index: [kids, index, step, parent distance, record], one per direction, moved on as
    // it reads (it has one queued child at a time).
    const sEl = [];
    const sDepth = [];
    const sCur = [];
    const hDist = [];
    const hSeq = [];
    const hEl = [];
    const hDepth = [];
    const hCur = [];
    let seq = 0;
    let units = 0;
    const less = (i, j) => hDist[i] < hDist[j] || (hDist[i] === hDist[j] && hSeq[i] < hSeq[j]);
    const swap = (i, j) => {
      let t = hDist[i];
      hDist[i] = hDist[j];
      hDist[j] = t;
      t = hSeq[i];
      hSeq[i] = hSeq[j];
      hSeq[j] = t;
      t = hEl[i];
      hEl[i] = hEl[j];
      hEl[j] = t;
      t = hDepth[i];
      hDepth[i] = hDepth[j];
      hDepth[j] = t;
      t = hCur[i];
      hCur[i] = hCur[j];
      hCur[j] = t;
    };
    const heapPush = (d, e, depth, cur) => {
      hDist.push(d);
      hSeq.push(seq++);
      hEl.push(e);
      hDepth.push(depth);
      hCur.push(cur);
      for (let i = hEl.length - 1; i > 0; ) {
        const p = (i - 1) >> 1;
        if (!less(i, p)) break;
        swap(i, p);
        i = p;
      }
    };
    const heapPop = () => {
      const last = hEl.length - 1;
      if (last > 0) swap(0, last);
      hDist.pop();
      hSeq.pop();
      hEl.pop();
      hDepth.pop();
      hCur.pop();
      const n = hEl.length;
      for (let i = 0; ; ) {
        const a = 2 * i + 1;
        const b = a + 1;
        let m = i;
        if (a < n && less(a, m)) m = a;
        if (b < n && less(b, m)) m = b;
        if (m === i) break;
        swap(i, m);
        i = m;
      }
    };
    // Queue a batch of [element, distance, depth, cursor?] in visit order.
    const queue = (batch) => {
      for (let i = batch.length - 1; i >= 0; i--) {
        const it = batch[i];
        const s = slotFor(it[0]);
        if (slotSel[s] < SEL_ADMITTED) slotSel[s] = it[1] === 0 ? SEL_IN : SEL_OUT;
        if (it[1] === 0) {
          sEl.push(it[0]);
          sDepth.push(it[2]);
          sCur.push(it[3] || null);
        }
      }
      for (let i = 0; i < batch.length; i++) {
        const it = batch[i];
        if (it[1] !== 0) heapPush(it[1], it[0], it[2], it[3] || null);
      }
    };
    const item = (e, pd, depth) => [e, seeds.has(e) ? 0 : boxDist(e, pd), depth];
    // A cursor's next child, read now.
    const advance = (cur, depth) => {
      const kids = cur[0];
      const step = cur[2];
      const rec = cur[4];
      for (let j = cur[1] + step; j >= 0 && j < kids.length; j += step) {
        if (j < rec.lo) rec.lo = j;
        if (j + 1 > rec.hi) rec.hi = j + 1;
        const e = kids[j];
        // Queued already (a seed): skip it, keep reading.
        if (selOf(e) !== SEL_NONE) continue;
        cur[1] = j;
        queue([[e, seeds.has(e) ? 0 : boxDist(e, cur[3]), depth, cur]]);
        return;
      }
    };
    // Long lists. When the children follow block order (the sampled rects rise along one
    // axis, in a block parent with no columns: flex and grid items can be reordered, and
    // columns restart at the top), find the ones in the window by binary search and read
    // the rest outward by index as the heap takes them. Returns false to read every child
    // now.
    const lazyQueue = (el, style, kids, d, depth) => {
      const n = kids.length;
      if (n < LAZY_MIN || !style) return false;
      if (!BLOCK_DISPLAYS.test(style.display)) return false;
      if (style.columnCount !== "auto" || style.columnWidth !== "auto") return false;
      // Sample: LAZY_SAMPLE children evenly spaced, first and last included.
      let prev = null;
      let first = null;
      let vertical = true;
      let horizontal = true;
      let zero = 0;
      for (let k = 0; k < LAZY_SAMPLE; k++) {
        const r = rectOf(kids[Math.round((k * (n - 1)) / (LAZY_SAMPLE - 1))]);
        if (r.width <= 0 || r.height <= 0) {
          zero++;
          continue;
        }
        if (prev) {
          if (r.top < prev.top) vertical = false;
          if (r.left < prev.left || r.top !== prev.top) horizontal = false;
        }
        if (!first) first = r;
        prev = r;
      }
      if (LAZY_SAMPLE - zero < 2) return false;
      if (vertical && !(prev.top > first.top)) vertical = false;
      if (horizontal && !(prev.left > first.left)) horizontal = false;
      if (!vertical && !horizontal) return false;
      // The start and end of child i along the axis; the window spans [0, size). A child
      // with no box (display: none, empty) has no place: the next one with a box stands
      // for it, however far (a collapsed group of rows), or none after it. Each rect is
      // read once, so the probes read no more than the rows they skip.
      const size = vertical ? h : w;
      const start = (i) => {
        for (let k = i; k < n; k++) {
          const r = rectOf(kids[k]);
          if (r.width > 0 && r.height > 0) return vertical ? r.top : r.left;
        }
        return Infinity;
      };
      const end = (i) => {
        const r = rectOf(kids[i]);
        return vertical ? r.bottom : r.right;
      };
      // The first child that starts at or past the limit.
      const firstAt = (limit) => {
        let lo = 0;
        let hi = n;
        while (lo < hi) {
          const m = (lo + hi) >> 1;
          if (start(m) < limit) lo = m + 1;
          else hi = m;
        }
        return lo;
      };
      let a = firstAt(0);
      // Children that start before the window but reach into it.
      while (a > 0 && end(a - 1) > 0) a--;
      let b = firstAt(size);
      // Children with a box in the window can sit past either end of the search: a sticky
      // header stuck in the window, a child out of its place in the flow (absolutely
      // placed, moved by a transform) that a probe landed on. Look past each end over up to
      // LAZY_OUT children with a box outside the window, and take the ones in the window.
      // A child in its place next to the window ends before it, less than a window from
      // the child after it, or starts after it, less than a window from the child before
      // it. With none of those in LAZY_OUT children, read every child. Outside the window
      // (d > 0), stop at the first child in its place.
      const inWindow = (i) => {
        const r = rectOf(kids[i]);
        return r.bottom > 0 && r.top < h && r.right > 0 && r.left < w;
      };
      const boxed = (i) => {
        const r = rectOf(kids[i]);
        return r.width > 0 && r.height > 0;
      };
      let after = a < n ? start(a) : null;
      for (let i = a - 1, out = 0, placed = false; i >= 0; i--) {
        if (!boxed(i)) continue;
        if (inWindow(i)) {
          a = i;
          after = start(i);
          continue;
        }
        const e = end(i);
        if (e <= 0 && (after === null || e > after - size)) {
          if (d > 0) break;
          placed = true;
        }
        if (++out >= LAZY_OUT) {
          if (!placed) return false;
          break;
        }
      }
      let before = b > 0 ? Math.max(size, end(b - 1)) : null;
      for (let i = b, out = 0, placed = false; i < n; i++) {
        if (!boxed(i)) continue;
        if (inWindow(i)) {
          b = i + 1;
          before = Math.max(before === null ? size : before, end(i));
          continue;
        }
        const s = start(i);
        if (s >= size && (before === null || s < before + size)) {
          if (d > 0) break;
          placed = true;
        }
        if (++out >= LAZY_OUT) {
          if (!placed) return false;
          break;
        }
      }
      if (d === 0) {
        let found = false;
        for (let i = a; i < b && !found; i++) found = boxed(i) && inWindow(i);
        if (!found) return false;
      }
      const rec = { lo: a, hi: b, extra: [] };
      lazyParents.set(el, rec);
      const batch = [];
      for (let i = a; i < b; i++) batch.push(item(kids[i], d, depth + 1));
      if (zero > 0) {
        // A sampled child with no box (zero height, display: contents) can hold content
        // anywhere. Read every other child's rect once: queue each one with no box (at the
        // parent's distance), in the window, or outside it with overflow that reaches it
        // (the sides boxDist counts overflow on).
        for (let i = 0; i < n; i++) {
          if (i === a) i = b;
          if (i >= n) break;
          const r = rectOf(kids[i]);
          if (r.width <= 0 || r.height <= 0) {
            rec.extra.push(i);
            batch.push(item(kids[i], d, depth + 1));
          } else if (
            (r.bottom > 0 && r.top < h && r.right > 0 && r.left < w) ||
            ((r.bottom < 0 || r.right < 0 || r.left > w) && r.top < h && boxDist(kids[i], d) === 0)
          ) {
            rec.extra.push(i);
            batch.push([kids[i], 0, depth + 1]);
          }
        }
      }
      // Seeded children out of block order (positioned, moved): queue them too.
      if (seedKids.has(el)) {
        const sk = seedKids.get(el);
        for (let i = 0; i < sk.length; i++) {
          const e = sk[i];
          if (getParentNode.call(e) !== el) continue;
          const at = Array.prototype.indexOf.call(kids, e);
          if (at >= 0 && (at < a || at >= b) && rec.extra.indexOf(at) < 0) {
            rec.extra.push(at);
            batch.push([e, 0, depth + 1]);
          }
        }
      }
      queue(batch);
      if (a > 0) advance([kids, a, -1, d, rec], depth + 1);
      if (b < n) advance([kids, b - 1, 1, d, rec], depth + 1);
      return true;
    };
    // Light children wait for their slot: [slot, children, host distance, depth, released].
    const pending = nodeMap();
    const pendingList = [];
    const release = (entry) => {
      if (entry[4]) return;
      entry[4] = true;
      queue(entry[1].map((e) => item(e, entry[2], entry[3])));
    };
    // A slot inside an element the selection skips (hidden, past the depth cap) is never
    // reached; walk() still walks its light children from the host, so queue them now.
    const skipped = (el) => {
      for (let i = 0; i < pendingList.length; i++) {
        const entry = pendingList[i];
        if (!entry[4] && selOf(entry[0]) !== SEL_ADMITTED && (entry[0] === el || nodeContains.call(el, entry[0]))) {
          release(entry);
        }
      }
    };
    const releaseAll = () => {
      let freed = false;
      for (let i = 0; i < pendingList.length; i++) {
        const entry = pendingList[i];
        if (!entry[4] && selOf(entry[0]) !== SEL_ADMITTED) {
          release(entry);
          freed = true;
        }
      }
      return freed;
    };
    // Take the entry being looked at off its stack or heap; read its cursor's next child.
    const takeTop = (d, cur, depth) => {
      if (d === 0) {
        sEl.pop();
        sDepth.pop();
        sCur.pop();
      } else heapPop();
      if (cur) advance(cur, depth);
    };
    queue([[document.documentElement, 0, 0]]);
    for (;;) {
      let d;
      let el;
      let depth;
      let cur;
      if (sEl.length) {
        const top = sEl.length - 1;
        el = sEl[top];
        depth = sDepth[top];
        cur = sCur[top];
        d = 0;
      } else if (hEl.length) {
        d = hDist[0];
        el = hEl[0];
        depth = hDepth[0];
        cur = hCur[0];
      } else {
        // Nothing left to visit: a slot never reached frees its children.
        if (releaseAll()) continue;
        break;
      }
      const elSlot = slotFor(el);
      if (slotSel[elSlot] >= SEL_ADMITTED) {
        takeTop(d, cur, depth);
        continue;
      }
      if (depth > MAX_DEPTH) {
        takeTop(d, cur, depth);
        slotSel[elSlot] = SEL_SKIPPED;
        if (pendingList.length) skipped(el);
        continue;
      }
      const style = slotStyle[elSlot] || window.getComputedStyle(el);
      slotStyle[elSlot] = style;
      if (hidden(el, style)) {
        takeTop(d, cur, depth);
        slotSel[elSlot] = SEL_SKIPPED;
        if (pendingList.length) skipped(el);
        continue;
      }
      if (style.visibility === "visible") {
        if (units >= (d === 0 ? MAX_NODES : FILL_NODES)) break;
        units++;
      }
      takeTop(d, cur, depth);
      slotSel[elSlot] = SEL_ADMITTED;
      const batch = [];
      const sr = getShadowRoot.call(el);
      if (sr) {
        const sk = sr.children;
        for (let i = 0; i < sk.length; i++) batch.push(item(sk[i], d, depth + 1));
      }
      const kids = getChildrenEls.call(el);
      if (!sr && lazyQueue(el, style, kids, d, depth)) {
        queue(batch);
        continue;
      }
      for (let i = 0; i < kids.length; i++) {
        const slot = sr ? getAssignedSlot.call(kids[i]) : null;
        if (slot) {
          let entry = pending.has(slot) ? pending.get(slot) : null;
          if (!entry) {
            entry = [slot, [], d, depth + 1, false];
            pending.set(slot, entry);
            pendingList.push(entry);
          }
          entry[1].push(kids[i]);
        } else {
          batch.push(item(kids[i], d, depth + 1));
        }
      }
      if (pending.has(el)) {
        const entry = pending.get(el);
        if (!entry[4]) {
          entry[4] = true;
          for (let i = 0; i < entry[1].length; i++) batch.push(item(entry[1][i], d, entry[3]));
        }
      }
      queue(batch);
    }
  }

  if (SELECT) {
    seeding = true;
    seedGrid();
    seeding = false;
    select();
  }

  const root = walk(document.documentElement, 0) || {
    role: "html",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [],
  };
  if (HIT_TEST) stampCovers();
  if (SCROLL_POSITIONS) {
    const page = getScrollingElement.call(document);
    root.scrollPosition = [page ? scrollOffset(page) : "", ...scrollOffsets].join(";");
  }
  for (const { node, r, scs, win, cutsX, cutsY } of cuts) {
    node.clipAnchors = {};
    if (cutsX.length) node.clipAnchors.x = wheelAnchor(r, scs, cutsX, win, "sx");
    if (cutsY.length) node.clipAnchors.y = wheelAnchor(r, scs, cutsY, win, "sy");
  }
  return JSON.stringify({ tree: root, truncated, depthCut, cutOutsideWindow });
})()`;

// Exported for test/describe-chromium-script.test.ts, which evals it against a
// mock DOM to lock in the visibility/pruning rules.
export const DESCRIBE_DOM_SCRIPT = buildDescribeDomScript(DEFAULT_WALK_LIMITS);

export async function describeChromium(
  api: ChromiumCdpApi,
  limits: ChromiumWalkLimits = DEFAULT_WALK_LIMITS
): Promise<DescribeTreeData> {
  await api.refreshViewport();
  return evaluateDescribeDom(api.cdp, limits);
}

// The page script, compiled once per page. The page keeps it as a function that the
// inspector holds by object id (out of the page's reach), and each read calls it. Sent as
// text on each read, V8 compiles and optimizes it again, and that code goes to old space
// with each read, which brings garbage collections nearer on pages read in a loop
// (await-ui-element). Per CDP client, by limits: describe and the runner differ.
const pageFunctions = new WeakMap<object, Map<string, { objectId: string; token: string }>>();
const scripts = new Map<string, string>();
// An object id names an object only in the CDP session that made it, and a new session
// can give the same id to another object (a tab switch reconnects the same client, and
// Runtime.enable binds the page's console arguments). So the function carries a random
// token, and the call checks it before it runs anything: a stale id gets STALE back, and
// the read compiles again. The check can throw on a page object (a revoked Proxy): that
// is a stale id too.
const STALE = "argent-describe-stale";
const CALL_PAGE_FUNCTION = `function (token) {
  try {
    if (typeof this !== "function" || this.argentDescribe !== token) return ${JSON.stringify(STALE)};
  } catch (e) {
    return ${JSON.stringify(STALE)};
  }
  return this();
}`;

function scriptFor(limits: ChromiumWalkLimits): { key: string; script: string } {
  const key = [
    limits.maxDepth,
    limits.maxNodes,
    limits.fillNodes ?? limits.maxNodes,
    limits.hitTest === true,
    limits.states === true,
    limits.scrollPositions === true,
  ].join("/");
  let script = scripts.get(key);
  if (script === undefined) scripts.set(key, (script = buildDescribeDomScript(limits)));
  return { key, script };
}

function callPageFunction(
  cdp: Pick<CDPClient, "send">,
  fn: { objectId: string; token: string }
): Promise<unknown> {
  return cdp.send("Runtime.callFunctionOn", {
    functionDeclaration: CALL_PAGE_FUNCTION,
    objectId: fn.objectId,
    arguments: [{ value: fn.token }],
    returnByValue: true,
  });
}

const isStale = (raw: unknown) =>
  (raw as { result?: { value?: unknown } } | undefined)?.result?.value === STALE;

async function runDescribeScript(
  cdp: Pick<CDPClient, "send">,
  limits: ChromiumWalkLimits
): Promise<unknown> {
  const { key, script } = scriptFor(limits);
  let fns = pageFunctions.get(cdp);
  if (!fns) pageFunctions.set(cdp, (fns = new Map()));
  const known = fns.get(key);
  if (known) {
    try {
      const raw = await callPageFunction(cdp, known);
      if (!isStale(raw)) return raw;
    } catch (err) {
      // The browser answered with an error: the function or its page is gone (a
      // navigation, a reload). Compile again once. A timeout or a closed socket fails
      // the read, so a slow page never runs the walk twice.
      if (getFailureSignal(err)?.error_code !== FAILURE_CODES.DEBUGGER_CDP_PROTOCOL_ERROR) {
        throw err;
      }
    }
    fns.delete(key);
  }
  const token = randomUUID();
  const made = (await cdp.send("Runtime.evaluate", {
    expression: `(function () {
  var fn = function () { return ${script}; };
  fn.argentDescribe = ${JSON.stringify(token)};
  return fn;
})()`,
  })) as { result?: { objectId?: string; type?: string } } | undefined;
  const objectId = made?.result?.type === "function" ? made.result.objectId : undefined;
  const byValue = () => cdp.send("Runtime.evaluate", { expression: script, returnByValue: true });
  if (!objectId) return byValue();
  const fn = { objectId, token };
  const raw = await callPageFunction(cdp, fn);
  // A function just made fails its own check only if the page broke the property read:
  // read by value, as before compile once.
  if (isStale(raw)) return byValue();
  fns.set(key, fn);
  return raw;
}

/** Walks the DOM of the page `cdp` is attached to; Android's Chrome-tab fallback shares it. */
export async function evaluateDescribeDom(
  cdp: Pick<CDPClient, "send">,
  limits: ChromiumWalkLimits = DEFAULT_WALK_LIMITS
): Promise<DescribeTreeData> {
  const raw = (await runDescribeScript(cdp, limits)) as {
    result?: { value?: string };
    exceptionDetails?: { text?: string };
  };
  if (raw.exceptionDetails) {
    throw new FailureError(
      `Chromium describe failed: ${raw.exceptionDetails.text ?? "renderer evaluation threw"}`,
      { ...DESCRIBE_FAILURE, failure_stage: "chromium_describe_eval" }
    );
  }
  const payload = raw.result?.value;
  if (typeof payload !== "string") {
    throw new FailureError("Chromium describe: renderer returned no value", {
      ...DESCRIBE_FAILURE,
      failure_stage: "chromium_describe_no_value",
    });
  }
  let parsed: {
    tree?: DescribeNode | null;
    truncated?: boolean;
    depthCut?: boolean;
    cutOutsideWindow?: boolean;
    error?: string;
  };
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    throw new FailureError(
      `Chromium describe: could not parse renderer payload: ${err instanceof Error ? err.message : String(err)}`,
      { ...DESCRIBE_FAILURE, failure_stage: "chromium_describe_parse" },
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  }
  if (parsed.error) {
    throw new FailureError(`Chromium describe: ${parsed.error}`, {
      ...DESCRIBE_FAILURE,
      failure_stage: "chromium_describe_renderer_error",
    });
  }
  if (!parsed.tree) {
    throw new FailureError("Chromium describe: empty tree", {
      ...DESCRIBE_FAILURE,
      failure_stage: "chromium_describe_empty",
    });
  }
  const data: DescribeTreeData = { tree: parsed.tree, source: "cdp-dom" };
  // Either cut leaves elements out (`describe` sends no `truncated`).
  if (parsed.truncated || parsed.depthCut) data.truncated = true;
  // The hint names the node budget only: a depth cut is common on deep pages,
  // and `describe` has no remedy for it.
  if (parsed.truncated) {
    process.stderr.write(
      `[chromium-describe] tree truncated at MAX_NODES — page exceeds the walker's budget; consider scoping the inspection.\n`
    );
    data.hint =
      "describe hit the node budget (MAX_NODES) and returned a PARTIAL tree — some on-screen content is missing. Scope the inspection to a smaller region (scroll to or focus the relevant view) and describe again.";
  } else if (parsed.cutOutsideWindow && !parsed.depthCut) {
    // Each element in the window is in the tree: no `truncated`. A depth cut can leave
    // out elements in the window too, so it gets no hint, as alone.
    data.hint =
      "The page has more elements than describe reads at one time. This tree has all elements in the window, but not all elements outside the window. Scroll to bring more of the page into the window, then call describe again.";
  }
  return data;
}
