import { setTimeout as sleep } from "node:timers/promises";
import { readMacosTree, type MacosNode } from "../describe/platforms/macos";
import { comparable, type LeanNode } from "../describe/platforms/macos-desktop-lean";
import { macosWindowTitle, openOnMac } from "../../utils/macos-desktop";
import type { Catalog } from "./commands/catalog";
import { chosenBeside } from "./choice";
import { chosenIn } from "./proof";
import { readNodes, stateOf, type ButtonTurn, type MacApp } from "./screen";

/** An open System Settings goes on showing its old page for a moment after it was asked for another. */

const SETTINGS = "com.apple.systempreferences";
const GENERAL = "com.apple.systempreferences.GeneralSettings";
const urlOf = (pane: string) => `x-apple.systempreferences:${pane}`;
const GENERAL_URL = urlOf(GENERAL);
const APPEARANCE_URL = urlOf("com.apple.Appearance-Settings.extension");
const PAGE_URL = /^x-apple\.systempreferences:([^?]+)(\?.+)?/i;
const POLL_MS = 20;
const TURN_MS = 3_000;
/** The page may have been there already, under a title that nothing here knows. */
const UNKNOWN_TURN_MS = 1_500;

export type SettingsPanes = Pick<Catalog["panes"][number], "id" | "names">[];

/** The window title that each address has led to. */
const titles = new Map<string, string>();

export function forgetSettingsPages(): void {
  titles.clear();
}

const paneOf = (url: string) => PAGE_URL.exec(url)?.[1]?.toLowerCase();
const isPart = (url: string) => PAGE_URL.exec(url)?.[2] !== undefined;

/** The title of the page that shows before the step opens another. A sheet over it hides the title. */
export async function settingsTitleBefore(url: string): Promise<string | undefined> {
  return paneOf(url) ? macosWindowTitle(SETTINGS).catch(() => undefined) : undefined;
}

function isTitleOf(title: string, isPane: (id: string) => boolean, panes: SettingsPanes): boolean {
  const isNamed = panes.some(
    ({ id, names }) =>
      isPane(id.toLowerCase()) && names.some((name) => comparable(name) === comparable(title))
  );
  return isNamed || [...titles].some(([url, known]) => known === title && isPane(paneOf(url)!));
}

/** Whether the title is known to be that of the page that the address leads to. */
function isAsked(url: string, title: string, panes: SettingsPanes): boolean {
  if (titles.get(url) === title) return true;
  return !isPart(url) && isTitleOf(title, (id) => id === paneOf(url), panes);
}

function isOfOtherPane(url: string, title: string, panes: SettingsPanes): boolean {
  const own = paneOf(url);
  return (
    !isTitleOf(title, (id) => id === own, panes) && isTitleOf(title, (id) => id !== own, panes)
  );
}

function allNodes(nodes: readonly MacosNode[]): MacosNode[] {
  return nodes.flatMap((node) => [node, ...allNodes(node.children)]);
}

const textOf = ({ d }: MacosNode) => d.label ?? d.value;

interface SettingsWindow {
  hasSheet: boolean;
  /** The pages of the sidebar that are in view, under the names they have there. */
  rows: SettingsPanes;
  /** The page of the selected row. That of General stays selected on the pages inside it. */
  selected?: string;
  /** The texts outside the sidebar. */
  texts: string[];
}

/** The identifier of a row is the address of its page, such as `com.apple.Battery-Settings.extension*…`. */
async function readWindow(app: MacApp): Promise<SettingsWindow> {
  const nodes = allNodes((await readMacosTree(app.api)).nodes);
  const window: SettingsWindow = { hasSheet: false, rows: [], texts: [] };
  const inRows = new Set<MacosNode>();
  for (const row of nodes.filter(({ d }) => d.role === "AXRow")) {
    for (const node of allNodes([row])) {
      inRows.add(node);
      const id = node.d.identifier?.split("*")[0]!.toLowerCase();
      const name = textOf(node);
      if (!id || !name) continue;
      window.rows.push({ id, names: [name] });
      if (row.d.selected) window.selected = id;
    }
  }
  window.hasSheet = nodes.some(({ d }) => d.role === "AXSheet");
  window.texts = nodes
    .filter((node) => node.d.role === "AXStaticText" && !inRows.has(node))
    .flatMap((node) => textOf(node) ?? []);
  return window;
}

const nameOfRow = (pane: string, { rows }: SettingsWindow) =>
  rows.find(({ id }) => id === pane.toLowerCase())?.names[0];

/** The name of General if that page shows. Its window has a title only once its heading is scrolled away. */
function generalIn(window: SettingsWindow, title?: string): string | undefined {
  const { hasSheet, selected, texts } = window;
  if (hasSheet || selected !== GENERAL.toLowerCase()) return undefined;
  const name = nameOfRow(GENERAL, window)!;
  return (title ? title === name : texts.includes(name)) ? name : undefined;
}

export interface SettingsTurn {
  url: string;
  /** System Settings did not run before, so it has no old page to show. */
  isStart: boolean;
  /** The title before the address was opened, unless nothing told it. */
  before?: string;
  /** Asked again at each look, since the index can still be reading them. */
  panes?: () => SettingsPanes;
}

interface Look {
  /** Undefined when nothing tells whose page it is. */
  page?: "asked" | "other";
  title?: string;
  window?: SettingsWindow;
}

/** An address can be an old name of a page, and then no title and no row tells that it is another. */
const isNamed = (url: string, panes: SettingsPanes) =>
  panes.some(({ id }) => id.toLowerCase() === paneOf(url));

/** Whose page a title is. */
function pageOf(turn: SettingsTurn, title: string, panes: SettingsPanes, old?: string) {
  if (isAsked(turn.url, title, panes)) return "asked";
  if (old !== undefined && title !== old) return "asked";
  const isOther = isNamed(turn.url, panes) && isOfOtherPane(turn.url, title, panes);
  return isOther ? "other" : undefined;
}

async function lookAt(app: MacApp, turn: SettingsTurn, old?: string): Promise<Look> {
  const panes = turn.panes?.() ?? [];
  const shown = (await stateOf(app)).title || undefined;
  const page = shown && pageOf(turn, shown, panes, old);
  if (page) return { page, title: shown };
  const window = await readWindow(app);
  const general = generalIn(window, shown);
  if (general) titles.set(GENERAL_URL, general);
  const title = shown ?? general;
  if (!title) return { window };
  const named = [...panes, ...window.rows];
  // A start opens on the page of the address, or on General when there is none.
  const isGeneral = title === nameOfRow(GENERAL, window);
  if (turn.isStart && window.rows.length > 0 && !isGeneral) return { page: "asked", title, window };
  return { page: pageOf(turn, title, named, shown && old), title, window };
}

async function waitForPage(app: MacApp, turn: SettingsTurn, signal?: AbortSignal): Promise<Look> {
  const startedAt = Date.now();
  let old = turn.before;
  let look: Look;
  do {
    signal?.throwIfAborted();
    look = await lookAt(app, turn, old);
    if (look.page === "asked") return look;
    old ??= look.title;
    await sleep(POLL_MS);
  } while (Date.now() - startedAt < (look.page === "other" ? TURN_MS : UNKNOWN_TURN_MS));
  return look;
}

const knownPageFor = (url: string) =>
  paneOf(url) === paneOf(GENERAL_URL) ? APPEARANCE_URL : GENERAL_URL;

/** Goes to a page that can be told from the others, and from there to the address again. */
async function comeFromKnownPage(
  app: MacApp,
  turn: SettingsTurn,
  signal?: AbortSignal
): Promise<Look> {
  const known = knownPageFor(turn.url);
  await openOnMac({ url: known });
  const there = await waitForPage(app, { ...turn, url: known, isStart: false }, signal);
  if (there.page !== "asked") return there;
  await openOnMac({ url: turn.url });
  return waitForPage(app, { ...turn, isStart: false, before: there.title }, signal);
}

/**
 * Waits until System Settings shows the page of the address, so that no step acts on the one
 * before. Throws when that one stays. It does so behind a sheet, which also hides its title.
 */
export async function letSettingsTurn(
  app: MacApp,
  turn: SettingsTurn,
  signal?: AbortSignal
): Promise<void> {
  if (!paneOf(turn.url)) return;
  let look = await waitForPage(app, turn, signal);
  const { page, title, window } = look;
  const isAtKnown = title !== undefined && title === titles.get(knownPageFor(turn.url));
  if (!page && !isAtKnown && window && window.rows.length > 0 && !window.hasSheet) {
    look = await comeFromKnownPage(app, turn, signal);
  }
  if (look.page === "asked") {
    titles.set(turn.url, look.title!);
    return;
  }
  if (!look.title) {
    throw new Error(`${app.name} does not tell which page it shows: a sheet may be open`);
  }
  throw new Error(`${app.name} still shows "${look.title}", so the page did not open`);
}

/** The buttons for the page before and after, by their identifiers. */
const HISTORY = /^go (?:back|forward)$/;
/** How long the old page can stay after the click on a button that opens another. */
const BUTTON_TURN_MS = 700;

const titleIn = (nodes: readonly LeanNode[]) =>
  nodes.find(({ role }) => role === "window")?.label || undefined;

async function goThroughHistory(app: MacApp, before: string | undefined): Promise<void> {
  const deadline = Date.now() + UNKNOWN_TURN_MS;
  while (Date.now() < deadline) {
    const title = (await stateOf(app)).title || undefined;
    if (title && title !== before) return;
    if (!title && before && generalIn(await readWindow(app))) return;
    await sleep(POLL_MS);
  }
  throw new Error(`${app.name} still shows ${before ? `"${before}"` : "the same page"}`);
}

/** Dark and Green choose one of several, and open no page. */
const isChosenNow = async (app: MacApp, choice: LeanNode) =>
  chosenIn(await readNodes(app), choice) === choice.label;

/**
 * Waits for the page that a click in System Settings opens. A row of the sidebar and the buttons
 * for the history always open one. Of another button only the next step finds out.
 */
export async function letClickTurnSettings(
  app: MacApp,
  { node, nodes }: { node: LeanNode; nodes: readonly LeanNode[] },
  signal?: AbortSignal
): Promise<void> {
  if (app.api.bundleId !== SETTINGS) return;
  const before = titleIn(nodes);
  if (HISTORY.test(node.identifier ?? "")) return goThroughHistory(app, before);
  if (node.role === "button") {
    const chosen = chosenBeside(node, nodes);
    if (chosen === node.label && node.flags.includes("selected")) return;
    const choice = chosen !== undefined && chosen !== node.label ? node : undefined;
    app.turning = { title: before, until: Date.now() + BUTTON_TURN_MS, choice };
    return;
  }
  if (node.role !== "row") return;
  const row = (await readWindow(app)).rows.find(({ names }) => names[0] === node.label);
  if (row) await letSettingsTurn(app, { url: urlOf(row.id), isStart: false, before }, signal);
}

/**
 * Waits until the last button has opened its page or a sheet, which hides the title, shows as the
 * chosen one of its row, or did neither.
 */
export async function letButtonTurnSettings(app: MacApp, signal?: AbortSignal): Promise<void> {
  const { title, until, choice }: ButtonTurn = app.turning ?? { until: 0 };
  app.turning = undefined;
  while (Date.now() < until && ((await stateOf(app)).title || undefined) === title) {
    signal?.throwIfAborted();
    if (choice && (await isChosenNow(app, choice))) return;
    await sleep(POLL_MS);
  }
}
