import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * Read which teams the Apple IDs signed into Xcode belong to. The runner builds
 * with automatic signing, which can provision it only under such a team.
 */

const execFileAsync = promisify(execFile);
const DEFAULTS_TIMEOUT_MS = 5_000;

/** Team ids in `defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier` output. */
export function parseXcodeAccountTeamIds(output: string): Set<string> {
  return new Set([...output.matchAll(/\bteamID = ([A-Z0-9]{10});/g)].map((match) => match[1]!));
}

async function readXcodeAccountTeamIds(): Promise<Set<string>> {
  const { stdout } = await execFileAsync(
    "defaults",
    ["read", "com.apple.dt.Xcode", "IDEProvisioningTeamByIdentifier"],
    { timeout: DEFAULTS_TIMEOUT_MS }
  );
  return parseXcodeAccountTeamIds(stdout);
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
