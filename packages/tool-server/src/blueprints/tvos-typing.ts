import { FAILURE_CODES } from "@argent/registry";
import { charToKeyPress } from "../tools/keyboard/key-codes";
import { InvalidToolInputError } from "../utils/capability";

// USB HID Keyboard Usage Page (0x07) modifiers.
const LEFT_SHIFT = 225;
const LEFT_OPTION = 226;

export interface TvosKeyPress {
  keyCode: number;
  shift: boolean;
  option: boolean;
}

/**
 * One request to the tvOS HID daemon. `text` goes through its `type` command,
 * which maps printable ASCII to HID keys. `press` is one key with modifiers,
 * sent as `key_down` / `key_up` usages.
 */
export type TvosTypeStep = { kind: "text"; text: string } | { kind: "press"; press: TvosKeyPress };

// The daemon's `type` maps only printable ASCII to keys and skips anything else
// while still replying `{"ok":true}`. The simulator's hardware keyboard uses
// the US layout, where Option + a key starts a dead-key accent that the next
// letter completes, as on a Mac.
const DEAD_KEYS: Record<string, { keyCode: number; bases: string }> = {
  "\u0300": { keyCode: 53, bases: "aeiou" }, // grave: Option + `
  // Not y: the dead key types "´y", not "ý".
  "\u0301": { keyCode: 8, bases: "aeiou" }, // acute: Option + e
  "\u0302": { keyCode: 12, bases: "aeiou" }, // circumflex: Option + i
  "\u0303": { keyCode: 17, bases: "ano" }, // tilde: Option + n
  "\u0308": { keyCode: 24, bases: "aeiouy" }, // diaeresis: Option + u
};

// Letters the US layout types directly with Option, with no dead key.
const OPTION_LETTERS: Record<string, TvosKeyPress> = {
  ç: { keyCode: 6, shift: false, option: true },
  Ç: { keyCode: 6, shift: true, option: true },
  ß: { keyCode: 22, shift: false, option: true },
};

function accentedPresses(char: string): TvosKeyPress[] | undefined {
  const direct = OPTION_LETTERS[char];
  if (direct) return [direct];
  const [base, mark, ...rest] = char.normalize("NFD");
  if (base === undefined || mark === undefined || rest.length > 0) return undefined;
  const dead = DEAD_KEYS[mark];
  if (!dead || !dead.bases.includes(base.toLowerCase())) return undefined;
  const basePress = charToKeyPress(base);
  if (!basePress) return undefined;
  return [
    { keyCode: dead.keyCode, shift: false, option: true },
    { keyCode: basePress.keyCode, shift: basePress.withShift, option: false },
  ];
}

function isPrintableAscii(char: string): boolean {
  const cp = char.codePointAt(0)!;
  return cp >= 0x20 && cp <= 0x7e;
}

/**
 * Split `text` into HID daemon requests, or throw before anything is typed if
 * a character has no key sequence. Accented letters become dead-key presses.
 * A `text` step never ends in a space: the daemon trims the request line, so
 * trailing spaces go as key presses instead. So does a tab.
 */
export function planTvosTyping(text: string): TvosTypeStep[] {
  const steps: TvosTypeStep[] = [];
  let run = "";
  const flushRun = () => {
    const trimmed = run.replace(/ +$/, "");
    if (trimmed) steps.push({ kind: "text", text: trimmed });
    for (const char of run.slice(trimmed.length)) {
      const press = charToKeyPress(char)!;
      steps.push({
        kind: "press",
        press: { keyCode: press.keyCode, shift: press.withShift, option: false },
      });
    }
    run = "";
  };
  for (const char of text.normalize("NFC")) {
    if (isPrintableAscii(char)) {
      run += char;
      continue;
    }
    const tab = charToKeyPress("\t")!;
    const presses =
      char === "\t"
        ? [{ keyCode: tab.keyCode, shift: false, option: false }]
        : accentedPresses(char);
    if (!presses) {
      const hex = char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
      throw new InvalidToolInputError(
        `Apple TV keyboard cannot type "${char}" (U+${hex}), so nothing was typed. It types ` +
          "printable ASCII, tabs, a/e/i/o/u with a grave, acute, circumflex, or diaeresis, " +
          "y with a diaeresis, a/n/o with a tilde (any case), and ç, Ç, ß. " +
          "Remove or replace the character.",
        {
          error_code: FAILURE_CODES.KEYBOARD_CHARACTER_UNSUPPORTED,
          failure_stage: "keyboard_char_tvos",
          error_kind: "unsupported",
        }
      );
    }
    flushRun();
    for (const press of presses) steps.push({ kind: "press", press });
  }
  flushRun();
  return steps;
}

/** `key_down` / `key_up` lines for one press, modifiers wrapped around the key. */
export function pressLines(press: TvosKeyPress): { down: number[]; up: number[] } {
  const down = [
    ...(press.option ? [LEFT_OPTION] : []),
    ...(press.shift ? [LEFT_SHIFT] : []),
    press.keyCode,
  ];
  return { down, up: [...down].reverse() };
}
