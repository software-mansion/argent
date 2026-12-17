import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Read which teams the Apple IDs signed into Xcode belong to. The runner builds
 * with automatic signing, which can provision it only under such a team.
 *
 * Xcode caches each account's teams under `IDEProvisioningTeamByIdentifier`,
 * keyed by the account's identifier, and an entry can outlive its account, so
 * only the entries of accounts `DVTDeveloperAccountManagerAppleIDLists` still
 * lists count.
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
  const [accountList, teamCache] = await Promise.all([
    readXcodeDefault("DVTDeveloperAccountManagerAppleIDLists"),
    readXcodeDefault("IDEProvisioningTeamByIdentifier"),
  ]);
  const accounts = new Set(
    [...accountList.matchAll(/^\s*identifier = "?([^";]+)"?;$/gm)].map((match) => match[1]!)
  );
  const teams = new Set<string>();
  let account: string | undefined;

  for (const line of teamCache.split("\n")) {
    // `defaults read` indents the cache's keys, the account identifiers, by four spaces.
    account = /^ {4}"?([^"\s][^"]*?)"? = /.exec(line)?.[1] ?? account;
    const team = /^\s*teamID = ([A-Z0-9]{10});$/.exec(line)?.[1];

    if (team && account && accounts.has(account)) {
      teams.add(team);
    }
  }

  return teams;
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
