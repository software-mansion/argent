import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { xcodeAccountTeamIds } from "../src/utils/ios-device/xcode-accounts";

const XCODE = "com.apple.dt.Xcode";
const XCODEBUILD = "com.apple.dt.xcodebuild";
const ACCOUNT_LIST = "DVTDeveloperAccountManagerAppleIDLists";
const TEAM_CACHE = "IDEProvisioningTeamByIdentifier";

const PERSONAL = "0C1D2E3F-4A5B-6C7D-8E9F-0A1B2C3D4E5F";
const COMPANY = "9F8E7D6C-5B4A-3F2E-1D0C-BA9876543210";
// The identifier the personal Apple ID had before it was removed and added again.
const STALE_PERSONAL = "188FEBFF-8B6E-41AF-AE79-250469BC2CF0";

function accountList(...identifiers: string[]) {
  return {
    "IDE.Identifiers.Prod": identifiers.map((identifier) => ({
      identifier,
      username: "dev@example.com",
    })),
  };
}

function team(teamID: string, teamName: string) {
  return { isFreeProvisioningTeam: "0", teamID, teamName, teamType: "Company" };
}

// The company Apple ID is a member of two teams.
const TEAMS = {
  [PERSONAL]: [team("PERSONAL01", "Jan Kowalski (Personal Team)")],
  [COMPANY]: [team("COMPANY001", "Example Corp"), team("0COMPANY02", "Example Corp QA")],
};

/** A value as `defaults read` prints it: an old-style plist, which only plutil turns into JSON. */
function oldStylePlist(value: unknown, indent = ""): string {
  const inner = `${indent}    `;
  const quote = (text: string) =>
    /^[A-Za-z0-9_]+$/.test(text) ? text : `"${text.replace(/["\\]/g, "\\$&")}"`;

  if (Array.isArray(value)) {
    return `(\n${value.map((item) => inner + oldStylePlist(item, inner)).join(",\n")}\n${indent})`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).map(
      ([key, item]) => `${inner}${quote(key)} = ${oldStylePlist(item, inner)};`
    );
    return `{\n${entries.join("\n")}\n${indent}}`;
  }
  return quote(String(value));
}

// What `defaults read` prints for each "<domain> <key>", and the JSON plutil
// converts each such printout to.
const prefs = new Map<string, string>();
const plutilJson = new Map<string, string>();
const defaultsOptions: unknown[] = [];

function setDefault(domain: string, key: string, value: unknown): void {
  const printed = oldStylePlist(value);
  prefs.set(`${domain} ${key}`, printed);
  plutilJson.set(printed, JSON.stringify(value));
}

function runCommand(cmd: string, args: readonly string[], opts: unknown) {
  let input = "";
  const stdin = Object.assign(new EventEmitter(), {
    end: (data: string) => {
      input = data;
    },
  });
  const result = Promise.resolve().then(() => {
    if (cmd === "plutil") {
      const json = plutilJson.get(input);
      if (args.join(" ") !== "-convert json -o - -- -" || json === undefined) {
        throw new Error("plutil: <stdin>: Property List error");
      }
      return { stdout: json, stderr: "" };
    }

    const [verb, domain, key] = args;
    const printed =
      cmd === "defaults" && verb === "read" ? prefs.get(`${domain} ${key}`) : undefined;
    if (cmd === "defaults") defaultsOptions.push(opts);
    if (printed === undefined) {
      throw new Error(`The domain/default pair of (${domain}, ${key}) does not exist`);
    }
    return { stdout: printed, stderr: "" };
  });
  return Object.assign(result, { child: { stdin } });
}

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const { promisify } = await vi.importActual<typeof import("node:util")>("node:util");
  return {
    ...actual,
    execFile: Object.assign(() => undefined, {
      [promisify.custom]: runCommand,
    }),
  };
});

afterEach(() => {
  prefs.clear();
  plutilJson.clear();
  defaultsOptions.length = 0;
});

describe("xcodeAccountTeamIds", () => {
  it("reads every team of every signed-in Apple ID, each read bounded", async () => {
    setDefault(XCODE, ACCOUNT_LIST, accountList(PERSONAL, COMPANY));
    setDefault(XCODE, TEAM_CACHE, TEAMS);

    expect(await xcodeAccountTeamIds()).toEqual(
      new Set(["PERSONAL01", "COMPANY001", "0COMPANY02"])
    );
    expect(defaultsOptions).not.toHaveLength(0);
    for (const opts of defaultsOptions) {
      expect(opts).toMatchObject({ timeout: expect.any(Number) });
    }
  });

  it("skips the cached teams of an Apple ID that is no longer signed in", async () => {
    setDefault(XCODE, ACCOUNT_LIST, accountList(PERSONAL));
    setDefault(XCODE, TEAM_CACHE, TEAMS);
    setDefault(XCODEBUILD, TEAM_CACHE, TEAMS);

    expect(await xcodeAccountTeamIds()).toEqual(new Set(["PERSONAL01"]));
  });

  it("reads a team from xcodebuild's cache when Xcode.app's is keyed by the account's old identifier", async () => {
    setDefault(XCODE, ACCOUNT_LIST, accountList(PERSONAL));
    setDefault(XCODE, TEAM_CACHE, { [STALE_PERSONAL]: TEAMS[PERSONAL] });
    setDefault(XCODEBUILD, TEAM_CACHE, { [PERSONAL]: TEAMS[PERSONAL] });

    expect(await xcodeAccountTeamIds()).toEqual(new Set(["PERSONAL01"]));
  });

  it("reads the teams of the one domain that has a cache", async () => {
    setDefault(XCODE, ACCOUNT_LIST, accountList(PERSONAL, COMPANY));
    setDefault(XCODEBUILD, TEAM_CACHE, TEAMS);

    expect(await xcodeAccountTeamIds()).toEqual(
      new Set(["PERSONAL01", "COMPANY001", "0COMPANY02"])
    );
  });

  it("counts only production accounts", async () => {
    setDefault(XCODE, ACCOUNT_LIST, {
      ...accountList(PERSONAL),
      "IDE.Identifiers.UAT": [{ identifier: COMPANY }],
    });
    setDefault(XCODE, TEAM_CACHE, TEAMS);

    expect(await xcodeAccountTeamIds()).toEqual(new Set(["PERSONAL01"]));
  });

  it("reads no team once no Apple ID is signed in", async () => {
    setDefault(XCODE, ACCOUNT_LIST, accountList());
    setDefault(XCODE, TEAM_CACHE, TEAMS);
    setDefault(XCODEBUILD, TEAM_CACHE, TEAMS);

    expect(await xcodeAccountTeamIds()).toEqual(new Set());
  });

  it("reads no team when Xcode has never stored an account", async () => {
    setDefault(XCODE, TEAM_CACHE, TEAMS);
    setDefault(XCODEBUILD, TEAM_CACHE, TEAMS);

    expect(await xcodeAccountTeamIds()).toEqual(new Set());
  });
});
