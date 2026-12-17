import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Read which teams the Apple IDs signed into Xcode belong to. The runner builds
 * with automatic signing, which can provision it only under such a team.
 *
 * Xcode caches its accounts' teams under `IDEProvisioningTeamByIdentifier`, and
 * the cache outlives signing out of the last account, so it counts only while
 * `DVTDeveloperAccountManagerAppleIDLists` lists an account.
 */

const execFileAsync = promisify(execFile);
const DEFAULTS_TIMEOUT_MS = 5_000;

async function readXcodeDefault(key: string): Promise<string> {
  const { stdout } = await execFileAsync("defaults", ["read", "com.apple.dt.Xcode", key], {
    timeout: DEFAULTS_TIMEOUT_MS,
  });
  return stdout;
}

async function readXcodeAccountTeamIds(): Promise<Set<string>> {
  const [accounts, teams] = await Promise.all([
    readXcodeDefault("DVTDeveloperAccountManagerAppleIDLists"),
    readXcodeDefault("IDEProvisioningTeamByIdentifier"),
  ]);

  if (!/"IDE\.Identifiers\.Prod" =\s*\(\s*[^\s)]/.test(accounts)) {
    return new Set();
  }

  return new Set([...teams.matchAll(/\bteamID = ([A-Z0-9]{10});/g)].map((match) => match[1]!));
}

type AccountReader = () => Promise<Set<string>>;
let accountReader: AccountReader = readXcodeAccountTeamIds;

/**
 * The ids of teams signed into Xcode. Read afresh each time, so a sign-in takes
 * effect on the next build. A failure to read them means no team is known.
 */
export async function xcodeAccountTeamIds(): Promise<Set<string>> {
  return accountReader().catch(() => new Set<string>());
}

/** Test-only: swap the account reader, so no unit test reads this Mac's Xcode settings. */
export function __setXcodeAccountReaderForTests(reader: AccountReader | null): void {
  accountReader = reader ?? readXcodeAccountTeamIds;
}
