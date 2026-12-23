import { afterEach, describe, expect, it } from "vitest";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import {
  type ChromiumWalkLimits,
  DESCRIBE_DOM_SCRIPT,
  buildDescribeDomScript,
  describeChromium,
  evaluateDescribeDom,
} from "../src/tools/describe/platforms/chromium";
import type { DescribeNode } from "../src/tools/describe/contract";
import { adaptChromiumTreeForFlows } from "../src/tools/flows/flow-chromium-tree";
import { evaluateCondition, findAll, type Selector } from "../src/utils/ui-tree-match";

/**
 * `DESCRIBE_DOM_SCRIPT` is an IIFE injected via Runtime.evaluate that walks the live
 * renderer DOM. The rest of the suite can only mock its CDP *response*, so this test
 * evals the real script against a hand-built mock DOM to lock in the visibility /
 * pruning rules — the part that broke describe on React Native Web (everything nested
 * under a zero-area display:contents box was pruned) and crashed it on pages with
 * DOM-clobbering forms. Mirrors test/debugger/component-tree-script.test.ts.
 *
 * The mock implements only the DOM surface the script reads: getBoundingClientRect,
 * getComputedStyle (display / visibility / opacity / overflow{,X,Y} / position, plus
 * whatever transform-like property a fixture sets, and a pseudo-element's own style),
 * client{Left,Top,Width,Height} and offset{Width,Height} (padding-box clipping),
 * offset{Left,Top,Parent} (legend layout), children,
 * childNodes (text, and <br> / comment nodes), localName/namespaceURI,
 * getAttribute/hasAttribute, open shadowRoot,
 * and a Range whose rect unions the element's own painted content with the still-laid-out
 * boxes of its descendants (everything but display:none) — so it reproduces the real
 * behaviour where a box-less wrapper's Range is non-zero purely from a visibility:hidden /
 * opacity:0 child, and returns zero only when an ancestor transform collapses the paint.
 */

const W = 1000;
const H = 1000;

class MockNode {}
class MockElement extends MockNode {}
class MockHTMLElement extends MockElement {}
class MockHTMLInputElement extends MockHTMLElement {}
class MockHTMLTextAreaElement extends MockHTMLElement {}
class MockHTMLImageElement extends MockHTMLElement {}
class MockSVGSVGElement extends MockElement {}
class MockHTMLSlotElement extends MockHTMLElement {
  // Like Chrome's, it throws on any other element.
  assignedNodes(this: Record<string, unknown>) {
    if (!(this instanceof MockHTMLSlotElement)) throw new TypeError("Illegal invocation");
    return this.__assigned ?? [];
  }
}

// The script reads childNodes / tagName / children through the native prototype getter
// (Object.getOwnPropertyDescriptor(proto, prop).get.call(el)) so a DOM-clobbering <form>
// can't shadow them. Mirror that here: expose each as a prototype accessor backed by a
// field, so a test can shadow the *public* property (see `clobberStructural`) while the
// prototype getter still returns the real value — exactly the real [LegacyOverrideBuiltins]
// behaviour the fix relies on. childNodes lives on Node.prototype, tagName/children on
// Element.prototype, matching where the script captures each getter. Like Chrome's, an
// Element.prototype getter throws on a non-element receiver (a text or comment node), and
// an HTMLElement.prototype one on an SVG element.
function defineNative(proto: object, prop: string, field: string): void {
  Object.defineProperty(proto, prop, {
    get(this: Record<string, unknown>) {
      if (
        (proto === MockElement.prototype && !(this instanceof MockElement)) ||
        (proto === MockHTMLElement.prototype && !(this instanceof MockHTMLElement))
      ) {
        throw new TypeError("Illegal invocation");
      }
      return this[field];
    },
    set(this: Record<string, unknown>, v: unknown) {
      this[field] = v;
    },
    configurable: true,
  });
}
defineNative(MockNode.prototype, "childNodes", "__childNodes");
defineNative(MockNode.prototype, "parentNode", "__parentNode");
Object.defineProperty(MockNode.prototype, "previousSibling", {
  get(this: Record<string, unknown>) {
    const kids = (this.__parentNode as { __childNodes?: unknown[] } | undefined)?.__childNodes;
    const i = kids ? kids.indexOf(this) : -1;
    return i > 0 ? kids![i - 1] : null;
  },
  configurable: true,
});
// A node belongs to the page's document unless a fixture gives it another.
Object.defineProperty(MockNode.prototype, "ownerDocument", {
  get(this: Record<string, unknown>) {
    return this.__ownerDocument ?? (globalThis as Record<string, unknown>).document;
  },
  set(this: Record<string, unknown>, v: unknown) {
    this.__ownerDocument = v;
  },
  configurable: true,
});
// nodeType too, so a test can clobber an element's public nodeType. The fixtures' text,
// CDATA and comment nodes are plain objects, which keep their own nodeType field.
Object.defineProperty(MockNode.prototype, "nodeType", {
  get(this: Record<string, unknown>) {
    return this instanceof MockNode ? this.__nodeType : this.nodeType;
  },
  set(this: Record<string, unknown>, v: unknown) {
    this.__nodeType = v;
  },
  configurable: true,
});
defineNative(MockElement.prototype, "tagName", "__tagName");
defineNative(MockElement.prototype, "localName", "__localName");
defineNative(MockElement.prototype, "namespaceURI", "__namespaceURI");
defineNative(MockElement.prototype, "children", "__children");
defineNative(MockElement.prototype, "shadowRoot", "__shadowRoot");
defineNative(MockElement.prototype, "assignedSlot", "__assignedSlot");
// Scroll-dimension getters live on Element.prototype too; the script captures their
// descriptor up front (so they must exist) and only reads them for overflow:auto/scroll.
defineNative(MockElement.prototype, "scrollHeight", "__scrollHeight");
defineNative(MockElement.prototype, "clientHeight", "__clientHeight");
defineNative(MockElement.prototype, "scrollWidth", "__scrollWidth");
defineNative(MockElement.prototype, "clientWidth", "__clientWidth");
defineNative(MockElement.prototype, "clientLeft", "__clientLeft");
defineNative(MockElement.prototype, "clientTop", "__clientTop");
defineNative(MockElement.prototype, "scrollLeft", "__scrollLeft");
defineNative(MockElement.prototype, "scrollTop", "__scrollTop");
defineNative(MockHTMLElement.prototype, "offsetWidth", "__offsetWidth");
defineNative(MockHTMLElement.prototype, "offsetHeight", "__offsetHeight");
defineNative(MockHTMLElement.prototype, "offsetLeft", "__offsetLeft");
defineNative(MockHTMLElement.prototype, "offsetTop", "__offsetTop");
defineNative(MockHTMLElement.prototype, "offsetParent", "__offsetParent");
// getAttribute / hasAttribute / getBoundingClientRect are methods on Element.prototype.
// The script invokes them via the captured `Element.prototype.X` so a [LegacyOverrideBuiltins]
// form can't shadow them to a control element (which would crash with "not a function").
// Back them with per-element fields, mirroring the real DOM. Assigned through a cast
// because the bare mock classes declare no DOM members.
const elementProto = MockElement.prototype as unknown as Record<string, unknown>;
elementProto.getAttribute = function (this: Record<string, unknown>, n: string) {
  const a = (this.__attrs as Record<string, string>) ?? {};
  return n in a ? a[n] : null;
};
elementProto.hasAttribute = function (this: Record<string, unknown>, n: string) {
  return n in ((this.__attrs as Record<string, string>) ?? {});
};
// Hit testing: the elements of a tree whose `painted` rect holds the point, the last in
// tree order on top. A shadow root's own tree is separate: like Chrome's, the document
// returns its host wherever that tree paints, never the tree's nodes.
const paints = (n: Record<string, unknown>, x: number, y: number) => {
  const p = n.__painted as Rect | undefined;
  return !!p && x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h;
};
function paintedAt(nodes: unknown[], x: number, y: number): unknown[] {
  const hits: unknown[] = [];
  const visit = (n: Record<string, unknown>) => {
    const sr = n.__shadowRoot as { children: unknown[] } | null | undefined;
    if (paints(n, x, y) || (sr && paintedAt(sr.children, x, y).length)) hits.push(n);
    for (const k of (n.__children as Record<string, unknown>[]) ?? []) visit(k);
  };
  for (const n of nodes) visit(n as Record<string, unknown>);
  return hits.reverse();
}
const nodeProto = MockNode.prototype as unknown as Record<string, unknown>;
nodeProto.contains = function (this: Record<string, unknown>, other: unknown): boolean {
  if (other === this) return true;
  return ((this.__children as Record<string, unknown>[]) ?? []).some((k) =>
    (nodeProto.contains as (o: unknown) => boolean).call(k, other)
  );
};
// The element with an id among nodes and their descendants, by the backing __children
// (the real children, unaffected by any structural clobber), not crossing into shadow trees.
function elementWithId(nodes: unknown[], id: string): unknown {
  for (const n of nodes as Record<string, unknown>[]) {
    if (((n.__attrs as Record<string, string>) ?? {}).id === id) return n;
    const found = elementWithId((n.__children as unknown[]) ?? [], id);
    if (found) return found;
  }
  return null;
}
class MockDocument {
  getElementById(this: { documentElement: unknown }, id: string): unknown {
    return elementWithId([this.documentElement], id);
  }
  createElementNS(ns: string, tag: string): MockElement {
    const svg = ns === "http://www.w3.org/2000/svg";
    const made: Record<string, typeof MockElement> = svg
      ? { svg: MockSVGSVGElement }
      : {
          input: MockHTMLInputElement,
          textarea: MockHTMLTextAreaElement,
          img: MockHTMLImageElement,
          slot: MockHTMLSlotElement,
        };
    return new (made[tag] ?? (svg ? MockElement : MockHTMLElement))();
  }
  elementsFromPoint(this: { documentElement: unknown }, x: number, y: number): unknown[] {
    return paintedAt([this.documentElement], x, y);
  }
  elementFromPoint(this: { documentElement: unknown }, x: number, y: number): unknown {
    return paintedAt([this.documentElement], x, y)[0] ?? null;
  }
}
// The browser's globals of those names, which a page's own can replace.
const builtins = {
  Node: MockNode,
  Element: MockElement,
  HTMLElement: MockHTMLElement,
  HTMLInputElement: MockHTMLInputElement,
  HTMLTextAreaElement: MockHTMLTextAreaElement,
  HTMLImageElement: MockHTMLImageElement,
  SVGSVGElement: MockSVGSVGElement,
  HTMLSlotElement: MockHTMLSlotElement,
  Document: MockDocument,
};
// A node in a shadow tree carries that root as __root.
nodeProto.getRootNode = function (this: Record<string, unknown>) {
  return this.__root ?? (globalThis as Record<string, unknown>).document;
};
// Matches only the fixture's top-layer pseudo-class and throws on any other, as a
// Chromium does on a pseudo-class it lacks.
elementProto.matches = function (this: Record<string, unknown>, sel: string) {
  if (sel === ":disabled") return this.__disabledState === true;
  if (sel !== this.__topLayer) throw new SyntaxError(`unsupported selector ${sel}`);
  return true;
};
const domRect = (r: Rect) => ({
  left: r.x,
  top: r.y,
  right: r.x + r.w,
  bottom: r.y + r.h,
  width: r.w,
  height: r.h,
});
elementProto.getBoundingClientRect = function (this: Record<string, unknown>) {
  return domRect(this.__rect as Rect);
};
// One box per line of a wrapped inline element (the fixture's lines), else the border box.
elementProto.getClientRects = function (this: Record<string, unknown>) {
  return ((this.__lines as Rect[] | undefined) ?? [this.__rect as Rect]).map(domRect);
};

type Rect = { x: number; y: number; w: number; h: number };
type Opts = {
  tag?: string;
  text?: string;
  rect?: Rect;
  // client{Left,Top,Width,Height}: border-left/top and the padding box minus scrollbars
  client?: { left: number; top: number; width: number; height: number };
  // Untransformed border-box size (by default the rect's), and position from the padding
  // edge of offsetParent.
  offset?: { width: number; height: number; left?: number; top?: number };
  scrollSize?: { width: number; height: number }; // scrollWidth / scrollHeight
  scrolled?: { left: number; top: number }; // scrollLeft / scrollTop
  svg?: boolean; // an Element in the SVG namespace
  outerSvg?: boolean; // an outermost <svg> element
  // A nested <svg>: its viewport in the parent's user space, mapped by the parent's
  // screen CTM [a, b, c, d, e, f].
  nestedSvg?: { viewport: Rect; ctm: number[] };
  topLayer?: string; // the pseudo-class (":modal", ...) that puts it in the top layer
  disabledState?: boolean; // matches :disabled (a disabled control, or one in a disabled fieldset)
  painted?: Rect; // where document.elementsFromPoint hits it
  content?: Rect | null; // painted extent of own inline content (Range)
  lines?: Rect[]; // getClientRects: the line boxes of a wrapped inline element
  style?: Record<string, string>;
  attrs?: Record<string, string>;
  children?: MockElement[];
  shadow?: MockElement[]; // open shadow root children (walker pierces these)
  clobber?: boolean; // set .title/.id to non-string objects (DOM-clobbering)
  clobberStructural?: boolean; // shadow .children/.childNodes/.tagName with named controls (LegacyOverrideBuiltins)
  clobberAccessors?: boolean; // shadow getAttribute/hasAttribute/getBoundingClientRect/shadowRoot with a control element
};

function el(opts: Opts = {}): MockElement {
  const node = (
    opts.nestedSvg || opts.outerSvg
      ? new MockSVGSVGElement()
      : opts.svg
        ? new MockElement()
        : new MockHTMLElement()
  ) as MockElement & Record<string, unknown>;
  if (opts.svg || opts.nestedSvg || opts.outerSvg) node.namespaceURI = "http://www.w3.org/2000/svg";
  if (opts.nestedSvg) {
    const { viewport: v, ctm } = opts.nestedSvg;
    const len = (value: number) => ({ animVal: { value } });
    Object.assign(node, { x: len(v.x), y: len(v.y), width: len(v.w), height: len(v.h) });
    const [a, b, c, d, e, f] = ctm;
    node.ownerSVGElement = {};
    node.parentNode = { getScreenCTM: () => ({ a, b, c, d, e, f }) };
  }
  const rect = opts.rect ?? { x: 0, y: 0, w: 100, h: 20 };
  node.tagName = (opts.tag ?? "div").toUpperCase();
  node.localName = opts.tag ?? "div";
  if (!(opts.svg || opts.nestedSvg || opts.outerSvg)) {
    node.namespaceURI = "http://www.w3.org/1999/xhtml";
  }
  // Backing fields read by the Element.prototype getAttribute/hasAttribute/
  // getBoundingClientRect methods defined above (the script reads them via the prototype).
  node.__nodeType = 1;
  node.__attrs = opts.attrs ?? {};
  node.__rect = rect;
  node.__topLayer = opts.topLayer;
  node.__disabledState = opts.disabledState;
  node.__painted = opts.painted;
  node.__lines = opts.lines;
  if (opts.client) {
    node.__clientLeft = opts.client.left;
    node.__clientTop = opts.client.top;
    node.__clientWidth = opts.client.width;
    node.__clientHeight = opts.client.height;
  }
  node.__offsetWidth = opts.offset?.width ?? rect.w;
  node.__offsetHeight = opts.offset?.height ?? rect.h;
  node.__offsetLeft = opts.offset?.left;
  node.__offsetTop = opts.offset?.top;
  // Like a real element's, its scroll size is at least its box when nothing overflows.
  node.__scrollWidth = opts.scrollSize?.width ?? rect.w;
  node.__scrollHeight = opts.scrollSize?.height ?? rect.h;
  node.__scrollLeft = opts.scrolled?.left ?? 0;
  node.__scrollTop = opts.scrolled?.top ?? 0;
  node.children = opts.children ?? [];
  // The text node carries the element's own painted-text rect (`content`) so a Range
  // over just this text node measures the own-text extent — matching the real browser,
  // where selectNodeContents(textNode) spans the text and NOT sibling element boxes.
  node.childNodes = opts.text
    ? [{ nodeType: 3, nodeValue: opts.text, __content: opts.content ?? null }]
    : [];
  // An open shadow root is a DocumentFragment exposing `.children`; the walker reads
  // `getShadowRoot.call(el)` then iterates `shadow.children`. null unless a fixture sets it.
  if (opts.shadow) {
    // Like Chrome's, it lists the outer tree's hits below its own tree's nodes, the host
    // among them only where its own box is hit.
    const outerHits = (x: number, y: number) => {
      const outer = (nodeProto.getRootNode as () => Record<string, unknown>).call(node);
      const hits = (
        outer.nodeType === 9
          ? MockDocument.prototype.elementsFromPoint.call(outer as never, x, y)
          : (outer.elementsFromPoint as (x: number, y: number) => unknown[])(x, y)
      ) as unknown[];
      return hits.filter((n) => n !== node || paints(node, x, y));
    };
    let hitTests = 0;
    const shadowRoot = {
      nodeType: 11,
      host: node,
      children: opts.shadow,
      __childNodes: opts.shadow,
      getElementById: (id: string) => elementWithId(opts.shadow!, id),
      elementsFromPoint: (x: number, y: number) => {
        // A script hit-testing one point over and over would otherwise hang the suite.
        if (++hitTests > 10_000) throw new Error("hit-tested a shadow root without end");
        return [...paintedAt(opts.shadow!, x, y), ...outerHits(x, y)];
      },
      elementFromPoint: (x: number, y: number) =>
        paintedAt(opts.shadow!, x, y)[0] ?? outerHits(x, y)[0] ?? null,
    };
    const own = (n: Record<string, unknown>, parent: unknown) => {
      n.__root = shadowRoot;
      if (n.__parentNode === undefined) n.__parentNode = parent;
      for (const k of (n.__children as Record<string, unknown>[]) ?? []) own(k, n);
    };
    for (const k of opts.shadow) own(k as unknown as Record<string, unknown>, shadowRoot);
    node.shadowRoot = shadowRoot;
  } else {
    node.shadowRoot = null;
  }
  (node as Record<string, unknown>).__content = opts.content ?? null;
  if (opts.clobber) {
    // simulate a <form> whose named control shadows the .title / .id properties
    node.title = node;
    node.id = node;
  }
  if (opts.clobberStructural) {
    // simulate a <form> with [LegacyOverrideBuiltins] whose controls are named
    // children / childNodes / tagName: the public property returns the control element
    // (not iterable / not a string), while the native prototype getter still returns the
    // real DOM value (preserved in the backing fields set above).
    const kids = opts.children ?? [];
    Object.defineProperty(node, "children", { value: kids[0], configurable: true });
    Object.defineProperty(node, "childNodes", { value: kids[1], configurable: true });
    Object.defineProperty(node, "tagName", { value: kids[2], configurable: true });
  }
  if (opts.clobberAccessors) {
    // simulate a <form> whose controls are named getAttribute / hasAttribute /
    // getBoundingClientRect / shadowRoot: each public member returns a control element,
    // so a direct el.getAttribute(...) throws "not a function" and a direct el.shadowRoot
    // read would re-walk the control's children (duplicating the subtree). The script must
    // route every one of these through the captured Element.prototype accessor.
    const ctrl = (opts.children ?? [])[0];
    for (const m of ["getAttribute", "hasAttribute", "getBoundingClientRect", "shadowRoot"]) {
      Object.defineProperty(node, m, { value: ctrl, configurable: true });
    }
  }
  const baseStyle: Record<string, string> = {
    display: "block",
    visibility: "visible",
    opacity: "1",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
    position: "static",
    cssFloat: "none",
    writingMode: "horizontal-tb",
    columnCount: "auto",
    columnWidth: "auto",
  };
  const s = { ...baseStyle, ...(opts.style ?? {}) };
  if (opts.style?.overflow && !opts.style.overflowX) s.overflowX = opts.style.overflow;
  if (opts.style?.overflow && !opts.style.overflowY) s.overflowY = opts.style.overflow;
  (node as Record<string, unknown>).__style = s;
  return node;
}

// An <input> the script's `instanceof HTMLInputElement` branches recognise
// (accessibleName's placeholder/value fallbacks, isPassword, isChecked): built
// like el(), then re-prototyped onto the mock input class with the live
// .type/.value/.placeholder properties those branches read directly.
function inputEl(opts: Opts & { type?: string; value?: string; placeholder?: string }) {
  const node = el({ ...opts, tag: "input" }) as MockElement & Record<string, unknown>;
  Object.setPrototypeOf(node, MockHTMLInputElement.prototype);
  if (opts.type) node.type = opts.type;
  if (opts.value) node.value = opts.value;
  if (opts.placeholder) node.placeholder = opts.placeholder;
  return node;
}

// A <textarea>: `text` is its default text (the child text node), `value` the
// live value the user typed.
function textareaEl(opts: Opts & { value?: string; placeholder?: string }) {
  const node = el({ ...opts, tag: "textarea" }) as MockElement & Record<string, unknown>;
  Object.setPrototypeOf(node, MockHTMLTextAreaElement.prototype);
  if (opts.value) node.value = opts.value;
  if (opts.placeholder) node.placeholder = opts.placeholder;
  return node;
}

// The walker run() evaluates: describe's unless a test sets other limits (withLimits).
let scriptUnderTest = DESCRIBE_DOM_SCRIPT;
function withLimits<T>(limits: ChromiumWalkLimits, fn: () => T): T {
  scriptUnderTest = buildDescribeDomScript(limits);
  try {
    return fn();
  } finally {
    scriptUnderTest = DESCRIBE_DOM_SCRIPT;
  }
}

// `pageGlobals` are globals a page script defines, in scope while the script evaluates;
// `documentProps` are the document's own properties, as a named <form> shadows a method.
function run(
  rootChildren: MockElement[],
  body: MockElement = el({ tag: "body", rect: { x: 0, y: 0, w: W, h: H } }),
  rootStyle: Record<string, string> = {},
  compatMode = "CSS1Compat",
  pageGlobals: Record<string, unknown> = {},
  documentProps: Record<string, unknown> = {}
): { tree: unknown; truncated: boolean } {
  const root = el({
    tag: "html",
    rect: { x: 0, y: 0, w: W, h: H },
    style: rootStyle,
  }) as MockElement & Record<string, unknown>;
  if (rootChildren.length) (body as Record<string, unknown>).children = rootChildren;
  root.children = [body];
  // Every node knows its parent, as in a real DOM, unless a fixture set one.
  for (const stack: Record<string, unknown>[] = [root]; stack.length;) {
    const n = stack.pop()!;
    const kids = new Set([
      ...((n.__children as Record<string, unknown>[]) ?? []),
      ...((n.__childNodes as Record<string, unknown>[]) ?? []),
    ]);
    for (const k of kids) {
      if (k.__parentNode === undefined) k.__parentNode = n;
      stack.push(k);
    }
  }

  const g = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {
    ...Object.fromEntries(Object.keys(pageGlobals).map((k) => [k, g[k]])),
    window: g.window,
    document: g.document,
    ...Object.fromEntries(Object.keys(builtins).map((k) => [k, g[k]])),
  };
  g.window = {
    innerWidth: W,
    innerHeight: H,
    // Like Chrome's, it rejects a non-element (a document, text or comment node).
    // A pseudo-element's style is the fixture's __pseudo entry, else one generating nothing
    // that inherits the element's text-transform.
    getComputedStyle: (e: Record<string, unknown>, pseudo?: string) => {
      if (!(e instanceof MockElement)) throw new TypeError("parameter 1 is not of type 'Element'");
      if (!pseudo) return e.__style;
      const styles = (e.__pseudo as Record<string, unknown>) ?? {};
      const { textTransform } = e.__style as Record<string, string>;
      return (
        styles[pseudo] ?? {
          display: "inline",
          visibility: "visible",
          content: "none",
          textTransform,
        }
      );
    },
  };
  g.document = Object.assign(new MockDocument(), {
    nodeType: 9,
    documentElement: root,
    compatMode,
    createRange: () => {
      let target: Record<string, unknown> | null = null;
      return {
        selectNodeContents: (e: Record<string, unknown>) => {
          target = e;
        },
        // Over a text node: its painted text, one box (the fixture's content).
        getClientRects: () => {
          const r = target?.__content as Rect | null | undefined;
          return r ? [domRect(r)] : [];
        },
        // Model a real Range over selectNodeContents(el): the union of the element's own
        // painted inline content (__content) AND the layout boxes of its descendants that
        // still occupy layout — i.e. everything except display:none (visibility:hidden and
        // opacity:0 keep their box). This lets a fixture reproduce the real-browser case a
        // plain "return __content" mock could not: a box-less wrapper whose Range is
        // non-zero purely because an invisible child still lays out.
        getBoundingClientRect: () => {
          let box: { x: number; y: number; r: number; b: number } | null = null;
          const add = (r: Rect | null | undefined) => {
            if (!r || r.w <= 0 || r.h <= 0) return;
            box = box
              ? {
                  x: Math.min(box.x, r.x),
                  y: Math.min(box.y, r.y),
                  r: Math.max(box.r, r.x + r.w),
                  b: Math.max(box.b, r.y + r.h),
                }
              : { x: r.x, y: r.y, r: r.x + r.w, b: r.y + r.h };
          };
          add(target?.__content as Rect | null | undefined);
          const walkRects = (n: Record<string, unknown> | null | undefined) => {
            for (const c of (n?.__children as Record<string, unknown>[]) ?? []) {
              const st = (c.__style as Record<string, string>) ?? {};
              if (st.display === "none") continue; // display:none collapses layout
              add(c.__rect as Rect);
              walkRects(c);
            }
          };
          walkRects(target);
          if (!box) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
          const b = box as { x: number; y: number; r: number; b: number };
          return {
            left: b.x,
            top: b.y,
            right: b.r,
            bottom: b.b,
            width: b.r - b.x,
            height: b.b - b.y,
          };
        },
      };
    },
  });
  Object.assign(g.document as object, documentProps);
  (body as Record<string, unknown>).ownerDocument = g.document;
  root.parentNode = g.document;
  Object.assign(g, builtins, pageGlobals);
  try {
    const payload = (0, eval)(scriptUnderTest) as string;
    return JSON.parse(payload);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else g[k] = v;
    }
  }
}

function valuesOf(tree: unknown): string[] {
  const out: string[] = [];
  (function rec(n: Record<string, unknown> | null) {
    if (!n) return;
    if (typeof n.value === "string") out.push(n.value);
    for (const c of (n.children as Record<string, unknown>[]) ?? []) rec(c);
  })(tree as Record<string, unknown>);
  return out;
}

function identifiersOf(tree: unknown): string[] {
  const out: string[] = [];
  (function rec(n: Record<string, unknown> | null) {
    if (!n) return;
    if (typeof n.identifier === "string") out.push(n.identifier);
    for (const c of (n.children as Record<string, unknown>[]) ?? []) rec(c);
  })(tree as Record<string, unknown>);
  return out;
}

function rolesOf(tree: unknown): string[] {
  const out: string[] = [];
  (function rec(n: Record<string, unknown> | null) {
    if (!n) return;
    if (typeof n.role === "string") out.push(n.role);
    for (const c of (n.children as Record<string, unknown>[]) ?? []) rec(c);
  })(tree as Record<string, unknown>);
  return out;
}

function findById(tree: unknown, id: string): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  (function rec(n: Record<string, unknown> | null) {
    if (!n || found) return;
    if (n.identifier === id) {
      found = n;
      return;
    }
    for (const c of (n.children as Record<string, unknown>[]) ?? []) rec(c);
  })(tree as Record<string, unknown>);
  return found;
}

function countNodes(tree: unknown): number {
  let n = 0;
  (function rec(node: Record<string, unknown> | null) {
    if (!node) return;
    n++;
    for (const c of (node.children as Record<string, unknown>[]) ?? []) rec(c);
  })(tree as Record<string, unknown>);
  return n;
}

const ZERO = { x: 0, y: 0, w: 0, h: 0 };
const BOX = { x: 0, y: 100, w: 200, h: 30 };

afterEach(() => {
  // run() restores globals in its finally, nothing else to clean up.
});

describe("DESCRIBE_DOM_SCRIPT visibility rules", () => {
  it("surfaces content nested under a display:contents wrapper (the RNW bug)", () => {
    const { tree } = run([
      el({
        style: { display: "contents" },
        rect: ZERO,
        children: [el({ text: "CONTENTS", rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).toContain("CONTENTS");
  });

  it("surfaces content under a display:contents wrapper even at opacity:0 (opacity affects no box)", () => {
    const { tree } = run([
      el({
        style: { display: "contents", opacity: "0" },
        rect: ZERO,
        children: [el({ text: "CONTENTS0", rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).toContain("CONTENTS0");
  });

  it("still prunes a normal (boxed) opacity:0 subtree", () => {
    const { tree } = run([
      el({
        style: { opacity: "0" },
        rect: { x: 0, y: 0, w: 200, h: 200 },
        children: [el({ text: "INVISIBLE", rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).not.toContain("INVISIBLE");
  });

  it("surfaces an absolutely-positioned child of a zero-height overflow:visible wrapper", () => {
    const { tree } = run([
      el({
        rect: { x: 0, y: 100, w: 1000, h: 0 },
        children: [el({ text: "DROPDOWN", rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).toContain("DROPDOWN");
  });

  it("keeps pruning a zero-area box that clips its overflow (collapsed content)", () => {
    const { tree } = run([
      el({
        rect: ZERO,
        style: { overflow: "hidden" },
        children: [el({ text: "CLIPPED", rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).not.toContain("CLIPPED");
  });

  it("prunes a box-less leaf whose painted content is also zero-area (transform: scale(0))", () => {
    const { tree } = run([el({ text: "SCALE0", rect: ZERO, content: null })]);
    expect(valuesOf(tree)).not.toContain("SCALE0");
  });

  it("surfaces a box-less leaf whose text actually paints (overflowing / contents text)", () => {
    const { tree } = run([
      el({ text: "OVERFLOWTEXT", rect: ZERO, content: { x: 0, y: 50, w: 80, h: 15 } }),
    ]);
    expect(valuesOf(tree)).toContain("OVERFLOWTEXT");
  });

  it("does not crash and ignores DOM-clobbered .title / .id (uses getAttribute)", () => {
    let result: { tree: unknown } | undefined;
    expect(() => {
      result = run([
        el({
          text: "CLOBBER",
          rect: BOX,
          clobber: true,
          attrs: { title: "realtitle", id: "realid" },
        }),
      ]);
    }).not.toThrow();
    const tree = JSON.stringify(result!.tree);
    expect(tree).toContain("realid");
    expect(valuesOf(result!.tree)).toContain("CLOBBER");
  });

  it("does not crash on a <form> whose controls clobber children/childNodes/tagName (LegacyOverrideBuiltins)", () => {
    // Named controls shadow the form's inherited DOM properties: el.children returns a
    // single control (not iterable), el.childNodes / el.tagName likewise return elements.
    // Reading any of them directly aborts the whole walk; the fix routes through the
    // native prototype getter, so the form and its controls still surface.
    const fieldChildren = el({
      tag: "input",
      attrs: { name: "children", id: "field-children" },
      rect: { x: 0, y: 100, w: 200, h: 20 },
    });
    const fieldChildNodes = el({
      tag: "input",
      attrs: { name: "childNodes", id: "field-childnodes" },
      rect: { x: 0, y: 130, w: 200, h: 20 },
    });
    const fieldTagName = el({
      tag: "input",
      attrs: { name: "tagName", id: "field-tagname" },
      rect: { x: 0, y: 160, w: 200, h: 20 },
    });
    let result: { tree: unknown } | undefined;
    expect(() => {
      result = run([
        el({
          tag: "form",
          rect: { x: 0, y: 100, w: 200, h: 100 },
          children: [fieldChildren, fieldChildNodes, fieldTagName],
          clobberStructural: true,
        }),
      ]);
    }).not.toThrow();
    const serialized = JSON.stringify(result!.tree);
    expect(serialized).toContain("field-children");
    expect(serialized).toContain("field-childnodes");
    expect(serialized).toContain("field-tagname");
  });

  it("does not crash (or duplicate) on a <form> clobbering getAttribute/getBoundingClientRect/hasAttribute/shadowRoot", () => {
    // A <form> whose controls are named getAttribute / getBoundingClientRect /
    // hasAttribute reproduced "TypeError: el.X is not a function" on real Chrome (each
    // shadows the inherited method to a control element); a control named shadowRoot made
    // the walker re-walk the control's children and duplicate the subtree. The fix routes
    // all of these through the captured Element.prototype accessor.
    const inner = el({
      tag: "input",
      attrs: { id: "deep-inner" },
      rect: { x: 0, y: 130, w: 200, h: 20 },
    });
    const fieldset = el({
      tag: "fieldset",
      attrs: { id: "fs", name: "shadowRoot" },
      rect: { x: 0, y: 110, w: 200, h: 40 },
      children: [inner],
    });
    let result: { tree: unknown } | undefined;
    expect(() => {
      result = run([
        el({
          tag: "form",
          attrs: { id: "clobber-form" },
          rect: { x: 0, y: 100, w: 200, h: 60 },
          children: [fieldset],
          clobberAccessors: true,
        }),
      ]);
    }).not.toThrow();
    const serialized = JSON.stringify(result!.tree);
    // The form's own id is read via the prototype getAttribute despite the clobber.
    expect(serialized).toContain("clobber-form");
    // The child still surfaces — exactly once (the shadowRoot clobber must not re-walk it).
    expect(serialized).toContain("deep-inner");
    expect((serialized.match(/deep-inner/g) || []).length).toBe(1);
  });

  it("reads an aria-labelledby target whose form clobbers childNodes", () => {
    // accessibleName resolves aria-labelledby via getElementById, then walks the target's
    // childNodes. A <form id="lbl"> with a control named "childNodes" shadows the
    // inherited getter, so a direct read returns the control and loses the label.
    const control = el({
      tag: "input",
      attrs: { id: "cn", name: "childNodes" },
      rect: { x: 0, y: 200, w: 100, h: 20 },
    });
    const labelForm = el({
      tag: "form",
      attrs: { id: "lbl" },
      text: "Real Label",
      rect: { x: 0, y: 200, w: 200, h: 20 },
      children: [control],
    });
    Object.defineProperty(labelForm, "childNodes", { value: control, configurable: true });
    const labelled = el({
      tag: "div",
      attrs: { "id": "labelled", "aria-labelledby": "lbl" },
      rect: BOX,
      children: [el({ text: "BODY", rect: BOX })],
    });
    let result: { tree: unknown } | undefined;
    expect(() => {
      result = run([labelled, labelForm]);
    }).not.toThrow();
    expect(findById(result!.tree, "labelled")!.label).toBe("Real Label");
  });

  it("reads a form aria-labelledby target whose control clobbers parentNode", () => {
    // A direct read would reach the control (an <input type=hidden>, display:none) and treat
    // the rendered form as hidden, reading the <br> under its display:none span as a space.
    const control = el({ tag: "input", attrs: { name: "parentNode" }, style: { display: "none" } });
    const gone = el({ tag: "span", rect: ZERO, style: { display: "none" } }) as MockElement &
      Record<string, unknown>;
    gone.childNodes = [Object.assign(el({ tag: "br", rect: ZERO }), { nodeType: 1 })];
    const form = el({ tag: "form", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
      Record<string, unknown>;
    form.childNodes = [
      { nodeType: 3, nodeValue: "Save" },
      Object.assign(gone, { nodeType: 1 }),
      { nodeType: 3, nodeValue: "draft" },
      Object.assign(control, { nodeType: 1 }),
    ];
    Object.assign(form, { nodeType: 1, parentNode: { nodeType: 9 } });
    Object.defineProperty(form, "parentNode", { value: control, configurable: true });
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, form]);
    expect(findById(tree, "btn")!.label).toBe("Savedraft");
  });

  it("reads a deeply nested aria-labelledby target without overflowing the stack", () => {
    let inner = el({ tag: "span", text: "deep", rect: BOX }) as MockElement &
      Record<string, unknown>;
    for (let i = 0; i < 50000; i++) {
      const wrap = el({ tag: "span", rect: BOX }) as MockElement & Record<string, unknown>;
      wrap.childNodes = [Object.assign(inner, { nodeType: 1 })];
      inner = wrap;
    }
    (inner.__attrs as Record<string, string>).id = "lbl";
    // Reachable only through getElementById: walk() would stop at MAX_DEPTH anyway.
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, el({ rect: BOX, children: [inner] })]);
    expect(findById(tree, "btn")!.label).toBe("deep");
  });

  it("keeps CDATA text and skips comments in an aria-labelledby target, as textContent does", () => {
    // React SSR puts <!-- --> markers between text nodes.
    const label = el({ tag: "span", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
      Record<string, unknown>;
    label.childNodes = [
      { nodeType: 3, nodeValue: "Save " },
      { nodeType: 8, nodeValue: "$" },
      { nodeType: 4, nodeValue: "my" },
      { nodeType: 3, nodeValue: " draft" },
    ];
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, label]);
    expect(findById(tree, "btn")!.label).toBe("Save my draft");
  });

  it("reads a nested form that clobbers nodeType in an aria-labelledby target", () => {
    const control = el({ tag: "input", attrs: { name: "nodeType" }, rect: BOX });
    const form = Object.assign(el({ tag: "form", text: "my", rect: BOX }), { nodeType: 1 });
    Object.defineProperty(form, "nodeType", { value: control, configurable: true });
    const label = el({ tag: "span", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
      Record<string, unknown>;
    label.childNodes = [
      { nodeType: 3, nodeValue: "Save " },
      form,
      { nodeType: 3, nodeValue: " draft" },
    ];
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, label]);
    expect(findById(tree, "btn")!.label).toBe("Save my draft");
  });

  it("reads a <br> in an aria-labelledby target as a space", () => {
    const label = el({ tag: "span", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
      Record<string, unknown>;
    const br = Object.assign(el({ tag: "br", rect: ZERO }), { nodeType: 1 });
    const bold = Object.assign(el({ tag: "b", text: "draft", rect: BOX }), { nodeType: 1 });
    label.childNodes = [{ nodeType: 3, nodeValue: "Save" }, br, bold];
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, label]);
    expect(findById(tree, "btn")!.label).toBe("Save draft");
  });

  it("reads an aria-labelledby target as Chrome names it, not as its textContent", () => {
    const child = (
      tag: string,
      text: string,
      style: Record<string, string> = {},
      attrs: Record<string, string> = {}
    ) =>
      Object.assign(el({ tag, text, rect: BOX, style: { display: "inline", ...style }, attrs }), {
        nodeType: 1,
      });
    const label = el({ tag: "span", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
      Record<string, unknown>;
    Object.assign(label, { nodeType: 1, parentNode: { nodeType: 9 } });
    label.childNodes = [
      { nodeType: 3, nodeValue: "Plan" },
      child("p", "Pro", { display: "block" }),
      child("span", "HIDDEN", { display: "none" }),
      child("span", "INVISIBLE", { visibility: "hidden" }),
      child("span", "IGNORED", {}, { "aria-hidden": "true" }),
      child("script", "var q = 1", { display: "none" }),
      child("style", ".z{}", { display: "none" }),
      child("b", "monthly"),
      child("span", "inner", {}, { "aria-label": "billed" }),
      child("img", "", { display: "inline-block" }, { alt: "now" }),
      child("span", "kept", {}, { "aria-label": "  " }),
      child("span", "plain", {}, { alt: "not-an-image" }),
      { nodeType: 3, nodeValue: " end" },
    ];
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, label]);
    expect(findById(tree, "btn")!.label).toBe("Plan Pro monthly billed now keptplain end");
  });

  // A span target labelling a button, holding `kids`.
  const labelledBy = (
    kids: unknown[],
    style: Record<string, string> = { display: "inline" },
    attrs: Record<string, string> = {}
  ) => {
    const label = el({
      tag: "span",
      rect: BOX,
      attrs: { id: "lbl", ...attrs },
      style,
    }) as MockElement & Record<string, unknown>;
    Object.assign(label, { nodeType: 1, parentNode: { nodeType: 9 } });
    label.childNodes = kids;
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    return findById(run([button, label]).tree, "btn")!.label;
  };
  const elementNode = (tag: string, kids: unknown[], fields: Record<string, unknown> = {}) => {
    const style = { display: tag === "span" ? "inline" : "inline-block" };
    const node = el({ tag, rect: BOX, style }) as MockElement & Record<string, unknown>;
    Object.assign(node, { nodeType: 1, ...fields });
    node.childNodes = kids;
    return node;
  };
  const text = (nodeValue: string) => ({ nodeType: 3, nodeValue });

  it("parts words around an element unless it is a non-atomic inline box", () => {
    const styled = (display: string, kids: unknown[]) => {
      const node = elementNode("span", kids);
      (node.__style as Record<string, string>).display = display;
      return node;
    };
    for (const display of ["inline", "ruby", "ruby-text", "inline list-item"]) {
      expect(labelledBy([text("a"), styled(display, [text("b")]), text("c")]), display).toBe("abc");
    }
    for (const display of [
      "inline-block",
      "inline-flex",
      "inline-table",
      "inline flow-root list-item",
      "block ruby",
      "list-item",
      "contents",
      "math",
    ]) {
      expect(labelledBy([text("a"), styled(display, [text("b")]), text("c")]), display).toBe(
        "a b c"
      );
    }
    // <ruby>漢<rp>(</rp><rt>kan</rt><rp>)</rp></ruby>, with the UA's displays.
    const ruby = styled("ruby", [
      text("漢"),
      styled("none", [text("(")]),
      styled("ruby-text", [text("kan")]),
      styled("none", [text(")")]),
    ]);
    expect(labelledBy([text("東京"), ruby, text("字")])).toBe("東京漢kan字");
  });

  it("reads an embedded select's chosen options, not all of its options", () => {
    const small = elementNode("option", [text("Small")], { label: "Small" });
    const large = elementNode("option", [text("Large")], { label: "Large" });
    const size = elementNode("select", [small, large], { selectedOptions: [large] });
    expect(labelledBy([text("Size"), size, text("end")])).toBe("Size Large end");
    const both = elementNode("select", [small, large], { selectedOptions: [small, large] });
    expect(labelledBy([text("Size"), both, text("end")])).toBe("Size Small Large end");
    const none = elementNode("select", [small, large], { selectedOptions: [] });
    expect(labelledBy([text("Size"), none, text("end")])).toBe("Size end");
  });

  it("reads a select outside the HTML namespace by its content", () => {
    // The HTML parser keeps <math><select> and <svg><select> in the foreign namespace.
    const namespaceURI = "http://www.w3.org/1998/Math/MathML";
    const option = elementNode("option", [text("Opt")], { namespaceURI });
    const select = elementNode("select", [option], { namespaceURI });
    expect(labelledBy([text("Pick"), select, text("end")])).toBe("Pick Opt end");
  });

  it("reads an embedded textarea's live value, else its aria-label, title or placeholder", () => {
    const area = (value: string, placeholder: string, attrs: Record<string, string> = {}) => {
      const node = elementNode("textarea", [text("default")], { value, placeholder });
      node.__attrs = attrs;
      return labelledBy([text("Qty"), node, text("items")]);
    };
    expect(area("typed", "hint", { "aria-label": "AL" })).toBe("Qty typed items");
    expect(area("", "hint", { "aria-label": "AL", "title": "Ti" })).toBe("Qty AL items");
    expect(area("", "hint", { "aria-label": " ", "title": "Ti" })).toBe("Qty Ti items");
    expect(area("", "hint")).toBe("Qty hint items");
    expect(area("", "")).toBe("Qty items");
  });

  it("reads an embedded input as Chrome does: a text field's value, a password's as bullets", () => {
    const input = (type: string, fields = {}, attrs: Record<string, string> = {}) => {
      const node = elementNode("input", [], { type, value: "", placeholder: "", ...fields });
      Object.setPrototypeOf(node, MockHTMLInputElement.prototype);
      node.__attrs = attrs;
      return labelledBy([text("Pre"), node, text("post")]);
    };
    for (const type of ["text", "search", "email", "url", "tel", "number"]) {
      expect(input(type, { value: "Typed" }, { "aria-label": "AL" }), type).toBe("Pre Typed post");
    }
    expect(input("text", { placeholder: "Ph" }, { "aria-label": "AL", "title": "Ti" })).toBe(
      "Pre AL post"
    );
    expect(input("text", { placeholder: "Ph" }, { title: "Ti" })).toBe("Pre Ti post");
    expect(input("text", { placeholder: "Ph" }, { "aria-label": " " })).toBe("Pre Ph post");
    expect(input("text", { placeholder: " " })).toBe("Pre post");
    // One bullet per UTF-16 code unit.
    expect(input("password", { value: "a\u{1F600}\u00e9" }, { "aria-label": "AL" })).toBe(
      "Pre \u2022\u2022\u2022\u2022 post"
    );
    expect(input("password", { placeholder: "Ph" }, { title: "Ti" })).toBe("Pre Ti post");
    // A button input reads its aria-label, else its value, else its title.
    for (const type of ["button", "submit", "reset"]) {
      expect(input(type, { value: "Go" }, { title: "Ti" }), type).toBe("Pre Go post");
      expect(input(type, { value: "Go" }, { "aria-label": "AL" }), type).toBe("Pre AL post");
      expect(input(type, {}, { title: "Ti" }), type).toBe("Pre Ti post");
    }
    expect(input("image", { value: "Go" }, { alt: "Alt", title: "Ti" })).toBe("Pre Alt post");
    expect(input("image", { value: "Go" }, { title: "Ti" })).toBe("Pre Go post");
    // Any other input reads only its aria-label or title.
    for (const type of ["checkbox", "radio", "color"]) {
      expect(input(type, { value: "on" }), type).toBe("Pre post");
      expect(input(type, { value: "on" }, { title: "Ti" }), type).toBe("Pre Ti post");
    }
    // The target's text-transform does not case a value.
    const typed = elementNode("input", [], { type: "text", value: "typed", placeholder: "" });
    const upper = { display: "inline", textTransform: "uppercase" };
    expect(labelledBy([text("Pre"), typed, text("post")], upper)).toBe("PRE typed POST");
  });

  it("reads a target that is itself a select, textarea or input by what it shows", () => {
    const label = (tag: string, fields: Record<string, unknown>, attrs = {}) => {
      const target = el({ tag, rect: BOX, attrs: { id: "lbl", ...attrs } }) as MockElement &
        Record<string, unknown>;
      Object.assign(target, { nodeType: 1, parentNode: { nodeType: 9 }, ...fields });
      target.childNodes = [text("default")];
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      return findById(run([button, target]).tree, "btn")!.label;
    };
    expect(label("select", { selectedOptions: [{ label: "Large" }] })).toBe("Large");
    expect(label("progress", { value: 3 }, { value: "3" })).toBe("3");
    expect(label("meter", { value: 0.4, min: 0, max: 1 })).toBe("0.4");
    expect(label("textarea", { value: "typed", placeholder: "" })).toBe("typed");
    expect(label("textarea", { value: "typed", placeholder: "" }, { "aria-label": "Named" })).toBe(
      "typed"
    );
    expect(label("input", { type: "text", value: "Typed", placeholder: "" })).toBe("Typed");
    expect(label("input", { type: "range", valueAsNumber: 3 })).toBe("3");
    // A field labelled by itself reads its own value too.
    const field = inputEl({
      type: "text",
      value: "Typed",
      rect: BOX,
      attrs: { "id": "t", "aria-labelledby": "t lab" },
    });
    const lab = el({ tag: "span", text: "Lab", rect: BOX, attrs: { id: "lab" } });
    expect(findById(run([field, lab]).tree, "t")!.label).toBe("Typed Lab");
  });

  it("reads the control being named in its own target as no embedded control, as Chrome does", () => {
    const control = (tag: string, fields: Record<string, unknown>, attrs = {}) => {
      const node = el({ tag, rect: BOX, attrs: { id: "t", ...attrs } }) as MockElement &
        Record<string, unknown>;
      if (tag === "input") Object.setPrototypeOf(node, MockHTMLInputElement.prototype);
      Object.assign(node, { placeholder: "", ...fields });
      return node;
    };
    // The control inside the target it names itself by, beside a button the target names.
    const inside = (ctl: MockElement & Record<string, unknown>) => {
      (ctl.__attrs as Record<string, string>)["aria-labelledby"] = "l";
      const label = el({
        tag: "span",
        rect: BOX,
        attrs: { id: "l" },
        children: [ctl],
      }) as MockElement & Record<string, unknown>;
      label.childNodes = [text("Name "), ctl, text(" end")];
      const other = el({ tag: "button", rect: BOX, attrs: { "id": "b", "aria-labelledby": "l" } });
      const { tree } = run([label, other]);
      return [findById(tree, "t")!.label, findById(tree, "b")!.label];
    };
    const field = (fields: Record<string, unknown>, attrs = {}) =>
      control("input", { type: "text", ...fields }, attrs);
    expect(inside(field({ value: "Bob" }))).toEqual(["Name end", "Name Bob end"]);
    expect(inside(field({ value: "Bob" }, { "aria-label": "Who" }))[0]).toBe("Name Who end");
    expect(inside(field({ value: "Bob", placeholder: "Ph" }, { title: "Ti" }))[0]).toBe(
      "Name Ti end"
    );
    expect(inside(field({ value: "Bob", placeholder: "Ph" }))[0]).toBe("Name Ph end");
    const password = field({ type: "password", value: "secret", placeholder: "Ph" });
    expect(inside(password)[0]).toBe("Name Ph end");
    const range = control("input", { type: "range", valueAsNumber: 3 });
    expect(inside(range)[0]).toBe("Name end");
    const small = el({ tag: "option", text: "Small", rect: BOX });
    const select = (attrs = {}) => {
      const node = control("select", { selectedOptions: [{ label: "Small" }] }, attrs);
      node.childNodes = [small];
      return node;
    };
    expect(inside(select())).toEqual(["Name end", "Name Small end"]);
    expect(inside(select({ title: "Ti" }))[0]).toBe("Name Ti end");
    const button = control("input", { type: "button", value: "Go" }, { title: "Ti" });
    expect(inside(button)[0]).toBe("Name Go end");
    // As the target itself, a text field reads its value only after its title and placeholder.
    const target = (ctl: MockElement & Record<string, unknown>) => {
      (ctl.__attrs as Record<string, string>)["aria-labelledby"] = "t lab";
      const lab = el({ tag: "span", text: "Lab", rect: BOX, attrs: { id: "lab" } });
      return findById(run([ctl, lab]).tree, "t")!.label;
    };
    expect(target(field({ value: "Typed" }))).toBe("Typed Lab");
    expect(target(field({ value: "Typed", placeholder: "Ph" }))).toBe("Ph Lab");
    expect(target(field({ value: "Typed", placeholder: "Ph" }, { title: "Ti" }))).toBe("Ti Lab");
    expect(target(field({ type: "password", value: "secret" }))).toBe(
      "\u2022\u2022\u2022\u2022\u2022\u2022 Lab"
    );
    expect(target(control("input", { type: "range", valueAsNumber: 3 }))).toBe("Lab");
    expect(target(select())).toBe("Lab");
  });

  it("names an embedded control by what it shows, over its own aria-label", () => {
    const area = elementNode("textarea", [], { value: "typed", placeholder: "" });
    area.__attrs = { "aria-label": "ignored" };
    expect(labelledBy([text("Qty"), area, text("items")])).toBe("Qty typed items");
  });

  it("reads an embedded range widget's value and a listbox's chosen options", () => {
    const widget = (attrs: Record<string, string>, kids: unknown[] = [text("s")]) => {
      const node = elementNode("div", kids);
      node.__attrs = attrs;
      return node;
    };
    const vol = (attrs: Record<string, string>) =>
      labelledBy([text("Vol"), widget(attrs), text("end")]);
    expect(vol({ "role": "slider", "aria-valuetext": "five", "aria-label": "L" })).toBe(
      "Vol five end"
    );
    expect(vol({ "role": "Slider", "aria-valuenow": "33.3333333" })).toBe("Vol 33.3333 end");
    expect(vol({ "role": "slider", "aria-valuenow": "150" })).toBe("Vol 100 end");
    expect(vol({ "role": "slider", "aria-valuenow": "5px", "aria-valuemin": "10" })).toBe(
      "Vol 10 end"
    );
    expect(vol({ "role": "slider", "aria-valuemin": "50" })).toBe("Vol 75 end");
    expect(vol({ "role": "spinbutton", "aria-valuenow": "-500" })).toBe("Vol -500 end");
    expect(vol({ "role": "meter", "aria-valuemin": "10" })).toBe("Vol 10 end");
    expect(vol({ "role": "slider", "aria-valuenow": "1234567", "aria-valuemax": "1e9" })).toBe(
      "Vol 1.23457e+6 end"
    );
    expect(vol({ "role": "spinbutton", "aria-valuenow": "12345678901" })).toBe(
      "Vol 1.23457e+10 end"
    );
    expect(vol({ "role": "slider", "aria-valuenow": "1.5e-10" })).toBe("Vol 1.50000e-10 end");
    expect(vol({ "role": "slider bogus", "aria-valuenow": "7" })).toBe("Vol 7 end");
    expect(vol({ "role": " slider", "aria-valuenow": "7" })).toBe("Vol 7 end");
    // The first token Chrome knows: not an unknown or abstract one.
    for (const role of ["foo slider", "WIDGET Slider", "range slider"]) {
      expect(vol({ role, "aria-valuenow": "7" }), role).toBe("Vol 7 end");
    }
    expect(vol({ "role": "button slider", "aria-valuenow": "7" })).toBe("Vol s end");
    expect(vol({ role: "progressbar" })).toBe("Vol s end");
    expect(vol({ "role": "slider", "aria-valuetext": "", "aria-valuenow": "7" })).toBe("Vol end");
    // A rendered <progress> or <meter> is one too, and never reads its content.
    const native = (
      tag: string,
      attrs: Record<string, string>,
      fields: Record<string, unknown>,
      target: Record<string, string> = { display: "inline" }
    ) => {
      const node = widget(attrs, [text("fallback")]);
      Object.assign(node, { localName: tag, ...fields });
      return labelledBy([text("a"), node, text("b")], target);
    };
    const progress = (attrs: Record<string, string>, value = 0) =>
      native("progress", attrs, { value });
    expect(progress({ value: "3" }, 3)).toBe("a 3 b");
    expect(progress({})).toBe("a b");
    expect(progress({ "aria-valuetext": "hm" })).toBe("a hm b");
    expect(progress({ "aria-valuenow": "80", "aria-valuemax": "50", "value": "3" }, 3)).toBe(
      "a 80 b"
    );
    expect(progress({ role: "bogus", value: "3" }, 3)).toBe("a 3 b");
    expect(progress({ role: "slider", value: "3" }, 3)).toBe("a 3 b");
    expect(progress({ role: "none", value: "3" }, 3)).toBe("a b");
    expect(progress({ "role": "img", "aria-label": "pic", "value": "3" }, 3)).toBe("a pic b");
    const meter = (attrs: Record<string, string>) =>
      native("meter", attrs, { value: 2.5, min: 1, max: 10 });
    expect(meter({})).toBe("a 2.5 b");
    expect(meter({ "aria-valuenow": "80" })).toBe("a 10 b");
    expect(meter({ "aria-valuenow": "80", "aria-valuemax": "50" })).toBe("a 50 b");
    expect(meter({ "aria-valuenow": "-5" })).toBe("a 1 b");
    expect(meter({ role: "progressbar" })).toBe("a 2.5 b");
    // An undisplayed one has no native value and reads its content.
    expect(native("progress", { value: "3" }, { value: 3 }, { display: "none" })).toBe(
      "a fallback b"
    );
    // A range input is one even undisplayed, its min and max 0 and 100 unless they parse.
    const range = (attrs: Record<string, string>, valueAsNumber = 50, target = {}) => {
      const node = widget(attrs, []);
      Object.assign(node, { localName: "input", type: "range", valueAsNumber });
      return labelledBy([text("a"), node, text("b")], { display: "inline", ...target });
    };
    expect(range({})).toBe("a 50 b");
    expect(range({ min: "10", max: "20" }, 15)).toBe("a 15 b");
    expect(range({ max: "1e7" }, 1234567)).toBe("a 1.23457e+6 b");
    expect(range({ "aria-valuetext": "Three" }, 3)).toBe("a Three b");
    expect(range({ "aria-valuenow": "700", "min": "10", "max": "20" })).toBe("a 20 b");
    expect(range({ "aria-valuenow": "70", "aria-valuemax": "50" })).toBe("a 50 b");
    expect(range({ "aria-valuenow": "-5", "min": "x" })).toBe("a 0 b");
    expect(range({ "aria-valuenow": "700", "max": "abc" })).toBe("a 100 b");
    const inverted = { "aria-valuemin": "0", "min": "150", "max": "120" };
    expect(range({ ...inverted, "aria-valuenow": "700" })).toBe("a 150 b");
    expect(range({ "aria-valuenow": "x", "min": "-10" })).toBe("a 0 b");
    expect(range({ "aria-valuemin": "60" }, 3)).toBe("a 3 b");
    for (const role of ["meter", "progressbar", "scrollbar", "spinbutton"]) {
      expect(range({ role }, 3), role).toBe("a 3 b");
    }
    expect(range({ role: "button" }, 3)).toBe("a b");
    expect(range({}, 3, { display: "none" })).toBe("a 3 b");

    const option = (name: string, attrs: Record<string, string>, style = {}) => {
      const node = widget({ role: "option", ...attrs }, [text(name)]);
      Object.assign(node.__style as Record<string, string>, style);
      return node;
    };
    const listbox = (...options: unknown[]) =>
      labelledBy([
        text("A"),
        widget({ "role": "listbox", "aria-label": "LB" }, options),
        text("B"),
      ]);
    expect(listbox(option("O1", { "aria-selected": "TRUE" }), option("O2", {}))).toBe("A O1 B");
    const inlineOption = option("O1", { "aria-selected": "true" }, { display: "inline" });
    const inlineListbox = elementNode("span", [inlineOption], {
      __attrs: { role: "listbox" },
    });
    expect(labelledBy([text("A"), inlineListbox, text("B")])).toBe("A O1 B");
    expect(listbox(option("O1", {}), option("O2", {}))).toBe("A LB B");
    // A hidden target reads its hidden content, but not its hidden chosen options.
    const hiddenListbox = (target: Record<string, string>, ...options: unknown[]) =>
      labelledBy(
        [text("A"), widget({ role: "listbox" }, options), text("B")],
        { display: "inline", ...target },
        target.visibility ? {} : { "aria-hidden": "true" }
      );
    const chosen = { "aria-selected": "true" };
    expect(
      hiddenListbox({ visibility: "hidden" }, option("O1", chosen, { visibility: "hidden" }))
    ).toBe("A B");
    expect(hiddenListbox({}, option("O1", chosen), option("O2", {}))).toBe("A O1 B");
    expect(hiddenListbox({}, option("O1", { ...chosen, "aria-hidden": "true" }))).toBe("A B");
    expect(
      labelledBy([text("A"), widget({ role: "listbox" }, [option("O1", chosen)]), text("B")], {
        display: "none",
      })
    ).toBe("A B");
    // A target that is a listbox reads its chosen options, else its aria-label.
    const rootListbox = (...kids: unknown[]) =>
      labelledBy(kids, { display: "inline" }, { "role": "listbox", "aria-label": "Root" });
    expect(rootListbox(text("Text"), option("Opt", chosen), option("No", {}))).toBe("Opt");
    expect(rootListbox(text("Text"), option("Opt", {}))).toBe("Root");
    const tokens = (role: string, optionRole = "option") =>
      labelledBy(
        [
          option("One", { role: optionRole, ...chosen }),
          option("Two", { role: "option", ...chosen }),
          option("No", {}),
        ],
        { display: "inline" },
        { role }
      );
    expect(tokens("foo listbox")).toBe("One Two");
    expect(tokens("widget listbox", "bogus option")).toBe("One Two");
    expect(tokens("listbox", "bogus")).toBe("Two");
  });

  it("leaves out a closed <details>' content, inert content and content-visibility:hidden content", () => {
    const summary = elementNode("summary", [text("Shipping")]);
    const details = (open: boolean, shown?: string) => {
      const node = elementNode("details", [summary, text("Ships in 3 days")]);
      if (open) node.__attrs = { open: "" };
      if (shown) node.__pseudo = { "::details-content": { contentVisibility: shown } };
      return node;
    };
    expect(labelledBy([details(false)])).toBe("Shipping");
    const twoSummaries = elementNode("details", [summary, elementNode("summary", [text("B")])]);
    expect(labelledBy([twoSummaries])).toBe("Shipping");
    expect(labelledBy([details(true)])).toBe("Shipping Ships in 3 days");
    expect(labelledBy([details(false, "visible")])).toBe("Shipping Ships in 3 days");
    // Display:none content has no layout to skip.
    expect(labelledBy([details(false)], { display: "none" })).toBe("Shipping Ships in 3 days");

    const inert = elementNode("span", [text("(disabled)")]);
    inert.__attrs = { inert: "" };
    expect(labelledBy([text("Delete "), inert, text(" file")])).toBe("Delete file");
    expect(labelledBy([text("Inert")], { display: "inline" }, { inert: "" })).toBeUndefined();
    expect(labelledBy([text("Inert")], { display: "none" }, { inert: "" })).toBe("Inert");
    // SVG has no inert attribute.
    const svg = "http://www.w3.org/2000/svg";
    const svgText = elementNode("text", [text("x")], {
      namespaceURI: svg,
      [Symbol.toStringTag]: "SVGTextElement",
    });
    const inertSvg = elementNode("svg", [svgText], {
      namespaceURI: svg,
      [Symbol.toStringTag]: "SVGSVGElement",
      __attrs: { inert: "" },
    });
    expect(labelledBy([text("a"), inertSvg, text("b")])).toBe("a x b");

    const collapsed = (display: string, attrs = {}) => {
      const node = elementNode("div", [text("x")]);
      Object.assign(node.__style as Record<string, string>, {
        display,
        contentVisibility: "hidden",
      });
      node.__attrs = attrs;
      return node;
    };
    expect(labelledBy([text("Keep"), collapsed("block"), text("going")])).toBe("Keep going");
    expect(labelledBy([text("Keep"), collapsed("block", { title: "T" }), text("going")])).toBe(
      "Keep T going"
    );
    expect(labelledBy([text("Keep "), collapsed("inline"), text(" going")])).toBe("Keep x going");
    expect(labelledBy([text("Keep"), collapsed("contents"), text("going")])).toBe("Keep x going");
  });

  it("reads an element's ::before and ::after, or its title when its content is blank", () => {
    const styled = (
      kids: unknown[],
      pseudo: Record<string, Record<string, string>>,
      attrs: Record<string, string> = {}
    ) => {
      const node = elementNode("span", kids);
      node.__pseudo = pseudo;
      node.__attrs = attrs;
      return node;
    };
    const shows = (content: string, rest: Record<string, string> = {}) => ({
      "::before": { display: "inline", visibility: "visible", content, ...rest },
    });
    expect(labelledBy([styled([text("Save")], shows('"Star "'))])).toBe("Star Save");
    // Chrome escapes '"', the backslash and controls (a line feed is \a) in computed strings.
    expect(labelledBy([styled([text("Save")], shows('"\\"Q\\\\\\a x "'))])).toBe('"Q\\ x Save');
    expect(labelledBy([styled([text("Save")], shows('"\\1 Z"'))])).toBe("\u0001ZSave");
    expect(labelledBy([styled([text("Save")], shows('counters(c, "-") "K"'))])).toBe("KSave");
    expect(labelledBy([styled([text("Save")], shows('"★" / "Starred"'))])).toBe("Starred Save");
    expect(labelledBy([styled([], shows('"" / "Disk"')), text("Save")])).toBe("DiskSave");
    expect(labelledBy([styled([text("Save")], shows('"Star"', { display: "block" }))])).toBe(
      "Star Save"
    );
    expect(labelledBy([styled([text("Save")], shows('"Star"', { visibility: "hidden" }))])).toBe(
      "Save"
    );
    expect(labelledBy([styled([text("Save")], shows('"Star"', { visibility: "collapse" }))])).toBe(
      "Save"
    );
    const after = { "::after": { display: "inline", visibility: "visible", content: '" More"' } };
    expect(labelledBy([styled([text("Read")], after)])).toBe("Read More");
    expect(
      labelledBy([text("a"), styled([text("m")], shows('"H"', { display: "none" })), text("c")])
    ).toBe("amc");
    // Alt text and a box that is not inline part a pseudo-element from the element's other
    // text only; a block-level box also ends the inline element's run.
    const around = (kids: unknown[], pseudo: Record<string, Record<string, string>>) =>
      labelledBy([text("pre"), styled(kids, pseudo), text("post")]);
    const save = [text("Save")];
    expect(around(save, shows('"★" / "Starred"'))).toBe("preStarred Savepost");
    expect(around(save, shows('"Star"', { display: "inline-block" }))).toBe("preStar Savepost");
    expect(around(save, shows('"Star"', { display: "table-cell" }))).toBe("preStar Savepost");
    expect(around(save, shows('"Star"', { display: "block" }))).toBe("preStar Save post");
    expect(around(save, shows('"Star"', { display: "contents" }))).toBe("preStarSavepost");
    expect(around(save, shows('"Star"', { display: "math" }))).toBe("preStarSavepost");
    expect(around([], shows('"Star"', { display: "inline-block" }))).toBe("preStarpost");
    expect(around([], shows('"★" / "Starred"'))).toBe("preStarredpost");
    expect(around([], shows('"Star"', { display: "block" }))).toBe("preStar post");
    const afterBox = (display: string) => ({
      "::after": { display, visibility: "visible", content: '"Star"' },
    });
    expect(around(save, afterBox("inline-block"))).toBe("preSave Starpost");
    expect(around(save, afterBox("block"))).toBe("preSave Star post");
    expect(around(save, afterBox("-webkit-box"))).toBe("preSave Star post");
    expect(around([], afterBox("inline-block"))).toBe("preStarpost");
    expect(around([], { ...shows('"B"'), ...afterBox("inline-block") })).toBe("preB Starpost");
    expect(
      around([], {
        ...shows('"B"', { display: "inline-block" }),
        "::after": { display: "inline", visibility: "visible", content: '"A"' },
      })
    ).toBe("preB Apost");
    const input = elementNode("input", []);
    input.__pseudo = shows('"PX"');
    expect(labelledBy([text("a"), input, text("c")])).toBe("a c");
    // An aria-hidden target reads its content, not its pseudo-elements.
    expect(
      labelledBy([styled([text("Read")], after)], { display: "inline" }, { "aria-hidden": "true" })
    ).toBe("Read");

    expect(labelledBy([text("a"), styled([], {}, { title: "Hi" }), text("b")])).toBe("a Hi b");
    expect(labelledBy([styled([text("Yo")], {}, { title: "Hi" }), text(" there")])).toBe(
      "Yo there"
    );
    expect(labelledBy([styled([text("   ")], {}, { title: "Tip" }), text("z")])).toBe("Tip z");
    const img = (attrs: Record<string, string>) => {
      const node = elementNode("img", []);
      (node.__style as Record<string, string>).display = "inline";
      node.__attrs = attrs;
      return node;
    };
    expect(labelledBy([text("x"), img({ title: "Pic" }), text("y")])).toBe("x Pic y");
    expect(labelledBy([text("x"), img({}), text("y")])).toBe("x y");
    expect(labelledBy([text("x"), img({ alt: "" }), text("y")])).toBe("xy");
    expect(labelledBy([text("x"), img({ alt: "", title: "T" }), text("y")])).toBe("x y");
    expect(labelledBy([text("x"), img({ alt: " ", title: "Pic" }), text("y")])).toBe("x y");
  });

  it("reads an <svg> in an aria-labelledby target as Chrome names it", () => {
    // The class is what Object.prototype.toString reports: a plain SVGElement is an
    // element SVG does not know.
    const svg = (tag: string, kids: unknown[], kind = "SVGGraphicsElement") => {
      const node = elementNode(tag, kids, {
        namespaceURI: "http://www.w3.org/2000/svg",
        [Symbol.toStringTag]: kind,
      });
      (node.__style as Record<string, string>).display = "inline";
      return node;
    };
    const unknown = (kids: unknown[]) => svg("select", kids, "SVGElement");
    const pick = (kids: unknown[], style?: Record<string, string>) =>
      labelledBy([text("Pick"), svg("svg", kids), text("end")], style);
    expect(pick([unknown([unknown([text("Opt")])])])).toBe("Pick end");
    expect(pick([unknown([])])).toBe("Pick end");
    expect(pick([text("raw")])).toBe("Pick raw end");
    expect(pick([])).toBe("Pickend");
    expect(pick([{ nodeType: 8, nodeValue: "c" }])).toBe("Pickend");
    expect(pick([svg("metadata", [text("md")], "SVGMetadataElement")])).toBe("Pick end");
    expect(pick([svg("script", [text("var a")], "SVGScriptElement")])).toBe("Pick end");
    expect(pick([svg("style", [text(".a{}")], "SVGStyleElement"), svg("text", [text("T")])])).toBe(
      "Pick T end"
    );
    expect(pick([svg("circle", [text("craw")])])).toBe("Pick craw end");
    // A hidden target reads unrendered SVG content too, but never an SVG <style>.
    const none = { display: "none" };
    expect(pick([unknown([text("selraw")])], none)).toBe("Pick selraw end");
    expect(pick([svg("script", [text("var a")], "SVGScriptElement")], none)).toBe("Pick var a end");
    expect(pick([svg("style", [text(".x{}")], "SVGStyleElement")], none)).toBe("Pick end");
    // A shown <svg> drops whitespace-only text; CDATA counts as text. Hidden, any <svg> parts.
    expect(pick([text(" ")])).toBe("Pickend");
    expect(pick([{ nodeType: 4, nodeValue: " " }])).toBe("Pickend");
    expect(pick([{ nodeType: 4, nodeValue: "cd" }])).toBe("Pick cd end");
    expect(pick([], { display: "inline", visibility: "hidden" })).toBe("Pick end");
    // An SVG element's first <title> stands in for its content, even when blank.
    const title = (t: string) =>
      Object.assign(svg("title", [text(t)], "SVGTitleElement"), { textContent: t });
    const x = svg("text", [text("X")]);
    expect(pick([x, title("T"), title("U")])).toBe("Pick T end");
    expect(pick([title(" "), x])).toBe("Pick end");
    expect(pick([title(""), x])).toBe("Pick X end");
    expect(pick([svg("g", [title("G"), x])])).toBe("Pick G end");
    expect(pick([title("T"), x], none)).toBe("Pick T end");
    // An SVG-namespace <slot> is no slot: it reads as its own children.
    expect(pick([svg("slot", [text("fb")], "SVGElement")], none)).toBe("Pick fb end");
  });

  it("parts words at every element under display:none, which has no inline layout", () => {
    const span = (t: string) => elementNode("span", [text(t)]);
    const none = { display: "none" };
    expect(labelledBy([span("Close"), span("dialog")], none)).toBe("Close dialog");
    expect(labelledBy([text("a"), span("b"), text("c")], none)).toBe("a b c");
    // A nested display:none parts its content in a target hidden another way, and the
    // inline layout resumes where it ends.
    const inner = elementNode("span", [span("a"), span("b")]);
    (inner.__style as Record<string, string>).display = "none";
    const hidden = { display: "inline", visibility: "hidden" };
    expect(labelledBy([text("x"), inner, span("y"), span("z")], hidden)).toBe("x a b yz");
  });

  it("reads a script, style or noscript by whether it has a box, as Chrome does", () => {
    const code = (tag: string, display: string) => {
      const node = elementNode(tag, [text("q")]);
      (node.__style as Record<string, string>).display = display;
      return node;
    };
    const hidden = { display: "inline", visibility: "hidden" };
    // Undisplayed, or a <noscript> while scripts run: no text, and no break in a hidden
    // target either.
    for (const tag of ["script", "style"]) {
      expect(labelledBy([text("A"), code(tag, "none"), text("B")], hidden), tag).toBe("AB");
    }
    expect(labelledBy([text("A"), code("noscript", "inline"), text("B")], hidden)).toBe("AB");
    expect(labelledBy([text("A"), code("noscript", "inline"), text("B")])).toBe("AB");
    // Displayed, it reads like any element, but not under display:none.
    expect(labelledBy([text("A"), code("script", "inline"), text("B")])).toBe("AqB");
    expect(labelledBy([text("A"), code("style", "block"), text("B")], hidden)).toBe("A q B");
    expect(labelledBy([text("A"), code("script", "block"), text("B")], { display: "none" })).toBe(
      "A B"
    );
    // An SVG <style> parts words, shown or hidden.
    const svgStyle = elementNode("style", [text(".a{}")], {
      namespaceURI: "http://www.w3.org/2000/svg",
    });
    (svgStyle.__style as Record<string, string>).display = "inline";
    expect(labelledBy([text("x"), svgStyle, text("y")])).toBe("x y");
  });

  it("reads aria-hidden as Chrome does: hidden for any value but false or undefined", () => {
    const hiding = (value: string) =>
      labelledBy([
        text("A "),
        elementNode("span", [text("B")], { __attrs: { "aria-hidden": value } }),
        text(" C"),
      ]);
    for (const value of ["true", "TRUE", "True", " true", "yes", "fals\u0435"]) {
      expect(hiding(value), JSON.stringify(value)).toBe("A C");
    }
    for (const value of ["", "false", "FALSE", "undefined", "Undefined"]) {
      expect(hiding(value), JSON.stringify(value)).toBe("A B C");
    }
    // A hidden <math> is inline-level, so it parts no words.
    const math = elementNode("math", [text("x")], {
      namespaceURI: "http://www.w3.org/1998/Math/MathML",
      __attrs: { "aria-hidden": "true" },
    });
    (math.__style as Record<string, string>).display = "math";
    expect(labelledBy([text("a"), math, text("b")])).toBe("ab");
    // An ancestor's aria-hidden hides the target, which then reads its display:none content.
    const none = elementNode("span", [text("D")]);
    (none.__style as Record<string, string>).display = "none";
    const label = elementNode("span", [text("A"), none, text("B")], { __attrs: { id: "lbl" } });
    const wrapper = el({ rect: BOX, attrs: { "aria-hidden": "True" }, children: [label] });
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    expect(findById(run([button, wrapper]).tree, "btn")!.label).toBe("A D B");
  });

  it("reads a custom element in an aria-labelledby target through its open shadow tree", () => {
    const slot = (assigned: unknown[], fallback: unknown[] = []) => {
      const node = elementNode("slot", fallback, { __assigned: assigned });
      Object.setPrototypeOf(node, MockHTMLSlotElement.prototype);
      (node.__style as Record<string, string>).display = "contents";
      return node;
    };
    const host = (light: unknown[], shadow: unknown[], attrs: Record<string, string> = {}) => {
      const node = el({
        tag: "x-lab",
        rect: BOX,
        attrs,
        shadow: [],
        style: { display: "inline" },
      }) as MockElement & Record<string, unknown>;
      Object.assign(node, { nodeType: 1 });
      node.childNodes = light;
      (node.shadowRoot as Record<string, unknown>).__childNodes = shadow;
      return node;
    };
    const labelOf = (target: MockElement) => {
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      return findById(run([button, target]).tree, "btn")!.label;
    };
    const shadowText = () => [elementNode("span", [text("Shadow text")])];
    expect(labelOf(host([], shadowText(), { id: "lbl" }))).toBe("Shadow text");
    const total = elementNode("span", [text("Total "), host([], shadowText())], {
      __attrs: { id: "lbl" },
    });
    expect(labelOf(total)).toBe("Total Shadow text");
    // Only slotted light children count, in their slots' order; an empty slot shows its fallback.
    const light = elementNode("b", [text("light")]);
    const unslotted = elementNode("i", [text("unslotted")]);
    expect(
      labelOf(host([light, unslotted], [text("pre "), slot([light]), text(" post")], { id: "lbl" }))
    ).toBe("pre light post");
    expect(
      labelOf(host([], [text("pre "), slot([], [text("fb")]), text(" post")], { id: "lbl" }))
    ).toBe("pre fb post");
    const first = elementNode("i", [text("first")]);
    const second = elementNode("b", [text("second")]);
    expect(labelOf(host([second, first], [slot([first]), slot([second])], { id: "lbl" }))).toBe(
      "first second"
    );
    // A listbox host's options are its shadow children, not its slotted light ones.
    const option = elementNode("span", [text("SL")], {
      __attrs: { "role": "option", "aria-selected": "true" },
    });
    const listbox = host([option], [slot([option])], { "role": "listbox", "aria-label": "LB" });
    expect(
      labelOf(elementNode("span", [text("A"), listbox, text("B")], { __attrs: { id: "lbl" } }))
    ).toBe("A LB B");
  });

  it("keeps inline elements joined in a target hidden without losing its layout", () => {
    const span = (t: string) => elementNode("span", [text(t)]);
    const hidden = { display: "inline", visibility: "hidden" };
    expect(labelledBy([span("Close"), span("dialog")], hidden)).toBe("Closedialog");
  });

  it("reads a hidden aria-labelledby target whole, and a target's own aria-label or alt", () => {
    const child = (tag: string, text: string, style: Record<string, string> = {}, attrs = {}) =>
      el({ tag, text, rect: BOX, style: { display: "inline", ...style }, attrs });
    const labelOf = (
      kids: unknown[],
      opts: { tag?: string; style?: Record<string, string>; attrs?: Record<string, string> } = {},
      wrapperAttrs?: Record<string, string>
    ) => {
      const label = el({
        tag: opts.tag ?? "span",
        rect: BOX,
        style: { display: "inline", ...opts.style },
        attrs: { id: "lbl", ...opts.attrs },
      }) as MockElement & Record<string, unknown>;
      label.childNodes = kids;
      const target = wrapperAttrs
        ? el({ rect: BOX, attrs: wrapperAttrs, children: [label] })
        : label;
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      return findById(run([button, target]).tree, "btn")!.label;
    };
    const text = (nodeValue: string) => ({ nodeType: 3, nodeValue });
    // A visibility:hidden tooltip: its children inherit visibility:hidden.
    expect(
      labelOf([text("Delete "), child("span", "item", { visibility: "hidden" })], {
        style: { visibility: "hidden" },
      })
    ).toBe("Delete item");
    // Under an aria-hidden ancestor, its own aria-hidden children count too.
    expect(
      labelOf(
        [text("Keep "), child("b", "going", {}, { "aria-hidden": "true" })],
        {},
        {
          "aria-hidden": "true",
        }
      )
    ).toBe("Keep going");
    // A display:none target: its display:none and script/noscript children part words.
    expect(
      labelOf(
        [
          text("a"),
          child("span", "N", { display: "none" }),
          text("b"),
          child("script", "s = 1", { display: "none" }),
          text("c"),
          child("noscript", "NS"),
          text("d"),
        ],
        { style: { display: "none" } }
      )
    ).toBe("a N b c d");
    expect(labelOf([text("Visible")], { attrs: { "aria-label": "Real" } })).toBe("Real");
    expect(labelOf([], { tag: "img", attrs: { alt: "Pic" } })).toBe("Pic");
    expect(labelOf([text("Fallback")], { attrs: { "aria-label": "  " } })).toBe("Fallback");
  });

  it("reads visibility:collapse in an aria-labelledby target as hidden, as Chrome does", () => {
    const styled = (kids: unknown[], style: Record<string, string>) => {
      const node = elementNode("span", kids);
      Object.assign(node.__style as Record<string, string>, style);
      return node;
    };
    const collapsed = styled([text("(old)")], { visibility: "collapse" });
    expect(labelledBy([text("Delete "), collapsed, text(" file")])).toBe("Delete file");
    // A collapsed target is read whole: its display:none part too.
    const none = styled([text("X")], { display: "none" });
    expect(
      labelledBy([text("Lab"), none, text("el")], { display: "inline", visibility: "collapse" })
    ).toBe("Lab X el");
  });

  it("reads a <br> under a display:none element of an aria-labelledby target as nothing", () => {
    // Each <br> sits two elements below the target. Its own display stays inline under
    // the display:none span, as display does not inherit.
    const nested = (display: string) => {
      const outer = el({ tag: "span", rect: ZERO, style: { display } }) as MockElement &
        Record<string, unknown>;
      const inner = el({ tag: "b", rect: ZERO }) as MockElement & Record<string, unknown>;
      inner.childNodes = [Object.assign(el({ tag: "br", rect: ZERO }), { nodeType: 1 })];
      outer.childNodes = [Object.assign(inner, { nodeType: 1 })];
      return Object.assign(outer, { nodeType: 1 });
    };
    const label = el({ tag: "span", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
      Record<string, unknown>;
    // The script checks the target's ancestors up to the document.
    Object.assign(label, { nodeType: 1, parentNode: { nodeType: 9 } });
    label.childNodes = [
      { nodeType: 3, nodeValue: "Save" },
      nested("none"),
      { nodeType: 3, nodeValue: "my" },
      nested("inline"),
      { nodeType: 3, nodeValue: "draft" },
    ];
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, label]);
    expect(findById(tree, "btn")!.label).toBe("Savemy draft");
  });

  it("reads every <br> in a display:none aria-labelledby target as a space", () => {
    // Nothing in the target renders, so a <br> under a further display:none element counts
    // too. The target is display:none itself, or sits under a display:none ancestor.
    const br = () => Object.assign(el({ tag: "br", rect: ZERO }), { nodeType: 1 });
    const label = (style: Record<string, string>) => {
      const node = el({ tag: "span", rect: ZERO, style, attrs: { id: "lbl" } }) as MockElement &
        Record<string, unknown>;
      const gone = el({ tag: "span", rect: ZERO, style: { display: "none" } }) as MockElement &
        Record<string, unknown>;
      gone.childNodes = [br()];
      node.childNodes = [
        { nodeType: 3, nodeValue: "Save" },
        br(),
        { nodeType: 3, nodeValue: "my" },
        Object.assign(gone, { nodeType: 1 }),
        { nodeType: 3, nodeValue: "draft" },
      ];
      return Object.assign(node, { nodeType: 1 });
    };
    const button = () =>
      el({ tag: "button", rect: BOX, attrs: { "id": "btn", "aria-labelledby": "lbl" } });

    const own = run([button(), label({ display: "none" })]);
    expect(findById(own.tree, "btn")!.label).toBe("Save my draft");

    const inner = label({});
    const host = el({ rect: ZERO, style: { display: "none" }, children: [inner] });
    inner.parentNode = Object.assign(host, { nodeType: 1, parentNode: { nodeType: 9 } });
    const viaAncestor = run([button(), host]);
    expect(findById(viaAncestor.tree, "btn")!.label).toBe("Save my draft");
  });

  it("reads a visibility:hidden <br> as a space in own text, but in a shown target's name as nothing, as Chrome does", () => {
    const br = () =>
      Object.assign(
        el({ tag: "br", rect: ZERO, style: { display: "inline", visibility: "hidden" } }),
        { nodeType: 1 }
      );
    const text = () => [
      { nodeType: 3, nodeValue: "alpha" },
      br(),
      { nodeType: 3, nodeValue: "beta" },
    ];
    const div = el({ rect: BOX, attrs: { id: "own" } }) as MockElement & Record<string, unknown>;
    div.childNodes = text();
    const label = el({ tag: "span", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
      Record<string, unknown>;
    label.childNodes = text();
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([div, button, label]);
    expect(findById(tree, "own")!.value).toBe("alpha beta");
    expect(findById(tree, "btn")!.label).toBe("alphabeta");
  });

  it("parts words at a laid-out but unread block-level box in a shown target, as Chrome does", () => {
    const text = (nodeValue: string) => ({ nodeType: 3, nodeValue });
    const unread = (tag: string, style: Record<string, string>, attrs = {}) =>
      Object.assign(el({ tag, rect: BOX, style, attrs }), {
        nodeType: 1,
        childNodes: tag === "br" ? [] : [text("zz")],
      });
    const label = (child: unknown) => {
      const target = el({ tag: "div", rect: BOX, attrs: { id: "lbl" } }) as MockElement &
        Record<string, unknown>;
      Object.assign(target, { nodeType: 1, parentNode: { nodeType: 9 } });
      target.childNodes = [text("ab"), child, text("cd")];
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      return findById(run([button, target]).tree, "btn")!.label;
    };
    const hidden = { visibility: "hidden" };
    const parted: Record<string, string>[] = [
      hidden,
      { display: "list-item", ...hidden },
      { display: "table" },
    ];
    for (const style of parted) {
      const attrs = style.visibility ? {} : { "aria-hidden": "true" };
      expect(label(unread("div", style, attrs)), JSON.stringify(style)).toBe("ab cd");
    }
    expect(label(unread("div", {}, { inert: "" }))).toBe("ab cd");
    const glued: Record<string, string>[] = [
      { display: "inline-block", ...hidden },
      { cssFloat: "left", ...hidden },
      { position: "absolute", ...hidden },
      { display: "none" },
    ];
    for (const style of glued) {
      expect(label(unread("div", style)), JSON.stringify(style)).toBe("abcd");
    }
    expect(label(unread("br", { display: "inline" }, { "aria-hidden": "true" }))).toBe("abcd");
  });

  it("keeps a U+FEFF, and folds other whitespace to a space, in own and aria-labelledby text", () => {
    for (const [text, expected] of [
      ["Save\uFEFFdraft", "Save\uFEFFdraft"],
      ["Save\u00A0draft", "Save draft"],
      ["Save\u2003\u2003draft", "Save draft"],
    ]) {
      const label = el({ tag: "span", text, rect: BOX, attrs: { id: "lbl" } });
      const labelled = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "labelled", "aria-labelledby": "lbl" },
      });
      const own = el({ tag: "button", text, rect: BOX, attrs: { id: "own" } });
      const { tree } = run([labelled, own, label]);
      expect(findById(tree, "labelled")!.label).toBe(expected);
      expect(findById(tree, "own")!.value).toBe(expected);
    }
  });

  it("walks an aria-labelledby target shared by many controls only once", () => {
    // An empty target too: its cached "" must count as a hit.
    const childNodesReads = (text: string, buttons: number) => {
      const label = el({ tag: "span", text, rect: BOX, attrs: { id: "lbl" } });
      let reads = 0;
      const kids = (label as MockElement & Record<string, unknown>).__childNodes;
      Object.defineProperty(label, "__childNodes", {
        get: () => (reads++, kids),
        configurable: true,
      });
      const controls = Array.from({ length: buttons }, (_, i) =>
        el({ tag: "button", rect: BOX, attrs: { "id": `b${i}`, "aria-labelledby": "lbl" } })
      );
      const { tree } = run([...controls, label]);
      expect(findById(tree, `b${buttons - 1}`)!.label).toBe(text || undefined);
      return reads;
    };
    for (const text of ["Shared", ""]) {
      expect(childNodesReads(text, 5)).toBe(childNodesReads(text, 1));
    }
  });

  it("walks a target once for the empty fields inside it that it names, which read the same", () => {
    const childNodesReads = (fields: number) => {
      const inputs = Array.from({ length: fields }, (_, i) =>
        inputEl({ type: "text", rect: BOX, attrs: { "id": `f${i}`, "aria-labelledby": "grp" } })
      );
      for (const input of inputs) input.placeholder = "";
      const group = el({ tag: "div", rect: BOX, attrs: { id: "grp" }, children: inputs });
      let reads = 0;
      const kids = [text("Group"), ...inputs];
      Object.defineProperty(group, "__childNodes", {
        get: () => (reads++, kids),
        configurable: true,
      });
      const { tree } = run([group]);
      expect(findById(tree, `f${fields - 1}`)!.label).toBe("Group");
      return reads;
    };
    expect(childNodesReads(5)).toBe(childNodesReads(1));
  });

  it("reads a shared aria-labelledby target on a page whose own global Map is not the builtin", () => {
    // A classic page script's top-level `class Map` or `var Map = {...}` shadows the builtin.
    const label = el({ tag: "span", text: "Shared", rect: BOX, attrs: { id: "lbl" } });
    const controls = ["b1", "b2"].map((id) =>
      el({ tag: "button", rect: BOX, attrs: { "id": id, "aria-labelledby": "lbl" } })
    );
    for (const Map of [class {}, { tiles: [] }]) {
      const { tree } = run([...controls, label], undefined, {}, "CSS1Compat", { Map });
      expect(findById(tree, "b1")!.label).toBe("Shared");
      expect(findById(tree, "b2")!.label).toBe("Shared");
    }
  });

  it("resolves aria-labelledby ids in the control's own document or shadow root, as Chrome does", () => {
    const field = (id: string, label: string) =>
      el({
        tag: "x-field",
        rect: BOX,
        shadow: [
          el({ tag: "span", text: label, rect: BOX, attrs: { id: "lbl" } }),
          el({ tag: "button", rect: BOX, attrs: { "id": id, "aria-labelledby": "lbl" } }),
          el({
            tag: "button",
            rect: BOX,
            attrs: { "id": `${id}-outside`, "aria-labelledby": "page", "aria-label": "Own" },
          }),
        ],
      });
    const { tree } = run([
      el({ tag: "span", text: "Page", rect: BOX, attrs: { id: "lbl" } }),
      el({ tag: "span", text: "Page only", rect: BOX, attrs: { id: "page" } }),
      el({ tag: "button", rect: BOX, attrs: { "id": "doc", "aria-labelledby": "lbl" } }),
      field("a", "Field A"),
      field("b", "Field B"),
    ]);
    expect(findById(tree, "doc")!.label).toBe("Page");
    expect(findById(tree, "a")!.label).toBe("Field A");
    expect(findById(tree, "b")!.label).toBe("Field B");
    expect(findById(tree, "a-outside")!.label).toBe("Own");
  });

  it("reads aria-labelledby on a page whose <form name=getElementById> shadows the document's", () => {
    const form = el({ tag: "form", rect: BOX, attrs: { name: "getElementById" } });
    const { tree } = run(
      [
        form,
        el({ tag: "span", text: "Label", rect: BOX, attrs: { id: "lbl" } }),
        el({ tag: "button", rect: BOX, attrs: { "id": "btn", "aria-labelledby": "lbl" } }),
      ],
      undefined,
      {},
      "CSS1Compat",
      {},
      { getElementById: form }
    );
    expect(findById(tree, "btn")!.label).toBe("Label");
  });

  it("falls back to the title when no aria-labelledby id resolves, however often", () => {
    const controls = ["b1", "b2"].map((id) =>
      el({ tag: "button", rect: BOX, attrs: { "id": id, "aria-labelledby": "nope", "title": "T" } })
    );
    const { tree } = run(controls);
    expect(findById(tree, "b1")!.label).toBe("T");
    expect(findById(tree, "b2")!.label).toBe("T");
  });

  it("names a control by its aria-labelledby targets over its aria-label, as Chrome does", () => {
    const real = el({ tag: "span", text: "Real", rect: BOX, attrs: { id: "real" } });
    const empty = el({ tag: "span", rect: BOX, attrs: { id: "empty" } });
    const button = (id: string, labelledBy: string) =>
      el({
        tag: "button",
        rect: BOX,
        attrs: { id, "aria-label": "Close", "aria-labelledby": labelledBy },
      });
    const { tree } = run([
      button("b1", "real"),
      button("b2", "empty"),
      button("b3", "nope"),
      real,
      empty,
    ]);
    expect(findById(tree, "b1")!.label).toBe("Real");
    expect(findById(tree, "b2")!.label).toBe("Close");
    expect(findById(tree, "b3")!.label).toBe("Close");
  });

  it("reads aria-labelledby ids that name Object.prototype members", () => {
    const ids = ["constructor", "toString", "__proto__"];
    const labels = ids.map((id) => el({ tag: "span", text: `L-${id}`, rect: BOX, attrs: { id } }));
    const controls = ids.map((id) =>
      el({ tag: "button", rect: BOX, attrs: { "id": `b-${id}`, "aria-labelledby": id } })
    );
    const { tree } = run([...controls, ...labels]);
    for (const id of ids) expect(findById(tree, `b-${id}`)!.label).toBe(`L-${id}`);
  });

  it("reads each aria-labelledby target as its own text", () => {
    const one = el({ tag: "span", text: "One", rect: BOX, attrs: { id: "l1" } });
    const two = el({ tag: "span", text: "Two", rect: BOX, attrs: { id: "l2" } });
    const button = (id: string, labelledBy: string) =>
      el({ tag: "button", rect: BOX, attrs: { "id": id, "aria-labelledby": labelledBy } });
    const { tree } = run([button("b1", "l1"), button("b2", "l2"), button("b3", "l1 l2"), one, two]);
    expect(findById(tree, "b1")!.label).toBe("One");
    expect(findById(tree, "b2")!.label).toBe("Two");
    expect(findById(tree, "b3")!.label).toBe("One Two");
  });

  it("joins aria-labelledby targets without a separator for an empty one", () => {
    const icon = el({ tag: "span", rect: BOX, attrs: { id: "icon" } });
    const blank = el({ tag: "span", rect: BOX, attrs: { id: "blank" } });
    const close = el({ tag: "span", text: "Close", rect: BOX, attrs: { id: "close" } });
    const now = el({ tag: "span", text: "Now", rect: BOX, attrs: { id: "now" } });
    const button = (id: string, labelledBy: string) =>
      el({ tag: "button", rect: BOX, attrs: { id, "aria-labelledby": labelledBy, "title": "T" } });
    const { tree } = run([
      button("b1", "icon close"),
      button("b2", "close icon now"),
      button("b3", "icon blank"),
      icon,
      blank,
      close,
      now,
    ]);
    expect(findById(tree, "b1")!.label).toBe("Close");
    expect(findById(tree, "b2")!.label).toBe("Close Now");
    // Targets that all resolve to nothing fall through to the title, as in Chrome.
    expect(findById(tree, "b3")!.label).toBe("T");
  });

  it("collapses whitespace in an aria-labelledby target, as in own text", () => {
    // A <br> beside a space must not leave a double space a text selector would miss,
    // and a self-labelled button's label then equals its own text, so it is not repeated.
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "btn" },
    }) as MockElement & Record<string, unknown>;
    const br = Object.assign(el({ tag: "br", rect: ZERO }), { nodeType: 1 });
    button.childNodes = [
      { nodeType: 3, nodeValue: "  Save as " },
      br,
      { nodeType: 3, nodeValue: "\n    draft  " },
    ];
    const node = findById(run([button]).tree, "btn")!;
    expect(node.label).toBe("Save as draft");
    expect(node.value).toBeUndefined();
  });

  it("falls through a blank aria-labelledby name or aria-label to the placeholder, alt, title or value", () => {
    const span = (id: string, opts: Opts = {}) =>
      el({ tag: "span", rect: BOX, ...opts, attrs: { id, ...opts.attrs } });
    const hiddenOnly = span("hidden-only", {
      children: [el({ tag: "span", text: "x", rect: BOX, attrs: { "aria-hidden": "true" } })],
    });
    const logo = el({
      tag: "img",
      rect: BOX,
      attrs: { "id": "logo", "aria-labelledby": "empty" },
    }) as MockElement & Record<string, unknown>;
    Object.setPrototypeOf(logo, MockHTMLImageElement.prototype);
    logo.alt = "Logo";
    const input = (id: string, attrs: Record<string, string>, more: Record<string, string> = {}) =>
      inputEl({ type: "text", rect: BOX, attrs: { id, ...attrs }, ...more });
    const { tree } = run([
      // #1564: an icon-only target on a filled search field.
      input("filled", { "aria-labelledby": "empty" }, { placeholder: "Search", value: "abc" }),
      input("inert", { "aria-labelledby": "inert-label" }, { placeholder: "Search" }),
      input("hidden", { "aria-labelledby": "hidden-only" }, { placeholder: "Search" }),
      input("blank-aria", { "aria-label": "  " }, { placeholder: "Search" }),
      input("blank-aria-typed", { "aria-label": "  " }, { value: "abc" }),
      input("blank-aria-ids", { "aria-label": "  ", "aria-labelledby": "lab" }),
      el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "blank-title", "aria-label": " ", "title": "T" },
      }),
      el({ tag: "button", text: "Go", rect: BOX, attrs: { "id": "go", "aria-label": "  " } }),
      logo,
      span("empty"),
      span("inert-label", { text: "Find", attrs: { inert: "" } }),
      hiddenOnly,
      span("lab", { text: "Lab" }),
    ]);
    const read = (id: string) => {
      const node = findById(tree, id)!;
      return { label: node.label, value: node.value };
    };
    // The typed text reads beside the placeholder, which stays the name.
    expect(read("filled")).toEqual({ label: "Search", value: "abc" });
    expect(read("inert")).toEqual({ label: "Search", value: undefined });
    expect(read("hidden")).toEqual({ label: "Search", value: undefined });
    expect(read("blank-aria")).toEqual({ label: "Search", value: undefined });
    // Chrome names this field "": the value is describe's own label for an unnamed field.
    expect(read("blank-aria-typed")).toEqual({ label: "abc", value: undefined });
    expect(read("blank-aria-ids")).toEqual({ label: "Lab", value: undefined });
    expect(read("blank-title")).toEqual({ label: "T", value: undefined });
    expect(read("go")).toEqual({ label: undefined, value: "Go" });
    expect(read("logo")).toEqual({ label: "Logo", value: undefined });
  });

  it("cases an element's own text by its text-transform, as Chrome lays it out", () => {
    const value = (kids: unknown[], style: Record<string, string>, before: unknown[] = []) => {
      type Fixture = MockElement & Record<string, unknown>;
      const own = el({ tag: "span", rect: BOX, style, attrs: { id: "own" } }) as Fixture;
      own.childNodes = kids;
      const wrap = el({ tag: "p", rect: BOX, children: [own] }) as Fixture;
      wrap.childNodes = [...before, own];
      return findById(run([wrap]).tree, "own")!.value;
    };
    const upper = { display: "inline", textTransform: "uppercase" };
    const capital = { display: "inline", textTransform: "capitalize" };
    const br = el({ tag: "br", rect: BOX });
    expect(value([text("save "), br, text("it")], upper)).toBe("SAVE IT");
    expect(value([text("straße")], upper)).toBe("STRASSE");
    expect(value([text("istanbul")], { ...upper, webkitLocale: '"tr"' })).toBe("İSTANBUL");
    expect(value([text("SAVE It")], { display: "inline", textTransform: "lowercase" })).toBe(
      "save it"
    );
    expect(value([text("Save it")], { display: "inline", textTransform: "none" })).toBe("Save it");
    // Each text runs on from what is laid out before it.
    expect(value([text("read more")], capital)).toBe("Read More");
    expect(value([text("cd ef")], capital, [text("ab")])).toBe("cd Ef");
    expect(value([text("cd ef")], capital, [text("ab ")])).toBe("Cd Ef");
    const bold = el({ tag: "b", text: "bar", rect: BOX, style: capital });
    expect(value([text("foo"), bold, text("baz qux")], capital)).toBe("Foobaz Qux");
  });

  it("cases aria-labelledby text and ::before/::after strings by text-transform, as Chrome does", () => {
    const cased = (tag: string, kids: unknown[], style: Record<string, string>) => {
      const node = elementNode(tag, kids);
      Object.assign(node.__style as Record<string, string>, style);
      return node;
    };
    const upper = { textTransform: "uppercase" };
    const capital = { display: "inline", textTransform: "capitalize" };
    expect(labelledBy([cased("span", [text("save")], upper), text(" it")])).toBe("SAVE it");
    expect(labelledBy([text("SAVE It")], { display: "inline", textTransform: "lowercase" })).toBe(
      "save it"
    );
    // A nested "none" reads as authored, and full case mapping can lengthen text.
    expect(
      labelledBy(
        [text("ab "), cased("span", [text("cd")], { textTransform: "none" }), text(" straße")],
        { display: "inline", ...upper }
      )
    ).toBe("AB cd STRASSE");
    // ICU words, with the character before the text deciding its first.
    expect(labelledBy([text("hello wORLD foo-bar o'neil x_y 3d ßa élan")], capital)).toBe(
      "Hello WORLD Foo-Bar O'neil X_y 3d ßa Élan"
    );
    expect(labelledBy([text("he"), cased("b", [text("llo")], capital), text(" wo")], capital)).toBe(
      "Hello Wo"
    );
    expect(labelledBy([text("ab"), cased("span", [text("cd ef")], capital)])).toBe("abcd Ef");
    expect(labelledBy([text("a\u00a0b")], capital)).toBe("A B");
    // Single-character title case, not uppercase.
    expect(labelledBy([text("ǆemal ǉubav ǌoj ǳin გამარჯობა ᾳa ᾀa ﬀa")], capital)).toBe(
      "ǅemal ǈubav ǋoj ǲin გამარჯობა ᾼa ᾈa ﬀa"
    );
    // The element's lang, as its -webkit-locale, cases by its first 2 letters, as in Blink.
    const locale = (webkitLocale: string, word = "istanbul", style = upper) =>
      labelledBy([text(word)], { display: "inline", ...style, webkitLocale });
    for (const lang of ['"tr"', '"TR-tr"', '"tr_TR"', '"tr@euro"', '"tr-"', '"az_AZ"']) {
      expect(locale(lang), lang).toBe("İSTANBUL");
    }
    for (const lang of ['"not a tag"', '"tr.UTF-8"', '" tr"', '"tur"', "auto"]) {
      expect(locale(lang), lang).toBe("ISTANBUL");
    }
    expect(locale('"tr_TR"', "IŞIK", { textTransform: "lowercase" })).toBe("ışık");
    expect(locale('"el_GR"', "άλφα")).toBe("ΑΛΦΑ");
    // Content under display:none has no layout to case it.
    expect(labelledBy([text("ab")], { display: "none", ...upper })).toBe("ab");
    const pseudo = (which: string, content: string) => {
      const node = elementNode("span", [text("b")]);
      node.__pseudo = { [which]: { display: "inline", visibility: "visible", content, ...upper } };
      return node;
    };
    expect(labelledBy([pseudo("::before", '"pre "')])).toBe("PRE b");
    expect(labelledBy([pseudo("::after", '" post"')])).toBe("b POST");
    expect(labelledBy([pseudo("::before", '"x" / "alt "')])).toBe("alt b");
  });

  it("cases a block container's first letter by its ::first-letter, as Chrome does", () => {
    const styled = (tag: string, kids: unknown[], style: Record<string, string>, pseudo = {}) => {
      const node = elementNode(tag, kids);
      Object.assign(node.__style as Record<string, string>, style);
      node.__pseudo = pseudo;
      return node;
    };
    const letter = (textTransform: string) => ({ "::first-letter": { textTransform } });
    const upper = letter("uppercase");
    const block = { display: "block" };
    // The target, of `style` and with an uppercase ::first-letter, holding `kids`.
    const read = (
      kids: unknown[],
      style: Record<string, string> = block,
      pseudo: Record<string, unknown> = upper
    ) => {
      const target = styled("div", kids, style, pseudo);
      Object.assign(target, { __attrs: { id: "lbl" }, parentNode: { nodeType: 9 } });
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      return findById(run([button, target]).tree, "btn")!.label;
    };
    expect(read([text("ab cd")])).toBe("Ab cd");
    expect(read([text("AB CD")], block, letter("lowercase"))).toBe("aB CD");
    // Greek drops the accent of the letter it uppercases, combining marks too.
    const greek = { "::first-letter": { textTransform: "uppercase", webkitLocale: '"el"' } };
    expect(read([text("\u03b1\u0301\u03bb\u03c6\u03b1")], block, greek)).toBe(
      "\u0391\u03bb\u03c6\u03b1"
    );
    expect(read([text("ab cd")], block, letter("capitalize"))).toBe("Ab cd");
    expect(read([text("ab cd")], { display: "block", textTransform: "capitalize" })).toBe("Ab Cd");
    expect(
      read([text("ab")], { display: "block", textTransform: "uppercase" }, letter("none"))
    ).toBe("aB");
    // Past leading whitespace and punctuation, and with full case mapping.
    for (const [from, to] of [
      ['  "(ab cd', '"(Ab cd'],
      ["ßa", "SSa"],
      ["1ab", "1ab"],
      ["e\u0301b", "E\u0301b"],
    ]) {
      expect(read([text(from)]), from).toBe(to);
    }
    // Only a block container has one, and only a laid-out one shows it.
    expect(read([text("ab")], { display: "inline" })).toBe("ab");
    expect(read([text("ab")], { display: "flex" })).toBe("ab");
    expect(read([text("ab")], { display: "inline-block" })).toBe("Ab");
    expect(read([text("ab")], { display: "list-item" })).toBe("Ab");
    expect(read([text("ab")], { display: "none" })).toBe("ab");
    expect(read([text("ab")], { display: "block", visibility: "hidden" })).toBe("Ab");
    // The first letter is the first laid out, in inline or block-level content.
    const inline = { display: "inline" };
    expect(read([text(" "), styled("b", [text("ab")], inline)])).toBe("Ab");
    expect(read([styled("p", [text("ab")], block), text("cd")])).toBe("Ab cd");
    expect(read([styled("p", [text("AB")], block, letter("lowercase"))])).toBe("aB");
    expect(read([styled("span", [text("q")], { display: "none" }), text("ab")])).toBe("Ab");
    expect(read([styled("span", [text("q")], { visibility: "hidden" }), text("ab")])).toBe("ab");
    expect(read([styled("span", [text("q")], inline), text("ab")])).toBe("Qab");
    expect(read([styled("span", [text("q")], { display: "inline-block" }), text(" ab")])).toBe(
      "q ab"
    );
    expect(read([el({ tag: "br", rect: ZERO, style: inline }), text("ab")])).toBe("ab");
    expect(read([elementNode("img", [], { __attrs: { alt: "" } }), text("ab")])).toBe("ab");
    const blockInput = elementNode("input", []);
    (blockInput.__style as Record<string, string>).display = "block";
    expect(read([blockInput, text("hello")])).toBe("hello");
    const before = (content: string) => ({
      ...upper,
      "::before": { display: "inline", visibility: "visible", content },
    });
    expect(read([text("ab")], block, before('"xy "'))).toBe("Xy ab");
    expect(read([text("ab")], block, before('" "'))).toBe("Ab");
    const boxBefore = {
      ...before('"xy"'),
      "::before": { ...before('"xy"')["::before"], display: "inline-block" },
    };
    expect(read([text("ab")], block, boxBefore)).toBe("xy ab");
    // A hidden target's undisplayed content is no first letter.
    expect(
      read([styled("span", [text("q")], { display: "none" }), text("ab")], {
        display: "block",
        visibility: "hidden",
      })
    ).toBe("q Ab");
    // Without a ::first-letter rule, the letter keeps its own case.
    const inlineUpper = { display: "inline", textTransform: "uppercase" };
    expect(read([styled("b", [text("ab")], inlineUpper)], block, {})).toBe("AB");
  });

  it("cases an aria-labelledby target's first letter by an ancestor's ::first-letter, as Chrome does", () => {
    // The target, an inline span, sits after `before` in a <p> with an uppercase
    // ::first-letter (in a span of display `wrap` if given) and a ::before of `content`
    // and `beforeDisplay`, itself after `outer` in a <div>.
    const read = (
      before: unknown[],
      target = { display: "inline" },
      outer: unknown[] = [],
      wrap = "",
      content = "none",
      beforeDisplay = "inline"
    ) => {
      const span = elementNode("span", [text("ab")], { __attrs: { id: "lbl" } });
      Object.assign(span.__style as Record<string, string>, target);
      const inner = wrap ? elementNode("span", [span], { children: [span] }) : span;
      if (wrap) (inner.__style as Record<string, string>).display = wrap;
      const p = el({ tag: "p", rect: BOX, children: [inner] }) as MockElement &
        Record<string, unknown>;
      p.childNodes = [...before, inner];
      p.__pseudo = {
        "::first-letter": { textTransform: "uppercase" },
        "::before": { display: beforeDisplay, visibility: "visible", content },
      };
      const div = el({ rect: BOX, children: [p] }) as MockElement & Record<string, unknown>;
      div.childNodes = [...outer, p];
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      return findById(run([button, div]).tree, "btn")!.label;
    };
    expect(read([])).toBe("Ab");
    expect(read([text("\n  ")])).toBe("Ab");
    expect(read([], { display: "block" }, [text("xy")])).toBe("Ab");
    expect(read([text("xy ")])).toBe("ab");
    expect(read([elementNode("span", [text("q")])])).toBe("ab");
    expect(read([], { display: "inline-block" })).toBe("ab");
    expect(read([], undefined, [], "inline")).toBe("Ab");
    expect(read([], undefined, [], "block")).toBe("Ab");
    expect(read([], undefined, [], "inline-block")).toBe("ab");
    expect(read([], undefined, [], "", '"q"')).toBe("ab");
    expect(read([], undefined, [], "", '" "')).toBe("Ab");
    expect(read([], undefined, [], "", '" "', "block")).toBe("ab");
    const none = elementNode("span", [text("q")]);
    (none.__style as Record<string, string>).display = "none";
    expect(read([none])).toBe("Ab");
  });

  it("takes capitalize's previous character from laid-out text, as Chrome does", () => {
    const capital = { textTransform: "capitalize" };
    const styled = (tag: string, kids: unknown[], style: Record<string, string>, fields = {}) => {
      const node = elementNode(tag, kids, fields);
      Object.assign(node.__style as Record<string, string>, capital, style);
      return node;
    };
    const inline = { display: "inline" };
    const read = (kids: unknown[], display = "block") => labelledBy(kids, { display, ...capital });
    // An element named by its aria-label lays out its own text; an empty inline one none.
    const named = (kids: unknown[], display: string, textContent: string) =>
      styled("span", kids, { display }, { __attrs: { "aria-label": "lbl" }, textContent });
    expect(read([text("ab"), named([text("q")], "inline", "q"), text("cd")])).toBe("Ab lbl cd");
    expect(read([text("ab"), named([], "inline", ""), text("cd")])).toBe("Ab lbl cd");
    expect(read([text("ab"), named([text("q")], "block", "q"), text("cd")])).toBe("Ab lbl Cd");
    // The previous character is a code point, not a lone surrogate.
    expect(read([text("ab"), named([text("q𝒶")], "inline", "q𝒶"), text("cd")])).toBe("Ab lbl cd");
    expect(read([text("x𝒶"), styled("b", [text("bc")], inline), text(" de")])).toBe("X𝒶bc De");
    expect(read([text("x𝒶"), text(" cd ef")])).toBe("X𝒶 Cd Ef");
    const option = elementNode("option", [text("op")], { label: "op" });
    const select = styled(
      "select",
      [option],
      { display: "inline-block" },
      {
        selectedOptions: [option],
      }
    );
    expect(read([text("ab"), select, text("cd")])).toBe("Ab op cd");
    // A replaced element is a space, and a broken image shows its alt.
    const img = (alt: string, naturalWidth: number) =>
      styled("img", [], inline, { __attrs: { alt }, naturalWidth });
    expect(read([text("ab"), img("", 5), text("cd")])).toBe("AbCd");
    expect(read([text("ab"), img("pic", 5), text("cd")])).toBe("Ab pic Cd");
    expect(read([text("ab"), img("pic", 0), text("cd")])).toBe("Ab pic cd");
    const svgTitle = elementNode("title", [text("q")], {
      namespaceURI: "http://www.w3.org/2000/svg",
      textContent: "q",
    });
    const svg = styled("svg", [svgTitle], inline, { namespaceURI: "http://www.w3.org/2000/svg" });
    expect(read([text("ab"), svg, text("cd")])).toBe("Ab q Cd");
    // An atomic inline starts as a new box, and what follows runs on from its text.
    const box = (display: string, kids: unknown[]) => styled("span", kids, { display });
    expect(read([text("ab"), box("inline-block", [text("cd")]), text("ef")])).toBe("Ab Cd ef");
    expect(read([text("ab"), box("contents", [text("cd")]), text("ef")])).toBe("Ab cd ef");
    // A block-level box ends in an anonymous block in a block container, not in an inline.
    expect(read([text("ab"), box("block", [text("cd")]), text("ef")])).toBe("Ab Cd Ef");
    expect(read([text("ab"), box("block", [text("cd")]), text("ef")], "inline")).toBe("Ab Cd ef");
    const blockInContents = box("contents", [box("block", [text("cd")])]);
    expect(read([text("ab"), blockInContents, text("ef")], "inline")).toBe("Ab Cd ef");
    expect(read([text("ab"), el({ tag: "br", rect: ZERO }), text("cd")])).toBe("Ab Cd");
    const pseudo = (which: string, display: string, kids: unknown[], parent = "inline") => {
      const node = box(parent, kids);
      node.__pseudo = {
        [which]: { display, visibility: "visible", content: '"cd"', ...capital },
      };
      return node;
    };
    expect(read([text("x"), pseudo("::before", "inline-block", [text("ab")])])).toBe("XCd ab");
    expect(read([pseudo("::after", "inline-block", [text("ab")])])).toBe("Ab Cd");
    expect(read([pseudo("::after", "inline", [text("ab")])])).toBe("Abcd");
    expect(read([text("x"), pseudo("::before", "block", [text("ab")], "block")])).toBe("X Cd Ab");
    expect(read([text("x"), pseudo("::before", "block", [text("ab")])])).toBe("XCd ab");
    // Laid-out content left out of the name still runs capitalize's words on.
    const unread = (kids: unknown[], style: Record<string, string>, attrs = {}) =>
      styled("span", kids, style, { __attrs: attrs });
    expect(
      read([unread([text("delete")], inline, { "aria-hidden": "true" }), text("remove item")])
    ).toBe("remove Item");
    for (const [style, attrs] of [
      [inline, { "aria-hidden": "true" }],
      [{ display: "inline", visibility: "hidden" }, {}],
      [inline, { inert: "" }],
    ]) {
      expect(read([text("a "), unread([text("xy")], style, attrs), text("bar")])).toBe("A bar");
    }
    expect(read([text("a "), unread([text("xy")], { display: "none" }), text("bar")])).toBe(
      "A Bar"
    );
    expect(
      read([
        text("ab"),
        unread([text("xy")], { display: "inline-block", visibility: "hidden" }),
        text("cd"),
      ])
    ).toBe("Abcd");
    const hiddenBr = Object.assign(el({ tag: "br", rect: ZERO, style: inline }), {
      nodeType: 1,
      __attrs: { "aria-hidden": "true" },
    });
    expect(read([text("ab"), hiddenBr, text("cd")])).toBe("AbCd");
  });

  it("runs an inline target's capitalized text on from what is laid out before it, as Chrome does", () => {
    // The target sits in a <p> after `before`, in a <span> if wrap; the <p> follows text.
    // If slot, the target and `before` are a host's light children, in its shadow's <slot>.
    const label = (
      before: unknown[],
      target: Record<string, string> = {},
      { wrap = false, pseudo = "", slot = false } = {}
    ) => {
      const span = elementNode("span", [text("bar baz")], { __attrs: { id: "lbl" } });
      Object.assign(
        span.__style as Record<string, string>,
        { textTransform: "capitalize" },
        target
      );
      let inner: unknown = wrap ? elementNode("span", [span], { children: [span] }) : span;
      if (slot) {
        const slotEl = elementNode("slot", [], { __assigned: [...before, span] });
        Object.setPrototypeOf(slotEl, MockHTMLSlotElement.prototype);
        (slotEl.__style as Record<string, string>).display = "contents";
        span.assignedSlot = slotEl;
        const host = el({
          tag: "x-h",
          rect: BOX,
          shadow: [slotEl],
          style: { display: "inline" },
          children: [span],
        });
        (host as MockElement & Record<string, unknown>).childNodes = [...before, span];
        inner = host;
        before = [];
      }
      const p = el({ tag: "p", rect: BOX, children: [inner as MockElement] }) as MockElement &
        Record<string, unknown>;
      p.childNodes = [...before, inner];
      if (pseudo) {
        p.__pseudo = { "::before": { display: "inline", visibility: "visible", content: pseudo } };
      }
      const div = el({ rect: BOX, children: [p] }) as MockElement & Record<string, unknown>;
      div.childNodes = [text("zz"), p];
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      return findById(run([button, div]).tree, "btn")!.label;
    };
    const styled = (kids: unknown[], style: Record<string, string>) => {
      const node = elementNode("span", kids);
      Object.assign(node.__style as Record<string, string>, style);
      return node;
    };
    expect(label([text("foo")])).toBe("bar Baz");
    expect(label([text("foo ")])).toBe("Bar Baz");
    expect(label([text("x𝒶")])).toBe("bar Baz");
    expect(label([styled([text("foo")], {})], {}, { wrap: true })).toBe("bar Baz");
    expect(label([styled([text("foo")], { display: "inline-block" })])).toBe("bar Baz");
    expect(label([text("foo"), styled([text("q ")], { display: "none" })])).toBe("bar Baz");
    expect(label([text("foo"), styled([text("q")], { visibility: "hidden" })])).toBe("bar Baz");
    expect(label([text("foo"), { nodeType: 8, nodeValue: " " }])).toBe("bar Baz");
    expect(label([text("foo"), styled([text("q")], { display: "block" })])).toBe("Bar Baz");
    const blockAfter = styled([text("foo")], {});
    blockAfter.__pseudo = {
      "::after": { display: "block", visibility: "visible", content: '"x"' },
    };
    expect(label([blockAfter])).toBe("bar Baz");
    expect(label([text("foo"), el({ tag: "br", rect: ZERO, style: { display: "inline" } })])).toBe(
      "Bar Baz"
    );
    expect(label([])).toBe("Bar Baz");
    expect(label([], {}, { pseudo: '"q"' })).toBe("bar Baz");
    expect(label([text("foo")], {}, { slot: true })).toBe("bar Baz");
    expect(label([text("foo ")], {}, { slot: true })).toBe("Bar Baz");
    expect(label([], {}, { slot: true })).toBe("Bar Baz");
    expect(label([text("foo")], { display: "contents" })).toBe("bar Baz");
    expect(label([text("foo")], { visibility: "hidden" })).toBe("bar Baz");
    expect(label([text("foo")], { display: "inline-block" })).toBe("Bar Baz");
  });

  it("leaves capitalized text as is when a page's Intl.Segmenter misbehaves", () => {
    const pages = [{ segment: () => null }, { segment: () => [{ index: 99 }] }];
    for (const page of pages) {
      const Segmenter = function () {
        return page;
      };
      const label = el({
        tag: "span",
        text: "ab cd",
        rect: BOX,
        attrs: { id: "lbl" },
        style: { display: "inline", textTransform: "capitalize" },
      });
      const button = el({
        tag: "button",
        rect: BOX,
        attrs: { "id": "btn", "aria-labelledby": "lbl" },
      });
      const { tree } = run([button, label], undefined, {}, "CSS1Compat", { Intl: { Segmenter } });
      expect(findById(tree, "btn")!.label).toBe("ab cd");
    }
  });

  it("stops reading an aria-labelledby target once its name is past the cut, naming it the same", () => {
    let reads = 0;
    const words = Array.from({ length: 1000 }, (_, i) => `w${i}`);
    const label = el({
      tag: "span",
      rect: BOX,
      attrs: { id: "lbl" },
      // Keeps the main walk off the target's own text, so only its name reads count.
      style: { visibility: "hidden" },
    }) as MockElement & Record<string, unknown>;
    label.childNodes = words.map((w) => ({
      nodeType: 3,
      get nodeValue() {
        reads++;
        return w;
      },
    }));
    // A spaced ::before is parted from the text only when the target's walk finishes.
    label.__pseudo = {
      "::before": { display: "inline-block", visibility: "visible", content: '"Head"' },
    };
    const button = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "btn", "aria-labelledby": "lbl" },
    });
    const { tree } = run([button, label]);
    expect(findById(tree, "btn")!.label).toBe(`Head ${words.join("")}`.slice(0, 200));
    // "Head" and w0..w68 make 201 non-whitespace characters.
    expect(reads).toBe(69);

    // Names read from aria-labels count too. A hidden target reads display:none children,
    // which the main walk skips.
    let labelReads = 0;
    const named = Array.from({ length: 1000 }, () => {
      const node = el({ tag: "span", rect: BOX, style: { display: "none" } });
      Object.defineProperty(node as unknown as Record<string, unknown>, "__attrs", {
        value: {
          get "aria-label"() {
            labelReads++;
            return "abcde";
          },
        },
      });
      return node;
    });
    const names = el({
      tag: "div",
      rect: BOX,
      attrs: { id: "names" },
      style: { visibility: "hidden" },
      children: named,
    }) as MockElement & Record<string, unknown>;
    names.childNodes = named;
    const other = el({
      tag: "button",
      rect: BOX,
      attrs: { "id": "b2", "aria-labelledby": "names" },
    });
    expect(findById(run([other, names]).tree, "b2")!.label).toBe(
      Array(1000).fill("abcde").join(" ").slice(0, 200)
    );
    expect(labelReads).toBe(41);

    // trim() strips U+FEFF, so it does not count toward the cut.
    expect(labelledBy([...Array(250).fill(text("\ufeff")), text("Real label")])).toBe("Real label");
  });

  it("leaves an ordinary visible element unchanged", () => {
    const { tree } = run([el({ text: "NORMAL", rect: BOX })]);
    expect(valuesOf(tree)).toContain("NORMAL");
  });

  // ---- box-less wrapper over invisible-only content must not become a phantom node ----
  it("drops a box-less wrapper whose non-zero content frame comes only from an invisible child", () => {
    // The wrapper has no own text; its single element child is visibility:hidden (pruned).
    // A real Range over the wrapper is non-zero because the child still lays out (the mock
    // Range now models that), but that must NOT resurrect the wrapper as an empty node with
    // a real frame — it paints nothing.
    const { tree } = run([
      el({
        attrs: { id: "phantom-wrap" },
        style: { display: "contents" },
        rect: ZERO,
        children: [el({ text: "HIDDENKID", style: { visibility: "hidden" }, rect: BOX })],
      }),
    ]);
    expect(identifiersOf(tree)).not.toContain("phantom-wrap");
    expect(valuesOf(tree)).not.toContain("HIDDENKID");
  });

  it("keeps a box-less wrapper with own painting text even when it also has an invisible child", () => {
    // Own text paints, so the wrapper is real; the invisible child is just pruned.
    const { tree } = run([
      el({
        text: "REALTEXT",
        content: { x: 0, y: 40, w: 60, h: 12 },
        style: { display: "contents" },
        rect: ZERO,
        children: [el({ text: "HIDDENKID2", style: { visibility: "hidden" }, rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).toContain("REALTEXT");
    expect(valuesOf(tree)).not.toContain("HIDDENKID2");
    // The wrapper's frame is its OWN text rect ({0,40,60,12} → 0.06 x 0.012),
    // NOT the union with the invisible child's still-laid-out box (BOX reaches
    // y=130, which would have made the frame ~0.09 tall and mis-placed the tap
    // point). selectNodeContents over the element would have picked up BOX; the
    // own-text-only measurement does not.
    const findByValue = (
      n: Record<string, unknown> | null,
      v: string
    ): Record<string, unknown> | null => {
      if (!n) return null;
      if (n.value === v) return n;
      for (const c of (n.children as Record<string, unknown>[]) ?? []) {
        const r = findByValue(c, v);
        if (r) return r;
      }
      return null;
    };
    const real = findByValue(tree as Record<string, unknown>, "REALTEXT");
    const f = real!.frame as { y: number; width: number; height: number };
    expect(f.width).toBeCloseTo(0.06, 5);
    expect(f.height).toBeCloseTo(0.012, 5);
  });

  it("keeps a box-less wrapper's SEMANTIC role instead of promoting it away", () => {
    // A display:contents <nav> (semantic role) with a single child and no
    // clickable/name/text/id of its own must NOT be promoted to its child —
    // that would silently drop the "nav" role. Only a plain <div> layer is
    // promoted (see "still promotes an anonymous box-less wrapper" above).
    const { tree } = run([
      el({
        tag: "nav",
        style: { display: "contents" },
        rect: ZERO,
        children: [el({ text: "NAVITEM", rect: BOX })],
      }),
    ]);
    expect(rolesOf(tree)).toContain("nav");
    expect(valuesOf(tree)).toContain("NAVITEM");
  });

  it("a large fully visibility:hidden subtree does not starve the node budget", () => {
    // A closed drawer/modal can be a large visibility:hidden subtree. Descending
    // into it (to catch a visibility:visible override) must not spend the node
    // budget on nodes that emit nothing, or genuinely visible content elsewhere
    // gets truncated. MAX_NODES is 5000; 5100 hidden nodes before a visible one
    // used to exhaust it.
    const hiddenKids: MockElement[] = [];
    for (let i = 0; i < 5100; i++) {
      hiddenKids.push(el({ text: "HK" + i, style: { visibility: "hidden" }, rect: BOX }));
    }
    const { tree, truncated } = run([
      el({ style: { display: "contents" }, rect: ZERO, children: hiddenKids }),
      el({ text: "VISIBLE_AFTER", rect: BOX }),
    ]);
    expect(truncated).toBe(false);
    expect(valuesOf(tree)).toContain("VISIBLE_AFTER");
    expect(valuesOf(tree)).not.toContain("HK0");
  });

  // ---- visibility:hidden inherits but a descendant can override it back to visible ----
  it("surfaces a visibility:visible descendant nested under a visibility:hidden ancestor", () => {
    const { tree } = run([
      el({
        style: { visibility: "hidden" },
        rect: { x: 0, y: 100, w: 200, h: 200 },
        children: [el({ text: "OVERRIDE", style: { visibility: "visible" }, rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).toContain("OVERRIDE");
  });

  it("suppresses a visibility:hidden element's own text but keeps its visible child", () => {
    const { tree } = run([
      el({
        text: "HIDDENOWN",
        style: { visibility: "hidden" },
        rect: { x: 0, y: 100, w: 200, h: 200 },
        children: [el({ text: "VISIBLECHILD", style: { visibility: "visible" }, rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).toContain("VISIBLECHILD");
    expect(valuesOf(tree)).not.toContain("HIDDENOWN");
  });

  it("treats a visibility:collapse element as a visibility:hidden one, which Chrome never hits", () => {
    const collapsed = Array.from({ length: 5100 }, (_, i) =>
      el({ text: "CK" + i, style: { visibility: "collapse" }, rect: BOX })
    );
    const { tree, truncated } = run([
      el({ tag: "button", text: "COLLAPSED", style: { visibility: "collapse" }, rect: BOX }),
      el({
        text: "COLLAPSEDOWN",
        style: { visibility: "collapse" },
        rect: { x: 0, y: 100, w: 200, h: 200 },
        children: [el({ text: "VISIBLECHILD", style: { visibility: "visible" }, rect: BOX })],
      }),
      el({ style: { display: "contents" }, rect: ZERO, children: collapsed }),
      el({ text: "VISIBLE_AFTER", rect: BOX }),
    ]);
    expect(truncated).toBe(false);
    expect(valuesOf(tree)).toEqual(["VISIBLECHILD", "VISIBLE_AFTER"]);
  });

  it("prunes a fully visibility:hidden subtree with no visible descendant (no phantom)", () => {
    const { tree } = run([
      el({
        style: { visibility: "hidden" },
        rect: { x: 0, y: 100, w: 200, h: 200 },
        children: [el({ text: "ALLHIDDEN", style: { visibility: "hidden" }, rect: BOX })],
      }),
    ]);
    expect(valuesOf(tree)).not.toContain("ALLHIDDEN");
    // Only the html/body scaffold survives — no phantom node for the hidden subtree.
    expect(identifiersOf(tree)).toEqual([]);
  });

  // ---- promotion must not discard an identifier ----
  it("keeps a box-less wrapper's identifier instead of promoting it away", () => {
    const { tree } = run([
      el({
        attrs: { id: "keepme" },
        style: { display: "contents" },
        rect: ZERO,
        children: [el({ text: "INNER5", rect: BOX })],
      }),
    ]);
    expect(identifiersOf(tree)).toContain("keepme");
    expect(valuesOf(tree)).toContain("INNER5");
  });

  it("keeps a boxed structural div's identifier instead of collapsing it away", () => {
    const { tree } = run([
      el({
        attrs: { "data-testid": "structural" },
        rect: { x: 0, y: 100, w: 200, h: 200 },
        children: [el({ text: "INNER5C", rect: BOX })],
      }),
    ]);
    expect(identifiersOf(tree)).toContain("structural");
    expect(valuesOf(tree)).toContain("INNER5C");
  });

  it("still promotes an anonymous box-less wrapper (no identifier) to its single child", () => {
    const withWrap = run([
      el({
        style: { display: "contents" },
        rect: ZERO,
        children: [el({ text: "SOLO", rect: BOX })],
      }),
    ]);
    const withoutWrap = run([el({ text: "SOLO", rect: BOX })]);
    expect(valuesOf(withWrap.tree)).toContain("SOLO");
    // The wrapper adds no node — identical node count to the bare child.
    expect(countNodes(withWrap.tree)).toBe(countNodes(withoutWrap.tree));
    expect(identifiersOf(withWrap.tree)).toEqual([]);
  });

  // ---- box-less node framing: unionFrame across multiple children (emitted, not promoted) ----
  it("frames an emitted box-less multi-child wrapper by the union of its children (unionFrame)", () => {
    const { tree } = run([
      el({
        attrs: { role: "button", id: "unioned" }, // clickable + named -> emitted, not promoted
        style: { display: "contents" },
        rect: ZERO,
        children: [
          el({ text: "A", rect: { x: 100, y: 100, w: 100, h: 20 } }),
          el({ text: "B", rect: { x: 300, y: 400, w: 100, h: 20 } }),
        ],
      }),
    ]);
    const node = findById(tree, "unioned");
    expect(node).toBeTruthy();
    expect((node!.children as unknown[]).length).toBe(2);
    const f = node!.frame as { x: number; y: number; width: number; height: number };
    // union of (100,100,100,20) and (300,400,100,20): x=100 y=100 right=400 bottom=420
    expect(f.x).toBeCloseTo(0.1, 6);
    expect(f.y).toBeCloseTo(0.1, 6);
    expect(f.width).toBeCloseTo(0.3, 6); // (400-100)/1000
    expect(f.height).toBeCloseTo(0.32, 6); // (420-100)/1000
  });

  it("frames a promoted box-less single-child node by the child's own rect", () => {
    const { tree } = run([
      el({
        style: { display: "contents" },
        rect: ZERO,
        children: [el({ text: "SOLO2", rect: BOX })],
      }),
    ]);
    const node = findById(tree, "");
    // The promoted node is the child itself; find it by value and check its frame == BOX.
    const child = (function find(
      n: Record<string, unknown> | null
    ): Record<string, unknown> | null {
      if (!n) return null;
      if (n.value === "SOLO2") return n;
      for (const c of (n.children as Record<string, unknown>[]) ?? []) {
        const r = find(c);
        if (r) return r;
      }
      return null;
    })(tree as Record<string, unknown>);
    expect(child).toBeTruthy();
    const f = child!.frame as { x: number; y: number; width: number; height: number };
    expect(f.x).toBeCloseTo(BOX.x / W, 6);
    expect(f.y).toBeCloseTo(BOX.y / H, 6);
    expect(f.width).toBeCloseTo(BOX.w / W, 6);
    expect(f.height).toBeCloseTo(BOX.h / H, 6);
    expect(node).toBeNull(); // sanity: no node literally identified by "" exists
  });

  // ---- shadow DOM + iframe piercing (previously uncovered) ----
  it("pierces an open shadow root and surfaces its content", () => {
    const { tree } = run([
      el({ tag: "my-widget", rect: BOX, shadow: [el({ text: "SHADOWTEXT", rect: BOX })] }),
    ]);
    expect(valuesOf(tree)).toContain("SHADOWTEXT");
  });

  it("reads a <br> between own text nodes as a space", () => {
    const div = el({ rect: BOX, attrs: { id: "nl" } }) as MockElement & Record<string, unknown>;
    const br = Object.assign(el({ tag: "br", rect: ZERO }), { nodeType: 1 });
    div.childNodes = [{ nodeType: 3, nodeValue: "alpha" }, br, { nodeType: 3, nodeValue: "beta" }];
    const { tree } = run([div]);
    expect(findById(tree, "nl")!.value).toBe("alpha beta");
  });

  it("skips a comment child between own text nodes", () => {
    // Element.prototype getters throw on a Comment, which would abort the whole walk.
    const div = el({ rect: BOX, attrs: { id: "nl" } }) as MockElement & Record<string, unknown>;
    div.childNodes = [
      { nodeType: 3, nodeValue: "alpha" },
      { nodeType: 8, nodeValue: " note " },
      { nodeType: 3, nodeValue: "beta" },
    ];
    const { tree } = run([div]);
    expect(findById(tree, "nl")!.value).toBe("alphabeta");
  });

  it("reads a non-HTML br element as nothing, since it renders inline", () => {
    // An SVG, MathML or null-namespace <br>, or createElementNS(XHTML, "BR") (localName
    // "BR"), is not a line break even though its tagName lowercases to "br".
    for (const [localName, namespaceURI] of [
      ["br", "http://www.w3.org/2000/svg"],
      ["br", "http://www.w3.org/1998/Math/MathML"],
      ["br", null],
      ["BR", "http://www.w3.org/1999/xhtml"],
    ]) {
      const div = el({ rect: BOX, attrs: { id: "nl" } }) as MockElement & Record<string, unknown>;
      const br = Object.assign(el({ tag: "br", rect: ZERO }), {
        nodeType: 1,
        localName,
        namespaceURI,
      });
      div.childNodes = [
        { nodeType: 3, nodeValue: "alpha" },
        br,
        { nodeType: 3, nodeValue: "beta" },
      ];
      const { tree } = run([div]);
      expect(findById(tree, "nl")!.value).toBe("alphabeta");
    }
  });

  it("reads a display:none <br> as nothing, since the words around it stay joined", () => {
    const div = el({ rect: BOX, attrs: { id: "nl" } }) as MockElement & Record<string, unknown>;
    const br = Object.assign(el({ tag: "br", rect: ZERO, style: { display: "none" } }), {
      nodeType: 1,
    });
    div.childNodes = [{ nodeType: 3, nodeValue: "alpha" }, br, { nodeType: 3, nodeValue: "beta" }];
    const { tree } = run([div]);
    expect(findById(tree, "nl")!.value).toBe("alphabeta");
  });

  // ---- a password input's typed value must never become its label ----
  it("never reads a password input's typed value as its accessible name", () => {
    // A placeholder-less password input (floating/uncontrolled-label pattern)
    // with a typed value: the aria/placeholder/title fallbacks are all empty,
    // and the value fallback must be skipped — otherwise the plaintext secret
    // becomes node.label and reaches every describe consumer verbatim.
    const { tree } = run([
      inputEl({ type: "password", value: "hunter2", attrs: { id: "pw" }, rect: BOX }),
    ]);
    const pw = findById(tree, "pw");
    expect(pw).toBeTruthy();
    expect(pw!.password).toBe(true);
    expect(pw!.label).toBeUndefined();
    expect(JSON.stringify(tree)).not.toContain("hunter2");
  });

  it("reads a form control's current value beside its placeholder name, never a secret's", () => {
    const area = Object.assign(
      el({ tag: "textarea", text: "default", attrs: { id: "ta" }, rect: BOX }),
      { value: "typed note", placeholder: "Notes" }
    );
    Object.setPrototypeOf(area, MockHTMLTextAreaElement.prototype);
    const option = { label: "Large" };
    // A secret field with no placeholder inside a <label>: its value never becomes a name.
    const wrapped = (id: string, caption: string, autocomplete: string, value: string) => {
      const field = inputEl({ type: "text", value, attrs: { id, autocomplete }, rect: BOX });
      const label = el({
        tag: "label",
        rect: BOX,
        attrs: { id: `${id}-label` },
        children: [field],
      }) as MockElement & Record<string, unknown>;
      label.childNodes = [text(caption), field];
      return label;
    };
    const { tree } = run([
      wrapped("otp2", "Code ", "one-time-code", "554433"),
      wrapped("card2", "Card ", "cc-number", "5500005555555559"),
      el({ tag: "button", rect: BOX, attrs: { "id": "go", "aria-labelledby": "otp2-label" } }),
      inputEl({ type: "text", value: "abc", placeholder: "Search", attrs: { id: "q" }, rect: BOX }),
      inputEl({
        type: "password",
        value: "hunter2",
        placeholder: "PIN",
        attrs: { id: "pw" },
        rect: BOX,
      }),
      // A one-time code and card details are as secret as a password.
      inputEl({
        type: "text",
        value: "482913",
        placeholder: "Code",
        attrs: { id: "otp", autocomplete: "one-time-code" },
        rect: BOX,
      }),
      inputEl({
        type: "tel",
        value: "4111111111111111",
        placeholder: "Card number",
        attrs: { id: "card", autocomplete: "billing CC-Number" },
        rect: BOX,
      }),
      area,
      Object.assign(el({ tag: "select", attrs: { id: "size" }, rect: BOX }), {
        selectedOptions: [option],
      }),
    ]);
    const read = (id: string) => {
      const node = findById(tree, id)!;
      return { label: node.label, value: node.value };
    };
    expect(read("q")).toEqual({ label: "Search", value: "abc" });
    expect(read("pw")).toEqual({ label: "PIN", value: undefined });
    expect(read("otp")).toEqual({ label: "Code", value: undefined });
    expect(read("card")).toEqual({ label: "Card number", value: undefined });
    // The live value, not the stale default the child text holds.
    expect(read("ta")).toEqual({ label: "Notes", value: "typed note" });
    expect(read("size").value).toBe("Large");
    expect(read("otp2")).toEqual({ label: undefined, value: undefined });
    expect(read("card2")).toEqual({ label: undefined, value: undefined });
    expect(read("otp2-label").value).toBe("Code");
    // Read into another element's name, a secret field shows bullets, as a password does.
    expect(read("go").label).toBe("Code \u2022\u2022\u2022\u2022\u2022\u2022");
    for (const secret of ["hunter2", "482913", "4111111111111111", "554433", "5500005555555559"]) {
      expect(JSON.stringify(tree)).not.toContain(secret);
    }
  });

  it("still reads a non-password input's or textarea's value as its accessible name", () => {
    const { tree } = run([
      inputEl({ type: "text", value: "typed text", attrs: { id: "txt" }, rect: BOX }),
      textareaEl({ value: "typed text", attrs: { id: "ta" }, rect: BOX }),
    ]);
    expect(findById(tree, "txt")!.label).toBe("typed text");
    expect(findById(tree, "ta")!.label).toBe("typed text");
  });

  // Documented in reference/e2e-yaml.mdx.
  it("reads a field's aria-label, aria-labelledby or placeholder and then its value (a date input only the label), skips an aria-labelledby that names no element, reads an element's title, and reads a label once when its shown text is the same", () => {
    const labelEl = el({ text: "Email", attrs: { id: "lbl" }, rect: BOX });
    const field = { type: "text", value: "abc", rect: BOX };
    const { tree } = run([
      inputEl({ ...field, attrs: { "id": "aria", "aria-label": "Name" } }),
      inputEl({ ...field, attrs: { "id": "lb", "aria-labelledby": "lbl" } }),
      labelEl,
      inputEl({ ...field, placeholder: "Type here", attrs: { id: "ph" } }),
      inputEl({
        ...field,
        placeholder: "Search",
        attrs: { "id": "dangling", "aria-labelledby": "nope" },
      }),
      textareaEl({ value: "abc", placeholder: "Notes", attrs: { id: "ta-ph" }, rect: BOX }),
      inputEl({ attrs: { id: "titled", title: "Hint" }, rect: BOX }),
      el({
        attrs: { "id": "editor", "contenteditable": "true", "aria-label": "Compose" },
        rect: BOX,
      }),
      el({ text: "Hello", attrs: { id: "tip", title: "Tip" }, rect: BOX }),
      el({ text: "Close", attrs: { "id": "same", "aria-label": "Close" }, rect: BOX }),
      el({
        text: "Close",
        attrs: { "id": "upper", "aria-label": "Close" },
        style: { textTransform: "uppercase" },
        rect: BOX,
      }),
      inputEl({
        type: "date",
        value: "2024-06-05",
        attrs: { "id": "date", "aria-label": "Day" },
        rect: BOX,
      }),
    ]);
    expect(findById(tree, "aria")).toMatchObject({ label: "Name", value: "abc" });
    expect(findById(tree, "lb")).toMatchObject({ label: "Email", value: "abc" });
    expect(findById(tree, "ph")).toMatchObject({ label: "Type here", value: "abc" });
    expect(findById(tree, "dangling")).toMatchObject({ label: "Search", value: "abc" });
    expect(findById(tree, "ta-ph")).toMatchObject({ label: "Notes", value: "abc" });
    expect(findById(tree, "titled")).toMatchObject({ label: "Hint" });
    expect(findById(tree, "editor")).toMatchObject({ label: "Compose" });
    expect(findById(tree, "tip")).toMatchObject({ label: "Tip", value: "Hello" });
    expect(findById(tree, "same")).toMatchObject({ label: "Close" });
    expect(findById(tree, "same")?.value).toBeUndefined();
    expect(findById(tree, "upper")).toMatchObject({ label: "Close", value: "CLOSE" });
    expect(findById(tree, "date")).toMatchObject({ label: "Day" });
    expect(findById(tree, "date")?.value).toBeUndefined();
  });

  // Documented in reference/e2e-yaml.mdx.
  it("cuts each label and text at 200 characters, so a label the same as a longer text is read twice", () => {
    const long = "a".repeat(250);
    const cut = long.slice(0, 200);
    const target = el({ text: long, attrs: { id: "long-target" }, rect: BOX });
    const img = el({ tag: "img", attrs: { id: "long-alt" }, rect: BOX }) as MockElement &
      Record<string, unknown>;
    Object.setPrototypeOf(img, MockHTMLImageElement.prototype);
    img.alt = long;
    const { tree } = run([
      el({ text: long, attrs: { "id": "same-long", "aria-label": long }, rect: BOX }),
      el({ text: long, attrs: { id: "plain-long" }, rect: BOX }),
      target,
      inputEl({ attrs: { "id": "long-labelledby", "aria-labelledby": "long-target" }, rect: BOX }),
      inputEl({ placeholder: long, attrs: { id: "long-placeholder" }, rect: BOX }),
      inputEl({ value: long, attrs: { id: "long-value" }, rect: BOX }),
      img,
      el({ attrs: { id: "long-title", title: long }, rect: BOX }),
    ]);
    expect(findById(tree, "same-long")).toMatchObject({ label: cut, value: cut });
    expect(findById(tree, "plain-long")).toMatchObject({ value: cut });
    expect(findById(tree, "plain-long")?.label).toBeUndefined();
    for (const id of [
      "long-labelledby",
      "long-placeholder",
      "long-value",
      "long-alt",
      "long-title",
    ]) {
      expect(findById(tree, id)?.label, id).toBe(cut);
    }
  });

  it("reads a textarea's typed text, never its default text, so a cleared one reads no text", () => {
    const { tree } = run([
      textareaEl({ text: "Draft", attrs: { id: "cleared" }, rect: BOX }),
      textareaEl({
        text: "Draft",
        value: "Final",
        placeholder: "Notes",
        attrs: { id: "edited" },
        rect: BOX,
      }),
    ]);
    const cleared = findById(tree, "cleared")!;
    expect([cleared.label, cleared.value]).toEqual([undefined, undefined]);
    expect(findById(tree, "edited")).toMatchObject({ label: "Notes", value: "Final" });
    expect(JSON.stringify(tree)).not.toContain("Draft");
  });

  it("reads a checkbox, radio, range or color input's value and an img's alt before its title", () => {
    const img = el({ tag: "img", attrs: { id: "logo", title: "Tip" }, rect: BOX }) as MockElement &
      Record<string, unknown>;
    Object.setPrototypeOf(img, MockHTMLImageElement.prototype);
    img.alt = "Logo";
    const { tree } = run([
      inputEl({ type: "checkbox", value: "on", attrs: { id: "cb" }, rect: BOX }),
      inputEl({ type: "radio", value: "on", attrs: { id: "rd" }, rect: BOX }),
      inputEl({ type: "range", value: "50", attrs: { id: "rg" }, rect: BOX }),
      inputEl({ type: "color", value: "#000000", attrs: { id: "col" }, rect: BOX }),
      img,
    ]);
    expect(findById(tree, "cb")).toMatchObject({ label: "on" });
    expect(findById(tree, "rd")).toMatchObject({ label: "on" });
    expect(findById(tree, "rg")).toMatchObject({ label: "50" });
    expect(findById(tree, "col")).toMatchObject({ label: "#000000" });
    expect(findById(tree, "logo")).toMatchObject({ label: "Logo" });
  });

  // ---- input focus (the flow type directive's focus wait reads this) ----
  it("marks the document's activeElement as focused, excluding the body", () => {
    const focusedInput = el({ tag: "input", attrs: { id: "focused-input" }, rect: BOX });
    const otherInput = el({
      tag: "input",
      attrs: { id: "other-input" },
      rect: { x: 0, y: 200, w: 200, h: 30 },
    });
    const body = el({
      tag: "body",
      attrs: { id: "the-body" },
      rect: { x: 0, y: 0, w: W, h: H },
      children: [focusedInput, otherInput],
    });
    // MockDocument defines no activeElement/body accessors, so the script's
    // protoGetter falls back to direct reads: a stub document with them is enough. The body being activeElement (the no-focus default) must NOT
    // mark it focused.
    const doc = { activeElement: focusedInput, body };
    for (const n of [focusedInput, otherInput, body]) {
      (n as unknown as Record<string, unknown>).ownerDocument = doc;
    }

    const { tree } = run([body]);
    expect(findById(tree, "focused-input")!.focused).toBe(true);
    expect(findById(tree, "other-input")!.focused).toBeUndefined();

    doc.activeElement = body;
    const { tree: unfocusedTree } = run([body]);
    expect(findById(unfocusedTree, "focused-input")!.focused).toBeUndefined();
    expect(findById(unfocusedTree, "the-body")!.focused).toBeUndefined();
  });

  it("never flags the host <iframe> that holds the focus of its subdocument", () => {
    // The outer document reports the host as its activeElement.
    const iframe = el({ tag: "iframe", attrs: { id: "the-iframe" }, rect: BOX });
    (iframe as unknown as Record<string, unknown>).ownerDocument = { activeElement: iframe };
    const { tree } = run([iframe]);
    expect(findById(tree, "the-iframe")!.focused).toBeUndefined();
  });

  // ---- a missing captured accessor must degrade, not abort the whole describe ----
  it("degrades instead of aborting when a captured prototype accessor is absent", () => {
    // scrollHeight is read only for overflow:auto/scroll nodes. Removing its prototype
    // accessor made the old `getOwnPropertyDescriptor(...).get` throw at script top and
    // abort the entire describe; protoGetter now falls back to a direct read.
    const saved = Object.getOwnPropertyDescriptor(MockElement.prototype, "scrollHeight");
    delete (MockElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    try {
      let out: { tree: unknown } | undefined;
      expect(() => {
        out = run([el({ text: "STILLHERE", rect: BOX, style: { overflow: "auto" } })]);
      }).not.toThrow();
      expect(valuesOf(out!.tree)).toContain("STILLHERE");
    } finally {
      Object.defineProperty(MockElement.prototype, "scrollHeight", saved!);
    }
  });
});

// Frame in mock px (W = H = 1000), rounded so float noise never decides an assertion.
function pxFrame(
  tree: unknown,
  id: string,
  key: "frame" | "clipBounds" = "frame"
): { x: number; y: number; w: number; h: number } {
  const node = findById(tree, id);
  if (!node) throw new Error(`no node identified ${id}`);
  const f = node[key] as { x: number; y: number; width: number; height: number };
  const r = (v: number) => Math.round(v * 1e3 * 1e3) / 1e3;
  return { x: r(f.x), y: r(f.y), w: r(f.width), h: r(f.height) };
}

// A 300x100 scroll container at the origin with a 1px border and a 15px scrollbar:
// its padding box (the clip edge) is x 1..286, y 1..99.
function scroller(children: MockElement[], opts: Opts = {}): MockElement {
  return el({
    attrs: { id: "sc" },
    rect: { x: 0, y: 0, w: 300, h: 100 },
    client: { left: 1, top: 1, width: 285, height: 98 },
    offset: { width: 300, height: 100 },
    scrollSize: { width: 285, height: 400 },
    ...opts,
    style: { overflow: "auto", ...opts.style },
    children,
  });
}

const row = (id: string, rect: Rect, style: Record<string, string> = {}) =>
  el({ attrs: { id, onclick: "" }, text: id, rect, style });

describe("DESCRIBE_DOM_SCRIPT overflow clipping", () => {
  it("frames rows by what their scroll container shows: whole, cut at the clip edge, or none", () => {
    const { tree } = run([
      scroller([
        row("in", { x: 1, y: 1, w: 285, h: 40 }),
        row("part", { x: 1, y: 81, w: 285, h: 40 }),
        row("out", { x: 1, y: 121, w: 285, h: 40 }),
      ]),
    ]);
    expect(pxFrame(tree, "in")).toEqual({ x: 1, y: 1, w: 285, h: 40 });
    expect(pxFrame(tree, "part")).toEqual({ x: 1, y: 81, w: 285, h: 18 });
    expect(pxFrame(tree, "out").h).toBe(0);
    // A cut row carries the clip window along the axis it is cut on.
    expect(findById(tree, "in")!.clipBounds).toBeUndefined();
    expect(findById(tree, "out")!.clipBounds).toBeUndefined();
    expect(pxFrame(tree, "part", "clipBounds")).toEqual({ x: 0, y: 1, w: 1000, h: 98 });
    // The container's own frame is its border box, not its clip.
    expect(pxFrame(tree, "sc")).toEqual({ x: 0, y: 0, w: 300, h: 100 });
  });

  it("clips, anchors and follows slots on a page whose script replaced window.Map and window.Set", () => {
    // A classic page script's \`var Map = ...\` replaces the global property itself.
    const page = () => {
      const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
      const slottedOut = row("slot-out", { x: 1, y: 261, w: 200, h: 40 });
      (slottedOut as Record<string, unknown>).assignedSlot = slot;
      const shadowScroller = el({
        rect: { x: 1, y: 201, w: 200, h: 50 },
        client: { left: 0, top: 0, width: 200, height: 50 },
        style: { overflow: "auto" },
        children: [slot],
      });
      (slot as Record<string, unknown>).parentNode = shadowScroller;
      return [
        scroller([row("cut", { x: 1, y: 81, w: 285, h: 40 })], {
          painted: { x: 0, y: 0, w: 300, h: 100 },
        }),
        el({
          tag: "x-host",
          rect: { x: 1, y: 201, w: 200, h: 50 },
          children: [slottedOut],
          shadow: [shadowScroller],
        }),
        row("gone", { x: 1, y: 400, w: 50, h: 20 }, { display: "none" }),
      ];
    };
    const builtin = run(page()).tree;
    // Immutable.Map's set returns a new map, leaving the receiver empty.
    class PersistentMap {
      get() {
        return undefined;
      }
      has() {
        return false;
      }
      set() {
        return new PersistentMap();
      }
    }
    class ArgMap extends Map {
      constructor(entries: { length: number }) {
        super();
        void entries.length;
      }
    }
    // Keys every element by the same string.
    class StringKeyMap extends Map {
      get(k: unknown) {
        return super.get(String(k));
      }
      has(k: unknown) {
        return super.has(String(k));
      }
      set(k: unknown, v: unknown) {
        return super.set(String(k), v);
      }
    }
    class NoGetMap extends Map {
      get() {
        return undefined;
      }
    }
    class NoHasMap extends Map {
      has() {
        return false;
      }
    }
    for (const globals of [
      { Map: { tiles: [] }, Set: class {} },
      { Map: class {} },
      { Map: PersistentMap },
      { Map: ArgMap },
      { Map: StringKeyMap },
      { Map: NoGetMap },
      { Map: NoHasMap },
    ]) {
      const replaced = run(page(), undefined, {}, "CSS1Compat", globals).tree;
      expect(replaced).toEqual(builtin);
    }
    expect(pxFrame(builtin, "cut")).toEqual({ x: 1, y: 81, w: 285, h: 18 });
    expect(findById(builtin, "cut")!.clipAnchors).toBeDefined();
    expect(pxFrame(builtin, "slot-out").h).toBe(0);
    expect(findById(builtin, "gone")).toBeNull();
  });

  it("describes a page whose own globals take the DOM interfaces' names", () => {
    const typed = <T extends object>(node: MockElement, C: new () => T, fields: object) =>
      Object.assign(Object.setPrototypeOf(node, C.prototype), fields) as MockElement;
    // A light child of a shadowless custom element, past its scroller's clip, is
    // hit-tested there.
    const cut = { x: 1, y: 81, w: 285, h: 40 };
    const page = (painted?: Rect) => [
      scroller([
        el({
          tag: "app-row",
          rect: ZERO,
          style: { display: "contents" },
          children: [el({ attrs: { id: "row", onclick: "" }, text: "row", rect: cut, painted })],
        }),
      ]),
      inputEl({ attrs: { id: "in" }, rect: BOX, placeholder: "Search" }),
      inputEl({ attrs: { id: "pw" }, rect: BOX, type: "password", value: "secret" }),
      typed(el({ tag: "textarea", attrs: { id: "ta" }, rect: BOX }), MockHTMLTextAreaElement, {
        placeholder: "Notes",
      }),
      typed(el({ tag: "img", attrs: { id: "im" }, rect: BOX }), MockHTMLImageElement, {
        alt: "Logo",
      }),
      el({ tag: "button", attrs: { "id": "sb", "aria-labelledby": "sl" }, rect: BOX }),
      Object.assign(el({ tag: "span", attrs: { id: "sl" }, style: { display: "inline" } }), {
        childNodes: [
          typed(
            el({ tag: "slot", text: "fb", style: { display: "contents" } }),
            MockHTMLSlotElement,
            {
              __assigned: [{ nodeType: 3, nodeValue: "slotted" }],
            }
          ),
        ],
      }),
      el({
        outerSvg: true,
        tag: "svg",
        rect: { x: 0, y: 200, w: 150, h: 90 },
        style: { display: "inline", overflow: "hidden", paddingRight: "20px" },
        children: [row("padding", { x: 135, y: 230, w: 10, h: 10 })],
      }),
    ];
    for (const painted of [undefined, cut]) {
      const builtin = run(page(painted)).tree;
      expect(findById(builtin, "in")!.label).toBe("Search");
      expect(findById(builtin, "ta")!.label).toBe("Notes");
      expect(findById(builtin, "im")!.label).toBe("Logo");
      expect(findById(builtin, "sb")!.label).toBe("slotted");
      expect(findById(builtin, "pw")!.password).toBe(true);
      expect(pxFrame(builtin, "padding").w).toBe(0);
      expect(pxFrame(builtin, "row")).toEqual(painted ? cut : { x: 1, y: 81, w: 285, h: 18 });
      for (const name of Object.keys(builtins)) {
        for (const value of [function () {}, class {}, { tiles: [] }, 5]) {
          const replaced = run(page(painted), undefined, {}, "CSS1Compat", { [name]: value }).tree;
          expect(replaced, `${name} = ${String(value)}`).toEqual(builtin);
        }
      }
    }
  });

  it("anchors a cut where a wheel reaches a scroller moving it in the cutter, farthest from the element", () => {
    // A pane spanning the whole screen height cuts the row at the screen's bottom.
    const pane = (kids: MockElement[], painted?: Rect) =>
      scroller(kids, {
        rect: { x: 0, y: 0, w: 300, h: H },
        client: { left: 0, top: 0, width: 285, height: H },
        offset: { width: 300, height: H },
        scrollSize: { width: 285, height: 2 * H },
        painted,
      });
    const cutRow = (painted?: Rect) =>
      el({ attrs: { id: "cut" }, rect: { x: 1, y: 950, w: 285, h: 100 }, painted });
    const PANE = { x: 0, y: 0, w: 300, h: H };
    const plain = run([pane([cutRow()], PANE)]).tree;
    expect(pxFrame(plain, "cut", "clipBounds")).toEqual({ x: 0, y: 0, w: W, h: H });
    expect(findById(plain, "cut")!.clipAnchors).toEqual({ y: { x: 0.0285, y: 0.1 } });
    const above = el({ attrs: { id: "cut" }, rect: { x: 1, y: -50, w: 285, h: 100 } });
    expect(findById(run([pane([above], PANE)]).tree, "cut")!.clipAnchors).toEqual({
      y: { x: 0.0285, y: 0.9 },
    });
    // Of nested cutters, the innermost's window first: a wheel on the outer one
    // carries the inner window along with the row.
    const list = el({
      rect: { x: 0, y: 500, w: 285, h: 400 },
      client: { left: 0, top: 0, width: 285, height: 400 },
      offset: { width: 285, height: 400 },
      scrollSize: { width: 285, height: 800 },
      style: { overflow: "auto" },
      painted: { x: 0, y: 500, w: 285, h: 400 },
      children: [el({ attrs: { id: "cut" }, rect: { x: 1, y: 850, w: 285, h: 200 } })],
    });
    expect(findById(run([pane([list], PANE)]).tree, "cut")!.clipAnchors).toEqual({
      y: { x: 0.0285, y: 0.54 },
    });
    // A fixed bar over the pane's upper part: the wheel there scrolls the page.
    const bar = el({
      rect: { x: 0, y: 0, w: 300, h: 300 },
      painted: { x: 0, y: 0, w: 300, h: 300 },
      style: { position: "fixed" },
    });
    const barred = run([pane([cutRow()], PANE), bar]).tree;
    expect(findById(barred, "cut")!.clipAnchors).toEqual({ y: { x: 0.0285, y: 0.5 } });
    // A frame's own document may take the wheel, though its element sits in the pane.
    const TOP = { x: 0, y: 0, w: 300, h: 300 };
    for (const tag of ["iframe", "frame", "object", "embed"]) {
      const frame = el({ tag, rect: TOP, painted: TOP });
      const framed = run([pane([frame, cutRow()], PANE)]).tree;
      expect(findById(framed, "cut")!.clipAnchors, tag).toEqual({ y: { x: 0.0285, y: 0.5 } });
    }
    // A scroller between the cutter and the row carries the row as it scrolls.
    const inner = el({
      rect: { x: 0, y: 0, w: 285, h: 2 * H },
      client: { left: 0, top: 0, width: 285, height: 2 * H },
      offset: { width: 285, height: 2 * H },
      scrollSize: { width: 285, height: 4 * H },
      style: { overflow: "auto" },
      painted: PANE,
      children: [cutRow()],
    });
    const carried = run([pane([inner])]).tree;
    expect(findById(carried, "cut")!.clipAnchors).toEqual({ y: { x: 0.0285, y: 0.1 } });
    // Else the row's visible centre: the cover's box spans the row, though it paints
    // (a clip-path) only above it.
    const cover = el({
      rect: { x: 0, y: 0, w: 300, h: H },
      painted: { x: 0, y: 0, w: 300, h: 950 },
      style: { position: "fixed" },
    });
    const covered = run([pane([cutRow({ x: 1, y: 950, w: 285, h: 50 })], PANE), cover]).tree;
    expect(findById(covered, "cut")!.clipAnchors).toEqual({ y: { x: 0.143, y: 0.975 } });
    // Where no wheel is seen to reach one, the cut window's centre across the row.
    const fallback = { y: { x: 0.143, y: 0.5 } };
    // The row scrolls itself, so a wheel on it moves the row's content instead.
    const own = el({
      attrs: { id: "cut" },
      rect: { x: 1, y: 950, w: 285, h: 100 },
      client: { left: 0, top: 0, width: 285, height: 100 },
      scrollSize: { width: 285, height: 400 },
      style: { overflow: "auto" },
      painted: { x: 1, y: 950, w: 285, h: 50 },
    });
    const self = run([pane([own], { x: 0, y: 940, w: 300, h: 60 })]).tree;
    expect(findById(self, "cut")!.clipAnchors).toEqual(fallback);
    const unseen = run([pane([cutRow()])]).tree;
    expect(pxFrame(unseen, "cut", "clipBounds")).toEqual({ x: 0, y: 0, w: W, h: H });
    expect(findById(unseen, "cut")!.clipAnchors).toEqual(fallback);
  });

  it("anchors a cut that also runs off screen by its part on screen", () => {
    // A pane twice the screen's width cuts the row at the screen's bottom, and the row
    // runs past its right edge; no wheel is seen to reach the pane.
    const offRight = el({ attrs: { id: "cut" }, rect: { x: 800, y: 950, w: 800, h: 100 } });
    const pane = scroller([offRight], {
      rect: { x: 0, y: 0, w: 2 * W, h: H },
      client: { left: 0, top: 0, width: 2 * W - 15, height: H },
      offset: { width: 2 * W, height: H },
      scrollSize: { width: 2 * W - 15, height: 2 * H },
    });
    const { tree } = run([pane]);
    expect(pxFrame(tree, "cut", "clipBounds")).toEqual({ x: 0, y: 0, w: W, h: H });
    expect(findById(tree, "cut")!.clipAnchors).toEqual({ y: { x: 0.9, y: 0.5 } });
  });

  it("anchors a cut in a strip beside the box every grid point lands on", () => {
    const LIST = { x: 0, y: 0, w: 300, h: 200 };
    const list = (kids: MockElement[]) =>
      scroller(kids, {
        rect: LIST,
        client: { left: 0, top: 0, width: 300, height: 200 },
        offset: { width: 300, height: 200 },
        scrollSize: { width: 300, height: 600 },
        painted: LIST,
      });
    // A carousel keeping the wheel fills the list but for a header strip above it, both
    // in a content container.
    const header = el({
      rect: { x: 0, y: 0, w: 300, h: 10 },
      painted: { x: 0, y: 0, w: 300, h: 10 },
    });
    const carousel = el({
      attrs: { id: "cut" },
      rect: { x: 0, y: 10, w: 300, h: 400 },
      client: { left: 0, top: 0, width: 300, height: 400 },
      offset: { width: 300, height: 400 },
      scrollSize: { width: 300, height: 400 },
      style: { overflowX: "hidden", overflowY: "auto", overscrollBehaviorY: "contain" },
      painted: { x: 0, y: 10, w: 300, h: 190 },
    });
    const content = el({ rect: { x: 0, y: 0, w: 300, h: 410 }, children: [header, carousel] });
    expect(findById(run([list([content])]).tree, "cut")!.clipAnchors).toEqual({
      y: { x: 0.15, y: 0.001 },
    });
    // A fixed overlay, its content inset in it, leaves a strip of the list at its right.
    const row = el({
      attrs: { id: "cut" },
      rect: { x: 0, y: 150, w: 300, h: 100 },
      painted: { x: 0, y: 150, w: 300, h: 50 },
    });
    const OVERLAY = { x: 0, y: 0, w: 290, h: 200 };
    const INSET = { x: 4, y: 4, w: 282, h: 192 };
    const overlay = el({
      rect: OVERLAY,
      painted: OVERLAY,
      style: { position: "fixed" },
      children: [el({ attrs: { id: "sheet" }, rect: INSET, painted: INSET })],
    });
    expect(findById(run([list([row]), overlay]).tree, "cut")!.clipAnchors).toEqual({
      y: { x: 0.295, y: 0.02 },
    });
  });

  it("keeps a strip's probe point where elementsFromPoint and a pixel-snapped wheel agree", () => {
    const thin = (LIST: Rect, COVER: Rect, row: Rect) => {
      const list = scroller([el({ attrs: { id: "cut" }, rect: row })], {
        rect: LIST,
        client: { left: 0, top: 0, width: LIST.w, height: LIST.h },
        offset: { width: LIST.w, height: LIST.h },
        scrollSize: { width: LIST.w, height: 3 * LIST.h },
        painted: LIST,
      });
      const cover = el({ rect: COVER, painted: COVER, style: { position: "fixed" } });
      return (
        findById(run([list, cover]).tree, "cut")!.clipAnchors as { y: { x: number; y: number } }
      ).y;
    };
    // A cover leaves 1.6px of the list above it: half a pixel past the strip's start.
    const near = thin(
      { x: 0, y: 50.7, w: 300, h: 949.3 },
      { x: 0, y: 52.3, w: 300, h: 947.7 },
      { x: 0, y: 950, w: 300, h: 100 }
    );
    expect(near.x).toBe(0.15);
    expect(near.y * H).toBeCloseTo(51.2, 9);
    // Below it: a pixel short of the strip's end.
    const far = thin(
      { x: 0, y: 0, w: 300, h: 949.3 },
      { x: 0, y: 0, w: 300, h: 947.7 },
      { x: 0, y: 900, w: 300, h: 100 }
    );
    expect(far.y * H).toBeCloseTo(948.3, 9);
    // A strip under a pixel is not probed: the cut window's centre across the row.
    const sliver = thin(
      { x: 0, y: 0, w: 300, h: 949.3 },
      { x: 0, y: 0, w: 300, h: 948.5 },
      { x: 0, y: 900, w: 300, h: 100 }
    );
    expect(sliver.x).toBe(0.15);
    expect(sliver.y * H).toBeCloseTo(949.3 / 2, 9);
  });

  describe("refining a cutter's window past the grid", () => {
    const LIST = { x: 0, y: 0, w: 300, h: 200 };
    // A list whose row is hidden under the boxes, so only a strip's probe can anchor it.
    const list = (kids: MockElement[] = [], painted: Rect | null = LIST) =>
      scroller([el({ attrs: { id: "cut" }, rect: { x: 0, y: 150, w: 300, h: 100 } }), ...kids], {
        rect: LIST,
        client: { left: 0, top: 0, width: 300, height: 200 },
        offset: { width: 300, height: 200 },
        scrollSize: { width: 300, height: 600 },
        painted: painted ?? undefined,
      });
    const fixed = (x: number, y: number, w: number, h: number, opts: Opts = {}) =>
      el({ rect: { x, y, w, h }, painted: { x, y, w, h }, ...opts, style: { position: "fixed" } });
    const anchorOf = (nodes: MockElement[]) => findById(run(nodes).tree, "cut")!.clipAnchors;
    // The cut window's centre across the row.
    const FALLBACK = { y: { x: 0.15, y: 0.1 } };

    it("refines for three rounds past the grid, and no more", () => {
      // Each round's strip is covered but for a strip beside it.
      const rings = [fixed(0, 10, 300, 190), fixed(0, 0, 280, 10), fixed(285, 0, 15, 10)];
      expect(anchorOf([list(), ...rings])).toEqual({ y: { x: 0.2825, y: 0.001 } });
      expect(anchorOf([list(), ...rings, fixed(280, 0, 3, 10)])).toEqual(FALLBACK);
    });

    it("spends at most 24 probes past the grid, and refines every part a box leaves", () => {
      // The grid lands on three boxes, leaving three strips; each round covers every
      // strip but for a part beside it, and the last part open is the 24th probe's.
      const boxes = [
        fixed(0, 10, 300, 85),
        fixed(0, 95, 280, 10),
        fixed(0, 105, 300, 85),
        fixed(0, 0, 280, 10),
        fixed(285, 95, 15, 10),
        fixed(0, 190, 280, 10),
        fixed(285, 0, 15, 10),
        fixed(280, 95, 5, 10),
        fixed(285, 190, 15, 10),
        fixed(280, 0, 5, 10),
        fixed(280, 193, 5, 7),
      ];
      expect(anchorOf([list(), ...boxes])).toEqual({ y: { x: 0.2825, y: 0.191 } });
      expect(anchorOf([list(), ...boxes, fixed(280, 190, 5, 3)])).toEqual(FALLBACK);
    });

    it("refuses a 25th probe past the grid", () => {
      // The grid lands on three bands, leaving four strips. Each of two rounds covers
      // every strip's three probes (12 a round) but for a part right of them, open to
      // the list: the third round's first probe would reach it.
      const bands = [fixed(0, 10, 300, 50), fixed(0, 70, 300, 60), fixed(0, 140, 300, 50)];
      const strips = [0, 60, 130, 190].flatMap((y) => [
        fixed(0, y, 280, 10),
        fixed(280, y, 15, 10),
      ]);
      expect(anchorOf([list(), ...bands, ...strips])).toEqual(FALLBACK);
      // A part the second round leaves open is found.
      const opened = strips.filter((_, i) => i !== 7);
      expect(anchorOf([list(), ...bands, ...opened])).toEqual({ y: { x: 0.29, y: 0.199 } });
    });

    it("probes each point once across the cuts under one cutter", () => {
      const probes: string[] = [];
      const hitTest = MockDocument.prototype.elementsFromPoint;
      MockDocument.prototype.elementsFromPoint = function (x, y) {
        probes.push(x + "," + y);
        return hitTest.call(this, x, y);
      };
      try {
        const second = el({ attrs: { id: "cut2" }, rect: { x: 0, y: 160, w: 300, h: 100 } });
        run([list([second]), fixed(0, 0, 300, 200)]);
      } finally {
        MockDocument.prototype.elementsFromPoint = hitTest;
      }
      expect(probes.length).toBeGreaterThan(9);
      expect(new Set(probes).size).toBe(probes.length);
    });

    it("refines only the parts where a probe landed on a box", () => {
      // The grid lands on a cover leaving a strip either side. The left strip's probes
      // land on nothing; the right one's on a box spanning both strips' tops, which
      // would leave a part of the left strip whose probe reaches the list.
      const span = el({
        rect: { x: 0, y: 0, w: 300, h: 100 },
        painted: { x: 280, y: 0, w: 20, h: 100 },
        style: { position: "fixed" },
      });
      const bit = el({
        rect: { x: 5, y: 105, w: 10, h: 10 },
        painted: { x: 5, y: 105, w: 10, h: 10 },
      });
      expect(anchorOf([list([bit], null), fixed(20, 0, 260, 200), span])).toEqual(FALLBACK);
    });

    it("probes each axis apart at a point", () => {
      // A list scrolling both ways cuts the card on both axes. Over its top, a carousel
      // keeps a vertical wheel (overscroll-behavior-y) but passes a horizontal one on.
      const carousel = el({
        rect: { x: 0, y: 0, w: 300, h: 170 },
        client: { left: 0, top: 0, width: 300, height: 170 },
        offset: { width: 300, height: 170 },
        scrollSize: { width: 900, height: 170 },
        style: { overflowX: "hidden", overflowY: "auto", overscrollBehaviorY: "contain" },
        painted: { x: 0, y: 0, w: 300, h: 170 },
      });
      const card = el({
        attrs: { id: "cut" },
        rect: { x: 250, y: 180, w: 100, h: 100 },
        painted: { x: 250, y: 180, w: 50, h: 20 },
      });
      const both = scroller(
        [el({ rect: { x: 0, y: 0, w: 700, h: 700 }, painted: LIST, children: [carousel, card] })],
        {
          rect: LIST,
          client: { left: 0, top: 0, width: 300, height: 200 },
          offset: { width: 300, height: 200 },
          scrollSize: { width: 700, height: 700 },
          painted: LIST,
        }
      );
      expect(anchorOf([both])).toEqual({ x: { x: 0.03, y: 0.02 }, y: { x: 0.03, y: 0.18 } });
    });

    it("carves each side of a box the grid lands on", () => {
      expect(anchorOf([list(), fixed(10, 0, 290, 200)])).toEqual({ y: { x: 0.005, y: 0.02 } });
      expect(anchorOf([list(), fixed(0, 0, 300, 190)])).toEqual({ y: { x: 0.15, y: 0.199 } });
    });

    it("carves the box of what the wheel lands on, short of what it scrolls elsewhere", () => {
      const STRIP = { y: { x: 0.295, y: 0.02 } };
      // A frame keeps the wheel.
      const FRAME = { x: 0, y: 0, w: 290, h: 200 };
      const frame = el({ tag: "iframe", rect: FRAME, painted: FRAME });
      expect(anchorOf([list(), frame])).toEqual(STRIP);
      // A panel scrolling on its own, in a wrapper that hit-tests through (pointer-events:
      // none) over the whole list: the box stops at the panel.
      const panel = el({
        rect: { x: 0, y: 0, w: 290, h: 200 },
        client: { left: 0, top: 0, width: 290, height: 200 },
        offset: { width: 290, height: 200 },
        scrollSize: { width: 290, height: 600 },
        style: { overflow: "auto" },
        painted: { x: 0, y: 0, w: 290, h: 200 },
      });
      const wrapper = el({ rect: LIST, style: { position: "fixed" }, children: [panel] });
      expect(anchorOf([list(), wrapper])).toEqual(STRIP);
      // A box overflowing its small parent: the parent's box does not hold the point.
      const spill = el({
        rect: { x: 0, y: 0, w: 290, h: 200 },
        painted: { x: 0, y: 0, w: 290, h: 200 },
        style: { position: "absolute" },
      });
      expect(
        anchorOf([list(), fixed(0, 0, 10, 10, { painted: undefined, children: [spill] })])
      ).toEqual(STRIP);
    });
  });

  it("anchors a horizontal cut farthest from the element along x", () => {
    const strip = { x: 0, y: 400, w: W, h: 200 };
    const { tree } = run([
      scroller([el({ attrs: { id: "card" }, rect: { x: 950, y: 400, w: 200, h: 50 } })], {
        rect: strip,
        client: { left: 0, top: 0, width: W, height: 200 },
        offset: { width: W, height: 200 },
        scrollSize: { width: 3 * W, height: 200 },
        painted: strip,
      }),
    ]);
    expect(findById(tree, "card")!.clipAnchors).toEqual({ x: { x: 0.1, y: 0.42 } });
  });

  it("anchors a cut by a scroller in an open shadow tree, which the document hit-tests as its host", () => {
    const area = { x: 0, y: 0, w: 300, h: 100 };
    const { tree } = run([
      el({
        tag: "x-content",
        rect: area,
        painted: area,
        shadow: [scroller([row("cut", { x: 1, y: 81, w: 285, h: 40 })], { painted: area })],
      }),
    ]);
    expect(findById(tree, "cut")!.clipAnchors).toEqual({ y: { x: 0.0295, y: 0.0108 } });
  });

  it("anchors through a cross-axis scroller unless its overscroll-behavior keeps the wheel", () => {
    // A horizontal carousel over the top of a vertical list that cuts the row.
    const list = (overscroll: string, carousel: Opts = {}) =>
      el({
        rect: { x: 0, y: 0, w: 300, h: 200 },
        client: { left: 0, top: 0, width: 300, height: 200 },
        offset: { width: 300, height: 200 },
        scrollSize: { width: 300, height: 600 },
        style: { overflow: "auto" },
        painted: { x: 0, y: 0, w: 300, h: 200 },
        children: [
          el({
            rect: { x: 0, y: 0, w: 300, h: 180 },
            client: { left: 0, top: 0, width: 300, height: 180 },
            offset: { width: 300, height: 180 },
            scrollSize: { width: 600, height: 180 },
            style: { overflow: "auto", overscrollBehaviorY: overscroll },
            painted: { x: 0, y: 0, w: 300, h: 180 },
            ...carousel,
          }),
          el({
            attrs: { id: "cut" },
            rect: { x: 0, y: 180, w: 300, h: 60 },
            painted: { x: 0, y: 180, w: 300, h: 20 },
          }),
        ],
      });
    const anchorFor = (overscroll: string, carousel?: Opts) =>
      findById(run([list(overscroll, carousel)]).tree, "cut")!.clipAnchors;
    expect(anchorFor("auto")).toEqual({ y: { x: 0.03, y: 0.02 } });
    expect(anchorFor("contain")).toEqual({ y: { x: 0.03, y: 0.18 } });
    expect(anchorFor("none")).toEqual({ y: { x: 0.03, y: 0.18 } });
    // A scroll container that scrolls along neither axis keeps the wheel just the same.
    const still = (overflowX: string) => ({
      scrollSize: { width: 300, height: 180 },
      style: { overflowX, overflowY: "auto", overscrollBehaviorY: "contain" },
    });
    expect(anchorFor("contain", still("hidden"))).toEqual({ y: { x: 0.03, y: 0.18 } });
    expect(anchorFor("contain", still("auto"))).toEqual({ y: { x: 0.03, y: 0.18 } });
    // overflow: clip makes no scroll container.
    const clipped = { style: { overflow: "clip", overscrollBehaviorY: "contain" } };
    expect(anchorFor("contain", clipped)).toEqual({ y: { x: 0.03, y: 0.02 } });
  });

  it("anchors no point whose wheel scrolls a scroller holding the cutter", () => {
    // An overlay in the outer pane covers the list's upper part: a wheel there
    // scrolls the pane, carrying the list and the row together.
    const list = el({
      rect: { x: 0, y: 0, w: 300, h: 200 },
      client: { left: 0, top: 0, width: 300, height: 200 },
      offset: { width: 300, height: 200 },
      scrollSize: { width: 300, height: 600 },
      style: { overflow: "auto" },
      painted: { x: 0, y: 0, w: 300, h: 200 },
      children: [
        el({
          attrs: { id: "cut" },
          rect: { x: 0, y: 180, w: 300, h: 60 },
          painted: { x: 0, y: 180, w: 300, h: 20 },
        }),
      ],
    });
    const overlay = el({
      rect: { x: 0, y: 0, w: 300, h: 150 },
      painted: { x: 0, y: 0, w: 300, h: 150 },
    });
    const pane = el({
      rect: { x: 0, y: 0, w: 400, h: H },
      client: { left: 0, top: 0, width: 400, height: H },
      offset: { width: 400, height: H },
      scrollSize: { width: 400, height: 3 * H },
      style: { overflow: "auto" },
      painted: { x: 0, y: 0, w: 400, h: H },
      children: [list, overlay],
    });
    expect(findById(run([pane]).tree, "cut")!.clipAnchors).toEqual({ y: { x: 0.03, y: 0.18 } });
  });

  it("falls back to the cut window's centre along x for a horizontal cut no wheel is seen to reach", () => {
    const strip = { x: 0, y: 400, w: W, h: 200 };
    const { tree } = run([
      scroller([el({ attrs: { id: "card" }, rect: { x: 950, y: 400, w: 200, h: 50 } })], {
        rect: strip,
        client: { left: 0, top: 0, width: W, height: 200 },
        offset: { width: W, height: 200 },
        scrollSize: { width: 3 * W, height: 200 },
      }),
    ]);
    expect(findById(tree, "card")!.clipAnchors).toEqual({ x: { x: 0.5, y: 0.425 } });
  });

  it("keeps a fallback anchor on screen for a cutter that runs past either side of it", () => {
    // Carousels hanging 300px off the left and the right edge, each cutting its card.
    const carousel = (x: number, card: Rect) =>
      scroller([el({ attrs: { id: "card" }, rect: card })], {
        rect: { x, y: 400, w: 400, h: 100 },
        client: { left: 0, top: 0, width: 400, height: 100 },
        offset: { width: 400, height: 100 },
        scrollSize: { width: 1200, height: 100 },
      });
    const anchorOf = (c: MockElement) => findById(run([c]).tree, "card")!.clipAnchors;
    expect(anchorOf(carousel(-300, { x: 50, y: 400, w: 200, h: 50 }))).toEqual({
      x: { x: 0.05, y: 0.425 },
    });
    expect(anchorOf(carousel(900, { x: 850, y: 400, w: 200, h: 50 }))).toEqual({
      x: { x: 0.95, y: 0.425 },
    });
    // And lists hanging off the top and the bottom edge.
    const list = (y: number, card: Rect) =>
      scroller([el({ attrs: { id: "card" }, rect: card })], {
        rect: { x: 0, y, w: 300, h: 400 },
        client: { left: 0, top: 0, width: 300, height: 400 },
        offset: { width: 300, height: 400 },
        scrollSize: { width: 300, height: 1200 },
      });
    expect(anchorOf(list(-300, { x: 0, y: 50, w: 300, h: 200 }))).toEqual({
      y: { x: 0.15, y: 0.05 },
    });
    expect(anchorOf(list(900, { x: 0, y: 850, w: 300, h: 200 }))).toEqual({
      y: { x: 0.15, y: 0.95 },
    });
  });

  it("tries only on-screen points of a cutter whose window runs past the viewport", () => {
    // The pane starts 1000px above the screen and cuts the row at the screen's bottom.
    const tall = { x: 0, y: -H, w: 300, h: 2 * H };
    const { tree } = run([
      scroller([el({ attrs: { id: "cut" }, rect: { x: 1, y: 950, w: 285, h: 100 } })], {
        rect: tall,
        client: { left: 0, top: 0, width: 300, height: 2 * H },
        offset: { width: 300, height: 2 * H },
        scrollSize: { width: 300, height: 4 * H },
        painted: tall,
      }),
    ]);
    expect(findById(tree, "cut")!.clipAnchors).toEqual({ y: { x: 0.03, y: 0.1 } });
  });

  it("reports clipBounds for a box-less element by what it spans under its scrollers", () => {
    const contents = (id: string, children: MockElement[], text?: string) =>
      el({
        tag: "a",
        attrs: { id, href: "#" },
        rect: ZERO,
        style: { display: "contents" },
        text,
        content: text ? { x: 1, y: 85, w: 200, h: 20 } : undefined,
        children,
      });
    const { tree } = run([
      scroller([
        contents("kid", [el({ rect: { x: 1, y: -19, w: 285, h: 40 } })]),
        contents("text", [], "text"),
      ]),
    ]);
    const window = { x: 0, y: 1, w: 1000, h: 98 };
    expect(pxFrame(tree, "kid")).toEqual({ x: 1, y: 1, w: 285, h: 20 });
    expect(pxFrame(tree, "kid", "clipBounds")).toEqual(window);
    expect(findById(tree, "kid")!.clipAnchors!).toHaveProperty("y");
    expect(pxFrame(tree, "text", "clipBounds")).toEqual(window);
    // A wrapper spans its box-less children's extents, of those that have one.
    const nested = run([
      scroller([
        contents("outer", [
          contents("inner", [el({ rect: { x: 1, y: -19, w: 285, h: 40 } })]),
          contents("escaping", [
            el({ rect: { x: 1, y: 60, w: 200, h: 20 }, style: { position: "absolute" } }),
          ]),
        ]),
      ]),
    ]).tree;
    expect(pxFrame(nested, "outer", "clipBounds")).toEqual(window);
    expect(findById(nested, "escaping")!.clipBounds).toBeUndefined();
    // An absolute child takes the outer scroller's clips, so the inner one does not cut it.
    const escaping = run([
      scroller(
        [
          scroller(
            [
              contents("abs", [
                el({ rect: { x: 1, y: 10, w: 200, h: 20 } }),
                el({ rect: { x: 1, y: 60, w: 200, h: 20 }, style: { position: "absolute" } }),
              ]),
            ],
            {
              attrs: { id: "inner" },
              rect: { x: 0, y: 0, w: 300, h: 50 },
              client: { left: 1, top: 1, width: 285, height: 48 },
              offset: { width: 300, height: 50 },
            }
          ),
        ],
        {
          rect: { x: 0, y: 0, w: 300, h: 200 },
          client: { left: 1, top: 1, width: 285, height: 198 },
          offset: { width: 300, height: 200 },
          style: { position: "relative" },
        }
      ),
    ]).tree;
    expect(findById(escaping, "abs")!.clipBounds).toBeUndefined();
  });

  it.each([
    { edge: "top", cutter: { x: 10, y: -19, w: 100, h: 40 }, axis: "y" },
    { edge: "bottom", cutter: { x: 10, y: 80, w: 100, h: 40 }, axis: "y" },
    { edge: "left", cutter: { x: -40, y: 30, w: 100, h: 20 }, axis: "x" },
    { edge: "right", cutter: { x: 250, y: 30, w: 100, h: 20 }, axis: "x" },
  ])("cuts a box-less element whose first or second child crosses the $edge edge", (c) => {
    const inside = { x: 10, y: 30, w: 100, h: 20 };
    const item = (rects: Rect[]) =>
      findById(
        run([
          scroller(
            [
              el({
                tag: "li",
                attrs: { id: "item" },
                rect: ZERO,
                style: { display: "contents" },
                children: rects.map((rect, i) => row(`r${i}`, rect)),
              }),
            ],
            { scrollSize: { width: 600, height: 400 } }
          ),
        ]).tree,
        "item"
      )!;
    const window =
      c.axis === "y"
        ? { x: 0, y: 0.001, width: 1, height: 0.098 }
        : { x: 0.001, y: 0, width: 0.285, height: 1 };
    for (const rects of [
      [c.cutter, inside],
      [inside, c.cutter],
    ]) {
      const cut = item(rects);
      expect(cut.clipBounds).toEqual(window);
      expect(Object.keys(cut.clipAnchors as object)).toEqual([c.axis]);
    }
    expect(item([inside, inside]).clipBounds).toBeUndefined();
  });

  it("reports clipBounds only where a scroll container cuts by more than a pixel", () => {
    const tree = (
      style: Record<string, string>,
      rect: Rect,
      scrollSize = { width: 400, height: 400 }
    ) => run([scroller([row("r", rect)], { style, scrollSize })]).tree;
    const PART = { x: 1, y: 81, w: 285, h: 40 };
    // A scroller with no overflow along an axis has nothing to scroll there.
    expect(
      findById(tree({}, { x: -40, y: 1, w: 100, h: 20 }, { width: 285, height: 400 }), "r")!
        .clipBounds
    ).toBeUndefined();
    expect(findById(tree({}, PART, { width: 400, height: 98 }), "r")!.clipBounds).toBeUndefined();
    // overflow: hidden or clip and paint containment cut for good: no gesture uncuts them.
    const fixedClips: Record<string, string>[] = [
      { overflow: "hidden" },
      { overflow: "clip" },
      { overflow: "visible", contain: "paint" },
    ];
    for (const style of fixedClips) {
      const t = tree(style, PART);
      expect(pxFrame(t, "r").h, JSON.stringify(style)).toBe(18);
      expect(findById(t, "r")!.clipBounds, JSON.stringify(style)).toBeUndefined();
    }
    // A pixel or less is the rounding of the integer client size.
    expect(findById(tree({}, { x: 1, y: 59.5, w: 285, h: 40 }), "r")!.clipBounds).toBeUndefined();
    expect(pxFrame(tree({}, { x: 1, y: 60.5, w: 285, h: 40 }), "r", "clipBounds")).toEqual({
      x: 0,
      y: 1,
      w: 1000,
      h: 98,
    });
    expect(findById(tree({}, { x: 1, y: 1, w: 285.5, h: 20 }), "r")!.clipBounds).toBeUndefined();
    expect(pxFrame(tree({}, { x: 1, y: 1, w: 286.5, h: 20 }), "r", "clipBounds")).toEqual({
      x: 1,
      y: 0,
      w: 285,
      h: 1000,
    });
    expect(findById(tree({}, { x: 1, y: 0.5, w: 285, h: 20 }), "r")!.clipBounds).toBeUndefined();
    expect(findById(tree({}, { x: 0.5, y: 1, w: 285, h: 20 }), "r")!.clipBounds).toBeUndefined();
    expect(pxFrame(tree({}, { x: 1, y: -2, w: 285, h: 20 }), "r", "clipBounds")).toEqual({
      x: 0,
      y: 1,
      w: 1000,
      h: 98,
    });
    expect(pxFrame(tree({}, { x: -2, y: 1, w: 285, h: 20 }), "r", "clipBounds")).toEqual({
      x: 1,
      y: 0,
      w: 285,
      h: 1000,
    });
    // Either edge of either axis, and overflow: scroll as well as auto.
    const window = { x: 0, y: 1, w: 1000, h: 98 };
    expect(pxFrame(tree({}, { x: 1, y: -19, w: 285, h: 40 }), "r", "clipBounds")).toEqual(window);
    expect(pxFrame(tree({ overflow: "scroll" }, PART), "r", "clipBounds")).toEqual(window);
    expect(pxFrame(tree({}, { x: -40, y: 1, w: 100, h: 20 }), "r", "clipBounds")).toEqual({
      x: 1,
      y: 0,
      w: 285,
      h: 1000,
    });
    // Each axis by its own overflow.
    const mixed = { overflowX: "hidden", overflowY: "auto" };
    expect(findById(tree(mixed, { x: 1, y: 1, w: 400, h: 20 }), "r")!.clipBounds).toBeUndefined();
    expect(findById(tree(mixed, { x: -40, y: 1, w: 100, h: 20 }), "r")!.clipBounds).toBeUndefined();
    const across = { overflowX: "scroll", overflowY: "hidden" };
    expect(
      findById(tree(across, { x: 1, y: -19, w: 285, h: 40 }), "r")!.clipBounds
    ).toBeUndefined();
    expect(pxFrame(tree(across, { x: -40, y: 1, w: 100, h: 20 }), "r", "clipBounds")).toEqual({
      x: 1,
      y: 0,
      w: 285,
      h: 1000,
    });
    expect(pxFrame(tree(mixed, { x: 1, y: 81, w: 400, h: 40 }), "r", "clipBounds")).toEqual({
      x: 0,
      y: 1,
      w: 1000,
      h: 98,
    });
  });

  it("reports the window the scroll containers cutting the element leave, not one holding it", () => {
    // The inner list's window runs 50-150; the outer one's stops at 99.
    const nested = (rect: Rect) =>
      run([
        scroller([
          el({
            rect: { x: 1, y: 50, w: 200, h: 100 },
            client: { left: 0, top: 0, width: 200, height: 100 },
            offset: { width: 200, height: 100 },
            scrollSize: { width: 200, height: 400 },
            style: { overflow: "auto" },
            children: [row("r", rect)],
          }),
        ]),
      ]).tree;
    expect(pxFrame(nested({ x: 1, y: 40, w: 200, h: 130 }), "r", "clipBounds")).toEqual({
      x: 0,
      y: 50,
      w: 1000,
      h: 49,
    });
    expect(pxFrame(nested({ x: 1, y: 80, w: 200, h: 40 }), "r", "clipBounds")).toEqual({
      x: 0,
      y: 1,
      w: 1000,
      h: 98,
    });
    // Cut by the inner list alone: only the part of its window above the outer's edge.
    expect(pxFrame(nested({ x: 1, y: 30, w: 200, h: 40 }), "r", "clipBounds")).toEqual({
      x: 0,
      y: 50,
      w: 1000,
      h: 49,
    });
    // Across: a carousel whose window runs 150-350 in a list clipping at 286.
    const carousel = run([
      scroller([
        el({
          rect: { x: 150, y: 5, w: 200, h: 90 },
          client: { left: 0, top: 0, width: 200, height: 90 },
          offset: { width: 200, height: 90 },
          scrollSize: { width: 800, height: 90 },
          style: { overflow: "auto" },
          children: [row("r", { x: 130, y: 10, w: 50, h: 40 })],
        }),
      ]),
    ]).tree;
    expect(pxFrame(carousel, "r", "clipBounds")).toEqual({ x: 150, y: 0, w: 136, h: 1000 });
    // An inner window that starts before the outer's (at 50, the outer's at 101) shows
    // only from the outer's edge.
    const shifted = (outer: Opts, inner: Rect, scrollSize: Opts["scrollSize"], rect: Rect) =>
      run([
        scroller(
          [
            el({
              rect: inner,
              client: { left: 0, top: 0, width: inner.w, height: inner.h },
              offset: { width: inner.w, height: inner.h },
              scrollSize,
              style: { overflow: "auto" },
              children: [row("r", rect)],
            }),
          ],
          outer
        ),
      ]).tree;
    const below = shifted(
      { rect: { x: 0, y: 100, w: 300, h: 100 } },
      { x: 1, y: 50, w: 200, h: 100 },
      { width: 200, height: 400 },
      { x: 1, y: 130, w: 200, h: 40 }
    );
    expect(pxFrame(below, "r", "clipBounds")).toEqual({ x: 0, y: 101, w: 1000, h: 49 });
    const right = shifted(
      { rect: { x: 100, y: 0, w: 300, h: 100 }, scrollSize: { width: 285, height: 98 } },
      { x: 50, y: 5, w: 200, h: 90 },
      { width: 800, height: 90 },
      { x: 230, y: 10, w: 50, h: 40 }
    );
    expect(pxFrame(right, "r", "clipBounds")).toEqual({ x: 101, y: 0, w: 149, h: 1000 });
  });

  it("reports the scroll container's window, not a fixed clip's inside it", () => {
    const card = (rect: Rect, child: MockElement) =>
      el({
        rect,
        client: { left: 0, top: 0, width: rect.w, height: rect.h },
        offset: { width: rect.w, height: rect.h },
        style: { overflow: "hidden" },
        children: [child],
      });
    const scrolled = run([
      scroller([card({ x: 1, y: 50, w: 285, h: 100 }, row("r", { x: 1, y: 80, w: 285, h: 30 }))]),
    ]).tree;
    expect(pxFrame(scrolled, "r", "clipBounds")).toEqual({ x: 0, y: 1, w: 1000, h: 98 });
    const carded = run([
      scroller([card({ x: 1, y: 10, w: 285, h: 50 }, row("r", { x: 1, y: 40, w: 285, h: 40 }))]),
    ]).tree;
    expect(pxFrame(carded, "r").h).toBe(20);
    expect(findById(carded, "r")!.clipBounds).toBeUndefined();
  });

  it("clips by the padding box, so a row under the scrollbar is cut there", () => {
    const { tree } = run([
      scroller([row("wide", { x: 1, y: 1, w: 400, h: 20 })], {
        scrollSize: { width: 400, height: 400 },
      }),
    ]);
    expect(pxFrame(tree, "wide")).toEqual({ x: 1, y: 1, w: 285, h: 20 });
    expect(pxFrame(tree, "wide", "clipBounds")).toEqual({ x: 1, y: 0, w: 285, h: 1000 });
  });

  it("intersects nested clips", () => {
    const { tree } = run([
      scroller([
        el({
          attrs: { id: "inner" },
          rect: { x: 1, y: 50, w: 200, h: 100 },
          client: { left: 0, top: 0, width: 200, height: 100 },
          style: { overflow: "auto" },
          children: [
            row("inner-in", { x: 1, y: 60, w: 200, h: 20 }),
            row("inner-out", { x: 1, y: 110, w: 200, h: 20 }),
          ],
        }),
      ]),
    ]);
    expect(pxFrame(tree, "inner")).toEqual({ x: 1, y: 50, w: 200, h: 49 });
    expect(pxFrame(tree, "inner-in")).toEqual({ x: 1, y: 60, w: 200, h: 20 });
    // Inside the inner scroller's box, but below the outer one's clip edge.
    expect(pxFrame(tree, "inner-out").h).toBe(0);
  });

  it("cuts a row scrolled past the top edge there", () => {
    const { tree } = run([scroller([row("above", { x: 1, y: -30, w: 285, h: 40 })])]);
    expect(pxFrame(tree, "above")).toEqual({ x: 1, y: 1, w: 285, h: 9 });
  });

  it("scales each axis of the padding box by the clipper's own scale", () => {
    // Rendered at 2x by 0.5x: the padding box spans x 2..572, y 0.5..49.5.
    const { tree } = run([
      scroller(
        [row("upper", { x: 2, y: 0, w: 100, h: 10 }), row("lower", { x: 2, y: 40, w: 600, h: 20 })],
        {
          rect: { x: 0, y: 0, w: 600, h: 50 },
          client: { left: 1, top: 1, width: 285, height: 98 },
          offset: { width: 300, height: 100 },
          style: { overflow: "hidden", transform: "matrix(2, 0, 0, 0.5, 0, 0)" },
        }
      ),
    ]);
    expect(pxFrame(tree, "upper")).toEqual({ x: 2, y: 0.5, w: 100, h: 9.5 });
    expect(pxFrame(tree, "lower")).toEqual({ x: 2, y: 40, w: 570, h: 9.5 });
  });

  it("clips shadow-root content by its host's clip", () => {
    const { tree } = run([
      scroller([], {
        shadow: [
          row("shadow-in", { x: 1, y: 1, w: 285, h: 40 }),
          row("shadow-out", { x: 1, y: 121, w: 285, h: 40 }),
        ],
      }),
    ]);
    expect(pxFrame(tree, "shadow-in")).toEqual({ x: 1, y: 1, w: 285, h: 40 });
    expect(pxFrame(tree, "shadow-out").h).toBe(0);
  });

  // A host in a 300x100 overflow:hidden card whose shadow root wraps a <slot> in
  // `wrapper`; `light` is assigned to that slot.
  const slotted = (wrapper: Opts, light: MockElement[]) => {
    const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
    for (const n of light) (n as Record<string, unknown>).assignedSlot = slot;
    const shadowWrapper = el({ ...wrapper, children: [slot] });
    (slot as Record<string, unknown>).parentNode = shadowWrapper;
    return run([
      scroller(
        [
          el({
            tag: "x-host",
            rect: { x: 1, y: 1, w: 285, h: 20 },
            children: light,
            shadow: [shadowWrapper],
          }),
        ],
        { style: { overflow: "hidden" } }
      ),
    ]).tree;
  };

  it("clips slotted content where its slot sits: escaping with a fixed wrapper", () => {
    const tree = slotted({ rect: { x: 10, y: 500, w: 80, h: 20 }, style: { position: "fixed" } }, [
      row("slotted", { x: 10, y: 500, w: 80, h: 20 }),
    ]);
    expect(pxFrame(tree, "slotted")).toEqual({ x: 10, y: 500, w: 80, h: 20 });
  });

  it("clips slotted content where its slot sits: inside a shadow scroller", () => {
    const tree = slotted(
      {
        rect: { x: 1, y: 1, w: 200, h: 50 },
        client: { left: 0, top: 0, width: 200, height: 50 },
        style: { overflow: "auto" },
      },
      [
        row("slot-in", { x: 1, y: 1, w: 200, h: 40 }),
        row("slot-out", { x: 1, y: 61, w: 200, h: 40 }),
      ]
    );
    expect(pxFrame(tree, "slot-in")).toEqual({ x: 1, y: 1, w: 200, h: 40 });
    expect(pxFrame(tree, "slot-out").h).toBe(0);
  });

  it("keeps slotted content whose slot lies past the depth cap under its host's clips", () => {
    let deep = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
    const slot = deep;
    for (let i = 0; i < 70; i++) {
      const parent = el({ rect: { x: 1, y: 1, w: 285, h: 20 }, children: [deep] });
      (deep as Record<string, unknown>).parentNode = parent;
      deep = parent;
    }
    const kept = row("kept", { x: 1, y: 1, w: 200, h: 20 });
    const cut = row("cut", { x: 1, y: 150, w: 200, h: 20 });
    for (const n of [kept, cut]) (n as Record<string, unknown>).assignedSlot = slot;
    const { tree } = run([
      scroller(
        [
          el({
            tag: "x-host",
            rect: { x: 1, y: 1, w: 285, h: 20 },
            children: [kept, cut],
            shadow: [deep],
          }),
        ],
        { style: { overflow: "hidden" } }
      ),
    ]);
    expect(pxFrame(tree, "kept")).toEqual({ x: 1, y: 1, w: 200, h: 20 });
    expect(pxFrame(tree, "cut").h).toBe(0);
  });

  it("drops slotted content whose slot is pruned", () => {
    const tree = slotted({ rect: { x: 1, y: 1, w: 200, h: 50 }, style: { opacity: "0" } }, [
      row("unpainted", { x: 1, y: 1, w: 200, h: 40 }),
    ]);
    expect(findById(tree, "unpainted")).toBeNull();
  });

  // A host in the card above whose shadow root nests `path`, outermost first, round a
  // slot holding an in-flow, an absolute and a fixed row; `count` counts reads of path[0]'s style.
  const collapsed = {
    rect: { x: 1, y: 1, w: 200, h: 0 },
    client: { left: 0, top: 0, width: 200, height: 0 },
    style: { overflow: "hidden" },
  };
  const prunedSlot = (path: Opts[], count?: { n: number }) => {
    const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
    const light = [
      row("flow", { x: 1, y: 1, w: 100, h: 20 }),
      row("abs", { x: 400, y: 450, w: 80, h: 20 }, { position: "absolute" }),
      row("fixed", { x: 400, y: 400, w: 80, h: 20 }, { position: "fixed" }),
    ];
    for (const n of light) (n as Record<string, unknown>).assignedSlot = slot;
    const outer = path.reduceRight((inner, o) => el({ ...o, children: [inner] }), slot);
    if (count) {
      const counted = outer as MockElement & Record<string, unknown>;
      const style = counted.__style;
      Object.defineProperty(counted, "__style", { get: () => (count.n++, style) });
    }
    const host = el({
      tag: "x-host",
      rect: { x: 1, y: 1, w: 285, h: 20 },
      children: light,
      shadow: [outer],
    });
    return run([scroller([host], { style: { overflow: "hidden" } })]).tree;
  };

  it("frames slotted content that escapes the clips of a pruned element round its slot", () => {
    const frames = (path: Opts[]) => {
      const tree = prunedSlot(path);
      return ["flow", "abs", "fixed"].map((id) => findById(tree, id) && pxFrame(tree, id).h);
    };
    const restyle = (o: Opts, style: Record<string, string>) => ({
      ...o,
      style: { ...o.style, ...style },
    });
    const sliver = {
      ...collapsed,
      rect: { x: 1, y: 1, w: 0, h: 50 },
      client: { left: 0, top: 0, width: 0, height: 50 },
    };
    const card = {
      rect: { x: 0, y: 0, w: 300, h: 100 },
      client: { left: 0, top: 0, width: 300, height: 100 },
      style: { overflow: "hidden", position: "relative" },
    };
    const popup = { rect: { x: 1, y: 1, w: 100, h: 20 }, style: { position: "fixed" } };
    const cases: [Opts[], (number | null)[]][] = [
      [[collapsed], [null, 20, 20]],
      [[sliver], [null, 20, 20]],
      [[restyle(collapsed, { position: "relative" })], [null, null, 20]],
      [[restyle(collapsed, { transform: "scale(2)" })], [null, null, null]],
      // Clips above the pruned element still cut what escapes it.
      [
        [card, collapsed],
        [null, 0, 20],
      ],
      // A fixed or top-layer box round the slot takes its content out of the clipper.
      [
        [collapsed, popup],
        [20, 20, 20],
      ],
      [
        [restyle(collapsed, { transform: "scale(2)" }), { ...popup, topLayer: ":popover-open" }],
        [20, 20, 20],
      ],
      [
        [collapsed, restyle(popup, { display: "none" })],
        [null, null, null],
      ],
      [
        [collapsed, restyle(popup, { opacity: "0" })],
        [null, null, null],
      ],
      [[restyle(popup, { opacity: "0" })], [null, null, null]],
    ];
    for (const [path, expected] of cases)
      expect(frames(path), JSON.stringify(path)).toEqual(expected);
  });

  it("reads a pruned element's style once however many nodes its slot holds", () => {
    const count = { n: 0 };
    prunedSlot([collapsed], count);
    // Once for its own walk, once for its slot's clips.
    expect(count.n).toBe(2);
  });

  it("frames content a closed shadow root paints outside its host's clip", () => {
    // A custom element without an open shadow root: its light child either paints
    // where a closed root's slot sits (here a fixed popup) or in the host itself.
    const card = (painted?: Rect) =>
      run([
        scroller(
          [
            el({
              tag: "x-pop",
              rect: { x: 1, y: 1, w: 285, h: 20 },
              children: [
                el({ attrs: { id: "popped" }, rect: { x: 400, y: 400, w: 120, h: 40 }, painted }),
              ],
            }),
          ],
          { style: { overflow: "hidden" } }
        ),
      ]).tree;
    const box = { x: 400, y: 400, w: 120, h: 40 };
    expect(pxFrame(card(box), "popped")).toEqual(box);
    expect(pxFrame(card(), "popped").h).toBe(0);
  });

  it.each([
    ...[
      "article",
      "aside",
      "blockquote",
      "body",
      "div",
      "footer",
      "h1",
      "h3",
      "h6",
      "header",
      "main",
      "nav",
      "p",
      "section",
      "span",
    ].map((tag) => ({ tag, svg: false, framed: true })),
    // Unlisted names, some holding a listed one.
    ...["ul", "pre", "picture", "template", "caption", "h7", "hgroup"].map((tag) => ({
      tag,
      svg: false,
      framed: false,
    })),
    { tag: "font-face", svg: true, framed: false },
  ])("frames a <$tag> (svg: $svg) host's light child by where it hit-tests: $framed", (c) => {
    // attachShadow accepts custom elements and a fixed list of HTML elements, nothing in
    // SVG among them; a closed root on one slots the child into a fixed popup.
    const box = { x: 400, y: 400, w: 120, h: 40 };
    const { tree } = run([
      scroller(
        [
          el({
            tag: c.tag,
            svg: c.svg,
            rect: { x: 1, y: 1, w: 285, h: 20 },
            children: [el({ attrs: { id: "popped" }, rect: box, painted: box })],
          }),
        ],
        { style: { overflow: "hidden" } }
      ),
    ]);
    expect(pxFrame(tree, "popped").h).toBe(c.framed ? 40 : 0);
  });

  it("reads a clipper's style once however many light children of a custom element it holds", () => {
    const reads = (step: number, top = 1) => {
      const rows = Array.from({ length: 20 }, (_, i) =>
        row(`r${i}`, { x: 1, y: top + i * step, w: 285, h: step })
      );
      const list = el({
        tag: "app-list",
        rect: { x: 1, y: top, w: 285, h: 20 * step },
        children: rows,
      });
      const sc = scroller([list]) as MockElement & Record<string, unknown>;
      const style = sc.__style;
      let n = 0;
      Object.defineProperty(sc, "__style", { get: () => (n++, style) });
      run([sc]);
      return n;
    };
    // Once for its own walk, once for the clips its overflowing rows' hit tests cross.
    expect(reads(8)).toBe(2);
    // Rows within the clip, or out of view, have no point outside it to hit-test.
    expect(reads(4)).toBe(1);
    expect(reads(8, H)).toBe(1);
  });

  it("reads a parent's style once however many light children it lays out past a clip", () => {
    const body = el({ tag: "body", rect: { x: 0, y: 0, w: W, h: H } });
    const reads = (rowCount: number) => {
      const rows = Array.from({ length: rowCount }, (_, i) => {
        const r = row(`r${i}`, { x: 1, y: 101 + i * 8, w: 285, h: 8 });
        (r as unknown as Record<string, unknown>).__offsetParent = body;
        return r;
      });
      const sc = scroller(rows, { scrollSize: { width: 285, height: 100 + rowCount * 8 } });
      const counted = sc as MockElement & Record<string, unknown>;
      const style = counted.__style;
      let n = 0;
      Object.defineProperty(counted, "__style", { get: () => (n++, style) });
      run([sc], body);
      return n;
    };
    expect(reads(40)).toBe(reads(4));
  });

  it("reads each ancestor's style a bounded number of times however many hit tests list it", () => {
    // Full-viewport wrappers, which every point probed past the scroller hits.
    const reads = (rowCount: number) => {
      const rows = Array.from({ length: rowCount }, (_, i) =>
        row(`r${i}`, { x: 1, y: 101 + i * 8, w: 285, h: 8 })
      );
      let n = 0;
      let inner: MockElement = scroller(rows);
      for (let i = 0; i < 20; i++) {
        inner = el({
          rect: { x: 0, y: 0, w: W, h: H },
          painted: { x: 0, y: 0, w: W, h: H },
          children: [inner],
        });
        const counted = inner as MockElement & Record<string, unknown>;
        const style = counted.__style;
        Object.defineProperty(counted, "__style", { get: () => (n++, style) });
      }
      const { tree } = run([inner]);
      for (let i = 0; i < rowCount; i++) expect(pxFrame(tree, `r${i}`).h).toBe(0);
      return n;
    };
    // Four times per wrapper: its own walk, the clips the rows' hit tests cross, whether
    // it escapes them, and the selection's seeds (whether a hit is under an overlay).
    expect(reads(1)).toBe(80);
    expect(reads(30)).toBe(80);
  });

  it("hit-tests each probe point once however many stacked rows probe it", () => {
    const hitTests = (rowCount: number) => {
      const rows = Array.from({ length: rowCount }, (_, i) =>
        row(`r${i}`, { x: 1, y: 150, w: 285, h: 20 })
      );
      const stack = Array.from({ length: rowCount }, () =>
        el({ rect: { x: 0, y: 0, w: W, h: H }, painted: { x: 0, y: 0, w: W, h: H } })
      );
      const proto = MockDocument.prototype;
      const hitTest = proto.elementsFromPoint;
      let n = 0;
      proto.elementsFromPoint = function (this: { documentElement: unknown }, x, y) {
        n++;
        return hitTest.call(this, x, y);
      };
      try {
        const { tree } = run([scroller(rows), ...stack]);
        for (let i = 0; i < rowCount; i++) expect(pxFrame(tree, `r${i}`).h).toBe(0);
      } finally {
        proto.elementsFromPoint = hitTest;
      }
      return n;
    };
    expect(hitTests(1)).toBe(1);
    expect(hitTests(50)).toBe(1);
  });

  it("keeps apart the hits of probe points that share an x or a y", () => {
    // Each pair probes outside the card's clip at one x (below it) or one y (beside it);
    // only the second row of a pair paints there.
    for (const [first, second] of [
      [
        { x: 1, y: 150, w: 200, h: 20 },
        { x: 1, y: 300, w: 200, h: 20 },
      ],
      [
        { x: 400, y: 50, w: 100, h: 20 },
        { x: 600, y: 50, w: 100, h: 20 },
      ],
    ]) {
      const { tree } = run([
        scroller([
          row("unpainted", first),
          el({ attrs: { id: "popped" }, rect: second, painted: second }),
        ]),
      ]);
      const cut = pxFrame(tree, "unpainted");
      expect(Math.min(cut.w, cut.h)).toBe(0);
      expect(pxFrame(tree, "popped")).toEqual(second);
    }
  });

  it("hit-tests no light child whose offsetParent and box show its parent laid it out", () => {
    const body = el({ tag: "body", rect: { x: 0, y: 0, w: W, h: H } });
    const laidOut = (n: MockElement, offsetParent: unknown = body) => {
      (n as unknown as Record<string, unknown>).__offsetParent = offsetParent;
      return n;
    };
    const clipper = (
      rect: Rect,
      layout: Rect,
      scrollSize: Opts["scrollSize"],
      kids: MockElement[]
    ) =>
      el({
        rect,
        client: { left: 0, top: 0, width: layout.w, height: layout.h },
        offset: { width: layout.w, height: layout.h },
        scrollSize,
        style: { overflow: "hidden" },
        children: kids,
      });
    // Rows past a scrolled list's window (y 101..199), inside its scrollable overflow
    // (x -9..276, y 52..444); the last ends half a pixel past that integer scrollHeight.
    const rows = Array.from({ length: 8 }, (_, i) =>
      laidOut(row(`r${i}`, { x: -9, y: 52 + 49 * i, w: 285, h: i === 7 ? 49.5 : 49 }))
    );
    // A row overflowing both sides of a cell that contains absolute boxes, its offsetParent.
    const cell = (id: string, style: Record<string, string>, y: number) => {
      const rect = { x: 400, y, w: 100, h: 20 };
      const kid = row(id, { x: 380, y, w: 150, h: 20 });
      const box = clipper(rect, rect, { width: 130, height: 20 }, [kid]);
      Object.assign((box as unknown as Record<string, unknown>).__style as object, style);
      laidOut(kid, box);
      return box;
    };
    // An inline parent has no scrollable overflow of its own.
    const span = el({
      tag: "span",
      rect: { x: 600, y: 150, w: 80, h: 20 },
      client: { left: 0, top: 0, width: 0, height: 0 },
      offset: { width: 80, height: 20 },
      scrollSize: { width: 0, height: 0 },
      style: { display: "inline" },
      children: [laidOut(row("link", { x: 600, y: 150, w: 80, h: 20 }))],
    });
    // Mirrored by its parent: its overflow runs left, to x 450.
    const mirrored = el({
      rect: { x: 600, y: 600, w: 100, h: 50 },
      style: { transform: "matrix(-1, 0, 0, 1, 0, 0)" },
      children: [
        clipper(
          { x: 600, y: 600, w: 100, h: 50 },
          { x: 0, y: 0, w: 100, h: 50 },
          { width: 250, height: 50 },
          [laidOut(row("mirrored", { x: 450, y: 600, w: 250, h: 40 }))]
        ),
      ],
    });
    const page = [
      scroller(rows, {
        rect: { x: 0, y: 100, w: 300, h: 100 },
        scrollSize: { width: 285, height: 392 },
        scrolled: { left: 10, top: 49 },
      }),
      cell("rel", { position: "relative" }, 150),
      cell("moved", { transform: "matrix(1, 0, 0, 1, 0, 0)" }, 200),
      clipper(
        { x: 600, y: 150, w: 40, h: 20 },
        { x: 0, y: 0, w: 40, h: 20 },
        { width: 80, height: 20 },
        [laidOut(span)]
      ),
      // A display:contents parent's children lie in the box around it.
      clipper(
        { x: 0, y: 300, w: 300, h: 50 },
        { x: 0, y: 0, w: 300, h: 50 },
        { width: 300, height: 150 },
        [
          el({
            tag: "app-row",
            rect: ZERO,
            style: { display: "contents" },
            children: [laidOut(row("contents", { x: 0, y: 360, w: 300, h: 40 }))],
          }),
        ]
      ),
      // Over its 4px border, outside its scrollable overflow.
      el({
        rect: { x: 0, y: 450, w: 300, h: 58 },
        client: { left: 4, top: 4, width: 292, height: 50 },
        offset: { width: 300, height: 58 },
        scrollSize: { width: 292, height: 150 },
        style: { overflow: "hidden" },
        children: [laidOut(row("bordered", { x: 0, y: 450, w: 300, h: 100 }))],
      }),
      // Drawn at twice its layout size: its overflow runs to x 900, y 500.
      clipper(
        { x: 600, y: 300, w: 200, h: 100 },
        { x: 0, y: 0, w: 100, h: 50 },
        { width: 150, height: 100 },
        [laidOut(row("scaled", { x: 600, y: 450, w: 300, h: 40 }))]
      ),
      mirrored,
    ];
    const proto = MockDocument.prototype;
    const hitTest = proto.elementsFromPoint;
    let hitTests = 0;
    proto.elementsFromPoint = function (this: { documentElement: unknown }, x, y) {
      hitTests++;
      return hitTest.call(this, x, y);
    };
    try {
      const { tree } = run(page, body);
      for (const id of ["r0", "r3", "r7", "contents", "scaled"]) {
        expect(pxFrame(tree, id).h, id).toBe(0);
      }
      expect(pxFrame(tree, "rel")).toEqual({ x: 400, y: 150, w: 100, h: 20 });
      expect(pxFrame(tree, "moved")).toEqual({ x: 400, y: 200, w: 100, h: 20 });
      expect(pxFrame(tree, "link")).toEqual({ x: 600, y: 150, w: 40, h: 20 });
      expect(pxFrame(tree, "bordered")).toEqual({ x: 4, y: 454, w: 292, h: 50 });
      expect(pxFrame(tree, "mirrored")).toEqual({ x: 600, y: 600, w: 100, h: 40 });
    } finally {
      proto.elementsFromPoint = hitTest;
    }
    expect(hitTests).toBe(0);
  });

  it("hit-tests a light child whose offsetParent or box shows a closed root may place it", () => {
    const body = el({ tag: "body", rect: { x: 0, y: 0, w: W, h: H } });
    // A plain <div> host in a clipper, with scrollable overflow over x 100..400, y 100..300.
    const framed = (child: MockElement, offsetParent: unknown, hostStyle = {}) => {
      (child as unknown as Record<string, unknown>).__offsetParent = offsetParent;
      const rect = { x: 100, y: 100, w: 300, h: 20 };
      const sized = {
        rect,
        client: { left: 0, top: 0, width: 300, height: 20 },
        offset: { width: 300, height: 20 },
      };
      const host = el({
        ...sized,
        scrollSize: { width: 300, height: 200 },
        style: hostStyle,
        children: [child],
      });
      const { tree } = run(
        [el({ ...sized, style: { overflow: "hidden" }, children: [host] })],
        body
      );
      return pxFrame(tree, "popped");
    };
    const popped = (rect: Rect, opts: Opts = {}) =>
      el({ ...opts, attrs: { id: "popped", ...opts.attrs }, rect, painted: rect });
    const inside = { x: 110, y: 200, w: 120, h: 40 };
    // Inside a fixed box of a closed tree: no offsetParent.
    expect(framed(popped(inside), null)).toEqual(inside);
    // A positioned host is its laid-out children's offsetParent.
    expect(framed(popped(inside), body, { position: "relative" })).toEqual(inside);
    // Named for a slot.
    expect(framed(popped(inside, { attrs: { slot: "pop" } }), body)).toEqual(inside);
    // An SVG element has no offsetParent.
    expect(framed(popped(inside, { svg: true }), undefined)).toEqual(inside);
    // Past each edge of the host's scrollable overflow.
    for (const rect of [
      { x: 20, y: 150, w: 60, h: 20 },
      { x: 110, y: 30, w: 60, h: 20 },
      { x: 420, y: 150, w: 60, h: 20 },
      { x: 110, y: 320, w: 60, h: 20 },
    ]) {
      expect(framed(popped(rect), body), JSON.stringify(rect)).toEqual(rect);
    }
  });

  it("reads each box of an overlay the rows' hit tests walk through a bounded number of times", () => {
    // A 30-deep overlay whose leaf covers the viewport: every point probed past the
    // scroller hits that leaf, walked up to the root. Each box's position is read once
    // past its own walk.
    const full = { x: 0, y: 0, w: W, h: H };
    const reads = (rowCount: number) => {
      const rows = Array.from({ length: rowCount }, (_, i) =>
        row(`r${i}`, { x: 1, y: 101 + i * 8, w: 285, h: 8 })
      );
      let styles = 0;
      let parents = 0;
      let top = el({ rect: full, painted: full });
      const overlay = [top];
      for (let i = 0; i < 30; i++) overlay.push((top = el({ rect: full, children: [top] })));
      for (const n of overlay as unknown as Record<string, unknown>[]) {
        const style = n.__style;
        Object.defineProperty(n, "__style", { get: () => (styles++, style) });
      }
      let parent: unknown;
      Object.defineProperty(top, "__parentNode", {
        get: () => (parents++, parent),
        set: (v) => void (parent = v),
      });
      const { tree } = run([scroller(rows), top]);
      for (let i = 0; i < rowCount; i++) expect(pxFrame(tree, `r${i}`).h).toBe(0);
      return { styles, parents };
    };
    // The selection's seeds hit the leaf too: one more style read for each box, and one
    // more climb past the top for the hit's ancestors and for the overlay check.
    expect(reads(1)).toEqual({ styles: 93, parents: 4 });
    expect(reads(30)).toEqual({ styles: 93, parents: 4 });
  });

  it("walks a hit up through thousands of display:contents boxes", () => {
    // The leaf's ancestors exist only as its parent chain, which the walk never reaches.
    const body = el({ tag: "body", rect: { x: 0, y: 0, w: W, h: H } });
    const leaf = el({
      rect: { x: 0, y: 100, w: W, h: 400 },
      painted: { x: 0, y: 100, w: W, h: 400 },
    });
    let parent: MockElement = body;
    for (let i = 0; i < 50_000; i++) {
      const box = el({ rect: ZERO, style: { display: "contents" } });
      (box as unknown as Record<string, unknown>).parentNode = parent;
      parent = box;
    }
    (leaf as unknown as Record<string, unknown>).parentNode = parent;
    const { tree } = run([scroller([row("cut", { x: 1, y: 1, w: 285, h: 300 })]), leaf], body);
    expect(pxFrame(tree, "cut")).toEqual({ x: 1, y: 1, w: 285, h: 98 });
  });

  it("clips a custom element's light child that hit-tests only across its clipper's border", () => {
    // A 12px-bordered clipper: the row overflows its padding box (y 12..112) to 127,
    // and Chrome hit-tests the overflow up to the border box's bottom (124).
    const host = () =>
      el({
        tag: "app-row",
        rect: ZERO,
        style: { display: "contents" },
        children: [
          el({
            attrs: { id: "row" },
            rect: { x: 12, y: 62, w: 300, h: 65 },
            painted: { x: 12, y: 62, w: 300, h: 62 },
          }),
        ],
      });
    const bordered = { x: 0, y: 0, w: 324, h: 124 };
    const padding = { left: 12, top: 12, width: 300, height: 100 };
    const scrolled = run([
      scroller([host()], {
        rect: bordered,
        client: padding,
        offset: { width: 324, height: 124 },
        scrollSize: { width: 300, height: 400 },
      }),
    ]).tree;
    expect(pxFrame(scrolled, "row")).toEqual({ x: 12, y: 62, w: 300, h: 50 });
    expect(findById(scrolled, "row")!.clipBounds).toBeDefined();
    const contained = run([
      el({ rect: bordered, client: padding, style: { contain: "paint" }, children: [host()] }),
    ]).tree;
    expect(pxFrame(contained, "row")).toEqual({ x: 12, y: 62, w: 300, h: 50 });
  });

  it.each([
    {
      edge: "left",
      rect: { x: 97, y: 120, w: 65, h: 40 },
      painted: { x: 100, y: 120, w: 62, h: 40 },
      clipped: { x: 112, y: 120, w: 50, h: 40 },
    },
    {
      edge: "top",
      rect: { x: 120, y: 97, w: 40, h: 65 },
      painted: { x: 120, y: 100, w: 40, h: 62 },
      clipped: { x: 120, y: 112, w: 40, h: 50 },
    },
    {
      edge: "right",
      rect: { x: 362, y: 120, w: 65, h: 40 },
      painted: { x: 362, y: 120, w: 62, h: 40 },
      clipped: { x: 362, y: 120, w: 50, h: 40 },
    },
    {
      edge: "bottom",
      rect: { x: 120, y: 162, w: 40, h: 65 },
      painted: { x: 120, y: 162, w: 40, h: 62 },
      clipped: { x: 120, y: 162, w: 40, h: 50 },
    },
  ])("clips a light child that hit-tests across its clipper's $edge border", (c) => {
    // A 12px border around the padding box x 112..412, y 112..212.
    const { tree } = run([
      el({
        rect: { x: 100, y: 100, w: 324, h: 124 },
        client: { left: 12, top: 12, width: 300, height: 100 },
        style: { contain: "paint" },
        children: [
          el({
            tag: "app-row",
            rect: ZERO,
            style: { display: "contents" },
            children: [el({ attrs: { id: "row" }, rect: c.rect, painted: c.painted })],
          }),
        ],
      }),
    ]);
    expect(pxFrame(tree, "row")).toEqual(c.clipped);
  });

  it.each([
    { edge: "left", rect: { x: 20, y: 120, w: 60, h: 40 } },
    { edge: "top", rect: { x: 120, y: 20, w: 40, h: 60 } },
    { edge: "right", rect: { x: 450, y: 120, w: 60, h: 40 } },
    { edge: "bottom", rect: { x: 120, y: 250, w: 40, h: 60 } },
  ])("frames a light child a closed root paints past only its clipper's $edge edge", (c) => {
    // The clipper's border box is x 100..424, y 100..224.
    const { tree } = run([
      el({
        rect: { x: 100, y: 100, w: 324, h: 124 },
        client: { left: 12, top: 12, width: 300, height: 100 },
        style: { contain: "paint" },
        children: [
          el({
            tag: "app-row",
            rect: ZERO,
            style: { display: "contents" },
            children: [el({ attrs: { id: "row" }, rect: c.rect, painted: c.rect })],
          }),
        ],
      }),
    ]);
    expect(pxFrame(tree, "row")).toEqual(c.rect);
  });

  it("clips rows in an open shadow root that hit-test only across their scroller's border", () => {
    // The host scrolls with a 4px border: its padding box is y 4..124, its border box
    // y 0..128, and Chrome hit-tests the rows scrolled past the padding box up to the
    // border box. The rows sit in a plain <div>, which could host a closed root.
    const rows = [
      el({
        attrs: { id: "s1" },
        rect: { x: 4, y: -24, w: 285, h: 51 },
        painted: { x: 4, y: 0, w: 285, h: 27 },
      }),
      el({
        attrs: { id: "s3" },
        rect: { x: 4, y: 78, w: 285, h: 51 },
        painted: { x: 4, y: 78, w: 285, h: 50 },
      }),
    ];
    const { tree } = run([
      el({
        tag: "x-list",
        rect: { x: 0, y: 0, w: 308, h: 128 },
        client: { left: 4, top: 4, width: 285, height: 120 },
        offset: { width: 308, height: 128 },
        scrollSize: { width: 285, height: 153 },
        style: { overflow: "auto" },
        shadow: [el({ rect: { x: 4, y: -24, w: 285, h: 153 }, children: rows })],
      }),
    ]);
    expect(pxFrame(tree, "s1")).toEqual({ x: 4, y: 4, w: 285, h: 23 });
    expect(pxFrame(tree, "s3")).toEqual({ x: 4, y: 78, w: 285, h: 46 });
    for (const id of ["s1", "s3"]) {
      expect(findById(tree, id)!.clipBounds).toBeDefined();
      expect(findById(tree, id)!.clipAnchors).toBeDefined();
    }
  });

  it("clips a list that an open shadow tree's fixed popup, or a child slotted into it, overlaps", () => {
    // Chrome hits the popup below the scroller, at y 150..210, as its host, and a light
    // child slotted into it as that child; neither is the list's own painting.
    const box = { x: 100, y: 150, w: 150, h: 60 };
    const page = (slotted: boolean) => {
      const item = el({ attrs: { id: "item" }, rect: box, painted: box });
      const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
      const menu = el({
        rect: box,
        painted: slotted ? undefined : box,
        style: { position: "fixed" },
        children: [slot],
      });
      const dd = el({
        tag: "x-dd",
        rect: { x: 1, y: 60, w: 285, h: 20 },
        shadow: [menu],
        children: slotted ? [item] : [],
      });
      if (slotted) (item as unknown as Record<string, unknown>).assignedSlot = slot;
      return run([
        scroller([
          el({
            attrs: { id: "list" },
            rect: { x: 1, y: 1, w: 285, h: 280 },
            children: [dd, row("hidden", { x: 1, y: 200, w: 100, h: 30 })],
          }),
        ]),
      ]).tree;
    };
    for (const slotted of [false, true]) {
      const tree = page(slotted);
      expect(pxFrame(tree, "list")).toEqual({ x: 1, y: 1, w: 285, h: 98 });
      expect(pxFrame(tree, "hidden").h).toBe(0);
    }
    expect(pxFrame(page(true), "item")).toEqual(box);
  });

  it("clips a list whose two open shadow trees' fixed popups overlap outside it", () => {
    // Each shadow root lists the other's host for its popup, as the document does.
    const box = { x: 100, y: 150, w: 150, h: 60 };
    const dd = () =>
      el({
        tag: "x-dd",
        rect: { x: 1, y: 60, w: 285, h: 20 },
        shadow: [el({ rect: box, painted: box, style: { position: "fixed" } })],
      });
    const { tree } = run([
      scroller([
        el({
          attrs: { id: "list" },
          rect: { x: 1, y: 1, w: 285, h: 280 },
          children: [dd(), dd(), row("hidden", { x: 1, y: 200, w: 100, h: 30 })],
        }),
      ]),
    ]);
    expect(pxFrame(tree, "list")).toEqual({ x: 1, y: 1, w: 285, h: 98 });
    expect(pxFrame(tree, "hidden").h).toBe(0);
  });

  it("frames a closed root's slotted open-shadow host by where its own box hit-tests", () => {
    // Its shadow tree paints only a corner of it, away from the point the walker probes.
    const box = { x: 400, y: 400, w: 200, h: 60 };
    const corner = { x: 400, y: 400, w: 30, h: 20 };
    const { tree } = run([
      scroller(
        [
          el({
            rect: { x: 1, y: 1, w: 285, h: 20 },
            children: [
              el({
                tag: "x-btn",
                attrs: { id: "popped" },
                rect: box,
                painted: box,
                shadow: [el({ tag: "button", rect: corner, painted: corner })],
              }),
            ],
          }),
        ],
        { style: { overflow: "hidden" } }
      ),
    ]);
    expect(pxFrame(tree, "popped")).toEqual(box);
  });

  it("frames closed-root popup content by where its descendants or a shadow tree hit-test", () => {
    const box = { x: 400, y: 400, w: 120, h: 40 };
    const popup = (child: MockElement) =>
      scroller([el({ tag: "x-pop", rect: { x: 1, y: 1, w: 285, h: 20 }, children: [child] })], {
        style: { overflow: "hidden" },
      });
    // A wrapper that hit-testing skips (pointer-events: none) around a button it hits.
    const wrapped = run([
      popup(
        el({
          rect: box,
          children: [el({ attrs: { id: "inner" }, rect: box, painted: box })],
        })
      ),
    ]).tree;
    expect(pxFrame(wrapped, "inner")).toEqual(box);
    // A <ul> cannot host a shadow root, so only its hit item shows where it paints.
    const listed = run([
      popup(
        el({
          tag: "ul",
          attrs: { id: "list" },
          rect: box,
          children: [el({ tag: "li", rect: box, children: [el({ rect: box, painted: box })] })],
        })
      ),
    ]).tree;
    expect(pxFrame(listed, "list")).toEqual(box);
    // The popup's host inside another component's open shadow tree.
    const nested = run([
      el({
        tag: "x-app",
        rect: { x: 0, y: 0, w: 300, h: 100 },
        shadow: [popup(el({ attrs: { id: "nested" }, rect: box, painted: box }))],
      }),
    ]).tree;
    expect(pxFrame(nested, "nested")).toEqual(box);
    // A fixed descendant paints by its own containing block, not by the child's slot.
    const bar = { x: 1, y: 120, w: 285, h: 60 };
    const nav = el({ rect: bar, painted: bar, style: { position: "fixed" } });
    const feed = el({
      attrs: { id: "feed" },
      rect: { x: 1, y: 1, w: 285, h: 200 },
      children: [nav],
    });
    (nav as unknown as Record<string, unknown>).parentNode = feed;
    const fixed = run([popup(feed)]).tree;
    expect(pxFrame(fixed, "feed")).toEqual({ x: 1, y: 1, w: 285, h: 98 });
    (nav as unknown as Record<string, unknown>).__style = { position: "absolute" };
    expect(pxFrame(run([popup(feed)]).tree, "feed")).toEqual({ x: 1, y: 1, w: 285, h: 98 });
  });

  it("keeps clipping a custom element's child the page hit-tests only within a pixel of the clip", () => {
    // The real clip edge is up to a pixel past the one integer client sizes give
    // (x 286), so Chrome hits the list there; its overflowing row is clipped.
    const list = { x: 1, y: 1, w: 285.5, h: 98 };
    const { tree } = run([
      scroller([
        el({
          tag: "x-list",
          rect: list,
          children: [
            el({
              rect: list,
              painted: list,
              children: [row("hidden", { x: 1, y: 200, w: 285, h: 40 })],
            }),
          ],
        }),
      ]),
    ]);
    expect(pxFrame(tree, "hidden").h).toBe(0);
  });

  it("clips an absolute box only when the clipper is its containing block or inside it", () => {
    const below = { x: 10, y: 150, w: 80, h: 20 };
    const card = (clipperStyle: Record<string, string>, between: MockElement[] = []) =>
      run([
        el({
          style: { position: "relative" },
          rect: { x: 0, y: 0, w: 400, h: 400 },
          children: [
            scroller(between.length ? between : [row("abs", below, { position: "absolute" })], {
              style: { overflow: "hidden", ...clipperStyle },
            }),
          ],
        }),
      ]).tree;
    // Containing block is the outer relative div: escapes the clip (a popover).
    expect(pxFrame(card({}), "abs")).toEqual({ x: 10, y: 150, w: 80, h: 20 });
    // The clipper itself is positioned, so it contains and clips the box.
    expect(pxFrame(card({ position: "relative" }), "abs").h).toBe(0);
    expect(pxFrame(card({ position: "sticky" }), "abs").h).toBe(0);
    // A positioned wrapper inside the clipper contains it, so the clip applies.
    const wrapped = card({}, [
      el({
        style: { position: "relative" },
        rect: { x: 1, y: 1, w: 285, h: 20 },
        children: [row("abs", below, { position: "absolute" })],
      }),
    ]);
    expect(pxFrame(wrapped, "abs").h).toBe(0);
  });

  it("lets a fixed box escape every clip unless a clipping ancestor contains it", () => {
    const fixed = () => row("fixed", { x: 10, y: 500, w: 80, h: 20 }, { position: "fixed" });
    const escaped = run([scroller([fixed()], { style: { overflow: "hidden" } })]).tree;
    expect(pxFrame(escaped, "fixed")).toEqual({ x: 10, y: 500, w: 80, h: 20 });
    const containingBlocks: Record<string, string>[] = [
      { transform: "matrix(1, 0, 0, 1, 0, 0)" },
      { translate: "1px" },
      { rotate: "1deg" },
      { scale: "1.5" },
      { perspective: "100px" },
      { filter: "blur(1px)" },
      { backdropFilter: "blur(1px)" },
      { contain: "layout" },
      { contentVisibility: "auto" },
      { transformStyle: "preserve-3d" },
      { willChange: "transform" },
      { willChange: "translate" },
      { willChange: "rotate" },
      { willChange: "scale" },
      { willChange: "perspective" },
      { willChange: "contain" },
      { willChange: "filter" },
      { willChange: "backdrop-filter" },
      { willChange: "transform-style" },
      // Computed will-change keeps the author's case and the -webkit- aliases.
      { willChange: "TRANSFORM" },
      { willChange: "-webkit-transform" },
      { willChange: "Backdrop-Filter" },
    ];
    for (const style of containingBlocks) {
      const contained = run([scroller([fixed()], { style: { overflow: "hidden", ...style } })]);
      expect(pxFrame(contained.tree, "fixed").h, JSON.stringify(style)).toBe(0);
    }
    const hinted = (willChange: string) =>
      pxFrame(
        run([scroller([fixed()], { style: { overflow: "hidden", willChange } })]).tree,
        "fixed"
      );
    expect(hinted("opacity, contain").h).toBe(0);
    for (const willChange of ["contain-intrinsic-size", "transform-origin", "perspective-origin"]) {
      expect(hinted(willChange), willChange).toEqual({ x: 10, y: 500, w: 80, h: 20 });
    }
  });

  it("ignores transforms on inline boxes and containment on them and on table rows", () => {
    const fixedFrame = (style: Record<string, string>) =>
      pxFrame(
        run([
          scroller(
            [
              el({
                rect: { x: 1, y: 1, w: 50, h: 20 },
                style,
                children: [row("fixed", { x: 10, y: 500, w: 80, h: 20 }, { position: "fixed" })],
              }),
            ],
            { style: { overflow: "hidden" } }
          ),
        ]).tree,
        "fixed"
      );
    const escapes: Record<string, string>[] = [
      ...["inline", "ruby", "ruby-text", "inline list-item"].flatMap(
        (display): Record<string, string>[] => [
          { display, transform: "matrix(1, 0, 0, 1, 0, 0)" },
          { display, willChange: "transform" },
          { display, contain: "paint" },
        ]
      ),
      { display: "table-row", contain: "layout" },
    ];
    for (const style of escapes) {
      expect(fixedFrame(style), JSON.stringify(style)).toEqual({ x: 10, y: 500, w: 80, h: 20 });
    }
    const contained: Record<string, string>[] = [
      { display: "inline", filter: "blur(1px)" },
      { display: "table-row", transform: "matrix(1, 0, 0, 1, 0, 0)" },
    ];
    for (const style of contained) {
      expect(fixedFrame(style).h, JSON.stringify(style)).toBe(0);
    }
  });

  it("lets a top-layer box and its content escape a clip that contains fixed boxes", () => {
    for (const [topLayer, position] of [
      [":modal", "fixed"],
      [":popover-open", "fixed"],
      [":popover-open", "absolute"],
      [":fullscreen", "fixed"],
    ]) {
      const { tree } = run([
        scroller(
          [
            el({
              topLayer,
              attrs: { id: "dialog" },
              rect: { x: 400, y: 400, w: 200, h: 100 },
              style: { position },
              children: [row("confirm", { x: 420, y: 420, w: 80, h: 20 })],
            }),
          ],
          { style: { overflow: "hidden", transform: "matrix(1, 0, 0, 1, 0, 0)" } }
        ),
      ]);
      expect(pxFrame(tree, "dialog"), topLayer).toEqual({ x: 400, y: 400, w: 200, h: 100 });
      expect(pxFrame(tree, "confirm"), topLayer).toEqual({ x: 420, y: 420, w: 80, h: 20 });
    }
  });

  it("lets an open select's picker content escape its clips, but not its leading <button>", () => {
    const BELOW = (y: number) => ({ x: 1, y, w: 80, h: 20 });
    const select = (open: boolean, children: MockElement[]) =>
      Object.assign(
        el({
          tag: "select",
          topLayer: open ? ":open" : undefined,
          rect: { x: 1, y: 60, w: 80, h: 25 },
          style: { display: "inline-block" },
          children,
        }),
        { selectedOptions: [] }
      );
    const btn = (id: string, y: number) => el({ tag: "button", attrs: { id }, rect: BELOW(y) });
    const opt = (id: string, y: number) => el({ tag: "option", attrs: { id }, rect: BELOW(y) });
    const { tree } = run([
      scroller([
        select(true, [btn("lead", 150), opt("opt", 170), btn("late", 190)]),
        select(true, [opt("first", 210)]),
        select(false, [opt("closed", 230)]),
        el({ tag: "details", topLayer: ":open", children: [opt("disclosed", 250)] }),
      ]),
    ]);
    expect(pxFrame(tree, "lead").h).toBe(0);
    expect(pxFrame(tree, "opt")).toEqual(BELOW(170));
    expect(pxFrame(tree, "late")).toEqual(BELOW(190));
    expect(pxFrame(tree, "first")).toEqual(BELOW(210));
    expect(pxFrame(tree, "closed").h).toBe(0);
    expect(pxFrame(tree, "disclosed").h).toBe(0);
  });

  it("extends an overflow: clip or contain: paint edge by overflow-clip-margin", () => {
    const BELOW = { x: 1, y: 100, w: 100, h: 40 };
    const margin = (style: Record<string, string>, opts: Opts = {}, near = BELOW) =>
      pxFrame(
        run([
          scroller([row("near", near)], {
            client: { left: 1, top: 1, width: 298, height: 98 },
            ...opts,
            style,
          }),
        ]).tree,
        "near"
      );
    // Padding box bottom 99, so the clip edge sits at 129; right 299, so 329.
    expect(margin({ overflow: "clip", overflowClipMargin: "30px" }).h).toBe(29);
    expect(
      margin({ overflow: "clip", overflowClipMargin: "30px" }, {}, { x: 290, y: 10, w: 60, h: 20 })
        .w
    ).toBe(39);
    expect(margin({ overflow: "visible", contain: "paint", overflowClipMargin: "30px" }).h).toBe(
      29
    );
    // From the content box (inset by 10px padding) or the border box (1px border).
    expect(
      margin({ overflow: "clip", overflowClipMargin: "content-box 30px", paddingBottom: "10px" }).h
    ).toBe(19);
    expect(
      margin({ overflow: "clip", overflowClipMargin: "border-box 30px", borderBottomWidth: "1px" })
        .h
    ).toBe(30);
    // Scaled with the clipper: at 2x the padding box ends at 48 and the clip at 108.
    expect(
      margin(
        { overflow: "clip", overflowClipMargin: "30px" },
        {
          rect: { x: 0, y: 0, w: 600, h: 50 },
          client: { left: 1, top: 1, width: 298, height: 23 },
          offset: { width: 300, height: 25 },
        }
      ).h
    ).toBe(8);
    // overflow: hidden ignores the margin, and so does a clip on one axis only.
    expect(margin({ overflow: "hidden", overflowClipMargin: "30px" }).h).toBe(0);
    expect(margin({ overflow: "hidden", contain: "paint", overflowClipMargin: "30px" }).h).toBe(0);
    expect(
      margin(
        { overflowX: "clip", overflowY: "visible", overflowClipMargin: "30px" },
        {},
        { x: 290, y: 10, w: 60, h: 20 }
      ).w
    ).toBe(9);
    // The left and top edges move out too: the padding box starts at 101, the clip at 71.
    expect(
      margin(
        { overflow: "clip", overflowClipMargin: "30px" },
        { rect: { x: 100, y: 100, w: 300, h: 100 }, offset: { width: 300, height: 100 } },
        { x: 60, y: 60, w: 20, h: 20 }
      )
    ).toEqual({ x: 71, y: 71, w: 9, h: 9 });
    // Each edge scales by its own axis: 1x across (clip at 70), 2x down (clip at 40).
    expect(
      margin(
        { overflow: "clip", overflowClipMargin: "30px" },
        {
          rect: { x: 100, y: 100, w: 300, h: 200 },
          client: { left: 0, top: 0, width: 300, height: 100 },
          offset: { width: 300, height: 100 },
        },
        { x: 60, y: 30, w: 20, h: 20 }
      )
    ).toEqual({ x: 70, y: 40, w: 10, h: 10 });
  });

  it("clips only the axes whose overflow is not visible", () => {
    const { tree } = run([
      scroller(
        [
          row("below", { x: 1, y: 150, w: 100, h: 20 }),
          row("right", { x: 400, y: 10, w: 50, h: 20 }),
        ],
        { style: { overflowX: "clip", overflowY: "visible" } }
      ),
    ]);
    expect(pxFrame(tree, "below")).toEqual({ x: 1, y: 150, w: 100, h: 20 });
    expect(pxFrame(tree, "right").w).toBe(0);
  });

  it("clips under paint containment with overflow visible", () => {
    const contained: Record<string, string>[] = [
      { contain: "paint" },
      { contain: "strict" },
      { contain: "content" },
      { contentVisibility: "auto" },
      { contentVisibility: "hidden" },
    ];
    for (const style of contained) {
      const { tree } = run([
        scroller(
          [
            row("out", { x: 1, y: 150, w: 100, h: 20 }),
            row("right", { x: 400, y: 10, w: 50, h: 20 }),
          ],
          { style: { overflow: "visible", ...style } }
        ),
      ]);
      expect(pxFrame(tree, "out").h, JSON.stringify(style)).toBe(0);
      expect(pxFrame(tree, "right").w, JSON.stringify(style)).toBe(0);
    }
  });

  it("ignores overflow where Chromium does not apply it", () => {
    for (const display of [
      "inline",
      "contents",
      "table-row",
      "table-row-group",
      "table-header-group",
      "table-footer-group",
    ]) {
      const { tree } = run([
        scroller([row("out", { x: 1, y: 150, w: 100, h: 20 })], {
          style: { overflow: "hidden", display },
        }),
      ]);
      expect(pxFrame(tree, "out"), display).toEqual({ x: 1, y: 150, w: 100, h: 20 });
    }
  });

  it("does not treat the body's overflow as a clip (it belongs to the viewport)", () => {
    const body = el({
      tag: "body",
      rect: { x: 0, y: 0, w: W, h: 50 },
      client: { left: 0, top: 0, width: W, height: 50 },
      style: { overflow: "hidden" },
    });
    const { tree } = run([row("far", { x: 0, y: 900, w: 100, h: 20 })], body);
    expect(pxFrame(tree, "far")).toEqual({ x: 0, y: 900, w: 100, h: 20 });
  });

  it("leaves an XHTML body's overflow to the viewport, its tagName being lowercase", () => {
    const body = el({
      tag: "body",
      rect: { x: 0, y: 0, w: W, h: 50 },
      client: { left: 0, top: 0, width: W, height: 50 },
      style: { overflow: "hidden" },
    }) as MockElement & Record<string, unknown>;
    body.tagName = "body";
    const { tree } = run([row("far", { x: 0, y: 900, w: 100, h: 20 })], body);
    expect(pxFrame(tree, "far")).toEqual({ x: 0, y: 900, w: 100, h: 20 });
  });

  it("treats the body's overflow as a clip once the root's overflow is set", () => {
    const body = el({
      tag: "body",
      rect: { x: 0, y: 0, w: W, h: 50 },
      client: { left: 0, top: 0, width: W, height: 50 },
      style: { overflow: "auto" },
    });
    const { tree } = run([row("far", { x: 0, y: 900, w: 100, h: 20 })], body, {
      overflow: "hidden",
    });
    expect(pxFrame(tree, "far").h).toBe(0);
  });

  it("treats the body's overflow as a clip once either axis of the root's overflow is set", () => {
    const rootStyles: Record<string, string>[] = [{ overflowX: "clip" }, { overflowY: "clip" }];
    for (const rootStyle of rootStyles) {
      const body = el({
        tag: "body",
        rect: { x: 0, y: 0, w: W, h: 50 },
        client: { left: 0, top: 0, width: W, height: 50 },
        style: { overflow: "hidden" },
      });
      const { tree } = run([row("far", { x: 0, y: 900, w: 100, h: 20 })], body, rootStyle);
      expect(pxFrame(tree, "far").h, JSON.stringify(rootStyle)).toBe(0);
    }
  });

  it("treats the body's overflow as a clip once the root or the body has containment", () => {
    const cases: [Record<string, string>, Record<string, string>][] = [
      [{ contain: "paint" }, {}],
      [{ contain: "layout" }, {}],
      [{ contain: "style" }, {}],
      [{}, { contain: "layout" }],
    ];
    for (const [bodyStyle, rootStyle] of cases) {
      const body = el({
        tag: "body",
        rect: { x: 0, y: 0, w: W, h: 50 },
        client: { left: 0, top: 0, width: W, height: 50 },
        style: { overflow: "hidden", ...bodyStyle },
      });
      const { tree } = run([row("far", { x: 0, y: 900, w: 100, h: 20 })], body, rootStyle);
      expect(pxFrame(tree, "far").h, JSON.stringify([bodyStyle, rootStyle])).toBe(0);
    }
  });

  it("clips by a quirks-mode body's own box, not the viewport-sized client box it reports", () => {
    const scrolling = el({
      tag: "body",
      rect: { x: 0, y: 0, w: W, h: 100 },
      client: { left: 0, top: 0, width: W, height: H },
      style: { overflow: "hidden", borderTopWidth: "10px", borderBottomWidth: "10px" },
    });
    const { tree } = run(
      [row("below", { x: 0, y: 300, w: 100, h: 20 }), row("edge", { x: 0, y: 5, w: 100, h: 90 })],
      scrolling,
      { overflow: "auto" },
      "BackCompat"
    );
    expect(pxFrame(tree, "below").h).toBe(0);
    expect(pxFrame(tree, "edge")).toEqual({ x: 0, y: 10, w: 100, h: 80 });
    // Scrolled 1500px into a 3000px body, whose client box reports the viewport.
    const clippers: Record<string, string>[] = [{ overflow: "clip" }, { contain: "paint" }];
    for (const style of clippers) {
      const body = el({
        tag: "body",
        rect: { x: 0, y: -1500, w: W, h: 3000 },
        client: { left: 0, top: 0, width: W, height: H },
        style,
      });
      const { tree } = run(
        [row("deep", { x: 0, y: 100, w: 100, h: 20 })],
        body,
        { overflowY: "scroll" },
        "BackCompat"
      );
      expect(pxFrame(tree, "deep"), JSON.stringify(style)).toEqual({ x: 0, y: 100, w: 100, h: 20 });
    }
  });

  it("does not clip a fieldset's rendered legend by the fieldset's overflow", () => {
    const legend = (id: string, y: number, style: Record<string, string> = {}) =>
      el({
        tag: "legend",
        attrs: { id },
        rect: { x: 20, y, w: 60, h: 10 },
        offset: { width: 60, height: 10 },
        style,
      });
    const rendered = legend("rendered", 3);
    (rendered as Record<string, unknown>).children = [
      row("pinned", { x: 20, y: 500, w: 60, h: 10 }, { position: "fixed" }),
    ];
    const { tree } = run([
      scroller(
        [
          el({
            tag: "fieldset",
            rect: { x: 0, y: 0, w: 300, h: 100 },
            client: { left: 16, top: 16, width: 268, height: 68 },
            offset: { width: 300, height: 100 },
            style: { overflow: "hidden", position: "relative" },
            children: [
              el({ tag: "input", attrs: { type: "hidden" }, style: { display: "none" } }),
              legend("floated", 2, { cssFloat: "left" }),
              legend("placed", 2, { position: "absolute" }),
              rendered,
              legend("second", 4),
              row("content", { x: 20, y: 5, w: 60, h: 10 }),
            ],
          }),
        ],
        { style: { overflow: "hidden" } }
      ),
    ]);
    expect(pxFrame(tree, "rendered")).toEqual({ x: 20, y: 3, w: 60, h: 10 });
    // A fixed box in the legend escapes the clips that do not contain it.
    expect(pxFrame(tree, "pinned")).toEqual({ x: 20, y: 500, w: 60, h: 10 });
    for (const id of ["floated", "placed", "second", "content"]) {
      expect(pxFrame(tree, id).h, id).toBe(0);
    }
  });

  it("takes the first legend in a fieldset's flat tree, through display:contents boxes, as rendered", () => {
    // Laid out over the fieldset's 2px border, as a rendered legend is.
    const legend = () =>
      el({
        tag: "legend",
        attrs: { id: "legend" },
        rect: { x: 20, y: 0, w: 60, h: 30 },
        offset: { width: 60, height: 30, left: 18, top: -2 },
      });
    const fieldset = (children: MockElement[]) =>
      el({
        tag: "fieldset",
        rect: { x: 0, y: 0, w: 300, h: 100 },
        client: { left: 2, top: 2, width: 296, height: 96 },
        offset: { width: 300, height: 100 },
        style: { overflow: "hidden", borderTopWidth: "2px" },
        children,
      });
    const contents = (opts: Opts) => el({ rect: ZERO, style: { display: "contents" }, ...opts });
    const slotted = (before: unknown[]) => {
      const light = [legend(), row("content", { x: 20, y: 20, w: 60, h: 40 })];
      const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
      Object.setPrototypeOf(slot, MockHTMLSlotElement.prototype);
      (slot as Record<string, unknown>).__assigned = [...before, ...light];
      for (const n of light) (n as Record<string, unknown>).assignedSlot = slot;
      return el({ tag: "x-host", rect: ZERO, children: light, shadow: [fieldset([slot])] });
    };
    const fixtures: [string, () => MockElement][] = [
      ["slotted", () => slotted([])],
      // Chrome's getComputedStyle throws on the text node.
      ["slotted after text", () => slotted([{ nodeType: 3, nodeValue: "Some slotted text" }])],
      [
        "wrapped",
        () => {
          const lg = legend();
          const f = fieldset([
            contents({ children: [lg] }),
            row("content", { x: 20, y: 20, w: 60, h: 40 }),
          ]);
          (lg as Record<string, unknown>).__offsetParent = f;
          return f;
        },
      ],
      // A display:contents fieldset has no rendered legend of its own.
      [
        "in a display:contents fieldset",
        () =>
          fieldset([
            contents({ tag: "fieldset", children: [legend()] }),
            row("content", { x: 20, y: 20, w: 60, h: 40 }),
          ]),
      ],
      [
        "in a shadow tree",
        () =>
          fieldset([
            contents({ tag: "x-host", shadow: [legend()] }),
            row("content", { x: 20, y: 20, w: 60, h: 40 }),
          ]),
      ],
    ];
    for (const [why, page] of fixtures) {
      const { tree } = run([page()]);
      expect(pxFrame(tree, "legend"), why).toEqual({ x: 20, y: 0, w: 60, h: 30 });
      expect(pxFrame(tree, "content"), why).toEqual({ x: 20, y: 30, w: 60, h: 30 });
    }
  });

  it("finds a fieldset's legend under thousands of display:contents boxes, and only an HTML one", () => {
    const fieldset = (children: MockElement[], svg = false) =>
      el({
        tag: "fieldset",
        svg,
        rect: { x: 0, y: 0, w: 300, h: 100 },
        client: { left: 2, top: 2, width: 296, height: 96 },
        offset: { width: 300, height: 100 },
        style: { overflow: "hidden", borderTopWidth: "2px" },
        children,
      });
    // Laid out over the fieldset's 2px border, as a rendered legend is.
    const legend = (opts: Opts = {}) =>
      el({
        tag: "legend",
        rect: { x: 20, y: 0, w: 60, h: 30 },
        offset: { width: 60, height: 30, left: 18, top: -2 },
        ...opts,
      });
    const content = () => row("content", { x: 20, y: 20, w: 60, h: 40 });
    const lg = legend();
    let deep = lg;
    for (let i = 0; i < 50_000; i++) {
      deep = el({ rect: ZERO, style: { display: "contents" }, children: [deep] });
    }
    const deepFieldset = fieldset([deep, content()]);
    (lg as Record<string, unknown>).__offsetParent = deepFieldset;
    expect(pxFrame(run([deepFieldset]).tree, "content")).toEqual({ x: 20, y: 30, w: 60, h: 30 });
    // An SVG element named legend, and a legend in an SVG element named fieldset.
    const inSvg = legend();
    (inSvg as Record<string, unknown>).__offsetParent = el();
    for (const page of [
      fieldset([legend({ svg: true }), content()]),
      fieldset(
        [el({ rect: ZERO, style: { display: "contents" }, children: [inSvg] }), content()],
        true
      ),
    ]) {
      expect(pxFrame(run([page]).tree, "content")).toEqual({ x: 20, y: 20, w: 60, h: 40 });
    }
  });

  it("takes a legend a closed root may slot as rendered only where layout put it over the border", () => {
    // A 300x100 fieldset with 2px borders, at offset (50, 100) in its offsetParent. A
    // rendered legend clips "content" to start past it; a flow legend leaves it whole.
    type Case = {
      why: string;
      wm?: string;
      fs?: Record<string, string>;
      at: { left: number; top: number };
      ls?: Record<string, string>;
      parent?: "fieldset" | "shared" | "other" | "none";
      rendered: boolean;
    };
    const legendRect: Record<string, Rect> = {
      "horizontal-tb": { x: 20, y: 0, w: 60, h: 30 },
      "vertical-rl": { x: 270, y: 20, w: 30, h: 60 },
      "vertical-lr": { x: 0, y: 20, w: 30, h: 60 },
    };
    const content: Record<string, [Rect, Rect]> = {
      "horizontal-tb": [
        { x: 20, y: 10, w: 60, h: 50 },
        { x: 20, y: 30, w: 60, h: 30 },
      ],
      "vertical-rl": [
        { x: 200, y: 20, w: 90, h: 40 },
        { x: 200, y: 20, w: 70, h: 40 },
      ],
      "vertical-lr": [
        { x: 10, y: 20, w: 90, h: 40 },
        { x: 30, y: 20, w: 70, h: 40 },
      ],
    };
    const rl = "vertical-rl";
    const lr = "vertical-lr";
    const cases: Case[] = [
      { why: "over the border", at: { left: 18, top: -2 }, rendered: true },
      { why: "at the padding edge", at: { left: 18, top: 0 }, rendered: false },
      {
        why: "in the padding",
        fs: { paddingTop: "4px" },
        at: { left: 18, top: 3 },
        rendered: true,
      },
      {
        why: "past the padding",
        fs: { paddingTop: "4px" },
        at: { left: 18, top: 4 },
        rendered: false,
      },
      {
        why: "moved down by a relative offset",
        ls: { position: "relative", top: "10px", left: "0px" },
        at: { left: 18, top: 8 },
        rendered: true,
      },
      { why: "beside the fieldset", parent: "shared", at: { left: 68, top: 100 }, rendered: true },
      { why: "inside it, beside", parent: "shared", at: { left: 68, top: 102 }, rendered: false },
      { why: "in another box", parent: "other", at: { left: 18, top: -2 }, rendered: false },
      // Neither the legend nor a fixed fieldset has an offsetParent.
      { why: "in no box", parent: "none", at: { left: 18, top: -2 }, rendered: false },
      { why: "rl over the border", wm: rl, at: { left: 268, top: 18 }, rendered: true },
      { why: "rl at the padding edge", wm: rl, at: { left: 266, top: 18 }, rendered: false },
      {
        why: "rl in the padding",
        wm: rl,
        fs: { paddingRight: "4px" },
        at: { left: 263, top: 18 },
        rendered: true,
      },
      { why: "lr over the border", wm: lr, at: { left: -2, top: 18 }, rendered: true },
      { why: "lr at the padding edge", wm: lr, at: { left: 0, top: 18 }, rendered: false },
      {
        why: "lr in the padding",
        wm: lr,
        fs: { paddingLeft: "4px" },
        at: { left: 3, top: 18 },
        rendered: true,
      },
      {
        why: "lr moved by a relative offset",
        wm: lr,
        ls: { position: "relative", top: "0px", left: "10px" },
        at: { left: 8, top: 18 },
        rendered: true,
      },
      {
        why: "lr beside the fieldset",
        wm: lr,
        parent: "shared",
        at: { left: 50, top: 118 },
        rendered: true,
      },
      {
        why: "lr inside it, beside",
        wm: lr,
        parent: "shared",
        at: { left: 52, top: 118 },
        rendered: false,
      },
    ];
    for (const c of cases) {
      const wm = c.wm ?? "horizontal-tb";
      const rect = legendRect[wm];
      const legend = el({
        tag: "legend",
        attrs: { id: "legend" },
        rect,
        offset: { width: rect.w, height: rect.h, ...c.at },
        style: c.ls,
      });
      const fieldset = el({
        tag: "fieldset",
        rect: { x: 0, y: 0, w: 300, h: 100 },
        client: { left: 2, top: 2, width: 296, height: 96 },
        offset: { width: 300, height: 100, left: 50, top: 100 },
        style: {
          overflow: "hidden",
          writingMode: wm,
          borderTopWidth: "2px",
          borderRightWidth: "2px",
          borderLeftWidth: "2px",
          ...c.fs,
        },
        // The <div> may host a closed root, which the walker cannot see.
        children: [
          el({ rect: ZERO, style: { display: "contents" }, children: [legend] }),
          row("content", content[wm][0]),
        ],
      });
      const shared = el();
      (fieldset as Record<string, unknown>).__offsetParent = c.parent === "none" ? null : shared;
      (legend as Record<string, unknown>).__offsetParent = {
        fieldset,
        shared,
        other: el(),
        none: null,
      }[c.parent ?? "fieldset"];
      const { tree } = run([fieldset]);
      expect(pxFrame(tree, "content"), c.why).toEqual(content[wm][c.rendered ? 1 : 0]);
    }
    // Still under a box that may host a closed root, past an open root.
    const legend = el({
      tag: "legend",
      attrs: { id: "legend" },
      rect: legendRect["horizontal-tb"],
      offset: { width: 60, height: 30, left: 18, top: 0 },
    });
    const fieldset = el({
      tag: "fieldset",
      rect: { x: 0, y: 0, w: 300, h: 100 },
      client: { left: 2, top: 2, width: 296, height: 96 },
      offset: { width: 300, height: 100 },
      style: { overflow: "hidden", borderTopWidth: "2px" },
      children: [
        el({
          rect: ZERO,
          style: { display: "contents" },
          children: [
            el({ tag: "x-host", rect: ZERO, style: { display: "contents" }, shadow: [legend] }),
          ],
        }),
        row("content", content["horizontal-tb"][0]),
      ],
    });
    (legend as Record<string, unknown>).__offsetParent = fieldset;
    expect(pxFrame(run([fieldset]).tree, "content")).toEqual(content["horizontal-tb"][0]);
  });

  it("clips a fieldset's content by overflow where its rendered legend's margin box ends", () => {
    // Each fieldset renders at 2x (a 150x120 layout box); "under" spans x 20..280, y 50..150.
    const pad = { left: 0, top: 0, width: 150, height: 120 };
    const sides = { marginLeft: "3px", marginRight: "5px" };
    // A relative offset moves where the legend paints (here 8 or 20px), not the clip edge.
    // The legend's layout box is half its rect.
    const shiftX = { ...sides, position: "relative", left: "4px" };
    const shiftY = { position: "relative", top: "10px", marginBottom: "6px" };
    const cases: [Record<string, string>, Rect, Record<string, string>, typeof pad, Rect][] = [
      [
        { overflow: "auto" },
        { x: 0, y: 20, w: 300, h: 80 },
        shiftY,
        pad,
        { x: 20, y: 92, w: 260, h: 58 },
      ],
      // A border wider than the legend keeps the padding box edge.
      [
        { overflow: "auto", borderTopWidth: "40px" },
        { x: 0, y: 0, w: 300, h: 40 },
        { marginBottom: "6px" },
        { ...pad, top: 40, height: 80 },
        { x: 20, y: 80, w: 260, h: 70 },
      ],
      // Paint containment clips at the padding box, legend or not.
      [
        { contain: "paint" },
        { x: 0, y: 0, w: 300, h: 80 },
        { marginBottom: "6px" },
        pad,
        { x: 20, y: 50, w: 260, h: 100 },
      ],
      // A vertical fieldset's legend sits at its block start: the right for -rl, the left for -lr.
      [
        { overflow: "auto", writingMode: "vertical-rl" },
        { x: 248, y: 0, w: 60, h: 240 },
        shiftX,
        pad,
        { x: 20, y: 50, w: 214, h: 100 },
      ],
      [
        { overflow: "auto", writingMode: "vertical-rl" },
        { x: 240, y: 0, w: 60, h: 240 },
        sides,
        { ...pad, width: 100 },
        { x: 20, y: 50, w: 180, h: 100 },
      ],
      [
        { overflow: "auto", writingMode: "sideways-lr" },
        { x: 8, y: 0, w: 60, h: 240 },
        shiftX,
        pad,
        { x: 70, y: 50, w: 210, h: 100 },
      ],
      [
        { overflow: "auto", writingMode: "sideways-lr" },
        { x: 0, y: 0, w: 60, h: 240 },
        sides,
        { ...pad, left: 50, width: 100 },
        { x: 100, y: 50, w: 180, h: 100 },
      ],
      [
        { contain: "paint", writingMode: "vertical-rl" },
        { x: 240, y: 0, w: 60, h: 240 },
        sides,
        pad,
        { x: 20, y: 50, w: 260, h: 100 },
      ],
      // Flipped, the legend paints at the bottom, and so does the edge it sets.
      [
        { overflow: "auto", transform: "matrix(2, 0, 0, -2, 0, 0)" },
        { x: 0, y: 160, w: 300, h: 80 },
        { marginBottom: "6px" },
        pad,
        { x: 20, y: 50, w: 260, h: 98 },
      ],
    ];
    for (const [style, legendRect, legendStyle, client, want] of cases) {
      const { tree } = run([
        el({
          tag: "fieldset",
          rect: { x: 0, y: 0, w: 300, h: 240 },
          client,
          offset: { width: 150, height: 120 },
          style,
          children: [
            el({
              tag: "legend",
              rect: legendRect,
              offset: { width: legendRect.w / 2, height: legendRect.h / 2 },
              style: legendStyle,
            }),
            row("under", { x: 20, y: 50, w: 260, h: 100 }),
          ],
        }),
      ]);
      expect(pxFrame(tree, "under"), JSON.stringify([style, legendStyle, client])).toEqual(want);
    }
  });

  it("clips a fixed legend like the fieldset's other content: it is not the rendered legend", () => {
    const legend = (id: string, style: Record<string, string> = {}) =>
      el({
        tag: "legend",
        attrs: { id },
        rect: { x: 20, y: 3, w: 60, h: 10 },
        offset: { width: 60, height: 10 },
        style,
      });
    const { tree } = run([
      el({
        tag: "fieldset",
        rect: { x: 0, y: 0, w: 300, h: 100 },
        client: { left: 16, top: 16, width: 268, height: 68 },
        offset: { width: 300, height: 100 },
        style: { overflow: "hidden", transform: "matrix(1, 0, 0, 1, 0, 0)" },
        children: [legend("fixed", { position: "fixed" }), legend("rendered")],
      }),
    ]);
    expect(pxFrame(tree, "fixed").h).toBe(0);
    expect(pxFrame(tree, "rendered")).toEqual({ x: 20, y: 3, w: 60, h: 10 });
  });

  it("clips a fieldset's content where layout puts its legend, not where the legend paints", () => {
    // "under" spans x 5..295, y 5..235; each legend's layout margin box ends 40 from its side,
    // and it paints 30 further in.
    const legendAt = (
      writingMode: string,
      rect: Rect,
      legendStyle: Record<string, string>,
      border: Record<string, string> = {},
      client = { left: 0, top: 0, width: 300, height: 240 }
    ) =>
      pxFrame(
        run([
          el({
            tag: "fieldset",
            rect: { x: 0, y: 0, w: 300, h: 240 },
            client,
            offset: { width: 300, height: 240 },
            style: { overflow: "hidden", writingMode, ...border },
            children: [
              el({
                tag: "legend",
                rect,
                offset: { width: Math.min(rect.w, 40), height: Math.min(rect.h, 40) },
                style: legendStyle,
              }),
              row("under", { x: 5, y: 5, w: 290, h: 230 }),
            ],
          }),
        ]).tree,
        "under"
      );
    const top = { x: 0, y: 30, w: 300, h: 40 };
    const right = { x: 230, y: 0, w: 40, h: 240 };
    const left = { x: 30, y: 0, w: 40, h: 240 };
    for (const legendStyle of <Record<string, string>[]>[
      { position: "static", top: "30px", left: "30px" },
      { position: "relative", top: "30px", left: "-30px" },
      { position: "sticky", top: "70px", right: "70px", left: "70px" },
      { transform: "matrix(1, 0, 0, 1, 30, 30)" },
    ]) {
      const why = JSON.stringify(legendStyle);
      expect(legendAt("horizontal-tb", top, legendStyle), why).toEqual({
        x: 5,
        y: 40,
        w: 290,
        h: 195,
      });
      expect(legendAt("vertical-rl", right, legendStyle), why).toEqual({
        x: 5,
        y: 5,
        w: 255,
        h: 230,
      });
      expect(legendAt("vertical-lr", left, legendStyle), why).toEqual({
        x: 40,
        y: 5,
        w: 255,
        h: 230,
      });
    }
    // A border thicker than the legend centres it, so a margin can end past the border.
    const thick = (side: string) => ({ ["border" + side + "Width"]: "60px" });
    const margin = { marginBottom: "35px", marginLeft: "35px", marginRight: "35px" };
    const inside = (l: number, t: number) => ({ left: l, top: t, width: 240, height: 180 });
    expect(legendAt("horizontal-tb", top, margin, thick("Top"), inside(0, 60)).y).toBe(85);
    expect(legendAt("vertical-rl", right, margin, thick("Right"), inside(0, 0)).w).toBe(210);
    expect(legendAt("vertical-lr", left, margin, thick("Left"), inside(60, 0)).x).toBe(85);
  });

  it("scales a fieldset's legend margins along the axis each one lies on", () => {
    // Rendered 3x wide and 1x tall: a 100x240 layout box drawn 300x240.
    const clipped = (writingMode: string, rect: Rect) =>
      pxFrame(
        run([
          el({
            tag: "fieldset",
            rect: { x: 0, y: 0, w: 300, h: 240 },
            client: { left: 0, top: 0, width: 100, height: 240 },
            offset: { width: 100, height: 240 },
            style: { overflow: "hidden", writingMode },
            children: [
              el({
                tag: "legend",
                rect,
                offset: { width: rect.w / 3, height: rect.h },
                style: { marginBottom: "10px", marginLeft: "5px", marginRight: "7px" },
              }),
              row("under", { x: 5, y: 5, w: 290, h: 230 }),
            ],
          }),
        ]).tree,
        "under"
      );
    expect(clipped("horizontal-tb", { x: 0, y: 0, w: 300, h: 40 })).toEqual({
      x: 5,
      y: 50,
      w: 290,
      h: 185,
    });
    for (const wm of ["vertical-rl", "sideways-rl"]) {
      expect(clipped(wm, { x: 240, y: 0, w: 60, h: 240 }), wm).toEqual({
        x: 5,
        y: 5,
        w: 220,
        h: 230,
      });
    }
    for (const wm of ["vertical-lr", "sideways-lr"]) {
      expect(clipped(wm, { x: 0, y: 0, w: 60, h: 240 }), wm).toEqual({
        x: 81,
        y: 5,
        w: 214,
        h: 230,
      });
    }
  });

  it("takes as a fieldset's rendered legend only a <legend> that generates a box", () => {
    const fieldset = (children: MockElement[], tag = "fieldset") =>
      run([
        el({
          tag,
          rect: { x: 0, y: 0, w: 300, h: 240 },
          client: { left: 0, top: 0, width: 300, height: 240 },
          offset: { width: 300, height: 240 },
          style: { overflow: "hidden" },
          children: [...children, row("under", { x: 20, y: 50, w: 260, h: 100 })],
        }),
      ]).tree;
    const boxless = (display: string, children: MockElement[] = []) =>
      el({
        tag: "legend",
        rect: { x: 0, y: 0, w: 0, h: 0 },
        style: { display, marginBottom: "300px" },
        children,
      });
    const rendered = el({
      tag: "legend",
      rect: { x: 0, y: 0, w: 60, h: 80 },
      offset: { width: 60, height: 80 },
    });
    for (const display of ["none", "contents"]) {
      expect(pxFrame(fieldset([boxless(display)]), "under"), display).toEqual({
        x: 20,
        y: 50,
        w: 260,
        h: 100,
      });
      expect(pxFrame(fieldset([boxless(display), rendered]), "under"), display).toEqual({
        x: 20,
        y: 80,
        w: 260,
        h: 70,
      });
    }
    // A display:contents legend's content is the fieldset's content, which its overflow clips.
    const outside = row("outside", { x: 20, y: 250, w: 60, h: 10 });
    expect(pxFrame(fieldset([boxless("contents", [outside])]), "outside").h).toBe(0);
    // Only a <legend> child is a legend, and only a fieldset's.
    const box = (tag: string) =>
      el({ tag, rect: { x: 0, y: 0, w: 60, h: 80 }, offset: { width: 60, height: 80 } });
    const unclipped = { x: 20, y: 50, w: 260, h: 100 };
    expect(pxFrame(fieldset([box("div")]), "under")).toEqual(unclipped);
    expect(pxFrame(fieldset([box("legend")], "div"), "under")).toEqual(unclipped);
  });

  it("scales the padding box by the clipper's transform", () => {
    // Rendered at 2x: border box 600x200 on screen for a 300x100 layout box.
    const { tree } = run([
      scroller([row("lower", { x: 2, y: 150, w: 400, h: 40 })], {
        rect: { x: 0, y: 0, w: 600, h: 200 },
        client: { left: 1, top: 1, width: 298, height: 98 },
        offset: { width: 300, height: 100 },
        style: { overflow: "hidden", transform: "matrix(2, 0, 0, 2, 0, 0)" },
      }),
    ]);
    expect(pxFrame(tree, "lower")).toEqual({ x: 2, y: 150, w: 400, h: 40 });
  });

  it("maps the padding box through a transform that mirrors or turns it, its own or an ancestor's", () => {
    // Laid out 220x40 with an 80px left border, which a mirror paints at x 140..220.
    const band = { x: 0, y: 0, w: 220, h: 40 };
    const mirror = "matrix(-1, 0, 0, 1, 0, 0)";
    const clipper = (style: Record<string, string>, kids: MockElement[], rect = band) =>
      el({
        rect,
        client: { left: 80, top: 0, width: 140, height: 40 },
        offset: { width: 220, height: 40 },
        style,
        children: kids,
      });
    const wrap = (opts: Opts, kid: MockElement) => el({ rect: band, ...opts, children: [kid] });
    // A host that slots its light children into its shadow tree round a slot.
    const host = (around: (slot: MockElement) => MockElement, light: MockElement[]) => {
      const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
      for (const n of light) (n as Record<string, unknown>).assignedSlot = slot;
      return el({ tag: "x-host", rect: band, children: light, shadow: [around(slot)] });
    };
    const rows = (shown: Rect, under: Rect) => [row("shown", shown), row("under", under)];
    const flipped = () => rows({ x: 0, y: 0, w: 42, h: 32 }, { x: 160, y: 0, w: 42, h: 32 });
    const upright = () => rows({ x: 178, y: 0, w: 42, h: 32 }, { x: 20, y: 0, w: 42, h: 32 });
    const hidden = { overflow: "hidden" };
    const cases: [string, MockElement, Rect][] = [
      ["own", clipper({ ...hidden, transform: mirror }, flipped()), { x: 0, y: 0, w: 42, h: 32 }],
      [
        "an ancestor's",
        wrap({ style: { transform: mirror } }, clipper(hidden, flipped())),
        { x: 0, y: 0, w: 42, h: 32 },
      ],
      [
        "its slot's",
        host((slot) => wrap({ style: { transform: mirror } }, slot), [clipper(hidden, flipped())]),
        { x: 0, y: 0, w: 42, h: 32 },
      ],
      // The slot sits in a fixed clipper that escapes a pruned box's clips.
      [
        "one above a pruned box round its slot",
        host(
          (slot) =>
            wrap(
              { style: { transform: mirror } },
              el({
                rect: { ...band, h: 0 },
                client: { left: 0, top: 0, width: 220, height: 0 },
                style: hidden,
                children: [wrap({ style: { position: "fixed" } }, clipper(hidden, [slot]))],
              })
            ),
          flipped()
        ),
        { x: 0, y: 0, w: 42, h: 32 },
      ],
      // The left border's clip margin is mirrored with it.
      [
        "own, with overflow-clip-margin",
        clipper(
          {
            overflow: "clip",
            overflowClipMargin: "border-box",
            borderLeftWidth: "80px",
            transform: mirror,
          },
          rows({ x: 160, y: 0, w: 42, h: 32 }, { x: 230, y: 0, w: 42, h: 32 })
        ),
        { x: 160, y: 0, w: 42, h: 32 },
      ],
      [
        "two that cancel",
        wrap(
          { style: { transform: mirror } },
          clipper({ ...hidden, transform: mirror }, upright())
        ),
        { x: 178, y: 0, w: 42, h: 32 },
      ],
      [
        "one a top-layer box escapes",
        wrap(
          { style: { transform: mirror } },
          wrap(
            { topLayer: ":popover-open", style: { position: "fixed" } },
            clipper(hidden, upright())
          )
        ),
        { x: 178, y: 0, w: 42, h: 32 },
      ],
      [
        "an inline box's, which Chromium ignores",
        wrap({ style: { display: "inline", transform: mirror } }, clipper(hidden, upright())),
        { x: 178, y: 0, w: 42, h: 32 },
      ],
      [
        "a display:contents box's, which has no box to move",
        wrap({ style: { display: "contents", transform: mirror } }, clipper(hidden, upright())),
        { x: 178, y: 0, w: 42, h: 32 },
      ],
      // A quarter turn clips layout x along the viewport's y. The rotate property's cosine
      // is not quite 0, which must not unbound y.
      [
        "a quarter turn",
        clipper(
          { overflowX: "clip", overflowY: "visible", rotate: "90deg" },
          rows({ x: 0, y: 178, w: 32, h: 42 }, { x: 0, y: 20, w: 32, h: 42 }),
          { x: 0, y: 0, w: 40, h: 220 }
        ),
        { x: 0, y: 178, w: 32, h: 42 },
      ],
    ];
    for (const [name, page, shown] of cases) {
      const { tree } = run([page]);
      expect(pxFrame(tree, "shown"), name).toEqual(shown);
      const under = pxFrame(tree, "under");
      expect(under.w * under.h, name).toBe(0);
    }
  });

  it.each(["x", "y"])("clips only the rotated %s axis", (axis) => {
    // Map layout coordinates through a rotation with cos = 0.8 and sin = 0.6.
    const bounds = (x: number, y: number, w: number, h: number) => ({
      x: 300 + 0.8 * x - 0.6 * (y + h),
      y: 100 + 0.6 * x + 0.8 * y,
      w: 0.8 * w + 0.6 * h,
      h: 0.6 * w + 0.8 * h,
    });
    const button = (id: string, x: number, y: number) =>
      el({
        tag: "button",
        attrs: { id },
        rect: bounds(x, y, 20, 20),
        offset: { width: 20, height: 20 },
      });
    const xClip = axis === "x";
    const { tree } = run([
      el({
        style: {
          transform: "matrix(0.8, 0.6, -0.6, 0.8, 0, 0)",
          overflowX: xClip ? "clip" : "visible",
          overflowY: xClip ? "visible" : "clip",
        },
        rect: bounds(0, 0, 100, 100),
        offset: { width: 100, height: 100 },
        client: { left: 0, top: 0, width: 100, height: 100 },
        children: [
          button("outside", xClip ? 102 : 20, xClip ? 20 : 102),
          button("touching", xClip ? 100 : 20, xClip ? 20 : 100),
          button("partial", xClip ? 90 : 20, xClip ? 20 : 90),
          button("visible", xClip ? 20 : 120, xClip ? 120 : 20),
        ],
      }),
    ]);
    const outside = pxFrame(tree, "outside");
    expect(outside.w * outside.h).toBe(0);
    const touching = pxFrame(tree, "touching");
    expect(touching.w * touching.h).toBe(0);
    expect(pxFrame(tree, "partial")).toEqual(
      xClip ? bounds(90, 20, 10, 20) : bounds(20, 90, 20, 10)
    );
    expect(pxFrame(tree, "visible")).toEqual(
      xClip ? bounds(20, 120, 20, 20) : bounds(120, 20, 20, 20)
    );
  });

  it("reports a scroll container's content window as its clipFrame", () => {
    const { tree } = run([scroller([], { scrollSize: { width: 285, height: 400 } })]);
    const sc = findById(tree, "sc")!;
    expect(sc.scrollable).toBe(true);
    const f = sc.clipFrame as { x: number; y: number; width: number; height: number };
    expect([f.x, f.y, f.width, f.height].map((v) => Math.round(v * 1e6) / 1e3)).toEqual([
      1, 1, 285, 98,
    ]);
  });

  it("clips to an outer <svg>'s content box", () => {
    const { tree } = run([
      el({
        outerSvg: true,
        tag: "svg",
        rect: { x: 0, y: 0, w: 150, h: 90 },
        style: {
          display: "inline",
          overflow: "hidden",
          width: "100px",
          height: "40px",
          paddingLeft: "20px",
          paddingTop: "20px",
          paddingRight: "20px",
          paddingBottom: "20px",
          borderLeftWidth: "5px",
          borderTopWidth: "5px",
          borderRightWidth: "5px",
          borderBottomWidth: "5px",
        },
        children: [
          row("drawn", { x: 30, y: 30, w: 10, h: 10 }),
          row("padding", { x: 130, y: 30, w: 10, h: 10 }),
        ],
      }),
    ]);
    expect(pxFrame(tree, "drawn")).toEqual({ x: 30, y: 30, w: 10, h: 10 });
    expect(pxFrame(tree, "padding").w).toBe(0);
  });

  it("scales an outer <svg>'s content-box inset by its transform", () => {
    // Laid out 100x40 plus 25px of border and padding a side, rendered at 2x.
    const { tree } = run([
      el({
        outerSvg: true,
        tag: "svg",
        rect: { x: 0, y: 0, w: 300, h: 180 },
        style: {
          overflow: "hidden",
          width: "100px",
          height: "40px",
          paddingLeft: "20px",
          paddingTop: "20px",
          paddingRight: "20px",
          paddingBottom: "20px",
          borderLeftWidth: "5px",
          borderTopWidth: "5px",
          borderRightWidth: "5px",
          borderBottomWidth: "5px",
        },
        children: [row("edge", { x: 240, y: 60, w: 20, h: 10 })],
      }),
    ]);
    expect(pxFrame(tree, "edge")).toEqual({ x: 240, y: 60, w: 10, h: 10 });
  });

  it("scales an outer <svg>'s inset by its border-box size under box-sizing: border-box", () => {
    // Laid out 150x90 border box with 25px of border and padding a side, rendered at 2x.
    const { tree } = run([
      el({
        outerSvg: true,
        tag: "svg",
        rect: { x: 0, y: 0, w: 300, h: 180 },
        style: {
          overflow: "hidden",
          boxSizing: "border-box",
          width: "150px",
          height: "90px",
          paddingLeft: "20px",
          paddingTop: "20px",
          paddingRight: "20px",
          paddingBottom: "20px",
          borderLeftWidth: "5px",
          borderTopWidth: "5px",
          borderRightWidth: "5px",
          borderBottomWidth: "5px",
        },
        children: [row("edge", { x: 240, y: 60, w: 20, h: 10 })],
      }),
    ]);
    expect(pxFrame(tree, "edge")).toEqual({ x: 240, y: 60, w: 10, h: 10 });
  });

  it("measures an outer <svg>'s clip margin from its content box", () => {
    const { tree } = run([
      el({
        outerSvg: true,
        tag: "svg",
        rect: { x: 0, y: 0, w: 150, h: 90 },
        style: {
          overflow: "clip",
          overflowClipMargin: "content-box",
          width: "100px",
          height: "40px",
          paddingLeft: "20px",
          paddingTop: "20px",
          paddingRight: "20px",
          paddingBottom: "20px",
          borderLeftWidth: "5px",
          borderTopWidth: "5px",
          borderRightWidth: "5px",
          borderBottomWidth: "5px",
        },
        children: [row("edge", { x: 120, y: 30, w: 10, h: 10 })],
      }),
    ]);
    expect(pxFrame(tree, "edge")).toEqual({ x: 120, y: 30, w: 5, h: 10 });
  });

  it("clips to a <foreignObject>'s rect", () => {
    // SVG tag names keep their case.
    const fo = el({
      svg: true,
      tag: "foreignObject",
      rect: { x: 0, y: 0, w: 300, h: 100 },
      style: { display: "inline", overflow: "hidden" },
      children: [
        row("in", { x: 10, y: 10, w: 100, h: 20 }),
        row("out", { x: 10, y: 150, w: 100, h: 20 }),
        row("fixed", { x: 10, y: 200, w: 100, h: 20 }, { position: "fixed" }),
        row("abs", { x: 10, y: 260, w: 100, h: 20 }, { position: "absolute" }),
      ],
    });
    (fo as Record<string, unknown>).tagName = "foreignObject";
    const { tree } = run([fo]);
    expect(pxFrame(tree, "in")).toEqual({ x: 10, y: 10, w: 100, h: 20 });
    // It is the containing block of its positioned content too.
    for (const id of ["out", "fixed", "abs"]) expect(pxFrame(tree, id).h, id).toBe(0);
  });

  it("clips to a nested <svg>'s viewport, not its rect (the content's bbox)", () => {
    const { tree } = run([
      el({
        svg: true,
        tag: "svg",
        rect: { x: 0, y: 0, w: 300, h: 200 },
        style: { display: "inline", overflow: "hidden" },
        children: [
          el({
            tag: "svg",
            // The parent's screen CTM maps (x, y) to (2x + 0.5y + 5, 0.5x + y + 5), so the
            // viewport's corners span x 30..130, y 20..80.
            nestedSvg: {
              viewport: { x: 10, y: 10, w: 40, h: 40 },
              ctm: [2, 0.5, 0.5, 1, 5, 5],
            },
            rect: { x: 30, y: 20, w: 130, h: 80 },
            style: { display: "inline", overflow: "hidden" },
            children: [
              row("svin", { x: 30, y: 20, w: 20, h: 20 }),
              row("svedge", { x: 120, y: 70, w: 20, h: 20 }),
              row("svout", { x: 140, y: 20, w: 20, h: 20 }),
            ],
          }),
        ],
      }),
    ]);
    expect(pxFrame(tree, "svin")).toEqual({ x: 30, y: 20, w: 20, h: 20 });
    expect(pxFrame(tree, "svedge")).toEqual({ x: 120, y: 70, w: 10, h: 10 });
    expect(pxFrame(tree, "svout").w).toBe(0);
  });

  it("maps a non-square nested <svg> viewport by its own width and height", () => {
    const { tree } = run([
      el({
        svg: true,
        tag: "svg",
        rect: { x: 0, y: 0, w: 300, h: 200 },
        style: { display: "inline", overflow: "hidden" },
        children: [
          el({
            tag: "svg",
            nestedSvg: { viewport: { x: 0, y: 0, w: 100, h: 20 }, ctm: [1, 0, 0, 1, 0, 0] },
            rect: { x: 0, y: 0, w: 100, h: 20 },
            style: { display: "inline", overflow: "hidden" },
            children: [row("wide", { x: 50, y: 5, w: 20, h: 10 })],
          }),
        ],
      }),
    ]);
    expect(pxFrame(tree, "wide")).toEqual({ x: 50, y: 5, w: 20, h: 10 });
  });

  it("moves a nested <svg>'s viewport by its own transform about its origin", () => {
    const nested = (style: Record<string, string>, r: Rect) =>
      run([
        el({
          svg: true,
          tag: "svg",
          rect: { x: 0, y: 0, w: 400, h: 400 },
          style: { display: "inline", overflow: "hidden" },
          children: [
            el({
              tag: "svg",
              nestedSvg: { viewport: { x: 100, y: 100, w: 100, h: 60 }, ctm: [1, 0, 0, 1, 0, 0] },
              rect: r,
              style: { display: "inline", overflow: "hidden", ...style },
              children: [row("moved", r)],
            }),
          ],
        }),
      ]).tree;
    // translate(150, 50): the viewport spans x 250..350, y 150..210.
    const shifted = { x: 260, y: 160, w: 80, h: 40 };
    expect(pxFrame(nested({ transform: "matrix(1, 0, 0, 1, 150, 50)" }, shifted), "moved")).toEqual(
      shifted
    );
    // scale(2) about the viewport's centre: it spans x 50..250, y 70..190.
    const grown = { x: 60, y: 80, w: 20, h: 10 };
    expect(
      pxFrame(
        nested({ transform: "matrix(2, 0, 0, 2, 0, 0)", transformOrigin: "150px 130px" }, grown),
        "moved"
      )
    ).toEqual(grown);
    // A 3D transform computes to matrix3d: translate3d(150px, 50px, 1px), then
    // translateZ(1px) scale(2).
    const translated3d = "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 150, 50, 1, 1)";
    expect(pxFrame(nested({ transform: translated3d }, shifted), "moved")).toEqual(shifted);
    const scaled3d = "matrix3d(2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1)";
    expect(
      pxFrame(nested({ transform: scaled3d, transformOrigin: "150px 130px" }, grown), "moved")
    ).toEqual(grown);
    // The individual properties, which the computed transform leaves out.
    expect(pxFrame(nested({ translate: "150px 50px" }, shifted), "moved")).toEqual(shifted);
    expect(pxFrame(nested({ scale: "2", transformOrigin: "150px 130px" }, grown), "moved")).toEqual(
      grown
    );
    // rotate(90deg) about the viewport's centre: it spans x 120..180, y 80..180.
    const turned = { x: 125, y: 85, w: 50, h: 90 };
    expect(
      pxFrame(nested({ rotate: "90deg", transformOrigin: "150px 130px" }, turned), "moved")
    ).toEqual(turned);
    // rotate(90deg) about its top-left corner turns it clockwise: x 40..100, y 100..200.
    const swung = { x: 45, y: 105, w: 50, h: 90 };
    expect(
      pxFrame(nested({ rotate: "90deg", transformOrigin: "100px 100px" }, swung), "moved")
    ).toEqual(swung);
  });

  it("clips everything under an HTML clipper whose padding box is empty", () => {
    const { tree } = run([
      scroller([row("squeezed", { x: 0, y: 10, w: 100, h: 20 })], {
        rect: { x: 0, y: 0, w: 2, h: 100 },
        client: { left: 1, top: 1, width: 0, height: 98 },
        offset: { width: 2, height: 100 },
        style: { overflow: "hidden" },
      }),
    ]);
    expect(pxFrame(tree, "squeezed").w).toBe(0);
  });

  it("frames a box-less wrapper by its visible children only", () => {
    const { tree } = run([
      scroller([
        el({
          attrs: { role: "button", id: "wrap" },
          style: { display: "contents" },
          rect: ZERO,
          children: [
            row("shown", { x: 1, y: 10, w: 100, h: 20 }),
            row("gone", { x: 1, y: 300, w: 100, h: 20 }),
            row("beside", { x: 400, y: 10, w: 100, h: 20 }),
          ],
        }),
      ]),
    ]);
    expect(pxFrame(tree, "wrap")).toEqual({ x: 1, y: 10, w: 100, h: 20 });
  });

  it("clips a box-less element's own text", () => {
    const { tree } = run([
      scroller([
        el({
          attrs: { id: "contents-text" },
          style: { display: "contents" },
          text: "far text",
          rect: ZERO,
          content: { x: 1, y: 150, w: 60, h: 15 },
        }),
      ]),
    ]);
    expect(pxFrame(tree, "contents-text").h).toBe(0);
  });

  it("frames nothing inside content-visibility: hidden, which paints none of it", () => {
    const panel = (contentVisibility: string) =>
      el({
        rect: { x: 0, y: 0, w: 300, h: 100 },
        client: { left: 0, top: 0, width: 300, height: 100 },
        offset: { width: 300, height: 100 },
        style: { contentVisibility },
        children: [
          row("in", { x: 1, y: 1, w: 100, h: 20 }),
          row("fixed", { x: 10, y: 500, w: 80, h: 20 }, { position: "fixed" }),
        ],
      });
    const hidden = run([panel("hidden")]).tree;
    expect(pxFrame(hidden, "in").h).toBe(0);
    expect(pxFrame(hidden, "fixed").h).toBe(0);
    expect(pxFrame(run([panel("auto")]).tree, "in")).toEqual({ x: 1, y: 1, w: 100, h: 20 });
    // Nor its own text.
    const own = el({
      attrs: { id: "own" },
      text: "skipped",
      style: { contentVisibility: "hidden" },
    });
    expect(findById(run([own]).tree, "own")!.value).toBeUndefined();
    // It skips nothing on an inline box, nor on display: contents, which has no box.
    const unskipped = run([
      el({
        tag: "span",
        rect: { x: 0, y: 0, w: 300, h: 20 },
        style: { display: "inline", contentVisibility: "hidden" },
        children: [row("in-inline", { x: 1, y: 1, w: 100, h: 20 })],
      }),
      el({
        attrs: { id: "contents" },
        text: "kept",
        rect: ZERO,
        content: { x: 1, y: 40, w: 60, h: 15 },
        style: { display: "contents", contentVisibility: "hidden" },
        children: [row("in-contents", { x: 1, y: 60, w: 100, h: 20 })],
      }),
    ]).tree;
    expect(pxFrame(unskipped, "in-inline")).toEqual({ x: 1, y: 1, w: 100, h: 20 });
    expect(pxFrame(unskipped, "in-contents")).toEqual({ x: 1, y: 60, w: 100, h: 20 });
    expect(findById(unskipped, "contents")!.value).toBe("kept");
  });

  it("frames nothing in a closed <details> but its first <summary> child", () => {
    const details = (attrs: Record<string, string>, pseudo?: Record<string, string>) => {
      const node = el({
        tag: "details",
        attrs: { id: "details", ...attrs },
        text: "Direct answer",
        rect: { x: 0, y: 0, w: 300, h: 20 },
        children: [
          row("before", { x: 0, y: 20, w: 100, h: 20 }, { display: "inline" }),
          el({ tag: "summary", attrs: { id: "summary" }, rect: { x: 0, y: 0, w: 300, h: 20 } }),
          el({ tag: "summary", attrs: { id: "second" }, rect: { x: 0, y: 40, w: 300, h: 20 } }),
          row("answer", { x: 0, y: 60, w: 100, h: 20 }),
          row("fixed", { x: 0, y: 500, w: 100, h: 20 }, { position: "fixed" }),
          row("abs", { x: 0, y: 600, w: 100, h: 20 }, { position: "absolute" }),
          el({
            rect: ZERO,
            style: { display: "contents" },
            children: [row("wrapped", { x: 0, y: 80, w: 100, h: 20 })],
          }),
          el({
            tag: "details",
            attrs: { open: "" },
            rect: { x: 0, y: 100, w: 300, h: 40 },
            children: [row("nested", { x: 0, y: 120, w: 100, h: 20 })],
          }),
        ],
      }) as MockElement & Record<string, unknown>;
      if (pseudo) node.__pseudo = { "::details-content": pseudo };
      return run([node]).tree;
    };
    const content = ["before", "second", "answer", "fixed", "abs", "wrapped", "nested"];
    const closed = details({});
    expect(pxFrame(closed, "summary")).toEqual({ x: 0, y: 0, w: 300, h: 20 });
    for (const id of content) expect(pxFrame(closed, id).h, id).toBe(0);
    expect(findById(closed, "details")!.value).toBeUndefined();
    const shown = [
      details({ open: "" }),
      details({}, { contentVisibility: "visible" }),
      details({}, { display: "contents", contentVisibility: "hidden" }),
    ];
    for (const tree of shown) {
      for (const id of content) expect(pxFrame(tree, id).h, id).toBe(20);
      expect(findById(tree, "details")!.value).toBe("Direct answer");
    }
  });

  it("frames nothing slotted into a closed <details> in a shadow tree", () => {
    const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
    const slotted = row("slotted", { x: 0, y: 20, w: 100, h: 20 });
    (slotted as Record<string, unknown>).assignedSlot = slot;
    const shadowDetails = el({
      tag: "details",
      rect: { x: 0, y: 0, w: 300, h: 20 },
      children: [el({ tag: "summary", rect: { x: 0, y: 0, w: 300, h: 20 } }), slot],
    });
    const { tree } = run([
      el({
        tag: "x-host",
        rect: { x: 0, y: 0, w: 300, h: 20 },
        children: [slotted],
        shadow: [shadowDetails],
      }),
    ]);
    expect(pxFrame(tree, "slotted").h).toBe(0);
  });

  it("keeps the content of a zero-area box whose overflow Chromium ignores", () => {
    // A scroll-locked body whose content is all fixed, and an inline link round an icon.
    const body = el({
      tag: "body",
      rect: { x: 0, y: 0, w: W, h: 0 },
      style: { overflow: "hidden" },
    });
    const locked = run([row("save", { x: 10, y: 10, w: 80, h: 20 }, { position: "fixed" })], body);
    expect(pxFrame(locked.tree, "save")).toEqual({ x: 10, y: 10, w: 80, h: 20 });
    for (const display of ["inline", "ruby", "ruby-text", "inline list-item"]) {
      const link = el({
        tag: "a",
        rect: { x: 0, y: 0, w: 0, h: 0 },
        style: { display, overflow: "hidden" },
        children: [row("icon", { x: 10, y: 10, w: 20, h: 20 }, { position: "absolute" })],
      });
      expect(pxFrame(run([link]).tree, "icon"), display).toEqual({ x: 10, y: 10, w: 20, h: 20 });
    }
    // A block that clips its overflow still hides its content.
    const block = el({
      rect: { x: 0, y: 0, w: 0, h: 0 },
      style: { overflow: "hidden" },
      children: [row("gone", { x: 10, y: 10, w: 20, h: 20 }, { position: "absolute" })],
    });
    expect(findById(run([block]).tree, "gone")).toBeNull();
  });

  it("ignores position on a box-less element: its text is in flow, it contains nothing", () => {
    const { tree } = run([
      el({
        style: { position: "relative" },
        rect: { x: 0, y: 0, w: 400, h: 400 },
        children: [
          scroller(
            [
              el({
                attrs: { id: "contents-text" },
                style: { display: "contents", position: "absolute" },
                text: "far text",
                rect: ZERO,
                content: { x: 1, y: 150, w: 60, h: 15 },
              }),
              el({
                style: { display: "contents", position: "relative" },
                rect: ZERO,
                children: [row("abs", { x: 10, y: 150, w: 80, h: 20 }, { position: "absolute" })],
              }),
            ],
            { style: { overflow: "hidden" } }
          ),
        ],
      }),
    ]);
    expect(pxFrame(tree, "contents-text").h).toBe(0);
    expect(pxFrame(tree, "abs")).toEqual({ x: 10, y: 150, w: 80, h: 20 });
  });
});

describe("DESCRIBE_DOM_SCRIPT wheel anchors", () => {
  it("hit-tests a document whose elementsFromPoint a named element shadows", () => {
    const list = () => [
      scroller([row("part", { x: 1, y: 81, w: 285, h: 40 })], {
        painted: { x: 0, y: 0, w: 300, h: 100 },
      }),
    ];
    const plain = findById(run(list()).tree, "part")!.clipAnchors;
    expect(plain).toHaveProperty("y");
    // Read once run() has built the document: an <img name="elementsFromPoint"> takes
    // the name, while Document.prototype keeps the method.
    const page = {
      get Document() {
        const doc = (globalThis as Record<string, unknown>).document as Record<string, unknown>;
        doc.elementsFromPoint = el({ tag: "img" });
        return function Document() {};
      },
    };
    const clobbered = run(list(), undefined, {}, "CSS1Compat", page).tree;
    expect(findById(clobbered, "part")!.clipAnchors).toEqual(plain);
  });

  it("anchors a cut only where the clips above its innermost cutter leave that cutter showing", () => {
    // An outer pane holds a 100px clipper over a list that cuts the button; the pane's
    // next child shows below the clipper, where a wheel scrolls only the pane.
    const nested = (overflow: string) =>
      el({
        rect: { x: 0, y: 0, w: 300, h: 400 },
        client: { left: 0, top: 0, width: 300, height: 400 },
        offset: { width: 300, height: 400 },
        scrollSize: { width: 300, height: 700 },
        style: { overflow: "auto" },
        painted: { x: 0, y: 0, w: 300, h: 400 },
        children: [
          el({
            rect: { x: 0, y: 0, w: 300, h: 100 },
            client: { left: 0, top: 0, width: 300, height: 100 },
            offset: { width: 300, height: 100 },
            scrollSize: { width: 300, height: 300 },
            style: { overflow },
            painted: { x: 0, y: 0, w: 300, h: 100 },
            children: [
              el({
                rect: { x: 0, y: 0, w: 300, h: 300 },
                client: { left: 0, top: 0, width: 300, height: 300 },
                offset: { width: 300, height: 300 },
                scrollSize: { width: 300, height: 520 },
                style: { overflow: "auto" },
                painted: { x: 0, y: 0, w: 300, h: 100 },
                children: [
                  el({
                    attrs: { id: "cut" },
                    rect: { x: 0, y: -20, w: 300, h: 500 },
                    painted: { x: 0, y: 0, w: 300, h: 100 },
                  }),
                ],
              }),
            ],
          }),
          el({ rect: { x: 0, y: 100, w: 300, h: 600 }, painted: { x: 0, y: 100, w: 300, h: 300 } }),
        ],
      });
    for (const overflow of ["auto", "hidden"]) {
      expect(findById(run([nested(overflow)]).tree, "cut")!.clipAnchors).toEqual({
        y: { x: 0.03, y: 0.01 },
      });
    }
  });

  it("follows a wheel's path through slots and out of shadow roots to the cutter", () => {
    const area = { x: 0, y: 0, w: 300, h: 100 };
    const list = (kids: MockElement[], opts: Opts = {}) =>
      el({
        rect: area,
        client: { left: 0, top: 0, width: 300, height: 100 },
        offset: { width: 300, height: 100 },
        scrollSize: { width: 300, height: 400 },
        style: { overflow: "auto" },
        children: kids,
        ...opts,
      });
    const tall = { x: 0, y: -20, w: 300, h: 200 };
    const anchorOf = (kids: MockElement[]) => findById(run(kids).tree, "cut")!.clipAnchors;
    const top = { y: { x: 0.03, y: 0.01 } };
    // A light child slotted into a shadow tree's scroller, painted over all of it.
    const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
    const slotted = el({ attrs: { id: "cut" }, rect: tall, painted: area });
    (slotted as Record<string, unknown>).assignedSlot = slot;
    const withSlot = el({
      tag: "x-feed",
      rect: area,
      painted: area,
      children: [slotted],
      shadow: [list([slot])],
    });
    expect(anchorOf([withSlot])).toEqual(top);
    // Shadow content of a row that a light scroller cuts.
    const row = el({
      tag: "x-row",
      attrs: { id: "cut" },
      rect: tall,
      painted: area,
      shadow: [el({ rect: tall, painted: area })],
    });
    expect(anchorOf([list([row], { painted: area })])).toEqual(top);
    // A host whose shadow tree paints nothing at the point: the host takes the wheel.
    const badge = el({
      tag: "x-badge",
      rect: { x: 0, y: 0, w: 300, h: 50 },
      painted: { x: 0, y: 0, w: 300, h: 50 },
      shadow: [el({ rect: { x: 0, y: 0, w: 10, h: 10 }, painted: { x: 0, y: 0, w: 10, h: 10 } })],
    });
    const cut = el({
      attrs: { id: "cut" },
      rect: { x: 0, y: 60, w: 300, h: 80 },
      painted: { x: 0, y: 60, w: 300, h: 40 },
    });
    expect(anchorOf([list([badge, cut], { painted: area })])).toEqual(top);
  });

  it("anchors a horizontal cut through a cross-axis scroller unless its overscroll-behavior-x keeps the wheel", () => {
    // A vertical list over the left of a horizontal strip that cuts the card.
    const anchorFor = (overscroll: Record<string, string>) =>
      findById(
        run([
          el({
            rect: { x: 0, y: 0, w: 200, h: 300 },
            client: { left: 0, top: 0, width: 200, height: 300 },
            offset: { width: 200, height: 300 },
            scrollSize: { width: 600, height: 300 },
            style: { overflow: "auto" },
            painted: { x: 0, y: 0, w: 200, h: 300 },
            children: [
              el({
                rect: { x: 0, y: 0, w: 180, h: 300 },
                client: { left: 0, top: 0, width: 180, height: 300 },
                offset: { width: 180, height: 300 },
                scrollSize: { width: 180, height: 900 },
                style: { overflow: "auto", ...overscroll },
                painted: { x: 0, y: 0, w: 180, h: 300 },
              }),
              el({
                attrs: { id: "cut" },
                rect: { x: 180, y: 0, w: 60, h: 300 },
                painted: { x: 180, y: 0, w: 20, h: 300 },
              }),
            ],
          }),
        ]).tree,
        "cut"
      )!.clipAnchors;
    expect(anchorFor({ overscrollBehaviorY: "contain" })).toEqual({ x: { x: 0.02, y: 0.03 } });
    expect(anchorFor({ overscrollBehaviorX: "contain" })).toEqual({ x: { x: 0.18, y: 0.03 } });
  });
});

describe("DESCRIBE_DOM_SCRIPT clips across shadow trees and ignored overflow", () => {
  it.each([
    { edge: "left", list: { x: 0.5, y: 1, w: 285.5, h: 98 } },
    { edge: "top", list: { x: 1, y: 0.5, w: 285, h: 98.5 } },
    { edge: "right", list: { x: 1, y: 1, w: 285.5, h: 98 } },
    { edge: "bottom", list: { x: 1, y: 1, w: 285, h: 98.5 } },
  ])(
    "keeps clipping a closed host's child the page hit-tests within a pixel past the $edge clip edge of a scroller outside its shadow tree",
    ({ list }) => {
      const { tree } = run([
        scroller([
          el({
            tag: "x-app",
            rect: { x: 1, y: 1, w: 285, h: 98 },
            shadow: [
              el({
                tag: "x-list",
                rect: list,
                children: [
                  el({
                    rect: list,
                    painted: list,
                    children: [row("hidden", { x: 1, y: 200, w: 285, h: 40 })],
                  }),
                ],
              }),
            ],
          }),
        ]),
      ]);
      expect(pxFrame(tree, "hidden").h).toBe(0);
    }
  );

  it("measures a closed host's child against clippers' borders only where their overflow applies", () => {
    // An inline span with overflow: hidden, which Chromium ignores, fills the padding box
    // of a 12px-bordered clipper; the row is hit-tested across the clipper's top border.
    const { tree } = run([
      el({
        rect: { x: 100, y: 100, w: 324, h: 124 },
        client: { left: 12, top: 12, width: 300, height: 100 },
        style: { contain: "paint" },
        children: [
          el({
            tag: "span",
            rect: { x: 112, y: 112, w: 300, h: 100 },
            style: { display: "inline", overflow: "hidden" },
            children: [
              el({
                tag: "app-row",
                rect: ZERO,
                style: { display: "contents" },
                children: [
                  el({
                    attrs: { id: "row" },
                    rect: { x: 120, y: 97, w: 40, h: 65 },
                    painted: { x: 120, y: 100, w: 40, h: 62 },
                  }),
                ],
              }),
            ],
          }),
        ],
      }),
    ]);
    expect(pxFrame(tree, "row")).toEqual({ x: 120, y: 112, w: 40, h: 50 });
  });

  it("gives a scrollable body, whose overflow scrolls the viewport, no clipFrame", () => {
    const body = el({
      tag: "body",
      attrs: { id: "page" },
      rect: { x: 0, y: 0, w: W, h: H },
      client: { left: 0, top: 0, width: W, height: H },
      offset: { width: W, height: H },
      scrollSize: { width: W, height: 3 * H },
      style: { overflow: "auto" },
    });
    const page = findById(run([row("a", BOX)], body).tree, "page")!;
    expect(page.scrollable).toBe(true);
    expect(page.clipFrame).toBeUndefined();
  });
});

// A cut of the walk (the node budget or MAX_DEPTH) leaves elements out. The
// e2e runner warns on a result the cut can change, so the walk reports both
// kinds and marks the elements it was inside when a cut came.
describe("DESCRIBE_DOM_SCRIPT cuts", () => {
  /** `depth` nested wrappers around `leaf`; with the html and body above, its depth is depth + 2. */
  function nested(depth: number, leaf: MockElement): MockElement {
    let node = leaf;
    for (let i = 0; i < depth; i++) node = el({ rect: BOX, children: [node] });
    return node;
  }
  type Cut = { tree: unknown; truncated: boolean; depthCut?: boolean };

  it("records a depth cut of an element the walk would emit, and walks its siblings on", () => {
    const { tree, truncated, depthCut } = run([
      el({ attrs: { id: "before" }, rect: BOX, children: [el({ text: "B1", rect: BOX })] }),
      el({
        attrs: { id: "deep" },
        rect: BOX,
        children: [nested(70, el({ text: "DEEP", rect: BOX })), el({ text: "SIBLING", rect: BOX })],
      }),
      el({ text: "AFTER", rect: BOX }),
    ]) as Cut;
    expect(truncated).toBe(false);
    expect(depthCut).toBe(true);
    expect(valuesOf(tree)).toEqual(expect.arrayContaining(["B1", "SIBLING", "AFTER"]));
    expect(valuesOf(tree)).not.toContain("DEEP");
    // The ancestors of the cut point, not a container walked whole. Not past
    // #deep either: the flow flatten keeps the text of an element with an id
    // off its ancestors, so the cut shortened no text of theirs.
    expect(findById(tree, "deep")!.cutInside).toBe(true);
    expect((tree as Record<string, unknown>).cutInside).toBeUndefined();
    expect(findById(tree, "before")!.cutInside).toBeUndefined();
  });

  it("marks a container whose own text the cut shortened, not one whose cut is in a child with an id", () => {
    const { tree } = run([
      el({
        attrs: { id: "A" },
        rect: BOX,
        children: [
          el({ text: "Hello", rect: BOX }),
          el({
            attrs: { id: "B" },
            rect: BOX,
            children: [nested(70, el({ text: "X", rect: BOX }))],
          }),
        ],
      }),
      el({
        attrs: { id: "C" },
        rect: BOX,
        children: [
          el({ text: "Hello", rect: BOX }),
          // A wrapper with no id: its text is C's text.
          el({
            rect: BOX,
            children: [nested(70, el({ text: "X", rect: BOX })), el({ text: "Y", rect: BOX })],
          }),
        ],
      }),
    ]) as Cut;
    expect(findById(tree, "B")!.cutInside).toBe(true);
    expect(findById(tree, "A")!.cutInside).toBeUndefined();
    expect(findById(tree, "C")!.cutInside).toBe(true);
  });

  it.each([
    ["hidden", el({ text: "DEEP", rect: BOX, style: { display: "none" } })],
    ["empty", el({ rect: BOX })],
  ])("records no depth cut for a %s element past the limit", (_, leaf) => {
    // The leaf is at depth 61, the first past MAX_DEPTH (60).
    const { tree, depthCut } = run([
      el({ attrs: { id: "deep" }, rect: BOX, children: [nested(58, leaf)] }),
    ]) as Cut;
    expect(depthCut).toBe(false);
    expect(findById(tree, "deep")!.cutInside).toBeUndefined();
  });

  it("records a depth cut for a shown element right past the limit", () => {
    const { tree, depthCut } = run([
      el({
        attrs: { id: "deep" },
        rect: BOX,
        children: [nested(58, el({ text: "DEEP", rect: BOX }))],
      }),
    ]) as Cut;
    expect(depthCut).toBe(true);
    expect(findById(tree, "deep")!.cutInside).toBe(true);
  });

  it("marks the containers the node budget cut inside", () => {
    // MAX_NODES is 5000.
    const rows = Array.from({ length: 5100 }, (_, i) => el({ text: "R" + i, rect: BOX }));
    const { tree, truncated, depthCut } = run([
      el({ attrs: { id: "before" }, rect: BOX, children: [el({ text: "B1", rect: BOX })] }),
      el({ attrs: { id: "list" }, rect: BOX, children: rows }),
    ]) as Cut;
    expect(truncated).toBe(true);
    expect(depthCut).toBe(false);
    expect(findById(tree, "list")!.cutInside).toBe(true);
    expect(findById(tree, "before")!.cutInside).toBeUndefined();
  });

  it("marks a container that lost a later child to the node budget, past a child with an id", () => {
    // MAX_NODES is 5000: the budget runs out inside #list, and #after is never walked.
    const rows = Array.from({ length: 5100 }, (_, i) => el({ text: "R" + i, rect: BOX }));
    const { tree, truncated } = run([
      el({
        attrs: { id: "outer" },
        rect: BOX,
        children: [
          el({ attrs: { id: "list" }, rect: BOX, children: rows }),
          el({ text: "AFTER", rect: BOX }),
        ],
      }),
    ]) as Cut;
    expect(truncated).toBe(true);
    expect(valuesOf(tree)).not.toContain("AFTER");
    expect(findById(tree, "list")!.cutInside).toBe(true);
    expect(findById(tree, "outer")!.cutInside).toBe(true);
  });
});

describe("describeChromium cut flags", () => {
  const api = (payload: Record<string, unknown>) =>
    ({
      refreshViewport: async () => ({ width: W, height: H }),
      cdp: { send: async () => ({ result: { value: JSON.stringify(payload) } }) },
    }) as unknown as Parameters<typeof describeChromium>[0];
  const tree = { role: "html", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] };

  it("sets truncated with no hint on a depth cut", async () => {
    const data = await describeChromium(api({ tree, truncated: false, depthCut: true }));
    expect(data.truncated).toBe(true);
    expect(data.hint).toBeUndefined();
  });

  it("sets truncated and the node budget hint on a node cut", async () => {
    const data = await describeChromium(api({ tree, truncated: true, depthCut: false }));
    expect(data.truncated).toBe(true);
    expect(data.hint).toMatch(/node budget/);
  });

  it("sets no truncated on a whole walk", async () => {
    const data = await describeChromium(api({ tree, truncated: false, depthCut: false }));
    expect("truncated" in data).toBe(false);
  });

  it("gives the window hint and no truncated when only elements outside the window are cut", async () => {
    const data = await describeChromium(api({ tree, cutOutsideWindow: true }));
    expect("truncated" in data).toBe(false);
    expect(data.hint).toMatch(/all elements in the window, but not all elements outside/);
  });

  it("gives no window hint when a depth cut can leave out elements in the window too", async () => {
    const data = await describeChromium(api({ tree, depthCut: true, cutOutsideWindow: true }));
    expect(data.truncated).toBe(true);
    expect(data.hint).toBeUndefined();
  });

  it("keeps the node budget hint when elements in the window are cut too", async () => {
    const data = await describeChromium(api({ tree, truncated: true, cutOutsideWindow: true }));
    expect(data.truncated).toBe(true);
    expect(data.hint).toMatch(/node budget/);
  });
});

describe("evaluateDescribeDom compiles the walker once per page", () => {
  const tree = { role: "html", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] };
  const value = { result: { value: JSON.stringify({ tree }) } };
  const protocolError = (message: string) =>
    new FailureError(message, {
      error_code: FAILURE_CODES.DEBUGGER_CDP_PROTOCOL_ERROR,
      failure_stage: "debugger_cdp_protocol",
      failure_area: "tool_server",
      error_kind: "unknown",
    });

  // A page that keeps each compiled function. The compile step evaluates the real
  // expression (it only defines functions) and keeps a stand-in that answers the walk
  // with `value`, under the same token; a call applies the real call declaration.
  // `reuseIds` gives each live id to another object, as a new CDP session does; `fail`
  // answers the next call with an error.
  function page(opts: { noObject?: boolean } = {}) {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const objects = new Map<string, unknown>();
    let made = 0;
    let token = "";
    let fail: Error | null = null;
    const cdp = {
      send: async (method: string, params: Record<string, unknown>) => {
        sent.push({ method, params });
        if (method === "Runtime.evaluate" && !params.returnByValue) {
          if (opts.noObject) return { result: { type: "undefined" } };
          const fn = (0, eval)(params.expression as string) as { argentDescribe: string };
          token = fn.argentDescribe;
          const objectId = `fn-${++made}`;
          objects.set(
            objectId,
            Object.assign(() => value.result.value, { argentDescribe: fn.argentDescribe })
          );
          return { result: { type: "function", objectId } };
        }
        if (method === "Runtime.callFunctionOn") {
          if (fail) {
            const err = fail;
            fail = null;
            throw err;
          }
          const target = objects.get(params.objectId as string);
          if (target === undefined) throw protocolError("Could not find object with given id");
          const declaration = (0, eval)(`(${params.functionDeclaration as string})`) as (
            ...args: unknown[]
          ) => unknown;
          const args = (params.arguments as { value: unknown }[]).map((a) => a.value);
          // A throw in the call comes back as exceptionDetails, as from CDP.
          try {
            return { result: { value: declaration.apply(target, args) } };
          } catch {
            return { result: { type: "object" }, exceptionDetails: { text: "Uncaught" } };
          }
        }
        return value;
      },
    };
    return {
      cdp,
      sent,
      methods: () => sent.map((s) => s.method),
      navigate: () => objects.clear(),
      reuseIds: (other: unknown) => {
        for (const id of objects.keys()) objects.set(id, other);
      },
      failNext: (err: Error) => (fail = err),
      lastToken: () => token,
    };
  }

  it("evaluates the function on the first read and only calls it after", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    await evaluateDescribeDom(p.cdp);
    expect(p.methods()).toEqual([
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.callFunctionOn",
    ]);
    expect(p.sent[1]!.params.objectId).toBe("fn-1");
    expect(p.sent[2]!.params.objectId).toBe("fn-1");
  });

  it("keeps one function for each set of limits", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    await evaluateDescribeDom(p.cdp, { maxDepth: 96, maxNodes: 12_000 });
    await evaluateDescribeDom(p.cdp);
    await evaluateDescribeDom(p.cdp, { maxDepth: 96, maxNodes: 12_000 });
    const calls = p.sent.filter((s) => s.method === "Runtime.callFunctionOn");
    expect(calls.map((c) => c.params.objectId)).toEqual(["fn-1", "fn-2", "fn-1", "fn-2"]);
    expect(p.methods().filter((m) => m === "Runtime.evaluate")).toHaveLength(2);
  });

  it("compiles again once when the page lost the function", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    p.navigate();
    const data = await evaluateDescribeDom(p.cdp);
    expect(data.tree).toEqual(tree);
    expect(p.methods()).toEqual([
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.callFunctionOn",
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
    ]);
    expect(p.sent[4]!.params.objectId).toBe("fn-2");
  });

  it("compiles again when a new session gives the id to another object", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    p.reuseIds({ n: 1 });
    const data = await evaluateDescribeDom(p.cdp);
    expect(data.tree).toEqual(tree);
    expect(p.methods()).toEqual([
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.callFunctionOn",
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
    ]);
    // The next read calls the new function only.
    await evaluateDescribeDom(p.cdp);
    expect(p.sent.at(-1)!.params.objectId).toBe("fn-2");
  });

  it("never calls a page function that took the id", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    let calls = 0;
    p.reuseIds(() => {
      calls++;
      return "page";
    });
    const data = await evaluateDescribeDom(p.cdp);
    expect(data.tree).toEqual(tree);
    expect(calls).toBe(0);
  });

  it("compiles again when the id names a page object whose check throws", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    // A revoked Proxy of a function: typeof "function", and any property read throws.
    const revocable = Proxy.revocable(function () {}, {});
    revocable.revoke();
    p.reuseIds(revocable.proxy);
    const data = await evaluateDescribeDom(p.cdp);
    expect(data.tree).toEqual(tree);
    expect(p.methods().slice(2)).toEqual([
      "Runtime.callFunctionOn",
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
    ]);
  });

  it("fails a read whose walk throws, with no second compile", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    p.reuseIds(
      Object.assign(
        () => {
          throw new Error("walk threw");
        },
        { argentDescribe: p.lastToken() }
      )
    );
    await expect(evaluateDescribeDom(p.cdp)).rejects.toThrow(/Chromium describe failed: Uncaught/);
    expect(p.methods()).toEqual([
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.callFunctionOn",
    ]);
  });

  it("compiles again after a lost context too", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    p.failNext(protocolError("Cannot find context with specified id"));
    await evaluateDescribeDom(p.cdp);
    expect(p.methods().slice(2)).toEqual([
      "Runtime.callFunctionOn",
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
    ]);
  });

  it("fails the read on a timeout, with no second walk", async () => {
    const p = page();
    await evaluateDescribeDom(p.cdp);
    const timeout = new FailureError("CDP request Runtime.callFunctionOn timed out", {
      error_code: FAILURE_CODES.DEBUGGER_CDP_REQUEST_TIMEOUT,
      failure_stage: "debugger_cdp_send",
      failure_area: "tool_server",
      error_kind: "timeout",
    });
    p.failNext(timeout);
    await expect(evaluateDescribeDom(p.cdp)).rejects.toBe(timeout);
    expect(p.methods()).toEqual([
      "Runtime.evaluate",
      "Runtime.callFunctionOn",
      "Runtime.callFunctionOn",
    ]);
    // The function is still there: the next read calls it.
    await evaluateDescribeDom(p.cdp);
    expect(p.methods()).toHaveLength(4);
    expect(p.sent[3]!.params.objectId).toBe("fn-1");
  });

  it("sends the walker as one expression when the page gives no function", async () => {
    const p = page({ noObject: true });
    const data = await evaluateDescribeDom(p.cdp);
    expect(data.tree).toEqual(tree);
    expect(p.methods()).toEqual(["Runtime.evaluate", "Runtime.evaluate"]);
    expect(p.sent[1]!.params).toMatchObject({ returnByValue: true });
    expect(p.sent[1]!.params.expression).toBe(DESCRIBE_DOM_SCRIPT);
  });
});

describe("DESCRIBE_DOM_SCRIPT window-first selection", () => {
  type Out = { tree: unknown; truncated: boolean; cutOutsideWindow?: boolean };
  const rows = (prefix: string, n: number, y0: number) =>
    Array.from({ length: n }, (_, i) =>
      row(`${prefix}${i}`, { x: 0, y: y0 + i * 20, w: 200, h: 20 })
    );
  const budget = (maxNodes: number) => ({ maxDepth: 60, maxNodes });
  const ids = (out: Out) => identifiersOf(out.tree);
  // A page global that replaces Map turns the selection off: the walk in page order.
  const inPageOrder = { Map: class {} };

  it("keeps every row in the window and fills the rest with the rows nearest to it", () => {
    // 40 rows above the window, 5 in it, 40 below; 20 units (html and body take 2).
    const page = () => [...rows("a", 40, -820), ...rows("in", 5, 0), ...rows("b", 40, 1020)];
    const out = withLimits(budget(20), () => run(page())) as Out;
    expect(out.truncated).toBe(false);
    expect(out.cutOutsideWindow).toBe(true);
    const kept = ids(out);
    expect(kept).toHaveLength(18);
    for (let i = 0; i < 5; i++) expect(kept).toContain(`in${i}`);
    for (const near of ["a39", "a33", "b0", "b5"]) expect(kept).toContain(near);
    for (const far of ["a0", "a32", "b7", "b39"]) expect(kept).not.toContain(far);
    // Page order.
    const order = (id: string) =>
      (id[0] === "a" ? 0 : id[0] === "i" ? 1 : 2) * 100 + Number(id.replace(/\D/g, ""));
    expect(kept).toEqual([...kept].sort((x, y) => order(x) - order(y)));
    // In page order the budget goes to the rows above the window.
    const before = withLimits(budget(20), () =>
      run(page(), undefined, {}, "CSS1Compat", inPageOrder)
    ) as Out;
    expect(before.truncated).toBe(true);
    expect(ids(before).some((id) => id.startsWith("in"))).toBe(false);
  });

  it("sets truncated, cutting in page order, when the window alone is over the budget", () => {
    const out = withLimits(budget(20), () =>
      run([...rows("a", 5, -120), ...rows("in", 30, 0)])
    ) as Out;
    expect(out.truncated).toBe(true);
    expect(ids(out)).toEqual(Array.from({ length: 18 }, (_, i) => `in${i}`));
  });

  it("keeps the whole window up to maxNodes and stops the fill outside it at fillNodes", () => {
    const page = () => [...rows("in", 25, 0), ...rows("b", 20, 1020)];
    const out = withLimits({ maxDepth: 96, maxNodes: 30, fillNodes: 10 }, () => run(page())) as Out;
    expect(out.truncated).toBe(false);
    expect(out.cutOutsideWindow).toBe(true);
    expect(ids(out)).toEqual(Array.from({ length: 25 }, (_, i) => `in${i}`));
  });

  it("keeps a fixed element whose parent is far from the window when a hit test finds it", () => {
    const pinned = (painted: boolean) => {
      // Under the hit-test point at (300, 300).
      const rect = { x: 250, y: 250, w: 200, h: 100 };
      return el({
        attrs: { id: "pinned", onclick: "" },
        text: "pinned",
        rect,
        painted: painted ? rect : undefined,
        style: { position: "fixed" },
      });
    };
    const page = (painted: boolean) => [
      el({
        attrs: { id: "far" },
        rect: { x: 0, y: -5000, w: 200, h: 20 },
        children: [pinned(painted)],
      }),
      ...rows("b", 40, 1020),
    ];
    const out = withLimits(budget(20), () => run(page(true))) as Out;
    expect(ids(out)).toContain("pinned");
    expect(pxFrame(out.tree, "pinned")).toEqual({ x: 250, y: 250, w: 200, h: 100 });
    expect(out.truncated).toBe(false);
    // With no hit on it, its far parent gets no budget.
    expect(ids(withLimits(budget(20), () => run(page(false))) as Out)).not.toContain("pinned");
  });

  it("keeps a floating button 16 px from a corner whose parent is far from the window", () => {
    // A 56 px action button in a page footer, 16 px from the bottom right corner, where
    // no point of the grid, the edges or the corners at 12 px lands.
    const rect = { x: W - 72, y: H - 72, w: 56, h: 56 };
    const fab = el({
      attrs: { id: "fab", onclick: "" },
      text: "Top",
      rect,
      painted: rect,
      style: { position: "fixed" },
    });
    const footer = el({ rect: { x: 0, y: 5000, w: 200, h: 200 }, children: [fab] });
    const out = withLimits(budget(20), () => run([...rows("b", 40, 1020), footer])) as Out;
    expect(ids(out)).toContain("fab");
    expect(out.truncated).toBe(false);
  });

  it("keeps a slotted light child in the window under a far shadow host", () => {
    const page = (painted: boolean) => {
      const rect = { x: 0, y: 300, w: 200, h: 40 };
      const light = el({
        attrs: { id: "slotted", onclick: "" },
        text: "slotted",
        rect,
        painted: painted ? rect : undefined,
      });
      const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
      (light as Record<string, unknown>).assignedSlot = slot;
      const wrapper = el({ rect: { x: 0, y: -5000, w: 200, h: 20 }, children: [slot] });
      (slot as Record<string, unknown>).parentNode = wrapper;
      const host = el({
        tag: "x-host",
        rect: { x: 0, y: -5000, w: 200, h: 20 },
        children: [light],
        shadow: [wrapper],
      });
      return [host, ...rows("b", 40, 1020)];
    };
    const out = withLimits(budget(20), () => run(page(true))) as Out;
    expect(ids(out)).toContain("slotted");
    expect(out.truncated).toBe(false);
    expect(ids(withLimits(budget(20), () => run(page(false))) as Out)).not.toContain("slotted");
  });

  it("keeps the rows of a box above the window whose overflow reaches into it", () => {
    // A body-like box one window tall, scrolled 3000px up, whose content overflows it.
    const page = el({
      attrs: { id: "page" },
      rect: { x: 0, y: -3000, w: W, h: H },
      scrollSize: { width: W, height: 5000 },
      children: rows("in", 5, 0),
    });
    const out = withLimits(budget(20), () => run([page, ...rows("b", 40, 1020)])) as Out;
    for (let i = 0; i < 5; i++) expect(ids(out)).toContain(`in${i}`);
    expect(out.truncated).toBe(false);
  });

  it("keeps the buttons of a box right of the window whose overflow runs left into it", () => {
    // The track of a right-to-left strip scrolled to its end: its box is past the right
    // edge, its buttons overflow it to the left, into the window. No hit test finds them.
    const track = el({
      attrs: { id: "track" },
      rect: { x: 8000, y: 150, w: W, h: 40 },
      scrollSize: { width: 9000, height: 40 },
      children: Array.from({ length: 5 }, (_, i) =>
        el({
          attrs: { id: `day${i}`, onclick: "" },
          text: `day ${i}`,
          rect: { x: i * 200, y: 150, w: 180, h: 40 },
        })
      ),
    });
    const out = withLimits(budget(20), () => run([track, ...rows("b", 40, 1020)])) as Out;
    for (let i = 0; i < 5; i++) expect(ids(out)).toContain(`day${i}`);
    expect(out.truncated).toBe(false);
  });

  it("keeps a long list's child right of the window whose overflow runs left into it", () => {
    // A sampled row with no box makes the list read every row's rect once. Row 3000 is
    // placed past the right edge, its right-to-left content overflowing back into the
    // window; no hit test finds it, and the fill outside the window gets no units.
    const kids = rows("r", 5000, -20_000);
    (kids[0] as unknown as Record<string, unknown>).__rect = { x: 0, y: -20_000, w: 200, h: 0 };
    const moved = el({
      attrs: { id: "moved", onclick: "" },
      text: "moved",
      rect: { x: W + 8000, y: 300, w: 100, h: 20 },
      scrollSize: { width: 9000, height: 20 },
    });
    kids[3000] = moved as unknown as (typeof kids)[number];
    const list = el({
      attrs: { id: "list" },
      rect: { x: 0, y: -20_000, w: 200, h: 100_000 },
      children: kids,
    });
    const out = withLimits({ maxDepth: 60, maxNodes: 5000, fillNodes: 53 }, () =>
      run([list])
    ) as Out;
    expect(ids(out)).toContain("moved");
    for (let i = 1000; i < 1050; i++) expect(ids(out)).toContain(`r${i}`);
  });

  it("reads a long block list by index, with the same rows as a read of every child", () => {
    // Box reads of the rows, through Element.prototype as the script makes them.
    const bcr = elementProto.getBoundingClientRect as (this: unknown) => unknown;
    let reads = 0;
    const read = (style: Record<string, string>) => {
      // Off by 5px, so no row above the window is as far from it as one below.
      const kids = rows("r", 1000, -10_005);
      const isRow = new Set<unknown>(kids);
      elementProto.getBoundingClientRect = function (this: unknown) {
        if (isRow.has(this)) reads++;
        return bcr.call(this);
      };
      reads = 0;
      try {
        const list = el({
          attrs: { id: "list" },
          rect: { x: 0, y: -10_005, w: 200, h: 20_000 },
          style,
          children: kids,
        });
        return { out: withLimits(budget(100), () => run([list])) as Out, reads };
      } finally {
        elementProto.getBoundingClientRect = bcr;
      }
    };
    const block = read({});
    const flex = read({ display: "flex", flexDirection: "column" });
    expect(ids(block.out)).toEqual(ids(flex.out));
    // Rows 500 to 550 are in the window; the rest of the budget goes to the rows next to it.
    for (let i = 490; i < 560; i++) expect(ids(block.out)).toContain(`r${i}`);
    expect(block.out.truncated).toBe(false);
    expect(block.out.cutOutsideWindow).toBe(true);
    // The flex list reads every row, the block list the ones it needs.
    expect(flex.reads).toBeGreaterThanOrEqual(1000);
    expect(block.reads).toBeLessThan(200);
  });

  it("keeps a sticky header stuck in the window rows before the first row in it", () => {
    // Rows 500 to 549 fill the window; the header row 490 is stuck at its top, where no
    // hit test finds it, and the fill outside the window gets no units.
    const kids = rows("r", 1000, -10_000);
    (kids[490] as unknown as Record<string, unknown>).__rect = { x: 0, y: 0, w: 200, h: 20 };
    (kids[490] as unknown as Record<string, unknown>).__painted = undefined;
    const list = el({
      attrs: { id: "list" },
      rect: { x: 0, y: -10_000, w: 200, h: 20_000 },
      children: kids,
    });
    const out = withLimits({ maxDepth: 60, maxNodes: 5000, fillNodes: 53 }, () =>
      run([list])
    ) as Out;
    expect(ids(out)).toContain("r490");
    for (let i = 500; i < 550; i++) expect(ids(out)).toContain(`r${i}`);
    expect(out.truncated).toBe(false);
  });

  it("reads a long list far above or far below the window by index", () => {
    const bcr = elementProto.getBoundingClientRect as (this: unknown) => unknown;
    const read = (y: number) => {
      const kids = rows("r", 1000, y);
      const isRow = new Set<unknown>(kids);
      let reads = 0;
      elementProto.getBoundingClientRect = function (this: unknown) {
        if (isRow.has(this)) reads++;
        return bcr.call(this);
      };
      try {
        const list = el({
          attrs: { id: "list" },
          rect: { x: 0, y, w: 200, h: 20_000 },
          children: kids,
        });
        const out = withLimits(budget(100), () => run([...rows("in", 5, 0), list])) as Out;
        expect(ids(out)).toContain("in4");
        return reads;
      } finally {
        elementProto.getBoundingClientRect = bcr;
      }
    };
    expect(read(-30_000)).toBeLessThan(200);
    expect(read(30_000)).toBeLessThan(200);
  });

  // A fixed element under a hit-test point, in a parent 5000px above the window, and 40
  // rows below the window that take the budget first by distance.
  const farFixed = (rect: Rect, painted = true) => [
    el({
      attrs: { id: "far" },
      rect: { x: 0, y: -5000, w: 200, h: 20 },
      children: [
        el({
          attrs: { id: "pinned", onclick: "" },
          text: "pinned",
          rect,
          painted: painted ? rect : undefined,
          style: { position: "fixed" },
        }),
      ],
    }),
    ...rows("b", 40, 1020),
  ];

  it("hits through a fixed overlay to a fixed element under it", () => {
    // A fixed header over the first grid point (100, 100), after the button in page order,
    // so on top. (Only an overlay whose first hit through found something is hit through
    // again.)
    const header = el({
      attrs: { id: "header" },
      rect: { x: 0, y: 0, w: W, h: 200 },
      painted: { x: 0, y: 0, w: W, h: 200 },
      style: { position: "fixed" },
    });
    const out = withLimits(budget(20), () =>
      run([...farFixed({ x: 50, y: 50, w: 100, h: 100 }), header])
    ) as Out;
    expect(ids(out)).toContain("pinned");
    expect(ids(out)).toContain("header");
  });

  it("finds a fixed bar along the window's edge and a button in its corner", () => {
    // No point of the inner grid lands on either.
    const bar = withLimits(budget(20), () => run(farFixed({ x: 0, y: 0, w: W, h: 10 }))) as Out;
    expect(ids(bar)).toContain("pinned");
    const corner = withLimits(budget(20), () => run(farFixed({ x: 0, y: 0, w: 20, h: 20 }))) as Out;
    expect(ids(corner)).toContain("pinned");
  });

  // A block list of 100 rows above the window, with row 60 moved into it.
  const movedRow = (opts: { firstEmpty?: boolean; painted?: boolean }) => {
    const kids = rows("r", 100, -2005);
    const moved = { x: 0, y: 500, w: 200, h: 20 };
    const k60 = kids[60] as unknown as Record<string, unknown>;
    k60.__rect = moved;
    if (opts.painted) k60.__painted = moved;
    if (opts.firstEmpty) (kids[0] as unknown as Record<string, unknown>).__rect = ZERO;
    return withLimits(budget(20), () =>
      run([
        el({ attrs: { id: "list" }, rect: { x: 0, y: -2005, w: 200, h: 2000 }, children: kids }),
      ])
    ) as Out;
  };

  it("reads each row's box in a long list where a sampled row has none", () => {
    // A row with no box can hold content anywhere, so the rows are checked one by one.
    expect(ids(movedRow({ firstEmpty: true }))).toContain("r60");
  });

  it("keeps a row of a long list that a hit test finds out of block order", () => {
    expect(ids(movedRow({ painted: true }))).toContain("r60");
  });

  it("finds the window in a long list where a binary search probe falls in a long hidden run", () => {
    // 1000 rows; rows 467 to 532 are display: none and take no space. That run lies
    // between two sampled rows (466 and 533), and the binary search's first probe (500)
    // finds no box in the 32 rows after it. Row 800 is at the top of the window (5px off,
    // so no two rows are as far from it).
    const hiddenRow = (i: number) => i >= 467 && i < 533;
    const above = Array.from({ length: 800 }, (_, i) => i).filter((i) => !hiddenRow(i)).length;
    const y0 = -above * 20 - 5;
    let shown = 0;
    const kids = Array.from({ length: 1000 }, (_, i) => {
      if (hiddenRow(i))
        return el({ attrs: { id: `r${i}` }, rect: ZERO, style: { display: "none" } });
      return row(`r${i}`, { x: 0, y: y0 + 20 * shown++, w: 200, h: 20 });
    });
    const list = el({
      attrs: { id: "list" },
      rect: { x: 0, y: y0, w: 200, h: 20 * shown },
      children: kids,
    });
    const out = withLimits(budget(100), () => run([list])) as Out;
    for (let i = 800; i < 850; i++) expect(ids(out)).toContain(`r${i}`);
    expect(out.truncated).toBe(false);
  });

  // A block list of 1000 rows with row 500 moved out of its place in the flow (not one
  // of the 16 sampled rows, and the binary search's first probe), the window at `top`.
  const displacedRow = (top: number, moved: Rect) => {
    const y0 = -top * 20 - 5;
    const kids = rows("r", 1000, y0);
    (kids[500] as unknown as Record<string, unknown>).__rect = moved;
    const list = el({
      attrs: { id: "list" },
      rect: { x: 0, y: y0, w: 200, h: 20_000 },
      children: kids,
    });
    return withLimits(budget(100), () => run([list])) as Out;
  };

  it("finds the window in a long list where the first probe lands on a row placed far above", () => {
    // The hide-offscreen pattern, 300 rows below the window.
    const out = displacedRow(200, { x: 0, y: -1_000_000, w: 200, h: 20 });
    for (let i = 200; i < 250; i++) expect(ids(out)).toContain(`r${i}`);
    expect(out.truncated).toBe(false);
  });

  it("finds the window in a long list where the first probe lands on a row moved far below", () => {
    // Row 500 is translated away from the top of the window, where it was.
    const out = displacedRow(500, { x: 0, y: 1_000_000, w: 200, h: 20 });
    for (let i = 501; i < 550; i++) expect(ids(out)).toContain(`r${i}`);
    expect(out.truncated).toBe(false);
  });

  it("reads the rows in the window on both sides of a row in it placed far above", () => {
    // The search finds rows 501 on and stops at row 500; rows 480 to 499 are past it.
    const out = displacedRow(480, { x: 0, y: -1_000_000, w: 200, h: 20 });
    for (let i = 480; i < 515; i++) if (i !== 500) expect(ids(out)).toContain(`r${i}`);
    expect(out.truncated).toBe(false);
  });

  // A block list of 5000 rows: rows 1000 to 1008 in the window, then `length` rows
  // absolutely placed far above, then the rows that fill the rest of the window. Rows 1000
  // and 1333 are sampled, so the run sits between two samples.
  const placedRun = (length: number) => {
    const kids = rows("r", 5000, 0);
    for (let i = 0; i < 5000; i++) {
      const flow = i < 1009 ? i : i < 1009 + length ? -1 : i - length;
      const at = flow < 0 ? -1_000_000 : (flow - 1000) * 20 - 5;
      (kids[i] as unknown as Record<string, unknown>).__rect = { x: 0, y: at, w: 200, h: 20 };
    }
    const list = el({
      attrs: { id: "list" },
      rect: { x: 0, y: -20_005, w: 200, h: 100_000 },
      children: kids,
    });
    const out = withLimits(budget(100), () => run([list])) as Out;
    for (let i = 1000; i < 1009; i++) expect(ids(out)).toContain(`r${i}`);
    for (let i = 1009 + length; i < 1035 + length; i++) expect(ids(out)).toContain(`r${i}`);
    expect(out.truncated).toBe(false);
  };

  it("reads the rows in the window before a run of rows placed far above", () => placedRun(10));

  it("reads every row of a long list with a run of rows placed far above longer than it looks past", () =>
    placedRun(100));

  it("reads every row of a flex list, where order can move a row into the window", () => {
    const kids = rows("r", 100, 1100);
    (kids[70] as unknown as Record<string, unknown>).__rect = { x: 0, y: 500, w: 200, h: 20 };
    const list = el({
      attrs: { id: "list" },
      rect: { x: 0, y: 0, w: 200, h: 3100 },
      style: { display: "flex", flexDirection: "column" },
      children: kids,
    });
    const out = withLimits(budget(10), () => run([list])) as Out;
    expect(ids(out)).toContain("r70");
    expect(out.truncated).toBe(false);
  });

  it("gives the same tree as the walk in page order on a page under the budget", () => {
    const page = () => [
      ...rows("a", 3, -60),
      ...rows("in", 4, 0),
      el({
        rect: { x: 0, y: 2000, w: 200, h: 20 },
        children: [row("fixed", { x: 0, y: 900, w: 100, h: 20 }, { position: "fixed" })],
      }),
      ...rows("b", 3, 2000),
    ];
    const out = run(page()) as Out;
    const before = run(page(), undefined, {}, "CSS1Compat", inPageOrder) as Out;
    expect(JSON.stringify(out.tree)).toBe(JSON.stringify(before.tree));
    expect(out.truncated).toBe(false);
    expect(out.cutOutsideWindow).toBe(false);
  });
});

describe("DESCRIBE_DOM_SCRIPT runner read: covers and the disabled state", () => {
  const RUNNER = { maxDepth: 96, maxNodes: 12_000, hitTest: true, states: true };
  const runner = (children: MockElement[]) => withLimits(RUNNER, () => run(children));
  const coverOf = (tree: unknown, id: string) => findById(tree, id)!.cover;
  // A button hit where it paints (its rect, unless a fixture says otherwise).
  const button = (id: string, rect: Rect, opts: Opts = {}) =>
    el({ tag: "button", attrs: { id }, text: id, rect, painted: rect, ...opts });
  const LEFT = { x: 0, y: 0, w: 200, h: 100 };
  const RIGHT = { x: 500, y: 0, w: 200, h: 100 };
  const WINDOW = { x: 0, y: 0, w: W, h: H };
  // Only a node whose centre is where an element out of the flow paints is hit tested: a
  // fixed layer over the window that takes no taps (no hit) puts every node there.
  const glass = () => el({ rect: WINDOW, style: { position: "fixed" } });
  // A box the hit paints (a background).
  const OPAQUE = { backgroundColor: "rgb(204, 0, 0)" };

  it("names the element a tap at a node's centre reaches, unless it is the node's own", () => {
    const page = () => [
      button("under", LEFT),
      button("free", RIGHT),
      button("under-toast", { x: 500, y: 620, w: 100, h: 60 }),
      el({
        attrs: { "role": "menuitem", "aria-label": "Rename", "id": "menu" },
        rect: { x: 0, y: 0, w: 300, h: 300 },
        painted: { x: 0, y: 0, w: 300, h: 300 },
        style: { position: "absolute", ...OPAQUE },
      }),
      el({
        attrs: { "data-testid": "toast" },
        text: "Saved to your files",
        rect: { x: 450, y: 600, w: 400, h: 100 },
        painted: { x: 450, y: 600, w: 400, h: 100 },
        style: { position: "fixed", ...OPAQUE },
      }),
    ];
    const { tree } = runner(page());
    expect(coverOf(tree, "under")).toEqual({
      role: "menuitem",
      label: "Rename",
      identifier: "menu",
    });
    // Without a name, the cover's own text.
    expect(coverOf(tree, "under-toast")).toEqual({
      role: "div",
      label: "Saved to your files",
      identifier: "toast",
    });
    for (const id of ["free", "menu", "toast"]) expect(coverOf(tree, id), id).toBeUndefined();
    // describe reads no covers.
    expect(JSON.stringify(run(page()).tree)).not.toContain('"cover"');
  });

  it("finds a cover the walk folds away", () => {
    const { tree } = runner([
      button("beside-panel", { x: 0, y: 500, w: 200, h: 100 }),
      // A backdrop that gives way to its only child, the dialog panel.
      el({
        rect: { x: 0, y: 400, w: W, h: 600 },
        painted: { x: 0, y: 400, w: W, h: 600 },
        style: { position: "fixed", backgroundColor: "rgba(0, 0, 0, 0.5)" },
        children: [
          el({
            attrs: { id: "panel" },
            rect: { x: 400, y: 500, w: 300, h: 200 },
            painted: { x: 400, y: 500, w: 300, h: 200 },
          }),
        ],
      }),
    ]);
    expect(coverOf(tree, "beside-panel")).toEqual({ role: "div" });
  });

  it("marks no node whose centre reaches its own child, its control or its ancestor", () => {
    const { tree } = runner([
      el({
        attrs: { id: "card" },
        rect: { x: 0, y: 0, w: 400, h: 400 },
        painted: { x: 0, y: 0, w: 400, h: 400 },
        children: [
          // A span over the button's centre: the tap is the button's.
          button("with-child", LEFT, {
            children: [
              el({
                tag: "span",
                rect: { x: 50, y: 25, w: 100, h: 50 },
                painted: { x: 50, y: 25, w: 100, h: 50 },
              }),
            ],
          }),
          // pointer-events: none (no hit of its own): the card under it gets the hit.
          button("no-hit", { x: 0, y: 200, w: 200, h: 100 }, { painted: undefined }),
          // The text of a link under the link's icon: the link takes the tap either way.
          el({
            tag: "button",
            rect: RIGHT,
            painted: RIGHT,
            children: [
              el({ tag: "span", attrs: { id: "link-text" }, text: "Save", rect: RIGHT }),
              el({ tag: "span", rect: RIGHT, painted: RIGHT }),
            ],
          }),
        ],
      }),
      glass(),
    ]);
    for (const id of ["with-child", "no-hit", "card", "link-text"]) {
      expect(coverOf(tree, id), id).toBeUndefined();
    }
  });

  it("marks no node that takes no taps", () => {
    const { tree } = runner([
      el({
        attrs: { id: "status" },
        text: "Saved",
        rect: LEFT,
        painted: LEFT,
        style: { pointerEvents: "none", position: "fixed" },
      }),
      button("under", RIGHT),
      el({
        attrs: { id: "sheet" },
        rect: { x: 0, y: 0, w: W, h: 200 },
        painted: { x: 0, y: 0, w: W, h: 200 },
        style: { position: "absolute", ...OPAQUE },
      }),
    ]);
    expect(coverOf(tree, "status")).toBeUndefined();
    expect(coverOf(tree, "under")).toEqual({ role: "div", identifier: "sheet" });
  });

  it("hit tests into open shadow roots, and a host is not covered by its own shadow tree", () => {
    const { tree } = runner([
      el({
        tag: "x-app",
        attrs: { id: "host" },
        rect: { x: 0, y: 0, w: 1000, h: 400 },
        shadow: [
          button("in-shadow", LEFT),
          button("shadow-free", RIGHT),
          el({
            attrs: { id: "shadow-sheet" },
            rect: { x: 0, y: 0, w: 300, h: 400 },
            painted: { x: 0, y: 0, w: 300, h: 400 },
            style: { position: "absolute", ...OPAQUE },
          }),
        ],
      }),
      glass(),
    ]);
    expect(coverOf(tree, "in-shadow")).toEqual({ role: "div", identifier: "shadow-sheet" });
    for (const id of ["shadow-free", "host", "shadow-sheet"]) {
      expect(coverOf(tree, id), id).toBeUndefined();
    }
  });

  it("follows the flat tree: a label slotted into a shadow button is the button's own", () => {
    const slot = el({ tag: "slot", rect: ZERO, style: { display: "contents" } });
    const label = el({ tag: "span", text: "Send", rect: LEFT, painted: LEFT });
    (label as Record<string, unknown>).assignedSlot = slot;
    const shadowButton = button("shadow-button", LEFT, { text: undefined, children: [slot] });
    (slot as Record<string, unknown>).parentNode = shadowButton;
    const { tree } = runner([
      el({ tag: "x-button", rect: LEFT, children: [label], shadow: [shadowButton] }),
      glass(),
    ]);
    expect(findById(tree, "shadow-button")).not.toBeNull();
    expect(coverOf(tree, "shadow-button")).toBeUndefined();
  });

  it("sends a tap on a label to its control, but not to another control", () => {
    const own = el({ tag: "input", attrs: { id: "own" }, rect: LEFT, painted: LEFT });
    const other = el({ tag: "input", attrs: { id: "other" }, rect: RIGHT, painted: RIGHT });
    const styled = (control: MockElement, rect: Rect) => {
      const label = el({
        tag: "label",
        rect,
        children: [
          el({ tag: "span", attrs: { "aria-label": "Box" }, rect, painted: rect, style: OPAQUE }),
        ],
      });
      (label as Record<string, unknown>).control = control;
      return label;
    };
    // A label under its own control (an invisible checkbox over it).
    const BELOW = { x: 0, y: 500, w: 200, h: 100 };
    const under = el({
      tag: "label",
      attrs: { id: "under-label" },
      text: "Menu",
      rect: BELOW,
      painted: BELOW,
    });
    const toggle = el({ tag: "input", rect: BELOW, painted: BELOW });
    (under as Record<string, unknown>).control = toggle;
    const { tree } = runner([
      own,
      other,
      styled(own, LEFT),
      styled(own, RIGHT),
      under,
      toggle,
      glass(),
    ]);
    expect(coverOf(tree, "own")).toBeUndefined();
    expect(coverOf(tree, "under-label")).toBeUndefined();
    expect(coverOf(tree, "other")).toEqual({ role: "span", label: "Box" });
  });

  it("marks no node under a hit that shows nothing at the point", () => {
    const CARD = { x: 0, y: 0, w: 400, h: 200 };
    const card = (id: string, cover: MockElement) =>
      el({
        rect: CARD,
        children: [
          el({ tag: "p", attrs: { id }, text: id, rect: { x: 0, y: 50, w: 400, h: 100 } }),
          cover,
        ],
      });
    const page = (cover: MockElement) => runner([card("under", cover), glass()]).tree;
    // A stretched link: a clear span over the card, inside the link.
    const stretched = el({
      tag: "a",
      attrs: { href: "/post" },
      text: "Post",
      rect: { x: 0, y: 0, w: 100, h: 20 },
      content: { x: 0, y: 0, w: 100, h: 20 },
      children: [el({ tag: "span", rect: CARD, painted: CARD, style: { position: "absolute" } })],
    });
    expect(coverOf(page(stretched), "under")).toBeUndefined();
    // A transparent catcher, or a painted one under a transparent ancestor.
    const catcher = el({
      rect: CARD,
      painted: CARD,
      style: { position: "absolute", opacity: "0" },
    });
    expect(coverOf(page(catcher), "under")).toBeUndefined();
    const inClear = el({
      rect: CARD,
      style: { position: "absolute", opacity: "0" },
      children: [el({ rect: CARD, painted: CARD, style: OPAQUE })],
    });
    expect(coverOf(page(inClear), "under")).toBeUndefined();
    // A link styled as a button, hit over the card through its ::after: its own box is away
    // from the point.
    const button = (pseudo?: Record<string, string>) => {
      const link = el({
        tag: "a",
        attrs: { href: "#" },
        text: "Go",
        rect: { x: 0, y: 160, w: 60, h: 30 },
        content: { x: 10, y: 165, w: 40, h: 20 },
        painted: CARD,
        style: OPAQUE,
      });
      if (pseudo) (link as Record<string, unknown>).__pseudo = { "::after": pseudo };
      return link;
    };
    expect(coverOf(page(button({ content: '""' })), "under")).toBeUndefined();
    // A ::after that paints a box (where, the script cannot tell) covers.
    expect(coverOf(page(button({ content: '""', ...OPAQUE })), "under")).toEqual({
      role: "a",
      label: "Go",
    });
    // A clear hit whose own text is at the point covers.
    const label = el({
      text: "Overlay text",
      rect: CARD,
      painted: CARD,
      content: { x: 0, y: 90, w: 400, h: 20 },
      style: { position: "absolute" },
    });
    expect(coverOf(page(label), "under")).toEqual({ role: "div", label: "Overlay text" });
    // The hit's ancestor below the one it shares with the node paints there.
    const menu = el({
      attrs: { role: "menu" },
      rect: CARD,
      style: { position: "absolute", ...OPAQUE },
      children: [el({ attrs: { role: "menuitem" }, rect: CARD, painted: CARD })],
    });
    expect(coverOf(page(menu), "under")).toEqual({ role: "menuitem" });
    // A modal's ::backdrop spans the window.
    const modal = (backdrop: Record<string, string>) => {
      const dialog = el({
        tag: "dialog",
        attrs: { id: "dlg" },
        rect: { x: 600, y: 300, w: 200, h: 100 },
        painted: WINDOW,
        topLayer: ":modal",
        style: { position: "fixed" },
      });
      (dialog as Record<string, unknown>).__pseudo = { "::backdrop": backdrop };
      return dialog;
    };
    expect(coverOf(page(modal({ backgroundColor: "rgba(0, 0, 0, 0.1)" })), "under")).toEqual({
      role: "dialog",
      identifier: "dlg",
    });
    expect(coverOf(page(modal({ backgroundColor: "rgba(0, 0, 0, 0)" })), "under")).toBeUndefined();
  });

  it("counts a catcher's border only where it is drawn and holds the point", () => {
    const CARD = { x: 0, y: 0, w: 400, h: 200 };
    const under = (border: Record<string, string>) =>
      coverOf(
        runner([
          el({
            rect: CARD,
            children: [
              el({
                tag: "p",
                attrs: { id: "under" },
                text: "under",
                rect: { x: 0, y: 50, w: 400, h: 100 },
              }),
              el({ rect: CARD, painted: CARD, style: { position: "absolute", ...border } }),
            ],
          }),
          glass(),
        ]).tree,
        "under"
      );
    const top = (width: string, color: string, style = "solid") => ({
      borderTopWidth: width,
      borderTopStyle: style,
      borderTopColor: color,
    });
    // The point is (200, 100), inside the card.
    expect(under(top("1px", "rgba(0, 0, 0, 0)"))).toBeUndefined();
    expect(under(top("2px", "rgb(0, 0, 0)"))).toBeUndefined();
    expect(under(top("120px", "rgb(0, 0, 0)", "none"))).toBeUndefined();
    expect(under(top("120px", "rgb(0, 0, 0)"))).toEqual({ role: "div" });
  });

  it("finds what paints between a clear hit and the node: a sibling backdrop, an ancestor", () => {
    const BOX = { x: 400, y: 300, w: 300, h: 200 };
    // A modal's clear full-window container over its backdrop, a sibling.
    const modal = (backdrop: Record<string, string>) =>
      el({
        rect: WINDOW,
        style: { position: "fixed" },
        children: [
          el({ rect: WINDOW, painted: WINDOW, style: { position: "fixed", ...backdrop } }),
          el({
            attrs: { id: "container" },
            rect: WINDOW,
            painted: WINDOW,
            style: { position: "fixed" },
            children: [el({ rect: BOX, painted: BOX, style: OPAQUE })],
          }),
        ],
      });
    const under = () => button("under", LEFT);
    expect(coverOf(runner([under(), modal(OPAQUE)]).tree, "under")).toEqual({
      role: "div",
      identifier: "container",
    });
    expect(
      coverOf(runner([under(), modal({ opacity: "0", ...OPAQUE })]).tree, "under")
    ).toBeUndefined();
    expect(coverOf(runner([under(), modal({})]).tree, "under")).toBeUndefined();
    // The node's own content between the hit and the node is not a cover.
    const card = el({
      attrs: { id: "card" },
      text: "card",
      rect: LEFT,
      painted: LEFT,
      children: [el({ rect: LEFT, painted: LEFT, style: OPAQUE })],
    });
    const catcher = el({ rect: LEFT, painted: LEFT, style: { position: "absolute" } });
    expect(coverOf(runner([card, catcher]).tree, "card")).toBeUndefined();
    // A transparent input inside a painted panel: opacity 0 hides the input, not the panel.
    const panel = el({
      rect: { x: 0, y: 0, w: 400, h: 300 },
      style: { position: "fixed", ...OPAQUE },
      children: [
        el({
          tag: "input",
          attrs: { id: "file" },
          rect: { x: 0, y: 0, w: 400, h: 300 },
          painted: { x: 0, y: 0, w: 400, h: 300 },
          style: { position: "absolute", opacity: "0" },
        }),
      ],
    });
    expect(coverOf(runner([under(), panel]).tree, "under")).toEqual({
      role: "input",
      identifier: "file",
    });
  });

  it("tests a node only against covers outside it: its positioned ancestor paints below it", () => {
    const BELOW = { x: 0, y: 300, w: 200, h: 100 };
    const { tree } = runner([
      // An app root out of the flow, over the whole window.
      el({
        attrs: { id: "app" },
        rect: WINDOW,
        style: { position: "absolute" },
        children: [
          button("in-app", LEFT),
          // A cover in the flow: the census does not see it, and the root is no source for
          // what is inside it.
          el({ rect: LEFT, painted: LEFT, style: OPAQUE }),
          button("under-header", BELOW),
          // A source inside the root still covers.
          el({
            attrs: { id: "header" },
            rect: BELOW,
            painted: BELOW,
            style: { position: "sticky", ...OPAQUE },
          }),
        ],
      }),
    ]);
    expect(coverOf(tree, "in-app")).toBeUndefined();
    expect(coverOf(tree, "under-header")).toEqual({ role: "div", identifier: "header" });
  });

  it("counts each look under a clear hit against the budget, and caps the looks", () => {
    // Rows of 20 x 20 in a band; a band covered by a clear container over a backdrop (a look
    // under each hit), or by a painted sheet (none).
    const rows = (prefix: string, n: number, top: number) =>
      Array.from({ length: n }, (_, i) =>
        button(`${prefix}-${i}`, {
          x: (i % 50) * 20,
          y: top + Math.floor(i / 50) * 20,
          w: 20,
          h: 20,
        })
      );
    const modal = (band: Rect) =>
      el({
        rect: band,
        style: { position: "fixed" },
        children: [
          el({ rect: band, painted: band, style: { position: "fixed", ...OPAQUE } }),
          el({ rect: band, painted: band, style: { position: "fixed" } }),
        ],
      });
    const sheet = (band: Rect) =>
      el({ rect: band, painted: band, style: { position: "fixed", ...OPAQUE } });
    const marked = (tree: unknown, prefix: string, n: number) =>
      Array.from({ length: n }).filter((_, i) => coverOf(tree, `${prefix}-${i}`)).length;
    // 90 looks take 180 points: 120 are left for the sheet's 200 rows.
    const TOP = { x: 0, y: 0, w: W, h: 100 };
    const BOTTOM = { x: 0, y: 500, w: W, h: 100 };
    const both = runner([
      ...rows("a", 90, 0),
      ...rows("b", 200, 500),
      modal(TOP),
      sheet(BOTTOM),
    ]).tree;
    expect(marked(both, "a", 90)).toBe(90);
    expect(marked(both, "b", 200)).toBe(120);
    // At most 100 looks.
    const many = runner([...rows("a", 150, 0), modal(TOP)]).tree;
    expect(marked(many, "a", 150)).toBe(100);
  });

  it("does not look under a clear hit for an inert node", () => {
    // The browser leaves an inert element out of the elements at a point: no `painted`.
    const page = (attrs: Record<string, string>) =>
      runner([
        el({ rect: WINDOW, painted: WINDOW, style: { position: "absolute", ...OPAQUE } }),
        el({
          tag: "main",
          attrs,
          rect: LEFT,
          style: { position: "relative" },
          children: [button("page", LEFT, { painted: undefined })],
        }),
        el({ rect: WINDOW, painted: WINDOW, style: { position: "fixed" } }),
      ]).tree;
    expect(coverOf(page({ inert: "" }), "page")).toBeUndefined();
    // The look itself: what it finds below the node's absent box covers it.
    expect(coverOf(page({}), "page")).toEqual({ role: "div" });
  });

  it("marks no wrapped inline node whose centre lies between its lines", () => {
    // Two lines: the end of the first, the start of the second. The box centre is in neither.
    const lines = [
      { x: 250, y: 0, w: 150, h: 20 },
      { x: 0, y: 20, w: 100, h: 20 },
    ];
    const page = (rows: Rect[]) =>
      runner([
        el({
          tag: "p",
          rect: { x: 0, y: 0, w: 400, h: 40 },
          children: [
            el({
              tag: "a",
              attrs: { id: "link", href: "#" },
              rect: { x: 0, y: 0, w: 400, h: 40 },
              lines: rows,
            }),
            el({
              tag: "i",
              text: "after",
              rect: { x: 100, y: 20, w: 300, h: 20 },
              painted: { x: 0, y: 0, w: 400, h: 40 },
              content: { x: 100, y: 20, w: 300, h: 20 },
            }),
          ],
        }),
        glass(),
      ]).tree;
    expect(coverOf(page(lines), "link")).toBeUndefined();
    // A line at the centre: what is there covers it.
    expect(coverOf(page([...lines, { x: 150, y: 10, w: 100, h: 20 }]), "link")).toEqual({
      role: "i",
      label: "after",
    });
  });

  it("covers a node a modal turns off with the page, not one turned off on its own", () => {
    const none = { pointerEvents: "none" };
    const sheet = el({
      attrs: { id: "sheet" },
      rect: WINDOW,
      painted: WINDOW,
      style: { position: "fixed", pointerEvents: "auto", backgroundColor: "rgba(0, 0, 0, 0.5)" },
    });
    // A toast over the sheet that inherits none too: the hit test skips it.
    const toast = el({
      attrs: { id: "toast" },
      text: "Saved",
      rect: RIGHT,
      style: { position: "fixed", ...none },
    });
    const page = (body: Record<string, string>, wrapper: Record<string, string>) =>
      withLimits(RUNNER, () =>
        run(
          [
            el({
              rect: LEFT,
              style: wrapper,
              children: [button("behind", LEFT, { painted: undefined, style: none })],
            }),
            sheet,
            toast,
          ],
          el({ tag: "body", rect: WINDOW, style: body })
        )
      ).tree;
    // The body turns the page off (a modal's): the sheet covers.
    const off = page(none, none);
    expect(coverOf(off, "behind")).toEqual({ role: "div", identifier: "sheet" });
    // Out of the flow, it may be drawn over the hit: no mark.
    expect(coverOf(off, "toast")).toBeUndefined();
    // A part of the page turns it off: it takes no taps.
    expect(coverOf(page({}, none), "behind")).toBeUndefined();
  });

  it("stops hit testing at the read's budget", () => {
    const rows = Array.from({ length: 302 }, (_, i) =>
      button(`row-${i}`, { x: (i % 20) * 40, y: Math.floor(i / 20) * 40, w: 40, h: 40 })
    );
    const sheet = el({ rect: WINDOW, painted: WINDOW, style: { position: "fixed", ...OPAQUE } });
    const covered = (tree: unknown) => rows.filter((_, i) => coverOf(tree, `row-${i}`)).length;
    // 300 points.
    expect(covered(runner([...rows, sheet]).tree)).toBe(300);
    // 50 ms: a clock 30 ms on at each read lets one through.
    let t = 0;
    const clock = { now: () => (t += 30) };
    const slow = withLimits(RUNNER, () =>
      run([...rows, sheet], undefined, {}, "CSS1Compat", { performance: clock })
    );
    expect(covered(slow.tree)).toBe(1);
  });

  it("takes disabled from :disabled or aria-disabled in the runner read, and marks aria-disabled alone", () => {
    const page = () => [
      button("native", LEFT, { attrs: { id: "native", disabled: "" }, disabledState: true }),
      // In a disabled fieldset: no attribute of its own.
      button("in-fieldset", RIGHT, { disabledState: true }),
      button(
        "aria",
        { x: 0, y: 500, w: 200, h: 100 },
        { attrs: { "id": "aria", "aria-disabled": "true" } }
      ),
    ];
    const runnerTree = runner(page()).tree;
    expect(findById(runnerTree, "native")!.disabled).toBe(true);
    expect(findById(runnerTree, "native")!.ariaDisabled).toBeUndefined();
    expect(findById(runnerTree, "in-fieldset")!.disabled).toBe(true);
    // A click still reaches it, which ariaDisabled tells the tap.
    expect(findById(runnerTree, "aria")!.disabled).toBe(true);
    expect(findById(runnerTree, "aria")!.ariaDisabled).toBe(true);
    const describeTree = run(page()).tree;
    expect(findById(describeTree, "native")!.disabled).toBe(true);
    expect(findById(describeTree, "in-fieldset")!.disabled).toBeUndefined();
    expect(findById(describeTree, "aria")!.disabled).toBe(true);
    expect(findById(describeTree, "aria")!.ariaDisabled).toBeUndefined();
  });
});

describe("DESCRIBE_DOM_SCRIPT runner read: on/off and selected states", () => {
  const STATES = { maxDepth: 96, maxNodes: 12_000, states: true };
  const box = (i: number) => ({ x: 0, y: i * 30, w: 200, h: 20 });
  const label = (text: string, i: number) => el({ tag: "label", text, rect: box(i) });
  // A checkbox or radio with its live state and the <label> elements the browser lists.
  const check = (
    id: string,
    i: number,
    fields: { type?: string; checked?: boolean; indeterminate?: boolean; labels?: MockElement[] },
    attrs: Record<string, string> = {}
  ) => {
    const node = inputEl({
      type: fields.type ?? "checkbox",
      value: "on",
      rect: box(i),
      attrs: { id, ...attrs },
    }) as MockElement & Record<string, unknown>;
    node.checked = fields.checked === true;
    node.indeterminate = fields.indeterminate === true;
    node.labels = fields.labels ?? [];
    return node;
  };
  const aria = (id: string, i: number, attrs: Record<string, string>) =>
    el({ tag: "div", text: id, rect: box(i), attrs: { id, ...attrs } });
  const page = () => {
    const remember = label("Remember me", 0);
    const plan = label("Monthly", 1);
    return [
      remember,
      plan,
      check("cb-on", 2, { checked: true, labels: [remember] }),
      check("cb-off", 3, { labels: [label("News", 3)] }),
      check("cb-mixed", 4, { checked: true, indeterminate: true }),
      check("radio-on", 5, { type: "radio", checked: true, labels: [plan] }),
      check("cb-aria-label", 6, { labels: [label("Hidden", 6)] }, { "aria-label": "Named" }),
      check("cb-bare", 7, {}),
      check("cb-title", 16, {}, { title: "Titled" }),
      aria("ac-true", 8, { "role": "checkbox", "aria-checked": "true" }),
      aria("ac-false", 9, { "role": "switch", "aria-checked": "false" }),
      aria("ac-mixed", 10, { "role": "checkbox", "aria-checked": "mixed" }),
      aria("ap-true", 11, { "aria-pressed": "true" }),
      aria("ap-false", 12, { "aria-pressed": "false" }),
      aria("ap-mixed", 13, { "aria-pressed": "mixed" }),
      aria("tab-on", 14, { "role": "tab", "aria-selected": "true" }),
      aria("tab-off", 15, { "role": "tab", "aria-selected": "false" }),
    ];
  };
  const states = (tree: unknown, id: string) => {
    const n = findById(tree, id)!;
    return {
      label: n.label,
      value: n.value,
      checkable: n.checkable,
      checked: n.checked,
      selected: n.selected,
    };
  };

  it("gives the runner read checkable, checked, and selected as iOS Safari reads them", () => {
    const { tree } = withLimits(STATES, () => run(page()));
    const on = { checkable: true, checked: true };
    const off = { checkable: true, checked: undefined };
    const none = { checkable: undefined, checked: undefined };
    expect(states(tree, "cb-on")).toMatchObject(on);
    expect(states(tree, "cb-off")).toMatchObject(off);
    expect(states(tree, "cb-mixed")).toMatchObject(none);
    expect(states(tree, "radio-on")).toMatchObject(on);
    expect(states(tree, "ac-true")).toMatchObject(on);
    expect(states(tree, "ac-false")).toMatchObject(off);
    expect(states(tree, "ac-mixed")).toMatchObject(none);
    expect(states(tree, "ap-true")).toMatchObject(on);
    expect(states(tree, "ap-false")).toMatchObject(off);
    expect(states(tree, "ap-mixed")).toMatchObject(none);
    expect(states(tree, "tab-on").selected).toBe(true);
    expect(states(tree, "tab-off").selected).toBeUndefined();
  });

  it("names a checkbox or radio by aria-label, its labels, or its title, never by its form value", () => {
    const { tree } = withLimits(STATES, () => run(page()));
    expect(states(tree, "cb-on")).toMatchObject({ label: "Remember me", value: undefined });
    expect(states(tree, "radio-on").label).toBe("Monthly");
    expect(states(tree, "cb-aria-label").label).toBe("Named");
    expect(states(tree, "cb-bare").label).toBeUndefined();
    expect(states(tree, "cb-title").label).toBe("Titled");
  });

  // A toggle or a selected item whose text is on a child, which the walk otherwise
  // promotes or drops, taking the state with it.
  const wrapper = (tag: string, attrs: Record<string, string>, childTag: string, text: string) => {
    const child = Object.assign(el({ tag: childTag, text, rect: box(0) }), { nodeType: 1 });
    const node = el({ tag, attrs, rect: box(0), children: [child] }) as MockElement &
      Record<string, unknown>;
    node.childNodes = [child];
    return node;
  };
  it.for<[string, () => MockElement, Selector]>([
    [
      "a pressed wrapper",
      () => wrapper("div", { "aria-pressed": "true" }, "span", "Bold"),
      { text: "Bold", checked: true },
    ],
    [
      "a selected wrapper",
      () => wrapper("div", { "aria-selected": "true" }, "span", "Tab 1"),
      { text: "Tab 1", selected: true },
    ],
    [
      "a checked menu item",
      () =>
        wrapper("div", { "role": "menuitemcheckbox", "aria-checked": "true" }, "span", "Word wrap"),
      { text: "Word wrap", checked: true },
    ],
    [
      "a selected table row",
      () => wrapper("tr", { "aria-selected": "true" }, "td", "Inbox"),
      { text: "Inbox", selected: true },
    ],
  ])("keeps the state of %s whose text is on a child", ([, page, selector]) => {
    const { tree } = withLimits(STATES, () => run([page()]));
    const flow = adaptChromiumTreeForFlows(tree as DescribeNode);
    expect(findAll(flow, selector)).toHaveLength(1);
    // The text check reads the child, as on Android.
    expect(findAll(flow, { text: selector.text })).toHaveLength(2);
  });

  it("hoists the text inside a stateful element once onto the container around it", () => {
    const spans = ["Inbox", "3"].map((text) =>
      Object.assign(el({ tag: "span", text, rect: box(0), style: { display: "inline" } }), {
        nodeType: 1,
      })
    );
    const tab = el({
      tag: "div",
      attrs: { "aria-selected": "true" },
      rect: box(0),
      children: spans,
    });
    (tab as MockElement & Record<string, unknown>).childNodes = spans;
    const tabs = el({ tag: "div", attrs: { id: "tabs" }, rect: box(0), children: [tab] });
    const { tree } = withLimits(STATES, () => run([tabs]));
    const flow = adaptChromiumTreeForFlows(tree as DescribeNode);
    const [container] = findAll(flow, { identifier: "tabs" });
    expect(container?.subtreeText).toBe("Inbox 3");
  });

  it("names a toggle whose text is 0 or 1 by that text, which is not its state", () => {
    const pageOne = el({
      tag: "button",
      text: "1",
      rect: box(0),
      attrs: { "id": "p1", "aria-pressed": "true" },
    });
    const { tree } = withLimits(STATES, () => run([pageOne]));
    expect(states(tree, "p1")).toMatchObject({ label: "1", value: undefined, checked: true });
  });

  it("leaves describe's read as it was: the form value as the name, checked only, no selected", () => {
    const { tree } = run(page());
    expect(states(tree, "cb-on")).toEqual({
      label: "on",
      value: undefined,
      checkable: undefined,
      checked: true,
      selected: undefined,
    });
    expect(states(tree, "cb-mixed").checked).toBe(true);
    expect(states(tree, "ac-true")).toMatchObject({ checkable: undefined, checked: true });
    expect(states(tree, "ap-true").checked).toBeUndefined();
    expect(states(tree, "tab-on").selected).toBeUndefined();
  });
});

describe("DESCRIBE_DOM_SCRIPT scroll positions", () => {
  const page = () => [
    scroller([row("a", { x: 1, y: 1, w: 285, h: 40 })], { scrolled: { left: 0, top: 120 } }),
  ];
  const documentProps = () => ({ scrollingElement: el({ scrolled: { left: 0, top: 40 } }) });

  it("gives the runner read the offsets of the page and of each scroller, with its frame, on the root", () => {
    const { tree } = withLimits({ maxDepth: 96, maxNodes: 12_000, scrollPositions: true }, () =>
      run(page(), undefined, {}, "CSS1Compat", {}, documentProps())
    );
    expect((tree as Record<string, unknown>).scrollPosition).toBe("0,40;0,0,0.3,0.1@0,120");
  });

  it("gives describe's read none", () => {
    const { tree } = run(page(), undefined, {}, "CSS1Compat", {}, documentProps());
    expect(tree as Record<string, unknown>).not.toHaveProperty("scrollPosition");
  });
});

describe("DESCRIBE_DOM_SCRIPT runner read: text a check reads", () => {
  const RUNNER = { maxDepth: 96, maxNodes: 12_000, hitTest: true, states: true };
  const flowTree = (children: MockElement[]) =>
    adaptChromiumTreeForFlows(withLimits(RUNNER, () => run(children)).tree as DescribeNode);

  // Documented in reference/e2e-yaml.mdx.
  it("names a checkbox or radio only by a label with text or a title, so '^$' passes on a bare one", () => {
    const at = (i: number) => ({ x: 0, y: i * 40, w: 200, h: 30 });
    const remember = el({ tag: "label", text: "Remember me", rect: at(4) });
    const blank = el({ tag: "label", rect: at(7) });
    const check = (id: string, i: number, type: string, labels: MockElement[] = []) => {
      const node = inputEl({ type, value: "on", rect: at(i), attrs: { id } }) as MockElement &
        Record<string, unknown>;
      node.checked = true;
      node.indeterminate = false;
      node.labels = labels;
      return node;
    };
    const page = () => {
      const placeheld = check("cb-placeholder", 2, "checkbox");
      placeheld.placeholder = "Agree";
      return [
        check("cb", 0, "checkbox"),
        check("rd", 1, "radio"),
        placeheld,
        check("cb-label", 3, "checkbox", [remember]),
        remember,
        check("cb-blank", 6, "checkbox", [blank]),
        blank,
        inputEl({ type: "range", value: "50", attrs: { id: "rg" }, rect: at(5) }),
      ];
    };
    const flow = flowTree(page());
    const emptyPasses = (id: string) =>
      evaluateCondition("text", "^$", findAll(flow, { identifier: id }), "matches");
    expect(["cb", "rd", "cb-placeholder"].map(emptyPasses)).toEqual([true, true, true]);
    expect(findAll(flow, { identifier: "cb-label" })[0]!.label).toBe("Remember me");
    expect(emptyPasses("cb-label")).toBe(false);
    expect(emptyPasses("cb-blank")).toBe(true);
    expect(findAll(flow, { identifier: "rg" })[0]!.label).toBe("50");
    // describe still reads the form value.
    expect(findById(run(page()).tree, "cb")!.label).toBe("on");
  });

  // Documented in reference/e2e-yaml.mdx.
  it("gives a toggle with no label of its own the text inside it, also of a child with an id", () => {
    const span = (text: string, x: number, attrs: Record<string, string> = {}) =>
      Object.assign(el({ tag: "span", text, rect: { x, y: 0, w: 100, h: 30 }, attrs }), {
        nodeType: 1,
      });
    const kids = [span("Wi-Fi", 0, { id: "title" }), span("On", 100)];
    const toggle = el({
      tag: "div",
      attrs: { "role": "switch", "aria-checked": "true" },
      rect: { x: 0, y: 0, w: 200, h: 30 },
      children: kids,
    }) as MockElement & Record<string, unknown>;
    toggle.childNodes = kids;
    const flow = flowTree([toggle]);
    const [sw] = findAll(flow, { role: "switch" });
    expect(sw!.label).toBe("Wi-Fi On");
    expect(findAll(flow, { text: "Wi-Fi" }).map((n) => n.role)).toEqual(["span", "switch"]);
    expect(evaluateCondition("text", "^$", [sw!], "matches")).toBe(false);
    // A text condition on the child's text reads the child, not the toggle.
    const wifi = findAll(flow, { text: "Wi-Fi" });
    expect(evaluateCondition("text", "Wi-Fi", wifi, "equals")).toBe(true);
    expect(evaluateCondition("text", "Wi-Fi On", wifi, "equals")).toBe(false);
  });

  // Documented in reference/e2e-yaml.mdx.
  it("gives a toggle or a selected item with a title the title, not the text inside it", () => {
    const titled = (y: number, attrs: Record<string, string>) => {
      const span = Object.assign(
        el({ tag: "span", text: "Inbox", rect: { x: 0, y, w: 100, h: 30 } }),
        { nodeType: 1 }
      );
      const node = el({
        tag: "div",
        attrs: { ...attrs, title: "Unread" },
        rect: { x: 0, y, w: 200, h: 30 },
        children: [span],
      }) as MockElement & Record<string, unknown>;
      node.childNodes = [span];
      return node;
    };
    const flow = flowTree([
      titled(0, { "role": "tab", "aria-selected": "true" }),
      titled(40, { "role": "switch", "aria-checked": "true" }),
    ]);
    expect(findAll(flow, { text: "Unread" }).map((n) => n.role)).toEqual(["tab", "switch"]);
    expect(findAll(flow, { text: "Inbox" }).map((n) => n.role)).toEqual(["span", "span"]);
  });
});
