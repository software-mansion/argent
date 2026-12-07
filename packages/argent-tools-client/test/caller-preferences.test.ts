import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

let createToolsClient: typeof import("../src/tools-client.js").createToolsClient;
let TEST_HOME: string;
let restoreHome: () => void;

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-caller-preferences-test-"));
  restoreHome = redirectHomeTo(TEST_HOME);
  vi.resetModules();
  ({ createToolsClient } = await import("../src/tools-client.js"));
});

afterAll(() => {
  restoreHome();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

let project: string;
let sent: Array<Record<string, string>>;

beforeEach(() => {
  sent = [];
  project = mkdtempSync(join(TEST_HOME, "project-"));
  mkdirSync(join(project, ".argent"), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(project);
  // The developer's own opt-out would otherwise decide the telemetry header.
  vi.stubEnv("DO_NOT_TRACK", "");
  vi.stubEnv("ARGENT_TELEMETRY", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(join(TEST_HOME, ".argent"), { recursive: true, force: true });
});

function client() {
  return createToolsClient({
    baseUrl: async () => ({ url: "http://127.0.0.1:1", token: "t", remote: true }),
    fetchImpl: async (url, init) => {
      if (url.endsWith("/tools")) {
        return Response.json({ tools: [{ name: "screen-recording-start", inputSchema: {} }] });
      }
      sent.push(init.headers as Record<string, string>);
      return Response.json({ data: { ok: true } });
    },
  });
}

const call = (c = client()) => c.callTool("screen-recording-start", { udid: "x" });
const lastHeader = (name: string) => sent.at(-1)?.[name];

describe("caller preference headers", () => {
  it("sends this machine's video-watermark value with each call", async () => {
    const c = client();
    await call(c);
    expect(lastHeader("x-argent-client-flags")).toBe("video-watermark=1");

    // Read per call: a change on this machine holds from the next call.
    writeFileSync(join(project, ".argent", "flags.json"), '{"flags":{"video-watermark":false}}');
    await call(c);
    expect(lastHeader("x-argent-client-flags")).toBe("video-watermark=0");
  });

  it("sends no telemetry header while telemetry is on", async () => {
    await call();
    expect(sent.at(-1)).not.toHaveProperty("x-argent-client-telemetry");
  });

  it.each([
    ["DO_NOT_TRACK=1", () => vi.stubEnv("DO_NOT_TRACK", "1")],
    ["ARGENT_TELEMETRY=0", () => vi.stubEnv("ARGENT_TELEMETRY", "0")],
    [
      "a global config opt-out",
      () => {
        mkdirSync(join(TEST_HOME, ".argent"), { recursive: true });
        writeFileSync(join(TEST_HOME, ".argent", "config.json"), '{"telemetry":{"enabled":false}}');
      },
    ],
  ])("sends x-argent-client-telemetry: off after %s", async (_label, optOut) => {
    const c = client();
    optOut();
    await call(c);
    expect(lastHeader("x-argent-client-telemetry")).toBe("off");
  });
});
