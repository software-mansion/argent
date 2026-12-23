/**
 * A debug React Native app on an Argent Cloud Android emulator reaches Metro on
 * the user's computer: a reverse tunnel for the port the app asks for, which is
 * where `10.0.2.2` leads, and an adb reverse for `localhost`, both in place
 * before the start.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const CLOUD = "127.0.0.1:15555";
const LOCAL = "emulator-5554";
const APP = "com.example.app";

/** What happened on the device, in order. */
let events: string[];
/** What the device answers when asked which port the app uses. */
let appPort: string;
let reverseError: string | null;
let tunnelError: string | null;

vi.mock("../src/utils/cloud-android/leases", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/cloud-android/leases")>()),
  cloudAndroidLeaseId: (serial: string) => (serial === "127.0.0.1:15555" ? "lease-1" : undefined),
  reverseCloudAndroid: async (serial: string, port: number) => {
    if (serial !== "127.0.0.1:15555") return false;
    events.push(`tunnel ${port}`);
    if (tunnelError) throw new Error(tunnelError);
    return true;
  },
}));

vi.mock("../src/utils/adb", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/adb")>()),
  isAndroidTv: async () => false,
  adbReverse: async (_serial: string, device: number, host: number, options: unknown) => {
    events.push(`reverse ${device} ${host} ${JSON.stringify(options)}`);
    if (reverseError) throw new Error(reverseError);
  },
  runAdb: async (args: string[]) => {
    if (args.join(" ").includes("am start")) events.push("start");
    return { stdout: "", stderr: "" };
  },
  adbShell: async (_serial: string, cmd: string) => {
    if (cmd.includes("run-as")) return appPort;
    if (cmd.startsWith("cmd package resolve-activity")) return `${APP}/.MainActivity\n`;
    if (cmd.startsWith("am start")) events.push("start");
    return cmd.startsWith("am start") ? "Status: ok\n" : "";
  },
}));

import { androidImpl as launchApp } from "../src/tools/launch-app/platforms/android";
import { androidImpl as restartApp } from "../src/tools/restart-app/platforms/android";
import { androidImpl as openUrl } from "../src/tools/open-url/platforms/android";
import { jsRuntimeDebuggerBlueprint } from "../src/blueprints/js-runtime-debugger";
import { expoLinkMetroPort, parseAppMetroPort } from "../src/utils/cloud-android/metro";

const launch = (udid: string, extra: { url?: string } = {}) =>
  launchApp.handler({}, { udid, bundleId: APP, ...extra }, {} as never);

const connected = (port: number) => [
  `tunnel ${port}`,
  `reverse ${port} ${port} {"timeoutMs":10000,"noRebind":true}`,
];

beforeEach(() => {
  events = [];
  appPort = "8081\n";
  reverseError = null;
  tunnelError = null;
});

describe("starting a debug React Native app on a hosted Android emulator", () => {
  it("connects the port the app was built with before launch-app starts it", async () => {
    appPort = "8090\n";
    expect(await launch(CLOUD)).toEqual({ launched: true, bundleId: APP });
    expect(events).toEqual([...connected(8090), "start"]);
  });

  it("does the same for restart-app", async () => {
    await restartApp.handler({}, { udid: CLOUD, bundleId: APP }, {} as never);
    expect(events).toEqual([...connected(8081), "start"]);
  });

  it("connects the Metro port of an Expo development build link that names no app", async () => {
    const url = "exp+app://expo-development-client/?url=http%3A%2F%2F10.0.2.2%3A8088";
    await openUrl.handler({} as never, { udid: CLOUD, url }, {} as never);
    expect(events).toEqual([...connected(8088), "start"]);
  });

  it("leaves a local emulator alone", async () => {
    await launch(LOCAL);
    expect(events).toEqual(["start"]);
  });

  it("opens nothing for an app that is not a debug React Native app", async () => {
    appPort = "";
    await launch(CLOUD);
    expect(events).toEqual(["start"]);
  });

  it("keeps a reverse the user already set for the port", async () => {
    reverseError = "adb: error: cannot rebind existing socket";
    expect(await launch(CLOUD)).toEqual({ launched: true, bundleId: APP });
    expect(events).toEqual([...connected(8081), "start"]);
  });

  it("still launches when the port cannot be connected, and says so", async () => {
    tunnelError = "this instance's host does not have reverse tunnels yet";
    const result = await launch(CLOUD);
    expect(events.at(-1)).toBe("start");
    expect(result).toMatchObject({
      launched: true,
      note: expect.stringContaining("does not have reverse tunnels yet"),
    });
  });
});

describe("connecting the debugger", () => {
  // Port 1: no Metro answers there, so the connection ends after this step.
  const connectDebugger = (serial: string) =>
    jsRuntimeDebuggerBlueprint.factory({}, `1:${serial}`).catch(() => {});

  it("connects its Metro port on a hosted emulator, and on no other device", async () => {
    await connectDebugger(CLOUD);
    expect(events).toEqual(connected(1));
    await connectDebugger(LOCAL);
    expect(events).toEqual(connected(1));
  });
});

describe("the Metro port an app asks for", () => {
  const setting = (host: string) => `    <string name="debug_http_host">${host}</string>\n8081\n`;

  it("prefers the server set in the app's developer settings", () => {
    expect(parseAppMetroPort(setting("localhost:8088"))).toBe(8088);
    expect(parseAppMetroPort(setting("10.0.2.2:8088"))).toBe(8088);
  });

  it("ignores a server on another host", () => {
    expect(parseAppMetroPort(setting("192.168.1.10:8081"))).toBeUndefined();
  });

  it("reads Expo Go links, and no other link", () => {
    expect(expoLinkMetroPort("exp://127.0.0.1:8082/--/home")).toBe(8082);
    expect(expoLinkMetroPort("exp://192.168.1.10:8081")).toBeUndefined();
    expect(expoLinkMetroPort("http://localhost:3000")).toBeUndefined();
    expect(expoLinkMetroPort("app://expo-development-client/")).toBeUndefined();
  });
});
