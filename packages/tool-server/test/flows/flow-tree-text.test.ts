import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, Registry } from "@argent/registry";
import type { AXTreeNode, AXTreeResponse } from "../../src/blueprints/ax-service";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";
import { elementLine, renderFlowTree } from "../../src/tools/flows/flow-tree-text";
import { queryIosSimulatorFlowTree } from "../../src/tools/flows/flow-ios-tree";
import { queryMacosTree } from "../../src/tools/flows/flow-macos-tree";
import { resolveDevice } from "../../src/utils/device-info";
import {
  __resetTypedSecretsForTesting,
  noteTypedSecrets,
  WITHHELD_INPUT_TEXT,
} from "../../src/utils/typed-secrets";
import { useMacosAppsFlag } from "../helpers/macos-apps-flag";
import {
  MACOS_DEVICE_ID,
  fakeMacosLibrary,
  macosRegistry,
  probeTree,
} from "../helpers/macos-tree-fixture";

const ANDROID = "emulator-5554";
const IOS = "00000000-0000-0000-0000-0000000000AB";

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXOther", children: [], ...partial };
}

const f = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

function data(
  children: DescribeNode[],
  source: DescribeTreeData["source"],
  extra: Partial<DescribeTreeData> = {}
): DescribeTreeData {
  return { tree: n({ role: "Screen", frame: f(0, 0, 1, 1), children }), source, ...extra };
}

const TAP_NOTE = "Frame: (x,y,w,h) [0,1]. The center of a frame is the point for tap: { x, y }.";

describe("renderFlowTree", () => {
  afterEach(() => __resetTypedSecretsForTesting());

  // The lines and frames of the research captures (plan 7.1), in tree order.
  it("prints an iOS Settings > General tree in reading order", () => {
    const tree = data(
      [
        n({
          role: "AXButton",
          label: "Settings",
          identifier: "BackButton",
          frame: f(0.04, 0.071, 0.109, 0.05),
        }),
        n({ role: "AXGroup", label: "Toolbar", identifier: "Toolbar", frame: f(0, 0, 1, 1) }),
        n({ role: "AXHeading", label: "General", frame: f(0.423, 0.084, 0.154, 0.024) }),
        n({ role: "AXImage", identifier: "chevron.forward", frame: f(0.897, 0.489, 0.017, 0.014) }),
        n({ role: "AXStaticText", label: "About", frame: f(0.075, 0.48, 0.219, 0.032) }),
        n({
          role: "AXButton",
          label: "About",
          identifier: "com.apple.settings.general.about",
          frame: f(0.04, 0.466, 0.92, 0.059),
        }),
      ],
      "ax-service"
    );
    expect(renderFlowTree(tree, IOS)).toBe(
      [
        "6 elements in reading order (ax-service)",
        TAP_NOTE,
        'AXGroup "Toolbar" id=Toolbar  (0,0,1,1)',
        'AXButton "Settings" id=BackButton  (0.04,0.071,0.109,0.05)',
        'AXHeading "General"  (0.423,0.084,0.154,0.024)',
        'AXButton "About" id=com.apple.settings.general.about  (0.04,0.466,0.92,0.059)',
        'AXStaticText "About"  (0.075,0.48,0.219,0.032)',
        "AXImage id=chevron.forward  (0.897,0.489,0.017,0.014)",
      ].join("\n")
    );
  });

  it("prints an Android row's title before its switch, whose top is higher", () => {
    const tree = data(
      [
        n({
          role: "ScrollView",
          identifier: "com.android.settings:id/content_parent",
          scrollable: true,
          frame: f(0, 0.053, 1, 0.92),
        }),
        n({
          role: "Switch",
          identifier: "com.android.settings:id/switchWidget",
          frame: f(0.834, 0.427, 0.127, 0.052),
        }),
        n({
          role: "LinearLayout",
          identifier: "android:id/widget_frame",
          frame: f(0.795, 0.421, 0.166, 0.065),
        }),
        n({
          role: "StaticText",
          label: "Airplane mode",
          identifier: "android:id/title",
          frame: f(0.175, 0.438, 0.317, 0.03),
        }),
        n({
          role: "StaticText",
          label: "Internet",
          identifier: "android:id/title",
          frame: f(0.175, 0.267, 0.167, 0.03),
        }),
      ],
      "android-devtools"
    );
    expect(renderFlowTree(tree, ANDROID).split("\n").slice(2)).toEqual([
      "ScrollView id=com.android.settings:id/content_parent scrollable  (0,0.053,1,0.92)",
      'StaticText "Internet" id=android:id/title  (0.175,0.267,0.167,0.03)',
      'StaticText "Airplane mode" id=android:id/title  (0.175,0.438,0.317,0.03)',
      "LinearLayout id=android:id/widget_frame  (0.795,0.421,0.166,0.065)",
      "Switch id=com.android.settings:id/switchWidget  (0.834,0.427,0.127,0.052)",
    ]);
  });

  it("prints a Chromium dialog after the page behind it, and its button after it", () => {
    const tree = data(
      [
        n({
          role: "button",
          value: "OK",
          identifier: "dlg-ok",
          focused: true,
          frame: f(0.406, 0.287, 0.094, 0.062),
        }),
        n({ role: "dialog", identifier: "dlg", frame: f(0.38, 0.246, 0.239, 0.155) }),
        n({
          role: "button",
          value: "Behind",
          identifier: "behind",
          frame: f(0.016, 0.025, 0.156, 0.074),
        }),
      ],
      "cdp-dom"
    );
    expect(renderFlowTree(tree, "chromium-cdp-9222")).toBe(
      [
        "3 elements in reading order (cdp-dom)",
        TAP_NOTE,
        'button value="Behind" id=behind  (0.016,0.025,0.156,0.074)',
        "dialog id=dlg  (0.38,0.246,0.239,0.155)",
        'button value="OK" id=dlg-ok focused  (0.406,0.287,0.094,0.062)',
      ].join("\n")
    );
  });

  it("shows a value only when it differs from the label, and escapes line breaks", () => {
    const line = (node: Partial<DescribeNode>) =>
      elementLine(data([], "ax-service"), IOS, n({ frame: f(0, 0, 0.5, 0.5), ...node }));
    expect(line({ role: "AXTextField", label: "Name", value: "Name" })).toBe(
      'AXTextField "Name"  (0,0,0.5,0.5)'
    );
    expect(line({ role: "AXTextField", label: "Name", value: "Ada" })).toBe(
      'AXTextField "Name" value="Ada"  (0,0,0.5,0.5)'
    );
    expect(line({ role: "AXStaticText", label: "a\nb\tc\\d" })).toBe(
      'AXStaticText "a\\nb\\tc\\\\d"  (0,0,0.5,0.5)'
    );
  });

  it("prints an id bare, and in quotes when it holds white space, a quote or =", () => {
    const line = (identifier: string) =>
      elementLine(
        data([], "cdp-dom"),
        "chromium-cdp-9222",
        n({ role: "div", identifier, frame: f(0, 0, 1, 1) })
      );
    expect(line("com.example:id/row")).toBe("div id=com.example:id/row  (0,0,1,1)");
    expect(line("two words")).toBe('div id="two words"  (0,0,1,1)');
    expect(line("a=b")).toBe('div id="a=b"  (0,0,1,1)');
    expect(line('say"hi')).toBe('div id="say"hi"  (0,0,1,1)');
    expect(line("tab\there")).toBe('div id="tab\\there"  (0,0,1,1)');
  });

  it("prints the marks in a fixed order, and no clickable or hoisted text", () => {
    const node = n({
      role: "EditText",
      scrollable: true,
      password: true,
      focused: true,
      disabled: true,
      hidden: true,
      clickable: true,
      subtreeText: "hoisted",
      frame: f(0, 0, 1, 1),
    });
    expect(elementLine(data([node], "android-devtools"), ANDROID, node)).toBe(
      "EditText hidden disabled focused password scrollable  (0,0,1,1)"
    );
  });

  it("prints selected, checked, and unchecked after disabled, and no toggle 0/1 value", () => {
    const line = (node: DescribeNode) => elementLine(data([node], "native-devtools"), IOS, node);
    expect(
      line(
        n({
          role: "Switch",
          checkable: true,
          checked: true,
          selected: true,
          disabled: true,
          focused: true,
          frame: f(0, 0, 1, 1),
        })
      )
    ).toBe("Switch disabled selected checked focused  (0,0,1,1)");
    // An iOS switch that is off: `checked: false`, its state in the value.
    expect(
      line(
        n({
          role: "AXSwitch",
          label: "Bold Text",
          value: "0",
          checked: false,
          frame: f(0, 0, 1, 1),
        })
      )
    ).toBe('AXSwitch "Bold Text" unchecked  (0,0,1,1)');
    // An Android switch that is off: `checkable` only.
    expect(line(n({ role: "Switch", checkable: true, frame: f(0, 0, 1, 1) }))).toBe(
      "Switch unchecked  (0,0,1,1)"
    );
    // A Mac checkbox that is off: `checkable` only, its state in the value.
    expect(
      line(
        n({
          role: "AXCheckBox",
          label: "Show badge",
          value: "0",
          checkable: true,
          frame: f(0, 0, 1, 1),
        })
      )
    ).toBe('AXCheckBox "Show badge" unchecked  (0,0,1,1)');
    // No on/off state: a "0" is text, and no mark.
    expect(line(n({ role: "AXStaticText", value: "0", frame: f(0, 0, 1, 1) }))).toBe(
      'AXStaticText value="0"  (0,0,1,1)'
    );
  });

  it("puts the cut line and the read's hint after the frame note", () => {
    const button = n({ role: "button", label: "Go", frame: f(0, 0, 1, 1) });
    expect(
      renderFlowTree(
        data([button], "cdp-dom", { truncated: true, hint: "A note about the read." }),
        "c"
      )
    ).toBe(
      [
        "1 element in reading order (cdp-dom)",
        TAP_NOTE,
        "The UI tree was cut at a size limit. An element past the cut is not in this list.",
        "A note about the read.",
        'button "Go"  (0,0,1,1)',
      ].join("\n")
    );
  });

  it("prints only the count for an empty tree, and the cut still shows", () => {
    expect(renderFlowTree(data([], "android-devtools"), ANDROID)).toBe(
      "0 elements in reading order (android-devtools)"
    );
    expect(renderFlowTree(data([], "android-devtools", { truncated: true }), ANDROID)).toBe(
      "0 elements in reading order (android-devtools)\n" +
        "The UI tree was cut at a size limit. An element past the cut is not in this list."
    );
  });

  it("names no tap on Vega, which the runner does not tap", () => {
    const node = n({ role: "button", label: "Play", frame: f(0, 0, 1, 1) });
    expect(renderFlowTree(data([node], "vega-automation"), "vvd").split("\n")[1]).toBe(
      "Frame: (x,y,w,h) [0,1]."
    );
  });

  it("names the typed secret on an Android read", () => {
    noteTypedSecrets(ANDROID, [{ name: "TOKEN", value: "tok-4242" }]);
    const field = n({
      role: "EditText",
      label: "Token",
      value: "tok-4242",
      frame: f(0, 0, 1, 0.1),
    });
    const echo = n({
      role: "StaticText",
      label: "Signed in as tok-4242",
      frame: f(0, 0.2, 1, 0.1),
    });
    const text = renderFlowTree(data([field, echo], "android-devtools"), ANDROID);
    expect(text).toContain('EditText "Token" value="{{secret:TOKEN}}"  (0,0,1,0.1)');
    expect(text).toContain('StaticText "Signed in as {{secret:TOKEN}}"  (0,0.2,1,0.1)');
    expect(text).not.toContain("tok-4242");
  });
});

describe("renderFlowTree with covered elements", () => {
  afterEach(() => __resetTypedSecretsForTesting());

  it("marks each covered line and names each cover once, the largest first", () => {
    const row = (y: number, coveredBy?: string) =>
      n({ role: "div", label: `Row ${y}`, frame: f(0, y / 10, 1, 0.05), coveredBy });
    const save = n({
      role: "button",
      value: "Save",
      identifier: "save",
      frame: f(0.6, 0.6, 0.2, 0.05),
    });
    const tree = data(
      [row(1, "div"), row(2, 'h2 "Edit task"'), row(3, "div"), save, row(4, "select id=owner")],
      "cdp-dom",
      { truncated: true }
    );
    expect(renderFlowTree(tree, "chromium-cdp-9222")).toBe(
      [
        "5 elements in reading order (cdp-dom)",
        TAP_NOTE,
        "The UI tree was cut at a size limit. An element past the cut is not in this list.",
        "covered by div: 2 elements",
        'covered by h2 "Edit task": 1 element',
        "covered by select id=owner: 1 element",
        'div "Row 1" covered  (0,0.1,1,0.05)',
        'div "Row 2" covered  (0,0.2,1,0.05)',
        'div "Row 3" covered  (0,0.3,1,0.05)',
        'div "Row 4" covered  (0,0.4,1,0.05)',
        'button value="Save" id=save  (0.6,0.6,0.2,0.05)',
      ].join("\n")
    );
  });

  it("names three covers and counts the rest on one line past four names", () => {
    const covers = ["div", "div", "div", "a", "b", "b", "c", "d"];
    const nodes = covers.map((coveredBy, i) =>
      n({ role: "span", frame: f(0, i / 10, 1, 0.05), coveredBy })
    );
    const header = (names: string[]) =>
      renderFlowTree(data(nodes.slice(0, names.length), "cdp-dom"), "c")
        .split("\n")
        .filter((l) => l.startsWith("covered by"));
    expect(header(covers)).toEqual([
      "covered by div: 3 elements",
      "covered by b: 2 elements",
      "covered by a: 1 element",
      "covered by 2 others: 2 elements",
    ]);
    // Four names all show: one line for one name counts nothing.
    expect(header(covers.slice(0, 7))).toEqual([
      "covered by div: 3 elements",
      "covered by b: 2 elements",
      "covered by a: 1 element",
      "covered by c: 1 element",
    ]);
  });

  it("prints covered, not hidden, first among the marks", () => {
    const node = n({
      role: "Switch",
      hidden: true,
      coveredBy: "the keyboard",
      checkable: true,
      disabled: true,
      focused: true,
      frame: f(0, 0.8, 1, 0.1),
    });
    expect(elementLine(data([node], "android-devtools"), ANDROID, node)).toBe(
      "Switch covered disabled unchecked focused  (0,0.8,1,0.1)"
    );
    // Hidden with no cover keeps its mark.
    const plain = { ...node, coveredBy: undefined };
    expect(elementLine(data([plain], "android-devtools"), ANDROID, plain)).toBe(
      "Switch hidden disabled unchecked focused  (0,0.8,1,0.1)"
    );
  });

  it("quotes a cover as a failed tap names it: a typed secret and a line break", () => {
    noteTypedSecrets(ANDROID, [{ name: "TOKEN", value: "tok-4242" }]);
    const tree = data(
      [
        n({ role: "TextView", label: "A", frame: f(0, 0.8, 1, 0.05), coveredBy: "the keyboard" }),
        n({
          role: "TextView",
          label: "B",
          frame: f(0, 0.1, 1, 0.05),
          coveredBy: 'Button "Hi tok-4242"',
        }),
        n({ role: "TextView", label: "C", frame: f(0, 0.2, 1, 0.05), coveredBy: "x\ny" }),
      ],
      "android-devtools"
    );
    const text = renderFlowTree(tree, ANDROID);
    expect(text.split("\n").slice(2, 5)).toEqual([
      'covered by Button "Hi {{secret:TOKEN}}": 1 element',
      "covered by the keyboard: 1 element",
      "covered by x\\ny: 1 element",
    ]);
    expect(text).not.toContain("tok-4242");
  });

  it("withholds a cover name whose cut or joined label a secret no longer matches whole", () => {
    const long = "key-0123456789abcdef0123456789abcdef0123abcd";
    noteTypedSecrets(ANDROID, [
      { name: "KEY", value: long },
      { name: "PHRASE", value: "blue  falcon 4417" },
      { name: "PIN", value: "4417" },
    ]);
    const behind = (y: number, coveredBy: string) =>
      n({ role: "TextView", frame: f(0, y, 1, 0.05), coveredBy });
    const tree = data(
      [
        // `coverName` keeps 40 characters of a label, and joins runs of white space.
        behind(0.1, `EditText "${long.slice(0, 40)}..." id=key`),
        behind(0.2, 'EditText "blue falcon 4417"'),
        behind(0.3, 'Button "PIN 4417"'),
        // A platform cuts a label before `coverName`: Android with "…", Chromium with no mark.
        behind(0.4, `FrameLayout "{ "key": "${long.slice(0, 18)}…"`),
        behind(0.5, `dialog "Saved: ${long.slice(0, 12)}"`),
      ],
      "android-devtools"
    );
    expect(renderFlowTree(tree, ANDROID).split("\n").slice(2, 4)).toEqual([
      `covered by ${WITHHELD_INPUT_TEXT}: 4 elements`,
      'covered by Button "PIN {{secret:PIN}}": 1 element',
    ]);
  });

  it("keeps a cover label that only ends in an ellipsis once a secret was typed", () => {
    noteTypedSecrets(ANDROID, [{ name: "PASSWORD", value: "hunter2-correct-horse" }]);
    const covers = ['TextView "Loading…"', 'Button "More…"', 'dialog "Saving..."'];
    const nodes = covers.map((cover, i) =>
      n({ role: "TextView", frame: f(0, 0.1 * (i + 1), 1, 0.05), coveredBy: cover })
    );
    expect(
      renderFlowTree(data(nodes, "android-devtools"), ANDROID).split("\n").slice(2, 5)
    ).toEqual(covers.map((cover) => `covered by ${cover}: 1 element`).sort());
  });

  it("redacts an iOS cover name whose id or app-cut label holds a typed secret", () => {
    noteTypedSecrets(IOS, [{ name: "TOKEN", value: "tok-review-4242" }]);
    // The iOS quotable tree names a cover with its label redacted before `coverName` cut it.
    const long = `${"x".repeat(30)} {{secret:...`;
    const covers = [
      'AXButton "Saved" id=toast-tok-review-4242',
      'AXButton "Saved tok-review-42"',
      'AXButton "Copied tok-revi…"',
      `AXStaticText "${long}"`,
    ];
    const behind = (y: number, coveredBy: string) =>
      n({ role: "AXCell", frame: f(0, y, 1, 0.05), coveredBy });
    const nodes = covers.map((cover, i) => behind(0.1 * (i + 1), cover));
    const tree = data(nodes, "ax-service", { quotableTree: data(nodes, "ax-service").tree });
    const text = renderFlowTree(tree, IOS);
    expect(text.split("\n").slice(2, 5)).toEqual([
      `covered by ${WITHHELD_INPUT_TEXT}: 2 elements`,
      'covered by AXButton "Saved" id=toast-{{secret:TOKEN}}: 1 element',
      `covered by AXStaticText "${long}": 1 element`,
    ]);
    expect(text).not.toContain("tok-re");
  });
});

describe("renderFlowTree on the iOS simulator adapter", () => {
  afterEach(() => __resetTypedSecretsForTesting());

  const device = { platform: "ios", id: IOS, udid: IOS, kind: "simulator" } as DeviceInfo;
  const app: AXTreeNode = { index: 0, label: "App", bundleId: "com.example.app" };

  function reply(nodes: AXTreeNode[], extra: Partial<AXTreeResponse> = {}): AXTreeResponse {
    return {
      alertVisible: false,
      screenFrame: { width: 402, height: 874 },
      nodes: [app, ...nodes],
      truncated: false,
      foregroundApp: "com.example.app",
      interfaceOrientation: "portrait",
      treeVersion: 3,
      ...extra,
    };
  }

  function registryWith(response: AXTreeResponse): Registry {
    return {
      resolveService: vi.fn(async () => ({ degraded: false, tree: async () => response })),
    } as unknown as Registry;
  }

  it("withholds the text of a field once a secret was typed on the device", async () => {
    noteTypedSecrets(IOS, [{ name: "TOKEN", value: "tok-review-4242" }]);
    const read = await queryIosSimulatorFlowTree(
      registryWith(
        reply([
          {
            index: 1,
            parentIndex: 0,
            identifier: "token",
            label: "Token",
            value: "Tok-review-4242",
            traits: ["textEntry"],
            elementType: 49,
            frame: f(0.05, 0.1, 0.9, 0.05),
          },
          {
            index: 2,
            parentIndex: 0,
            label: "Signed in with tok-review-4242",
            traits: ["staticText"],
            elementType: 48,
            frame: f(0.05, 0.2, 0.9, 0.05),
          },
        ])
      ),
      device
    );
    const text = renderFlowTree(read, IOS);
    expect(text).toContain(`"Token" value="${WITHHELD_INPUT_TEXT}" id=token`);
    expect(text).toContain('"Signed in with {{secret:TOKEN}}"');
    expect(text).not.toMatch(/tok-review-4242/i);
  });

  it("orders and frames a landscape UI in its upright space, the space of a tap", async () => {
    // landscapeRight: the native point (x, y) is the UI point (y, 1 - x). The
    // native left one is the UI's lower one.
    const read = await queryIosSimulatorFlowTree(
      registryWith(
        reply(
          [
            {
              index: 1,
              parentIndex: 0,
              label: "Lower",
              traits: ["button"],
              frame: f(0.1, 0.4, 0.1, 0.2),
            },
            {
              index: 2,
              parentIndex: 0,
              label: "Upper",
              traits: ["button"],
              frame: f(0.8, 0.4, 0.1, 0.2),
            },
          ],
          { interfaceOrientation: "landscapeRight" }
        )
      ),
      device
    );
    expect(renderFlowTree(read, IOS).split("\n").slice(2)).toEqual([
      'AXButton "Upper"  (0.4,0.1,0.2,0.1)',
      'AXButton "Lower"  (0.4,0.8,0.2,0.1)',
    ]);
  });
});

describe("renderFlowTree on a Mac app", () => {
  useMacosAppsFlag();
  const device = resolveDevice(MACOS_DEVICE_ID);

  it("notes the window space and prints no window or scroll bar line", async () => {
    const read = await queryMacosTree(macosRegistry(fakeMacosLibrary().api), device);
    const lines = renderFlowTree(read, MACOS_DEVICE_ID).split("\n");
    expect(lines[1]).toBe(
      "Frame: (x,y,w,h) [0,1] app window. The center of a frame is the point for tap: { x, y }."
    );
    expect(lines.some((l) => l.startsWith('AXButton "Tap me" id=appkit.button  ('))).toBe(true);
    expect(lines.some((l) => l.startsWith("AXWindow"))).toBe(false);
    expect(lines.some((l) => l.startsWith("AXScrollBar"))).toBe(false);
  });

  it("puts the read's hint after the cut line", async () => {
    const opts = { trees: [{ ...probeTree(), truncated: true }] };
    const read = await queryMacosTree(macosRegistry(fakeMacosLibrary(opts).api), device);
    const lines = renderFlowTree(read, MACOS_DEVICE_ID).split("\n");
    expect(lines[2]).toBe(
      "The UI tree was cut at a size limit. An element past the cut is not in this list."
    );
    expect(lines[3]).toBe(read.hint);
    expect(lines[3]).toContain("cut at the library's limit");
  });
});
