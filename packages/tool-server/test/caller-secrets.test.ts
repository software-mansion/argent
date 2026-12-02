import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";
import { z } from "zod";
import {
  CLIENT_SECRETS_HEADER,
  CLIENT_SECRET_SOURCES_HEADER,
  LINKED_CALL_HEADER,
  Registry,
  type ToolContext,
  type ToolDefinition,
} from "@argent/registry";
import { createHttpApp, type HttpAppHandle } from "../src/http";
import { createRunSequenceTool } from "../src/tools/run-sequence";
import { resolveSecretPlaceholders } from "../src/utils/secrets";
import { resolveScriptEnv } from "../src/tools/flows/flow-script-step";
import { networkSecretRedactor } from "../src/tools/network/network-secrets";
import { __resetReceivedSecretsForTesting } from "../src/utils/received-secrets";

vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({
    updateAvailable: false,
    updateInstallable: false,
    installableVersion: null,
    latestVersion: null,
    latestPublishedAt: null,
    minReleaseAgeMs: 0,
    currentVersion: "1.0.0",
  })),
  isUpdateNoteSuppressed: vi.fn(() => false),
  suppressUpdateNote: vi.fn(),
}));

/**
 * One tool-server that some other client started in the `shop` project, with
 * a secret in its own environment, which no later call should see unless it
 * comes over a link or sends no secrets at all.
 */
let shop: string;
let bank: string;
let home: string;
let handle: HttpAppHandle;
let typed: string[];

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "argent-caller-secrets-"));
  shop = path.join(root, "shop");
  bank = path.join(root, "bank");
  home = path.join(root, "home");
  write(path.join(shop, ".argent", "secrets.env"), "PASSWORD=shop-pass\n");
  write(path.join(bank, ".argent", "secrets.env"), "PASSWORD=bank-pass\n");
  fs.mkdirSync(home, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("ARGENT_SECRET_SERVER_ONLY", "started-with-it");
  vi.spyOn(process, "cwd").mockReturnValue(shop);
  __resetReceivedSecretsForTesting();

  typed = [];
  const registry = new Registry();
  registry.registerTool(createRunSequenceTool(registry));
  registry.registerTool({
    id: "keyboard",
    description: "stub",
    zodSchema: z.object({ udid: z.string(), text: z.string().optional() }),
    services: () => ({}),
    execute: async (_services, params, ctx) => {
      typed.push(
        resolveSecretPlaceholders(params.text ?? "", { clientSecrets: ctx?.clientSecrets }).text
      );
      return {};
    },
  } as ToolDefinition<{ udid: string; text?: string }>);
  handle = createHttpApp(registry);
});

afterEach(() => {
  handle?.dispose();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  __resetReceivedSecretsForTesting();
});

/** Type `text` through run-sequence, so the secrets also cross a sub-tool call. */
function type(text: string, headers: Record<string, string>) {
  let req = supertest(handle.app).post("/tools/run-sequence");
  for (const [key, value] of Object.entries(headers)) req = req.set(key, value);
  return req.send({ udid: "chromium-cdp-9222", steps: [{ tool: "keyboard", args: { text } }] });
}

/** The single step's error, from run-sequence's result. */
function stepError(res: supertest.Response): string {
  return String(res.body?.data?.steps?.[0]?.error ?? res.body?.error ?? "");
}

describe("a call from a client on this machine", () => {
  it("types the value the client looked up, not the one where the server started", async () => {
    const res = await type("{{secret:PASSWORD}}", {
      [CLIENT_SECRETS_HEADER]: encode({ PASSWORD: "bank-pass" }),
    });
    expect(res.status).toBe(200);
    expect(typed).toEqual(["bank-pass"]);
  });

  it("fails a name the client lacks, though the server's project and environment hold it", async () => {
    const sources = [
      {
        label: path.join(bank, ".argent", "secrets.env"),
        kind: "file",
        present: true,
        names: ["OTHER"],
      },
    ];
    for (const name of ["PASSWORD", "SERVER_ONLY"]) {
      const res = await type(`{{secret:${name}}}`, {
        [CLIENT_SECRETS_HEADER]: encode({}),
        [CLIENT_SECRET_SOURCES_HEADER]: encode(sources),
      });
      const error = stepError(res);
      expect(error).toContain(`Unknown secret "${name}"`);
      expect(error).toContain("the argent client that sent this call");
      expect(error).toContain(`1. ${path.join(bank, ".argent", "secrets.env")} — found, 1 secret`);
      expect(error).toContain("Available secrets: OTHER.");
      expect(error).not.toContain(shop);
      expect(error).not.toContain("shop-pass");
      expect(error).not.toContain("started-with-it");
    }
    expect(typed).toEqual([]);
  });

  it("refuses a malformed sources header with a 400 before the tool runs", async () => {
    const res = await type("x", {
      [CLIENT_SECRETS_HEADER]: encode({}),
      [CLIENT_SECRET_SOURCES_HEADER]: encode([{ label: "x", kind: "file", present: true }]),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(
      `The ${CLIENT_SECRET_SOURCES_HEADER} header has a source 0 with invalid names.`
    );
    expect(typed).toEqual([]);
  });

  it("keeps the values it received to hide them in a later call", async () => {
    await type("{{secret:PASSWORD}}", {
      [CLIENT_SECRETS_HEADER]: encode({ PASSWORD: "bank-pass-12345" }),
    });
    // A later call that names no secret, such as a read of the network log.
    const redact = networkSecretRedactor({ artifacts: {} } as unknown as ToolContext);
    expect(redact('{"password":"bank-pass-12345"}')).toBe('{"password":"{{secret:PASSWORD}}"}');
  });
});

describe("a call with no client secrets, or one over a link", () => {
  it("resolves against the tool-server's own sources without the header", async () => {
    await type("{{secret:PASSWORD}}", {});
    await type("{{secret:SERVER_ONLY}}", {});
    expect(typed).toEqual(["shop-pass", "started-with-it"]);
  });

  it("falls back to the tool-server's own sources over a link", async () => {
    await type("{{secret:PASSWORD}}", {
      [LINKED_CALL_HEADER]: "1",
      [CLIENT_SECRETS_HEADER]: encode({}),
    });
    await type("{{secret:PASSWORD}}", {
      [LINKED_CALL_HEADER]: "1",
      [CLIENT_SECRETS_HEADER]: encode({ PASSWORD: "from-the-client" }),
    });
    expect(typed).toEqual(["shop-pass", "from-the-client"]);
  });
});

describe("a linked call from the real client with only a --secrets-file", () => {
  // The client's own source, so the test covers what it sends with
  // forward-secrets off, not a hand-built header.
  const clientSrc = path.resolve(__dirname, "../../argent-tools-client/src/tools-client.ts");
  let server: Server;
  let client: { callTool(name: string, args: unknown): Promise<unknown> };

  beforeEach(async () => {
    server = handle.app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const runFile = path.join(bank, "run-42.env");
    write(runFile, "ARGENT_SECRET_APP_USER=file-user\n");
    // No project or home of this test enables forward-secrets.
    const { createToolsClient } = (await import(clientSrc)) as {
      createToolsClient(options: object): typeof client;
    };
    client = createToolsClient({
      baseUrl: async () => ({ url, token: "", remote: true }),
      secretsFile: runFile,
    });
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("types the file's value and the tool-server's own for the rest", async () => {
    await client.callTool("keyboard", {
      udid: "chromium-cdp-9222",
      text: "{{secret:APP_USER}} {{secret:SERVER_ONLY}}",
    });
    expect(typed).toEqual(["file-user started-with-it"]);
  });

  it("does not claim the client forwarded its secrets for a name nobody defines", async () => {
    const call = client.callTool("keyboard", {
      udid: "chromium-cdp-9222",
      text: "{{secret:APP_USER}} {{secret:NOPE}}",
    });
    await expect(call).rejects.toThrow(
      "the argent client sent secret values with this call but none for NOPE"
    );
    await expect(call).rejects.not.toThrow(/forwards its secrets/);
    await expect(call).rejects.not.toThrow(/file-user/);
    expect(typed).toEqual([]);
  });
});

describe("script env values", () => {
  const exclusive = (values: Record<string, string>) =>
    Object.assign(new Map(Object.entries(values)), { exclusive: true });

  it("resolve only against the client's values on a call from this machine", () => {
    expect(() => resolveScriptEnv({ TOKEN: "{{secret:PASSWORD}}" }, shop, exclusive({}))).toThrow(
      /Unknown secret "PASSWORD"/
    );
    expect(
      resolveScriptEnv({ TOKEN: "{{secret:PASSWORD}}" }, shop, exclusive({ PASSWORD: "bank-pass" }))
        .env
    ).toEqual({ TOKEN: "bank-pass" });
  });

  it("resolve against the run's project root otherwise", () => {
    expect(resolveScriptEnv({ TOKEN: "{{secret:PASSWORD}}" }, bank).env).toEqual({
      TOKEN: "bank-pass",
    });
  });
});
