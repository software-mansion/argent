import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal, withFailureSignal } from "@argent/registry";
import { uninstallApp } from "../src/utils/ios-device/devicectl";
import {
  freeProfileLimitMessage,
  leftoverRunnerApps,
  removeLeftoverRunners,
} from "../src/utils/ios-device/free-profile-limit";
import { freeProfileCapLog } from "./helpers/free-profile-cap";

vi.mock("../src/utils/ios-device/devicectl", () => ({ uninstallApp: vi.fn(async () => {}) }));

const OWN = "com.argent.runner.t5dpz5ekad8";
const UDID = "00008110-000978540290401E";
const LEFTOVER_APPS = [
  "com.argent.runner.t5w6h93822s.uitests.xctrunner",
  "com.argent.runner.t5w6h93822s",
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("leftoverRunnerApps", () => {
  it("returns both apps of another team's runner that holds a slot", () => {
    expect(leftoverRunnerApps(freeProfileCapLog(), OWN)).toEqual(LEFTOVER_APPS);
  });

  it("returns a team once when both of its apps hold slots", () => {
    const log = freeProfileCapLog([
      "5W6H93822S.com.argent.runner.t5w6h93822s",
      "5W6H93822S.com.argent.runner.t5w6h93822s.uitests.xctrunner",
    ]);
    expect(leftoverRunnerApps(log, OWN)).toEqual(LEFTOVER_APPS);
  });

  it("never returns the own runner, whatever its case", () => {
    expect(leftoverRunnerApps(freeProfileCapLog(), "com.argent.runner.T5W6H93822S")).toEqual([]);
  });

  it("leaves apps that only resemble a runner", () => {
    const log = freeProfileCapLog([
      "5W6H93822S.com.argent.runner.t5w6h93822s.widget",
      "ABCDE12345.com.argent.runnerx",
      "ABCDE12345.org.example.com.argent.runner.tabcde12345",
    ]);
    expect(leftoverRunnerApps(log, OWN)).toEqual([]);
  });

  it("finds nothing in a cap error without the list of apps", () => {
    const capLine =
      "This device has reached the maximum number of installed apps using a free developer profile.";
    expect(leftoverRunnerApps(`${capLine} com.argent.runner.t5w6h93822s`, OWN)).toEqual([]);
  });
});

describe("freeProfileLimitMessage", () => {
  const options = { udid: UDID, logPath: "/l.log", ownAppBundleId: OWN, removed: [] };

  it("ignores text without the free-profile cap", () => {
    expect(freeProfileLimitMessage("No profiles for x", options)).toBeNull();
  });

  it("names the apps holding the slots and how to free one", () => {
    expect(freeProfileLimitMessage(freeProfileCapLog(), options)).toBe(
      "The iPhone's free developer profile has no slot for Argent's UI-test runner. " +
        "The slots hold com.maciekstosio.ttiledgerapp, " +
        "org.reactjs.native.example.--PRODUCT-NAME-rfc1034identifier-oskar, " +
        "com.argent.runner.t5w6h93822s.uitests.xctrunner. " +
        "Delete an app the user picks, on the phone or with " +
        `xcrun devicectl device uninstall app --device ${UDID} <bundle-id>, or sign under a paid team. ` +
        "To sign under a different team, set ARGENT_IOS_TEAM_ID in the tool-server's environment: " +
        "argent server stop && ARGENT_IOS_TEAM_ID=<team-id> argent server start --detach " +
        "Log: /l.log"
    );
  });

  it("does not offer the own runner for deletion", () => {
    const log = freeProfileCapLog([
      "5DPZ5EKAD8.com.maciekstosio.ttiledgerapp",
      "2D63C2YCBH.com.example.other",
      "5DPZ5EKAD8.com.argent.runner.t5dpz5ekad8.uitests.xctrunner",
    ]);
    const message = freeProfileLimitMessage(log, options)!;
    expect(message).toContain("The slots hold com.maciekstosio.ttiledgerapp, com.example.other. ");
    expect(message).not.toContain("t5dpz5ekad8");
  });

  it("says which leftover runners it already removed", () => {
    const message = freeProfileLimitMessage(freeProfileCapLog(["2D63C2YCBH.com.example.other"]), {
      ...options,
      removed: LEFTOVER_APPS,
    });
    expect(message).toContain(
      "Argent removed the runners other teams left there " +
        "(com.argent.runner.t5w6h93822s.uitests.xctrunner, com.argent.runner.t5w6h93822s), " +
        "and that was not enough."
    );
  });

  it("explains a cap error without the list of apps", () => {
    const message = freeProfileLimitMessage(
      "maximum number of installed apps using a free developer profile",
      options
    );
    expect(message).toContain("no slot for Argent's UI-test runner");
    expect(message).not.toContain("The slots hold");
  });
});

describe("removeLeftoverRunners", () => {
  it("uninstalls each app in order", async () => {
    await removeLeftoverRunners(UDID, LEFTOVER_APPS);
    expect(vi.mocked(uninstallApp).mock.calls).toEqual([
      [UDID, LEFTOVER_APPS[0]],
      [UDID, LEFTOVER_APPS[1]],
    ]);
  });

  it("names the leftover it could not remove and keeps devicectl's failure signal", async () => {
    const signal = {
      error_code: FAILURE_CODES.IOS_DEVICECTL_COMMAND_FAILED,
      failure_stage: "ios_devicectl_command",
      failure_area: "tool_server",
      error_kind: "subprocess",
    } as const;
    vi.mocked(uninstallApp).mockRejectedValueOnce(
      withFailureSignal(new Error("Failed to uninstall app: The device is locked."), signal)
    );

    const error = (await removeLeftoverRunners(UDID, LEFTOVER_APPS).catch(
      (e: unknown) => e
    )) as Error;

    expect(error.message).toBe(
      "The iPhone's free developer profile has no slot for Argent's UI-test runner, and " +
        "uninstalling com.argent.runner.t5w6h93822s.uitests.xctrunner, a runner another team " +
        "left there, failed: Failed to uninstall app: The device is locked."
    );
    expect(getFailureSignal(error)).toEqual(signal);
    expect(uninstallApp).toHaveBeenCalledTimes(1);
  });
});
