import { afterEach, describe, expect, it } from "vitest";
import {
  __setXcodeAccountReaderForTests,
  parseXcodeAccountTeamIds,
  xcodeAccountTeamIds,
} from "../src/utils/ios-device/xcode-accounts";

// `defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier` with two
// Apple IDs signed in, the second a member of two teams.
const DEFAULTS_OUTPUT = `{
    "0C1D2E3F-4A5B-6C7D-8E9F-0A1B2C3D4E5F" =     (
                {
            isFreeProvisioningTeam = 1;
            teamID = PERSONAL01;
            teamName = "Jan Kowalski \\\\U0141 (Personal Team)";
            teamType = "Personal Team";
        }
    );
    "9F8E7D6C-5B4A-3F2E-1D0C-BA9876543210" =     (
                {
            isFreeProvisioningTeam = 0;
            teamID = COMPANY001;
            teamName = "Example Corp";
            teamType = Company;
        },
                {
            isFreeProvisioningTeam = 0;
            teamID = COMPANY002;
            teamName = "Example Corp QA";
            teamType = Company;
        }
    );
}
`;

afterEach(() => __setXcodeAccountReaderForTests(null));

describe("parseXcodeAccountTeamIds", () => {
  it("reads every team of every signed-in Apple ID", () => {
    expect([...parseXcodeAccountTeamIds(DEFAULTS_OUTPUT)]).toEqual([
      "PERSONAL01",
      "COMPANY001",
      "COMPANY002",
    ]);
  });
});

describe("xcodeAccountTeamIds", () => {
  it("reads no team when the account read fails", async () => {
    __setXcodeAccountReaderForTests(async () => {
      throw new Error("The domain/default pair does not exist");
    });

    expect(await xcodeAccountTeamIds()).toEqual(new Set());
  });
});
