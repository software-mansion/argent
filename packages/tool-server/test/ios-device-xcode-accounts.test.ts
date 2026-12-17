import { afterEach, describe, expect, it, vi } from "vitest";
import { xcodeAccountTeamIds } from "../src/utils/ios-device/xcode-accounts";

// `defaults read com.apple.dt.Xcode <key>` output, as macOS prints it.
const PERSONAL = "0C1D2E3F-4A5B-6C7D-8E9F-0A1B2C3D4E5F";
const COMPANY = "9F8E7D6C-5B4A-3F2E-1D0C-BA9876543210";

function accountList(...identifiers: string[]): string {
  const entries = identifiers.map(
    (id) => `                {
            identifier = "${id}";
            username = "dev@example.com";
        }`
  );
  return `{
    "IDE.Identifiers.Prod" =     (
${entries.join(",\n")}${entries.length > 0 ? "\n" : ""}    );
}
`;
}

// The company Apple ID is a member of two teams.
const TEAM_CACHE = `{
    "${PERSONAL}" =     (
                {
            isFreeProvisioningTeam = 1;
            teamID = PERSONAL01;
            teamName = "Jan Kowalski \\\\U0141 (Personal Team)";
            teamType = "Personal Team";
        }
    );
    "${COMPANY}" =     (
                {
            isFreeProvisioningTeam = 0;
            teamID = COMPANY001;
            teamName = "Example Corp";
            teamType = Company;
        },
                {
            isFreeProvisioningTeam = 0;
            teamID = 0COMPANY02;
            teamName = "Example Corp QA";
            teamType = Company;
        }
    );
}
`;

const xcodeDefaults = new Map<string, string>();
const calls: unknown[][] = [];

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: readonly string[],
      opts: unknown,
      cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void
    ) => {
      calls.push([cmd, args, opts]);
      const [verb, domain, key] = args;
      const stdout =
        cmd === "defaults" && verb === "read" && domain === "com.apple.dt.Xcode"
          ? xcodeDefaults.get(key!)
          : undefined;
      if (stdout === undefined) {
        cb(new Error(`The domain/default pair of (${domain}, ${key}) does not exist`));
      } else {
        cb(null, { stdout, stderr: "" });
      }
    },
  };
});

afterEach(() => {
  xcodeDefaults.clear();
  calls.length = 0;
});

describe("xcodeAccountTeamIds", () => {
  it("reads every team of every signed-in Apple ID, each read bounded", async () => {
    xcodeDefaults.set("DVTDeveloperAccountManagerAppleIDLists", accountList(PERSONAL, COMPANY));
    xcodeDefaults.set("IDEProvisioningTeamByIdentifier", TEAM_CACHE);

    expect([...(await xcodeAccountTeamIds())]).toEqual(["PERSONAL01", "COMPANY001", "0COMPANY02"]);
    expect(calls).toEqual([
      [
        "defaults",
        ["read", "com.apple.dt.Xcode", "DVTDeveloperAccountManagerAppleIDLists"],
        { timeout: 5_000 },
      ],
      [
        "defaults",
        ["read", "com.apple.dt.Xcode", "IDEProvisioningTeamByIdentifier"],
        { timeout: 5_000 },
      ],
    ]);
  });

  it("skips the cached teams of an Apple ID that is no longer signed in", async () => {
    xcodeDefaults.set("DVTDeveloperAccountManagerAppleIDLists", accountList(PERSONAL));
    xcodeDefaults.set("IDEProvisioningTeamByIdentifier", TEAM_CACHE);

    expect([...(await xcodeAccountTeamIds())]).toEqual(["PERSONAL01"]);
  });

  it("reads no team once no Apple ID is signed in", async () => {
    xcodeDefaults.set("DVTDeveloperAccountManagerAppleIDLists", accountList());
    xcodeDefaults.set("IDEProvisioningTeamByIdentifier", TEAM_CACHE);

    expect(await xcodeAccountTeamIds()).toEqual(new Set());
  });

  it("reads no team when Xcode has never stored an account", async () => {
    xcodeDefaults.set("IDEProvisioningTeamByIdentifier", TEAM_CACHE);

    expect(await xcodeAccountTeamIds()).toEqual(new Set());
  });
});
