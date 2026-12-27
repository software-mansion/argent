import { riskOfLabel } from "../consent";
import { directionOf, hasConcept } from "./match";
import { wordsOf } from "./words";

/** What a menu item does to the work of the user, as far as its names tell. */

/** Commands that lose something, send something, or leave something behind that no undo removes. */
const LASTING =
  /(?:^|[^\p{L}])(?:delete|remove|erase|trash|bin|clear|reset|restore|revert|send|post|publish|share|reply|quit|exit|close|save|export|print|import|install|uninstall|update|replace|overwrite|merge|convert|move|rename|archive|log out|sign|shut|restart|sleep|lock|eject|burn|disconnect|unmount|block|leave|report|mark(?: .*)? as|oznacz(?: .*)? jako|submit|commit|push|deploy|upload|junk|run|execute|stop|kill|terminate|usuń|skasuj|wymaż|kosz\p{L}*|opróżnij|wyczyść|wyzeruj|przywróć|wyślij|opublikuj|udostępnij|odpowiedz|przekaż|prześlij|zakończ|zamknij|zachowaj|zapisz|eksportuj|drukuj|importuj|zainstaluj|zastąp|przenieś|zmień nazwę|wyloguj|wyłącz komputer|uruchom ponownie|uśpij|zablokuj|wysuń|rozłącz)(?![\p{L}])/iu;

/** Commands that only look, move about, or that the same menu takes back. */
const HARMLESS = [
  "show",
  "hide",
  "go",
  "next",
  "previous",
  "bigger",
  "smaller",
  "full",
  "undo",
  "redo",
  "copy",
  "paste",
  "find",
  "sort",
  "group",
  "minimize",
  "bold",
  "italic",
  "underline",
  "new",
  "open",
  "play",
  "pause",
  "today",
  "info",
  "about",
  "help",
  "settings",
  "folder",
  "duplicate",
  "pin",
  "flip",
  "left",
  "right",
];

const FORWARDS = /^(?:forward|przekaż|prześlij dalej)(?![\p{L}])/iu;

/** Menus that only show, move about, or edit in a way that Undo takes back. */
const HARMLESS_MENU =
  /^(?:view|go|window|format|edit|insert|history|bookmarks|controls|playback|widok|idź|okno|format|edycja|wstaw|historia|zakładki|sterowanie|odtwarzanie)$/iu;

const ASKS_FIRST = /(?:…|\.\.\.)$/;

/** In another language their titles can read as "restore" or "clear". */
const UNDOABLE = /^(?:undo|redo|deselect|unselect|cofnij|ponów|odznacz)(?![\p{L}])/iu;

/** `names` are the titles of the item in every language known. */
export function isDestructive(names: readonly string[]): boolean {
  if (names.some((name) => UNDOABLE.test(name))) return false;
  return names.some((name) => riskOfLabel(name) !== undefined);
}

export interface ItemState {
  marked: boolean;
  /** An item beside it has a check mark, so this one gets one as well. */
  isChoice: boolean;
  /** The titles of the menu in the menu bar that holds it. */
  menu: readonly string[];
}

export function isReversible(
  names: readonly string[],
  { marked, isChoice, menu }: ItemState
): boolean {
  if (names.some((name) => ASKS_FIRST.test(name.trim()) || UNDOABLE.test(name))) return true;
  if (names.some((name) => LASTING.test(name))) return false;
  if (marked || isChoice || menu.some((title) => HARMLESS_MENU.test(title))) return true;
  if (names.some((name) => FORWARDS.test(name))) return false;
  return names.some((name) => {
    const words = wordsOf(name);
    return directionOf(words) !== undefined || hasConcept(words, ...HARMLESS);
  });
}

const OPPOSITES: ReadonlyArray<[string, string]> = [
  ["Show", "Hide"],
  ["Enter", "Exit"],
  ["Enable", "Disable"],
  ["Turn On", "Turn Off"],
  ["Start", "Stop"],
  ["Mute", "Unmute"],
  ["Pokaż", "Ukryj"],
  ["Włącz", "Wyłącz"],
];

/** What the item is called once it is done, when it is one of two titles that take turns. */
export function titleAfter(title: string): string | undefined {
  for (const [on, off] of OPPOSITES) {
    if (title.startsWith(`${on} `)) return off + title.slice(on.length);
    if (title.startsWith(`${off} `)) return on + title.slice(off.length);
  }
  return undefined;
}
