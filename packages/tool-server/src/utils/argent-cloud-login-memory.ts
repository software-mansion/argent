import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { argentHomeDir } from "@argent/configuration-core";

/**
 * When `list-devices` last listed Argent Cloud simulators, in one file for
 * each client session (`ARGENT_CLOUD_SESSION`), so tool-servers of different
 * sessions never overwrite each other's record. Every
 * Apple silicon Mac has the bundled client, so "not logged in" alone says
 * nothing about the user: on a Mac with Xcode, `list-devices` reports a lost
 * login only to someone who used that session here within this window.
 *
 * The file is read on every call, not once per process: another tool-server
 * (another project or editor) may record a login.
 */
const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
/** The file is written at most this often. */
const WRITE_EVERY_MS = 24 * 60 * 60 * 1000;

function memoryFile(env: NodeJS.ProcessEnv): string {
  // As the client reads it. A name the client accepts is safe in a file name;
  // any other is encoded, and the client refuses it anyway.
  const session = env.ARGENT_CLOUD_SESSION || env.SIM_REMOTE_SESSION;
  const name = session
    ? `argent-cloud-login-${encodeURIComponent(session)}.json`
    : "argent-cloud-login.json";
  return path.join(argentHomeDir(), name);
}

/**
 * When the session was last seen logged in, or 0. A time after `now` (a clock
 * that was wrong once, a home folder synced from another machine) counts as
 * never, so the next listing replaces it.
 */
async function lastSeen(env: NodeJS.ProcessEnv, now: number): Promise<number> {
  try {
    const parsed = JSON.parse(await readFile(memoryFile(env), "utf8")) as {
      lastLoggedInAt?: unknown;
    };
    const at = typeof parsed.lastLoggedInAt === "number" ? parsed.lastLoggedInAt : 0;
    return at > now ? 0 : at;
  } catch {
    return 0;
  }
}

/** Records that the client listed simulators, so it was logged in. Never throws. */
export async function rememberArgentCloudLogin(
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (now - (await lastSeen(env, now)) < WRITE_EVERY_MS) return;
  try {
    await mkdir(path.dirname(memoryFile(env)), { recursive: true });
    await writeFile(memoryFile(env), JSON.stringify({ lastLoggedInAt: now }) + "\n");
  } catch {
    // Only the note depends on it.
  }
}

/** Whether the client's session listed simulators on this machine within the last 30 days. */
export async function usedArgentCloudRecently(
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const at = await lastSeen(env, now);
  return at > 0 && now - at < REMEMBER_MS;
}
