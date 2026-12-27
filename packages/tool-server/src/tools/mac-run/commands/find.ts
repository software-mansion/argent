import { type AppMenus, type Catalog, type CommandHit, type MenuItem, type Named } from "./catalog";
import { isDestructive, isReversible, titleAfter } from "./effects";
import { directionOf, hasConcept, labelOf, saysExactly, scoreOf, type Label } from "./match";
import { similarity, tellsNoCommand, wordsOf, type Word } from "./words";

/** Finds the commands of the Mac that a sentence asks for, without a model. */

/** The score from which a hit is right without a model. */
export const RUNS_ALONE = 0.86;
/** A second command this close makes the sentence ambiguous. */
const CLEAR_LEAD = 0.08;
/** A command said word for word is meant, also beside one that only says about the same. */
const EXACT = 0.995;
const NOT_EXACT = 0.98;
/** What a question or a statement leaves of a score: enough for a hint. */
const NO_COMMAND = 0.6;
const LEAST_SCORE = 0.35;
const MOST_HITS = 6;

export interface PreparedItem {
  item: MenuItem;
  names: string[];
  /** The titles of the menu in the menu bar that holds it. */
  menu: string[];
  labels: Label[];
  /** What it is called when what it shows or hides is in the other state. */
  turnedLabels: Label[];
  isChoice: boolean;
}

export interface PreparedMenus {
  app: AppMenus["app"];
  /** The words of its name, which a sentence may repeat: "sort the notes by title". */
  subject: Word[];
  items: PreparedItem[];
}

interface PreparedNamed<T> {
  entry: T;
  labels: Label[];
}

export interface PreparedCatalog {
  apps: Array<PreparedNamed<Catalog["apps"][number]>>;
  folders: Array<PreparedNamed<Catalog["folders"][number]>>;
  panes: Array<PreparedNamed<Catalog["panes"][number]>>;
  settings: Array<{ pane: Catalog["panes"][number]; name: string }>;
  /** Which of the settings each of their words belongs to. */
  settingsByWord: Map<Word, number[]>;
  shortcuts: Array<PreparedNamed<string>>;
}

// ── Preparing ───────────────────────────────────────────────────────────────

const MENU_SEPARATOR = " > ";
/** "as List" and "as Gallery" take turns, one of them checked. */
const IS_VIEW_CHOICE = /^(?:as|jako) /i;

/** Submenus whose items only name what the submenu does with them: "Sort By", "Mark Due Date As". */
const NEEDS_ITEM = /\s(?:by|as|to|with|for|według|jako|do|z|dla)$/i;

/** The name of an app that every language shares. */
const fileNameOf = (path: string) =>
  path
    .split("/")
    .at(-1)!
    .replace(/\.app$/, "");

/** Titles that say nothing without the submenu around them. */
const IS_BLANK =
  /^(?:none|default|other|custom|all|on|off|auto|automatic|brak|domyśln\w+|inn[eay]|własn[eay]|wszystkie)$/i;

const holderOf = ({ path }: MenuItem) => path.slice(0, -1).join(MENU_SEPARATOR);

function countOf(titles: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const title of titles) counts.set(title, (counts.get(title) ?? 0) + 1);
  return counts;
}

export function prepareMenus({ app, items, aliases }: AppMenus): PreparedMenus {
  const inEveryLanguage = (title: string) => [title, ...(aliases[title] ?? [])];
  const markedMenus = new Set(items.filter(({ marked }) => marked).map(holderOf));
  const timesUsed = countOf(items.map(({ path }) => path.at(-1)!));
  const prepared = items.map((item) => {
    const title = item.path.at(-1)!;
    const names = inEveryLanguage(title);
    const submenus = item.path.slice(1, -1);
    const holders = submenus.flatMap(inEveryLanguage);
    const isChoice =
      names.some((name) => IS_VIEW_CHOICE.test(name)) ||
      (submenus.length > 0 && markedMenus.has(holderOf(item)));
    const needsHolder =
      isChoice ||
      timesUsed.get(title)! > 1 ||
      names.some((name) => IS_BLANK.test(name)) ||
      holders.some((holder) => NEEDS_ITEM.test(holder));
    // With both "Show All" and "Hide All" in the menu, neither turns into the other.
    const turnsInto = titleAfter(title);
    const turnedNames =
      turnsInto && !timesUsed.has(turnsInto) ? names.flatMap((name) => titleAfter(name) ?? []) : [];
    const label = (name: string) => labelOf(name, holders, needsHolder);
    return {
      item,
      names,
      menu: inEveryLanguage(item.path[0]!),
      labels: names.map(label),
      turnedLabels: turnedNames.map(label),
      isChoice,
    };
  });
  return { app, subject: [app.name, fileNameOf(app.path)].flatMap(wordsOf), items: prepared };
}

const IS_BUNDLE_NAME = /^\S*(?:Extension|Settings|Preferences|Pane\w*)$/;

/** A name means nothing but itself: "Find My" is no word for a search. */
function nameLabelOf(name: string): Label {
  const words = wordsOf(name).map((word) => ({ ...word, concepts: new Set<string>() }));
  return { words, holders: [], needsHolder: false };
}

function prepareNamed<T extends Named>(entry: T): PreparedNamed<T> {
  const spoken = entry.names.filter((name) => !IS_BUNDLE_NAME.test(name));
  return { entry, labels: spoken.map(nameLabelOf) };
}

function indexOfWords(texts: readonly string[]): Map<Word, number[]> {
  const index = new Map<Word, number[]>();
  for (const [at, text] of texts.entries()) {
    for (const word of new Set(wordsOf(text))) {
      const places = index.get(word);
      if (places) places.push(at);
      else index.set(word, [at]);
    }
  }
  return index;
}

export function prepareCatalog(catalog: Catalog, shortcuts: readonly string[]): PreparedCatalog {
  const settings = catalog.panes.flatMap((pane) =>
    pane.settings.map(({ names, words }) => ({ pane, name: names[0]!, words, names }))
  );
  return {
    apps: catalog.apps.map(prepareNamed),
    folders: catalog.folders.map(prepareNamed),
    panes: catalog.panes.map(prepareNamed),
    settings,
    settingsByWord: indexOfWords(settings.map(({ names, words }) => `${names.join(" ")} ${words}`)),
    shortcuts: shortcuts.map((name) => ({ entry: name, labels: [nameLabelOf(name)] })),
  };
}

// ── Scoring ─────────────────────────────────────────────────────────────────

export interface Candidate extends CommandHit {
  /** What it does, to tell whether two hits are the same command. */
  effect: string;
  /** Only near what the sentence asks for, so it leaves no doubt about a better hit. */
  isHint?: true;
  /** The sentence is its name and nothing else. */
  isNamed?: boolean;
  handle?: number;
  pid?: number;
}

const bestScore = (said: readonly Word[], labels: readonly Label[], subject?: readonly Word[]) =>
  Math.max(0, ...labels.map((label) => scoreOf(said, label, subject)));

/** The titles and the state that a menu item has now. */
export interface ItemNow {
  title: string;
  enabled: boolean;
  marked: boolean;
}

/** An item with a way to read it again, whatever its title is by then. */
export type LiveMenuItem = ItemNow & { again: () => Promise<ItemNow | null | undefined> };

function nowOf({ item }: PreparedItem): ItemNow {
  return {
    title: item.path.at(-1)!,
    enabled: item.enabled !== false,
    marked: item.marked === true,
  };
}

/** Why the item would not do what the sentence asks: it is off now, or things are so already. */
function blockOf(
  said: readonly Word[],
  { labels }: PreparedItem,
  { enabled, marked }: ItemNow
): string | undefined {
  const wanted = directionOf(said);
  const offered = directionOf(labels.flatMap(({ words }) => words));
  if (wanted && offered && wanted !== offered) return "already so";
  if (wanted === "on" && !offered && marked) return "already so";
  if (wanted === "off" && !offered && !marked) return "already so";
  return enabled ? undefined : "disabled";
}

function expectationOf(
  path: string[],
  { isChoice }: PreparedItem,
  marked: boolean
): string | undefined {
  const after = titleAfter(path.at(-1)!);
  if (after) return [...path.slice(0, -1), after].join(MENU_SEPARATOR);
  if (marked && !isChoice) return `${path.join(MENU_SEPARATOR)} | is unchecked`;
  return isChoice ? `${path.join(MENU_SEPARATOR)} | is checked` : undefined;
}

/** Finder and the Apple menu list places that `open` reaches as well. */
const isPlace = ({ path }: MenuItem) =>
  path.length === 2 && ["Go", "Idź", "Apple"].includes(path[0]!);

function menuCandidate(
  said: readonly Word[],
  score: number,
  prepared: PreparedItem,
  app: AppMenus["app"],
  now = nowOf(prepared)
): Candidate {
  const { item, names, isChoice } = prepared;
  const path = [...item.path.slice(0, -1), now.title];
  const isHarmful = isDestructive(names);
  const reversible =
    !isHarmful && isReversible(names, { marked: now.marked, isChoice, menu: prepared.menu });
  const blocked = isHarmful ? "destructive" : blockOf(said, prepared, now);
  return {
    line: `menu ${path.join(MENU_SEPARATOR)}`,
    label: now.title,
    names: names.filter((name) => name !== now.title),
    app: app.name,
    kind: "menu",
    score,
    reversible,
    runnable: false,
    expect: expectationOf(path, prepared, now.marked),
    blocked,
    effect: isPlace(item) ? now.title : (item.key ?? path.join(MENU_SEPARATOR)),
    handle: item.handle,
    pid: app.pid,
  };
}

const OPENING = ["open", "go", "show"];
/** A place is opened, so a sentence that only names it asks for something else. */
const NO_VERB = 0.6;
const FOLDER = /^(?:folder\w*|directory|katalog\w*)$/;

function withoutConcept(said: readonly Word[], concept: string): Word[] {
  return said.filter((word) => !word.concepts.has(concept));
}

function placeCandidates(all: readonly Word[], catalog: PreparedCatalog): Candidate[] {
  if (directionOf(withoutConcept(all, "open")) === "off") return [];
  const isOpening = all[0] !== undefined && hasConcept([all[0]], ...OPENING);
  const said = isOpening ? all.slice(1) : all;
  const opened = isOpening ? 1 : NO_VERB;
  const place = (
    { names }: { names: string[] },
    hit: Pick<Candidate, "line" | "kind" | "score" | "expect">
  ): Candidate => ({
    ...hit,
    label: names[0]!,
    names: names.slice(1),
    reversible: true,
    runnable: false,
    effect: names[0]!,
  });
  const apps = catalog.apps.map(({ entry, labels }) =>
    place(entry, {
      line: `open ${fileNameOf(entry.path)}`,
      kind: "app",
      score: opened * bestScore(said, labels),
    })
  );
  const inFolder = said.filter(({ plain }) => !FOLDER.test(plain));
  const saysFolder = inFolder.length < said.length;
  const folders = catalog.folders.map(({ entry, labels }) =>
    place(entry, {
      line: `open ${entry.path}`,
      kind: "folder",
      score: (saysFolder ? 1 : 0.95) * opened * bestScore(inFolder, labels),
    })
  );
  const inSettings = withoutConcept(said, "settings");
  const saysSettings = inSettings.length < said.length;
  const panes = catalog.panes.map(({ entry, labels }) =>
    place(entry, {
      line: `open x-apple.systempreferences:${entry.id}`,
      kind: "setting",
      score: (saysSettings ? 1 : 0.8 * opened) * bestScore(inSettings, labels),
      expect: `${entry.names[0]!} | role window`,
    })
  );
  return [...apps, ...folders, ...panes];
}

/** Opening the pane of a setting is not yet the change that the sentence asks for. */
const SETTING_HINT = 0.6;

function settingHints(said: readonly Word[], catalog: PreparedCatalog): Candidate[] {
  const content = said.filter(({ role, concepts }) => role === "content" && !concepts.has("on"));
  const matched = new Map<number, number>();
  for (const word of content) {
    const best = new Map<number, number>();
    for (const [other, places] of catalog.settingsByWord) {
      const match = similarity(word, other);
      if (match === 0) continue;
      for (const at of places) best.set(at, Math.max(match, best.get(at) ?? 0));
    }
    for (const [at, match] of best) matched.set(at, match + (matched.get(at) ?? 0));
  }
  return [...matched].flatMap(([at, sum]) => {
    const score = (SETTING_HINT * sum) / content.length;
    return score < LEAST_SCORE ? [] : settingHint(catalog.settings[at]!, score);
  });
}

function settingHint(
  { pane, name }: PreparedCatalog["settings"][number],
  score: number
): Candidate {
  const line = `open x-apple.systempreferences:${pane.id}`;
  return {
    line,
    label: `${pane.names[0]!}: ${name}`,
    kind: "setting",
    score,
    reversible: true,
    runnable: false,
    effect: line,
    isHint: true,
  };
}

function shortcutCandidates(said: readonly Word[], catalog: PreparedCatalog): Candidate[] {
  return catalog.shortcuts.map(({ entry, labels }) => {
    const line = `open shortcuts://run-shortcut?name=${encodeURIComponent(entry)}`;
    return {
      line,
      label: entry,
      kind: "shortcut" as const,
      score: bestScore(said, labels),
      reversible: false,
      runnable: false,
      blocked: "runs a shortcut",
      effect: line,
    };
  });
}

// ── The app that a sentence names ───────────────────────────────────────────

const IN = /^(?:in|within|using|from|w|we|z|ze)$/;
const SAME_NAME = 0.9;

function nameAt(spoken: readonly string[], at: number, { words: parts }: Label): number {
  const said = spoken.slice(at, at + parts.length).flatMap(wordsOf);
  const isSame =
    parts.length > 0 &&
    said.length === parts.length &&
    parts.every((part, index) => similarity(part, said[index]!) >= SAME_NAME);
  return isSame ? parts.length : 0;
}

/** Splits "hide the sidebar in Notes" into the command and the app. */
export function splitApp(
  text: string,
  apps: PreparedCatalog["apps"]
): { rest: string; names: string[] } | undefined {
  const spoken = text.replace(/[.,!?]+(?=\s|$)/g, "").split(/\s+/);
  for (let at = 1; at < spoken.length; at++) {
    if (!IN.test(spoken[at - 1]!.toLowerCase())) continue;
    for (const { entry, labels } of apps) {
      const length = Math.max(0, ...labels.map((label) => nameAt(spoken, at, label)));
      if (length === 0) continue;
      const rest = [...spoken.slice(0, at - 1), ...spoken.slice(at + length)].join(" ");
      if (rest !== "") return { rest, names: entry.names };
    }
  }
  return undefined;
}

// ── Finding ─────────────────────────────────────────────────────────────────

export interface Searched {
  text: string;
  menus?: PreparedMenus;
  catalog: PreparedCatalog;
}

function menuScore(
  said: readonly Word[],
  { item, labels, turnedLabels }: PreparedItem,
  subject: readonly Word[]
): number {
  const isOpened = !isPlace(item) || hasConcept(said.slice(0, 1), ...OPENING);
  return (isOpened ? 1 : NO_VERB) * bestScore(said, [...labels, ...turnedLabels], subject);
}

const isNamed = (said: readonly Word[], { labels, turnedLabels }: PreparedItem) =>
  [...labels, ...turnedLabels].some((label) => saysExactly(said, label));

function menuCandidates(said: readonly Word[], menus: PreparedMenus): Candidate[] {
  return menus.items.flatMap((prepared) => {
    const score = menuScore(said, prepared, menus.subject);
    if (score < LEAST_SCORE) return [];
    return { ...menuCandidate(said, score, prepared, menus.app), isNamed: isNamed(said, prepared) };
  });
}

function withoutRepeats(ranked: readonly Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return ranked.filter(({ line }) => !seen.has(line) && Boolean(seen.add(line)));
}

export function search({ text, menus, catalog }: Searched): Candidate[] {
  const said = wordsOf(text);
  if (said.length === 0) return [];
  const trust = tellsNoCommand(text) ? NO_COMMAND : 1;
  const all = [
    ...(menus ? menuCandidates(said, menus) : []),
    ...placeCandidates(said, catalog),
    ...settingHints(said, catalog),
    ...shortcutCandidates(said, catalog),
  ]
    .map((candidate) => ({ ...candidate, score: trust * candidate.score }))
    .filter(({ score }) => score >= LEAST_SCORE);
  const isOpen = ({ blocked }: Candidate) => (blocked === undefined ? 0 : 1);
  const ranked = all.toSorted((a, b) => b.score - a.score || isOpen(a) - isOpen(b));
  return withoutRepeats(ranked).slice(0, MOST_HITS);
}

/** Whether no other command is nearly as good a match. */
function isClear([first, ...others]: readonly Candidate[]): boolean {
  const rival = others.find(({ effect, isHint }) => !isHint && effect !== first!.effect);
  if (!rival) return true;
  const isExact = first!.score >= EXACT && rival.score <= NOT_EXACT;
  return isExact || first!.score - rival.score >= CLEAR_LEAD;
}

/** Marks the first hit as one that may run, when it stands clear of the others. */
export function decide(candidates: readonly Candidate[]): CommandHit[] {
  return candidates.map((candidate, index) => {
    const {
      effect: _effect,
      handle: _handle,
      pid: _pid,
      isHint: _isHint,
      isNamed,
      ...hit
    } = candidate;
    const isSure = hit.score >= RUNS_ALONE && (hit.kind !== "menu" || isNamed === true);
    const mayRun = index === 0 && isSure && hit.reversible && !hit.blocked;
    return {
      ...hit,
      score: Math.round(hit.score * 100) / 100,
      runnable: mayRun && isClear(candidates),
    };
  });
}

/** The item under the title it has now. */
function renamed(prepared: PreparedItem, title: string): PreparedItem {
  const { item, names, labels, turnedLabels } = prepared;
  const turnedNames = names.flatMap((name) => titleAfter(name) ?? []);
  if (turnedNames.includes(title)) {
    return { ...prepared, names: turnedNames, labels: turnedLabels, turnedLabels: labels };
  }
  const label = labelOf(title, item.path.slice(1, -1));
  return { ...prepared, names: [title], labels: [label], turnedLabels: [] };
}

/** The candidate again, with what its item is called and whether it can run now. */
export function refreshed(
  text: string,
  candidate: Candidate,
  menus: PreparedMenus,
  now: ItemNow
): Candidate {
  const prepared = menus.items.find(({ item }) => item.handle === candidate.handle);
  if (!prepared) return candidate;
  const isSame = now.title === prepared.item.path.at(-1);
  const current = isSame ? prepared : renamed(prepared, now.title);
  const said = wordsOf(text);
  const trust = tellsNoCommand(text) ? NO_COMMAND : 1;
  const score = trust * menuScore(said, current, menus.subject);
  return {
    ...menuCandidate(said, score, current, menus.app, now),
    isNamed: isNamed(said, current),
  };
}
