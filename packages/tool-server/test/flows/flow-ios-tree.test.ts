import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DeviceInfo, FailureCode } from "@argent/registry";
import {
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  Registry,
  ServiceInitializationError,
  ServiceState,
} from "@argent/registry";

// What the ax-service factory measures before it spawns the daemon, for the
// tests that run the real factory into a start that fails.
let prefsEnabled = true;
// How the spawn fails: it throws, or the process emits `error` before the
// daemon connects, which fails the start with AX_DAEMON_PROCESS_ERROR.
let spawnFailure: "throws" | "emits-error" = "throws";

vi.mock("../../src/utils/ios-host", async () => {
  const actual = await vi.importActual<typeof import("../../src/utils/ios-host")>(
    "../../src/utils/ios-host"
  );
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  return {
    ...actual,
    pickIosHost: () => ({
      kind: "local",
      requiresTcp: false,
      bootstrapAx: async () => ({ accessibilityPrefsEnabled: prefsEnabled }),
      spawnAxDaemon: () => {
        if (spawnFailure === "throws") {
          throw new Error("ax-service binary not found: /nowhere/bin/darwin/ax-service");
        }
        const proc = Object.assign(new EventEmitter(), {
          stderr: new PassThrough(),
          killed: false,
          kill: () => true,
        });
        setTimeout(() => proc.emit("error", new Error("spawn EACCES")), 10);
        return proc;
      },
    }),
  };
});

import {
  axDaemonExitError,
  axServiceBlueprint,
  type AXTreeNode,
  type AXTreeResponse,
} from "../../src/blueprints/ax-service";
import {
  __resetExternalDeviceCacheForTesting,
  makeExternalId,
} from "../../src/utils/external-devices";
import type { DescribeNode } from "../../src/tools/describe/contract";
import { adaptAxTree } from "../../src/tools/ui-tree/ios";
import {
  adaptIosUiTreeForFlows,
  queryIosSimulatorFlowTree,
  readIosSimulatorUiTree,
} from "../../src/tools/flows/flow-ios-tree";
import {
  countedMatches,
  evaluateCondition,
  findAll,
  nodeText,
  selectorToFrame,
  selectorToNode,
} from "../../src/utils/ui-tree-match";
import {
  __resetTypedSecretsForTesting,
  noteTypedSecrets,
  quotedText,
  WITHHELD_INPUT_TEXT,
} from "../../src/utils/typed-secrets";
import {
  __resetUiOrientationForTests,
  readUiOrientation,
} from "../../src/utils/ios-ui-orientation";

const UDID = "00000000-0000-0000-0000-0000000000AB";
const device = { platform: "ios", id: UDID, udid: UDID, kind: "simulator" } as DeviceInfo;

function reply(nodes: AXTreeNode[], extra: Partial<AXTreeResponse> = {}): AXTreeResponse {
  return {
    alertVisible: false,
    screenFrame: { width: 402, height: 874 },
    nodes,
    truncated: false,
    foregroundApp: "com.example.app",
    interfaceOrientation: "portrait",
    treeVersion: 3,
    ...extra,
  };
}

function frame(x: number, y: number, width: number, height: number) {
  return { x, y, width, height };
}

/** A registry whose ax-service answers `tree` with `response` (or throws it). */
function registryWith(response: AXTreeResponse | Error, degraded = false): Registry {
  return {
    resolveService: vi.fn(async () => ({
      degraded,
      tree: async () => {
        if (response instanceof Error) throw response;
        return response;
      },
    })),
  } as unknown as Registry;
}

/** The error `promise` rejects with; fails the test when it resolves. */
const failed = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error("expected the read to fail");
    },
    (e: unknown) => e as Error
  );

const leaves = (tree: DescribeNode) => tree.children.map((c) => c.label ?? c.identifier ?? c.role);

describe("iOS simulator flow tree projection", () => {
  const app: AXTreeNode = { index: 0, label: "App", bundleId: "com.example.app" };

  it("emits every element describe prints, flat under one root, with hoisted text", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          { index: 1, parentIndex: 0, identifier: "card-grace", frame: frame(0, 0.1, 1, 0.2) },
          {
            index: 2,
            parentIndex: 1,
            label: "Grace",
            traits: ["staticText"],
            frame: frame(0.05, 0.12, 0.3, 0.05),
          },
          {
            index: 3,
            parentIndex: 1,
            label: "Edit",
            traits: ["button"],
            frame: frame(0.7, 0.12, 0.2, 0.05),
          },
          // An unlabelled group with no id is not addressable: no leaf, but its text hoists.
          { index: 4, parentIndex: 0, frame: frame(0, 0.4, 1, 0.1) },
          { index: 5, parentIndex: 4, label: "Footer", frame: frame(0.1, 0.42, 0.5, 0.05) },
        ])
      )
    );
    expect(tree.role).toBe("AXGroup");
    expect(tree.children.every((c) => c.children.length === 0)).toBe(true);
    expect(leaves(tree)).toEqual(["Grace", "Edit", "card-grace", "Footer"]);
    const card = tree.children.find((c) => c.identifier === "card-grace")!;
    expect(card.subtreeText).toBe("Grace Edit");
    expect(card.role).toBe("AXGroup");
    expect(tree.children[0]).toMatchObject({ role: "AXStaticText", label: "Grace" });
    expect(tree.children[1]).toMatchObject({ role: "AXButton", label: "Edit" });
  });

  it("hoists no text of a covered element onto its container, and the element keeps it", () => {
    const ax = adaptAxTree(
      reply([
        app,
        { index: 1, parentIndex: 0, identifier: "card", frame: frame(0, 0.1, 1, 0.2) },
        { index: 2, parentIndex: 1, label: "Row Alpha", frame: frame(0.05, 0.12, 0.3, 0.05) },
        { index: 3, parentIndex: 1, label: "Row Beta", frame: frame(0.05, 0.2, 0.3, 0.05) },
      ])
    );
    const alpha = ax.roots[0]!.children[0]!.children[0]!;
    expect(alpha.label).toBe("Row Alpha");
    const tree = adaptIosUiTreeForFlows(
      ax,
      undefined,
      new Map([[alpha, { role: "AXButton", identifier: "toast" }]])
    );
    expect(tree.children.find((c) => c.identifier === "card")!.subtreeText).toBe("Row Beta");
    expect(findAll(tree, { text: "Row Alpha" })[0]!.coveredBy).toBe("AXButton id=toast");
    // A view the app's hit test finds can move with the list.
    expect(findAll(tree, { text: "Row Alpha" })[0]!.coverWindow).toBeUndefined();
  });

  it("keeps a button hanging outside a non-scrolling container's frame", () => {
    // A UIKit stack view reports a frame smaller than its children.
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          { index: 1, parentIndex: 0, frame: frame(0.15, 0.48, 0.7, 0.13) },
          {
            index: 2,
            parentIndex: 1,
            label: "Fruits",
            identifier: "home-list-button",
            traits: ["button"],
            frame: frame(0.15, 0.655, 0.7, 0.058),
          },
        ])
      )
    );
    expect(leaves(tree)).toEqual(["Fruits"]);
  });

  const covers = (tree: DescribeNode) =>
    tree.children.map((c) => [c.label ?? c.identifier ?? c.role, c.coveredBy]);

  it("keeps the app under a system alert in place, each leaf covered by the alert", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply(
          [
            { index: 0, label: "SpringBoard", bundleId: "com.apple.springboard" },
            {
              index: 1,
              parentIndex: 0,
              label: "Allow",
              traits: ["button"],
              frame: frame(0.2, 0.5, 0.6, 0.05),
            },
            { ...app, index: 2, covered: true },
            {
              index: 3,
              parentIndex: 2,
              label: "Login",
              traits: ["button"],
              frame: frame(0.2, 0.8, 0.6, 0.05),
              covered: true,
            },
            // A list whose second row is scrolled out of it.
            {
              index: 4,
              parentIndex: 2,
              identifier: "list",
              elementType: 26,
              frame: frame(0, 0.2, 1, 0.2),
            },
            { index: 5, parentIndex: 4, label: "Row 1", frame: frame(0, 0.2, 1, 0.1) },
            { index: 6, parentIndex: 4, label: "Row 2", frame: frame(0, 0.5, 1, 0.1) },
          ],
          { alertVisible: true }
        )
      )
    );
    const alert = 'the system alert "Allow"';
    expect(covers(tree)).toEqual([
      ["Allow", undefined],
      ["Login", alert],
      ["Row 1", alert],
      ["list", alert],
    ]);
  });

  it("keeps covered elements in place, named by the first labelled element after them", () => {
    const ax = adaptAxTree(
      reply([
        app,
        // An uncovered card whose covered child must not hoist its text onto it.
        { index: 1, parentIndex: 0, identifier: "card", frame: frame(0, 0.1, 1, 0.3) },
        { index: 2, parentIndex: 1, label: "Title", frame: frame(0, 0.1, 1, 0.05) },
        { index: 3, parentIndex: 1, label: "Hidden", covered: true, frame: frame(0, 0.2, 1, 0.05) },
        // An uncovered list: its covered row scrolled out of it stays out.
        {
          index: 4,
          parentIndex: 0,
          identifier: "list",
          elementType: 26,
          frame: frame(0, 0.5, 1, 0.2),
        },
        {
          index: 5,
          parentIndex: 4,
          label: "Row 1",
          covered: true,
          frame: frame(0, 0.5, 1, 0.1),
        },
        {
          index: 6,
          parentIndex: 4,
          label: "Row 2",
          covered: true,
          frame: frame(0, 0.8, 1, 0.1),
        },
        // Covered and off the screen: no leaf.
        { index: 7, parentIndex: 0, label: "Far", covered: true, frame: frame(0, 1.5, 1, 0.1) },
        // The alert, after every covered element.
        {
          index: 8,
          parentIndex: 0,
          label: "Delete draft?",
          traits: ["staticText"],
          frame: frame(0.1, 0.4, 0.8, 0.05),
        },
      ])
    );
    const tree = adaptIosUiTreeForFlows(ax);

    const alert = 'AXStaticText "Delete draft?"';
    expect(covers(tree)).toEqual([
      ["Title", undefined],
      ["Hidden", alert],
      ["card", undefined],
      ["Row 1", alert],
      ["list", undefined],
      ["Delete draft?", undefined],
    ]);
    expect(tree.children[2]!.subtreeText).toBe("Title");
    expect(tree.children[4]!.subtreeText).toBeUndefined();
  });

  it("keeps the app under a system alert, its keyboard window marked", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply(
          [
            { index: 0, label: "SpringBoard", bundleId: "com.apple.springboard" },
            { index: 1, parentIndex: 0, label: "Allow", frame: frame(0.2, 0.5, 0.6, 0.05) },
            { ...app, index: 2, covered: true },
            { index: 3, parentIndex: 2, label: "Login", frame: frame(0.2, 0.3, 0.6, 0.05) },
            { index: 4, parentIndex: 2, elementType: 19, frame: frame(0, 0.7, 1, 0.3) },
            { index: 5, parentIndex: 4, label: "q", frame: frame(0, 0.7, 0.1, 0.05) },
          ],
          { alertVisible: true }
        )
      )
    );

    expect(tree.children.map((c) => [c.label ?? c.role, c.keyboard === true])).toEqual([
      ["Allow", false],
      ["Login", false],
      ["q", true],
    ]);
  });

  describe("the name of what the accessibility service marks covered", () => {
    /** The `coveredBy` of the covered button `u11` on a screen of `nodes`. */
    const coverOf = (nodes: AXTreeNode[], extra: Partial<AXTreeResponse> = {}) =>
      findAll(adaptIosUiTreeForFlows(adaptAxTree(reply(nodes, extra))), { text: "u11" })[0]!
        .coveredBy;
    // The app's grid, which the cover marks; `index` 1-3.
    const grid = (covered = true): AXTreeNode[] => [
      app,
      {
        index: 1,
        parentIndex: 0,
        identifier: "grid",
        frame: frame(0, 0.3, 1, 0.5),
        ...(covered ? { covered: true } : {}),
      },
      {
        index: 2,
        parentIndex: 1,
        label: "u11",
        traits: ["button"],
        frame: frame(0.1, 0.3, 0.2, 0.05),
      },
    ];

    // A free element between two covered ones is part of the screen below,
    // not the cover.
    it("is the in-app alert's title, after the last covered element", () => {
      expect(
        coverOf([
          ...grid(),
          { index: 3, parentIndex: 0, label: "Toolbar", frame: frame(0, 0.1, 1, 0.05) },
          {
            index: 4,
            parentIndex: 0,
            label: "Footer",
            covered: true,
            frame: frame(0, 0.85, 1, 0.05),
          },
          {
            index: 5,
            parentIndex: 0,
            label: "In-app alert",
            traits: ["staticText"],
            frame: frame(0.1, 0.4, 0.8, 0.05),
          },
        ])
      ).toBe('AXStaticText "In-app alert"');
    });

    it("skips UIKit's dismiss region before an action sheet, and a label of white space", () => {
      expect(
        coverOf([
          ...grid(),
          {
            index: 3,
            parentIndex: 0,
            identifier: "PopoverDismissRegion",
            label: "dismiss popup",
            traits: ["button"],
            frame: frame(0, 0, 1, 1),
          },
          { index: 4, parentIndex: 0, label: " ", frame: frame(0, 0.6, 1, 0.4) },
          {
            index: 5,
            parentIndex: 4,
            label: "Share",
            identifier: "share",
            traits: ["button"],
            frame: frame(0, 0.7, 1, 0.05),
          },
        ])
      ).toBe('AXButton "Share" id=share');
    });

    it("says what may cover it when nothing after it has a label", () => {
      expect(
        coverOf([...grid(), { index: 3, parentIndex: 0, frame: frame(0.1, 0.4, 0.8, 0.05) }])
      ).toBe("an alert, sheet or popover");
    });

    // On iOS 26.5 the first label of SpringBoard is the covered card of the app;
    // `alertVisible` marks every node of the app covered too.
    it("is the first label of the system alert outside the covered card", () => {
      expect(
        coverOf(
          [
            { index: 10, label: "SpringBoard", bundleId: "com.apple.springboard" },
            { index: 11, parentIndex: 10, frame: frame(0, 0, 1, 1) },
            {
              index: 12,
              parentIndex: 11,
              label: "Example",
              covered: true,
              frame: frame(0, 0, 1, 1),
            },
            { index: 13, parentIndex: 11, label: "\n", frame: frame(0.1, 0.3, 0.8, 0.3) },
            {
              index: 14,
              parentIndex: 13,
              label: "“Example” Would Like to Access Photos",
              traits: ["staticText"],
              frame: frame(0.15, 0.35, 0.7, 0.05),
            },
            ...grid(false).map((nd) => (nd.index === 0 ? { ...nd, covered: true } : nd)),
          ],
          { alertVisible: true }
        )
      ).toBe('the system alert "“Example” Would Like to Access Photos"');
    });
  });

  it("clips hidden rows but keeps the rest of the list", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            identifier: "list",
            elementType: 26,
            frame: frame(0, 0.2, 1, 0.2),
          },
          { index: 2, parentIndex: 1, label: "Row 1", frame: frame(0, 0.2, 1, 0.1) },
          { index: 3, parentIndex: 1, label: "Row 2", frame: frame(0, 0.5, 1, 0.1) },
        ])
      )
    );
    expect(leaves(tree)).toEqual(["Row 1", "list"]);
    const list = tree.children[1]!;
    expect(list.scrollable).toBe(true);
    // Scrolled-out text must not hoist.
    expect(list.subtreeText).toBe("Row 1");
  });

  /**
   * A web view scrolled five screens down, as WebKit reports it (measured on
   * iOS 26.5 and 27): a screen-sized node at the top of the page, far above the
   * web view, holds the document, which covers the whole page. `container`
   * is the element type of the scroller that holds it: 58 is a WebView.
   */
  function scrolledPage(container: number, extra: AXTreeNode[] = []): AXTreeNode[] {
    return [
      app,
      { index: 1, parentIndex: 0, elementType: container, frame: frame(0, 0.11, 1, 0.89) },
      { index: 2, parentIndex: 1, frame: frame(0, -5.15, 1, 0.886) },
      { index: 3, parentIndex: 2, frame: frame(0, -5.15, 1, 10.49) },
      { index: 4, parentIndex: 3, label: "Paragraph 10", frame: frame(0.04, -4, 0.23, 0.03) },
      { index: 5, parentIndex: 3, label: "Paragraph 155", frame: frame(0.04, 0.35, 0.23, 0.03) },
      // position: fixed, at the top of the web view.
      { index: 6, parentIndex: 3, label: "Fixed banner", frame: frame(0, 0.12, 0.23, 0.02) },
      // A block on the screen, but above the web view, with a fixed child in it.
      { index: 7, parentIndex: 3, label: "Top block", frame: frame(0, 0.02, 1, 0.05) },
      { index: 8, parentIndex: 7, label: "Fixed in block", frame: frame(0, 0.95, 0.24, 0.02) },
      ...extra,
    ];
  }

  it("keeps the on-screen content of a scrolled web view, and only that", () => {
    const tree = adaptIosUiTreeForFlows(adaptAxTree(reply(scrolledPage(58))));

    expect(leaves(tree)).toEqual(["Paragraph 155", "Fixed banner", "Fixed in block", "AXGroup"]);
    expect(findAll(tree, { text: "Top block" })).toEqual([]);
    expect(evaluateCondition("visible", undefined, findAll(tree, { text: "Paragraph 155" }))).toBe(
      true
    );
    const webView = tree.children.at(-1)!;
    expect(webView.scrollable).toBe(true);
    expect(webView.subtreeText).toBe("Paragraph 155 Fixed banner Fixed in block");
  });

  it("still removes what a native scroller has scrolled away, with its subtree", () => {
    // The same shape in a ScrollView (46): today's rule, frames there nest.
    const tree = adaptIosUiTreeForFlows(adaptAxTree(reply(scrolledPage(46))));

    expect(leaves(tree)).toEqual(["AXGroup"]);
    expect(tree.children[0]!.subtreeText).toBeUndefined();
  });

  it("removes a web scroller outside the web view with its subtree, as it clips its content", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply(
          scrolledPage(58, [
            // An `overflow: auto` panel above the web view whose content runs
            // past the panel's bottom, across the web view's top edge.
            { index: 9, parentIndex: 3, elementType: 46, frame: frame(0, 0.02, 1, 0.05) },
            { index: 10, parentIndex: 9, label: "Panel row", frame: frame(0, 0.05, 1, 0.1) },
          ])
        )
      )
    );

    expect(findAll(tree, { text: "Panel row" })).toEqual([]);
    expect(findAll(tree, { text: "Paragraph 155" })).toHaveLength(1);
  });

  it("keeps covered web content in place, checked as in place", () => {
    const nodes = scrolledPage(58).map((n) =>
      n.index === 7 || n.index === 8 ? { ...n, covered: true } : n
    );
    const tree = adaptIosUiTreeForFlows(adaptAxTree(reply(nodes)));

    expect(findAll(tree, { text: "Fixed in block" })[0]).toMatchObject({
      coveredBy: "an alert, sheet or popover",
      coverWindow: true,
    });
    expect(findAll(tree, { text: "Top block" })).toEqual([]);
    expect(findAll(tree, { text: "Paragraph 155" })[0]!.coveredBy).toBeUndefined();
  });

  it("hides what an overflow: hidden block above the web view clips, but keeps its fixed child", () => {
    // Measured on iOS 26.5: an `overflow: hidden` block scrolled away above the
    // web view, with an absolutely positioned button that it clips. WebKit
    // reports the button where it is laid out, on screen, as it reports the
    // fixed child of "Top block"; only AX's visibility tells them apart.
    const nodes = scrolledPage(58, [
      { index: 9, parentIndex: 3, label: "Clip box", frame: frame(0.04, -5.02, 0.92, 0.05) },
      {
        index: 10,
        parentIndex: 9,
        label: "Clipped button",
        frame: frame(0.04, 0.46, 0.25, 0.05),
        obscured: true,
      },
    ]);
    const tree = adaptIosUiTreeForFlows(adaptAxTree(reply(nodes, { treeVersion: 4 })));
    const matches = (text: string) => findAll(tree, { text });

    expect(evaluateCondition("hidden", undefined, matches("Clipped button"))).toBe(true);
    expect(evaluateCondition("visible", undefined, matches("Fixed in block"))).toBe(true);
    expect(tree.children.at(-1)!.subtreeText).toBe("Paragraph 155 Fixed banner Fixed in block");
  });

  it("leaves web content the frames alone keep, even when AX finds it obscured", () => {
    // A page that is not scrolled: nothing in it is outside the web view, so the
    // frames are trusted and the flatten keeps what it kept before the flag, a
    // paragraph under a fixed banner included.
    const nodes: AXTreeNode[] = [
      app,
      { index: 1, parentIndex: 0, elementType: 58, frame: frame(0, 0.11, 1, 0.89) },
      { index: 2, parentIndex: 1, frame: frame(0, 0.11, 1, 2) },
      {
        index: 3,
        parentIndex: 2,
        label: "Paragraph 0",
        frame: frame(0.04, 0.12, 0.23, 0.03),
        obscured: true,
      },
    ];
    const tree = adaptIosUiTreeForFlows(adaptAxTree(reply(nodes, { treeVersion: 4 })));

    expect(leaves(tree)).toEqual(["Paragraph 0", "AXGroup"]);
  });

  it("clamps frames to the screen, drops the value of a password and keeps states", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            label: "Password",
            value: "•••",
            traits: ["textEntry", "secureTextEntry", "isEditing"],
            frame: frame(-0.1, 0.3, 1.2, 0.05),
          },
          {
            index: 2,
            parentIndex: 0,
            label: "Wi-Fi",
            value: "1",
            traits: ["toggleButton", "notEnabled", "selected"],
            frame: frame(0.8, 0.4, 0.15, 0.05),
          },
          // Entirely off screen: no leaf.
          { index: 3, parentIndex: 0, label: "Gone", frame: frame(1.2, 0.4, 0.5, 0.05) },
          // An empty input shows its placeholder as its value, as describe prints it.
          {
            index: 4,
            parentIndex: 0,
            label: "Display name",
            value: "e.g. Alice Lastname",
            placeholder: "e.g. Alice Lastname",
            hintShowing: true,
            traits: ["textEntry"],
            frame: frame(0.1, 0.6, 0.8, 0.05),
          },
        ])
      )
    );
    const [password, toggle, empty] = tree.children;
    expect(tree.children).toHaveLength(3);
    expect(empty).toMatchObject({ label: "Display name", value: "e.g. Alice Lastname" });
    expect(password).toMatchObject({
      role: "AXTextField",
      label: "Password",
      password: true,
      focused: true,
      frame: frame(0, 0.3, 1, 0.05),
    });
    expect(password!.value).toBeUndefined();
    expect(toggle).toMatchObject({
      role: "AXSwitch",
      checked: true,
      disabled: true,
      selected: true,
    });
  });

  it("keeps an empty secure field's placeholder as its text, never a typed secret", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            value: "Email",
            placeholder: "Email",
            hintShowing: true,
            traits: ["textEntry"],
            elementType: 49,
            frame: frame(0.1, 0.3, 0.8, 0.05),
          },
          {
            index: 2,
            parentIndex: 0,
            value: "Password",
            placeholder: "Password",
            hintShowing: true,
            traits: ["textEntry", "secureTextEntry"],
            elementType: 50,
            frame: frame(0.1, 0.4, 0.8, 0.05),
          },
          {
            index: 3,
            parentIndex: 0,
            value: "••••",
            placeholder: "PIN",
            traits: ["textEntry", "secureTextEntry"],
            elementType: 50,
            frame: frame(0.1, 0.5, 0.8, 0.05),
          },
        ])
      )
    );
    expect(selectorToFrame(tree, { text: "Email" })).toEqual(frame(0.1, 0.3, 0.8, 0.05));
    expect(selectorToFrame(tree, { text: "Password" })).toEqual(frame(0.1, 0.4, 0.8, 0.05));
    const filled = tree.children[2]!;
    expect(filled.password).toBe(true);
    expect(filled.value).toBeUndefined();
  });

  it("marks the text a filled field holds, never a placeholder or a value that is not typed", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            value: "Paris",
            placeholder: "Search",
            traits: ["textEntry", "isEditing"],
            frame: frame(0.05, 0.12, 0.9, 0.04),
          },
          {
            index: 2,
            parentIndex: 0,
            value: "Search",
            placeholder: "Search",
            hintShowing: true,
            traits: ["textEntry"],
            frame: frame(0.05, 0.2, 0.9, 0.04),
          },
          {
            index: 3,
            parentIndex: 0,
            label: "Volume",
            value: "50%",
            traits: ["adjustable"],
            frame: frame(0.05, 0.3, 0.9, 0.04),
          },
          {
            index: 4,
            parentIndex: 0,
            label: "Paris",
            traits: ["button"],
            frame: frame(0.05, 0.4, 0.9, 0.064),
          },
        ])
      )
    );
    const [filled, empty, slider] = tree.children;
    expect(filled).toMatchObject({ value: "Paris", typedValue: true });
    expect(empty).toMatchObject({ value: "Search" });
    expect(empty!.typedValue).toBeUndefined();
    expect(slider!.typedValue).toBeUndefined();
    // The row gets the tap; a type step's into still finds the field.
    expect(selectorToFrame(tree, { text: "Paris" })).toEqual(frame(0.05, 0.4, 0.9, 0.064));
    expect(selectorToFrame(tree, { text: "Paris" }, true)).toEqual(frame(0.05, 0.12, 0.9, 0.04));
    // Its placeholder still names an empty field; a value that is not typed still matches.
    expect(selectorToFrame(tree, { text: "Search" })).toEqual(frame(0.05, 0.2, 0.9, 0.04));
    expect(findAll(tree, { text: "50%" })).toEqual([slider]);
    // The field still matches by its role, and a regex is held to the same rule.
    expect(findAll(tree, { role: "AXTextField", textMatches: "^Par" })).toEqual([]);
    expect(findAll(tree, { role: "AXTextField" })).toEqual([filled, empty]);
  });

  it("drops a scroll indicator from the leaves and the hoisted text, but keeps sliders", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          { index: 1, parentIndex: 0, elementType: 26, frame: frame(0, 0.1, 1, 0.8) },
          {
            index: 2,
            parentIndex: 1,
            label: "Haptic Feedback",
            traits: ["staticText"],
            elementType: 48,
            frame: frame(0.09, 0.2, 0.3, 0.03),
          },
          // UIKit's indicator: an unnamed adjustable element in the scroller.
          {
            index: 3,
            parentIndex: 1,
            label: "Vertical scroll bar, 3 pages",
            value: "0%",
            traits: ["adjustable"],
            elementType: 0,
            frame: frame(0.918, 0.133, 0.075, 0.7),
          },
          { index: 4, parentIndex: 3, elementType: 0, frame: frame(0.985, 0.136, 0.007, 0.4) },
          // A slider in a row of the list.
          { index: 5, parentIndex: 1, elementType: 75, frame: frame(0.05, 0.3, 0.9, 0.06) },
          {
            index: 6,
            parentIndex: 5,
            label: "Volume",
            value: "50%",
            traits: ["adjustable"],
            elementType: 0,
            frame: frame(0.1, 0.31, 0.8, 0.04),
          },
          // Sliders placed in the scroller itself: a UISlider, and a custom
          // control with a second trait.
          {
            index: 7,
            parentIndex: 1,
            label: "Brightness",
            value: "20%",
            traits: ["adjustable"],
            elementType: 33,
            frame: frame(0.1, 0.4, 0.8, 0.04),
          },
          {
            index: 8,
            parentIndex: 1,
            label: "Contrast",
            value: "70%",
            traits: ["adjustable", "notEnabled"],
            elementType: 0,
            frame: frame(0.1, 0.5, 0.8, 0.04),
          },
          // An app's own adjustable view with an id, of the indicator's shape.
          {
            index: 9,
            parentIndex: 1,
            identifier: "rating",
            label: "Rating",
            value: "3 stars",
            traits: ["adjustable"],
            elementType: 0,
            frame: frame(0.1, 0.6, 0.8, 0.04),
          },
        ])
      )
    );
    expect(leaves(tree)).toEqual([
      "Haptic Feedback",
      "Volume",
      "Brightness",
      "Contrast",
      "Rating",
      "AXGroup",
    ]);
    expect(tree.children.filter((c) => c.role === "AXAdjustable").map((c) => c.label)).toEqual([
      "Volume",
      "Brightness",
      "Contrast",
      "Rating",
    ]);
    const list = tree.children.find((c) => c.scrollable)!;
    // The rating's id shields its text from the scroller.
    expect(list.subtreeText).toBe("Haptic Feedback Volume 50% Brightness 20% Contrast 70%");
  });

  it("reads a switch row's text without the switch's 0/1 state", () => {
    // Settings > Keyboards: a toggle row (id, label, value) over a title and
    // the switch itself, which carries only the value.
    const settings = (value: "0" | "1") =>
      adaptIosUiTreeForFlows(
        adaptAxTree(
          reply([
            app,
            {
              index: 1,
              parentIndex: 0,
              identifier: "KeyboardVisceral",
              label: "Haptic Feedback",
              value,
              traits: ["button", "staticText", "toggleButton"],
              elementType: 40,
              frame: frame(0.05, 0.4, 0.9, 0.06),
            },
            {
              index: 2,
              parentIndex: 1,
              identifier: "KeyboardVisceral",
              label: "Haptic Feedback",
              traits: ["button", "staticText"],
              elementType: 9,
              frame: frame(0.09, 0.41, 0.3, 0.04),
            },
            {
              index: 3,
              parentIndex: 1,
              value,
              traits: ["button", "toggleButton"],
              elementType: 40,
              frame: frame(0.76, 0.41, 0.16, 0.04),
            },
          ])
        )
      );
    for (const value of ["0", "1"] as const) {
      const tree = settings(value);
      const row = findAll(tree, { identifier: "KeyboardVisceral", role: "AXSwitch" });
      expect(row).toHaveLength(1);
      expect(row[0]!.subtreeText).toBe("Haptic Feedback");
      expect(evaluateCondition("text", "Haptic Feedback", row, "equals")).toBe(true);
      // The state stays readable on the row and on the bare switch.
      expect(evaluateCondition("text", `Haptic Feedback ${value}`, row, "equals")).toBe(true);
      const bare = tree.children.filter((c) => c.role === "AXSwitch" && !c.identifier);
      expect(evaluateCondition("text", value, bare, "equals")).toBe(true);
    }
  });

  it("keeps the system keyboard's key text, so a describe-copied key selector hits the key", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            label: "Continue to next step",
            traits: ["button"],
            elementType: 9,
            frame: frame(0.05, 0.5, 0.9, 0.06),
          },
          {
            index: 2,
            parentIndex: 0,
            // The system keyboard (XCUIElementTypeKeyboard), as iOS 26 reports it.
            identifier: "UIKeyboardLayoutStar Preview",
            elementType: 19,
            frame: frame(0, 0.6, 1, 0.4),
          },
          {
            index: 3,
            parentIndex: 2,
            label: "Typing Predictions",
            elementType: 0,
            frame: frame(0, 0.6, 1, 0.05),
          },
          {
            index: 4,
            parentIndex: 2,
            label: "next",
            identifier: "Next:",
            traits: ["button", "keyboardKey"],
            elementType: 20,
            frame: frame(0.75, 0.9, 0.24, 0.05),
          },
          {
            index: 5,
            parentIndex: 2,
            label: "e",
            traits: ["keyboardKey"],
            elementType: 20,
            frame: frame(0.21, 0.7, 0.1, 0.05),
          },
        ])
      )
    );
    // Dropping the keys' text sent `text: e` to "Typing Predictions" by substring.
    expect(findAll(tree, { text: "e" }).map((n) => n.frame)).toContainEqual(
      frame(0.21, 0.7, 0.1, 0.05)
    );
    // An app button containing the word ranks before the return key that matches
    // it exactly; the key's id reaches the key.
    expect(selectorToFrame(tree, { text: "next" })).toEqual(frame(0.05, 0.5, 0.9, 0.06));
    expect(selectorToFrame(tree, { identifier: "Next:" })).toEqual(frame(0.75, 0.9, 0.24, 0.05));
    expect(selectorToFrame(tree, { text: "Continue to next step" })).toEqual(
      frame(0.05, 0.5, 0.9, 0.06)
    );
  });

  it("marks every leaf of the window holding the Keyboard element, none of the app's window", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          { index: 1, parentIndex: 0, elementType: 4, frame: frame(0, 0, 1, 1) },
          { index: 2, parentIndex: 1, label: "Done", frame: frame(0, 0.1, 1, 0.1) },
          { index: 3, parentIndex: 0, elementType: 4, frame: frame(0, 0.6, 1, 0.4) },
          // A prediction cell beside the Keyboard element, not inside it.
          { index: 4, parentIndex: 3, label: "The", frame: frame(0, 0.6, 0.3, 0.05) },
          { index: 5, parentIndex: 3, elementType: 19, frame: frame(0, 0.65, 1, 0.35) },
          { index: 6, parentIndex: 5, label: "q", elementType: 20, frame: frame(0, 0.9, 1, 0.1) },
        ])
      )
    );
    expect(leaves(tree)).toEqual(["Done", "The", "q"]);
    expect(tree.children.map((c) => c.keyboard)).toEqual([undefined, true, true]);
  });

  // Documented in reference/e2e-yaml.mdx.
  it("reads an empty text field as empty only without a label or a placeholder, so '^$' passes there", () => {
    const field = (index: number, id: string, extra: Partial<AXTreeNode>): AXTreeNode => ({
      index,
      parentIndex: 0,
      identifier: id,
      traits: ["textEntry"],
      elementType: 49,
      frame: frame(0.1, index * 0.1, 0.8, 0.05),
      ...extra,
    });
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          field(1, "plain", {}),
          field(2, "hinted", { value: "Required", placeholder: "Required", hintShowing: true }),
          field(3, "labelled", { label: "Email" }),
          field(4, "filled", { value: "Rex" }),
        ])
      )
    );
    const emptyPasses = (id: string) =>
      evaluateCondition("text", "^$", findAll(tree, { identifier: id }), "matches");
    expect(emptyPasses("plain")).toBe(true);
    expect(emptyPasses("hinted")).toBe(false);
    expect(emptyPasses("labelled")).toBe(false);
    expect(emptyPasses("filled")).toBe(false);
    expect(
      evaluateCondition("text", "Required", findAll(tree, { identifier: "hinted" }), "equals")
    ).toBe(true);
  });

  // Documented in reference/e2e-yaml.mdx.
  it("never reads a secure field as empty, and keeps its label and placeholder out of a container", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            identifier: "pin",
            value: "••••",
            traits: ["textEntry", "secureTextEntry"],
            elementType: 50,
            frame: frame(0.1, 0.1, 0.8, 0.05),
          },
          { index: 2, parentIndex: 0, identifier: "form", frame: frame(0, 0.3, 1, 0.2) },
          {
            index: 3,
            parentIndex: 2,
            label: "Password",
            value: "••••",
            traits: ["textEntry", "secureTextEntry"],
            elementType: 50,
            frame: frame(0.1, 0.32, 0.8, 0.05),
          },
          {
            index: 4,
            parentIndex: 2,
            placeholder: "Code",
            value: "Code",
            hintShowing: true,
            traits: ["textEntry", "secureTextEntry"],
            elementType: 50,
            frame: frame(0.1, 0.4, 0.8, 0.05),
          },
        ])
      )
    );
    const pin = findAll(tree, { identifier: "pin" });
    expect(pin[0]!.value).toBeUndefined();
    expect(nodeText(pin[0]!)).toBe("");
    expect(evaluateCondition("text", "^$", pin, "matches")).toBe(false);
    expect(evaluateCondition("text", "^[^@]*$", pin, "matches")).toBe(false);
    expect(
      evaluateCondition("text", "Password", findAll(tree, { text: "Password" }), "equals")
    ).toBe(true);
    expect(evaluateCondition("text", "^$", findAll(tree, { identifier: "form" }), "matches")).toBe(
      true
    );
  });

  // Documented in reference/e2e-yaml.mdx.
  it("reads a container whose text is all off screen, scrolled out, behind an id or covered as empty", () => {
    const label = (index: number, parentIndex: number, text: string, y: number, x = 0.1) => ({
      index,
      parentIndex,
      label: text,
      traits: ["staticText"],
      elementType: 48,
      frame: frame(x, y, 0.3, 0.04),
    });
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          { index: 1, parentIndex: 0, identifier: "shown", frame: frame(0, 0.05, 1, 0.08) },
          label(2, 1, "Here", 0.06),
          { index: 3, parentIndex: 0, identifier: "offscreen", frame: frame(0, 0.15, 1, 0.08) },
          label(4, 3, "Gone", 0.16, 1.2),
          {
            index: 5,
            parentIndex: 0,
            identifier: "list",
            elementType: 46,
            frame: frame(0, 0.25, 1, 0.1),
          },
          label(6, 5, "Below the fold", 0.5),
          { index: 7, parentIndex: 0, identifier: "outer", frame: frame(0, 0.6, 1, 0.08) },
          { index: 8, parentIndex: 7, identifier: "inner", frame: frame(0, 0.6, 1, 0) },
          label(9, 8, "Inner", 0.61),
          {
            index: 10,
            parentIndex: 0,
            identifier: "card",
            covered: true,
            frame: frame(0, 0.7, 1, 0.08),
          },
          label(11, 10, "Under the sheet", 0.71),
          label(12, 0, "Delete?", 0.85),
        ])
      )
    );
    const emptyPasses = (id: string) =>
      evaluateCondition("text", "^$", findAll(tree, { identifier: id }), "matches");
    expect(emptyPasses("shown")).toBe(false);
    for (const id of ["offscreen", "list", "outer", "card"]) expect(emptyPasses(id)).toBe(true);
  });
});

describe("queryIosSimulatorFlowTree", () => {
  const screen = (extra: Partial<AXTreeResponse> = {}) =>
    reply(
      [
        { index: 0, label: "App", bundleId: "com.example.app" },
        {
          index: 1,
          parentIndex: 0,
          label: "Continue",
          traits: ["button"],
          frame: frame(0, 0.5, 1, 0.1),
        },
      ],
      extra
    );

  it("reads the ax-service tree as source ax-service with the screen size", async () => {
    const data = await queryIosSimulatorFlowTree(registryWith(screen()), device);
    expect(data.source).toBe("ax-service");
    expect(data.screen).toEqual({ width: 402, height: 874 });
    expect(data.tree.children.map((c) => c.label)).toEqual(["Continue"]);
  });

  it("turns the frames and the screen size into the UI's upright space", async () => {
    // landscapeRight: the native point (x, y) is the UI point (y, 1 - x).
    const data = await queryIosSimulatorFlowTree(
      registryWith(screen({ interfaceOrientation: "landscapeRight" })),
      device
    );
    expect(data.tree.children[0]!.frame).toEqual(frame(0.5, 0, 0.1, 1));
    expect(data.screen).toEqual({ width: 874, height: 402 });
    // Nothing downstream turns the frames again.
    expect(data).not.toHaveProperty("uiOrientation");
    // A settle turns the points it asks about back with it.
    expect(data.interfaceOrientation).toBe("landscapeRight");
  });

  it("notes the interface orientation it read, so the next touch need not ask", async () => {
    __resetUiOrientationForTests();
    try {
      await queryIosSimulatorFlowTree(
        registryWith(screen({ interfaceOrientation: "landscapeLeft" })),
        device
      );
      // No orientation source is wired in a unit test: only the note answers.
      expect(await readUiOrientation(UDID)).toEqual({
        orientation: "landscapeLeft",
        nativeScreen: { width: 402, height: 874 },
      });
    } finally {
      __resetUiOrientationForTests();
    }
  });

  it("fails a pinned read when another app is in the foreground", async () => {
    await expect(
      queryIosSimulatorFlowTree(
        registryWith(screen({ foregroundApp: "com.apple.springboard" })),
        device,
        {
          bundleId: "com.example.app",
        }
      )
    ).rejects.toThrow(
      /com\.example\.app is not the foreground app .*com\.apple\.springboard is.*crashed/
    );
    // A read that names no foreground app cannot show the pinned app is in front.
    await expect(
      queryIosSimulatorFlowTree(registryWith(screen({ foregroundApp: undefined })), device, {
        bundleId: "com.example.app",
      })
    ).rejects.toThrow(/com\.example\.app is not the foreground app .*\(no app is\)/);
  });

  it("names the update remedy when the daemon predates tree, the foreground app or the orientation", async () => {
    const old = new FailureError("ax-service predates `tree`; update argent", {
      error_code: FAILURE_CODES.AX_TREE_UNSUPPORTED,
      failure_stage: "ax_service_tree",
      failure_area: "tool_server",
      error_kind: "unknown",
    });
    await expect(queryIosSimulatorFlowTree(registryWith(old), device)).rejects.toThrow(
      /predates `tree`.*update argent.*argent server stop/
    );
    await expect(
      readIosSimulatorUiTree(
        registryWith(screen({ treeVersion: 1, foregroundApp: undefined })),
        device
      )
    ).rejects.toThrow(/names no foreground app.*update argent/);
    // treeVersion 2 names the foreground app but not the interface orientation.
    const err = await queryIosSimulatorFlowTree(
      registryWith(screen({ treeVersion: 2, interfaceOrientation: undefined })),
      device
    ).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.AX_TREE_UNSUPPORTED);
    expect((err as Error).message).toMatch(
      /names no foreground app or interface orientation\. .*update argent.*argent server stop/
    );
  });

  it("names boot-device when the service cannot be reached and the settle remedy on a timeout", async () => {
    const dead = {
      resolveService: vi.fn(async () => {
        throw new Error("simulator not booted");
      }),
    };
    await expect(queryIosSimulatorFlowTree(dead as unknown as Registry, device)).rejects.toThrow(
      /could not be read: simulator not booted\. Boot the simulator with `boot-device`/
    );
    const slow = new FailureError("ax-service query timed out: tree", {
      error_code: FAILURE_CODES.AX_QUERY_TIMEOUT,
      failure_stage: "ax_service_query",
      failure_area: "tool_server",
      error_kind: "timeout",
    });
    await expect(queryIosSimulatorFlowTree(registryWith(slow), device)).rejects.toThrow(
      /timed out.*took too long to read/
    );
  });

  it("does not prescribe a reboot when the accessibility service crashed", async () => {
    // A reboot starts the same binary into the same crash.
    const crash = axDaemonExitError({ code: null, signal: "SIGSEGV" }, "connected");
    const err = await queryIosSimulatorFlowTree(registryWith(crash), device).catch(
      (e: unknown) => e
    );
    expect((err as Error).message).toContain("could not be read: ax-service crashed with SIGSEGV.");
    expect((err as Error).message).toContain("run the e2e test again");
    expect((err as Error).message).toContain("rebooting the simulator");
    expect((err as Error).message).not.toContain("Boot the simulator");
  });

  it("returns a walk the service cut short, flagged truncated", async () => {
    const data = await queryIosSimulatorFlowTree(registryWith(screen({ truncated: true })), device);
    expect(data.truncated).toBe(true);
    expect(leaves(data.tree)).toEqual(["Continue"]);
    expect((await queryIosSimulatorFlowTree(registryWith(screen()), device)).truncated).toBe(
      undefined
    );
  });

  it("is not truncated by a cut of the app under a system alert, whose every element is covered", async () => {
    const data = await queryIosSimulatorFlowTree(
      registryWith(screen({ alertVisible: true, coveredTruncated: true })),
      device
    );
    expect(data.truncated).toBeUndefined();
  });

  it("refuses a blind read, naming the boot remedy on a simulator without the pre-boot accessibility settings", async () => {
    const empty = reply([{ index: 0, label: "App", bundleId: "com.example.app" }]);
    await expect(queryIosSimulatorFlowTree(registryWith(empty, true), device)).rejects.toThrow(
      /is empty: argent could not verify the simulator's pre-boot accessibility settings.*boot-device/
    );
    await expect(queryIosSimulatorFlowTree(registryWith(empty), device)).rejects.toThrow(
      /is empty: the foreground app \(com\.example\.app\) exposes no accessible elements.*restart-app/
    );
  });

  const pinned = { bundleId: "com.example.app" };
  const DIALOG_HINT =
    "Argent could not verify this simulator's pre-boot accessibility settings, so a system " +
    "dialog on the screen can hide the app from the tree. If a dialog is on the screen, boot " +
    "the simulator with `boot-device` (`force: true`), then run the e2e test again.";

  it("names a hiding dialog only on a degraded read that names no foreground app", async () => {
    const message = (tree: AXTreeResponse, degraded: boolean) =>
      queryIosSimulatorFlowTree(registryWith(tree, degraded), device, pinned).then(
        () => "",
        (e: unknown) => (e as Error).message
      );
    const blind = await message(screen({ foregroundApp: undefined }), true);
    expect(blind).toMatch(/\(no app is\)\. .*restarts the app\)\. Argent could not verify/);
    expect(blind.endsWith(DIALOG_HINT)).toBe(true);
    // Another app in front is named, so no dialog hides the pinned one.
    const springboard = await message(screen({ foregroundApp: "com.apple.springboard" }), true);
    expect(springboard).toMatch(/com\.apple\.springboard is/);
    expect(springboard).not.toMatch(/pre-boot|boot-device/);
    // With the settings in place, no dialog hides the app.
    const verified = await message(screen({ foregroundApp: undefined }), false);
    expect(verified).toMatch(/\(no app is\)/);
    expect(verified).not.toMatch(/pre-boot|boot-device/);
  });

  it.each([
    ["the daemon disconnected", () => daemonError("ax-service daemon disconnected")],
    [
      "the daemon was killed",
      () => axDaemonExitError({ code: null, signal: "SIGKILL" }, "connected"),
    ],
    [
      "the daemon is not connected",
      () => daemonError("ax-service not connected", FAILURE_CODES.AX_QUERY_FAILED),
    ],
    // As the registry rejects a resolve while the service tears down.
    [
      "the service is terminating",
      () =>
        new ServiceInitializationError(`AXService:${UDID}`, "Service is currently terminating", {
          cause: new FailureError("Service is currently terminating", {
            error_code: FAILURE_CODES.REGISTRY_SERVICE_TERMINATING,
            failure_stage: "registry_service_terminating",
            failure_area: "registry",
            error_kind: "unknown",
          }),
        }),
    ],
  ])("tells a test to run again, not to reboot, when %s", async (_label, make) => {
    const err = make();
    await expect(queryIosSimulatorFlowTree(registryWith(err), device)).rejects.toThrow(
      `the accessibility tree of ${UDID} could not be read: ${err.message}. ${STOPPED_REMEDY}`
    );
  });

  it("names boot-device for an RPC error of the daemon's own, which shares the not-connected code", async () => {
    const err = await failed(
      queryIosSimulatorFlowTree(
        registryWith(daemonError("no such element", FAILURE_CODES.AX_QUERY_FAILED)),
        device
      )
    );
    expect(err.message).toMatch(/could not be read: no such element\. .*`boot-device`/);
    expect(err.message).not.toContain("stopped");
  });

  it.each([
    [
      "the provider withheld ax-service",
      () =>
        new FailureError(
          "ax-service is not available on 'iPhone 16 Pro': Acme IDE did not grant the 'ax-service' capability for this device.",
          {
            error_code: FAILURE_CODES.EXTERNAL_DEVICE_CAPABILITY_DENIED,
            error_kind: "unsupported",
            failure_area: "tool_server",
            failure_stage: "external_device_capability_gate",
          }
        ),
    ],
    [
      "the provider withdrew the device",
      () =>
        new FailureError("Acme IDE no longer offers this device", {
          error_code: FAILURE_CODES.EXTERNAL_DEVICE_UNAVAILABLE,
          error_kind: "not_found",
          failure_area: "tool_server",
          failure_stage: "external_device_lookup",
        }),
    ],
    [
      "the TCP binary is not built",
      () => new Error("TCP-transport binary not found: /x/bin/tcp/ax-service. Set it."),
    ],
    [
      "the TCP dylib is not built",
      () => new Error("TCP-transport dylib not found: /x/dylibs/tcp/ax.dylib. Set it."),
    ],
  ])("adds no remedy to an error that names its own when %s", async (_label, make) => {
    const err = make();
    const thrown = await failed(queryIosSimulatorFlowTree(registryWith(err), device));
    // One period, also after an error that ends with its own.
    expect(thrown.message).toBe(
      `the accessibility tree of ${UDID} could not be read: ${err.message.replace(/\.$/, "")}.`
    );
    expect(thrown.message).not.toContain("..");
  });

  describe("a start that failed in the real ax-service factory", () => {
    // Its own udid prefix: the factory binds /tmp/ax-<first 8 chars>.sock.
    const START_UDID = "5EED0000-2000-4000-8000-000000002000";
    const startDevice = { platform: "ios", id: START_UDID, kind: "simulator" } as DeviceInfo;

    afterEach(() => {
      prefsEnabled = true;
      spawnFailure = "throws";
    });

    // The process error of a failed start carries the code of a daemon that
    // stopped, but the start is what failed: it gets the start's remedy.
    it.each([
      [true, /The accessibility service did not start\. Run the e2e test again, and if it fails/],
      [false, /Boot the simulator with `boot-device`/],
    ])(
      "with a spawn that emits an error before it connects, settings in place: %s",
      async (enabled, remedy) => {
        prefsEnabled = enabled;
        spawnFailure = "emits-error";
        const registry = new Registry();
        registry.registerBlueprint(axServiceBlueprint);
        try {
          const err = await failed(queryIosSimulatorFlowTree(registry, startDevice));
          expect(err.message).toContain(`[AXService:${START_UDID}] spawn EACCES`);
          expect(err.message).toMatch(remedy);
          expect(err.message).not.toContain("The accessibility service stopped");
        } finally {
          await registry.dispose();
        }
      }
    );

    it.each([
      [true, /The accessibility service did not start\. Run the e2e test again, and if it fails/],
      [false, /Boot the simulator with `boot-device`/],
    ])("with the pre-boot settings in place: %s", async (enabled, remedy) => {
      prefsEnabled = enabled;
      const registry = new Registry();
      registry.registerBlueprint(axServiceBlueprint);
      try {
        const err = await failed(queryIosSimulatorFlowTree(registry, startDevice));
        expect(err.message).toContain(
          `the accessibility tree of ${START_UDID} could not be read: ` +
            `[AXService:${START_UDID}] ax-service binary not found`
        );
        expect(err.message).toMatch(remedy);
        if (enabled) expect(err.message).not.toMatch(/boot-device/);
      } finally {
        await registry.dispose();
      }
    });
  });
});

const STOPPED_REMEDY =
  "The accessibility service stopped. Argent starts it again at the next read: run the e2e " +
  "test again. If it stops again, report the error.";

function daemonError(
  message: string,
  error_code: FailureCode = FAILURE_CODES.AX_DAEMON_PROCESS_ERROR
): FailureError {
  return new FailureError(message, {
    error_code,
    failure_stage: "ax_service_query",
    failure_area: "tool_server",
    error_kind: "subprocess",
  });
}

describe("the remedy on a device a provider supplies", () => {
  const PROVIDER_ID = "acme-3f2a9c";
  const extDevice = {
    platform: "ios",
    id: makeExternalId(PROVIDER_ID, UDID),
    kind: "simulator",
  } as DeviceInfo;
  const noReboot =
    "Argent cannot reboot this device: restart it from that application, then run the e2e test again.";
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "argent-flow-ios-tree-"));
    const descriptor = path.join(directory, "acme.json");
    fs.writeFileSync(
      descriptor,
      JSON.stringify({
        devices: [
          {
            capabilities: ["simctl", "ax-service"],
            kind: "simulator",
            name: "iPhone 16 Pro",
            nativeId: UDID,
            platform: "ios",
            state: "Booted",
          },
        ],
        id: PROVIDER_ID,
        name: "Acme IDE",
        schemaVersion: 1,
      })
    );
    __resetExternalDeviceCacheForTesting();
    process.env.ARGENT_DEVICE_PROVIDERS = descriptor;
    delete process.env.ARGENT_DISABLE_DEVICE_PROVIDERS;
  });

  afterEach(() => {
    delete process.env.ARGENT_DEVICE_PROVIDERS;
    process.env.ARGENT_DISABLE_DEVICE_PROVIDERS = "1";
    fs.rmSync(directory, { force: true, recursive: true });
  });

  it.each([
    ["its ext: id", extDevice, "This device is provided by Acme IDE."],
    ["the raw udid it claims", device, "This device is supplied by Acme IDE."],
  ])("names the provider, not boot-device, through %s", async (_label, target, provider) => {
    const unknown = await failed(
      queryIosSimulatorFlowTree(registryWith(new Error("simulator not booted")), target)
    );
    expect(unknown.message).toBe(
      `the accessibility tree of ${target.id} could not be read: simulator not booted. ` +
        `${provider} ${noReboot}`
    );

    const empty = reply([{ index: 0, label: "App", bundleId: "com.example.app" }]);
    const blind = await failed(queryIosSimulatorFlowTree(registryWith(empty, true), target));
    expect(blind.message).toMatch(/is empty: argent could not verify/);
    expect(blind.message.endsWith(`${provider} ${noReboot}`)).toBe(true);

    const hidden = await failed(
      queryIosSimulatorFlowTree(
        registryWith(reply([], { foregroundApp: undefined }), true),
        target,
        { bundleId: "com.example.app" }
      )
    );
    expect(hidden.message).toMatch(/\(no app is\)/);
    expect(
      hidden.message.endsWith(
        `${provider} Argent could not verify its pre-boot accessibility settings, so a system ` +
          "dialog on the screen can hide the app from the tree. Argent cannot reboot this " +
          "device: restart it from that application."
      )
    ).toBe(true);

    for (const message of [unknown.message, blind.message, hidden.message]) {
      expect(message).not.toMatch(/boot-device/);
    }
  });

  it("still names the crash remedy, which does not depend on who owns the device", async () => {
    const crash = axDaemonExitError({ code: null, signal: "SIGSEGV" }, "connected");
    const err = await failed(queryIosSimulatorFlowTree(registryWith(crash), extDevice));
    expect(err.message).toContain("rebooting the simulator or restarting the tool-server");
    expect(err.message).not.toContain("Argent cannot reboot");
  });
});

describe("the quotable projection of the accessibility tree", () => {
  afterEach(() => __resetTypedSecretsForTesting());

  // A token field that capitalized what was typed, a label that shows the
  // token as typed, a read-only text view that shows it in its value, and an
  // empty field that shows its placeholder.
  const form = () =>
    reply([
      { index: 0, label: "App", bundleId: "com.example.app" },
      {
        index: 1,
        parentIndex: 0,
        identifier: "token",
        label: "Token",
        value: "Tok-review-4242",
        traits: ["textEntry"],
        elementType: 49,
        frame: frame(0.05, 0.1, 0.9, 0.05),
      },
      {
        index: 2,
        parentIndex: 0,
        identifier: "status",
        label: "Signed in with tok-review-4242",
        traits: ["staticText"],
        elementType: 48,
        frame: frame(0.05, 0.2, 0.9, 0.05),
      },
      {
        index: 3,
        parentIndex: 0,
        identifier: "echo",
        value: "tok-review-4242",
        traits: ["staticText"],
        elementType: 52,
        frame: frame(0.05, 0.3, 0.9, 0.05),
      },
      {
        index: 4,
        parentIndex: 0,
        identifier: "note",
        placeholder: "Required",
        value: "Required",
        hintShowing: true,
        traits: ["textEntry"],
        elementType: 49,
        frame: frame(0.05, 0.4, 0.9, 0.05),
      },
    ]);

  it("is absent on a device no secret was typed on", async () => {
    const data = await queryIosSimulatorFlowTree(registryWith(form()), device);
    expect(data.quotableTree).toBeUndefined();
  });

  it("withholds the text of every text input and names each typed value elsewhere", async () => {
    noteTypedSecrets(UDID, [{ name: "TOKEN", value: "tok-review-4242" }]);
    const data = await queryIosSimulatorFlowTree(registryWith(form()), device);
    const [field, status, echo, note] = data.tree.children;

    // The checks read the tree as it is.
    expect(field).toMatchObject({ label: "Token", value: "Tok-review-4242" });
    expect(status!.label).toBe("Signed in with tok-review-4242");
    // A quote reads a projection of the same shape, with no typed text in it.
    expect(data.quotableTree!.children).toHaveLength(data.tree.children.length);
    const quote = (node: DescribeNode | undefined) => quotedText(data, UDID, node!, nodeText);
    expect(quote(field)).toBe(`Token ${WITHHELD_INPUT_TEXT}`);
    expect(quote(status)).toBe("Signed in with {{secret:TOKEN}}");
    expect(quote(echo)).toBe("{{secret:TOKEN}}");
    // An empty field reads as its placeholder, which is withheld as well.
    expect(nodeText(note!)).toBe("Required");
    expect(quote(note)).toBe(WITHHELD_INPUT_TEXT);
    expect(JSON.stringify(data.quotableTree)).not.toMatch(/tok-review-4242/i);
  });
});

describe("covers in the runner tree", () => {
  afterEach(() => __resetTypedSecretsForTesting());

  /**
   * A registry whose ax-service answers `tree` with `response`, and whose
   * running native devtools library answers each hit-test point with
   * `answer`, or, without one, is too old to know the method.
   */
  function registryWithHit(
    response: AXTreeResponse,
    answer?: (point: unknown[]) => unknown,
    controls?: unknown[]
  ): { registry: Registry; points: unknown[][] } {
    const points: unknown[][] = [];
    const ax = { degraded: false, tree: async () => response };
    const api = {
      isConnected: () => true,
      queryViewHierarchy: async (_b: string, _m: string, params: { points: unknown[][] }) => {
        points.push(...params.points);
        if (!answer) throw new Error("Unsupported method: ViewHierarchy.hitTestPoints");
        return { results: params.points.map(answer), controls: controls ?? [] };
      },
    };
    const registry = {
      getServiceState: () => ServiceState.RUNNING,
      resolveService: vi.fn(async (urn: string) => (urn.startsWith("NativeDevtools") ? api : ax)),
    } as unknown as Registry;
    return { registry, points };
  }

  // A row whose center goes to a toast over it; the toast's label shows a typed token.
  const toastScreen = () =>
    reply([
      { index: 0, label: "App", bundleId: "com.example.app" },
      {
        index: 1,
        parentIndex: 0,
        identifier: "row",
        label: "Row",
        traits: ["button"],
        frame: frame(0, 0.8, 1, 0.07),
      },
      {
        index: 2,
        parentIndex: 0,
        identifier: "toast",
        label: "Saved tok-review-4242",
        traits: ["button"],
        frame: frame(0, 0.78, 1, 0.12),
      },
    ]);
  const toastAnswer = (point: unknown[]) =>
    point[2] === "row"
      ? {
          view: { cls: "UILabel" },
          owner: { cls: "ToastView", id: "toast", ax: true, f: [0, 0.78, 1, 0.12] },
        }
      : { self: true };

  it("gives a leaf the cover the hit test names, in the projection a result quotes too", async () => {
    noteTypedSecrets(UDID, [{ name: "TOKEN", value: "tok-review-4242" }]);
    const { registry } = registryWithHit(toastScreen(), toastAnswer);
    const data = await queryIosSimulatorFlowTree(registry, device);
    const [row, toast] = data.tree.children;

    expect(row!.coveredBy).toBe('AXButton "Saved tok-review-4242" id=toast');
    expect(toast!.coveredBy).toBeUndefined();
    // A failed step quotes the cover from the quotable projection.
    expect(quotedText(data, UDID, row!, (n) => n.coveredBy ?? "")).toBe(
      'AXButton "Saved {{secret:TOKEN}}" id=toast'
    );
    expect(evaluateCondition("visible", undefined, findAll(data.tree, { identifier: "row" }))).toBe(
      false
    );
  });

  it("is the tree of today when the app's library cannot answer", async () => {
    const { registry } = registryWithHit(toastScreen());
    const data = await queryIosSimulatorFlowTree(registry, device);
    const today = await queryIosSimulatorFlowTree(registryWith(toastScreen()), device);
    expect(data.tree).toEqual(today.tree);
    expect(JSON.stringify(data.tree)).not.toContain("coveredBy");
  });

  it("covers an app element where the keys draw, without the library, and asks it nothing about the keys", async () => {
    const screen = reply([
      { index: 0, label: "App", bundleId: "com.example.app" },
      { index: 1, parentIndex: 0, elementType: 4, frame: frame(0, 0, 1, 1) },
      { index: 2, parentIndex: 1, label: "Done", traits: ["button"], frame: frame(0, 0.1, 1, 0.1) },
      {
        index: 3,
        parentIndex: 1,
        label: "Send",
        traits: ["button"],
        frame: frame(0, 0.9, 1, 0.05),
      },
      { index: 4, parentIndex: 0, elementType: 4, frame: frame(0, 0.6, 1, 0.4) },
      { index: 5, parentIndex: 4, elementType: 19, frame: frame(0, 0.65, 1, 0.35) },
      { index: 6, parentIndex: 5, label: "q", elementType: 20, frame: frame(0, 0.9, 0.5, 0.1) },
      { index: 7, parentIndex: 5, label: "w", elementType: 20, frame: frame(0.5, 0.9, 0.5, 0.1) },
    ]);
    for (const { registry, points } of [
      { registry: registryWith(screen), points: [] },
      registryWithHit(screen, () => ({ self: true })),
    ]) {
      const data = await queryIosSimulatorFlowTree(registry, device);
      const cover = (text: string) => findAll(data.tree, { text })[0]!.coveredBy;
      expect(cover("Send")).toBe("the keyboard");
      expect(cover("Done")).toBeUndefined();
      expect(cover("q")).toBeUndefined();
      expect(points.map((p) => p[3])).not.toContain("q");
    }
  });

  // A notification banner over a UIKit button: the service lists it under a
  // last root of the system app. The app's hit test names the button at the
  // banner's center, as it does on a simulator.
  const bannerScreen = () =>
    reply([
      { index: 0, label: "App", bundleId: "com.example.app" },
      { index: 1, parentIndex: 0, elementType: 4, frame: frame(0, 0, 1, 1) },
      {
        index: 2,
        parentIndex: 1,
        identifier: "top",
        label: "Top",
        traits: ["button"],
        frame: frame(0, 0.07, 1, 0.1),
      },
      { index: 3, bundleId: "com.apple.springboard" },
      {
        index: 4,
        parentIndex: 3,
        identifier: "NotificationShortLookView",
        label: "APP, now, Banner title",
        frame: frame(0.02, 0.067, 0.96, 0.076),
      },
      {
        index: 5,
        parentIndex: 4,
        identifier: "NotificationTitle",
        label: "Banner title",
        traits: ["staticText"],
        frame: frame(0.18, 0.083, 0.67, 0.021),
      },
    ]);
  const topAnswer = () => ({
    view: { cls: "UIButton" },
    owner: { cls: "UIButton", id: "top", ax: true, f: [0, 0.07, 1, 0.1] },
  });

  it("covers an app element under a notification banner, and leaves the banner free", async () => {
    for (const { registry, points } of [
      { registry: registryWith(bannerScreen()), points: [] },
      registryWithHit(bannerScreen(), topAnswer),
    ]) {
      const data = await queryIosSimulatorFlowTree(registry, device);
      const title = findAll(data.tree, { text: "Banner title" });
      expect(title.length).toBeGreaterThan(0);
      expect(title.map((n) => n.coveredBy)).toEqual(title.map(() => undefined));
      expect(evaluateCondition("visible", undefined, title)).toBe(true);
      expect(findAll(data.tree, { identifier: "top" })[0]!.coveredBy).toBe(
        'AXGroup "APP, now, Banner title" id=NotificationShortLookView'
      );
      expect(points.map((p) => p[2])).not.toContain("NotificationTitle");
    }
  });

  it("takes an app element before a banner element that matches more exactly", async () => {
    const response = bannerScreen();
    response.nodes.push({
      index: 6,
      parentIndex: 1,
      identifier: "row",
      label: "Banner title, 2 new",
      traits: ["button"],
      frame: frame(0, 0.5, 1, 0.1),
    });
    const { tree } = await queryIosSimulatorFlowTree(registryWith(response), device);
    const pick = selectorToNode(tree, { text: "Banner title" });
    expect(pick?.identifier).toBe("row");
    expect(countedMatches(tree, { text: "Banner title" }, pick!)).toEqual([pick]);
    // With no app element to take, the banner's own text selects it.
    const { tree: alone } = await queryIosSimulatorFlowTree(registryWith(bannerScreen()), device);
    expect(selectorToNode(alone, { text: "Banner title" })?.identifier).toBe("NotificationTitle");
  });

  it("is a blind read when the app serves nothing under a banner", async () => {
    const response = bannerScreen();
    response.nodes = response.nodes.filter((n) => n.index === 0 || n.index >= 3);
    await expect(queryIosSimulatorFlowTree(registryWith(response), device)).rejects.toThrow(
      /the accessibility tree of .* is empty/
    );
  });

  describe("the controls the accessibility tree leaves out", () => {
    const app = () =>
      reply([
        { index: 0, label: "App", bundleId: "com.example.app" },
        {
          index: 1,
          parentIndex: 0,
          identifier: "postRow",
          label: "Post by Dan",
          traits: ["button"],
          frame: frame(0, 0.3, 1, 0.2),
        },
      ]);
    const zero = {
      kind: "absent",
      cls: "UIButton",
      id: "zeroBtn",
      label: "Zero Back tok-review-4242",
      traits: ["button"],
      f: [0.1, 0.1, 0.5, 0.05],
    };
    const reply_ = {
      kind: "nested",
      cls: "UIButton",
      label: "Reply",
      traits: ["button"],
      f: [0.6, 0.4, 0.3, 0.05],
    };

    it("are leaves after the tree's own, which a selector finds by id and by exact text", async () => {
      const { registry } = registryWithHit(app(), () => ({ self: true }), [zero, reply_]);
      const data = await queryIosSimulatorFlowTree(registry, device);

      expect(leaves(data.tree)).toEqual(["Post by Dan", "Zero Back tok-review-4242", "Reply"]);
      const [byId] = findAll(data.tree, { identifier: "zeroBtn" });
      expect(byId!.role).toBe("AXButton");
      const at = selectorToFrame(data.tree, { identifier: "zeroBtn" })!;
      for (const [k, v] of Object.entries(frame(0.1, 0.1, 0.5, 0.05))) {
        expect(at[k as keyof typeof at]).toBeCloseTo(v, 9);
      }
      const [reply] = findAll(data.tree, { text: "Reply" });
      expect(reply).toMatchObject({ frame: { x: 0.6, y: 0.4 } });
      expect(evaluateCondition("visible", undefined, [reply!])).toBe(true);
      expect(data).not.toHaveProperty("hitCheckMissing");
    });

    it("quote their labels like the tree's own once a secret was typed", async () => {
      noteTypedSecrets(UDID, [{ name: "TOKEN", value: "tok-review-4242" }]);
      const { registry } = registryWithHit(app(), () => ({ self: true }), [zero]);
      const data = await queryIosSimulatorFlowTree(registry, device);
      const [leaf] = findAll(data.tree, { identifier: "zeroBtn" });
      expect(quotedText(data, UDID, leaf!, (n) => n.label ?? "")).toBe(
        "Zero Back {{secret:TOKEN}}"
      );
    });

    it("are covered by the keyboard where its keys draw", async () => {
      const screen = reply([
        { index: 0, label: "App", bundleId: "com.example.app" },
        { index: 1, parentIndex: 0, elementType: 4, frame: frame(0, 0, 1, 1) },
        {
          index: 2,
          parentIndex: 1,
          label: "Done",
          traits: ["button"],
          frame: frame(0, 0.1, 1, 0.1),
        },
        { index: 3, parentIndex: 0, elementType: 4, frame: frame(0, 0.6, 1, 0.4) },
        { index: 4, parentIndex: 3, elementType: 19, frame: frame(0, 0.65, 1, 0.35) },
        { index: 5, parentIndex: 4, label: "q", elementType: 20, frame: frame(0, 0.9, 0.5, 0.1) },
        { index: 6, parentIndex: 4, label: "w", elementType: 20, frame: frame(0.5, 0.9, 0.5, 0.1) },
      ]);
      const under = { kind: "absent", id: "send", label: "Send", f: [0, 0.9, 1, 0.05] };
      const { registry } = registryWithHit(screen, () => ({ self: true }), [under]);
      const data = await queryIosSimulatorFlowTree(registry, device);
      expect(findAll(data.tree, { identifier: "send" })[0]!.coveredBy).toBe("the keyboard");
    });

    it("are covered by a notification banner where it draws", async () => {
      const under = { kind: "absent", id: "navAdd", label: "Add", f: [0.8, 0.09, 0.1, 0.04] };
      const { registry } = registryWithHit(bannerScreen(), topAnswer, [under]);
      const data = await queryIosSimulatorFlowTree(registry, device);
      expect(findAll(data.tree, { identifier: "navAdd" })[0]!.coveredBy).toBe(
        'AXGroup "APP, now, Banner title" id=NotificationShortLookView'
      );
    });

    it("are none, with the record, when the library is not connected", async () => {
      const registry = {
        getServiceState: () => ServiceState.RUNNING,
        resolveService: vi.fn(async (urn: string) =>
          urn.startsWith("NativeDevtools")
            ? { isConnected: () => false }
            : { degraded: false, tree: async () => app() }
        ),
      } as unknown as Registry;
      const data = await queryIosSimulatorFlowTree(registry, device);
      expect(leaves(data.tree)).toEqual(["Post by Dan"]);
      expect(data.hitCheckMissing).toEqual({ cause: "not-connected", bundleId: "com.example.app" });
    });
  });
});

describe("the iOS flow tree, where a scroller's content shows", () => {
  const app = { index: 0, label: "App", bundleId: "com.example.app" };
  const leaves = (tree: DescribeNode) =>
    tree.children.map((c) => c.identifier ?? c.label ?? c.role);

  it("puts the frames of a scroller's content with no leaf on the scroller's leaf", () => {
    // Image tiles with no label, role or id, one cut by the top of the screen,
    // a labelled footer, and the vertical scroll bar over its knob.
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            identifier: "grid",
            elementType: 46,
            frame: frame(0, 0.126, 1, 0.771),
          },
          { index: 2, parentIndex: 1, elementType: 0, frame: frame(0.025, -0.129, 0.3, 0.138) },
          { index: 3, parentIndex: 1, elementType: 0, frame: frame(0.35, 0.17, 0.3, 0.138) },
          {
            index: 4,
            parentIndex: 1,
            label: "End of grid",
            traits: ["staticText"],
            elementType: 48,
            frame: frame(0.05, 0.5, 0.75, 0.046),
          },
          {
            index: 5,
            parentIndex: 1,
            label: "Vertical scroll bar, 4 pages",
            value: "28%",
            traits: ["adjustable"],
            elementType: 0,
            frame: frame(0.918, 0.126, 0.075, 0.771),
          },
          { index: 6, parentIndex: 5, elementType: 0, frame: frame(0.985, 0.3, 0.007, 0.246) },
          // A web view in the grid, and a container of its page.
          { index: 7, parentIndex: 1, elementType: 58, frame: frame(0, 0.6, 1, 0.2) },
          { index: 8, parentIndex: 7, elementType: 0, frame: frame(0.1, 0.62, 0.8, 0.1) },
        ])
      )
    );
    expect(leaves(tree)).toEqual(["End of grid", "AXGroup", "grid"]);
    expect(tree.children.find((c) => c.identifier === "grid")!.contentFrames).toEqual([
      frame(0.025, 0, 0.3, 0.009),
      frame(0.35, 0.17, 0.3, 0.138),
    ]);
    expect(tree.children.filter((c) => c.contentFrames).map((c) => c.identifier)).toEqual(["grid"]);
  });

  it("stops at a scroller's child with a leaf of its own, unless that leaf spans the screen", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            identifier: "list",
            elementType: 46,
            frame: frame(0, 0.1, 1, 0.8),
          },
          // A labelled row: its own leaf moves, so its inner view is not content.
          {
            index: 2,
            parentIndex: 1,
            label: "Row 1",
            elementType: 75,
            frame: frame(0, 0.12, 1, 0.06),
          },
          { index: 3, parentIndex: 2, elementType: 0, frame: frame(0.05, 0.13, 0.9, 0.04) },
          // A nested carousel: its own leaf carries its card.
          {
            index: 4,
            parentIndex: 1,
            identifier: "carousel",
            elementType: 46,
            frame: frame(0, 0.2, 1, 0.2),
          },
          { index: 5, parentIndex: 4, elementType: 0, frame: frame(0.1, 0.21, 0.7, 0.18) },
          // A content view with an id, taller than the screen: the screen
          // clamps its leaf at both ends, so its tile is content.
          {
            index: 6,
            parentIndex: 1,
            identifier: "gallery",
            elementType: 0,
            frame: frame(0, -0.5, 1, 2),
          },
          { index: 7, parentIndex: 6, elementType: 0, frame: frame(0.025, 0.45, 0.3, 0.138) },
        ])
      )
    );
    const leaf = (id: string) => tree.children.find((c) => c.identifier === id)!;
    expect(leaf("list").contentFrames).toEqual([frame(0.025, 0.45, 0.3, 0.138)]);
    expect(leaf("carousel").contentFrames).toEqual([frame(0.1, 0.21, 0.7, 0.18)]);
  });

  it("stops at a nested scroller even when it spans the screen", () => {
    // A content-sized inner list taller than the screen: its own leaf carries
    // its tile, though the screen clamps that leaf at both ends.
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            identifier: "outer",
            elementType: 46,
            frame: frame(0, 0.1, 1, 0.8),
          },
          {
            index: 2,
            parentIndex: 1,
            identifier: "inner",
            elementType: 46,
            frame: frame(0, -0.5, 1, 2),
          },
          { index: 3, parentIndex: 2, elementType: 0, frame: frame(0.1, 0.4, 0.3, 0.1) },
        ])
      )
    );
    const leaf = (id: string) => tree.children.find((c) => c.identifier === id)!;
    expect(leaf("outer").contentFrames).toBeUndefined();
    expect(leaf("inner").contentFrames).toEqual([frame(0.1, 0.4, 0.3, 0.1)]);
  });

  it("gives a scroller the position its own scroll bars report, not a nested scroller's", () => {
    const bar = (
      index: number,
      parentIndex: number,
      value: string,
      f: ReturnType<typeof frame>
    ) => ({
      index,
      parentIndex,
      label: "Vertical scroll bar, 3 pages",
      value,
      traits: ["adjustable"],
      elementType: 0,
      frame: f,
    });
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            identifier: "feed",
            elementType: 46,
            frame: frame(0, 0.1, 1, 0.8),
          },
          bar(2, 1, "40%", frame(0.918, 0.1, 0.075, 0.8)),
          {
            index: 3,
            parentIndex: 1,
            identifier: "stories",
            elementType: 32,
            frame: frame(0, 0.2, 1, 0.2),
          },
          bar(4, 3, "75%", frame(0.918, 0.2, 0.075, 0.2)),
          {
            index: 5,
            parentIndex: 1,
            identifier: "plain",
            elementType: 46,
            frame: frame(0, 0.5, 1, 0.2),
          },
        ])
      )
    );
    const leaf = (id: string) => tree.children.find((c) => c.identifier === id)!;
    expect(leaf("feed").scrollPosition).toBe("40%");
    expect(leaf("stories").scrollPosition).toBe("75%");
    expect(leaf("plain")).not.toHaveProperty("scrollPosition");
  });

  it("leaves what an alert covers out of a scroller's content frames", () => {
    const tree = adaptIosUiTreeForFlows(
      adaptAxTree(
        reply([
          app,
          {
            index: 1,
            parentIndex: 0,
            identifier: "grid",
            elementType: 46,
            frame: frame(0, 0.1, 1, 0.8),
          },
          { index: 2, parentIndex: 1, elementType: 0, frame: frame(0.025, 0.15, 0.3, 0.138) },
          // A tile under the alert, holding a view.
          {
            index: 3,
            parentIndex: 1,
            covered: true,
            elementType: 0,
            frame: frame(0.35, 0.4, 0.3, 0.138),
          },
          { index: 4, parentIndex: 3, elementType: 0, frame: frame(0.4, 0.42, 0.2, 0.1) },
        ])
      )
    );
    expect(tree.children.find((c) => c.identifier === "grid")!.contentFrames).toEqual([
      frame(0.025, 0.15, 0.3, 0.138),
    ]);
  });
});
