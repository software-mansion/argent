import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import {
  resolveRunnerSigningConfig,
  resolveSigningHint,
} from "../src/utils/ios-device/runner-signing";
import { __setProfileReaderForTests } from "../src/utils/ios-device/provisioning-profiles";
import { __setXcodeAccountReaderForTests } from "../src/utils/ios-device/xcode-accounts";
import {
  __setCertificateListerForTests,
  consumePendingSigningDetectionNote,
} from "../src/utils/ios-device/team-detect";
import { TEAM_A_PEM, TEAM_B_PEM, TIE_A_PEM } from "./fixtures/signing-certs";

describe("resolveRunnerSigningConfig", () => {
  // The keychain seam: every case pins the lister, so no test ever shells out
  // to the developer's real `security` keychain.
  beforeEach(() => __setCertificateListerForTests(async () => ""));
  afterEach(() => {
    delete process.env.ARGENT_IOS_TEAM_ID;
    __setCertificateListerForTests(null);
    __setXcodeAccountReaderForTests(null);
  });

  it("derives the whole config from ARGENT_IOS_TEAM_ID without touching the keychain", async () => {
    process.env.ARGENT_IOS_TEAM_ID = " FGHIJ67890 ";
    const lister = vi.fn(async () => "");
    __setCertificateListerForTests(lister);

    await expect(resolveRunnerSigningConfig()).resolves.toEqual({
      teamId: "FGHIJ67890",
      appBundleId: "com.argent.runner.tfghij67890",
      testBundleId: "com.argent.runner.tfghij67890.uitests",
    });
    expect(lister).not.toHaveBeenCalled();
  });

  it("falls back to the detected team when the env var is unset", async () => {
    __setCertificateListerForTests(async (cn) => (cn === "Apple Development" ? TEAM_B_PEM : ""));
    const accounts = vi.fn(async () => new Set<string>());
    __setXcodeAccountReaderForTests(accounts);

    await expect(resolveRunnerSigningConfig()).resolves.toEqual({
      teamId: "FGHIJ67890",
      appBundleId: "com.argent.runner.tfghij67890",
      testBundleId: "com.argent.runner.tfghij67890.uitests",
    });
    expect(accounts).not.toHaveBeenCalled();
  });

  it("answers an empty keychain with the sign-into-Xcode error, never naming the env var", async () => {
    const caught: unknown = await resolveRunnerSigningConfig().then(
      () => null,
      (error: unknown) => error
    );

    expect((caught as Error).message).toBe(
      "No Apple Development signing certificate was found in this Mac's keychain, " +
        "so the on-device runner cannot be signed. Open Xcode > Settings > Accounts " +
        "and sign in with your Apple ID; then, still in that pane, choose Manage " +
        "Certificates and click + > Apple Development. Retry once the certificate " +
        "exists; argent detects the team automatically."
    );
    // The pre-detection message told users to set ARGENT_IOS_TEAM_ID; with no
    // certificate a team id alone could not sign anything, so it must be gone.
    expect((caught as Error).message).not.toContain("ARGENT_IOS_TEAM_ID");
    const signal = getFailureSignal(caught);
    expect(signal?.error_code).toBe(FAILURE_CODES.IOS_DEVICE_RUNNER_NOT_READY);
    expect(signal?.failure_stage).toBe("ios_device_signing_team");
    expect(signal?.error_kind).toBe("validation");
  });
});

describe("resolveSigningHint", () => {
  it("answers the fresh-team failure with the registration hint, not the sign-in one", () => {
    const hint = resolveSigningHint(
      "error: Your team has no devices from which to generate a provisioning profile."
    );
    expect(hint).toContain("no registered devices");
    expect(hint).not.toContain("Xcode > Settings > Accounts");
  });

  it("maps the explicit registration failure to the personal-team cap", () => {
    expect(
      resolveSigningHint("error: Failed Registering Bundle Identifier (in target 'ArgentRunner')")
    ).toContain("Personal Team");
  });

  it("gives the registration hint when 'is not available' carries registration context", () => {
    const output =
      'The app identifier "com.argent.runner.tabcde12345" cannot be registered to your ' +
      "development team because it is not available.";
    expect(resolveSigningHint(output)).toContain("Personal Team");
  });

  it("does not blame registration for unrelated 'is not available' failures", () => {
    const output =
      "xcodebuild: error: iPhone 15 with iOS 18.0 is not available for this run destination.";
    expect(resolveSigningHint(output)).toBeNull();
  });

  it("maps provisioning failures to the Xcode sign-in hint", () => {
    expect(
      resolveSigningHint('No profiles for "com.argent.runner.tabcde12345" were found')
    ).toContain("Xcode > Settings > Accounts");
  });

  it("ignores the Provisioning Profile lines every signed build log prints", () => {
    expect(
      resolveSigningHint(
        '    Provisioning Profile: "iOS Team Provisioning Profile: com.argent.runner"\n' +
          "CodeSign /path/ArgentRunner.app\nCommand failed for another reason"
      )
    ).toBeNull();
  });

  it("says what the user must do when the profile does not list the phone", () => {
    expect(
      resolveSigningHint(
        'ArgentRunner.xcodeproj: error: Provisioning profile "iOS Team Provisioning Profile: *" ' +
          'doesn\'t include the currently selected device "iPhone" (identifier ' +
          "00008120-000000000000001E). (in target 'ArgentRunner' from project 'ArgentRunner')"
      )
    ).toContain("Apple ID that can register devices for this team");
  });

  it("maps a real provisioning error line to the sign-in hint", () => {
    expect(
      resolveSigningHint('error: Provisioning profile "X" doesn\'t include signing certificate')
    ).toContain("Xcode > Settings > Accounts");
    expect(resolveSigningHint("error: App requires a provisioning profile.")).toContain(
      "Xcode > Settings > Accounts"
    );
  });

  it("maps errSecInternalComponent to the exact partition-list fix, case-insensitively", () => {
    const hint = resolveSigningHint(
      "/usr/bin/codesign --force --sign 4E815... ArgentRunner.app\n" +
        "errSecInternalComponent\nCommand CodeSign failed with a nonzero exit code"
    );
    expect(hint).toBe(
      "The signing key's access control needs stamping. Run: " +
        "security set-key-partition-list -S apple-tool:,apple:,codesign: " +
        "-s ~/Library/Keychains/login.keychain-db (it asks for your login password), " +
        "then retry."
    );
    expect(resolveSigningHint("ERRSECINTERNALCOMPONENT")).toBe(hint);
  });

  it("keeps the partition-list hint when the log also mentions a provisioning profile", () => {
    // A build log lists the embedded provisioning profile during codesign;
    // that mention must not divert an errSecInternalComponent failure to the
    // sign-into-Xcode arm, which cannot fix a locked keychain key.
    const hint = resolveSigningHint(
      "Entitlements from provisioning profile argent-runner.mobileprovision\n" +
        "errSecInternalComponent"
    );
    expect(hint).toContain("set-key-partition-list");
    expect(hint).not.toContain("Xcode > Settings > Accounts");
  });

  // The detection note rides completed calls only, so a failed build never gets it.
  it.each([
    [
      "no-devices",
      "error: Your team has no devices from which to generate a provisioning profile.",
    ],
    ["bundle id", "error: Failed Registering Bundle Identifier (in target 'ArgentRunner')"],
    ["provisioning", 'No profiles for "com.argent.runner.tabcde12345" were found'],
  ])("names the team override on a %s failure", (_name, output) => {
    expect(resolveSigningHint(output)).toContain(
      "argent server stop && ARGENT_IOS_TEAM_ID=<team-id> argent server start --detach"
    );
  });

  it("leaves the team override out of a keychain failure another team would not fix", () => {
    expect(resolveSigningHint("errSecInternalComponent")).not.toContain("ARGENT_IOS_TEAM_ID");
  });
});

describe("resolveRunnerSigningConfig with several teams and a phone", () => {
  const UDID = "00008120-001668913A05A01E";
  // TEAM_B_PEM is the newer certificate of the two fixtures.
  const NEWER = "FGHIJ67890";
  const OLDER = "ABCDE12345";

  afterEach(() => {
    __setCertificateListerForTests(null);
    __setProfileReaderForTests(null);
    __setXcodeAccountReaderForTests(null);
  });

  async function resolveWith(
    devicesByTeam: Record<string, string[]>,
    udid?: string,
    xcodeTeams: string[] = []
  ) {
    __setCertificateListerForTests(async (cn) =>
      cn === "Apple Development" ? `${TEAM_A_PEM}\n${TEAM_B_PEM}` : ""
    );
    __setXcodeAccountReaderForTests(async () => new Set(xcodeTeams));
    __setProfileReaderForTests(async () =>
      Object.entries(devicesByTeam).map(([team, devices]) => ({
        teamIds: [team],
        devices,
        expiresAtMs: Date.now() + 86_400_000,
      }))
    );
    return (await resolveRunnerSigningConfig(udid)).teamId;
  }

  it("prefers the team whose profile lists the phone over the newest one", async () => {
    expect(await resolveWith({ [OLDER]: [UDID], [NEWER]: ["other"] }, UDID)).toBe(OLDER);
  });

  it("takes the newest of the teams that list the phone", async () => {
    expect(await resolveWith({ [OLDER]: [UDID], [NEWER]: [UDID] }, UDID)).toBe(NEWER);
  });

  it("falls back to the newest team when no profile lists the phone", async () => {
    expect(await resolveWith({ [OLDER]: ["other"] }, UDID)).toBe(NEWER);
  });

  it("takes the newest team when no phone is named", async () => {
    expect(await resolveWith({ [OLDER]: [UDID] })).toBe(NEWER);
  });

  it("tells that phone's agent why its team won", async () => {
    await resolveWith({ [OLDER]: [UDID], [NEWER]: ["other"] }, UDID);

    expect(consumePendingSigningDetectionNote("00008120-00000000000B001E")).toBeNull();
    const note = consumePendingSigningDetectionNote(UDID);
    expect(note).toContain(`team ${OLDER}`);
    expect(note).toContain("the only one of 2 signing identities");
    expect(note).toContain(`Also found: ${NEWER}`);
  });

  it("prefers a team signed into Xcode over one whose profile lists the phone", async () => {
    expect(await resolveWith({ [OLDER]: [UDID] }, UDID, [NEWER])).toBe(NEWER);
    expect(await resolveWith({ [NEWER]: [UDID] }, UDID, [OLDER])).toBe(OLDER);
  });

  it("prefers a team signed into Xcode over the newest one when no phone is named", async () => {
    expect(await resolveWith({}, undefined, [OLDER])).toBe(OLDER);
  });

  it("weighs the profiles and age of the teams signed into Xcode when several are", async () => {
    expect(await resolveWith({ [OLDER]: [UDID] }, UDID, [OLDER, NEWER])).toBe(OLDER);
    expect(await resolveWith({}, UDID, [OLDER, NEWER])).toBe(NEWER);
  });

  it("passes over the profile of a team not signed into Xcode", async () => {
    // TIEAA11111's certificate is newer than OLDER's and older than NEWER's.
    __setCertificateListerForTests(async (cn) =>
      cn === "Apple Development" ? `${TEAM_A_PEM}\n${TEAM_B_PEM}\n${TIE_A_PEM}` : ""
    );
    __setXcodeAccountReaderForTests(async () => new Set([OLDER, "TIEAA11111"]));
    __setProfileReaderForTests(async () => [
      { teamIds: [NEWER], devices: [UDID], expiresAtMs: Date.now() + 86_400_000 },
    ]);

    expect((await resolveRunnerSigningConfig(UDID)).teamId).toBe("TIEAA11111");
    expect(consumePendingSigningDetectionNote(UDID)).toContain(
      "the newest of 2 teams signed into Xcode; none has a provisioning profile that lists " +
        `phone ${UDID}. `
    );
  });

  it("weighs every detected team when none is signed into Xcode", async () => {
    expect(await resolveWith({ [OLDER]: [UDID] }, UDID, ["ZZZZZ00000"])).toBe(OLDER);
  });

  it("tells that phone's agent its team is the one signed into Xcode", async () => {
    await resolveWith({ [OLDER]: [UDID] }, UDID, [NEWER]);

    const note = consumePendingSigningDetectionNote(UDID);
    expect(note).toContain(
      `team ${NEWER} (Apple Development (BOBKEY0002)), the only one of 2 signing identities ` +
        "in this Mac's keychain whose team is signed into Xcode. "
    );
    expect(note).toContain(`Also found: ${OLDER}`);
  });

  it("does not count a team that has a profile but no certificate here", async () => {
    await resolveWith({ [OLDER]: [UDID], TEAMNOCERT0: [UDID] }, UDID);

    expect(consumePendingSigningDetectionNote(UDID)).toContain(
      "the only one of 2 signing identities"
    );
  });
});
