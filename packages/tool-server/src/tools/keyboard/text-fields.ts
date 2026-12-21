import type { DeviceInfo, Registry } from "@argent/registry";
import { settleWithin } from "../../utils/timing";
import { redactTypedSecrets, secretTypedOn } from "../../utils/typed-secrets";
import {
  getDescribeTapPoint,
  type DescribeNode,
  type DescribeTreeData,
} from "../describe/contract";
import { describeAndroid } from "../describe/platforms/android";
import { describeIos } from "../describe/platforms/ios";
import { escapeForLine, fmtCoord } from "../describe/format-tree";

const READ_BUDGET_MS = 2_000;
const MAX_FIELDS = 8;
const MAX_NAME_LENGTH = 60;

const TEXT_FIELD_ROLES: ReadonlySet<string> = new Set(["AXTextField", "TextField"]);

function readScreen(registry: Registry, device: DeviceInfo): Promise<DescribeTreeData> | undefined {
  if (device.platform === "android") return describeAndroid(registry, device.id, undefined, false);
  const simulator = device.platform === "ios" && device.kind === "simulator";
  if (simulator || device.platform === "ios-remote") {
    return describeIos(registry, device, {}, { isTvOs: false });
  }
  return undefined;
}

function tappableTextFields(node: DescribeNode): DescribeNode[] {
  const { width, height } = node.frame;
  const tappable = TEXT_FIELD_ROLES.has(node.role) && !node.disabled && width > 0 && height > 0;
  return [...(tappable ? [node] : []), ...node.children.flatMap(tappableTextFields)];
}

function fieldName(node: DescribeNode, deviceId: string): string {
  // The value of a field with no other name is often its placeholder, but it can be a typed secret.
  const value = secretTypedOn(deviceId) ? undefined : node.value;
  const name = node.label || node.identifier || value;
  if (!name) return "unnamed";
  const line = escapeForLine(redactTypedSecrets(deviceId, name));
  return `"${line.length > MAX_NAME_LENGTH ? `${line.slice(0, MAX_NAME_LENGTH)}…` : line}"`;
}

function fieldLine(node: DescribeNode, deviceId: string): string {
  const { x, y } = node.tapPoint ?? getDescribeTapPoint(node.frame);
  return `${fieldName(node, deviceId)} @(${fmtCoord(x)},${fmtCoord(y)})`;
}

/**
 * Names the text fields on the screen and their tap points, for a call that
 * found none focused. Empty when the screen cannot be read in time.
 */
export async function textFieldsNote(registry: Registry, device: DeviceInfo): Promise<string> {
  const reading = readScreen(registry, device);
  if (!reading) return "";
  const read = await settleWithin(reading, READ_BUDGET_MS);
  if (read.type !== "value" || read.value.tree.children.length === 0) return "";
  const fields = tappableTextFields(read.value.tree);
  if (fields.length === 0) return " The element tree shows no text field.";
  const shown = fields.slice(0, MAX_FIELDS).map((field) => fieldLine(field, device.id));
  const more = fields.length > MAX_FIELDS ? `, and ${fields.length - MAX_FIELDS} more` : "";
  return (
    ` Text fields on the screen: ${shown.join(", ")}${more}. ` +
    "Send the tap and `keyboard` in one `run-sequence`."
  );
}
