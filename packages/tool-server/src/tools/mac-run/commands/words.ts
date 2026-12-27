/**
 * The words of a spoken sentence and of a label, and how close two of them are. English and
 * Polish. A label comes in every language the Mac has for it, so what is known here is only
 * how people word a command in general: verbs, directions, sizes, and parts of a window.
 */

export function plainText(text: string): string {
  return text
    .toLowerCase()
    .replaceAll("ł", "l")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[’'`]/g, "")
    .replace(/[^\p{L}\p{N}+]+/gu, " ")
    .trim();
}

/** Words that change nothing about what a command does. */
const FILLERS: ReadonlySet<string> = new Set(
  (
    "a an the this that these those my your our its it me i you we us please just now maybe for to of at on is are be " +
    "can could would will want need like hey ok okay so then um uh some here there with and also " +
    "prosze mi moj moja moje moich mojej ten ta te tej tego tym to sie mozesz moglbys moglabys chce chcialbym chcialabym " +
    "teraz juz no hej dobra dla do na w we z ze o i a po prostu tu tutaj sobie jest byc pan pani"
  ).split(" ")
);

/** Words that only say that something is to be done with what they name. */
const CARRIERS: ReadonlySet<string> = new Set(
  (
    "do make use set get take have run execute perform click press tap choose pick select hit give switch change insert " +
    "zrob uzyj ustaw wez daj wykonaj kliknij nacisnij wcisnij wybierz przelacz zmien wstaw"
  ).split(" ")
);

/** Words that say how something is meant, and that a label or a sentence often leaves out. */
const LIGHT: ReadonlySet<string> = new Set(
  (
    "view mode as in by according current command item menu button app application program document file text " +
    "widok widoku tryb trybu jako wedlug wg po biezacy biezaca biezace biezacej polecenie przycisk aplikacje aplikacji aplikacja dokument plik tekst"
  ).split(" ")
);

/** Words after which a sentence is no plain command, or not only this one. */
const TURNS: ReadonlySet<string> = new Set(
  (
    "not dont never without except unless if when whenever after before until because but instead or than what whats why who where " +
    "which how whose did does was were should every each tomorrow later remind tell say explain ask write type " +
    "nie nigdy bez oprocz jesli jezeli kiedy gdy zanim dopoki poniewaz ale zamiast albo lub czy co dlaczego kto gdzie ktory " +
    "ktora ktore jak ile powinien kazdy jutro pozniej przypomnij powiedz wyjasnij zapytaj napisz wpisz"
  ).split(" ")
);

/** What a command acts on. A sentence often says it where the label does not: "rotate the picture". */
const OBJECTS: ReadonlySet<string> = new Set(
  (
    "note page folder picture image photo selection thing one " +
    "katalog notatke notatka strone strona obraz obrazek zdjecie zaznaczenie"
  ).split(" ")
);

/** Starts of words that mean about the same in a command. The first letters of a word decide. */
const CONCEPTS: Readonly<Record<string, string>> = {
  show: "show display reveal unhide pokaz wyswietl odkryj",
  hide: "hide conceal dismiss disappear ukryj ukryc schowaj schowac chowaj",
  open: "open launch start begin otworz otwier uruchom odpal wlacz",
  go: "go navigate jump visit idz przejdz przeskocz",
  close: "close shut zamknij zamykaj zamknac",
  on: "enable enter activate wlacz aktywuj",
  off: "disable exit deactivate wylacz dezaktywuj",
  toggle: "toggle przelacz",
  new: "new create another add dodaj nowy nowa nowe nowego nowej nowa utworz stworz",
  bigger:
    "bigger larger enlarge increase grow magnify big zoomin przybliz zbliz wieksz powieksz zwieksz",
  smaller: "smaller decrease reduce shrink small zoomout oddal mniejsz pomniejsz zmniejsz",
  window: "window okno okna oknie",
  full: "full fullscreen pelny pelnym pelnego pelnoekran",
  screen: "screen ekran",
  next: "next following forward nastepn kolejn dalej naprzod",
  previous: "previous prior back earlier poprzedni wroc wstecz",
  reload: "reload refresh odswiez przeladuj",
  undo: "undo revert cofnij",
  redo: "redo ponow przywroc",
  copy: "copy skopiuj kopiuj",
  paste: "paste wklej",
  cut: "cut wytnij",
  duplicate: "duplicate clone powiel duplikuj zduplikuj",
  find: "find search szukaj znajdz wyszukaj poszukaj",
  sort: "sort order arrange sortuj posortuj uporzadkuj ulozenie",
  group: "group grupuj pogrupuj",
  minimize: "minimize minimise minimalizuj zminimalizuj",
  bold: "bold pogrub",
  italic: "italic kursyw pochyl",
  underline: "underline podkresl",
  folder: "folder directory katalog",
  message: "message email mail wiadomosc",
  sender: "sender from nadawc",
  scroll: "scroll przewin",
  split: "split divide podziel rozdziel",
  shuffle: "shuffle random losow przetasuj",
  song: "song track utwor piosenk",
  pin: "pin przypnij",
  flip: "flip mirror odwroc",
  flag: "flag oflaguj flag",
  kind: "kind type rodzaj typ",
  completed: "completed done finished ukonczon zrobion",
  text: "text font letter czcionk tekst liter",
  tab: "tab kart zakladk",
  picture: "picture image photo obraz obrazek zdjeci",
  list: "list list",
  column: "column kolumn",
  icon: "icon ikon",
  gallery: "gallery galeri",
  size: "size wielkosc rozmiar",
  name: "name nazw",
  date: "date dat",
  settings: "setting preference ustawien preferencj",
  sidebar: "sidebar",
  left: "left lew",
  right: "right praw",
  center: "center centre middle srod wysrodkuj",
  top: "top gor",
  bottom: "bottom dol dole",
  up: "up gore",
  down: "down dol",
  rotate: "rotate obroc",
  rename: "rename zmien",
  all: "all everything wszystk calosc",
  print: "print drukuj wydrukuj",
  save: "save zapisz zachowaj",
  export: "export eksportuj wyeksportuj",
  share: "share udostepnij",
  add: "add dodaj",
  insert: "insert wstaw",
  move: "move przenies przesun",
  delete: "delete remove erase usun skasuj",
  history: "history histori",
  bookmark: "bookmark favorite zakladk ulubion",
  download: "download pobran",
  week: "week tydzien tygodni",
  day: "day dzien dni",
  month: "month miesiac miesiec",
  year: "year rok roku",
  today: "today dzisiaj dzis",
  play: "play odtworz graj",
  pause: "pause wstrzymaj pauz",
  info: "info information details inspector informacj szczegol",
  about: "about informacje",
  help: "help pomoc",
  quit: "quit exit zakoncz wyjdz",
};

const SHORTEST_STEM = 4;
/** A longer rest makes it another word, as in "textedit". */
const LONGEST_ENDING = 3;
const conceptsByStem = new Map<string, Set<string>>();
for (const [concept, stems] of Object.entries(CONCEPTS)) {
  for (const stem of stems.split(" ")) {
    conceptsByStem.set(stem, (conceptsByStem.get(stem) ?? new Set()).add(concept));
  }
}

/** What makes a noun of a Polish verb: "pogrub" and "pogrubienie". */
const NOUN_ENDING = /(?:ienie|enie|anie)$/;

function conceptsOf(word: string): ReadonlySet<string> {
  const verb = word.replace(NOUN_ENDING, "");
  const plain = verb.length >= SHORTEST_STEM ? verb : word;
  const found = new Set<string>();
  for (let length = plain.length; length >= 2; length--) {
    const isWhole = length >= plain.length - 1;
    if (!isWhole && (length < SHORTEST_STEM || plain.length - length > LONGEST_ENDING)) break;
    const known = conceptsByStem.get(plain.slice(0, length));
    for (const concept of known ?? []) found.add(concept);
    if (known) break;
  }
  return found;
}

export interface Word {
  plain: string;
  /** The word without its ending. */
  stem: string;
  concepts: ReadonlySet<string>;
  role: "content" | "object" | "carrier" | "light" | "turn";
}

const ENDINGS =
  /(?:owego|owych|owymi|owemu|iego|iemu|ych|ymi|ego|emu|ami|ach|ow|om|em|ie|ej|ing|ed|es|s|y|i|a|e|u|o)$/;

function stemOf(plain: string): string {
  const stem = plain.replace(ENDINGS, "");
  return stem.length >= 3 ? stem : plain;
}

const known = new Map<string, Word>();
const KNOWN_LIMIT = 20_000;

function roleOf(plain: string): Word["role"] {
  if (TURNS.has(plain)) return "turn";
  if (CARRIERS.has(plain)) return "carrier";
  if (LIGHT.has(plain)) return "light";
  return OBJECTS.has(plain) ? "object" : "content";
}

function wordOf(plain: string): Word {
  const seen = known.get(plain);
  if (seen) return seen;
  const word: Word = {
    plain,
    stem: stemOf(plain),
    concepts: conceptsOf(plain),
    role: roleOf(plain),
  };
  if (known.size >= KNOWN_LIMIT) known.clear();
  known.set(plain, word);
  return word;
}

/** "turn on", "zoom in" and "get rid of": two words of speech that are one verb. */
const PHRASES: ReadonlyArray<[RegExp, string]> = [
  [/\bzoom in on\b/g, "zoom"],
  [/\bzoom in\b/g, "zoomin"],
  [/\bzoom out\b/g, "zoomout"],
  [/\bturn( .*)? into\b/g, "make$1"],
  [/\bforward (?:it|this|that)\b/g, "send"],
  [/\b(?:tryb )?peln\w* ekran\w*\b/g, "fullscreen"],
  [/\bfull screen\b/g, "fullscreen"],
  [/\bgo fullscreen\b/g, "enter fullscreen"],
  [/\b(?:open|start|begin|otworz|zacznij)(?: up)?(?: an?)? (new|now[aey])\b/g, "$1"],
  [/\b(?:turn|switch)( .*)? on\b/g, "enable$1"],
  [/\b(?:turn|switch)( .*)? off\b/g, "disable$1"],
  [/\b(?:turn|switch) on\b/g, "enable"],
  [/\b(?:turn|switch) off\b/g, "disable"],
  [/\bget rid of\b/g, "hide"],
  [/\bbring up\b/g, "show"],
  [/\bbring back\b/g, "show"],
  [/\bgo back\b/g, "back"],
  [/\bgo forward\b/g, "forward"],
  [/\b(?:switch|change) to\b/g, "go"],
  [/\bopen up\b/g, "open"],
  [/\bside bar\b/g, "sidebar"],
  [/\btool bar\b/g, "toolbar"],
  [/\bprzelacz (?:sie )?na\b/g, "przejdz"],
  [/\bpozbadz sie\b/g, "ukryj"],
  [/\bwi fi\b/g, "wifi"],
];

function joined(text: string): string {
  return PHRASES.reduce((result, [spoken, verb]) => result.replace(spoken, verb), text);
}

/** The words of a sentence or a label that count, in order. */
export function wordsOf(text: string): Word[] {
  return joined(plainText(text))
    .split(" ")
    .filter((word) => word !== "" && !FILLERS.has(word))
    .map(wordOf);
}

function sharedStart(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length++;
  return length;
}

const SAME_STEM = 0.98;
/** "Pogrub" and "Pogrubienie": one word as a verb and as a noun. */
const SAME_ROOT = 0.97;
export const SAME_CONCEPT = 0.96;
const INFLECTED = 0.94;
const LONG_START = 5;
const ENDING_LETTERS = /^[aeiouywmchjsdgnr]*$/;

/** From 0 to 1: how sure it is that two words mean the same in a command. */
export function similarity(a: Word, b: Word): number {
  if (a.plain === b.plain) return 1;
  if (a.role === "turn" || b.role === "turn") return 0;
  if (a.stem === b.stem) return SAME_STEM;
  const shared = sharedStart(a.plain, b.plain);
  for (const concept of a.concepts) {
    if (b.concepts.has(concept)) return shared >= LONG_START ? SAME_ROOT : SAME_CONCEPT;
  }
  const longer = Math.max(a.plain.length, b.plain.length);
  const isInflected =
    shared >= LONG_START &&
    longer - shared <= LONGEST_ENDING &&
    [a, b].every(({ plain }) => ENDING_LETTERS.test(plain.slice(shared)));
  return isInflected ? INFLECTED : 0;
}

const QUESTION =
  /^(?:what|whats|who|whos|whose|when|where|why|which|how|do|does|did|are|is|was|were|have|has|had|am|co|czy|kto|kiedy|gdzie|dlaczego|ktory|ktora|ktore|jak|ile)\b/;
const STATEMENT =
  /^(?:i|we|he|she|they|it|its|hes|shes|theyre|im|ja|my|on|ona|oni|one)\b(?! (?:want|need|would|d)\b)/;
const SAYS_HOW_IT_IS = /^\S+(?: \S+){0,2} (?:is|are|jest|sa) \S/;
const FOR_THE_SPEAKER = /\b(?:find|call|tell|give|bring) (?:me|us)$/;

/** "Up to you" and "back to back" name no command, whatever their first word is. */
const IDIOM = /^(?!.*\bthank you$).*\byou$|^(\w+) \w+ \1$/;

/** Whether the sentence is a question or a statement, however close to a label its words are. */
export function tellsNoCommand(text: string): boolean {
  const plain = plainText(text);
  return [QUESTION, STATEMENT, SAYS_HOW_IT_IS, FOR_THE_SPEAKER, IDIOM].some((pattern) =>
    pattern.test(plain)
  );
}
