/**
 * Read which teams the Apple IDs signed into Xcode belong to.
 *
 * Xcode lists its accounts under `DVTDeveloperAccountManagerAppleIDLists` and
 * caches each account's teams under `IDEProvisioningTeamByIdentifier`, keyed by
 * the account's identifier. Both Xcode.app and xcodebuild keep such a cache,
 * and either can be stale: Xcode.app's can stay keyed by a removed account's
 * identifier after the Apple ID is added again, while xcodebuild, which builds
 * the runner, has the current one. So both caches are read, and only the
 * entries of accounts the list still holds count.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { plistToJson } from "../plutil";

const execFileAsync = promisify(execFile);
const DEFAULTS_TIMEOUT_MS = 5_000;
const XCODE_DOMAIN = "com.apple.dt.Xcode";
const TEAM_CACHE_DOMAINS = [XCODE_DOMAIN, "com.apple.dt.xcodebuild"];
// Apple-internal environments list their accounts under other keys.
const PRODUCTION_ACCOUNTS = "IDE.Identifiers.Prod";

/** One key of a defaults domain, as JSON. `defaults` prints it as an old-style plist. */
async function readDefault(domain: string, key: string): Promise<unknown> {
  const { stdout } = await execFileAsync("defaults", ["read", domain, key], {
    timeout: DEFAULTS_TIMEOUT_MS,
  });
  return JSON.parse(await plistToJson(stdout, DEFAULTS_TIMEOUT_MS)) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listed(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function signedInAccounts(accountList: unknown): Set<string> {
  const accounts = isRecord(accountList) ? listed(accountList[PRODUCTION_ACCOUNTS]) : [];
  return new Set(
    accounts.flatMap((account) =>
      isRecord(account) && typeof account.identifier === "string" ? [account.identifier] : []
    )
  );
}

function cachedTeams(teamCache: unknown, accounts: Set<string>): string[] {
  if (!isRecord(teamCache)) return [];

  return Object.entries(teamCache)
    .filter(([account]) => accounts.has(account))
    .flatMap(([, teams]) => listed(teams))
    .flatMap((team) => (isRecord(team) && typeof team.teamID === "string" ? [team.teamID] : []));
}

async function readXcodeAccountTeamIds(): Promise<Set<string>> {
  const [accountList, ...teamCaches] = await Promise.all([
    readDefault(XCODE_DOMAIN, "DVTDeveloperAccountManagerAppleIDLists"),
    // A domain without a cache, such as xcodebuild's before its first provisioning, adds no team.
    ...TEAM_CACHE_DOMAINS.map((domain) =>
      readDefault(domain, "IDEProvisioningTeamByIdentifier").catch(() => undefined)
    ),
  ]);
  const accounts = signedInAccounts(accountList);

  return new Set(teamCaches.flatMap((teamCache) => cachedTeams(teamCache, accounts)));
}

type AccountReader = () => Promise<Set<string>>;
let accountReader: AccountReader = readXcodeAccountTeamIds;

/**
 * The ids of teams signed into Xcode. Read afresh on each call, unlike the
 * memoized keychain teams. A failure to read Xcode's account list means no team
 * is known.
 */
export async function xcodeAccountTeamIds(): Promise<Set<string>> {
  return accountReader().catch(() => new Set<string>());
}

/** Test-only: swap the account reader, so no unit test reads this Mac's Xcode settings. */
export function __setXcodeAccountReaderForTests(reader: AccountReader | null): void {
  accountReader = reader ?? readXcodeAccountTeamIds;
}
