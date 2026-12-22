import { describe, expect, it } from "vitest";
import { formatDescribeTree } from "../src/tools/describe/format-tree";
import type { DescribeNode } from "../src/tools/describe/contract";
import { parseUiAutomatorDump } from "../src/tools/describe/platforms/android/uiautomator-parser";

function leaf(
  partial: Partial<DescribeNode> & { role: string; frame: DescribeNode["frame"] }
): DescribeNode {
  return { children: [], ...partial };
}

function elementLines(out: string): string[] {
  return out.split("\n").filter((l) => /^ {2}\S/.test(l));
}

describe("formatDescribeTree", () => {
  it("renders flat ax-service children in reading order, one node per line", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "AXButton", label: "C", frame: { x: 0.3, y: 0.5, width: 0.1, height: 0.05 } }),
        leaf({
          role: "AXButton",
          label: "A",
          frame: { x: 0.05, y: 0.05, width: 0.1, height: 0.05 },
        }),
        leaf({ role: "AXButton", label: "B", frame: { x: 0.2, y: 0.5, width: 0.1, height: 0.05 } }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain("Source: ax-service");
    expect(out).toContain("Mode: flat");
    const lines = elementLines(out);
    expect(lines).toHaveLength(3);
    // top-to-bottom, then left-to-right
    expect(lines[0]).toContain('"A"');
    expect(lines[1]).toContain('"B"');
    expect(lines[2]).toContain('"C"');
  });

  it("renders a nested uiautomator tree with depth indentation and flags", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "ScrollView",
          frame: { x: 0, y: 0.1, width: 1, height: 0.8 },
          scrollable: true,
          children: [
            leaf({
              role: "Button",
              label: "Like",
              frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
              clickable: true,
            }),
            leaf({
              role: "WebView",
              label: "[web-view] About",
              frame: { x: 0, y: 0.4, width: 1, height: 0.4 },
            }),
          ],
        },
      ],
    };
    const out = formatDescribeTree(root, { source: "uiautomator" });
    expect(out).toContain("Mode: nested");
    expect(out).toContain("ScrollView");
    expect(out).toMatch(/Button\s+"Like".*\[clickable\]/);
    expect(out).toContain("[web-view] About");
    const lines = out.split("\n");
    const buttonLine = lines.find((l) => l.includes('"Like"'))!;
    const scrollLine = lines.find((l) => l.includes("ScrollView"))!;
    // child indented deeper than its parent
    expect(buttonLine.search(/\S/)).toBeGreaterThan(scrollLine.search(/\S/));
  });

  it("escapes embedded newlines so per-line alignment survives", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXGroup",
          label: "Hello\nWorld",
          frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain('"Hello\\nWorld"');
    const labelLines = out.split("\n").filter((l) => l.includes("Hello"));
    expect(labelLines).toHaveLength(1);
  });

  it("handles an empty tree without crashing", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain("Mode: flat");
    expect(out).not.toContain("ROOT ");
    expect(elementLines(out)).toHaveLength(0);

    const raw = formatDescribeTree(root, { source: "ax-service", raw: true });
    expect(raw).toContain("ROOT AXGroup (0,0,1,1)");
  });

  // Regression for the user-reported bug: a Bluesky landing screen full of
  // images was rendering with both images stripped. Any node whose role marks
  // it as content (AXImage, AXButton, …) must survive even when label is
  // absent, so the agent at least sees that something is at that frame.
  it("keeps unlabeled content roles visible in flat mode", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "AXImage", frame: { x: 0.1, y: 0.1, width: 0.3, height: 0.2 } }),
        leaf({
          role: "AXImage",
          label: "Hero illustration",
          frame: { x: 0.1, y: 0.3, width: 0.3, height: 0.2 },
        }),
        leaf({ role: "AXButton", frame: { x: 0.4, y: 0.5, width: 0.2, height: 0.1 } }),
        leaf({ role: "AXSwitch", frame: { x: 0.4, y: 0.6, width: 0.2, height: 0.05 } }),
        // AXGroup with no label is a pure container — should still be dropped.
        leaf({ role: "AXGroup", frame: { x: 0.7, y: 0.7, width: 0.2, height: 0.1 } }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    const lines = elementLines(out);
    expect(lines.some((l) => /^\s*AXImage\b/.test(l) && !l.includes('"'))).toBe(true);
    expect(lines.some((l) => l.includes('"Hero illustration"'))).toBe(true);
    expect(lines.some((l) => /^\s*AXButton\b/.test(l) && !l.includes('"'))).toBe(true);
    expect(lines.some((l) => /^\s*AXSwitch\b/.test(l))).toBe(true);
    expect(lines.some((l) => /^\s*AXGroup\b/.test(l))).toBe(false);
  });

  // Regression for issue #3 — the header already prints
  // `ROOT  <role>  <frame>`, so renderNested must not re-emit the root as the
  // first body line.
  it("does not emit the synthetic root node in nested mode", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "FrameLayout",
          frame: { x: 0, y: 0.1, width: 1, height: 0.4 },
          children: [
            leaf({
              role: "Button",
              label: "Tap",
              frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
              clickable: true,
            }),
          ],
        },
      ],
    };
    const out = formatDescribeTree(root, { source: "uiautomator" });
    expect(out.split("\n").filter((l) => l.includes("Screen"))).toHaveLength(0);
    // In raw mode, Screen appears only once as the ROOT header line, never duplicated in body.
    const raw = formatDescribeTree(root, { source: "uiautomator", raw: true });
    const screenLines = raw.split("\n").filter((l) => l.includes("Screen"));
    expect(screenLines).toHaveLength(1);
    expect(screenLines[0]).toMatch(/^ROOT\s/);
  });

  // Regression for issue #5 — iOS reports placeholder text under both `label`
  // and `value` for text inputs, doubling the byte cost for zero added signal.
  it("omits value= when value matches label", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXGroup",
          label: "Username",
          value: "Username",
          frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
        }),
        leaf({
          role: "AXGroup",
          label: "Password",
          value: "•••••",
          frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.05 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    const usernameLine = out.split("\n").find((l) => l.includes('"Username"'))!;
    expect(usernameLine).not.toContain("value=");
    const passwordLine = out.split("\n").find((l) => l.includes('"Password"'))!;
    expect(passwordLine).toContain('value="•••••"');
  });

  // Regression for issue #4 — a long Compose / uiautomator class name no
  // longer pushes adjacent columns out of alignment. The role is emitted
  // verbatim (no truncation) with a single space before the rest.
  it("emits long role names without truncation and without padding-driven misalignment", () => {
    const root: DescribeNode = {
      role: "android.widget.FrameLayout",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "androidx.compose.ui.platform.ComposeView",
          label: "Feed",
          frame: { x: 0, y: 0.1, width: 1, height: 0.4 },
          children: [
            leaf({
              role: "Image",
              label: "avatar",
              frame: { x: 0.1, y: 0.2, width: 0.2, height: 0.2 },
            }),
          ],
        },
      ],
    };
    const out = formatDescribeTree(root, { source: "uiautomator" });
    expect(out).toContain("androidx.compose.ui.platform.ComposeView");
    // Each body line: indentation, then the role token, then a single space.
    for (const line of elementLines(out)) {
      const match = line.match(/^(\s+)(\S+)( .*)?$/);
      expect(match).not.toBeNull();
    }
  });

  // Regression for issue #7 — mode is decided by `source`, not by counting
  // grandchildren of the root. A native-devtools fallback that happens to
  // produce a flat-shaped tree must NOT drop to flat mode, and an ax-service
  // payload that happens to have a wrapping group with one grandchild must
  // stay flat.
  it("picks mode by source, not by tree silhouette", () => {
    const flatShaped: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "Button", label: "X", frame: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 } }),
      ],
    };
    expect(formatDescribeTree(flatShaped, { source: "uiautomator" })).toContain("Mode: nested");

    const accidentallyDeep: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AXGroup",
          frame: { x: 0, y: 0, width: 1, height: 0.5 },
          children: [
            leaf({
              role: "AXStaticText",
              label: "Hi",
              frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
            }),
          ],
        },
      ],
    };
    expect(formatDescribeTree(accidentallyDeep, { source: "ax-service" })).toContain("Mode: flat");
  });

  // The iOS native-devtools fallback shares the flat layout that ax-service
  // emits, so it should also report `Mode: flat`. (Source line still
  // distinguishes the two for agents that care.)
  it("treats native-devtools as flat", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "Settings",
          frame: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "native-devtools" });
    expect(out).toContain("Source: native-devtools");
    expect(out).toContain("Mode: flat");
  });

  it("renders a compact header naming source, mode, and coordinate format", () => {
    const empty: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [],
    };
    const out = formatDescribeTree(empty, { source: "ax-service" });
    expect(out).toContain(
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]"
    );
    const raw = formatDescribeTree(empty, { source: "ax-service", raw: true });
    expect(raw).toContain("Source: ax-service | Mode: flat | Frame: (x,y,w,h) [0,1]");
  });

  it("renders the xcuitest-runner header in nested mode without two-finger caveats", () => {
    const root: DescribeNode = {
      role: "Application",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "Zoom in",
          frame: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "xcuitest-runner" });
    expect(out).toContain(
      "Source: xcuitest-runner | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]"
    );
    expect(out).not.toContain("No two-finger gestures");
  });

  it("renders an empty simulator tree in flat mode", () => {
    const empty: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [],
    };
    const out = formatDescribeTree(empty, { source: "ax-service" });
    expect(out).toContain("Source: ax-service");
    expect(out).toContain("Mode: flat");
    expect(elementLines(out)).toHaveLength(0);
  });

  // Bluesky-style names mix emoji, ZWJ sequences, and bidirectional isolate
  // markers (U+202A/U+202C). Those must pass through escapeForLine unchanged
  // — only ASCII control chars (\\n, \\r, \\t) get backslash-escaped.
  it("preserves emoji and bidi isolates in labels", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXStaticText",
          label: "‪Dovewoman 💙 🇺🇦 💙‬",
          frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.02 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain("‪Dovewoman 💙 🇺🇦 💙‬");
    expect(out).not.toContain("\\u");
  });

  // Combined interactivity flags all need to surface in a single `[…]` group
  // in a deterministic order, otherwise an LLM cannot pattern-match on them.
  it("emits all interactivity flags together in a stable order", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "Switch",
          label: "Wifi",
          frame: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
          clickable: true,
          longClickable: true,
          scrollable: false,
          checkable: true,
          checked: true,
          disabled: true,
        }),
        leaf({
          role: "View",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 },
          scrollHidden: 7,
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "uiautomator" });
    expect(out).toMatch(/\[clickable,long-clickable,checked,disabled\]/);
    expect(out).toMatch(/\[scrollHidden=7\]/);

    // `uitest` reports `longClickable`, but HarmonyOS has no long-press tool.
    const harmony = formatDescribeTree(root, { source: "harmony-uitest" });
    expect(harmony).toMatch(/\[clickable,checked,disabled\]/);
    expect(harmony).not.toContain("long-clickable");
    // Suppressed at render: most of those nodes carry no other flag.
    expect(harmony).toMatch(/\[scrollHidden=7\]/);
  });

  // scrollHidden=0 is the "no clipped children" signal from the Android
  // parser; emitting the flag at zero would be misleading.
  it("does not emit scrollHidden when the count is zero", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "Button",
          label: "Tap",
          frame: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
          scrollHidden: 0,
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "uiautomator" });
    expect(out).not.toContain("scrollHidden");
  });

  it("prints the VoiceOver hint after the id and before the flags, escaped like the other attributes", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "Pay",
          value: "Ready",
          identifier: "pay",
          hint: 'Line one\nsays "go" C:\\tmp',
          selected: true,
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
        }),
      ],
    };
    const [line] = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(line).toContain(
      'AXButton "Pay" value="Ready" id="pay" hint="Line one\\nsays "go" C:\\\\tmp" [selected]'
    );
  });

  it("prints no hint attribute when the hint is absent or empty", () => {
    const frame = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "AXButton", label: "A", frame }),
        leaf({ role: "AXButton", label: "B", hint: "", frame }),
      ],
    };
    expect(formatDescribeTree(root, { source: "ax-service" })).not.toContain("hint=");
  });

  it("omits a hint identical to the label and keeps one that differs in any way", () => {
    const frame = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "AXLink", label: "Poland", hint: "Poland", frame }),
        leaf({ role: "AXLink", label: "Warsaw", hint: "Capital of Poland", frame }),
        leaf({ role: "AXButton", label: "Save", hint: "save", frame }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain('AXLink "Poland" @(');
    expect(out).toContain('AXLink "Warsaw" hint="Capital of Poland"');
    expect(out).toContain('AXButton "Save" hint="save"');
  });

  it.each(["ax-service", "native-devtools"] as const)(
    "lists an unlabelled %s element that reports only a hint, disabled or selected",
    (source) => {
      const frame = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };
      const root: DescribeNode = {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({ role: "AXGroup", hint: "Opens the menu", frame }),
          leaf({ role: "AXGroup", disabled: true, frame }),
          leaf({ role: "AXGroup", selected: true, frame }),
          leaf({ role: "AXGroup", hint: "Current tab", selected: true, frame }),
          // Reports nothing, so it stays out as a decorative grouping.
          leaf({ role: "AXGroup", hint: "", frame }),
        ],
      };
      expect(elementLines(formatDescribeTree(root, { source }))).toEqual([
        '  AXGroup hint="Opens the menu" @(0.25,0.25)',
        "  AXGroup [disabled] @(0.25,0.25)",
        "  AXGroup [selected] @(0.25,0.25)",
        '  AXGroup hint="Current tab" [selected] @(0.25,0.25)',
      ]);
    }
  );

  it.each([
    "uiautomator",
    "cdp-dom",
    "vega-automation",
    "harmony-uitest",
    "xcuitest-runner",
  ] as const)("keeps pruning an empty %s leaf that is only disabled or selected", (source) => {
    const frame = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "View", disabled: true, frame }),
        leaf({ role: "View", selected: true, frame }),
      ],
    };
    expect(elementLines(formatDescribeTree(root, { source }))).toEqual([]);
  });

  // identifier is the Android resource-id (and the iOS native-devtools
  // accessibility identifier). It's the most stable thing to match on, so it
  // must round-trip through the formatter verbatim.
  it("surfaces the identifier as an id= attribute", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          identifier: "com.bluesky:id/like_button",
          label: "Like",
          frame: { x: 0.1, y: 0.5, width: 0.2, height: 0.05 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain('id="com.bluesky:id/like_button"');
  });

  // The reading-order sort in flat mode must be stable, so two elements that
  // share the same (y, x) keep their source order. (Bluesky-style timelines
  // have rows where action buttons sometimes report identical frames.)
  it("stably sorts equal-frame nodes in flat mode", () => {
    const sharedFrame = { x: 0.1, y: 0.5, width: 0.2, height: 0.05 };
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "AXButton", label: "first", frame: sharedFrame }),
        leaf({ role: "AXButton", label: "second", frame: sharedFrame }),
        leaf({ role: "AXButton", label: "third", frame: sharedFrame }),
      ],
    };
    const lines = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"first"');
    expect(lines[1]).toContain('"second"');
    expect(lines[2]).toContain('"third"');
  });

  // Coordinates round to 3 decimal places and drop trailing fractional zeros
  // while keeping leading zeros so copied coordinates stay valid JSON numbers.
  it("rounds coordinates to up to three decimal places without trailing zeros", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "X",
          frame: { x: 0.123456789, y: 0.5, width: 0.1, height: 0.05 },
        }),
      ],
    };
    expect(formatDescribeTree(root, { source: "ax-service" })).toContain("@(0.173,0.525)");
    expect(formatDescribeTree(root, { source: "ax-service", raw: true })).toMatch(
      /\(0\.123,0\.5,0\.1,0\.05\)/
    );
  });

  it("keeps full bounds and negative coordinate formatting when a frame crosses a screen edge", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "LeftClipped",
          frame: { x: -0.125, y: 0.5, width: 1, height: 0.05 },
        }),
        leaf({
          role: "button",
          label: "BottomClipped",
          frame: { x: 0.1, y: 0.9, width: 0.8, height: 0.3 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain("(-0.125,0.5,1,0.05)");
    expect(out).toContain("(0.1,0.9,0.8,0.3)");
  });

  // Long Compose / RN trees can stack 200+ wrapper layers. The renderer uses
  // an iterative DFS specifically to avoid a recursive stack overflow there,
  // collapsing bare wrappers by default and keeping all layers with `raw: true`.
  it("handles deeply nested trees without recursing the JS stack", () => {
    let inner: DescribeNode = leaf({
      role: "Button",
      label: "deep",
      frame: { x: 0.4, y: 0.4, width: 0.2, height: 0.05 },
      clickable: true,
    });
    for (let i = 0; i < 500; i++) {
      inner = {
        role: "FrameLayout",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [inner],
      };
    }
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [inner],
    };
    const compact = formatDescribeTree(root, { source: "uiautomator" });
    expect(elementLines(compact)).toEqual(['  Button "deep" [clickable] @(0.5,0.425)']);

    const raw = formatDescribeTree(root, { source: "uiautomator", raw: true });
    expect(raw).toContain('"deep"');
    expect(raw.split("\n").length).toBeGreaterThan(500);
  });

  // The trim rule must only strip "value === label" — value strings that
  // happen to start with the label (e.g. a search field whose label is
  // "Search" and value is "Search query") need to survive.
  it("keeps value when it differs from label even by a suffix", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXTextField",
          label: "Search",
          value: "Search ",
          frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(out).toContain('value="Search "');
  });

  // hasContent() must NOT count a wrapper as content just because checked is
  // false — the field defaults to `undefined`, but a node where the
  // adapter explicitly set checkable=false should still drop out.
  it("does not treat checkable=false as a content signal", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXGroup",
          frame: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
          checkable: false,
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "ax-service" });
    expect(elementLines(out)).toHaveLength(0);
  });

  // The Chromium walker sets `checked` alone, so a ticked box has to render
  // differently from an unticked one without any `checkable` companion.
  it("renders checked on a node that carries no checkable", () => {
    const box = (checked: boolean): DescribeNode => ({
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "input",
          label: "Accept terms",
          identifier: "terms",
          frame: { x: 0, y: 0.1, width: 0.04, height: 0.04 },
          clickable: true,
          checked,
        }),
      ],
    });
    const ticked = elementLines(formatDescribeTree(box(true), { source: "cdp-dom" }));
    const unticked = elementLines(formatDescribeTree(box(false), { source: "cdp-dom" }));
    expect(ticked[0]).toContain("[clickable,checked]");
    expect(unticked[0]).toContain("[clickable]");
    expect(ticked[0]).not.toEqual(unticked[0]);
  });

  // A `<div role="checkbox" aria-checked="true">` carries no other content
  // signal, so hasContent() has to count `checked` or the node is dropped.
  it("keeps an unlabeled node whose only content signal is checked", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "div",
          frame: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
          checked: true,
        }),
      ],
    };
    const lines = elementLines(formatDescribeTree(root, { source: "cdp-dom" }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("[checked]");
  });

  // Regression: nested mode previously keyed on "uiautomator" only, so
  // "android-devtools" responses rendered flat and lost all descendants.
  it("renders android-devtools source in nested mode", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "ScrollView",
          frame: { x: 0, y: 0.1, width: 1, height: 0.8 },
          scrollable: true,
          children: [
            leaf({
              role: "Button",
              label: "Like",
              frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
              clickable: true,
            }),
          ],
        },
      ],
    };
    const out = formatDescribeTree(root, { source: "android-devtools" });
    expect(out).toContain("Mode: nested");
    expect(out).toMatch(/Button\s+"Like"/);
  });

  it("prunes contained duplicate iOS rows and decorative chevrons by default, keeping them with raw: true", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        // Row 1: outer AXGroup + inner AXButton with same id/label + 2 contained StaticTexts
        leaf({
          role: "AXGroup",
          label: "Model Name, iPhone 17 Pro",
          identifier: "ProductModelName",
          frame: { x: 0.05, y: 0.27, width: 0.9, height: 0.06 },
        }),
        leaf({
          role: "AXStaticText",
          label: "Model Name",
          frame: { x: 0.09, y: 0.29, width: 0.24, height: 0.02 },
        }),
        leaf({
          role: "AXStaticText",
          label: "iPhone 17 Pro",
          frame: { x: 0.65, y: 0.29, width: 0.26, height: 0.02 },
        }),
        leaf({
          role: "AXButton",
          label: "Model Name, iPhone 17 Pro",
          identifier: "ProductModelName",
          frame: { x: 0.09, y: 0.29, width: 0.82, height: 0.02 },
        }),
        // Row 2: outer AXButton + duplicate inner AXButton + disabled chevron + distinct-id text
        leaf({
          role: "AXButton",
          label: "About",
          identifier: "About",
          frame: { x: 0.05, y: 0.45, width: 0.9, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "About",
          identifier: "About",
          frame: { x: 0.085, y: 0.46, width: 0.22, height: 0.03 },
        }),
        leaf({
          role: "AXButton",
          label: "chevron",
          disabled: true,
          frame: { x: 0.875, y: 0.47, width: 0.026, height: 0.016 },
        }),
        // Distinct sibling buttons with the same label at non-overlapping positions must both survive.
        leaf({
          role: "AXButton",
          label: "Delete",
          frame: { x: 0.1, y: 0.6, width: 0.2, height: 0.05 },
        }),
        leaf({
          role: "AXButton",
          label: "Delete",
          frame: { x: 0.1, y: 0.7, width: 0.2, height: 0.05 },
        }),
      ],
    };

    const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(compact).toEqual([
      '  AXButton "Model Name, iPhone 17 Pro" id="ProductModelName" @(0.5,0.3)',
      '  AXButton "About" id="About" @(0.5,0.48)',
      '  AXButton "Delete" @(0.2,0.625)',
      '  AXButton "Delete" @(0.2,0.725)',
    ]);

    const raw = elementLines(formatDescribeTree(root, { source: "ax-service", raw: true }));
    expect(raw).toHaveLength(9);
  });

  it("prunes the label and the inner switch of an iOS switch row, as it does for a button row", () => {
    // Settings > Accessibility > Display & Text Size on iOS 26.5: the row is a
    // switch, with its label and the switch itself inside it.
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXSwitch",
          label: "On/Off Labels",
          value: "0",
          identifier: "ON_OFF_LABELS",
          frame: { x: 0.05, y: 0.335, width: 0.9, height: 0.059 },
        }),
        leaf({
          role: "AXSwitch",
          label: "On/Off Labels",
          value: "0",
          identifier: "ON_OFF_LABELS",
          frame: { x: 0.744, y: 0.349, width: 0.157, height: 0.032 },
        }),
        leaf({
          role: "AXStaticText",
          label: "On/Off Labels",
          identifier: "ON_OFF_LABELS",
          frame: { x: 0.09, y: 0.353, width: 0.262, height: 0.023 },
        }),
      ],
    };

    expect(elementLines(formatDescribeTree(root, { source: "ax-service" }))).toEqual([
      '  AXSwitch "On/Off Labels" value="0" id="ON_OFF_LABELS" (0.05,0.335,0.9,0.059)',
    ]);
  });

  it("drops redundant child Image matching its clickable parent label in nested mode unless raw: true", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "List",
          frame: { x: 0, y: 0.1, width: 1, height: 0.2 },
          children: [
            {
              role: "View",
              label: "Wikipedia",
              clickable: true,
              frame: { x: 0.1, y: 0.12, width: 0.3, height: 0.04 },
              children: [
                leaf({
                  role: "Image",
                  label: "Wikipedia",
                  frame: { x: 0.1, y: 0.12, width: 0.3, height: 0.04 },
                }),
              ],
            },
          ],
        },
      ],
    };

    const compact = formatDescribeTree(root, { source: "android-devtools" });
    expect(elementLines(compact)).toEqual(['  View "Wikipedia" [clickable] @(0.25,0.14)']);

    const raw = formatDescribeTree(root, { source: "android-devtools", raw: true });
    expect(raw).toContain("  List (0,0.1,1,0.2)");
    expect(raw).toContain('      Image "Wikipedia" (0.1,0.12,0.3,0.04)');
  });

  it("uses whole-part matching on AXGroup so enclosing container labels do not drop unrelated child text", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        // Contacts-style full-screen AXGroup "Toolbar" enclosing single-letter section headers
        leaf({
          role: "AXGroup",
          label: "Toolbar",
          identifier: "Toolbar",
          frame: { x: 0, y: 0, width: 1, height: 1 },
        }),
        leaf({
          role: "AXStaticText",
          label: "A",
          frame: { x: 0.045, y: 0.144, width: 0.025, height: 0.021 },
        }),
        leaf({
          role: "AXStaticText",
          label: "B",
          frame: { x: 0.045, y: 0.262, width: 0.024, height: 0.021 },
        }),
        // Safari-style web area AXGroup enclosing an infobox title
        leaf({
          role: "AXGroup",
          label: "Statue of Charles Marion Russell - Wikipedia",
          frame: { x: 0, y: 0.071, width: 1, height: 0.929 },
        }),
        leaf({
          role: "AXStaticText",
          label: "Charles Marion Russell",
          frame: { x: 0.256, y: 0.811, width: 0.488, height: 0.027 },
        }),
        // Comma-separated AXGroup row still drops its exact comma parts
        leaf({
          role: "AXGroup",
          label: "Wi-Fi, OfficeNet",
          frame: { x: 0.05, y: 0.5, width: 0.9, height: 0.06 },
        }),
        leaf({
          role: "AXStaticText",
          label: "OfficeNet",
          frame: { x: 0.6, y: 0.51, width: 0.2, height: 0.03 },
        }),
      ],
    };

    const lines = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(lines.some((l) => l.includes('AXStaticText "A"'))).toBe(true);
    expect(lines.some((l) => l.includes('AXStaticText "B"'))).toBe(true);
    expect(lines.some((l) => l.includes('AXStaticText "Charles Marion Russell"'))).toBe(true);
    expect(lines.some((l) => l.includes('AXStaticText "OfficeNet"'))).toBe(false);
  });

  it("keeps wrappers with selected/disabled/hint state or dialog roles while still pruning bare leaves", () => {
    const androidRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "ScrollView",
          focused: true,
          frame: { x: 0, y: 0, width: 0.417, height: 0.185 },
          children: [
            leaf({
              role: "StaticText",
              label: "Network",
              frame: { x: 0, y: 0, width: 0.417, height: 0.093 },
            }),
            {
              role: "FrameLayout",
              selected: true,
              frame: { x: 0, y: 0.093, width: 0.417, height: 0.093 },
              children: [
                leaf({
                  role: "StaticText",
                  label: "Display",
                  frame: { x: 0, y: 0.093, width: 0.417, height: 0.093 },
                }),
              ],
            },
            // Empty leaf with only `selected` stays pruned.
            leaf({
              role: "FrameLayout",
              selected: true,
              frame: { x: 0, y: 0.2, width: 0.1, height: 0.05 },
            }),
          ],
        },
      ],
    };
    const androidOut = formatDescribeTree(androidRoot, { source: "uiautomator" });
    expect(androidOut).toContain("FrameLayout [selected]");
    expect(androidOut).not.toContain("(0,0.2,0.1,0.05)");

    const chromiumRoot: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "fieldset",
          disabled: true,
          frame: { x: 0, y: 0.1, width: 0.5, height: 0.1 },
          children: [
            leaf({
              role: "button",
              value: "Apply coupon",
              clickable: true,
              frame: { x: 0.1, y: 0.12, width: 0.2, height: 0.05 },
            }),
          ],
        },
        {
          role: "dialog",
          frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.2 },
          children: [
            leaf({
              role: "button",
              value: "Delete",
              clickable: true,
              frame: { x: 0.12, y: 0.38, width: 0.1, height: 0.03 },
            }),
          ],
        },
      ],
    };
    const chromiumOut = formatDescribeTree(chromiumRoot, { source: "cdp-dom" });
    expect(chromiumOut).toContain("  fieldset [disabled]");
    expect(chromiumOut).toContain("  dialog (0.1,0.3,0.8,0.2)");

    const androidDialogRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AlertDialog",
          frame: { x: 0.1, y: 0.36, width: 0.86, height: 0.11 },
          children: [
            leaf({
              role: "Button",
              label: "Delete",
              clickable: true,
              frame: { x: 0.13, y: 0.43, width: 0.13, height: 0.03 },
            }),
          ],
        },
      ],
    };
    const androidDialogOut = formatDescribeTree(androidDialogRoot, { source: "android-devtools" });
    expect(androidDialogOut).toContain("  AlertDialog (0.1,0.36,0.86,0.11)");
    expect(androidDialogOut).toContain('    Button "Delete" [clickable]');

    const macosRoot: DescribeNode = {
      role: "AXApplication",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AXSheet",
          frame: { x: 0.2, y: 0.1, width: 0.6, height: 0.5 },
          children: [
            leaf({
              role: "AXButton",
              label: "Save",
              clickable: true,
              frame: { x: 0.6, y: 0.5, width: 0.1, height: 0.05 },
            }),
          ],
        },
        {
          role: "AXWindow",
          frame: { x: 0.25, y: 0.25, width: 0.5, height: 0.3 },
          children: [
            leaf({
              role: "AXButton",
              label: "Apply",
              clickable: true,
              frame: { x: 0.5, y: 0.45, width: 0.1, height: 0.05 },
            }),
          ],
        },
      ],
    };
    const macosOut = formatDescribeTree(macosRoot, { source: "macos-devtools" });
    expect(macosOut).toContain("  AXSheet (0.2,0.1,0.6,0.5)");
    expect(macosOut).toContain('    AXButton "Save" [clickable]');
    expect(macosOut).toContain("  AXWindow (0.25,0.25,0.5,0.3)");
    expect(macosOut).toContain('    AXButton "Apply" [clickable]');

    const harmonyDialogRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "Dialog",
          frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.2 },
          children: [
            leaf({
              role: "Button",
              label: "Confirm",
              clickable: true,
              frame: { x: 0.5, y: 0.4, width: 0.2, height: 0.05 },
            }),
          ],
        },
      ],
    };
    const harmonyDialogOut = formatDescribeTree(harmonyDialogRoot, { source: "harmony-uitest" });
    expect(harmonyDialogOut).toContain("  Dialog (0.1,0.3,0.8,0.2)");
    expect(harmonyDialogOut).toContain('    Button "Confirm" [clickable]');
  });

  it("omits iOS scroll bars by default and keeps them when raw: true", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXAdjustable",
          label: "Vertical scroll bar, 2 pages",
          value: "0%",
          frame: { x: 0.96, y: 0.1, width: 0.03, height: 0.8 },
        }),
        leaf({
          role: "AXButton",
          label: "Settings",
          frame: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
        }),
      ],
    };

    const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(compact).toEqual(['  AXButton "Settings" @(0.25,0.125)']);

    const raw = elementLines(formatDescribeTree(root, { source: "ax-service", raw: true }));
    expect(raw).toEqual([
      '  AXButton "Settings" (0.1,0.1,0.3,0.05)',
      '  AXAdjustable "Vertical scroll bar, 2 pages" value="0%" (0.96,0.1,0.03,0.8)',
    ]);
  });

  it("keeps bounds on scrollables, sliders, dialogs, wide switches without tapPoint, and large images while compacting routine controls", () => {
    const root: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "ScrollView",
          scrollable: true,
          frame: { x: 0, y: 0.1, width: 1, height: 0.8 },
          children: [
            leaf({
              role: "AXButton",
              label: "General",
              frame: { x: 0.04, y: 0.2, width: 0.92, height: 0.06 },
            }),
            leaf({
              role: "AXAdjustable",
              label: "Brightness",
              value: "50%",
              frame: { x: 0.1, y: 0.3, width: 0.8, height: 0.05 },
            }),
            leaf({
              role: "AXButton",
              label: "Bold Text",
              value: "0",
              frame: { x: 0.09, y: 0.4, width: 0.82, height: 0.04 },
            }),
            leaf({
              role: "AXButton",
              label: "Live Text",
              value: "1",
              frame: { x: 0.09, y: 0.46, width: 0.82, height: 0.04 },
              tapPoint: { x: 0.83, y: 0.48 },
            }),
            leaf({
              role: "AXImage",
              label: "Icon",
              frame: { x: 0.05, y: 0.55, width: 0.08, height: 0.04 },
            }),
            leaf({
              role: "AXImage",
              label: "Photo",
              frame: { x: 0.05, y: 0.6, width: 0.9, height: 0.3 },
            }),
          ],
        },
      ],
    };

    const out = formatDescribeTree(root, { source: "uiautomator" });
    expect(out).toContain("  ScrollView [scrollable] (0,0.1,1,0.8)");
    expect(out).toContain('    AXButton "General" @(0.5,0.23)');
    expect(out).toContain('    AXAdjustable "Brightness" value="50%" (0.1,0.3,0.8,0.05)');
    expect(out).toContain('    AXButton "Bold Text" value="0" (0.09,0.4,0.82,0.04)');
    expect(out).toContain('    AXButton "Live Text" value="1" @(0.83,0.48)');
    expect(out).toContain('    AXImage "Icon" @(0.09,0.57)');
    expect(out).toContain('    AXImage "Photo" (0.05,0.6,0.9,0.3)');
  });

  it("keeps bounds on an Android alert dialog panel, which has no dialog role", () => {
    // An AppCompat AlertDialog (React Native's Alert, Settings) as the
    // android-devtools helper dumps it on a 1080x2400 screen.
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" package="com.example" resource-id="" text="" content-desc="" bounds="[70,994][1010,1472]">
    <node class="android.widget.FrameLayout" package="com.example" resource-id="android:id/content" text="" content-desc="" bounds="[70,1018][1010,1448]">
      <node class="androidx.appcompat.widget.LinearLayoutCompat" package="com.example" resource-id="com.example:id/parentPanel" text="" content-desc="" bounds="[70,1018][1010,1448]">
        <node class="android.widget.TextView" package="com.example" resource-id="com.example:id/alertTitle" text="Delete draft?" content-desc="" bounds="[133,1066][947,1138]" />
        <node class="android.widget.ScrollView" package="com.example" resource-id="com.example:id/buttonPanel" text="" content-desc="" bounds="[70,1284][1010,1448]">
          <node class="android.widget.Button" package="com.example" resource-id="android:id/button2" text="CANCEL" content-desc="" clickable="true" bounds="[608,1294][810,1436]" />
          <node class="android.widget.Button" package="com.example" resource-id="android:id/button1" text="DELETE" content-desc="" clickable="true" bounds="[810,1294][978,1436]" />
        </node>
      </node>
    </node>
  </node>
</hierarchy>`;
    const out = formatDescribeTree(parseUiAutomatorDump(xml, 1080, 2400), {
      source: "android-devtools",
    });

    expect(out).toContain(
      '  LinearLayoutCompat id="com.example:id/parentPanel" (0.065,0.424,0.87,0.179)'
    );
    expect(out).toContain(
      '      Button "DELETE" id="android:id/button1" [clickable] @(0.828,0.569)'
    );
  });

  it("keeps bounds on an iOS group that encloses controls, such as an alert or popover", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXGroup",
          label: "dismiss popup",
          identifier: "PopoverDismissRegion",
          frame: { x: 0, y: 0, width: 1, height: 1 },
        }),
        leaf({
          role: "AXGroup",
          label: "Settings",
          identifier: "Settings",
          frame: { x: 0.79, y: 0.46, width: 0.11, height: 0.07 },
        }),
        leaf({
          role: "AXGroup",
          label: "Are you sure you want to close all open tabs?",
          identifier: "ConfirmCloseAllTabsAlert",
          frame: { x: 0.378, y: 0.794, width: 0.597, height: 0.167 },
        }),
        leaf({
          role: "AXButton",
          label: "Close All 6 Tabs",
          identifier: "CloseAllTabsButton",
          frame: { x: 0.418, y: 0.888, width: 0.517, height: 0.055 },
        }),
      ],
    };

    const out = formatDescribeTree(root, { source: "ax-service" });

    expect(out).toContain(
      '  AXGroup "Are you sure you want to close all open tabs?" id="ConfirmCloseAllTabsAlert" (0.378,0.794,0.597,0.167)'
    );
    expect(out).toContain('  AXButton "Close All 6 Tabs" id="CloseAllTabsButton" @(0.676,0.915)');
    expect(out).toContain('  AXGroup "dismiss popup" id="PopoverDismissRegion" @(0.5,0.5)');
    expect(out).toContain('  AXGroup "Settings" id="Settings" @(0.845,0.495)');
  });

  it("keeps bounds on the iOS system permission alert", () => {
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXGroup",
          label: "Allow “Maps” to use your location?",
          frame: { x: 0.102, y: 0.307, width: 0.796, height: 0.419 },
        }),
        leaf({
          role: "AXButton",
          label: "Allow Once",
          frame: { x: 0.142, y: 0.524, width: 0.716, height: 0.055 },
        }),
        leaf({
          role: "AXButton",
          label: "Don’t Allow",
          frame: { x: 0.142, y: 0.652, width: 0.716, height: 0.055 },
        }),
      ],
    };

    const out = formatDescribeTree(root, { source: "ax-service" });

    expect(out).toContain(
      '  AXGroup "Allow “Maps” to use your location?" (0.102,0.307,0.796,0.419)'
    );
    expect(out).toContain('  AXButton "Allow Once" @(0.5,0.552)');
  });

  it("prints iOS list rows as points even when each row encloses a button", () => {
    // React Native list cells: each row is an AXGroup with a "Like" button inside.
    const rows = [0, 1, 2].flatMap((i) => [
      leaf({
        role: "AXGroup",
        label: `Item ${i}, Like Item ${i}`,
        identifier: `row-${i}`,
        frame: { x: 0, y: 0.2 + i * 0.06, width: 1, height: 0.06 },
      }),
      leaf({
        role: "AXButton",
        label: `Like Item ${i}`,
        identifier: `like-${i}`,
        frame: { x: 0.54, y: 0.21 + i * 0.06, width: 0.08, height: 0.04 },
      }),
    ]);
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: rows,
    };

    const out = formatDescribeTree(root, { source: "ax-service" });

    expect(out).toContain('  AXGroup "Item 0, Like Item 0" id="row-0" @(0.5,0.23)');
    expect(out).toContain('  AXGroup "Item 1, Like Item 1" id="row-1" @(0.5,0.29)');
    expect(out).toContain('  AXGroup "Item 2, Like Item 2" id="row-2" @(0.5,0.35)');
    expect(out).toContain('  AXButton "Like Item 0" id="like-0" @(0.58,0.23)');
  });

  it("collapses iOS software keyboard letter and utility keys while keeping submit keys and raw: true", () => {
    const qwerty = [
      ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
      ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
      ["Z", "X", "C", "V", "B", "N", "M"],
    ];
    const keyNodes: DescribeNode[] = [];
    qwerty.forEach((row, r) => {
      row.forEach((letter, c) => {
        keyNodes.push(
          leaf({
            role: "AXGroup",
            label: letter,
            frame: { x: 0.01 + c * 0.098, y: 0.675 + r * 0.062, width: 0.095, height: 0.06 },
          })
        );
      });
    });

    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXTextField",
          value: "Search",
          focused: true,
          frame: { x: 0.04, y: 0.55, width: 0.8, height: 0.04 },
        }),
        ...keyNodes,
        leaf({
          role: "AXButton",
          label: "shift",
          identifier: "shift",
          frame: { x: 0.01, y: 0.8, width: 0.12, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "space",
          identifier: "space",
          frame: { x: 0.25, y: 0.86, width: 0.5, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Search",
          identifier: "Search",
          frame: { x: 0.76, y: 0.86, width: 0.22, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "delete",
          identifier: "delete",
          frame: { x: 0.86, y: 0.8, width: 0.12, height: 0.06 },
        }),
      ],
    };

    const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(compact).toEqual([
      '  AXTextField value="Search" [focused] @(0.44,0.57)',
      "  [software keyboard visible (0.01,0.675,0.977,0.245) — use `keyboard` tool]",
      '  AXButton "delete" id="delete" @(0.92,0.83)',
      '  AXButton "Search" id="Search" @(0.87,0.89)',
    ]);

    const raw = elementLines(formatDescribeTree(root, { source: "ax-service", raw: true }));
    expect(raw.length).toBe(31);
    expect(raw.some((l) => l.includes('AXGroup "Q"'))).toBe(true);
  });

  it("keeps bounds for Mac sliders/steppers/splitters, Android SeekBars, Chromium range inputs, and unlabeled canvases", () => {
    const macRoot: DescribeNode = {
      role: "AXApplication",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXSlider",
          label: "Volume",
          frame: { x: 0.1, y: 0.2, width: 0.6, height: 0.04 },
        }),
        leaf({
          role: "AXIncrementor",
          label: "Count",
          frame: { x: 0.1, y: 0.3, width: 0.1, height: 0.04 },
        }),
        leaf({
          role: "AXSplitter",
          label: "Divider",
          frame: { x: 0.5, y: 0.1, width: 0.01, height: 0.8 },
        }),
      ],
    };
    const macOut = formatDescribeTree(macRoot, { source: "macos-devtools" });
    expect(macOut).toContain('AXSlider "Volume" (0.1,0.2,0.6,0.04)');
    expect(macOut).toContain('AXIncrementor "Count" (0.1,0.3,0.1,0.04)');
    expect(macOut).toContain('AXSplitter "Divider" (0.5,0.1,0.01,0.8)');

    const androidRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AppCompatSeekBar",
          label: "Seek",
          frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.05 },
        }),
        leaf({
          role: "RatingBar",
          label: "Stars",
          frame: { x: 0.1, y: 0.6, width: 0.5, height: 0.05 },
        }),
      ],
    };
    const androidOut = formatDescribeTree(androidRoot, { source: "uiautomator" });
    expect(androidOut).toContain('AppCompatSeekBar "Seek" (0.1,0.5,0.8,0.05)');
    expect(androidOut).toContain('RatingBar "Stars" (0.1,0.6,0.5,0.05)');

    const webRoot: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "input",
          label: "Opacity",
          value: "50",
          adjustable: true,
          frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
        }),
        leaf({ role: "canvas", frame: { x: 0, y: 0.2, width: 1, height: 0.6 } }),
        // Tiny 1x1 tracking canvas stays omitted.
        leaf({ role: "canvas", frame: { x: 0, y: 0, width: 0.002, height: 0.002 } }),
      ],
    };
    const webOut = formatDescribeTree(webRoot, { source: "cdp-dom" });
    expect(webOut).toContain('input "Opacity" value="50" (0.1,0.1,0.5,0.04)');
    expect(webOut).toContain("  canvas (0,0.2,1,0.6)");
    expect(webOut).not.toContain("(0,0,0.002,0.002)");
  });

  it("collapses localized iOS software keyboards using UIKit identifiers", () => {
    const qwerty = [
      ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
      ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
      ["Z", "X", "C", "V", "B", "N", "M"],
    ];
    const keyNodes: DescribeNode[] = [];
    qwerty.forEach((row, r) => {
      row.forEach((letter, c) => {
        keyNodes.push(
          leaf({
            role: "AXGroup",
            label: letter,
            frame: { x: 0.01 + c * 0.098, y: 0.675 + r * 0.062, width: 0.095, height: 0.06 },
          })
        );
      });
    });

    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        ...keyNodes,
        leaf({
          role: "AXGroup",
          label: "usuń",
          identifier: "delete",
          frame: { x: 0.86, y: 0.8, width: 0.12, height: 0.06 },
        }),
        leaf({
          role: "AXGroup",
          label: "cyfry",
          identifier: "more",
          frame: { x: 0.01, y: 0.86, width: 0.12, height: 0.06 },
        }),
        leaf({
          role: "AXGroup",
          label: " ",
          identifier: "space",
          frame: { x: 0.25, y: 0.86, width: 0.5, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "szukaj",
          identifier: "Search",
          frame: { x: 0.76, y: 0.86, width: 0.22, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Next keyboard",
          identifier: "globe",
          value: "English (US)",
          frame: { x: 0.05, y: 0.93, width: 0.1, height: 0.06 },
        }),
      ],
    };

    const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(compact).toEqual([
      "  [software keyboard visible (0.01,0.675,0.977,0.315) — use `keyboard` tool]",
      '  AXGroup "usuń" id="delete" @(0.92,0.83)',
      '  AXButton "szukaj" id="Search" @(0.87,0.89)',
    ]);
  });

  it("does not collapse an app-drawn QWERTY keyboard that lacks system markers", () => {
    const qwerty = [
      ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
      ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
      ["Z", "X", "C", "V", "B", "N", "M"],
    ];
    const keyNodes: DescribeNode[] = [];
    qwerty.forEach((row, r) => {
      row.forEach((letter, c) => {
        keyNodes.push(
          leaf({
            role: "AXButton",
            label: letter,
            frame: { x: 0.01 + c * 0.098, y: 0.68 + r * 0.06, width: 0.09, height: 0.055 },
          })
        );
      });
    });
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        ...keyNodes,
        leaf({
          role: "AXButton",
          label: "Shift",
          frame: { x: 0.01, y: 0.8, width: 0.12, height: 0.055 },
        }),
        leaf({
          role: "AXButton",
          label: "Space",
          frame: { x: 0.25, y: 0.86, width: 0.4, height: 0.055 },
        }),
        leaf({
          role: "AXButton",
          label: "Delete",
          frame: { x: 0.85, y: 0.8, width: 0.12, height: 0.055 },
        }),
        leaf({
          role: "AXButton",
          label: "Return",
          frame: { x: 0.75, y: 0.86, width: 0.2, height: 0.055 },
        }),
      ],
    };

    const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(compact).toHaveLength(30);
    expect(compact.some((l) => l.includes("software keyboard"))).toBe(false);
  });

  it("suppresses bare Android Chrome compositor SurfaceView when WebView or +cdp content is present", () => {
    const chromeRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "SurfaceView", frame: { x: 0, y: 0, width: 1, height: 1 } }),
        {
          role: "WebView",
          frame: { x: 0, y: 0.1, width: 1, height: 0.9 },
          children: [
            leaf({
              role: "Button",
              label: "Continue",
              clickable: true,
              frame: { x: 0.2, y: 0.4, width: 0.6, height: 0.08 },
            }),
          ],
        },
      ],
    };
    const withWebView = formatDescribeTree(chromeRoot, { source: "uiautomator" });
    expect(withWebView).not.toContain("SurfaceView");
    expect(withWebView).toContain('Button "Continue"');

    const cdpRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "SurfaceView", frame: { x: 0, y: 0, width: 1, height: 1 } }),
        leaf({
          role: "button",
          label: "Submit",
          clickable: true,
          frame: { x: 0.2, y: 0.4, width: 0.6, height: 0.08 },
        }),
      ],
    };
    const withCdp = formatDescribeTree(cdpRoot, { source: "android-devtools+cdp" });
    expect(withCdp).not.toContain("SurfaceView");

    const gameRoot: DescribeNode = {
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [leaf({ role: "SurfaceView", frame: { x: 0, y: 0, width: 1, height: 1 } })],
    };
    expect(formatDescribeTree(gameRoot, { source: "uiautomator" })).toContain(
      "  SurfaceView (0,0,1,1)"
    );
  });

  it("does not collapse a vertical A-Z index bar or narrow letter strip", () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: alphabet.map((letter, idx) =>
        leaf({
          role: "AXButton",
          label: letter,
          frame: { x: 0.94, y: 0.56 + idx * 0.015, width: 0.04, height: 0.015 },
        })
      ),
    };

    const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(compact).toHaveLength(26);
    expect(compact.some((l) => l.includes("software keyboard"))).toBe(false);
  });

  it("keeps full (x,y,w,h) bounds for zero-area clipped or off-viewport nodes", () => {
    const root: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "div",
          value: "Row 5",
          clickable: true,
          frame: { x: 0.001, y: 0.247, width: 0.998, height: 0 },
        }),
        leaf({
          role: "button",
          value: "Buy",
          identifier: "buy",
          clickable: true,
          frame: { x: 0, y: 1, width: 0.039, height: 0 },
        }),
      ],
    };
    const out = formatDescribeTree(root, { source: "cdp-dom" });
    expect(out).toContain('div value="Row 5" [clickable] (0.001,0.247,0.998,0)');
    expect(out).toContain('button value="Buy" id="buy" [clickable] (0,1,0.039,0)');
  });

  it("emits large unlabeled images, iframes, and video surfaces with bounds in nested mode", () => {
    const webRoot: DescribeNode = {
      role: "document",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({ role: "img", frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.5 } }),
        leaf({ role: "iframe", frame: { x: 0.1, y: 0.65, width: 0.8, height: 0.3 } }),
        leaf({ role: "video", frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.3 } }),
      ],
    };
    const out = formatDescribeTree(webRoot, { source: "cdp-dom" });
    expect(out).toContain("  img (0.1,0.1,0.8,0.5)");
    expect(out).toContain("  iframe (0.1,0.65,0.8,0.3)");
    expect(out).toContain("  video (0.1,0.1,0.5,0.3)");
  });

  it("does not swallow isolated single-letter app buttons above the iOS software keyboard", () => {
    const qwerty = [
      ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
      ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
      ["Z", "X", "C", "V", "B", "N", "M"],
    ];
    const keyNodes: DescribeNode[] = [];
    qwerty.forEach((row, r) =>
      row.forEach((letter, c) =>
        keyNodes.push(
          leaf({
            role: "AXGroup",
            label: letter,
            frame: { x: 0.01 + c * 0.098, y: 0.675 + r * 0.062, width: 0.095, height: 0.06 },
          })
        )
      )
    );
    const root: DescribeNode = {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        leaf({
          role: "AXButton",
          label: "A",
          frame: { x: 0.05, y: 0.5, width: 0.08, height: 0.05 },
        }),
        leaf({
          role: "AXButton",
          label: "B",
          frame: { x: 0.05, y: 0.6, width: 0.08, height: 0.05 },
        }),
        ...keyNodes,
        leaf({
          role: "AXGroup",
          label: "shift",
          identifier: "shift",
          frame: { x: 0.01, y: 0.8, width: 0.12, height: 0.06 },
        }),
        leaf({
          role: "AXGroup",
          label: " ",
          identifier: "space",
          frame: { x: 0.25, y: 0.86, width: 0.5, height: 0.06 },
        }),
        leaf({
          role: "AXButton",
          label: "Return",
          identifier: "Return",
          frame: { x: 0.76, y: 0.86, width: 0.22, height: 0.06 },
        }),
      ],
    };
    const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
    expect(compact).toContain('  AXButton "A" @(0.09,0.525)');
    expect(compact).toContain('  AXButton "B" @(0.09,0.625)');
    expect(compact).toContain(
      "  [software keyboard visible (0.01,0.675,0.977,0.245) — use `keyboard` tool]"
    );
  });

  it("preserves a row of 5+ single-letter app buttons right above the iOS keyboard and collapses landscape/iPad geometries", () => {
    const qwerty = [
      ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
      ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
      ["Z", "X", "C", "V", "B", "N", "M"],
    ];

    const buildKeyboard = (topY: number, pitch: number, keyHeight: number): DescribeNode[] => {
      const nodes: DescribeNode[] = [];
      qwerty.forEach((row, r) =>
        row.forEach((letter, c) =>
          nodes.push(
            leaf({
              role: "AXGroup",
              label: letter,
              frame: {
                x: 0.01 + c * 0.098,
                y: topY + r * pitch,
                width: 0.095,
                height: keyHeight,
              },
            })
          )
        )
      );
      const bottomLetterY = topY + 2 * pitch;
      const spaceY = bottomLetterY + pitch;
      nodes.push(
        leaf({
          role: "AXGroup",
          label: "shift",
          identifier: "shift",
          frame: { x: 0.01, y: bottomLetterY, width: 0.12, height: keyHeight },
        }),
        leaf({
          role: "AXGroup",
          label: " ",
          identifier: "space",
          frame: { x: 0.25, y: spaceY, width: 0.5, height: keyHeight },
        }),
        leaf({
          role: "AXButton",
          label: "Return",
          identifier: "Return",
          frame: { x: 0.76, y: spaceY, width: 0.22, height: keyHeight },
        })
      );
      return nodes;
    };

    // 1. Six single-letter quiz/chip buttons ("A".."F") at y=0.56 and tightly spaced thin chips
    // at y=0.645 (height=0.018) right above a portrait keyboard (y=0.665) must both survive.
    for (const [chipY, chipH] of [
      [0.56, 0.04],
      [0.645, 0.018],
    ] as const) {
      const chips = ["A", "B", "C", "D", "E", "F"].map((letter, idx) =>
        leaf({
          role: "AXButton",
          label: letter,
          frame: { x: 0.05 + idx * 0.15, y: chipY, width: 0.1, height: chipH },
        })
      );
      const portraitWithChips: DescribeNode = {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [...chips, ...buildKeyboard(0.665, 0.062, 0.055)],
      };
      const portraitOut = elementLines(
        formatDescribeTree(portraitWithChips, { source: "ax-service" })
      );
      for (const letter of ["A", "B", "C", "D", "E", "F"]) {
        expect(portraitOut.some((l) => l.startsWith(`  AXButton "${letter}" @(`))).toBe(true);
      }
      expect(portraitOut).toContain(
        "  [software keyboard visible (0.01,0.665,0.977,0.241) — use `keyboard` tool]"
      );
    }

    // 2. Landscape iPhone (row pitch 0.115, key height 0.105) and iPad (row pitch 0.105, key height 0.095).
    for (const [topY, pitch, height, keyboardHeight] of [
      [0.53, 0.115, 0.105, 0.45],
      [0.58, 0.105, 0.095, 0.41],
    ] as const) {
      const root: DescribeNode = {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXTextField",
            value: "Query",
            focused: true,
            frame: { x: 0.05, y: 0.35, width: 0.9, height: 0.06 },
          }),
          ...buildKeyboard(topY, pitch, height),
        ],
      };
      const out = elementLines(formatDescribeTree(root, { source: "ax-service" }));
      expect(out).toContain(
        `  [software keyboard visible (0.01,${topY},0.977,${keyboardHeight}) — use \`keyboard\` tool]`
      );
      expect(out.some((l) => l.includes('AXGroup "Q"'))).toBe(false);
    }
  });

  describe("iOS keyboards in other scripts and pages", () => {
    const searchField = leaf({
      role: "AXTextField",
      value: "Search",
      focused: true,
      frame: { x: 0.042, y: 0.554, width: 0.766, height: 0.043 },
    });

    function keyRow(labels: string[], y: number, left: number, right: number): DescribeNode[] {
      const width = (right - left) / labels.length;
      return labels.map((label, i) =>
        leaf({ role: "AXGroup", label, frame: { x: left + i * width, y, width, height: 0.062 } })
      );
    }

    function systemKeyboard(rows: string[][]): DescribeNode[] {
      return [
        ...keyRow(rows[0]!, 0.675, 0.012, 0.995),
        ...keyRow(rows[1]!, 0.737, 0.012, 0.995),
        leaf({
          role: "AXButton",
          label: "shift",
          identifier: "shift",
          frame: { x: 0.012, y: 0.799, width: 0.089, height: 0.062 },
        }),
        ...keyRow(rows[2]!, 0.799, 0.101, 0.866),
        leaf({
          role: "AXGroup",
          label: "delete",
          identifier: "delete",
          frame: { x: 0.866, y: 0.799, width: 0.129, height: 0.062 },
        }),
        leaf({
          role: "AXGroup",
          label: "more",
          identifier: "more",
          frame: { x: 0.012, y: 0.86, width: 0.123, height: 0.062 },
        }),
        leaf({
          role: "AXButton",
          label: "Emoji",
          identifier: "emoji",
          frame: { x: 0.134, y: 0.86, width: 0.123, height: 0.062 },
        }),
        leaf({
          role: "AXGroup",
          label: " ",
          identifier: "space",
          frame: { x: 0.257, y: 0.86, width: 0.491, height: 0.062 },
        }),
        leaf({
          role: "AXButton",
          label: "search",
          identifier: "Search",
          frame: { x: 0.748, y: 0.86, width: 0.246, height: 0.062 },
        }),
      ];
    }

    it.each([
      [
        "Cyrillic",
        [
          ["Й", "Ц", "У", "К", "Е", "Н", "Г", "Ш", "Щ", "З", "Х"],
          ["Ф", "Ы", "В", "А", "П", "Р", "О", "Л", "Д", "Ж", "Э"],
          ["Я", "Ч", "С", "М", "И", "Т", "Ь", "Б", "Ю"],
        ],
      ],
      [
        "Greek",
        [
          ["Ε", "Ρ", "Τ", "Υ", "Θ", "Ι", "Ο", "Π", "´"],
          ["Α", "Σ", "Δ", "Φ", "Γ", "Η", "Ξ", "Κ", "Λ"],
          ["Ζ", "Χ", "Ψ", "Ω", "Β", "Ν", "Μ"],
        ],
      ],
      [
        "123",
        [
          ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
          ["-", "/", ":", ";", "(", ")", "$", "ampersand", "@", '"'],
          [".", ",", "?", "!", "'"],
        ],
      ],
      [
        "#+=",
        [
          ["[", "]", "{", "}", "#", "%", "^", "*", "+", "="],
          ["_", "\\", "|", "~", "<", ">", "€", "£", "¥", "•"],
          [".", ",", "?", "!", "'"],
        ],
      ],
    ])("collapses the %s keyboard into one line with its frame", (_name, rows) => {
      const root: DescribeNode = {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [searchField, ...systemKeyboard(rows)],
      };

      expect(elementLines(formatDescribeTree(root, { source: "ax-service" }))).toEqual([
        '  AXTextField value="Search" [focused] @(0.425,0.576)',
        "  [software keyboard visible (0.012,0.675,0.983,0.247) — use `keyboard` tool]",
        '  AXGroup "delete" id="delete" @(0.93,0.83)',
        '  AXButton "search" id="Search" @(0.871,0.891)',
      ]);
    });

    it("keeps unlabeled buttons and app controls beside a narrower keyboard out of it", () => {
      const keyboard = systemKeyboard([
        ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
        ["A", "S", "D", "F", "G", "H", "J", "K", "L"],
        ["Z", "X", "C", "V", "B", "N", "M"],
      ]).map((n) => ({ ...n, frame: { ...n.frame, x: n.frame.x * 0.7 } }));
      const root: DescribeNode = {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          searchField,
          ...keyboard,
          leaf({
            role: "AXButton",
            label: "Send",
            frame: { x: 0.85, y: 0.675, width: 0.1, height: 0.062 },
          }),
          leaf({ role: "AXButton", frame: { x: 0.3, y: 0.737, width: 0.05, height: 0.062 } }),
        ],
      };

      const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
      expect(compact).toContain(
        "  [software keyboard visible (0.008,0.675,0.721,0.247) — use `keyboard` tool]"
      );
      expect(compact).toContain('  AXButton "Send" @(0.9,0.706)');
      expect(compact).toContain("  AXButton @(0.325,0.768)");
    });

    it("keeps every emoji key, which carries its own identifier", () => {
      const emojiColumns = [0.025, 0.139, 0.254, 0.368, 0.483, 0.597, 0.746, 0.861];
      const emoji = Array.from("😂☺💕👍🙈😴😀🥹❤😊😔✌😎😄😃😅😆😉😍😘😜🤔😏😒😁😌👀😋😇🤗😭🥰");
      const emojiKeys = [0.651, 0.695, 0.739, 0.783].flatMap((y, r) =>
        emojiColumns.map((x, c) => {
          const label = emoji[r * emojiColumns.length + c]!;
          return leaf({
            role: "AXGroup",
            label,
            identifier: label,
            frame: { x, y, width: 0.08, height: 0.037 },
          });
        })
      );
      const root: DescribeNode = {
        role: "AXGroup",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          leaf({
            role: "AXButton",
            label: "Dictate",
            identifier: "Dictate",
            frame: { x: 0.726, y: 0.502, width: 0.043, height: 0.025 },
          }),
          ...emojiKeys,
          leaf({
            role: "AXGroup",
            label: "delete",
            identifier: "delete",
            frame: { x: 0.877, y: 0.868, width: 0.123, height: 0.046 },
          }),
          leaf({
            role: "AXButton",
            label: "Dictate",
            identifier: "dictation",
            frame: { x: 0.81, y: 0.921, width: 0.169, height: 0.079 },
          }),
        ],
      };

      const compact = elementLines(formatDescribeTree(root, { source: "ax-service" }));
      expect(compact.some((l) => l.includes("software keyboard"))).toBe(false);
      expect(compact.filter((l) => / id="[^a-zA-Z]/.test(l))).toHaveLength(32);
    });
  });

  describe("compact tree", () => {
    const frame = { x: 0.1, y: 0.2, width: 0.4, height: 0.05 };
    const screen = (...children: DescribeNode[]): DescribeNode => ({
      role: "Screen",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children,
    });
    const compact = (root: DescribeNode) =>
      formatDescribeTree(root, { source: "android-devtools", compact: true });

    it("puts one element on a line, with its tap point and no lead line", () => {
      const row: DescribeNode = {
        role: "LinearLayout",
        label: "Battery / 80%",
        clickable: true,
        frame,
        children: [
          leaf({ role: "TextView", label: "Battery", frame }),
          leaf({ role: "TextView", label: "80%", frame }),
        ],
      };

      expect(compact(screen(row))).toBe('"Battery / 80%" @(0.3,0.225)');
    });

    it("keeps a repeated text that carries state or its own id", () => {
      const row: DescribeNode = {
        role: "LinearLayout",
        label: "Wi-Fi / On",
        clickable: true,
        frame,
        children: [
          leaf({ role: "TextView", label: "Wi-Fi", identifier: "com.example:id/title", frame }),
          leaf({ role: "TextView", label: "On", selected: true, frame }),
        ],
      };

      const out = compact(screen(row));
      expect(out).toContain('text "Wi-Fi" id="title"');
      expect(out).toMatch(/text "On" \[.*selected.*\]/);
    });

    it("keeps the state, value, and long press an agent acts on", () => {
      const out = compact(
        screen(
          leaf({ role: "Switch", label: "Wi-Fi", clickable: true, checked: true, frame }),
          leaf({ role: "EditText", label: "Name", value: "Ada", focused: true, frame }),
          leaf({ role: "TextView", label: "Photo", clickable: true, longClickable: true, frame }),
          leaf({ role: "Button", label: "Save", clickable: true, disabled: true, frame })
        )
      );

      expect(out).toMatch(/Switch "Wi-Fi" \[.*checked.*\]/);
      expect(out).toMatch(/EditText "Name" value="Ada" \[.*focused.*\]/);
      expect(out).toMatch(/"Photo" \[long-clickable\]/);
      expect(out).toMatch(/Button "Save" \[.*disabled.*\]/);
    });

    it("keeps an unlabeled tap target, with its role", () => {
      const out = compact(screen(leaf({ role: "ImageView", clickable: true, frame })));
      expect(out).toContain("ImageView [clickable] @(0.3,0.225)");
    });

    it("keeps the lead lines of a Mac app, whose coordinates differ", () => {
      const out = formatDescribeTree(screen(leaf({ role: "AXButton", label: "Save", frame })), {
        source: "macos-devtools",
        compact: true,
      });
      expect(out).toContain("app window");
      expect(out).toContain("Mouse only");
    });
  });
});

describe("formatDescribeTree with an Android software keyboard", () => {
  const key = (label: string, index: number, attrs = "") =>
    `<node class="android.widget.FrameLayout" content-desc="${label}" clickable="true" ${attrs} bounds="[${index * 100},1700][${index * 100 + 100},1900]" />`;
  const dump = (keyboardRoot: string, keys: string) => `<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" ${keyboardRoot} bounds="[0,1500][1080,2400]">${keys}</node>
  <node class="android.widget.FrameLayout" package="com.example" window-type="1" bounds="[0,0][1080,2400]">
    <node class="android.widget.EditText" package="com.example" text="Ada" focused="true" bounds="[0,200][1080,320]" />
  </node>
</hierarchy>`;
  const letters = [..."qwertyuiop"].map((letter, i) => key(letter, i)).join("");
  const render = (xml: string, raw?: boolean) =>
    elementLines(
      formatDescribeTree(parseUiAutomatorDump(xml, 1080, 2400), { source: "android-devtools", raw })
    );

  it("prints the input method window as one line and its action key", () => {
    const action = key(
      "Terminé",
      8,
      'resource-id="com.google.android.inputmethod.latin:id/key_pos_ime_action"'
    );

    expect(render(dump('package="com.example.ime" window-type="2"', letters + action))).toEqual([
      "  [software keyboard visible (0,0.708,0.926,0.083) — use `keyboard` tool]",
      '  FrameLayout "Terminé" id="com.google.android.inputmethod.latin:id/key_pos_ime_action" [clickable] @(0.787,0.75)',
      '  TextField "Ada" [focused] @(0.5,0.108)',
    ]);
  });

  it("finds the action key of another keyboard by its label", () => {
    const out = render(
      dump('package="com.example.ime" window-type="2"', letters + key("Search", 8))
    );

    expect(out).toContain('  FrameLayout "Search" [clickable] @(0.787,0.75)');
    expect(out.join("\n")).not.toContain('"q"');
  });

  it("prints the text on the action key when its name differs", () => {
    const next = `<node class="android.view.ViewGroup" content-desc="Search" bounds="[800,1700][900,1900]"><node class="android.widget.TextView" text="Next" bounds="[820,1750][880,1850]" /></node>`;
    const xml = dump('package="com.example.ime" window-type="2"', letters + next);
    const out = formatDescribeTree(parseUiAutomatorDump(xml, 1080, 2400), {
      source: "android-devtools",
    });

    expect(out).toMatch(/ViewGroup "Search" @\(0.787,0.75\)\n +StaticText "Next"/);
  });

  describe("with a strip above the keys", () => {
    const chip = (label: string, index: number, attrs = "") =>
      `<node class="android.widget.FrameLayout" content-desc="${label}" clickable="true" ${attrs} bounds="[${index * 200},1550][${index * 200 + 200},1650]" />`;
    const renderStrip = (strip: string) =>
      render(dump('package="com.example.ime" window-type="2"', strip + letters));

    it("keeps word suggestions, also one that is a single letter or an action name", () => {
      const out = renderStrip(chip("I", 0) + chip("done", 1) + chip("hello", 2));

      expect(out.slice(0, 4)).toEqual([
        "  [software keyboard visible (0,0.708,0.926,0.083) — use `keyboard` tool]",
        '  FrameLayout "I" [clickable] @(0.093,0.667)',
        '  FrameLayout "done" [clickable] @(0.278,0.667)',
        '  FrameLayout "hello" [clickable] @(0.463,0.667)',
      ]);
      expect(out.join("\n")).not.toContain('"q"');
    });

    it("keeps an autofill chip that the password manager draws inside the strip", () => {
      const login = `<node class="android.view.ViewGroup" content-desc="ada@example.com, saved login" clickable="true" bounds="[200,1550][800,1650]" />`;
      const strip = `<node class="android.widget.FrameLayout" bounds="[0,1500][1080,1680]"><node class="android.view.SurfaceView" bounds="[200,1550][800,1650]">${login}</node></node>`;

      expect(renderStrip(strip)).toContain(
        '  ViewGroup "ada@example.com, saved login" [clickable] @(0.463,0.667)'
      );
    });

    it("folds the buttons that open a page of the keyboard", () => {
      const strip =
        chip("Menu", 0, 'resource-id="com.example.ime:id/key_pos_header_access_points_menu"') +
        chip("Emojis", 1, 'resource-id="com.example.ime:id/bee_item_layout"') +
        chip("Clipboard", 2) +
        chip("482913", 3);

      expect(renderStrip(strip).filter((l) => l.includes("0.667"))).toEqual([
        '  FrameLayout "482913" [clickable] @(0.648,0.667)',
      ]);
    });
  });

  it.each([
    ["an app window with a keyboard package", 'package="com.example.keyboard" window-type="1"'],
    ["a window of unknown type", 'package="com.google.android.inputmethod.latin"'],
  ])("prints every key of %s", (_name, root) => {
    expect(render(dump(root, letters)).filter((l) => l.includes("[clickable]"))).toHaveLength(10);
  });

  it("folds a keyboard that reports a focused key beside the focused field, as Gboard does", () => {
    const keys = key("Use voice typing", 9, 'focused="true"') + letters;
    const out = render(dump('package="com.example.ime" window-type="2"', keys)).join("\n");

    expect(out).toContain("software keyboard visible");
    expect(out).not.toContain('"q"');
  });

  it("prints an input method that shows no character keys in full", () => {
    const picker = key("Password for example.com", 0) + key("Open vault", 3);
    const out = render(dump('package="com.example.passwords" window-type="2"', picker));

    expect(out.join("\n")).toContain('"Password for example.com"');
  });

  it("prints every key with raw", () => {
    const out = formatDescribeTree(
      parseUiAutomatorDump(dump('package="com.example.ime" window-type="2"', letters), 1080, 2400),
      { source: "android-devtools", raw: true }
    );

    expect(out).toContain('"q"');
    expect(out).not.toContain("software keyboard visible");
  });
});
