// Inline-XML coverage for the v2 interactables-only trim. Each trim rule
// has a dedicated case below — duplicate-wrapper collapse, password
// redaction, WebView opacity, descendant aggregation, scroll-clip, system
// chrome — so the suite stays runnable without an external dump fixture.
import { describe, it, expect } from "vitest";
import {
  parseUiAutomatorDump,
  parseUiAutomatorXml,
  parseUiAutomatorBounds,
} from "../src/tools/describe/platforms/android/uiautomator-parser";
import { parseDescribeResult, type DescribeNode } from "../src/tools/describe/contract";
import { formatDescribeTree } from "../src/tools/describe/format-tree";

function flatten(tree: DescribeNode): DescribeNode[] {
  const out: DescribeNode[] = [];
  const stack: DescribeNode[] = [tree];
  while (stack.length > 0) {
    const n = stack.pop()!;
    out.push(n);
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!);
  }
  return out;
}

describe("parseUiAutomatorBounds", () => {
  it("parses well-formed [x1,y1][x2,y2]", () => {
    expect(parseUiAutomatorBounds("[10,20][110,220]")).toEqual({ x: 10, y: 20, w: 100, h: 200 });
  });

  it("clamps negative width/height to zero", () => {
    expect(parseUiAutomatorBounds("[100,200][50,180]")).toEqual({ x: 100, y: 200, w: 0, h: 0 });
  });

  it("returns null on malformed input", () => {
    expect(parseUiAutomatorBounds("not bounds")).toBeNull();
  });
});

describe("parseUiAutomatorXml", () => {
  it("preserves `>` inside quoted attribute values", () => {
    const xml = `<hierarchy><node text="A > B" bounds="[0,0][10,10]"/></hierarchy>`;
    const root = parseUiAutomatorXml(xml);
    expect(root?.tag).toBe("hierarchy");
    expect(root?.children[0]?.attrs.text).toBe("A > B");
  });
});

describe("parseUiAutomatorDump — v2 trim focused behaviour", () => {
  it("collapses a clickable parent + clickable child with identical bounds", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.FrameLayout" bounds="[0,0][100,100]" clickable="true" content-desc="outer">
    <node class="android.widget.Button" bounds="[0,0][100,100]" clickable="true" content-desc="inner"/>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 100);
    const all = flatten(tree).filter((n) => n.role !== "Screen");
    expect(all).toHaveLength(1);
    expect(all[0]?.label).toBe("inner");
    expect(all[0]?.role).toBe("Button");
  });

  it("redacts the value of password fields", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.EditText" bounds="[0,0][100,100]" clickable="true" focusable="true" password="true" text="hunter2"/>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 100);
    const field = flatten(tree).find((n) => n.role === "TextField");
    expect(field?.label).toBe("[password]");
    expect(field?.password).toBe(true);
    // The actual secret must NOT leak into `value` either.
    expect(field?.value).toBeUndefined();
  });

  it("does not borrow a password descendant's text into a container label", () => {
    // A clickable container with no label of its own borrows its descendants'
    // text via descendantText(). That walk reads the raw XML, so a password
    // field's secret must be redacted there too — otherwise it rides out as the
    // container's own (non-password) label and bypasses redaction entirely.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.LinearLayout" clickable="true" bounds="[0,0][100,100]">
    <node class="android.widget.EditText" focusable="true" password="true" text="hunter2" bounds="[10,10][90,40]"/>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 100);
    const strings = flatten(tree).flatMap((n) =>
      [n.label, n.value].filter((s): s is string => !!s)
    );
    expect(strings.join(" | ")).not.toContain("hunter2");
    // The row still surfaces the redacted marker instead of the plaintext.
    expect(flatten(tree).map((n) => n.label)).toContain("[password]");
  });

  it("keeps the web DOM under a WebView and folds the doubled in-app pair into one node", () => {
    // An in-app WebView dumps twice: the app's view (resource-id, clickable),
    // then Chromium's root web area under the same class with the page <title>
    // as text, a few pixels apart. A `<ul>` arrives as a non-scrolling ListView;
    // a text run as a labelled leaf View; a link as a clickable View.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.webkit.WebView" resource-id="app:id/webview" clickable="true" bounds="[0,0][100,100]">
    <node class="android.webkit.WebView" text="Checkout" scrollable="true" bounds="[0,0][102,102]">
      <node class="android.widget.TextView" text="Checkout" bounds="[10,10][90,20]"/>
      <node class="android.view.View" text="Email" bounds="[10,22][40,30]"/>
      <node class="android.widget.EditText" clickable="true" bounds="[10,30][90,40]"/>
      <node class="android.view.View" content-desc="Terms" clickable="true" bounds="[10,42][60,50]">
        <node class="android.widget.TextView" text="Terms" bounds="[10,42][60,50]"/>
      </node>
      <node class="android.widget.ListView" scrollable="false" bounds="[10,52][90,60]">
        <node class="android.widget.TextView" text="Item A" bounds="[10,52][40,60]"/>
        <node class="android.widget.TextView" text="Item B" bounds="[10,70][40,78]"/>
      </node>
    </node>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 100);
    const webviews = flatten(tree).filter((n) => n.role === "WebView");
    expect(webviews).toHaveLength(1);
    const [webview] = webviews;
    expect(webview?.label).toBe("Checkout");
    expect(webview?.identifier).toBe("app:id/webview");
    expect(webview?.clickable).toBe(true);
    expect(webview?.scrollable).toBe(true);
    const rows = webview!.children.map((n) => [n.role, n.label ?? ""]);
    expect(rows).toEqual([
      ["StaticText", "Checkout"],
      ["StaticText", "Email"],
      ["TextField", ""],
      ["View", "Terms"],
      ["List", ""],
    ]);
    // The web list does not scroll, so its box must not clip an item laid out
    // outside it.
    const list = webview!.children[4]!;
    expect(list.children.map((n) => n.label)).toEqual(["Item A", "Item B"]);
    expect(list.scrollHidden).toBeUndefined();
  });

  it("keeps a WebView with no published DOM as a labelled leaf", () => {
    // Chromium builds the tree on the first request; `describeAndroid` re-reads
    // once on this shape, and an app that never loads a page stays here.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.FrameLayout" bounds="[0,0][100,100]">
    <node class="android.webkit.WebView" resource-id="app:id/webview" bounds="[0,0][100,100]"/>
  </node>
</hierarchy>`;
    const webview = flatten(parseUiAutomatorDump(xml, 100, 100)).find((n) => n.role === "WebView");
    expect(webview?.children).toHaveLength(0);
    expect(webview?.label).toBe("(no web content exposed)");
    expect(webview?.identifier).toBe("app:id/webview");
  });

  it("does not remap a bare View outside a WebView", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.view.View" text="Compose text" bounds="[10,10][90,20]"/>
</hierarchy>`;
    const node = parseUiAutomatorDump(xml, 100, 100).children[0]!;
    expect(node.role).toBe("View");
  });

  it("aggregates descendant labels into a clickable container with no own label", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.view.ViewGroup" bounds="[0,0][200,200]" clickable="true">
    <node class="android.widget.TextView" bounds="[0,0][100,50]" text="Alice"/>
    <node class="android.widget.TextView" bounds="[0,50][100,100]" text="@alice"/>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 200, 200);
    // The clickable wrapper now shows the row's labels so an agent tapping
    // it knows what cell it's hitting.
    const container = flatten(tree).find((n) => n.clickable);
    expect(container?.label).toBe("Alice / @alice");
  });

  it("surfaces an EditText's content-desc as label and its text as value", () => {
    // The contract pre-dates the v2 trim: DescribeNode separates the screen-
    // reader-meaningful label (content-desc / role description) from the
    // user-visible text (value). An EditText that has typed input AND a
    // placeholder must keep both so an agent can read either piece.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.EditText" bounds="[0,0][100,40]" focusable="true" clickable="true" text="hello" content-desc="Email"/>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 40);
    const field = flatten(tree).find((n) => n.role === "TextField");
    expect(field?.label).toBe("Email");
    expect(field?.value).toBe("hello");
  });

  it("re-validates the trimmed tree against the public DescribeNode schema", () => {
    // Cheap guardrail: the trim must always produce something
    // `parseDescribeResult` accepts, even on minimal input.
    const xml = `<?xml version='1.0' ?>
<hierarchy>
  <node class="android.widget.Button" bounds="[0,0][100,40]" clickable="true" text="OK"/>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 40);
    expect(() => parseDescribeResult(tree)).not.toThrow();
  });

  it("drops com.android.systemui chrome by default", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.FrameLayout" package="xyz.app" bounds="[0,0][100,100]">
    <node class="android.widget.TextView" package="xyz.app" bounds="[0,0][50,50]" text="App content"/>
  </node>
  <node class="android.widget.FrameLayout" package="com.android.systemui" bounds="[0,0][100,30]" content-desc="status bar"/>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 100);
    const labels = flatten(tree)
      .map((n) => n.label)
      .filter(Boolean);
    expect(labels).toContain("App content");
    expect(labels).not.toContain("status bar");
  });

  it("retains com.android.systemui chrome when includeSystem is set", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.FrameLayout" package="com.android.systemui" bounds="[0,0][100,30]" content-desc="status bar"/>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 100, { includeSystem: true });
    expect(flatten(tree).some((n) => n.label === "status bar")).toBe(true);
  });

  it("drops views not visible to the user", () => {
    // A sheet faded to alpha 0: the helper marks it and every descendant.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.FrameLayout" bounds="[0,0][1000,1000]">
    <node class="android.widget.TextView" bounds="[0,0][1000,100]" text="Home"/>
    <node class="android.view.ViewGroup" bounds="[0,500][1000,1000]" content-desc="Sheet" visible-to-user="false">
      <node class="android.widget.Button" bounds="[10,510][200,600]" clickable="true" content-desc="Close" visible-to-user="false"/>
    </node>
  </node>
</hierarchy>`;
    const labels = flatten(parseUiAutomatorDump(xml, 1000, 1000)).map((n) => n.label);
    expect(labels).toContain("Home");
    expect(labels).not.toContain("Sheet");
    expect(labels).not.toContain("Close");
  });

  it("keeps a visible child of a zero-size wrapper not visible to the user", () => {
    // Android reports a 0x0 view as not visible even when its children overflow it.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.view.ViewGroup" bounds="[500,500][500,500]" content-desc="anchor" visible-to-user="false">
    <node class="android.widget.Button" bounds="[450,450][550,550]" clickable="true" content-desc="Add"/>
  </node>
</hierarchy>`;
    const labels = flatten(parseUiAutomatorDump(xml, 1000, 1000)).map((n) => n.label);
    expect(labels).toContain("Add");
    expect(labels).not.toContain("anchor");
  });

  it("keeps a visible child of a zero-size wrapper on a ScrollView edge", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.ScrollView" bounds="[0,0][200,200]" scrollable="true">
    <node class="android.view.ViewGroup" bounds="[0,0][200,1000]">
      <node class="android.view.ViewGroup" bounds="[0,50][0,50]" content-desc="anchor" visible-to-user="false">
        <node class="android.widget.Button" bounds="[0,30][100,80]" clickable="true" content-desc="Add"/>
      </node>
    </node>
  </node>
</hierarchy>`;
    const labels = flatten(parseUiAutomatorDump(xml, 200, 1000)).map((n) => n.label);
    expect(labels).toContain("Add");
    expect(labels).not.toContain("anchor");
  });

  it("does not borrow a label from a descendant not visible to the user", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.view.ViewGroup" bounds="[0,0][200,100]" clickable="true">
    <node class="android.widget.TextView" bounds="[0,0][200,100]" text="Play"/>
    <node class="android.widget.TextView" bounds="[0,0][200,100]" text="Pause" visible-to-user="false"/>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 1000, 1000);
    expect(flatten(tree).find((n) => n.clickable)?.label).toBe("Play");
  });

  it("does not borrow a password label from a field not visible to the user", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.view.ViewGroup" bounds="[0,0][200,100]" clickable="true">
    <node class="android.widget.TextView" bounds="[0,0][200,100]" text="Sign in"/>
    <node class="android.widget.EditText" bounds="[0,0][200,100]" password="true" visible-to-user="false"/>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 1000, 1000);
    expect(flatten(tree).find((n) => n.clickable)?.label).toBe("Sign in");
  });

  it("counts rows scrolled out of view that are not visible to the user", () => {
    // The helper marks a row scrolled out of its ScrollView as not visible.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.ScrollView" bounds="[0,0][200,200]" scrollable="true">
    <node class="android.view.ViewGroup" bounds="[0,0][200,1000]" content-desc="Results">
      <node class="android.widget.TextView" bounds="[0,50][200,100]" text="Row 1"/>
      <node class="android.widget.TextView" bounds="[0,400][200,450]" text="Row 9" visible-to-user="false"/>
      <node class="android.widget.TextView" bounds="[0,600][200,650]" text="Row 12" visible-to-user="false"/>
    </node>
  </node>
</hierarchy>`;
    const all = flatten(parseUiAutomatorDump(xml, 200, 1000));
    expect(all.map((n) => n.label)).toEqual(expect.arrayContaining(["Results", "Row 1"]));
    expect(all.some((n) => n.label === "Row 9" || n.label === "Row 12")).toBe(false);
    expect(all.find((n) => n.label === "Results")?.scrollHidden).toBe(2);
  });

  it("counts scroll-hidden children but keeps visible ones", () => {
    // The screen is 200x600 so both texts are within the screen rect, but
    // the parent ScrollView only covers the top 200 px. The row's scroll-
    // clip — inherited from its ScrollView ancestor — should drop the text
    // at y=400 while keeping the one inside the viewport.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.ScrollView" bounds="[0,0][200,200]" scrollable="true">
    <node class="android.view.ViewGroup" bounds="[0,0][200,200]" clickable="true" content-desc="row">
      <node class="android.widget.TextView" bounds="[0,50][200,100]" text="visible"/>
      <node class="android.widget.TextView" bounds="[0,400][200,450]" text="hidden"/>
    </node>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 200, 600);
    const all = flatten(tree);
    expect(all.some((n) => n.label === "hidden")).toBe(false);
    const row = all.find((n) => n.label === "row");
    expect(row?.scrollHidden).toBe(1);
  });

  it("strips React Native SVG sub-paths entirely", () => {
    // com.horcrux.svg.{Path,Group,Svg}View are dump-side noise — the icon's
    // content-desc lives on the parent ImageView/Button, not these leaves.
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.Button" bounds="[0,0][100,100]" clickable="true" content-desc="Send">
    <node class="com.horcrux.svg.SvgView" bounds="[10,10][90,90]">
      <node class="com.horcrux.svg.GroupView" bounds="[10,10][90,90]">
        <node class="com.horcrux.svg.PathView" bounds="[10,10][90,90]"/>
      </node>
    </node>
  </node>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 100, 100);
    const roles = new Set(flatten(tree).map((n) => n.role));
    expect(roles.has("PathView")).toBe(false);
    expect(roles.has("GroupView")).toBe(false);
    expect(roles.has("SvgView")).toBe(false);
    // The Button itself must survive — only the SVG subtree is stripped.
    expect(flatten(tree).find((n) => n.label === "Send")?.role).toBe("Button");
  });

  it("drops small decorative ImageViews and scroll-clipped slivers, keeping large visible unlabeled ImageViews", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.ImageView" bounds="[10,10][50,50]"/>
  <node class="android.widget.ImageView" bounds="[0,100][1000,700]"/>
  <node class="android.widget.ScrollView" bounds="[0,0][1000,200]" scrollable="true">
    <node class="android.widget.ImageView" bounds="[0,190][1000,790]"/>
  </node>
  <node class="android.widget.TextView" bounds="[10,750][300,800]" text="Caption"/>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 1000, 1000);
    const images = flatten(tree).filter((n) => n.role === "Image");
    expect(images).toHaveLength(1);
    expect(images[0]?.frame).toEqual({ x: 0, y: 0.1, width: 1, height: 0.6 });
  });

  it("drops a node fully off-screen and contributing nothing", () => {
    const xml = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy>
  <node class="android.widget.TextView" bounds="[2000,2000][3000,3000]" text="off screen"/>
  <node class="android.widget.TextView" bounds="[10,10][100,30]" text="on screen"/>
</hierarchy>`;
    const tree = parseUiAutomatorDump(xml, 1000, 1000);
    const labels = flatten(tree)
      .map((n) => n.label)
      .filter(Boolean);
    expect(labels).not.toContain("off screen");
    expect(labels).toContain("on screen");
  });
});

describe("parseUiAutomatorDump — D-pad cursor", () => {
  const row = (label: string, extra: string) =>
    `<node class="android.widget.LinearLayout" text="${label}" clickable="true" focusable="true" ${extra} package="com.android.tv.settings" bounds="[0,100][800,200]" />`;

  it("marks the focused and the selected element", () => {
    const xml = `<hierarchy rotation="0">
${row("Network", 'focused="true" selected="false"')}
${row("Display", 'focused="false" selected="true"').replace("[0,100][800,200]", "[0,200][800,300]")}
${row("Sound", 'focused="false" selected="false"').replace("[0,100][800,200]", "[0,300][800,400]")}
</hierarchy>`;

    const nodes = flatten(parseUiAutomatorDump(xml, 1920, 1080));
    const flags = (label: string) => {
      const n = nodes.find((x) => x.label === label)!;
      return [n.focused ?? false, n.selected ?? false];
    };
    expect(flags("Network")).toEqual([true, false]);
    expect(flags("Display")).toEqual([false, true]);
    expect(flags("Sound")).toEqual([false, false]);
  });

  it("keeps an unlabelled card that holds focus", () => {
    const card = (title: string, focused: boolean, x: number) =>
      `<node class="android.widget.FrameLayout" focusable="true" focused="${focused}" package="com.example.tv" bounds="[${x},0][${x + 400},300]">
  <node class="android.widget.TextView" text="${title}" package="com.example.tv" bounds="[${x},250][${x + 400},300]" />
</node>`;
    const dump = (aFocused: boolean) =>
      `<hierarchy rotation="0">${card("Movie A", aFocused, 0)}${card("Movie B", !aFocused, 400)}</hierarchy>`;

    const focusedFrameX = (xml: string) =>
      flatten(parseUiAutomatorDump(xml, 1920, 1080))
        .filter((n) => n.focused)
        .map((n) => n.frame.x);

    expect(focusedFrameX(dump(true))).toEqual([0]);
    expect(focusedFrameX(dump(false))).toEqual([400 / 1920]);
  });

  it.each([
    ["a layout", "android.widget.FrameLayout", true],
    ["an unlabelled image", "android.widget.ImageView", false],
  ])("keeps %s that is the selected row of a list holding focus", (_, cls, titled) => {
    const rowAt = (title: string, selected: boolean, y: number) =>
      `<node class="${cls}" selected="${selected}" package="com.example.tv" bounds="[0,${y}][800,${y + 100}]">
  ${titled ? `<node class="android.widget.TextView" text="${title}" package="com.example.tv" bounds="[0,${y}][800,${y + 100}]" />` : ""}
</node>`;
    const dump = (firstSelected: boolean) => `<hierarchy rotation="0">
<node class="android.widget.ListView" focusable="true" focused="true" package="com.example.tv" bounds="[0,0][800,200]">
${rowAt("Network", firstSelected, 0)}
${rowAt("Display", !firstSelected, 100)}
</node>
</hierarchy>`;

    const selectedY = (xml: string) =>
      flatten(parseUiAutomatorDump(xml, 1920, 1080))
        .filter((n) => n.selected)
        .map((n) => n.frame.y);

    expect(selectedY(dump(true))).toEqual([0]);
    expect(selectedY(dump(false))).toEqual([100 / 1080]);
  });

  it("flattens the wrappers under a selected tab, which inherit its flag", () => {
    const tab = (title: string, selected: boolean, x: number) => {
      const s = `selected="${selected}" package="com.example.app"`;
      return `<node class="android.widget.FrameLayout" content-desc="${title}" clickable="true" ${s} bounds="[${x},2000][${x + 360},2200]">
  <node class="android.widget.FrameLayout" ${s} bounds="[${x},2000][${x + 360},2120]">
    <node class="android.view.View" ${s} bounds="[${x},2000][${x + 360},2120]" />
    <node class="android.widget.ImageView" ${s} bounds="[${x + 150},2040][${x + 210},2100]" />
  </node>
  <node class="android.view.ViewGroup" ${s} bounds="[${x},2120][${x + 360},2200]">
    <node class="android.widget.TextView" text="${title}" ${s} bounds="[${x},2120][${x + 360},2200]" />
  </node>
</node>`;
    };
    const tree = parseUiAutomatorDump(
      `<hierarchy rotation="0">${tab("Home", true, 0)}${tab("Search", false, 360)}</hierarchy>`,
      1080,
      2400
    );

    const [home, search] = tree.children;
    expect(flatten(home!)).toHaveLength(flatten(search!).length);
    expect(home!.selected).toBe(true);
  });

  it("keeps the focus of a wrapper collapsed into its same-bounds inner target", () => {
    const xml = `<hierarchy rotation="0">
<node class="android.widget.FrameLayout" content-desc="Play" clickable="true" focusable="true" focused="true" selected="true" package="com.example.tv" bounds="[0,0][400,200]">
  <node class="android.widget.Button" text="" clickable="true" focusable="false" focused="false" package="com.example.tv" bounds="[0,0][400,200]" />
</node>
</hierarchy>`;

    const nodes = flatten(parseUiAutomatorDump(xml, 1920, 1080));
    const play = nodes.filter((n) => n.label === "Play");
    expect(play).toHaveLength(1);
    expect(play[0]!.role).toBe("Button");
    expect(play[0]!.focused).toBe(true);
    expect(play[0]!.selected).toBe(true);
  });

  it("keeps the focus of the inner target when only it holds focus", () => {
    const xml = `<hierarchy rotation="0">
<node class="android.widget.FrameLayout" content-desc="Play" clickable="true" focusable="false" focused="false" selected="false" package="com.example.tv" bounds="[0,0][400,200]">
  <node class="android.widget.Button" text="" clickable="true" focusable="true" focused="true" selected="true" package="com.example.tv" bounds="[0,0][400,200]" />
</node>
</hierarchy>`;

    const play = flatten(parseUiAutomatorDump(xml, 1920, 1080)).filter((n) => n.label === "Play");
    expect(play).toHaveLength(1);
    expect(play[0]!.focused).toBe(true);
    expect(play[0]!.selected).toBe(true);
  });
});

describe("parseUiAutomatorDump — elements an ancestor cuts", () => {
  // The Settings app on a 1080x2400 emulator, as argent's helper reports it.
  // Android clips `bounds` to every ancestor; the helper adds `unclipped-size`
  // where the node's own size differs.
  const SETTINGS = "com.android.settings:id";
  const row = (label: string, bounds: string, unclipped?: string) =>
    `<node class="android.widget.LinearLayout" content-desc="${label}" clickable="true" bounds="${bounds}"${
      unclipped ? ` unclipped-size="${unclipped}"` : ""
    } />`;
  const home = (
    container: string,
    list: string,
    listSize: string,
    rows: string[]
  ) => `<hierarchy rotation="0">
<node class="android.widget.ScrollView" resource-id="${SETTINGS}/settings_homepage_container" bounds="[0,127][1080,2338]">
  <node class="androidx.core.widget.NestedScrollView" resource-id="${SETTINGS}/main_content_scrollable_container" scrollable="true" bounds="${container}">
    <node class="androidx.recyclerview.widget.RecyclerView" resource-id="${SETTINGS}/recycler_view" bounds="${list}" unclipped-size="${listSize}">
${rows.join("\n")}
    </node>
  </node>
</node>
</hierarchy>`;
  const render = (xml: string) =>
    formatDescribeTree(parseUiAutomatorDump(xml, 1080, 2400), { source: "android-devtools" });

  // Scrolled by a swipe: the first row is cut by the top of the scroll
  // container, the last one down to a sliver by its bottom.
  const scrolledHome = home("[0,348][1080,2338]", "[0,348][1080,2338]", "[1080,3450]", [
    row("Network & internet", "[0,348][1080,442]", "[1080,230]"),
    row("Connected devices", "[0,442][1080,672]"),
    row("Apps", "[0,672][1080,902]"),
    row("Accessibility", "[0,2292][1080,2338]", "[1080,230]"),
  ]);

  it("prints the bounds of rows cut at the top and the bottom of a scroll container", () => {
    const out = render(scrolledHome);
    expect(out).toContain('LinearLayout "Network & internet" [clickable] (0,0.145,1,0.039)');
    expect(out).toContain('LinearLayout "Accessibility" [clickable] (0,0.955,1,0.019)');
    expect(out).toContain('LinearLayout "Connected devices" [clickable] @(0.5,0.232)');
    expect(out).toContain('LinearLayout "Apps" [clickable] @(0.5,0.328)');
    // The list is taller than the container that scrolls it: cut too.
    expect(out).toContain(`ScrollView id="${SETTINGS}/recycler_view" (0,0.145,1,0.829)`);
    expect(out).toContain(`ScrollView id="${SETTINGS}/settings_homepage_container" @(`);
  });

  it("keeps a point for a fully visible first row flush with the top of its scroll container", () => {
    const out = render(
      home("[0,770][1080,2338]", "[0,770][1080,2338]", "[1080,3450]", [
        row("Network & internet", "[0,770][1080,1000]"),
        row("Sound & vibration", "[0,2155][1080,2338]", "[1080,230]"),
      ])
    );
    expect(out).toContain('LinearLayout "Network & internet" [clickable] @(0.5,0.369)');
    expect(out).toContain('LinearLayout "Sound & vibration" [clickable] (0,0.898,1,0.076)');
  });

  it("keeps points for a back button and a toolbar flush with the edges of a scroll container", () => {
    const out = render(`<hierarchy rotation="0">
<node class="androidx.coordinatorlayout.widget.CoordinatorLayout" resource-id="${SETTINGS}/content_parent" scrollable="true" bounds="[0,0][1080,2338]">
  <node class="com.google.android.material.appbar.CollapsingToolbarLayout" resource-id="${SETTINGS}/collapsing_toolbar" content-desc="Apps" bounds="[0,0][1080,598]">
    <node class="android.widget.ImageButton" content-desc="Navigate up" clickable="true" bounds="[0,127][147,274]" />
  </node>
  ${row("All apps", "[0,598][1080,828]")}
</node>
</hierarchy>`);
    expect(out).toContain('Button "Navigate up" [clickable] @(0.068,0.084)');
    expect(out).toContain(`CollapsingToolbarLayout "Apps" id="${SETTINGS}/collapsing_toolbar" @(`);
    expect(out).toContain('LinearLayout "All apps" [clickable] @(0.5,0.297)');
  });

  it("keeps points when the tree has no unclipped sizes (uiautomator, an older helper)", () => {
    const out = render(scrolledHome.replace(/ unclipped-size="[^"]*"/g, ""));
    expect(out).toContain('LinearLayout "Network & internet" [clickable] @(0.5,0.165)');
    expect(out).toContain('LinearLayout "Accessibility" [clickable] @(0.5,0.965)');
    expect(out).not.toMatch(/recycler_view" \(/);
  });

  it("ignores a size that differs from the bounds by one pixel", () => {
    const out = render(
      home("[0,348][1080,2338]", "[0,348][1080,2338]", "[1080,3450]", [
        row("Apps", "[0,672][1080,902]", "[1080,231]"),
      ])
    );
    expect(out).toContain('LinearLayout "Apps" [clickable] @(0.5,0.328)');
  });

  it("ignores the sizes of web page elements, which Chromium gives in CSS pixels", () => {
    const tree = parseUiAutomatorDump(
      `<hierarchy rotation="0">
<node class="android.webkit.WebView" bounds="[0,0][1080,2338]">
  <node class="android.widget.Button" text="Buy" clickable="true" bounds="[0,2200][1080,2338]" unclipped-size="[412,200]" />
</node>
</hierarchy>`,
      1080,
      2400
    );
    const button = flatten(tree).find((n) => n.label === "Buy");
    expect(button?.clipped).toBeUndefined();
  });

  it("keeps clipped bounds when a cut clickable wrapper collapses onto an identical clickable child", () => {
    const out = render(`<hierarchy rotation="0">
<node class="android.widget.LinearLayout" clickable="true" bounds="[0,2292][1080,2338]" unclipped-size="[1080,230]">
  <node class="android.widget.Button" text="Accessibility" clickable="true" bounds="[0,2292][1080,2338]" />
</node>
</hierarchy>`);
    expect(out).toContain('Button "Accessibility" [clickable] (0,0.955,1,0.019)');
  });
});
