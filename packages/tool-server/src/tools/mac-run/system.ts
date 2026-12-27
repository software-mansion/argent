import {
  assertMacCanBeDriven,
  setSystemControl,
  systemControlNow,
  type SystemControl,
} from "../../utils/macos-desktop";

/** The controls of the Mac that a `system` step sets without any window. Each can be set back the same way. */

interface SystemRequest {
  control: SystemControl;
  value: string | number;
}

const VALUES: Record<SystemControl, { pattern: RegExp; told: string }> = {
  volume: { pattern: /^(?:up|down|100|\d{1,2})$/, told: "0 to 100, up, or down" },
  mute: { pattern: /^(?:on|off)$/, told: "on or off" },
};

const isControl = (word: string): word is SystemControl => Object.hasOwn(VALUES, word);

/** Whether the text after `system` names a control. A line of a longer text can start with that word. */
export function namesSystemControl(text: string): boolean {
  return isControl(text.trim().toLowerCase().split(/\s+/)[0]!);
}

export function systemRequestOf(text: string): SystemRequest {
  const [control = "", ...rest] = text.trim().toLowerCase().split(/\s+/);
  if (!isControl(control)) throw new Error(`system has no control "${control}"`);
  const value = rest.join(" ").replace(/%$/, "");
  const { pattern, told } = VALUES[control];
  if (!pattern.test(value)) throw new Error(`system ${control} takes ${told}, not "${value}"`);
  return { control, value: /^\d+$/.test(value) ? Number(value) : value };
}

const NAMES: Record<SystemControl, string> = {
  volume: "the volume",
  mute: "mute",
};

/** Sets the control, and tells what it is by a new read, and what it was, so that it can be set back. */
export async function setSystem(text: string): Promise<string> {
  const { control, value } = systemRequestOf(text);
  await assertMacCanBeDriven();
  const { before, now, unmuted } = await setSystemControl(control, value);
  const was = unmuted ? `${before} and muted` : `${before}`;
  return was === `${now}`
    ? `${NAMES[control]} is ${now}, it was ${was} before`
    : `${NAMES[control]} is ${now} now, it was ${was}`;
}

/** Throws when the step can't run now. It changes nothing. */
export async function requireSystem(text: string): Promise<void> {
  const { control } = systemRequestOf(text);
  await assertMacCanBeDriven();
  await systemControlNow(control);
}
