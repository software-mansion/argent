import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

let createToolsClient: typeof import("../src/tools-client.js").createToolsClient;
let TEST_HOME: string;
let processHome: string;
let clientHome: string;
let restoreHome: () => void;

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-home-dir-preferences-test-"));
  restoreHome = redirectHomeTo(TEST_HOME);
  processHome = join(TEST_HOME, "process-home");
  clientHome = join(TEST_HOME, "client-home");
  vi.stubEnv("ARGENT_HOME_DIR", processHome);
  vi.resetModules();
  ({ createToolsClient } = await import("../src/tools-client.js"));
});

afterAll(() => {
  vi.unstubAllEnvs();
  restoreHome();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

let sent: Array<Record<string, string>>;

function writeHome(home: string, files: Record<string, string>): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(home, name), content);
}

beforeEach(() => {
  sent = [];
  const project = mkdtempSync(join(TEST_HOME, "project-"));
  mkdirSync(join(project, ".argent"));
  vi.spyOn(process, "cwd").mockReturnValue(project);
  writeHome(clientHome, {
    "link.json": JSON.stringify({
      url: "http://127.0.0.1:1",
      host: "127.0.0.1",
      port: 1,
      createdAt: new Date(0).toISOString(),
    }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(processHome, { recursive: true, force: true });
  rmSync(clientHome, { recursive: true, force: true });
});

function client() {
  return createToolsClient({
    homeDir: clientHome,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/tools")) {
        return Response.json({ tools: [{ name: "keyboard", description: "", inputSchema: {} }] });
      }
      sent.push(init.headers as Record<string, string>);
      return Response.json({ data: { ok: true } });
    },
  });
}

const call = () => client().callTool("keyboard", { text: "{{secret:APP_PASSWORD}}" });
const lastHeader = (name: string) => sent.at(-1)?.[name];

function lastSecrets(): Record<string, string> | undefined {
  const header = lastHeader("x-argent-client-secrets");
  return header === undefined
    ? undefined
    : (JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, string>);
}

const forwardSecrets = (password: string) => ({
  "flags.json": '{"flags":{"forward-secrets":true}}',
  "secrets.env": `APP_PASSWORD=${password}\n`,
});

describe("a client with homeDir", () => {
  it("sends no secret of ARGENT_HOME_DIR when only that home forwards secrets", async () => {
    writeHome(processHome, forwardSecrets("process-secret"));
    await call();
    expect(sent).toHaveLength(1);
    expect(lastSecrets()).toBeUndefined();
  });

  it("forwards the secrets of its own home", async () => {
    writeHome(processHome, forwardSecrets("process-secret"));
    writeHome(clientHome, forwardSecrets("client-secret"));
    await call();
    expect(lastSecrets()).toEqual({ APP_PASSWORD: "client-secret" });
  });

  it("sends the flags and telemetry opt-out of its own home", async () => {
    writeHome(processHome, { "flags.json": '{"flags":{"video-watermark":false}}' });
    writeHome(clientHome, { "config.json": '{"telemetry":{"enabled":false}}' });
    await call();
    expect(lastHeader("x-argent-client-flags")).toBe("video-watermark=1");
    expect(lastHeader("x-argent-client-telemetry")).toBe("off");
  });
});
