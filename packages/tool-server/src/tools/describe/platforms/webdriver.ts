import type { RunnerSnapshotNode } from "../../../utils/ios-device/runner-commands";
import { windowRect, webDriverPageSource } from "../../../utils/webdriver/actions";
import type { WebDriverDevice } from "../../../utils/webdriver/sessions";
import type { DescribeTreeData } from "../contract";
import {
  parseUiAutomatorDump,
  parseUiAutomatorXml,
  type ParsedXmlNode,
} from "./android/uiautomator-parser";
import { adaptRunnerSnapshot } from "./ios-device";

const EMPTY_HINT =
  "The page source holds no elements. The app may still be starting: describe again, or " +
  "screenshot to see the screen.";

/**
 * UiAutomator2 names each element by its class (`<android.widget.Button …>`)
 * where `uiautomator dump` writes `<node class=…>`, and says `displayed` for
 * `visible-to-user`.
 */
function uiAutomator2SourceToDump(xml: string): string {
  return xml
    .replace(/<(\/?)(?!hierarchy\b)[A-Za-z_][\w.$-]*(?=[\s/>])/g, "<$1node")
    .replace(/\sdisplayed="/g, ' visible-to-user="');
}

function hierarchySize(xml: string): { width: number; height: number } | null {
  const root = /<hierarchy\b[^>]*>/.exec(xml)?.[0];
  const width = root && /\swidth="(\d+)"/.exec(root)?.[1];
  const height = root && /\sheight="(\d+)"/.exec(root)?.[1];
  return width && height ? { width: Number(width), height: Number(height) } : null;
}

const XCUI_PREFIX = "XCUIElementType";

type Rect = RunnerSnapshotNode["rect"];

function rectOf(node: ParsedXmlNode): Rect {
  return {
    x: Number(node.attrs.x ?? 0),
    y: Number(node.attrs.y ?? 0),
    width: Number(node.attrs.width ?? 0),
    height: Number(node.attrs.height ?? 0),
  };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/**
 * Flattens XCUITest page source into the runner snapshot shape, dropping
 * elements outside the app's frame. The `visible` attribute is ignored: on
 * some simulators XCUITest reports every element on screen as not visible.
 */
export function xcuiTestSourceToSnapshot(xml: string): RunnerSnapshotNode[] {
  const root = parseUiAutomatorXml(xml);
  const nodes: RunnerSnapshotNode[] = [];
  let appRect: Rect | null = null;
  const walk = (
    node: ParsedXmlNode,
    parentIndex: number | null,
    depth: number,
    keyboard: boolean
  ) => {
    const isElement = node.tag.startsWith(XCUI_PREFIX);
    const type = isElement ? node.tag.slice(XCUI_PREFIX.length) : node.tag;
    const inKeyboard = keyboard || type === "Keyboard";
    const rect = rectOf(node);
    if (isElement) appRect ??= rect;
    let index = parentIndex;
    if (isElement && overlaps(rect, appRect!)) {
      index = nodes.length;
      const { name, label, value } = node.attrs;
      nodes.push({
        index,
        type,
        label: label || null,
        identifier: name && name !== label ? name : null,
        value: value ?? null,
        rect,
        enabled: node.attrs.enabled !== "false",
        focused: node.attrs.focused === "true" ? true : null,
        selected: node.attrs.selected === "true" ? true : null,
        depth,
        parentIndex,
        ...(inKeyboard ? { keyboard: true } : {}),
      });
    }
    for (const child of node.children) {
      walk(child, index, index === parentIndex ? depth : depth + 1, inKeyboard);
    }
  };
  if (root) walk(root, null, 0, false);
  return nodes;
}

/**
 * `markKeyboard` and `unclamped` shape an iOS read for the e2e runner's tree,
 * as on a physical iPhone (`describeIosDevice`).
 */
export async function describeWebDriver(
  device: WebDriverDevice,
  { markKeyboard = false, unclamped = false }: { markKeyboard?: boolean; unclamped?: boolean } = {}
): Promise<DescribeTreeData> {
  const data =
    device.os === "android"
      ? await describeAndroidSource(device)
      : adaptRunnerSnapshot(
          xcuiTestSourceToSnapshot(await webDriverPageSource(device)),
          markKeyboard,
          unclamped
        );
  return data.tree.children.length === 0 ? { ...data, hint: EMPTY_HINT } : data;
}

/** UiAutomator2 page source in `uiautomator dump` form, and the screen size its bounds are in. */
export async function webDriverAndroidSource(
  device: WebDriverDevice
): Promise<{ xml: string; width: number; height: number }> {
  const raw = await webDriverPageSource(device);
  const size = hierarchySize(raw) ?? (await windowRect(device));
  return { xml: uiAutomator2SourceToDump(raw), ...size };
}

async function describeAndroidSource(device: WebDriverDevice): Promise<DescribeTreeData> {
  const { xml, width, height } = await webDriverAndroidSource(device);
  return {
    tree: parseUiAutomatorDump(xml, width, height),
    source: "uiautomator",
    screen: { width, height },
  };
}
