import { describe, it, expect, vi, beforeEach } from "vitest";

let amStartOutput = "";
vi.mock("../src/utils/adb", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/adb")>();
  return {
    ...actual,
    adbShell: vi.fn(async (_s: string, cmd: string) =>
      cmd.startsWith("am start") ? amStartOutput : ""
    ),
  };
});

import { androidImpl as launchAndroid } from "../src/tools/launch-app/platforms/android";
import { androidImpl as restartAndroid } from "../src/tools/restart-app/platforms/android";

// What a phone printed for a cold start that took longer than Android's 10 s
// idle timeout. The app came up on screen a moment later.
const SLOW_START = `Starting: Intent { cmp=com.example.app/.MainActivity }
Status: timeout
LaunchState: UNKNOWN (-1)
WaitTime: 11189
Complete
`;

const REFUSED = `Starting: Intent { cmp=com.example.app/.MainActivity }
Error type 3
Error: Activity class {com.example.app/com.example.app.MainActivity} does not exist.
`;

const params = { udid: "emulator-5554", bundleId: "com.example.app", activity: ".MainActivity" };

describe("android start that outlasts Android's launch wait", () => {
  beforeEach(() => {
    amStartOutput = "";
  });

  it("restart-app reports a restart with a note when am start -W prints Status: timeout", async () => {
    amStartOutput = SLOW_START;
    const result = await restartAndroid.handler({} as never, params, {} as never);
    expect(result).toMatchObject({ restarted: true, bundleId: "com.example.app" });
    expect((result as { note?: string }).note).toMatch(/Status: timeout/);
  });

  it("launch-app reports a launch with a note when am start -W prints Status: timeout", async () => {
    amStartOutput = SLOW_START;
    const result = await launchAndroid.handler({} as never, params, {} as never);
    expect(result).toMatchObject({ launched: true, bundleId: "com.example.app" });
    expect((result as { note?: string }).note).toMatch(/Status: timeout/);
  });

  it("adds no note when the app starts within the wait", async () => {
    amStartOutput =
      "Starting: Intent { cmp=com.example.app/.MainActivity }\nStatus: ok\nComplete\n";
    const result = await restartAndroid.handler({} as never, params, {} as never);
    expect(result).not.toHaveProperty("note");
  });

  it("still fails a start that Android refused", async () => {
    amStartOutput = REFUSED;
    await expect(restartAndroid.handler({} as never, params, {} as never)).rejects.toMatchObject({
      message: expect.stringContaining("does not exist"),
    });
    await expect(launchAndroid.handler({} as never, params, {} as never)).rejects.toMatchObject({
      message: expect.stringContaining("does not exist"),
    });
  });
});
