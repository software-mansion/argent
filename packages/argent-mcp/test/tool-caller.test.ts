import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// The tools client builds its ~/.argent paths from homedir() at module load.
// HOME is redirected before the import, so no case can reach the developer's
// real link or tool-server state.
let createToolCaller: typeof import("../src/tool-caller.js").createToolCaller;
let withDeadline: typeof import("@argent/tools-client").withDeadline;
let fetchWithReconnect: typeof import("../src/tool-caller.js").fetchWithReconnect;
let TEST_HOME: string;
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-tool-caller-test-"));
  process.env.HOME = TEST_HOME;
  process.env.USERPROFILE = TEST_HOME;
  vi.resetModules();
  ({ createToolCaller, fetchWithReconnect } = await import("../src/tool-caller.js"));
  ({ withDeadline } = await import("@argent/tools-client"));
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(TEST_HOME, { recursive: true, force: true });
});

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Stub {
  url: string;
  requests: Recorded[];
  close: () => Promise<void>;
}

const LISTING = {
  tools: [
    {
      name: "reinstall-app",
      description: "",
      inputSchema: {
        type: "object",
        properties: {
          udid: { type: "string" },
          bundleId: { type: "string" },
          appPath: { type: "string" },
        },
        required: ["udid", "bundleId", "appPath"],
      },
      fileInputs: [{ target: "appPath", path: "${appPath}", kind: "tar-upload" }],
    },
    {
      name: "run-flow",
      description: "",
      inputSchema: {},
      fileInputs: [{ target: "flow_path", path: "${flow_path}", kind: "file" }],
    },
    {
      name: "record",
      description: "",
      inputSchema: {},
      fileInputs: [
        { target: "e2e_test_path", path: "${e2e_test_path}", kind: "file", optional: true },
        { target: "project_root", path: "${project_root}", kind: "probe" },
      ],
    },
    { name: "slow", description: "", inputSchema: {}, longRunning: true },
    { name: "slow-plain", description: "", inputSchema: {} },
    { name: "fast", description: "", inputSchema: {} },
    { name: "reject", description: "", inputSchema: {} },
    { name: "hinted", description: "", inputSchema: {}, outputHint: "image" },
  ],
};

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/**
 * A stub tool-server. The routes in `dropFirst` destroy the socket of their
 * first request after they read it. As on the real tool-server, a call that
 * names an upload consumes it when its body is read, and `reinstall-app` waits
 * `installMs` before it answers.
 */
async function startStub(opts: { dropFirst?: string[]; installMs?: number } = {}): Promise<Stub> {
  const dropFirst = new Set(opts.dropFirst ?? ["/tools/fast"]);
  const requests: Recorded[] = [];
  const calls = new Map<string, number>();
  const uploads = new Set<string>();
  let slowPlainCalls = 0;
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = req.url ?? "";
    requests.push({ method: req.method ?? "", url, headers: req.headers, body });
    const nth = (calls.get(url) ?? 0) + 1;
    calls.set(url, nth);
    const named =
      url === "/tools/reinstall-app"
        ? (JSON.parse(body) as { appPath?: { uploadId?: string } }).appPath?.uploadId
        : undefined;
    const consumed = named !== undefined && uploads.delete(named);
    if (dropFirst.has(url) && nth === 1) {
      req.socket.destroy();
      return;
    }
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "GET" && url === "/tools") return json(200, LISTING);
    if (req.method === "POST" && url === "/upload") {
      const uploadId = `u-${uploads.size + 1}`;
      uploads.add(uploadId);
      return json(200, { uploadId });
    }
    if (req.method === "POST" && url === "/tools/reinstall-app") {
      if (named !== undefined && !consumed) {
        return json(422, { error: `Upload "${named}" was not found on the tool-server` });
      }
      setTimeout(
        () => json(200, { data: { reinstalled: true, bundleId: "x" } }),
        opts.installMs ?? 0
      );
      return;
    }
    if (req.method === "POST" && url === "/tools/slow") {
      setTimeout(() => json(200, { data: { ok: true } }), 80);
      return;
    }
    if (req.method === "POST" && url === "/tools/run-flow")
      return json(200, { data: { ok: true } });
    if (req.method === "POST" && url === "/tools/fast") return json(200, { data: { n: nth } });
    if (req.method === "POST" && url === "/tools/slow-plain") {
      // Slow only once, so a per-attempt timeout shows as one abort and one retry.
      slowPlainCalls += 1;
      setTimeout(() => json(200, { data: { n: slowPlainCalls } }), slowPlainCalls === 1 ? 80 : 0);
      return;
    }
    if (req.method === "POST" && url === "/tools/reject") return json(422, { error: "nope" });
    if (req.method === "POST" && url === "/tools/hinted") {
      return json(200, { data: { a: 1 }, note: "n" });
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

let stub: Stub;
let appPath: string;

beforeEach(async () => {
  stub = await startStub();
  appPath = join(TEST_HOME, `MyApp-${randomUUID()}.app`);
  mkdirSync(appPath);
  writeFileSync(join(appPath, "Info.plist"), "<plist/>");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await stub.close();
});

function caller(overrides: Partial<Parameters<typeof createToolCaller>[0]> = {}) {
  const reconnect = vi.fn(async () => {});
  const made = createToolCaller({
    getHandle: () => ({ url: stub.url, token: "tok" }),
    remote: false,
    reconnect,
    extraHeaders: () => ({ "X-Argent-AI-Client": "test" }),
    fetchTimeoutMs: 2_000,
    ...overrides,
  });
  return { ...made, reconnect: overrides.reconnect ?? reconnect };
}

const postsTo = (path: string) =>
  stub.requests.filter((r) => r.method === "POST" && r.url === path);

describe("createToolCaller", () => {
  it("uploads a tar-upload input to POST /upload when routed to a remote server", async () => {
    const { callTool } = caller({ remote: true });

    const out = await callTool("reinstall-app", { udid: "u", bundleId: "x", appPath });

    const uploads = postsTo("/upload");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.headers.authorization).toBe("Bearer tok");
    expect(uploads[0]!.body.length).toBeGreaterThan(0);

    const calls = postsTo("/tools/reinstall-app");
    expect(calls).toHaveLength(1);
    const sent = JSON.parse(calls[0]!.body) as { appPath: Record<string, unknown> };
    expect(sent.appPath.__argentFileInput).toBe(true);
    expect(sent.appPath.uploadId).toBe("u-1");
    expect(sent.appPath.contentHash).toMatch(/^[a-f0-9]{64}$/);

    expect(out).toEqual({ result: { reinstalled: true, bundleId: "x" } });
  });

  it("sends a path-only wrapper and no upload for a co-located session", async () => {
    const { callTool } = caller({ remote: false });

    await callTool("reinstall-app", { udid: "u", bundleId: "x", appPath });

    expect(postsTo("/upload")).toHaveLength(0);
    const sent = JSON.parse(postsTo("/tools/reinstall-app")[0]!.body) as {
      appPath: Record<string, unknown>;
    };
    expect(sent.appPath.__argentFileInput).toBe(true);
    expect(sent.appPath.path).toBe(appPath);
    expect(sent.appPath).not.toHaveProperty("uploadId");
    expect(sent.appPath).not.toHaveProperty("content");
  });

  it("never sends ARGENT_SESSION, also when its headers name no session", async () => {
    vi.stubEnv("ARGENT_SESSION", "host-job");
    const { callTool } = caller();

    await callTool("reinstall-app", { udid: "u", bundleId: "x", appPath });

    expect(postsTo("/tools/reinstall-app")[0]!.headers["x-argent-session"]).toBeUndefined();
  });

  it("refuses a relative project_root, since its cwd is where the editor started it", async () => {
    const { callTool } = caller();

    await expect(callTool("record", { project_root: "." })).rejects.toThrow(
      'project_root must be an absolute path (got ".")'
    );
    expect(postsTo("/tools/record")).toHaveLength(0);
  });

  it("refuses a relative e2e_test_path, since its cwd is where the editor started it", async () => {
    const { callTool } = caller();

    await expect(
      callTool("record", { e2e_test_path: ".argent/e2e/t.yaml", project_root: "/abs/proj" })
    ).rejects.toThrow('e2e_test_path must be an absolute path (got ".argent/e2e/t.yaml")');
    expect(postsTo("/tools/record")).toHaveLength(0);
  });

  it("refuses a routed call that lacks a required argument before it uploads", async () => {
    const { callTool } = caller({ remote: true });

    await expect(callTool("reinstall-app", { bundleId: "x", appPath })).rejects.toThrow(
      "`udid` is required (string) and was not provided. You sent: `bundleId`, `appPath`."
    );
    expect(postsTo("/upload")).toHaveLength(0);
    expect(postsTo("/tools/reinstall-app")).toHaveLength(0);
  });

  it("names a missing file input beside the other missing arguments", async () => {
    const { callTool } = caller({ remote: true });

    await expect(callTool("reinstall-app", { bundleId: "x" })).rejects.toThrow(
      "`udid` is required (string) and was not provided; `appPath` is required (string) and was not provided. You sent: `bundleId`."
    );
    expect(postsTo("/tools/reinstall-app")).toHaveLength(0);
  });

  it("leaves a missing argument of a co-located call to the tool-server", async () => {
    const { callTool } = caller({ remote: false });

    await callTool("reinstall-app", { bundleId: "x", appPath });

    expect(postsTo("/tools/reinstall-app")).toHaveLength(1);
  });

  it("inlines a file input's content only when routed to a remote server", async () => {
    const flowPath = join(TEST_HOME, "login.yaml");
    writeFileSync(flowPath, "steps: []\n");

    await caller({ remote: true }).callTool("run-flow", { flow_path: flowPath });
    await caller({ remote: false }).callTool("run-flow", { flow_path: flowPath });

    const [routed, local] = postsTo("/tools/run-flow").map(
      (r) => (JSON.parse(r.body) as { flow_path: Record<string, unknown> }).flow_path
    );
    expect(routed).toMatchObject({ __argentFileInput: true, path: flowPath });
    expect(Buffer.from(routed!.content as string, "base64").toString("utf8")).toBe("steps: []\n");
    expect(local).toMatchObject({ __argentFileInput: true, path: flowPath });
    expect(local).not.toHaveProperty("content");
  });

  it("takes the file rules from the startup routing, not from the link config of the moment", async () => {
    // `argent unlink` after startup: still routed, so the call still uploads.
    vi.stubEnv("ARGENT_TOOLS_URL", "");
    await caller({ remote: true }).callTool("reinstall-app", { udid: "u", bundleId: "x", appPath });
    expect(postsTo("/upload")).toHaveLength(1);

    // `argent link` after startup: still local, so the call still reads in place.
    vi.stubEnv("ARGENT_TOOLS_URL", stub.url);
    await caller({ remote: false }).callTool("reinstall-app", {
      udid: "u",
      bundleId: "x",
      appPath,
    });
    expect(postsTo("/upload")).toHaveLength(1);
    const wrappers = postsTo("/tools/reinstall-app").map(
      (r) => (JSON.parse(r.body) as { appPath: Record<string, unknown> }).appPath
    );
    expect(wrappers[0]).toHaveProperty("uploadId");
    expect(wrappers[1]).not.toHaveProperty("uploadId");
  });

  it("adds the auth header and the extra headers to the listing and the tool call", async () => {
    const { fetchTools, callTool } = caller();

    const tools = await fetchTools();
    await callTool("hinted", {});

    expect(tools.map((t) => t.name)).toContain("hinted");
    for (const r of [
      ...stub.requests.filter((r) => r.url === "/tools"),
      ...postsTo("/tools/hinted"),
    ]) {
      expect(r.headers.authorization).toBe("Bearer tok");
      expect(r.headers["x-argent-ai-client"]).toBe("test");
    }
  });

  it("declares the per-attempt timeout as the call's deadline", async () => {
    const { callTool } = caller({ fetchTimeoutMs: 2_000 });

    await callTool("hinted", {});

    expect(postsTo("/tools/hinted")[0]!.headers["x-argent-deadline-ms"]).toBe("2000");
  });

  it("declares the deadline of a withDeadline signal when it comes first", async () => {
    const { callTool } = caller({ fetchTimeoutMs: 2_000 });
    const open = new AbortController().signal;

    await withDeadline(open, 500, (signal) => callTool("hinted", {}, { signal }));
    await withDeadline(open, 60_000, (signal) => callTool("hinted", {}, { signal }));

    const [first, second] = postsTo("/tools/hinted").map((r) =>
      Number(r.headers["x-argent-deadline-ms"])
    );
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(500);
    expect(second).toBe(2_000);
  });

  it("declares a deadline that passed before its timer fired as 1 ms", async () => {
    const sent: Headers[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        sent.push(new Headers(init?.headers));
        return new Response("{}");
      })
    );
    try {
      await withDeadline(new AbortController().signal, 1, async (signal) => {
        // Blocks the event loop past the deadline, so the timeout has not fired yet.
        const until = performance.now() + 5;
        while (performance.now() < until);
        await fetchWithReconnect(
          () => `${stub.url}/tools/fast`,
          async () => {},
          {
            init: { signal },
            fetchTimeoutMs: null,
          }
        );
      });
      expect(sent[0]!.get("x-argent-deadline-ms")).toBe("1");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps fetch's own 300 s for a longRunning tool without a withDeadline signal", async () => {
    const { callTool } = caller();

    await callTool("slow", {}, { signal: AbortSignal.timeout(5_000) });
    await withDeadline(new AbortController().signal, 5_000, (signal) =>
      callTool("slow", {}, { signal })
    );

    const [plain, declared] = postsTo("/tools/slow");
    expect(plain!.headers["x-argent-deadline-ms"]).toBe("300000");
    expect(Number(declared!.headers["x-argent-deadline-ms"])).toBeLessThanOrEqual(5_000);
  });

  it("declares fetch's own 300 s when the per-attempt timeout is longer", async () => {
    const { callTool } = caller({ fetchTimeoutMs: 600_000 });

    await callTool("hinted", {});

    expect(postsTo("/tools/hinted")[0]!.headers["x-argent-deadline-ms"]).toBe("300000");
  });

  it("disables the per-attempt timeout for a longRunning tool", async () => {
    // The stub answers `slow` after 80 ms, past this per-attempt timeout.
    const { callTool, reconnect } = caller({ fetchTimeoutMs: 40 });

    await expect(callTool("slow", {})).resolves.toEqual({ result: { ok: true } });
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("stops a call at the caller's signal, without a retry", async () => {
    // `slow` is longRunning, so only the signal can end the call before the
    // stub answers it after 80 ms.
    const { callTool, reconnect } = caller();
    const controller = new AbortController();

    const pending = callTool("slow", {}, { signal: controller.signal });
    await vi.waitFor(() => expect(postsTo("/tools/slow")).toHaveLength(1), { interval: 5 });
    controller.abort();

    await expect(pending).rejects.toThrow("aborted");
    expect(postsTo("/tools/slow")).toHaveLength(1);
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("stops waiting for a reconnect at the caller's signal", async () => {
    // `fast` drops its first connection. A local reconnect can wait seconds
    // for a new tool-server; this one never ends.
    const { callTool, reconnect } = caller({ reconnect: vi.fn(() => new Promise<void>(() => {})) });

    await expect(callTool("fast", {}, { signal: AbortSignal.timeout(100) })).rejects.toThrow(
      "aborted"
    );
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(postsTo("/tools/fast")).toHaveLength(1);
  });

  it("retries the request and calls reconnect after the first failure", async () => {
    const { callTool, reconnect } = caller();

    await expect(callTool("fast", {})).resolves.toEqual({ result: { n: 2 } });
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(postsTo("/tools/fast")).toHaveLength(2);
  });

  it("sends a retry to the handle a reconnect installed, with its token", async () => {
    const second = await startStub({ dropFirst: [] });
    try {
      let handle = { url: stub.url, token: "tok" };
      const { callTool, reconnect } = caller({
        getHandle: () => handle,
        reconnect: vi.fn(async () => {
          handle = { url: second.url, token: "tok2" };
        }),
      });

      // `fast` drops the first connection, which lands on the first server.
      await expect(callTool("fast", {})).resolves.toEqual({ result: { n: 1 } });
      expect(reconnect).toHaveBeenCalledTimes(1);
      expect(postsTo("/tools/fast")).toHaveLength(1);
      const retried = second.requests.filter((r) => r.url === "/tools/fast");
      expect(retried).toHaveLength(1);
      expect(retried[0]!.headers.authorization).toBe("Bearer tok2");
    } finally {
      await second.close();
    }
  });

  it("returns the server error text for a non-2xx status without a retry", async () => {
    const { callTool, reconnect } = caller();

    await expect(callTool("reject", {})).rejects.toThrow("nope");
    expect(postsTo("/tools/reject")).toHaveLength(1);
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("aborts an ordinary tool after fetchTimeoutMs and retries it", async () => {
    const { callTool, reconnect } = caller({ fetchTimeoutMs: 40 });

    // Without the timeout the 80 ms first answer would be the result (n: 1) and
    // nothing would reconnect. The retry count is not pinned: after an aborted
    // attempt, fetch can stall the next attempt on the reused keep-alive socket
    // until its own timeout, which costs one more attempt.
    const { result } = await callTool("slow-plain", {});
    const n = (result as { n: number }).n;
    expect(n).toBeGreaterThanOrEqual(2);
    expect(postsTo("/tools/slow-plain")).toHaveLength(n);
    expect(reconnect).toHaveBeenCalledTimes(1);
  });

  it("gives an ordinary tool a 30 s per-attempt timeout by default", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const headers = { "Content-Type": "application/json" };
        if (String(input).endsWith("/tools")) {
          return new Response(JSON.stringify(LISTING), { headers });
        }
        posts += 1;
        if (posts === 1) {
          signals.push(init!.signal!);
          return new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        return new Response(JSON.stringify({ data: { n: posts } }), { headers });
      })
    );
    try {
      const { callTool, reconnect } = caller({ fetchTimeoutMs: undefined });
      const pending = callTool("fast", {});

      await vi.advanceTimersByTimeAsync(29_999);
      expect(signals).toHaveLength(1);
      expect(signals[0]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals[0]!.aborted).toBe(true);

      await vi.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toEqual({ result: { n: 2 } });
      expect(reconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("waits for a call that carried an upload instead of aborting and sending it again", async () => {
    const slow = await startStub({ installMs: 80 });
    try {
      // The install outlasts this per-attempt timeout. A retry would name an
      // upload that the stub already consumed.
      const { callTool, reconnect } = caller({
        getHandle: () => ({ url: slow.url, token: "tok" }),
        remote: true,
        fetchTimeoutMs: 40,
      });

      await expect(
        callTool("reinstall-app", { udid: "u", bundleId: "x", appPath })
      ).resolves.toEqual({ result: { reinstalled: true, bundleId: "x" } });

      expect(slow.requests.filter((r) => r.url === "/upload")).toHaveLength(1);
      const calls = slow.requests.filter((r) => r.url === "/tools/reinstall-app");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.headers["x-argent-deadline-ms"]).toBe("300000");
      expect(reconnect).not.toHaveBeenCalled();
    } finally {
      await slow.close();
    }
  });

  it("ends a call that carried an upload when the caller cancels it", async () => {
    const slow = await startStub({ installMs: 3_000 });
    try {
      const { callTool } = caller({
        getHandle: () => ({ url: slow.url, token: "tok" }),
        remote: true,
      });
      const controller = new AbortController();
      const started = Date.now();

      const pending = callTool(
        "reinstall-app",
        { udid: "u", bundleId: "x", appPath },
        { signal: controller.signal }
      );
      await vi.waitFor(() =>
        expect(slow.requests.filter((r) => r.url === "/tools/reinstall-app")).toHaveLength(1)
      );
      controller.abort(new Error("stopped in the editor"));

      await expect(pending).rejects.toThrow("stopped in the editor");
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await slow.close();
    }
  });

  it("sends a call that carried an upload once, even when its connection drops", async () => {
    const dropping = await startStub({ dropFirst: ["/tools/reinstall-app"] });
    try {
      const { callTool, reconnect } = caller({
        getHandle: () => ({ url: dropping.url, token: "tok" }),
        remote: true,
      });

      // The stub consumed the upload before the connection dropped, so a
      // second attempt would only get "not found".
      await expect(
        callTool("reinstall-app", { udid: "u", bundleId: "x", appPath })
      ).rejects.toThrow("fetch failed");

      expect(dropping.requests.filter((r) => r.url === "/upload")).toHaveLength(1);
      expect(dropping.requests.filter((r) => r.url === "/tools/reinstall-app")).toHaveLength(1);
      expect(reconnect).not.toHaveBeenCalled();
    } finally {
      await dropping.close();
    }
  });

  it("names a tool-server URL without http:// at once, without a retry", async () => {
    for (const url of ["127.0.0.1:3001", "localhost:3001"]) {
      const { fetchTools, reconnect } = caller({ getHandle: () => ({ url, token: "" }) });

      await expect(fetchTools()).rejects.toThrow(
        `Failed to parse URL from ${url}/tools: expected an http:// or https:// URL`
      );
      expect(reconnect).not.toHaveBeenCalled();
    }
  });

  it("carries outputHint and note", async () => {
    const { callTool } = caller();

    await expect(callTool("hinted", {})).resolves.toEqual({
      result: { a: 1 },
      outputHint: "image",
      note: "n",
    });
  });
});
