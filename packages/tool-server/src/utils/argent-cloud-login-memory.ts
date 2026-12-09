import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { argentHomeDir } from "@argent/configuration-core";

/**
 * When `list-devices` last listed Argent Cloud simulators. Every Apple silicon
 * Mac has the bundled client, so "not logged in" alone says nothing about the
 * user: on a Mac with Xcode, `list-devices` reports a lost login only to
 * someone who used Argent Cloud here within this window.
 */
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
/** The file is written at most this often. */
const WRITE_EVERY_MS = 24 * 60 * 60 * 1000;

let lastLoggedInAt: number | undefined;

function memoryFile(): string {
  return path.join(argentHomeDir(), "argent-cloud-login.json");
}

async function load(): Promise<number> {
  if (lastLoggedInAt !== undefined) return lastLoggedInAt;
  try {
    const parsed = JSON.parse(await readFile(memoryFile(), "utf8")) as { lastLoggedInAt?: unknown };
    lastLoggedInAt = typeof parsed.lastLoggedInAt === "number" ? parsed.lastLoggedInAt : 0;
  } catch {
    lastLoggedInAt = 0;
  }
  return lastLoggedInAt;
}

/** Records that the client listed simulators, so it was logged in. Never throws. */
export async function rememberArgentCloudLogin(now: number = Date.now()): Promise<void> {
  if (now - (await load()) < WRITE_EVERY_MS) return;
  lastLoggedInAt = now;
  try {
    await mkdir(path.dirname(memoryFile()), { recursive: true });
    await writeFile(memoryFile(), JSON.stringify({ lastLoggedInAt: now }) + "\n");
  } catch {
    // Only the note depends on it.
  }
}

/** Whether the client listed simulators on this machine within the last 30 days. */
export async function usedArgentCloudRecently(now: number = Date.now()): Promise<boolean> {
  return now - (await load()) < REMEMBER_MS;
}
