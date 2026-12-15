import { FAILURE_CODES } from "@argent/registry";
import type { DeviceInfo, Registry, ToolContext } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../describe/contract";
import { InvalidToolInputError } from "../../utils/capability";
import { isTextInput, ownIdentity } from "../../utils/element-refs";
import {
  readDescribeTree,
  readTarget,
  targetLabel,
  type ElementTarget,
} from "../../utils/element-target";
import { sleep } from "../../utils/timing";

// The app moves focus to a tapped field after the tap (an RN TextInput takes a
// JS round trip), so a fill right after it can find no focused field yet.
export const FOCUS_WAIT_MS = 2_000;
export const FOCUS_POLL_MS = 250;

const WEB_NOT_TEXT_ROLE =
  /^(a|button|select|img|option|link|checkbox|radio|switch|slider|tab|menuitem|image)$/i;

// A web tree names an element by its tag, and a contenteditable element by no
// role of its own, so only some web roles tell that an element takes no text.
function isWebTree(data: DescribeTreeData): boolean {
  return data.source.includes("cdp");
}

function takesText(node: DescribeNode, data: DescribeTreeData): boolean {
  if (!isWebTree(data)) return isTextInput(node);
  return !WEB_NOT_TEXT_ROLE.test(node.role) && !node.checkable && !node.adjustable;
}

function nodes(root: DescribeNode): DescribeNode[] {
  return [root, ...root.children.flatMap(nodes)];
}

function focusedField(data: DescribeTreeData): DescribeNode | undefined {
  const web = isWebTree(data);
  return nodes(data.tree).find((n) => n.focused && (web || isTextInput(n)));
}

function centerInside(inner: DescribeNode, outer: DescribeNode): boolean {
  const cx = inner.frame.x + inner.frame.width / 2;
  const cy = inner.frame.y + inner.frame.height / 2;
  const f = outer.frame;
  return cx >= f.x && cx <= f.x + f.width && cy >= f.y && cy <= f.y + f.height;
}

// The keyboard can scroll the field away from where it was tapped, and an app
// can replace a tapped placeholder with a new field of its own.
function isTargetField(focused: DescribeNode, node: DescribeNode, data: DescribeTreeData): boolean {
  const identity = ownIdentity(focused, data.source);
  const isNew = !nodes(data.tree).some((n) => ownIdentity(n, data.source) === identity);
  const sameIdentity = identity === ownIdentity(node, data.source);
  return isNew || sameIdentity || centerInside(focused, node);
}

function fillTargetError(
  code: "FILL_TARGET_NOT_TEXT_FIELD" | "FILL_TARGET_NOT_FOCUSED",
  message: string
): InvalidToolInputError {
  return new InvalidToolInputError(message, {
    error_code: FAILURE_CODES[code],
    failure_stage: "fill_target",
  });
}

async function awaitFocusMoved(
  registry: Registry,
  device: DeviceInfo,
  services: Record<string, unknown>,
  stillOnBefore: (focused: DescribeNode) => boolean
): Promise<DescribeNode | undefined> {
  const deadline = Date.now() + FOCUS_WAIT_MS;
  const readFocused = async () => focusedField(await readDescribeTree(registry, device, services));
  let focused = await readFocused();
  while ((!focused || stillOnBefore(focused)) && Date.now() < deadline) {
    await sleep(FOCUS_POLL_MS);
    focused = await readFocused();
  }
  return focused;
}

/**
 * Tap the text field of `target` and wait until focus leaves the field that
 * had it, so the text cannot land there.
 */
export async function focusTarget(
  registry: Registry,
  device: DeviceInfo,
  services: Record<string, unknown>,
  target: ElementTarget,
  options?: ToolContext
): Promise<void> {
  const { node, point, data } = await readTarget(registry, device, services, target);
  if (!takesText(node, data)) {
    throw fillTargetError(
      "FILL_TARGET_NOT_TEXT_FIELD",
      `${targetLabel(target)} (${node.role}) is not a text field. Nothing was tapped or typed.`
    );
  }
  const before = focusedField(data);
  await registry.invokeTool("gesture-tap", { udid: device.id, ...point }, options);
  const targetHadFocus = before !== undefined && centerInside(before, node);
  // The keyboard is already up while a field has focus, so that field stays in place.
  const stillOnBefore = (focused: DescribeNode) =>
    before !== undefined &&
    !targetHadFocus &&
    ownIdentity(focused, data.source) === ownIdentity(before, data.source) &&
    centerInside(focused, before);
  const focused = await awaitFocusMoved(registry, device, services, stillOnBefore);
  if (focused && (stillOnBefore(focused) || !isTargetField(focused, node, data))) {
    throw fillTargetError(
      "FILL_TARGET_NOT_FOCUSED",
      `The tap on ${targetLabel(target)} left focus in another field. Nothing was typed.`
    );
  }
}
