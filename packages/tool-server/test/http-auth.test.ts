import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import supertest from "supertest";
import { createHttpApp, type HttpAppHandle } from "../src/http";
import { ARGENT_HOME_HEADER, argentHomeId } from "../src/utils/argent-home-id";
import type { Registry } from "@argent/registry";

vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({
    updateAvailable: false,
    latestVersion: null,
    currentVersion: "1.0.0",
  })),
  isUpdateNoteSuppressed: vi.fn(() => true),
  suppressUpdateNote: vi.fn(),
}));

function stubRegistry(): Registry {
  return {
    getSnapshot: vi.fn(() => ({ services: new Map(), namespaces: [], tools: [] })),
    getTool: vi.fn(() => undefined),
    invokeTool: vi.fn(async () => ({ ok: true })),
  } as unknown as Registry;
}

const TOKEN = "abc123def456";

describe("Authorization gate", () => {
  let handle: HttpAppHandle;
  let request: typeof supertest;
  let originalToken: string | undefined;

  beforeEach(async () => {
    request = supertest;
    originalToken = process.env.ARGENT_AUTH_TOKEN;
    process.env.ARGENT_AUTH_TOKEN = TOKEN;
    handle = createHttpApp(stubRegistry());
  });

  afterEach(() => {
    handle?.dispose();
    if (originalToken === undefined) delete process.env.ARGENT_AUTH_TOKEN;
    else process.env.ARGENT_AUTH_TOKEN = originalToken;
  });

  it("accepts a request with the correct Bearer token", async () => {
    const res = await request(handle.app).get("/tools").set("Authorization", `Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
  });

  it("rejects with 401 when Authorization header is missing", async () => {
    const res = await request(handle.app).get("/tools");
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/Authorization/i);
  });

  it("names its Argent home on a rejected request, so a peer can tell whose it is", async () => {
    const res = await request(handle.app).get("/tools");
    expect(res.status).toBe(401);
    expect(res.headers[ARGENT_HOME_HEADER]).toBe(argentHomeId());
  });

  it("rejects with 401 when token is wrong", async () => {
    const res = await request(handle.app).get("/tools").set("Authorization", "Bearer wrong-token");
    expect(res.status).toBe(401);
  });

  it("rejects when scheme is not Bearer", async () => {
    const res = await request(handle.app).get("/tools").set("Authorization", `Basic ${TOKEN}`);
    expect(res.status).toBe(401);
  });

  it("rejects when token is the right length but wrong content (constant-time path)", async () => {
    const wrongSameLength = "x".repeat(TOKEN.length);
    const res = await request(handle.app)
      .get("/tools")
      .set("Authorization", `Bearer ${wrongSameLength}`);
    expect(res.status).toBe(401);
  });

  it("blocks POST /tools/:name without auth", async () => {
    const res = await request(handle.app).post("/tools/anything").send({});
    expect(res.status).toBe(401);
  });

  it("blocks /shutdown without auth", async () => {
    handle.dispose();
    handle = createHttpApp(stubRegistry(), { onShutdown: () => {} });
    const res = await request(handle.app).post("/shutdown");
    expect(res.status).toBe(401);
  });

  it("blocks /registry/snapshot without auth", async () => {
    const res = await request(handle.app).get("/registry/snapshot");
    expect(res.status).toBe(401);
  });

  it("blocks POST /upload without auth", async () => {
    const res = await request(handle.app)
      .post("/upload")
      .set("Content-Type", "application/gzip")
      .send(Buffer.from("gz"));
    expect(res.status).toBe(401);
  });

  it("accepts POST /upload with the correct Bearer token", async () => {
    const res = await request(handle.app)
      .post("/upload")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Content-Type", "application/gzip")
      .send(Buffer.from("gz"));
    expect(res.status).toBe(200);
    expect(typeof res.body.uploadId).toBe("string");
  });

  it("exempts the /preview UI subtree from auth", async () => {
    // The browser-loaded preview UI has no token; /preview and /preview/* must
    // stay reachable. (stub registry has no UI html → not 200, but must not 401.)
    const res = await request(handle.app).get("/preview/");
    expect(res.status).not.toBe(401);
  });

  it("refuses tokenless /preview through a proxy (forwarded = remote)", async () => {
    // ngrok/cloudflared connect from loopback; the forwarding header marks the
    // request as remote, so the local-client exemption must not apply.
    const res = await request(handle.app).get("/preview/").set("X-Forwarded-For", "203.0.113.9");
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/through a proxy/);
    const ok = await request(handle.app)
      .get("/preview/")
      .set("X-Forwarded-For", "203.0.113.9")
      .set("Authorization", `Bearer ${TOKEN}`);
    expect(ok.status).not.toBe(401);
  });

  it("refuses a cross-site POST to /preview (CSRF), in any path casing", async () => {
    for (const path of ["/preview/shutdown/emulator-5554", "/PREVIEW/shutdown/emulator-5554"]) {
      const res = await request(handle.app)
        .post(path)
        .set("Origin", "https://evil.example")
        .set("Authorization", `Bearer ${TOKEN}`);
      expect(res.status).toBe(403);
    }
  });

  it("refuses a page from another local port", async () => {
    const res = await request(handle.app)
      .post("/preview/shutdown/emulator-5554")
      .set("Host", "127.0.0.1:3001")
      .set("Origin", "http://127.0.0.1:8765");
    expect(res.status).toBe(403);
  });

  it("does NOT exempt a non-/preview/ path that merely starts with 'preview' (footgun closed)", async () => {
    // Guards the tightened exemption: a bare startsWith('/preview') used to
    // leave a route like /preview-status silently unauthenticated.
    const res = await request(handle.app).get("/preview-status");
    expect(res.status).toBe(401);
  });
});

describe("Authorization gate (token unset / dev mode)", () => {
  let handle: HttpAppHandle;
  let request: typeof supertest;
  let originalToken: string | undefined;

  beforeEach(async () => {
    request = supertest;
    originalToken = process.env.ARGENT_AUTH_TOKEN;
    delete process.env.ARGENT_AUTH_TOKEN;
    handle = createHttpApp(stubRegistry());
  });

  afterEach(() => {
    handle?.dispose();
    if (originalToken === undefined) delete process.env.ARGENT_AUTH_TOKEN;
    else process.env.ARGENT_AUTH_TOKEN = originalToken;
  });

  it("permits unauthenticated requests when ARGENT_AUTH_TOKEN is unset (dev mode)", async () => {
    const res = await request(handle.app).get("/tools");
    expect(res.status).toBe(200);
  });

  it("still refuses a cross-site POST to /PREVIEW in --no-auth mode", async () => {
    const res = await request(handle.app)
      .post("/PREVIEW/shutdown/emulator-5554")
      .set("Origin", "https://evil.example");
    expect(res.status).toBe(403);
  });

  it("permits unauthenticated requests when ARGENT_AUTH_TOKEN is empty (--no-auth)", async () => {
    handle.dispose();
    process.env.ARGENT_AUTH_TOKEN = "";
    handle = createHttpApp(stubRegistry());

    const res = await request(handle.app).get("/tools");
    expect(res.status).toBe(200);
  });
});

describe("CORS removal", () => {
  let handle: HttpAppHandle;
  let request: typeof supertest;
  let originalToken: string | undefined;

  beforeEach(async () => {
    request = supertest;
    originalToken = process.env.ARGENT_AUTH_TOKEN;
    delete process.env.ARGENT_AUTH_TOKEN;
    handle = createHttpApp(stubRegistry());
  });

  afterEach(() => {
    handle?.dispose();
    if (originalToken === undefined) delete process.env.ARGENT_AUTH_TOKEN;
    else process.env.ARGENT_AUTH_TOKEN = originalToken;
  });

  it("does not emit Access-Control-Allow-Origin: *", async () => {
    const res = await request(handle.app).get("/tools").set("Origin", "https://evil.example");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
