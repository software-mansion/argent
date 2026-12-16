import { ServiceState, type DeviceInfo, type Registry } from "@argent/registry";
import {
  isInjectableBundleId,
  nativeDevtoolsRef,
  type NativeDevtoolsApi,
  type NativeDevtoolsAppState,
} from "../../blueprints/native-devtools";
import { isIosSimulator } from "../../utils/device-info";
import { externalClaimForAnyId } from "../../utils/external-devices";
import { nativeFrameToUi, uiPointToNative } from "../../utils/ui-orientation";
import type { DescribeFrame, HitCheckMissing, UiOrientation } from "../describe/contract";
import type { UiTree, UiTreeNode } from "../ui-tree";

/**
 * What a tap at the center of each element of an iOS simulator's accessibility
 * tree reaches, for the e2e runner's tree read: one call into the app's
 * injected library (`ViewHierarchy.hitTestPoints`), which runs UIKit's own
 * `-[UIWindow hitTest:withEvent:]` at each point, front window first. The
 * accessibility tree has no stacking order, so without this a button under a
 * floating tab bar, a header or an in-window composer reads as free.
 *
 * The library takes and answers points and frames in the screen's fixed
 * (portrait-native) space, the tree's frames are in the UI's upright space:
 * the points are turned on the way in and the answer's frames on the way out
 * (`ui-orientation.ts`), so a landscape UI gets its covers as a portrait one.
 *
 * Each point carries the id and the label of its element, and the library
 * tells (`self`) when the tap reaches that element or a view inside it, or
 * when the element is what is drawn on top there (a label passes a touch to
 * what lies behind it, and is still not covered). Otherwise the answer names
 * a UIView, and the rules below decide when that view is an unrelated element,
 * and only then give a cover. When a rule is unsure it gives none: a missed
 * cover keeps the runner as it was, a false one fails a correct step.
 *
 * The same call (`walk: true`) names the controls the tree leaves out. The
 * system drops the elements under a view with an empty frame, and the
 * controls inside an accessibility element (a button of a tappable row). The
 * library looks only there, and names a control only when a tap at its center
 * reaches it. The runner adds them to its tree as leaves ({@link addedControls}).
 */

/** The structured name of a cover, which the tree adapter formats with `coverName`. */
export interface HitCover {
  role: string;
  label?: string;
  identifier?: string;
}

/** A frame as the library sends it: [x, y, width, height], normalized to the screen. */
type Rect4 = [number, number, number, number];

/** A view of the library's answer. */
interface HitView {
  cls?: string;
  id?: string;
  /** A React Native `nativeID`. */
  nid?: string;
  /** Cut by the library at 1000 characters; `labelCut` says it was. */
  label?: string;
  /** `label` is the start of a longer label. */
  labelCut?: boolean;
  /** The view is an accessibility element. */
  ax?: boolean;
  f?: Rect4;
}

/** A control of the library's answer that the accessibility tree leaves out. */
interface WalkControl extends HitView {
  /** `absent`: under a view with an empty frame. `nested`: inside an accessibility element. */
  kind?: "absent" | "nested";
  /** The control's accessibility traits, by name. */
  traits?: string[];
}

/**
 * A control the runner adds to its tree, as a leaf after the tree's own: its
 * role from its traits, its frame in the UI's upright space, and its label and
 * id.
 */
export interface AddedControl {
  role: string;
  frame: DescribeFrame;
  label?: string;
  identifier?: string;
  selected?: boolean;
  disabled?: boolean;
}

/** What one read's call answered: the covers of tree nodes, and the controls to add. */
export interface IosHitRead {
  covers: Map<UiTreeNode, HitCover>;
  controls: AddedControl[];
}

/** The library's answer for one point. */
interface HitPoint {
  /** The view UIKit hands the touch to; absent when no window takes it. */
  view?: HitView;
  /** The tap reaches the element named with the point, or the element is drawn on top there. */
  self?: boolean;
  /** `view` or its nearest ancestor with an id, a `nativeID`, a label, or that is an accessibility element. */
  owner?: HitView;
  /**
   * The receiver is inside web or SwiftUI content, or content another process
   * draws (an `SFSafariViewController`), which the hit test names only as a surface.
   */
  opaque?: "web" | "swiftui" | "remote";
}

/**
 * The most points one read asks about; the nodes past it get no cover. A point
 * costs UIKit's hit test up to about 0.15 ms (360 sibling buttons, whose tree
 * read takes about 200 ms), so 100 keep the read within 10% of its time.
 */
export const MAX_HIT_POINTS = 100;

/** The cells of the grid that finds the nodes near a point, along each side of the screen. */
const GRID = 16;

/** Two centers closer than this (under a point on a phone) are one point. */
const SAME_POINT = 0.002;

/** A node of the tree with an on-screen frame, and its nearest such ancestor. */
interface Placed {
  node: UiTreeNode;
  frame: DescribeFrame;
  parent: Placed | undefined;
  /** The node is inside the content of a web view. */
  inWeb: boolean;
}

/** The on-screen part of a normalized frame; undefined when none of it is on the screen. */
function onScreen(x: number, y: number, width: number, height: number): DescribeFrame | undefined {
  const x1 = Math.max(0, x);
  const y1 = Math.max(0, y);
  const x2 = Math.min(1, x + width);
  const y2 = Math.min(1, y + height);
  return x2 > x1 && y2 > y1 ? { x: x1, y: y1, width: x2 - x1, height: y2 - y1 } : undefined;
}

function center(frame: DescribeFrame): [number, number] {
  return [frame.x + frame.width / 2, frame.y + frame.height / 2];
}

function viewFrame(view: HitView): DescribeFrame | undefined {
  const f = view.f;
  return Array.isArray(f) && f.length === 4 ? onScreen(f[0], f[1], f[2], f[3]) : undefined;
}

function overlap(a: DescribeFrame, b: DescribeFrame): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const both = w * h;
  return both / (a.width * a.height + b.width * b.height - both);
}

/** Two points of slack, on a screen about 400 points wide. */
const SLACK = 0.004;

function contains(outer: DescribeFrame, inner: DescribeFrame): boolean {
  return (
    inner.x >= outer.x - SLACK &&
    inner.y >= outer.y - SLACK &&
    inner.x + inner.width <= outer.x + outer.width + SLACK &&
    inner.y + inner.height <= outer.y + outer.height + SLACK
  );
}

/** Whether `ancestor` is above `node` in the tree. */
function isAncestor(ancestor: Placed, node: Placed): boolean {
  for (let p = node.parent; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

/** Whether a view's label is a node's: by its start when the library cut it. */
function sameLabel(view: HitView, nodeLabel: string | undefined): boolean {
  if (!view.label || !nodeLabel) return false;
  return view.labelCut ? nodeLabel.startsWith(view.label) : view.label === nodeLabel;
}

/** A node that `describe` prints: the nodes a selector can name. */
function addressable(node: UiTreeNode): boolean {
  return Boolean(node.identifier || node.label || node.value) || node.role !== "AXGroup";
}

/**
 * The node of the tree that stands for a view: one with the view's id or
 * `nativeID`, the best frame overlap first; else one with its label whose
 * frame overlaps it by 0.3 or holds it; else, for an accessibility element
 * only, one with nearly its frame (overlap 0.9).
 */
function matchView(
  placed: readonly Placed[],
  view: HitView,
  frame: DescribeFrame
): Placed | undefined {
  const best = (test: (p: Placed) => boolean): { at?: Placed; score: number } => {
    let at: Placed | undefined;
    let score = 0;
    for (const p of placed) {
      if (!test(p)) continue;
      const s = overlap(p.frame, frame);
      if (s > score) {
        at = p;
        score = s;
      }
    }
    return { at, score };
  };
  for (const id of [view.id, view.nid]) {
    if (!id) continue;
    const byId = best((p) => p.node.identifier === id).at;
    if (byId) return byId;
  }
  if (view.label) {
    const byLabel = best((p) => sameLabel(view, p.node.label));
    if (byLabel.at && (byLabel.score >= 0.3 || contains(byLabel.at.frame, frame))) {
      return byLabel.at;
    }
  }
  if (view.ax) {
    const byFrame = best((p) => addressable(p.node));
    if (byFrame.score >= 0.9) return byFrame.at;
  }
  return undefined;
}

/** Whether the library can tell that a tap reaches the node: it has an id or a label. */
function named(node: UiTreeNode): boolean {
  return Boolean(node.identifier || node.label);
}

/**
 * The cover of `target` from the answer for its center, or undefined when the
 * tap reaches the element itself or the rules cannot tell.
 */
function coverOf(target: Placed, hit: HitPoint, placed: readonly Placed[]): HitCover | undefined {
  const view = hit.view;
  // Nothing in the app takes the tap, the tap reaches the element, or the
  // receiver is a surface whose own elements the hit test does not name.
  if (!view || hit.self || hit.opaque) return undefined;
  const owner = hit.owner;
  // A receiver with nothing to name: a wrapper, a dimming view, or the host of
  // content another process draws, in which the tap may well reach the element.
  if (!owner) return undefined;
  const frame = viewFrame(owner);
  if (!frame) return undefined;
  // For an element the library could not look for, a view inside its frame
  // may be a part of it (an icon in a button).
  const inside = !named(target.node) && contains(target.frame, frame);
  const match = matchView(placed, owner, frame);
  if (match) {
    // The element itself, a part of it, or a container of it: a label in a
    // button passes the tap to the button.
    if (match === target || isAncestor(match, target) || isAncestor(target, match) || inside) {
      return undefined;
    }
    return { role: match.node.role, label: match.node.label, identifier: match.node.identifier };
  }
  // A named view the tree does not have. With no ancestry to tell, a wrapper
  // of the element and a cover look the same.
  if (!target.inWeb && (contains(frame, target.frame) || inside)) return undefined;
  // A cut label is never quoted: a typed secret the cut splits is no longer
  // one the runner can redact.
  return {
    role: owner.cls ?? "UIView",
    ...(owner.labelCut ? {} : { label: owner.label }),
    identifier: owner.id ?? owner.nid,
  };
}

/** A frame of the library's answer, turned from the fixed space to the UI's upright one. */
function uprightRect(f: unknown, orientation: UiOrientation): unknown {
  if (!Array.isArray(f) || f.length !== 4 || !f.every((v) => typeof v === "number")) return f;
  const r = nativeFrameToUi({ x: f[0], y: f[1], width: f[2], height: f[3] }, orientation);
  return [r.x, r.y, r.width, r.height];
}

/** One point's answer with the frames of its views in the UI's upright space. */
function uprightHit(hit: HitPoint, orientation: UiOrientation): HitPoint {
  if (orientation === "portrait") return hit;
  const turn = (view: HitView | undefined): HitView | undefined =>
    view && { ...view, f: uprightRect(view.f, orientation) as Rect4 | undefined };
  return { ...hit, view: turn(hit.view), owner: turn(hit.owner) };
}

/** The role a selector names an added control by, from its traits. */
function roleFromTraits(traits: readonly string[] | undefined): string {
  const has = (t: string): boolean => traits?.includes(t) === true;
  if (has("searchField")) return "AXSearchField";
  if (has("adjustable")) return "AXSlider";
  if (has("link")) return "AXLink";
  if (has("button")) return "AXButton";
  if (has("header")) return "AXHeading";
  if (has("image")) return "AXImage";
  if (has("staticText")) return "AXStaticText";
  return "AXButton";
}

/**
 * The controls of the answer that the tree does not have yet, as leaves. The
 * library looks only where the system leaves controls out; this drops what
 * the tree still has, by its id or by its label over it ({@link matchView}).
 * A nested control with an id keeps it even when the element it is in shows
 * its label (a row that takes the label of its only button): the leaf then
 * has no label, so that a text selector does not find two exact matches for
 * one control.
 */
function addedControls(
  raw: readonly unknown[],
  placed: readonly Placed[],
  orientation: UiOrientation
): AddedControl[] {
  const out: AddedControl[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const control = item as WalkControl;
    const turned = uprightRect(control.f, orientation) as Rect4 | undefined;
    const frame = viewFrame({ f: turned });
    if (!frame) continue;
    const nested = control.kind === "nested";
    // A React Native view named only by its nativeID takes it as its id, as
    // in a cover's name.
    const id = control.id ?? control.nid;
    let label = control.labelCut ? undefined : control.label;
    if (nested && id) {
      if (matchView(placed, { id: control.id, nid: control.nid }, frame)) continue;
      if (label && matchView(placed, { label }, frame)) label = undefined;
    } else if (matchView(placed, control, frame)) {
      continue;
    }
    if (!id && !label) continue;
    out.push({
      role: roleFromTraits(control.traits),
      frame,
      ...(label !== undefined ? { label } : {}),
      ...(id !== undefined ? { identifier: id } : {}),
      ...(control.traits?.includes("selected") ? { selected: true } : {}),
      ...(control.traits?.includes("notEnabled") ? { disabled: true } : {}),
    });
  }
  return out;
}

/** Whether a service runs; false also for one this tool-server never created. */
function serviceRunning(registry: Registry, urn: string): boolean {
  try {
    return registry.getServiceState(urn) === ServiceState.RUNNING;
  } catch {
    return false;
  }
}

/**
 * The native devtools service of a simulator, only when it is already running
 * and the app is connected: a tree read never starts it, since the last
 * tool-server that binds the app's socket takes the app from the others.
 * Otherwise why not, or undefined on a provider's device (it lends its own
 * agent, for the apps it chooses, so the runner has nothing to wait for) or
 * when the service fails to resolve.
 */
async function connectedApi(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string
): Promise<NativeDevtoolsApi | HitCheckMissing["cause"] | undefined> {
  const ref = nativeDevtoolsRef(device);
  // Asked only off the connected path, which every read takes.
  const lent = () => externalClaimForAnyId(device.id) !== undefined;
  if (!serviceRunning(registry, ref.urn)) return lent() ? undefined : "no-service";
  try {
    const api = await registry.resolveService<NativeDevtoolsApi>(ref.urn, ref.options);
    if (api.isConnected(bundleId)) return api;
    return lent() ? undefined : "not-connected";
  } catch {
    return lent() ? undefined : "no-answer";
  }
}

/**
 * The covers of the nodes of `windows` (the app's windows that are not the
 * keyboard, of the read `tree`), and the controls the tree leaves out, from
 * one call into the app's library. Undefined when the library has nothing to
 * answer for this read: a device that is not an iOS simulator, a foreground
 * app that is not injectable, a system alert, or a read that names no
 * interface orientation. The keyboard is another process, and the in-app hit
 * test answers as if it were absent, so the keyboard's covers come from the
 * tree instead.
 *
 * A {@link HitCheckMissing} when the read would ask the app's library and
 * gets no answer: the service does not run, the app is not connected, its
 * library has no hit test method, or (`no-answer`, the next read asks again)
 * the call times out, fails for another reason, answers a different number
 * of points, or sends no `controls` because its walk threw. The read then has
 * no covers from the app and none of the controls only the library finds, and
 * a runner gate decides whether to wait for the library. Never on a
 * provider's device.
 */
export async function readIosHit(
  registry: Registry,
  device: DeviceInfo,
  tree: Pick<UiTree, "foregroundApp" | "alertVisible" | "interfaceOrientation">,
  windows: readonly UiTreeNode[]
): Promise<IosHitRead | HitCheckMissing | undefined> {
  const app = tree.foregroundApp;
  const orientation = tree.interfaceOrientation;
  if (
    !isIosSimulator(device) ||
    !app ||
    !isInjectableBundleId(app) ||
    tree.alertVisible === true ||
    // Without it, the tree's frames cannot be put in the library's space.
    orientation === undefined
  ) {
    return undefined;
  }

  const placed: Placed[] = [];
  const place = (node: UiTreeNode, parent: Placed | undefined, inWeb: boolean): void => {
    // What an alert, a sheet or a popover covers is out of the runner's tree.
    if (node.covered) return;
    const f = node.frame;
    const frame = f && onScreen(f.x, f.y, f.width, f.height);
    const self = frame ? { node, frame, parent, inWeb } : parent;
    if (frame) placed.push(self!);
    for (const child of node.children) place(child, self, inWeb || node.type === "WebView");
  };
  for (const window of windows) place(window, undefined, false);

  // The points, in tree order. A cover that the rules can name is a node of
  // the tree (or, over web content, any native view), so the center of a node
  // that no unrelated node holds needs no point. A node whose center is the
  // center of an ancestor that has a point (a button's title) shares that
  // point's answer: a tap there reaches the same view, and what covers the
  // ancestor at its center covers what lies inside it.
  const candidates = placed.filter((p) => addressable(p.node));
  // The nodes by the cells of a grid over the screen that their frames touch,
  // so that a center is checked against the nodes near it only.
  const cell = (v: number): number => Math.min(GRID - 1, Math.max(0, Math.floor(v * GRID)));
  const cells: Placed[][] = Array.from({ length: GRID * GRID }, () => []);
  for (const q of candidates) {
    for (let cy = cell(q.frame.y); cy <= cell(q.frame.y + q.frame.height); cy++) {
      for (let cx = cell(q.frame.x); cx <= cell(q.frame.x + q.frame.width); cx++) {
        cells[cy * GRID + cx]!.push(q);
      }
    }
  }
  const overlapped = (p: Placed, x: number, y: number): boolean =>
    p.inWeb ||
    cells[cell(y) * GRID + cell(x)]!.some(
      (q) =>
        q !== p &&
        x >= q.frame.x &&
        x <= q.frame.x + q.frame.width &&
        y >= q.frame.y &&
        y <= q.frame.y + q.frame.height &&
        !isAncestor(q, p) &&
        !isAncestor(p, q)
    );
  const targets: Placed[] = [];
  const asked = new Set<Placed>();
  const sharing = new Map<Placed, Placed>();
  for (const p of candidates) {
    const [x, y] = center(p.frame);
    if (!overlapped(p, x, y)) continue;
    let same: Placed | undefined;
    for (let a = p.parent; a && !same; a = a.parent) {
      const [ax, ay] = center(a.frame);
      if (asked.has(a) && Math.abs(ax - x) < SAME_POINT && Math.abs(ay - y) < SAME_POINT) same = a;
    }
    if (same) sharing.set(p, same);
    else if (targets.length < MAX_HIT_POINTS) {
      targets.push(p);
      asked.add(p);
    }
  }

  const api = await connectedApi(registry, device, app);
  if (typeof api === "string") return { cause: api, bundleId: app };
  if (!api) return undefined;
  const noAnswer = (): HitCheckMissing | undefined =>
    externalClaimForAnyId(device.id) !== undefined
      ? undefined
      : { cause: "no-answer", bundleId: app };
  let results: unknown;
  let walked: unknown;
  try {
    const answer = await api.queryViewHierarchy(app, "ViewHierarchy.hitTestPoints", {
      points: targets.map(({ node, frame }) => {
        const [x, y] = center(frame);
        const fixed = uiPointToNative({ x, y }, orientation);
        return [fixed.x, fixed.y, node.identifier ?? null, node.label ?? null];
      }),
      walk: true,
    });
    results = (answer as { results?: unknown } | null)?.results;
    walked = (answer as { controls?: unknown } | null)?.controls;
  } catch (err) {
    // The library's own refusal of a method it does not have. A wait cannot
    // change it. A provider's lent agent is not Argent's to update.
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("Unsupported method:")) {
      if (externalClaimForAnyId(device.id) !== undefined) return undefined;
      return { cause: "too-old", bundleId: app, error: message };
    }
    // An app that stopped answering, or the 1 s limit: the next read asks again.
    return noAnswer();
  }
  if (!Array.isArray(results) || results.length !== targets.length) return noAnswer();
  // A walk that threw sends none: the read would miss the controls it adds.
  if (!Array.isArray(walked)) return noAnswer();

  const covers = new Map<UiTreeNode, HitCover>();
  targets.forEach((target, i) => {
    const hit = results[i];
    if (typeof hit !== "object" || hit === null) return;
    const cover = coverOf(target, uprightHit(hit as HitPoint, orientation), placed);
    if (cover) covers.set(target.node, cover);
  });
  for (const [p, same] of sharing) {
    const cover = covers.get(same.node);
    if (cover) covers.set(p.node, cover);
  }
  return { covers, controls: addedControls(walked, placed, orientation) };
}

/** A point a step presses, and the element it means to press there, if any. */
export interface Press {
  x: number;
  y: number;
  identifier?: string;
  label?: string;
}

/**
 * Whether UIKit would drop a touch now, though the tree already shows the
 * screen the step acts on. Two cases:
 * - The app is presenting, dismissing, pushing or popping a view controller.
 *   UIKit drops a touch before the app sees it while that runs, yet the
 *   accessibility tree already reports the final frames.
 * - An animation at one of `points` (where the step presses, normalized in
 *   the upright space of the tree `read`, which names the app) makes UIKit
 *   drop a touch there, or send it to another view than the one that takes it
 *   once the screen is still. The tree reports the state the animation ends
 *   in. A point that names the element the step presses (`identifier`,
 *   `label`) is not held while the touch reaches that element.
 *
 * Asks the injected library (`ViewHierarchy.touchesDropped`). False whenever
 * it cannot answer: a device that is not an iOS simulator, an app that is not
 * injectable or not connected, or a call that fails or takes over 1 s. The
 * runner then acts as it did without the check.
 */
export async function iosTouchesDropped(
  registry: Registry,
  device: DeviceInfo,
  read: { foregroundApp?: string; interfaceOrientation?: UiOrientation },
  points: readonly Press[] = []
): Promise<boolean> {
  const app = read.foregroundApp;
  if (!isIosSimulator(device) || !app || !isInjectableBundleId(app)) return false;
  const api = await connectedApi(registry, device, app);
  if (typeof api !== "object") return false;
  // Without the orientation, the points cannot be put in the library's space.
  const orientation = points.length > 0 ? read.interfaceOrientation : undefined;
  try {
    const answer = (await api.queryViewHierarchy(
      app,
      "ViewHierarchy.touchesDropped",
      orientation === undefined
        ? undefined
        : {
            points: points.map((p) => {
              const fixed = uiPointToNative(p, orientation);
              return [fixed.x, fixed.y, p.identifier ?? null, p.label ?? null];
            }),
          }
    )) as { dropped?: unknown } | null;
    return answer?.dropped === true;
  } catch {
    return false;
  }
}

/**
 * The state of an app whose library was not connected, measured once when a
 * step gives up waiting for it: "connected" when the dial landed meanwhile,
 * else the measured state. The service may have stopped since the read; then
 * the `no-service` cause.
 */
export async function measureMissingLibrary(
  registry: Registry,
  device: DeviceInfo,
  bundleId: string
): Promise<
  "connected" | { cause: "no-service" } | { state: Exclude<NativeDevtoolsAppState, "connected"> }
> {
  const ref = nativeDevtoolsRef(device);
  if (!serviceRunning(registry, ref.urn)) return { cause: "no-service" };
  const state = await registry
    .resolveService<NativeDevtoolsApi>(ref.urn, ref.options)
    .then((api) => api.appConnectionState(bundleId))
    .catch(() => "indeterminate" as const);
  return state === "connected" ? "connected" : { state };
}
