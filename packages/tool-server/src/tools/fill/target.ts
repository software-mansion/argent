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

type IdentityOf = (n: DescribeNode, data: DescribeTreeData) => string;

const withHint: IdentityOf = (n, data) => ownIdentity(n, data.source);

// A Compose field can draw another label with focus, so a drawn label is no
// part of what the field is.
const withoutDrawnHint: IdentityOf = (n, data) =>
  ownIdentity(n.hintDrawn ? { ...n, hint: undefined } : n, data.source);

function lookAlikesOf(n: DescribeNode, data: DescribeTreeData, identityOf: IdentityOf) {
  const identity = identityOf(n, data);
  return nodes(data.tree).filter((o) => identityOf(o, data) === identity);
}

function hasOnlyLabel(n: DescribeNode, lookAlikes: readonly DescribeNode[]): boolean {
  return lookAlikes.filter((o) => o.label === n.label).length === 1;
}

function holdsTargetPlace(
  focused: DescribeNode,
  after: DescribeTreeData,
  node: DescribeNode,
  data: DescribeTreeData,
  identityOf: IdentityOf
): boolean {
  if (identityOf(focused, after) !== identityOf(node, data)) return false;
  const before = lookAlikesOf(node, data, identityOf);
  const now = lookAlikesOf(focused, after, identityOf);
  if (focused.label === node.label && hasOnlyLabel(node, before) && hasOnlyLabel(focused, now)) {
    return true;
  }
  return before.length === now.length && before.indexOf(node) === now.indexOf(focused);
}

// The keyboard can scroll the tapped field and move other fields on or off
// the screen. A field like the target counts when it alone of its look-alikes
// has the target's label, or holds the target's place among them. An app can
// also replace a tapped placeholder with a new field, and a web editor takes
// focus on the element around the tapped paragraph.
function isTargetField(
  focused: DescribeNode,
  after: DescribeTreeData,
  node: DescribeNode,
  data: DescribeTreeData
): boolean {
  if (centerInside(focused, node)) return true;
  if (isWebTree(data) && centerInside(node, focused)) return true;
  const identity = withoutDrawnHint(focused, after);
  const isNew = !nodes(data.tree).some((n) => withoutDrawnHint(n, data) === identity);
  return (
    isNew ||
    holdsTargetPlace(focused, after, node, data, withHint) ||
    holdsTargetPlace(focused, after, node, data, withoutDrawnHint)
  );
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
): Promise<{ focused?: DescribeNode; after: DescribeTreeData }> {
  const deadline = Date.now() + FOCUS_WAIT_MS;
  let after = await readDescribeTree(registry, device, services);
  const settled = () => {
    const focused = focusedField(after);
    return focused !== undefined && !stillOnBefore(focused);
  };
  while (!settled() && Date.now() < deadline) {
    await sleep(FOCUS_POLL_MS);
    after = await readDescribeTree(registry, device, services);
  }
  return { focused: focusedField(after), after };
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
  const { node, point, data } = await readTarget(registry, device, services, target, true);
  if (!takesText(node, data)) {
    throw fillTargetError(
      "FILL_TARGET_NOT_TEXT_FIELD",
      `${targetLabel(target)} (${node.role}) is not a text field. Nothing was tapped or typed.`
    );
  }
  if (node.disabled) {
    throw fillTargetError(
      "FILL_TARGET_NOT_TEXT_FIELD",
      `${targetLabel(target)} is a disabled text field. Nothing was tapped or typed.`
    );
  }
  const before = focusedField(data);
  await registry.invokeTool("gesture-tap", { udid: device.id, ...point }, options);
  const targetHadFocus =
    before !== undefined &&
    (centerInside(before, node) || (isWebTree(data) && centerInside(node, before)));
  // The keyboard is already up while a field has focus, so that field stays in place.
  const stillOnBefore = (focused: DescribeNode) =>
    before !== undefined &&
    !targetHadFocus &&
    ownIdentity(focused, data.source) === ownIdentity(before, data.source) &&
    centerInside(focused, before);
  const { focused, after } = await awaitFocusMoved(registry, device, services, stillOnBefore);
  // A field that had focus keeps it when the tap gives no field focus, also
  // once it scrolls away.
  if (!focused && before !== undefined && !targetHadFocus) {
    throw fillTargetError(
      "FILL_TARGET_NOT_FOCUSED",
      `The tap on ${targetLabel(target)} gave no field on the screen focus. Nothing was typed.`
    );
  }
  if (focused && (stillOnBefore(focused) || !isTargetField(focused, after, node, data))) {
    throw fillTargetError(
      "FILL_TARGET_NOT_FOCUSED",
      `The tap on ${targetLabel(target)} left focus in another field. Nothing was typed.`
    );
  }
}
