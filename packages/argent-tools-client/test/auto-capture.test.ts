import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { setFlag } from "@argent/configuration-core";
import {
  AUTO_SCREENSHOT_TOOLS,
  AUTO_SCREENSHOT_DELAY_MS_BY_TOOL,
  VISUAL_ACTION_TOOLS,
  autoScreenshotEnabled,
  alwaysAutoScreenshotEnabled,
  AUTO_DESCRIBE_TOOLS,
  autoDescribeEnabled,
  shouldAutoDescribe,
  isVisualActionTool,
  isEffectivelyUnchangedTree,
  evaluateAdaptiveScreenshot,
  captureSettledScreen,
  containsSecretPlaceholder,
  getUdidFromArgs,
  normalizeToolName,
  shouldAutoScreenshot,
  getAutoScreenshotDelayMs,
  describedTree,
  awaitScreenSettled,
} from "../src/auto-capture.js";

// ---------------------------------------------------------------------------
// normalizeToolName
// ---------------------------------------------------------------------------
describe("normalizeToolName", () => {
  it("returns name unchanged when no prefix", () => {
    expect(normalizeToolName("gesture-tap")).toBe("gesture-tap");
  });

  it("strips mcp__argent__ prefix", () => {
    expect(normalizeToolName("mcp__argent__gesture-tap")).toBe("gesture-tap");
  });

  it("strips any prefix ending with __", () => {
    expect(normalizeToolName("prefix__other__gesture-swipe")).toBe("gesture-swipe");
  });

  it("handles tool names with hyphens", () => {
    expect(normalizeToolName("mcp__argent__launch-app")).toBe("launch-app");
  });
});

// ---------------------------------------------------------------------------
// getUdidFromArgs
// ---------------------------------------------------------------------------
describe("getUdidFromArgs", () => {
  it("returns udid from a valid args object", () => {
    expect(getUdidFromArgs({ udid: "ABCD-1234" })).toBe("ABCD-1234");
  });

  it("returns undefined when args is undefined", () => {
    expect(getUdidFromArgs(undefined)).toBeUndefined();
  });

  it("returns undefined when args is null", () => {
    expect(getUdidFromArgs(null)).toBeUndefined();
  });

  it("returns undefined when args has no udid", () => {
    expect(getUdidFromArgs({ x: 0.5, y: 0.5 })).toBeUndefined();
  });

  it("returns undefined when udid is not a string", () => {
    expect(getUdidFromArgs({ udid: 42 })).toBeUndefined();
  });

  it("returns undefined for non-object args", () => {
    expect(getUdidFromArgs("string-arg")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// shouldAutoScreenshot
// ---------------------------------------------------------------------------
describe("shouldAutoScreenshot", () => {
  it("returns true for every tool in AUTO_SCREENSHOT_TOOLS", () => {
    for (const tool of AUTO_SCREENSHOT_TOOLS) {
      expect(shouldAutoScreenshot(tool)).toBe(true);
    }
  });

  it("returns true for prefixed tool names", () => {
    expect(shouldAutoScreenshot("mcp__argent__gesture-tap")).toBe(true);
    expect(shouldAutoScreenshot("mcp__argent__launch-app")).toBe(true);
  });

  it("returns the screen after await-ui-element, settled like a tap", () => {
    expect(shouldAutoScreenshot("mcp__argent__await-ui-element")).toBe(true);
    expect(shouldAutoDescribe("mcp__argent__await-ui-element")).toBe(true);
    expect(getAutoScreenshotDelayMs("await-ui-element")).toBe(
      getAutoScreenshotDelayMs("gesture-tap")
    );
  });

  it("returns false for screenshot", () => {
    expect(shouldAutoScreenshot("screenshot")).toBe(false);
  });

  it("returns false for prefixed screenshot", () => {
    expect(shouldAutoScreenshot("mcp__argent__screenshot")).toBe(false);
  });

  it("returns false for excluded tools", () => {
    expect(shouldAutoScreenshot("describe")).toBe(false);
    expect(shouldAutoScreenshot("mcp__argent__describe")).toBe(false);
    expect(shouldAutoScreenshot("list-devices")).toBe(false);
    expect(shouldAutoScreenshot("boot-device")).toBe(false);
    expect(shouldAutoScreenshot("simulator-server")).toBe(false);
    expect(shouldAutoScreenshot("activate-sso")).toBe(false);
  });

  it.each(["menu-bar", "mcp__argent__file-panel"])(
    "captures nothing after %s action list, which only reads",
    (tool) => {
      expect(shouldAutoScreenshot(tool, { udid: "u", action: "list" })).toBe(false);
      expect(shouldAutoDescribe(tool, { udid: "u", action: "list" })).toBe(false);
      expect(shouldAutoScreenshot(tool, { udid: "u", action: "choose" })).toBe(true);
      expect(shouldAutoDescribe(tool, { udid: "u", action: "choose" })).toBe(true);
    }
  );
});

// ---------------------------------------------------------------------------
// autoScreenshotEnabled — driven by the off-by-default `disable-auto-screenshot`
// flag (auto-screenshot is on unless the flag is set).
// ---------------------------------------------------------------------------
describe("autoScreenshotEnabled", () => {
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(() => {
    tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-screenshot-home-")));
    tmpProject = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-screenshot-proj-")));
    // Marker so resolveProjectRoot stops at tmpProject instead of walking up.
    fs.writeFileSync(path.join(tmpProject, "package.json"), "{}");
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("is on by default when the flag is unset", () => {
    expect(autoScreenshotEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(true);
  });

  it("is off when the flag is enabled globally", () => {
    setFlag("disable-auto-screenshot", true, "global", { homeDir: tmpHome });
    expect(autoScreenshotEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(false);
  });

  it("is off when the flag is enabled at project scope", () => {
    setFlag("disable-auto-screenshot", true, "project", { cwd: tmpProject });
    expect(autoScreenshotEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(false);
  });

  it("project scope overrides a global disable (explicit false re-enables)", () => {
    setFlag("disable-auto-screenshot", true, "global", { homeDir: tmpHome });
    setFlag("disable-auto-screenshot", false, "project", { cwd: tmpProject });
    expect(autoScreenshotEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// autoDescribeEnabled / shouldAutoDescribe — the element tree appended after
// the auto-screenshot, opt-out via `disable-auto-describe`.
// ---------------------------------------------------------------------------
describe("autoDescribeEnabled", () => {
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(() => {
    tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-describe-home-")));
    tmpProject = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-describe-proj-")));
    fs.writeFileSync(path.join(tmpProject, "package.json"), "{}");
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("is on by default when the flag is unset", () => {
    expect(autoDescribeEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(true);
  });

  it("is off when the flag is enabled globally", () => {
    setFlag("disable-auto-describe", true, "global", { homeDir: tmpHome });
    expect(autoDescribeEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(false);
  });

  it("is off when the flag is enabled at project scope", () => {
    setFlag("disable-auto-describe", true, "project", { cwd: tmpProject });
    expect(autoDescribeEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(false);
  });
});

describe("shouldAutoDescribe", () => {
  it("is true for every listed tool, with or without a client prefix", () => {
    for (const tool of AUTO_DESCRIBE_TOOLS) {
      expect(shouldAutoDescribe(tool)).toBe(true);
      expect(shouldAutoDescribe(`mcp__argent__${tool}`)).toBe(true);
    }
  });

  it("never follows describe or screenshot, nor non-interaction tools", () => {
    expect(AUTO_DESCRIBE_TOOLS.has("describe")).toBe(false);
    expect(shouldAutoDescribe("describe")).toBe(false);
    expect(shouldAutoDescribe("mcp__argent__describe")).toBe(false);
    expect(shouldAutoDescribe("screenshot")).toBe(false);
    expect(shouldAutoDescribe("list-devices")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getAutoScreenshotDelayMs
// ---------------------------------------------------------------------------
describe("getAutoScreenshotDelayMs", () => {
  const original = process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS;

  // Three of the tests below never set this themselves, and this package has no
  // ARGENT_*-stripping setup file the way tool-server does — so without this
  // they assert whatever the developer happens to have exported.
  beforeEach(() => {
    delete process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS;
    else process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS = original;
  });

  it("returns configured delay for each tool in the delay map", () => {
    for (const [tool, expected] of Object.entries(AUTO_SCREENSHOT_DELAY_MS_BY_TOOL)) {
      expect(getAutoScreenshotDelayMs(tool)).toBe(expected);
    }
  });

  it("caps every in-app settle wait at 3s", () => {
    const appLaunchTools = new Set(["launch-app", "restart-app", "open-url"]);
    for (const [tool, ms] of Object.entries(AUTO_SCREENSHOT_DELAY_MS_BY_TOOL)) {
      if (appLaunchTools.has(tool)) continue;
      expect(ms, tool).toBeLessThanOrEqual(3000);
    }
  });

  it("caps the settle after run-sequence like a tap", () => {
    expect(AUTO_SCREENSHOT_DELAY_MS_BY_TOOL["run-sequence"]).toBe(
      AUTO_SCREENSHOT_DELAY_MS_BY_TOOL["gesture-tap"]
    );
  });

  it("returns default 1400ms for an unknown tool", () => {
    expect(getAutoScreenshotDelayMs("some-new-tool")).toBe(1400);
  });

  it("normalizes prefixed tool names", () => {
    expect(getAutoScreenshotDelayMs("mcp__argent__gesture-tap")).toBe(
      AUTO_SCREENSHOT_DELAY_MS_BY_TOOL["gesture-tap"]
    );
    expect(getAutoScreenshotDelayMs("mcp__argent__launch-app")).toBe(
      AUTO_SCREENSHOT_DELAY_MS_BY_TOOL["launch-app"]
    );
  });

  it("uses env override as a floor", () => {
    process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS = "2000";
    expect(getAutoScreenshotDelayMs("gesture-tap")).toBe(2000); // 1500 < 2000 → 2000
    expect(getAutoScreenshotDelayMs("keyboard")).toBe(2000); // 300 < 2000 → 2000
  });

  it("does not lower delay below the per-tool value", () => {
    process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS = "500";
    expect(getAutoScreenshotDelayMs("launch-app")).toBe(3000); // 3000 > 500 → 3000
  });

  it("ignores non-numeric env override", () => {
    process.env.ARGENT_AUTO_SCREENSHOT_DELAY_MS = "abc";
    expect(getAutoScreenshotDelayMs("gesture-tap")).toBe(1500);
  });
});

// ---------------------------------------------------------------------------
// shouldAutoScreenshot — unified tools trigger one screenshot regardless of platform
// ---------------------------------------------------------------------------
describe("shouldAutoScreenshot — unified surface", () => {
  it("returns true for unified interaction tools", () => {
    for (const t of [
      "gesture-tap",
      "gesture-swipe",
      "button",
      "keyboard",
      "paste",
      "rotate",
      "fold",
      "launch-app",
      "restart-app",
      "open-url",
      "run-sequence",
    ]) {
      expect(shouldAutoScreenshot(t)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// containsSecretPlaceholder — the auto-screenshot must not render a just-typed
// secret back into model context as pixels
// ---------------------------------------------------------------------------
describe("containsSecretPlaceholder", () => {
  it("detects a placeholder in flat keyboard args", () => {
    expect(containsSecretPlaceholder({ udid: "X", text: "{{secret:APP_PASSWORD}}" })).toBe(true);
  });

  it("detects a placeholder nested in run-sequence steps", () => {
    expect(
      containsSecretPlaceholder({
        udid: "X",
        steps: [
          { tool: "gesture-tap", args: { x: 0.5, y: 0.5 } },
          { tool: "keyboard", args: { text: "user@{{secret:PW}}" } },
        ],
      })
    ).toBe(true);
  });

  it("returns false for ordinary args", () => {
    expect(containsSecretPlaceholder({ udid: "X", text: "hello" })).toBe(false);
    expect(containsSecretPlaceholder(undefined)).toBe(false);
  });

  it("fails safe (true) on unserializable args", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(containsSecretPlaceholder(circular)).toBe(true);
  });

  it("does NOT cover the separate submit call the keyboard tool now forces", () => {
    // The asymmetry the skipped-screenshot note has to warn about. `keyboard`
    // rejects `{ text, key }`, so submitting after typing a secret is a second
    // call — and that call's own arguments carry no placeholder, so the scan
    // says false and the capture fires. `keyboard` is in AUTO_SCREENSHOT_TOOLS,
    // so the image is taken 300ms after the Enter lands, over a screen that may
    // still show the plaintext.
    expect(containsSecretPlaceholder({ udid: "X", key: "enter" })).toBe(false);
    expect(shouldAutoScreenshot("keyboard")).toBe(true);
    // The one form that keeps the skip across both steps: `run-sequence` is
    // scanned as a whole request, and is itself in AUTO_SCREENSHOT_TOOLS — so
    // without the scan reaching into its steps it would capture the same screen.
    expect(
      containsSecretPlaceholder({
        udid: "X",
        steps: [
          { tool: "keyboard", args: { text: "{{secret:PW}}" } },
          { tool: "keyboard", args: { key: "enter" } },
        ],
      })
    ).toBe(true);
    expect(shouldAutoScreenshot("run-sequence")).toBe(true);
  });
});

const TREE_A = "button Done (0.1,0.2,0.3,0.1)";

describe("describedTree", () => {
  it("puts describe's hint before the tree", () => {
    expect(describedTree({ description: TREE_A, hint: "2 elements omitted." })).toBe(
      `Hint: 2 elements omitted.\n${TREE_A}`
    );
  });

  it("leaves out a hint the tree already contains", () => {
    const description = `Focusable: (none reported)\n\nNote: Wait and call describe again.`;

    expect(describedTree({ description, hint: "Wait and call describe again." })).toBe(description);
  });

  it.each([null, undefined, {}, { description: "" }, { description: 3 }])(
    "has no tree for %j",
    (result) => {
      expect(describedTree(result)).toBeUndefined();
    }
  );
});

describe("awaitScreenSettled", () => {
  it("waits once more while an app is still launching", async () => {
    const idleResults = [{ settled: false, launching: true }, { settled: true }];
    const calls: unknown[] = [];
    const call = async (name: string, args: Record<string, unknown>) => {
      calls.push([name, args]);
      return idleResults.shift();
    };

    const result = await awaitScreenSettled(
      call,
      "emulator-5554",
      "gesture-tap",
      new AbortController().signal,
      1000
    );

    expect(calls).toEqual([
      ["await-screen-idle", { udid: "emulator-5554", timeoutMs: 1500 }],
      ["await-screen-idle", { udid: "emulator-5554", timeoutMs: 3000 }],
    ]);
    expect(result.settled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// alwaysAutoScreenshotEnabled & evaluateAdaptiveScreenshot
// ---------------------------------------------------------------------------
describe("alwaysAutoScreenshotEnabled", () => {
  let tmpHome: string;
  let tmpProject: string;

  beforeEach(() => {
    tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-always-ss-home-")));
    tmpProject = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-always-ss-proj-")));
    fs.writeFileSync(path.join(tmpProject, "package.json"), "{}");
  });

  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  });

  it("is off by default and respects global and project flags", () => {
    expect(alwaysAutoScreenshotEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(false);
    setFlag("always-auto-screenshot", true, "global", { homeDir: tmpHome });
    expect(alwaysAutoScreenshotEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(true);
    setFlag("always-auto-screenshot", false, "project", { cwd: tmpProject });
    expect(alwaysAutoScreenshotEnabled({ homeDir: tmpHome, cwd: tmpProject })).toBe(false);
  });
});

const RICH_TREE = [
  "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
  '  AXHeading "Settings" @(0.2,0.16)',
  '  AXButton "General" id="com.apple.settings.general" @(0.5,0.36)',
  '  AXButton "Accessibility" id="com.apple.settings.accessibility" @(0.5,0.42)',
  '  AXButton "Camera" id="com.apple.settings.camera" @(0.5,0.6)',
].join("\n");

describe("evaluateAdaptiveScreenshot", () => {
  it("skips the screenshot when a routine action settles onto a rich changed tree", () => {
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "mcp__argent__gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service", description: RICH_TREE },
        treeText: RICH_TREE,
        treeUnchanged: false,
      })
    ).toEqual({ capture: false, reason: "rich-tree" });
  });

  it("captures when alwaysFlag is enabled", () => {
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        alwaysFlag: true,
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service", description: RICH_TREE },
        treeText: RICH_TREE,
      })
    ).toEqual({ capture: true, reason: "always-flag" });
  });

  it("captures for visual-spatial tools even on a rich settled tree", () => {
    for (const tool of VISUAL_ACTION_TOOLS) {
      expect(
        evaluateAdaptiveScreenshot({
          toolName: `mcp__argent__${tool}`,
          settled: true,
          treeEnabled: true,
          describeResult: { source: "ax-service", description: RICH_TREE },
          treeText: RICH_TREE,
        })
      ).toEqual({ capture: true, reason: "visual-action" });
    }
  });

  it("captures when auto-describe is disabled or returned no tree", () => {
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: false,
        treeText: RICH_TREE,
      })
    ).toEqual({ capture: true, reason: "no-tree" });

    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        treeText: undefined,
      })
    ).toEqual({ capture: true, reason: "no-tree" });
  });

  it("captures when the screen did not settle", () => {
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "launch-app",
        settled: false,
        treeEnabled: true,
        describeResult: { source: "ax-service", description: RICH_TREE },
        treeText: RICH_TREE,
      })
    ).toEqual({ capture: true, reason: "unsettled" });
  });

  it("captures when the tree is degraded, partial, macOS fallback, or TV focus-only", () => {
    for (const describeResult of [
      { source: "ax-service", should_restart: true },
      { source: "ax-service", hint: "Snapshot truncated." },
      { source: "macos-fallback" },
      { source: "tv-focus" },
    ]) {
      expect(
        evaluateAdaptiveScreenshot({
          toolName: "gesture-tap",
          settled: true,
          treeEnabled: true,
          describeResult,
          treeText: RICH_TREE,
        })
      ).toEqual({ capture: true, reason: "degraded-tree" });
    }
  });

  it("captures on an unchanged tree after a mutating action, but not after await-ui-element", () => {
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service" },
        treeText: RICH_TREE,
        treeUnchanged: true,
      })
    ).toEqual({ capture: true, reason: "tree-unchanged" });

    expect(
      evaluateAdaptiveScreenshot({
        toolName: "await-ui-element",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service" },
        treeText: RICH_TREE,
        treeUnchanged: true,
      })
    ).toEqual({ capture: false, reason: "rich-tree" });
  });

  it("captures on sparse trees (< 3 elements) and excludes keyboard summaries from element count", () => {
    const sparse = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXButton "Done" @(0.5,0.1)',
      "  [software keyboard visible (0.002,0.675,0.996,0.325) — use `keyboard` tool]",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "launch-app",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service" },
        treeText: sparse,
      })
    ).toEqual({ capture: true, reason: "sparse-tree" });
  });

  it("captures on opaque visual surfaces (Canvas, childless WebView, [web-view], large photo) but not expanded WebViews", () => {
    const canvasTree = [
      "Source: cdp-dom | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  button "Draw" [clickable] @(0.5,0.1)',
      '  button "Clear" [clickable] @(0.8,0.1)',
      "  canvas (0,0.2,1,0.7)",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "cdp-dom" },
        treeText: canvasTree,
      })
    ).toEqual({ capture: true, reason: "opaque-visual-surface" });

    const emptyWebView = [
      "Source: uiautomator | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  Button "Back" [clickable] @(0.1,0.05)',
      '  TextView "Docs" @(0.5,0.05)',
      "  WebView (0,0.1,1,0.9)",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "launch-app",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "uiautomator" },
        treeText: emptyWebView,
      })
    ).toEqual({ capture: true, reason: "opaque-visual-surface" });

    const expandedWebView = [
      "Source: uiautomator | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      "  WebView (0,0.1,1,0.9)",
      '    Heading "Welcome" @(0.5,0.2)',
      '    Button "Sign in" [clickable] @(0.5,0.4)',
      '    Button "Learn more" [clickable] @(0.5,0.6)',
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "launch-app",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "uiautomator" },
        treeText: expandedWebView,
      })
    ).toEqual({ capture: false, reason: "rich-tree" });
  });

  it("captures a large web image that has only an id, such as a canvas in Android Chrome without CDP", () => {
    const chromeChrome = [
      '  Button "Home" id="com.android.chrome:id/home_button" [clickable,long-clickable] @(0.058,0.084)',
      '  LinearLayout "Your connection to this site is not secure" id="com.android.chrome:id/location_bar_status" [clickable,long-clickable] @(0.166,0.084)',
      '    Image "Your connection to this site is not secure" id="com.android.chrome:id/location_bar_status_icon" @(0.165,0.084)',
      '  TextField "data:text/html,<p>Big canvas</p>" id="com.android.chrome:id/url_bar" [clickable,long-clickable] @(0.413,0.084)',
      '  Button "New tab" id="com.android.chrome:id/optional_toolbar_button" [clickable,long-clickable] @(0.704,0.084)',
      '  Button "Switch or close tabs" id="com.android.chrome:id/tab_switcher_button" [clickable,long-clickable] @(0.825,0.084)',
      '  Button "More options" id="com.android.chrome:id/menu_button" [clickable] @(0.942,0.084)',
    ];
    const chromePage = (image: string) =>
      [
        "Source: android-devtools | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
        "  WebView [scrollable,focused] (0,0.115,1,0.86)",
        '    StaticText "Big canvas" @(0.5,0.122)',
        `    ${image}`,
        ...chromeChrome,
      ].join("\n");
    const evaluate = (treeText: string) =>
      evaluateAdaptiveScreenshot({
        toolName: "run-sequence",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "android-devtools" },
        treeText,
      });

    expect(evaluate(chromePage('Image id="c" (0.007,0.134,0.981,0.599)'))).toEqual({
      capture: true,
      reason: "opaque-visual-surface",
    });
    // A described photo or a small image keeps the tree-only result.
    expect(evaluate(chromePage('Image "Team photo" id="hero" (0.007,0.134,0.981,0.599)'))).toEqual({
      capture: false,
      reason: "rich-tree",
    });
    expect(evaluate(chromePage('Image id="c" (0.007,0.134,0.369,0.277)'))).toEqual({
      capture: false,
      reason: "rich-tree",
    });
    // The same image outside web content, after the WebView, is a native view.
    const nativeImage = [
      "Source: android-devtools | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      "  WebView [scrollable] (0,0.115,1,0.1)",
      '    StaticText "Banner" @(0.5,0.16)',
      '  Image id="com.example:id/hero" (0,0.25,1,0.6)',
      ...chromeChrome,
    ].join("\n");
    expect(evaluate(nativeImage)).toEqual({ capture: false, reason: "rich-tree" });
  });

  it("treats run-sequence as visual when any step is a visual-spatial tool", () => {
    expect(
      isVisualActionTool("run-sequence", {
        steps: [
          { tool: "gesture-tap", args: { x: 0.5, y: 0.5 } },
          { tool: "gesture-drag", args: { fromX: 0.1, fromY: 0.5, toX: 0.9, toY: 0.5 } },
        ],
      })
    ).toBe(true);
    expect(
      isVisualActionTool("run-sequence", {
        steps: [{ tool: "gesture-tap", args: { x: 0.5, y: 0.5 } }],
      })
    ).toBe(false);
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "run-sequence",
        args: { steps: [{ tool: "rotate", args: { orientation: "landscape" } }] },
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service" },
        treeText: RICH_TREE,
      })
    ).toEqual({ capture: true, reason: "visual-action" });
  });

  it("ignores standalone Android Chrome tab informational hint while still catching degraded hints and partial/stale flags", () => {
    const chromeHint =
      "The web content of this Chrome tab comes from the page DOM over Chrome DevTools, not from accessibility: roles and labels follow the HTML.";
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "android-devtools+cdp", hint: chromeHint },
        treeText: RICH_TREE,
      })
    ).toEqual({ capture: false, reason: "rich-tree" });

    for (const describeResult of [
      { source: "xcuitest-runner", partial: true },
      { source: "harmony-uitest", stale: true },
      { source: "android-devtools+cdp", hint: `${chromeHint}\nTruncated at 500 nodes.` },
    ]) {
      expect(
        evaluateAdaptiveScreenshot({
          toolName: "gesture-tap",
          settled: true,
          treeEnabled: true,
          describeResult,
          treeText: RICH_TREE,
        })
      ).toEqual({ capture: true, reason: "degraded-tree" });
    }
  });

  it("counts unlabeled clickable ViewGroups as unlabeled controls", () => {
    const rnToolbar = [
      "Source: android-devtools | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  TextView "Home" @(0.5,0.05)',
      '  TextView "Feed" @(0.5,0.1)',
      "  ViewGroup [clickable] @(0.1,0.95)",
      "  ViewGroup [clickable] @(0.4,0.95)",
      "  ViewGroup [clickable] @(0.7,0.95)",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "launch-app",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "android-devtools" },
        treeText: rnToolbar,
      })
    ).toEqual({ capture: true, reason: "unlabeled-controls" });
  });

  it("detects live clock ticks and lone [focused] flips as effectively unchanged while preserving switch and text changes", () => {
    const t1 = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXStaticText "09:41" @(0.1,0.03)',
      '  AXButton "Play" @(0.5,0.5)',
      '  AXButton "Bold Text" value="0" (0.09,0.29,0.82,0.03)',
    ].join("\n");
    const tClockTick = t1.replace('"09:41"', '"09:42"');
    const tMovedClock = t1.replace('"09:41" @(0.1,0.03)', '"09:42" @(0.1,0.5)');
    const tSwitchToggle = t1.replace('value="0"', 'value="1"');

    const chromiumBefore = [
      "Source: cdp-dom | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  button "Apply Theme" [clickable] @(0.5,0.5)',
      '  button "Reset" [clickable] @(0.5,0.6)',
    ].join("\n");
    const chromiumFocused = chromiumBefore.replace(
      'button "Apply Theme" [clickable]',
      'button "Apply Theme" [clickable,focused]'
    );

    expect(isEffectivelyUnchangedTree(t1, t1)).toBe(true);
    expect(isEffectivelyUnchangedTree(t1, tClockTick)).toBe(true);
    expect(isEffectivelyUnchangedTree(chromiumBefore, chromiumFocused)).toBe(true);
    expect(isEffectivelyUnchangedTree(t1, tMovedClock)).toBe(false);
    expect(isEffectivelyUnchangedTree(t1, tSwitchToggle)).toBe(false);
  });

  it("reads a line after its element ref prefix", () => {
    const labeledButtons = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Settings" @(0.5,0.08)',
      '  [e1] AXButton "General" @(0.5,0.3)',
      '  [e2] AXButton "Privacy" @(0.5,0.4)',
      '  [e3] AXButton "Display" @(0.5,0.5)',
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "launch-app",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service" },
        treeText: labeledButtons,
      })
    ).toEqual({ capture: false, reason: "rich-tree" });
  });

  it("counts a tree whose lines changed only their refs as unchanged", () => {
    const feed = (likeRefs: string[], updated: string) =>
      [
        "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
        `  AXStaticText "${updated}" @(0.5,0.05)`,
        ...likeRefs.map((ref, i) => `  [${ref}] AXButton "Like" @(0.5,0.${i + 2})`),
        '  [e9] AXButton "Color" @(0.5,0.9)',
      ].join("\n");
    const before = feed(["e1", "e2", "e3", "e4"], "Updated 1 min ago");
    const after = feed(["e11", "e12", "e13", "e14"], "Updated 2 min ago");

    expect(isEffectivelyUnchangedTree(before, after)).toBe(true);
    expect(isEffectivelyUnchangedTree(before, after.replace('"Color"', '"Colour"'))).toBe(false);
  });

  it("ignores a leading Hint line that comes or goes between otherwise identical trees", () => {
    const tree = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Settings" @(0.205,0.16)',
      '  AXButton "General" @(0.5,0.465)',
    ].join("\n");
    const withHint = `Hint: Argent could not verify all pre-boot accessibility settings.\n${tree}`;

    expect(isEffectivelyUnchangedTree(withHint, tree)).toBe(true);
    expect(isEffectivelyUnchangedTree(tree, withHint)).toBe(true);
    expect(isEffectivelyUnchangedTree(withHint, tree.replace('"General"', '"Privacy"'))).toBe(
      false
    );
  });

  it("captures fallback screenshot within the single capture deadline when deferred describe hangs", async () => {
    const calls: string[] = [];
    const started = Date.now();
    const parts = await captureSettledScreen({
      call: async () => ({ settled: true }),
      udid: "u",
      toolName: "gesture-tap",
      signal: new AbortController().signal,
      captureTimeoutMs: 300,
      tree: (s) =>
        new Promise((resolve) => {
          calls.push("tree-start");
          s.addEventListener("abort", () => resolve([]), { once: true });
        }),
      screenshot: async () => {
        calls.push("screenshot-start");
        return ["shot"];
      },
      shouldCaptureScreenshotAfterTree: () => true,
    });
    const elapsed = Date.now() - started;
    expect(parts).toEqual(["shot"]);
    expect(calls).toEqual(["tree-start", "screenshot-start"]);
    expect(elapsed).toBeLessThan(600);
  });

  it("captures for iOS Safari / SafariViewService via source + bundleId regardless of orientation", () => {
    const landscapeSafari = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Pick the Green Square" value="1" @(0.5,0.2)',
      '  AXButton "Back" id="BackButton" @(0.05,0.08)',
      '  AXTextField "Address" id="SearchFieldItemView?1" @(0.5,0.08)',
      '  AXButton "Tabs" id="TabBarItemTitleContainer" @(0.9,0.08)',
    ].join("\n");
    for (const describeResult of [
      { source: "ax-service", bundleId: "com.apple.mobilesafari" },
      { source: "xcuitest-runner", bundleId: "com.apple.SafariViewService" },
    ]) {
      expect(
        evaluateAdaptiveScreenshot({
          toolName: "open-url",
          settled: true,
          treeEnabled: true,
          describeResult,
          treeText: landscapeSafari,
        })
      ).toEqual({ capture: true, reason: "opaque-visual-surface" });
    }
  });

  it("captures when the iOS tree shows the app only as a SpringBoard scene card", () => {
    // Read right after a system permission alert is answered: SpringBoard still
    // shows Maps as a scene card, and the status bar is the only other content.
    const statusBar = [
      '  AXStaticText "15:10" hint="Swipe down with three fingers to reveal notifications., Swipe up with three fingers to reveal the control center, Double-tap to scroll to top" @(0.204,0.037)',
      '  AXImage "Wi-Fi" id="wifi" @(0.785,0.037)',
      '  AXGroup "Cellular" value="No signal" hint="Swipe down with three fingers to reveal notifications., Swipe up with three fingers to reveal the control center, Double-tap to scroll to top" @(0.715,0.036)',
      '  AXGroup "100% battery power" value="Not charging" hint="Swipe down with three fingers to reveal notifications., Swipe up with three fingers to reveal the control center, Double-tap to scroll to top" @(0.865,0.037)',
      '  AXGroup value="SSID, 3 of 3 Wi-Fi bars" id="3 of 3 Wi-Fi bars" hint="Swipe down with three fingers to reveal notifications., Swipe up with three fingers to reveal the control center, Double-tap to scroll to top" @(0.784,0.037)',
    ];
    const evaluateCard = (card: string) =>
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service", bundleId: "com.apple.springboard" },
        treeText: [
          "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
          card,
          ...statusBar,
        ].join("\n"),
        treeUnchanged: false,
      });
    for (const card of [
      '  AXGroup "Maps" id="card:com.apple.Maps:sceneID:com.apple.Maps-9A2632C9-D6E4-4660-8439-5DBDC301945A" @(0.5,0.5)',
      '  AXGroup "Maps" id="card:com.apple.Maps:sceneID:com.apple.Maps-9A2632C9-D6E4-4660-8439-5DBDC301945A" (0,0,1,1)',
    ]) {
      expect(evaluateCard(card)).toEqual({ capture: true, reason: "opaque-visual-surface" });
    }
    expect(
      evaluateCard(
        '  AXGroup "Maps" id="card:com.apple.Maps:sceneID:com.apple.Maps-9A2632C9-D6E4-4660-8439-5DBDC301945A" (0.95,0,0.05,0.05)'
      )
    ).toEqual({ capture: false, reason: "rich-tree" });
  });

  it("captures on occluded flat AX overlays (e.g. iOS Settings search suggestions over root rows)", () => {
    const settingsSearchOverlay = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Suggestions" @(0.5,0.119)',
      '  AXButton "Apps" @(0.5,0.177)',
      '  AXButton "Developer" @(0.5,0.247)',
      '  AXButton "General" id="com.apple.settings.general" @(0.5,0.244)',
      '  AXButton "Accessibility" id="com.apple.settings.accessibility" @(0.5,0.304)',
      '  AXTextField value="Search" [focused] @(0.425,0.576)',
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service", bundleId: "com.apple.Preferences" },
        treeText: settingsSearchOverlay,
      })
    ).toEqual({ capture: true, reason: "occluded-overlay" });

    const leakedUnderKeyboard = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Settings" @(0.2,0.16)',
      '  AXTextField value="Search" [focused] @(0.425,0.576)',
      "  [software keyboard visible (0.002,0.675,0.996,0.325) — use `keyboard` tool]",
      '  AXButton "StandBy" id="com.apple.settings.standBy" @(0.5,0.72)',
      '  AXButton "Screen Time" id="com.apple.settings.screenTime" @(0.5,0.82)',
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service", bundleId: "com.apple.Preferences" },
        treeText: leakedUnderKeyboard,
      })
    ).toEqual({ capture: true, reason: "occluded-overlay" });
  });

  it("ignores Android Chrome backing SurfaceView on +cdp / populated WebView trees while keeping standalone SurfaceView and Map", () => {
    const chromeSurface = [
      "Source: android-devtools+cdp | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  SurfaceView id="compositor_view" (0,0,1,1)',
      '  button "Sign in" [clickable] @(0.5,0.4)',
      '  button "Learn more" [clickable] @(0.5,0.5)',
      '  a "Privacy" [clickable] @(0.5,0.6)',
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "android-devtools+cdp" },
        treeText: chromeSurface,
      })
    ).toEqual({ capture: false, reason: "rich-tree" });

    const mapTree = [
      "Source: uiautomator | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  Button "Back" [clickable] @(0.1,0.05)',
      '  TextView "Nearby" @(0.5,0.05)',
      "  Map (0,0.1,1,0.8)",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "uiautomator" },
        treeText: mapTree,
      })
    ).toEqual({ capture: true, reason: "opaque-visual-surface" });
  });

  it("captures when many visual/interactive controls are unlabeled", () => {
    const iconGrid = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Gallery" @(0.5,0.08)',
      '  AXButton "Done" @(0.9,0.08)',
      "  AXImage @(0.2,0.3)",
      "  AXImage @(0.5,0.3)",
      "  AXImage @(0.8,0.3)",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "launch-app",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "ax-service" },
        treeText: iconGrid,
      })
    ).toEqual({ capture: true, reason: "unlabeled-controls" });
  });

  it("treats iframe, video surfaces, Vega large unlabeled image, and Chromium value= clocks appropriately", () => {
    const iframePage = [
      "Source: cdp-dom | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  button value="Red story" [clickable] @(0.1,0.05)',
      '  h1 value="Story: blue" id="h" @(0.2,0.1)',
      '  iframe id="preview" (0,0.15,0.7,0.8)',
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "cdp-dom" },
        treeText: iframePage,
      })
    ).toEqual({ capture: true, reason: "opaque-visual-surface" });

    const videoPage = [
      "Source: uiautomator | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  Button "Play" [clickable] @(0.5,0.9)',
      '  TextView "Clip 1" @(0.5,0.1)',
      "  VideoView (0,0.2,1,0.5)",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "uiautomator" },
        treeText: videoPage,
      })
    ).toEqual({ capture: true, reason: "opaque-visual-surface" });

    const vegaPhoto = [
      "Source: vega-automation | Mode: nested | Coords: @(x,y) center, (x,y,w,h) bounds [0,1]",
      '  text "Featured" @(0.1,0.05)',
      '  button "Play" [focused] @(0.1,0.12)',
      "  image (0.1,0.2,0.8,0.6)",
    ].join("\n");
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "tv-remote",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "vega-automation" },
        treeText: vegaPhoto,
      })
    ).toEqual({ capture: true, reason: "opaque-visual-surface" });

    const clock1 = [
      "Source: cdp-dom | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  div value="Toggle theme" [clickable] @(0.2,0.05)',
      '  h1 value="Dashboard" @(0.2,0.12)',
      '  span value="11:58:40" id="c" @(0.3,0.18)',
    ].join("\n");
    const clock2 = clock1.replace("11:58:40", "11:58:41");
    expect(isEffectivelyUnchangedTree(clock1, clock2)).toBe(true);

    // Proportional-digit clocks shift `@(x,y)` slightly in x when digit widths change.
    const propClock1 = [
      "Source: cdp-dom | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  div value="Toggle theme" [clickable] @(0.2,0.05)',
      '  h1 value="Dashboard" @(0.2,0.12)',
      '  span value="11:11:11" id="c" @(0.05,0.18)',
    ].join("\n");
    const propClock2 = propClock1.replace(
      '"11:11:11" id="c" @(0.05,0.18)',
      '"10:08:40" id="c" @(0.055,0.18)'
    );
    const propClockMoved = propClock1.replace(
      '"11:11:11" id="c" @(0.05,0.18)',
      '"10:08:40" id="c" @(0.5,0.18)'
    );
    const nonDigitSlide = propClock1.replace(
      'h1 value="Dashboard" @(0.2,0.12)',
      'h1 value="Dashboard" @(0.21,0.12)'
    );
    expect(isEffectivelyUnchangedTree(propClock1, propClock2)).toBe(true);
    expect(isEffectivelyUnchangedTree(propClock1, propClockMoved)).toBe(false);
    expect(isEffectivelyUnchangedTree(propClock1, nonDigitSlide)).toBe(false);
  });

  it("ignores tiny or off-viewport iframes/videos on otherwise rich pages", () => {
    const base = [
      "Source: cdp-dom | Mode: nested | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  h1 value="Sign in" @(0.5,0.1)',
      '  input "Email" [clickable] @(0.5,0.3)',
      '  button "Continue" [clickable] @(0.5,0.5)',
    ];
    for (const extra of [
      '  iframe "Support chat" (0.92,0.9,0.05,0.08)',
      '  iframe "reCAPTCHA" (0.78,0.9,0.2,0.075)',
      '  iframe "YouTube video player" (0.1,1,0.8,0)',
      '  video "Hero background" (0.1,1.1,0.8,0.4)',
    ]) {
      expect(
        evaluateAdaptiveScreenshot({
          toolName: "gesture-tap",
          settled: true,
          treeEnabled: true,
          describeResult: { source: "cdp-dom" },
          treeText: [...base, extra].join("\n"),
        }),
        extra
      ).toEqual({ capture: false, reason: "rich-tree" });
    }

    // Unclipped 0.1-wide canvas at x=0.4 must still capture (no IEEE-754 0.4+0.1-0.4 < 0.1 drift).
    expect(
      evaluateAdaptiveScreenshot({
        toolName: "gesture-tap",
        settled: true,
        treeEnabled: true,
        describeResult: { source: "cdp-dom" },
        treeText: [...base, "  canvas (0.4,0.2,0.1,0.5)"].join("\n"),
      })
    ).toEqual({ capture: true, reason: "opaque-visual-surface" });
  });
});
