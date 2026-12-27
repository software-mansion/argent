import { readFileSync } from "node:fs";
import path from "node:path";
import { argentHomeDir, writeFileAtomicSync } from "@argent/configuration-core";
import type { AgendaList } from "../../utils/macos-agenda";

/**
 * The calendars and lists that the user has allowed new entries in, although others may see them.
 * The user can delete the file, or a line of it, to be asked again.
 */

type Allowed = Pick<AgendaList, "id" | "title" | "account">;

const fileOf = () => path.join(argentHomeDir(), "mac-run-calendars.json");

const isAllowed = (value: unknown): value is Allowed =>
  typeof value === "object" &&
  value !== null &&
  ["id", "title", "account"].every((key) => typeof Reflect.get(value, key) === "string");

function readAllowed(): Allowed[] {
  try {
    const { allowed } = JSON.parse(readFileSync(fileOf(), "utf8")) as { allowed?: unknown };
    return Array.isArray(allowed) ? allowed.filter(isAllowed) : [];
  } catch {
    return [];
  }
}

function writeAllowed(allowed: readonly Allowed[]): void {
  writeFileAtomicSync(fileOf(), `${JSON.stringify({ allowed }, null, 2)}\n`, 0o600);
}

/** A calendar with another name or account than at the yes counts as another one. */
export function mayAddTo(list: AgendaList): boolean {
  if (list.isLocal) return true;
  return readAllowed().some(
    ({ id, title, account }) => id === list.id && title === list.title && account === list.account
  );
}

export function allowAddingTo({ id, title, account }: AgendaList): void {
  const others = readAllowed().filter((allowed) => allowed.id !== id);
  writeAllowed([...others, { id, title, account }]);
}

/** Returns the names that the user is asked about again from now on. */
export function askAgainFor(name: string): string[] {
  const allowed = readAllowed();
  const isMeant = ({ title }: Allowed) => title.toLowerCase() === name.toLowerCase();
  const meant = allowed.filter(isMeant);
  if (meant.length > 0) writeAllowed(allowed.filter((list) => !isMeant(list)));
  return meant.map(({ title }) => title);
}
