import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isPhoneLocked } from "../src/utils/ios-device/devicectl";
import { createLockedPhoneCheck } from "../src/utils/ios-device/locked-phone";

vi.mock("../src/utils/ios-device/devicectl", () => ({ isPhoneLocked: vi.fn() }));

const UDID = "00008120-000000000000001E";
const LOCKED_LOG =
  'Error Domain=com.apple.dt.deviceprep Code=-3 "Unlock iPhone to Continue" UserInfo={' +
  "NSLocalizedRecoverySuggestion=Xcode cannot launch ArgentRunnerUITests on iPhone because the " +
  "device is locked., NSLocalizedDescription=Unlock iPhone to Continue}\n" +
  "Run Destination Preflight: Waiting for the destination to become ready.\n";

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(isPhoneLocked).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

it("throws once the phone has stayed locked for the grace period", async () => {
  vi.mocked(isPhoneLocked).mockResolvedValue(true);
  const check = createLockedPhoneCheck(UDID);

  await check(LOCKED_LOG);
  vi.advanceTimersByTime(19_999);
  await check(LOCKED_LOG);
  vi.advanceTimersByTime(1);

  await expect(check(LOCKED_LOG)).rejects.toThrow("Ask the user to unlock it");
});

it("keeps waiting for a phone unlocked during the grace period, and still notices a second lock", async () => {
  vi.mocked(isPhoneLocked).mockResolvedValueOnce(false).mockResolvedValue(true);
  const check = createLockedPhoneCheck(UDID);

  await check(LOCKED_LOG);
  vi.advanceTimersByTime(20_000);
  await check(LOCKED_LOG);
  await check(LOCKED_LOG);
  vi.advanceTimersByTime(19_999);
  await check(LOCKED_LOG);
  expect(isPhoneLocked).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(1);
  await expect(check(LOCKED_LOG)).rejects.toThrow("stayed locked");
});
