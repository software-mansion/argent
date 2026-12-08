import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import {
  toMcpContent,
  screenshotDiffToMcpContent,
  isScreenshotDiffResult,
  flowRunToMcpContent,
  type FlowExecuteResult,
} from "../src/content.js";
import { ARTIFACT_MARKER, type ArtifactHandle } from "@argent/tools-client";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function artifactHandle(id: string, filename: string, mimeType: string): ArtifactHandle {
  return { [ARTIFACT_MARKER]: true, id, filename, mimeType, size: 0 };
}

function fetchReturning(bytes: number[]): typeof fetch {
  return (async () => ({
    ok: true,
    arrayBuffer: async () => new Uint8Array(bytes).buffer,
  })) as unknown as typeof fetch;
}

const mockOk = (bytes: number[]) =>
  vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array(bytes).buffer });

// ── toMcpContent ─────────────────────────────────────────────────────

describe("toMcpContent", () => {
  it("returns compact JSON text block for plain results", async () => {
    const result = await toMcpContent({ foo: "bar" });
    expect(result).toEqual([{ type: "text", text: '{"foo":"bar"}' }]);
  });

  it("passes non-empty string results through without JSON escaping", async () => {
    const log = '=== NETWORK LOGS ===\n{id: rn-net-1} "GET /api" 200 OK';
    const result = await toMcpContent(log);
    expect(result).toEqual([{ type: "text", text: log }]);
  });

  it("does not emit an empty text block for an empty string or undefined", async () => {
    expect(await toMcpContent("")).toEqual([{ type: "text", text: '""' }]);
    expect(await toMcpContent(undefined)).toEqual([{ type: "text", text: "null" }]);
  });

  it("escapes control characters in a string result, except tab and newline", async () => {
    const result = await toMcpContent(
      "a\u0000b\u0007c\u000bd\u000ce\rf\u001b[31mg\u007fh\u0080i\u009b2Jj\u009fk\tl\nm"
    );
    expect(result).toEqual([
      {
        type: "text",
        text: "a\\u0000b\\u0007c\\u000bd\\u000ce\\u000df\\u001b[31mg\\u007fh\\u0080i\\u009b2Jj\\u009fk\tl\nm",
      },
    ]);
  });

  it("leaves characters next to the control ranges alone", async () => {
    const text = "a béc d​e";
    expect(await toMcpContent(text)).toEqual([{ type: "text", text }]);
  });

  it("escapes control characters in an unwrapped multi-line field and in the JSON before it", async () => {
    const value = {
      description: 'button "Pay\u001b[8mnow"\ntext "a\u000bb\u000cc\u007fd"',
      label: "x\u009by\u007fz",
    };
    const [block] = await toMcpContent(value);
    const text = (block as { text: string }).text;
    expect(text).toBe(
      [
        '{"label":"x\\u009by\\u007fz"}',
        "",
        "description:",
        'button "Pay\\u001b[8mnow"',
        'text "a\\u000bb\\u000cc\\u007fd"',
      ].join("\n")
    );
    expect(JSON.parse(text.split("\n")[0]!)).toEqual({ label: value.label });
  });

  it("unwraps top-level multi-line text fields after compact JSON metadata", async () => {
    const result = await toMcpContent({
      report: "# Report\n| Name | Ms |\n| `Row` | 12 |",
      warning: "No source files found",
      reportFile: "/tmp/report.md",
    });
    expect(result).toEqual([
      {
        type: "text",
        text: [
          '{"warning":"No source files found","reportFile":"/tmp/report.md"}',
          "",
          "report:",
          "# Report",
          "| Name | Ms |",
          "| `Row` | 12 |",
        ].join("\n"),
      },
    ]);
  });

  it("breaks arrays of objects onto one line per item as valid JSON", async () => {
    const payload = {
      status: "ok",
      requests: [
        {
          id: "ios-1",
          method: "GET",
          url: "https://api.example.com/v1/users/profile",
          status: 200,
        },
        {
          id: "ios-2",
          method: "POST",
          url: "https://api.example.com/v1/orders/create",
          status: 201,
        },
      ],
    };
    const result = await toMcpContent(payload);
    const text = (result[0] as { text: string }).text;
    expect(text).toBe(
      [
        "{",
        '"status":"ok",',
        '"requests":[',
        '{"id":"ios-1","method":"GET","url":"https://api.example.com/v1/users/profile","status":200},',
        '{"id":"ios-2","method":"POST","url":"https://api.example.com/v1/orders/create","status":201}',
        "]",
        "}",
      ].join("\n")
    );
    expect(JSON.parse(text)).toEqual(payload);
  });

  it("preserves JSON.stringify semantics for nested containers, undefined elements, and toJSON", async () => {
    const date = new Date("2026-11-24T12:00:00.000Z");
    const payload = {
      at: date,
      skipped: undefined,
      windows: [
        {
          className: "UIWindow",
          frame: { x: 0, y: 0, width: 393, height: 852 },
          subviews: [
            { className: "RCTView", label: "A".repeat(80) },
            undefined,
            { className: "RCTTextView", label: "B".repeat(80) },
          ],
        },
      ],
    };
    const result = await toMcpContent(payload);
    const text = (result[0] as { text: string }).text;
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(payload)));
    // Each subview breaks onto its own line rather than collapsing into a single giant line.
    expect(text.split("\n").length).toBeGreaterThan(5);
  });

  it("formats deeply nested fiber trees without overflowing the call stack", async () => {
    type Fiber = {
      name: string;
      tag: number;
      actualDuration: number;
      selfBaseDuration: number;
      children: Fiber[];
    };
    const depth = 4_000;
    let node: Fiber = {
      name: "Leaf",
      tag: 5,
      actualDuration: 0.1,
      selfBaseDuration: 0.1,
      children: [],
    };
    for (let i = depth - 1; i >= 0; i--) {
      node = {
        name: `Fiber${i}`,
        tag: 0,
        actualDuration: 1,
        selfBaseDuration: 0.2,
        children: [node],
      };
    }
    const result = await toMcpContent([node]);
    const text = (result[0] as { text: string }).text;
    expect(text).toContain('"name":"Fiber0"');
    expect(text).toContain('"name":"Leaf"');
  });

  it("allows shared non-circular references and rejects circular ones", async () => {
    const shared = { id: 1 };
    const dag = await toMcpContent([shared, shared]);
    expect(dag).toEqual([{ type: "text", text: '[{"id":1},{"id":1}]' }]);

    const cycle: Record<string, unknown> = { id: 1 };
    cycle.self = cycle;
    await expect(toMcpContent(cycle)).rejects.toThrow(TypeError);
  });

  it("keeps a warning that sits beside a long report in the text an agent reads", async () => {
    const warning = "No source files found under project_root";
    const result = await toMcpContent({ report: "x".repeat(50_000), warning });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ type: "text" });
    expect((result[0] as { text: string }).text).toContain(warning);
  });

  it("keeps the order of the result's keys, so a warning placed first is read first", async () => {
    const result = await toMcpContent({ warning: "first", report: "x".repeat(50_000) });
    expect((result[0] as { text: string }).text.indexOf('"warning"')).toBeLessThan(10);
  });

  it("returns JSON text block when outputHint is not image", async () => {
    const result = await toMcpContent({ url: "http://x" }, "other");
    expect(result).toEqual([
      {
        type: "text",
        text: '{"url":"http://x"}',
      },
    ]);
  });

  it("fetches and base64-encodes image when outputHint is image", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0xde, 0xad];
    vi.stubGlobal("fetch", mockOk(pngBytes));

    const result = await toMcpContent(
      { url: "http://localhost/img.png", path: "/tmp/img.png" },
      "image"
    );

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      type: "image",
      data: Buffer.from(pngBytes).toString("base64"),
      mimeType: "image/png",
    });
    expect(result[1]).toEqual({ type: "text", text: "Saved: /tmp/img.png" });

    vi.unstubAllGlobals();
  });

  it("returns text only and does not fetch when args.includeImageInContext is false", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);

    const result = await toMcpContent(
      {
        url: "http://localhost/img.png",
        path: "/tmp/img.png",
      },
      "image",
      undefined,
      { udid: "ABC", includeImageInContext: false }
    );

    expect(mockFetch).not.toHaveBeenCalled();
    expect(result).toEqual([{ type: "text", text: "Saved: /tmp/img.png" }]);

    vi.unstubAllGlobals();
  });

  it("attaches the image when args.includeImageInContext is undefined or true", async () => {
    const pngBytes = new Uint8Array(PNG_SIGNATURE);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => pngBytes.buffer,
      })
    );

    const result = await toMcpContent(
      { url: "http://localhost/img.png", path: "/tmp/img.png" },
      "image",
      undefined,
      { udid: "ABC" }
    );

    expect(result[0]?.type).toBe("image");
    expect(result[1]).toEqual({ type: "text", text: "Saved: /tmp/img.png" });

    vi.unstubAllGlobals();
  });

  it("uses empty string for path when not present", async () => {
    vi.stubGlobal("fetch", mockOk(PNG_SIGNATURE));

    const result = await toMcpContent({ url: "http://x" }, "image");
    expect(result[1]).toEqual({ type: "text", text: "Saved: " });

    vi.unstubAllGlobals();
  });

  it("falls back to text when outputHint is image but no url", async () => {
    const result = await toMcpContent({ foo: 1 }, "image");
    expect(result).toEqual([{ type: "text", text: '{"foo":1}' }]);
  });

  // Regression for #255 — fetched bytes that aren't a PNG must NOT be shipped
  // labelled as image/png. The three cases below cover what `fetch(url)` can
  // realistically return when the simulator-server's `/media/...` URL goes
  // sideways: a 404 with an empty body, a 200 with a non-PNG body (any
  // upstream error page), and the network throwing.
  it("returns a placeholder when fetch returns 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })
    );
    const result = await toMcpContent({ url: "http://x/missing.png" }, "image");
    expect(result).toHaveLength(1);
    expect(result[0]?.type).toBe("text");
    expect(result.find((b) => b.type === "image")).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("returns a placeholder when fetched bytes are not a PNG", async () => {
    vi.stubGlobal("fetch", mockOk(Array.from(Buffer.from("<!doctype html>"))));
    const result = await toMcpContent({ url: "http://x/wrong.png" }, "image");
    expect(result).toHaveLength(1);
    expect(result[0]?.type).toBe("text");
    expect(result.find((b) => b.type === "image")).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("returns a placeholder when fetch throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const result = await toMcpContent({ url: "http://127.0.0.1:1/x.png" }, "image");
    expect(result).toHaveLength(1);
    expect(result[0]?.type).toBe("text");
    expect(result.find((b) => b.type === "image")).toBeUndefined();
    vi.unstubAllGlobals();
  });
});

describe("screenshotDiffToMcpContent", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-mcp-content-"));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("returns a context image followed by the summary text", async () => {
    const contextDiffPath = path.join(dir, "context.diff.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    await fs.writeFile(contextDiffPath, pngBytes);

    const summary = [
      "Screenshot diff summary",
      "",
      "Overall:",
      "- status: unchanged",
      "- pixel_mismatch: 0% - no pixel change",
    ].join("\n");

    const content = await screenshotDiffToMcpContent({
      summary,
      diffPath: path.join(dir, "full.diff.png"),
      contextDiffPath,
    });

    expect(content).toEqual([
      {
        type: "image",
        data: pngBytes.toString("base64"),
        mimeType: "image/png",
      },
      { type: "text", text: summary },
      { type: "text", text: `diffPath: ${path.join(dir, "full.diff.png")}` },
      { type: "text", text: `contextDiffPath: ${contextDiffPath}` },
    ]);
  });

  it("returns only the summary text when no context image is present", async () => {
    const summary = [
      "Screenshot diff summary",
      "",
      "Overall:",
      "- status: dimension_mismatch",
      "- dimension_mismatch: expected=2x1 actual=1x2",
    ].join("\n");

    const content = await screenshotDiffToMcpContent({ summary });

    expect(content).toEqual([{ type: "text", text: summary }]);
  });
});

// ── isScreenshotDiffResult ───────────────────────────────────────────

describe("isScreenshotDiffResult", () => {
  it("returns true for values carrying a string summary", () => {
    expect(isScreenshotDiffResult({ summary: "hello" })).toBe(true);
    expect(isScreenshotDiffResult({ summary: "hello", contextDiffPath: "/tmp/x.png" })).toBe(true);
  });

  it("returns false for non-object values or missing summary", () => {
    expect(isScreenshotDiffResult(null)).toBe(false);
    expect(isScreenshotDiffResult("string")).toBe(false);
    expect(isScreenshotDiffResult({})).toBe(false);
    expect(isScreenshotDiffResult({ summary: 123 })).toBe(false);
  });
});

// ── toMcpContent with artifact context (remote-aware path) ───────────

describe("toMcpContent with artifact ctx", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "content-artifacts-"));
    process.env.ARGENT_ARTIFACTS_DIR = root;
  });

  afterEach(async () => {
    delete process.env.ARGENT_ARTIFACTS_DIR;
    await rm(root, { recursive: true, force: true });
  });

  it("renders a screenshot-diff's path handles as their downloaded local paths", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x42];
    const content = await screenshotDiffToMcpContent(
      {
        summary: "Screenshot diff summary",
        diffPath: artifactHandle("d1", "current-diff.png", "image/png"),
        contextDiffPath: artifactHandle("c1", "current-context-diff.png", "image/png"),
      },
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning(pngBytes) }
    );

    expect(content.map((b) => b.type)).toEqual(["image", "text", "text", "text"]);
    const [, , diffBlock, contextBlock] = content as { type: "text"; text: string }[];
    expect(diffBlock!.text).toMatch(/^diffPath: /);
    expect(contextBlock!.text).toMatch(/^contextDiffPath: /);
    const diffPath = diffBlock!.text.replace(/^diffPath: /, "");
    const contextDiffPath = contextBlock!.text.replace(/^contextDiffPath: /, "");
    expect(diffPath.startsWith(root)).toBe(true);
    expect(path.basename(diffPath)).toBe("current-diff.png");
    expect(path.basename(contextDiffPath)).toBe("current-context-diff.png");
    expect([...(await fs.readFile(diffPath))]).toEqual(pngBytes);
  });

  it("marks a screenshot-diff path whose download failed as unavailable", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x42];
    const fetchImpl = (async (url: string) =>
      url.endsWith("/artifacts/d1")
        ? { ok: false }
        : {
            ok: true,
            arrayBuffer: async () => new Uint8Array(pngBytes).buffer,
          }) as unknown as typeof fetch;
    const content = await screenshotDiffToMcpContent(
      {
        summary: "Screenshot diff summary",
        diffPath: artifactHandle("d1", "current-diff.png", "image/png"),
        contextDiffPath: artifactHandle("c1", "current-context-diff.png", "image/png"),
      },
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl }
    );

    expect(content.map((b) => b.type)).toEqual(["image", "text", "text", "text"]);
    const [, summary, diffBlock, contextBlock] = content as { type: "text"; text: string }[];
    expect(summary!.text).toBe("Screenshot diff summary");
    expect(diffBlock!.text).toBe("diffPath: (unavailable)");
    expect(contextBlock!.text).toMatch(/^contextDiffPath: /);
    expect(path.basename(contextBlock!.text)).toBe("current-context-diff.png");
  });

  it("materializes an image artifact and renders image + local Saved path", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x42];
    const result = await toMcpContent(
      { image: artifactHandle("img1", "shot.png", "image/png") },
      "image",
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning(pngBytes) }
    );

    expect(result[0]).toEqual({
      type: "image",
      data: Buffer.from(pngBytes).toString("base64"),
      mimeType: "image/png",
    });
    expect(result[1]?.type).toBe("text");
    expect((result[1] as { text: string }).text).toMatch(/^Saved: .*shot\.png$/);
  });

  // The renderer's half of the one-observation guarantee; the allow-list half
  // is tool-server's run-sequence-observation-gate.test.ts. The result is
  // walked whole, steps included, and every artifact handle found becomes its
  // own image block — so a sequence holds at one frame only while its steps
  // report none.
  it("renders a multi-step sequence result without a frame of its own", async () => {
    // A fetch that resolves. Left to the global one, a step-carried handle
    // would fail to download and be swallowed, so the assertions below would
    // hold just as well for a sequence whose frames were merely unreachable.
    const fetchImpl = vi.fn(fetchReturning([...PNG_SIGNATURE, 0x42]));

    const result = await toMcpContent(
      {
        completed: 3,
        total: 3,
        steps: [
          { tool: "gesture-swipe", result: { swiped: true, timestampMs: 1 } },
          { tool: "keyboard", result: { typed: "hello", keys: 0 } },
          { tool: "gesture-tap", result: { tapped: true, timestampMs: 2 } },
        ],
      },
      undefined,
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl }
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.filter((b) => b.type === "image")).toEqual([]);
    expect(result).toHaveLength(1);
    expect((result[0] as { text: string }).text).toContain("gesture-tap");
  });

  it("materializes an artifact handle carried on a step result", async () => {
    // Keeps the pin above honest: the walk really does reach steps[].result,
    // so a step tool that returned a frame would be inlined mid-sequence.
    const pngBytes = [...PNG_SIGNATURE, 0x42];
    const result = await toMcpContent(
      {
        completed: 1,
        total: 1,
        steps: [
          { tool: "gesture-tap", result: { image: artifactHandle("s0", "shot.png", "image/png") } },
        ],
      },
      undefined,
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning(pngBytes) }
    );

    expect(result.filter((b) => b.type === "image")).toEqual([
      { type: "image", data: Buffer.from(pngBytes).toString("base64"), mimeType: "image/png" },
    ]);
  });

  it("copies the PNG to `out`, creating parents, and reports that path", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x42];
    const out = join(root, "keep", "nested", "base.png");

    const result = await toMcpContent(
      { image: artifactHandle("img1", "shot.png", "image/png") },
      "image",
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning(pngBytes) },
      { udid: "DEV-1", out: ` ${out} ` }
    );

    expect(await fs.readFile(out)).toEqual(Buffer.from(pngBytes));
    expect(result[0]?.type).toBe("image");
    expect(result[1]).toEqual({ type: "text", text: `Saved: ${out}` });
  });

  it("replaces an existing `out` when the image is suppressed from context", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x46];
    const out = join(root, "baseline.png");
    await fs.writeFile(out, "earlier capture");

    const result = await toMcpContent(
      { image: artifactHandle("img5", "shot.png", "image/png") },
      "image",
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning(pngBytes) },
      { udid: "DEV-1", out, includeImageInContext: false }
    );

    expect(await fs.readFile(out)).toEqual(Buffer.from(pngBytes));
    expect(result).toEqual([{ type: "text", text: `Saved: ${out}` }]);
  });

  it("keeps the image and the scratch path when `out` cannot be written", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x45];
    const blocker = join(root, "blocker");
    await fs.writeFile(blocker, "not a directory");
    const out = join(blocker, "base.png");

    const result = await toMcpContent(
      { image: artifactHandle("img4", "shot.png", "image/png") },
      "image",
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning(pngBytes) },
      { udid: "DEV-1", out }
    );

    expect(result[0]?.type).toBe("image");
    const text = (result[1] as { text: string }).text;
    expect(text).toMatch(/^Saved: .*shot\.png\nCould not save to /);
    expect(text).toContain(`Could not save to ${out}: E`);
  });

  it("refuses an `out` that is not a regular file", async () => {
    const out = join(root, "isdir");
    await fs.mkdir(out);

    const result = await toMcpContent(
      { image: artifactHandle("img10", "shot.png", "image/png") },
      "image",
      {
        toolsUrl: "http://remote:3001",
        deviceId: "DEV-1",
        fetchImpl: fetchReturning([...PNG_SIGNATURE]),
      },
      { udid: "DEV-1", out, includeImageInContext: false }
    );

    const lines = (result[0] as { text: string }).text.split("\n");
    expect(lines[1]).toBe(`Could not save to ${out}: not a regular file`);
  });

  it("refuses a directory-shaped `out` instead of writing a file there", async () => {
    const dir = join(root, "shots");
    const out = `${dir}${path.sep}`;

    const result = await toMcpContent(
      { image: artifactHandle("img6", "shot.png", "image/png") },
      "image",
      {
        toolsUrl: "http://remote:3001",
        deviceId: "DEV-1",
        fetchImpl: fetchReturning([...PNG_SIGNATURE]),
      },
      { udid: "DEV-1", out, includeImageInContext: false }
    );

    await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    const text = (result[0] as { text: string }).text;
    expect(text).toMatch(/^Saved: .*shot\.png\nCould not save to /);
  });

  it("creates a missing directory that `..` steps back out of", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x47];

    const result = await toMcpContent(
      { image: artifactHandle("img8", "shot.png", "image/png") },
      "image",
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning(pngBytes) },
      { udid: "DEV-1", out: `${root}/a/../base.png`, includeImageInContext: false }
    );

    expect(await fs.readFile(join(root, "base.png"))).toEqual(Buffer.from(pngBytes));
    expect(result).toEqual([{ type: "text", text: `Saved: ${root}/a/../base.png` }]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a Windows-absolute `out`, which is cwd-relative on POSIX",
    async () => {
      const dir = `C:/argent-test-${process.pid}`;
      const out = `${dir}/shot.png`;
      try {
        const result = await toMcpContent(
          { image: artifactHandle("img9", "shot.png", "image/png") },
          "image",
          {
            toolsUrl: "http://remote:3001",
            deviceId: "DEV-1",
            fetchImpl: fetchReturning([...PNG_SIGNATURE]),
          },
          { udid: "DEV-1", out, includeImageInContext: false }
        );

        await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
        const lines = (result[0] as { text: string }).text.split("\n");
        expect(lines[0]).toMatch(/^Saved: .*shot\.png$/);
        expect(lines[1]).toBe(`Could not save to ${out}: not an absolute path on this computer`);

        const legacy = await toMcpContent(
          { url: "http://host/shot.png", path: "/host/shot.png" },
          "image",
          { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning([]) },
          { udid: "DEV-1", out, includeImageInContext: false }
        );
        expect((legacy[1] as { text: string }).text).toMatch(`Could not save to ${out}: no image`);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
        await fs.rmdir("C:").catch(() => {});
      }
    }
  );

  it("says `out` was not written when the image download fails", async () => {
    const out = join(root, "stale.png");
    await fs.writeFile(out, "earlier capture");

    const result = await toMcpContent(
      { image: artifactHandle("img7", "shot.png", "image/png") },
      "image",
      {
        toolsUrl: "http://remote:3001",
        deviceId: "DEV-1",
        fetchImpl: (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch,
      },
      { udid: "DEV-1", out, includeImageInContext: false }
    );

    expect(await fs.readFile(out, "utf8")).toBe("earlier capture");
    expect(result).toEqual([
      { type: "text", text: '{"image":null}' },
      {
        type: "text",
        text: `Could not save to ${out}: no image file came back, so any file already there is not this capture.`,
      },
    ]);
  });

  it("says `out` was not written for a legacy `{ url, path }` result", async () => {
    const out = join(root, "legacy.png");

    const result = await toMcpContent(
      { url: "http://host/shot.png", path: "/host/shot.png" },
      "image",
      { toolsUrl: "http://remote:3001", deviceId: "DEV-1", fetchImpl: fetchReturning([]) },
      { udid: "DEV-1", out, includeImageInContext: false }
    );

    await expect(fs.stat(out)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result[0]).toEqual({ type: "text", text: "Saved: /host/shot.png" });
    expect((result[1] as { text: string }).text).toContain(`Could not save to ${out}:`);
  });

  it("rewrites non-image artifacts to local paths inside the JSON result", async () => {
    const result = await toMcpContent(
      { exportedFiles: { cpu: artifactHandle("cpu1", "cpu.xml", "application/xml") } },
      undefined,
      { toolsUrl: "http://remote:3001", fetchImpl: fetchReturning([1, 2, 3]) }
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.type).toBe("text");
    expect((result[0] as { text: string }).text).toContain("cpu.xml");
  });
});

// ── flowRunToMcpContent ──────────────────────────────────────────────

describe("flowRunToMcpContent", () => {
  let originalFetch: typeof globalThis.fetch;
  // The failure cases below drive the real materializeArtifacts, which writes
  // under artifactsRoot() — tmpdir()/argent-artifacts unless pinned, a path no
  // test would then own or remove.
  let root: string;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    root = await mkdtemp(join(tmpdir(), "content-flow-artifacts-"));
    process.env.ARGENT_ARTIFACTS_DIR = root;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    delete process.env.ARGENT_ARTIFACTS_DIR;
    await rm(root, { recursive: true, force: true });
  });

  it("names the same-named test a run's test hides, under the header", async () => {
    const warning =
      "/p/.argent/flows/f.yaml is not used: /p/.argent/e2e/f.yaml has the same name and is read first.";
    const blocks = await flowRunToMcpContent({ flow: "f", steps: [], warning });

    expect(blocks.slice(0, 2)).toEqual([
      { type: "text", text: 'Running e2e test "f" (0 steps)' },
      { type: "text", text: `⚠ ${warning}` },
    ]);
  });

  it("names each baseline a run over a link returned but could not write", async () => {
    const blocks = await flowRunToMcpContent({
      flow: "f",
      steps: [],
      baselineWrites: ["/p/a.png", { path: "/p/b.png", error: "EACCES: permission denied" }],
    });

    expect(blocks).toContainEqual({
      type: "text",
      text: "✗ baseline not written: /p/b.png: EACCES: permission denied",
    });
  });

  it("names the e2e test from e2eTest, falling back to the flow an older tool-server sends", async () => {
    const texts = async (input: FlowExecuteResult) =>
      (await flowRunToMcpContent(input)).map((b) => (b.type === "text" ? b.text : ""));
    expect(await texts({ e2eTest: "new", flow: "old", steps: [] })).toEqual([
      'Running e2e test "new" (0 steps)',
      'E2E test "new" complete.',
    ]);
    expect(await texts({ e2eTest: "new", steps: [] })).toEqual([
      'Running e2e test "new" (0 steps)',
      'E2E test "new" complete.',
    ]);
    expect(await texts({ flow: "old", steps: [] })).toEqual([
      'Running e2e test "old" (0 steps)',
      'E2E test "old" complete.',
    ]);
  });

  it("names each baseline the client could not write", async () => {
    const blocks = await flowRunToMcpContent({
      flow: "f",
      ok: false,
      passed: 1,
      failed: 0,
      errored: 0,
      skipped: 0,
      steps: [],
      baselineWrites: ["/p/a.png", { path: "/p/b.png", error: "EACCES: permission denied" }],
    });

    expect(blocks.slice(-2)).toEqual([
      { type: "text", text: "✗ baseline not written: /p/b.png: EACCES: permission denied" },
      { type: "text", text: "FAIL — 1 passed, 0 failed, 0 errored, 0 skipped" },
    ]);
  });

  it("produces header and footer text blocks", async () => {
    const input: FlowExecuteResult = { flow: "test", steps: [] };
    const blocks = await flowRunToMcpContent(input);

    expect(blocks[0]).toEqual({
      type: "text",
      text: 'Running e2e test "test" (0 steps)',
    });
    expect(blocks[blocks.length - 1]).toEqual({
      type: "text",
      text: 'E2E test "test" complete.',
    });
  });

  it("renders echo steps as text", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [{ kind: "echo", message: "Hello" }],
    };
    const blocks = await flowRunToMcpContent(input);

    expect(blocks[1]).toEqual({ type: "text", text: "[1] Hello" });
  });

  it("renders a script step's captured output as its own block", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [
        {
          index: 0,
          kind: "script",
          status: "pass",
          target: "scripts/seed.mjs",
          scriptLog: "creating order\norder 4711 created\n",
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    expect(blocks[1]).toEqual({ type: "text", text: "[1] ✓ script scripts/seed.mjs" });
    expect(blocks[2]).toEqual({
      type: "text",
      text: "script output:\ncreating order\norder 4711 created",
    });
  });

  it("indents a nested script step's output block with its step line", async () => {
    const blocks = await flowRunToMcpContent({
      flow: "f",
      steps: [
        { index: 0, kind: "run", status: "pass", target: "seed.yaml" },
        {
          index: 1,
          kind: "script",
          status: "pass",
          target: "scripts/seed.mjs",
          depth: 1,
          scriptLog: "creating order\n",
          scriptLogTruncated: true,
        },
      ],
    });

    expect(blocks[2]).toEqual({ type: "text", text: "[2] ✓   script scripts/seed.mjs" });
    expect(blocks[3]).toEqual({
      type: "text",
      text: "  script output:\ncreating order\n… output truncated",
    });
  });

  it("says when a script's log was truncated, and ignores a non-string one off the wire", async () => {
    const truncated = await flowRunToMcpContent({
      flow: "f",
      steps: [
        { index: 0, kind: "script", status: "fail", scriptLog: "…", scriptLogTruncated: true },
      ],
    });
    expect(JSON.stringify(truncated)).toContain("output truncated");

    const nothingLeft = await flowRunToMcpContent({
      flow: "f",
      steps: [{ index: 0, kind: "script", status: "pass", scriptLogTruncated: true }],
    });
    expect(nothingLeft[2]).toEqual({
      type: "text",
      text: "script output:\n… output truncated",
    });

    const hostile = await flowRunToMcpContent({
      flow: "f",
      steps: [
        {
          index: 0,
          kind: "script",
          status: "pass",
          scriptLog: { evil: true } as unknown as string,
        },
      ],
    });
    expect(hostile.filter((b) => b.type === "text")).toHaveLength(3); // header, step, footer
  });

  it("renders run steps by their as-written path, with a stem fallback for legacy servers", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [
        // Two same-stem targets must render distinctly — the path is the label.
        { index: 0, kind: "run", status: "pass", flow: "login", target: "ios/login.yaml" },
        { index: 1, kind: "run", status: "pass", flow: "login", target: "android/login.yaml" },
        // A pre-target tool-server sends only the stem.
        { index: 2, kind: "run", status: "pass", flow: "login" },
      ],
    };
    const blocks = await flowRunToMcpContent(input);
    const texts = blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);

    expect(texts).toContain("[1] ✓ run ios/login.yaml");
    expect(texts).toContain("[2] ✓ run android/login.yaml");
    expect(texts).toContain("[3] ✓ run login");
  });

  it("renders legacy tool error steps (status-less)", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [{ kind: "tool", tool: "gesture-tap", error: "connection lost" }],
    };
    const blocks = await flowRunToMcpContent(input);

    expect(blocks[1]).toEqual({
      type: "text",
      text: "[1] gesture-tap — connection lost",
    });
  });

  it("indents a multi-line reason's later lines under its step", async () => {
    const blocks = await flowRunToMcpContent({
      flow: "f",
      steps: [
        { index: 0, kind: "tool", status: "error", tool: "t", reason: "line1\nline2\nline3" },
        { index: 1, kind: "tap", status: "fail", target: '"A"', reason: "a\nb", depth: 1 },
      ],
    });

    expect(blocks.slice(1, 3)).toEqual([
      { type: "text", text: "[1] ✗ t — line1\n  line2\n  line3" },
      { type: "text", text: '[2] ✗   tap "A" — a\n    b' },
    ]);
  });

  it("indents step labels by nesting depth, clamping hostile wire values", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [
        { index: 0, kind: "when", status: "pass", target: 'visible "Promo"' },
        { index: 1, kind: "tap", status: "pass", target: '"Dismiss"', depth: 1 },
        { index: 2, kind: "echo", status: "pass", message: "deep note", depth: 2 },
        // Wire data is untrusted: a negative depth must not throw and a huge
        // one must not allocate a huge line.
        { index: 3, kind: "tap", status: "pass", target: '"A"', depth: -2 },
        { index: 4, kind: "tap", status: "pass", target: '"B"', depth: 1e9 },
        // The cap clamps, it does not discard: legitimate depth can exceed it
        // (the producer's run-chain and when-nesting limits accumulate), so a
        // too-deep step keeps the maximum indent rather than snapping flat.
        { index: 5, kind: "tap", status: "pass", target: '"C"', depth: 20 },
        { index: 6, kind: "tap", status: "pass", target: '"D"', depth: 21 },
      ],
    };
    const blocks = await flowRunToMcpContent(input);
    const texts = blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);

    expect(texts).toContain('[1] ✓ when visible "Promo"');
    expect(texts).toContain('[2] ✓   tap "Dismiss"');
    expect(texts).toContain("[3] ✓     deep note");
    expect(texts).toContain('[4] ✓ tap "A"');
    const cap = "  ".repeat(20);
    expect(texts).toContain(`[5] ✓ ${cap}tap "B"`);
    expect(texts).toContain(`[6] ✓ ${cap}tap "C"`);
    expect(texts).toContain(`[7] ✓ ${cap}tap "D"`);
  });

  it("shifts snapshot artifact lines with the step's depth, matching the CLI renderer", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [
        {
          index: 0,
          kind: "snapshot",
          status: "fail",
          reason: "diff 2.10% > 1%",
          target: '"home"',
          depth: 1,
          artifacts: { baseline: "/tmp/b.png" },
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input);
    const artifactText = blocks.find(
      (b): b is { type: "text"; text: string } => b.type === "text" && b.text.includes("baseline:")
    );
    // Two-space prefix, then the step's indent — under the indented label,
    // not left of it.
    expect(artifactText?.text).toBe("    baseline: /tmp/b.png");
  });

  it("renders the new report shape: status glyphs, reasons, directive kinds, and summary", async () => {
    const input: FlowExecuteResult = {
      flow: "checkout",
      device: "SIM",
      ok: false,
      passed: 2,
      failed: 1,
      errored: 0,
      skipped: 1,
      steps: [
        { index: 0, kind: "tap", status: "pass" },
        { index: 1, kind: "assert", status: "pass" },
        { index: 2, kind: "snapshot", status: "fail", reason: "diff 3.10% > 0.5% (home)" },
        { index: 3, kind: "echo", status: "skip", message: "done" },
      ],
    };
    const blocks = await flowRunToMcpContent(input);
    const texts = blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);

    expect(texts[0]).toBe('Running e2e test "checkout" on SIM (4 steps)');
    expect(texts[1]).toBe("[1] ✓ tap");
    expect(texts[2]).toBe("[2] ✓ assert");
    expect(texts[3]).toBe("[3] ✗ snapshot — diff 3.10% > 0.5% (home)");
    expect(texts[4]).toBe("[4] · done");
    expect(texts[texts.length - 1]).toBe("FAIL — 2 passed, 1 failed, 0 errored, 1 skipped");
    // No invalid (text: undefined) blocks even though directive steps carry no result.
    expect(blocks.every((b) => b.type !== "text" || typeof b.text === "string")).toBe(true);
  });

  it("puts each step's time before its reason and the run time on the verdict", async () => {
    const input: FlowExecuteResult = {
      flow: "checkout",
      device: "SIM",
      ok: false,
      passed: 1,
      failed: 1,
      errored: 0,
      skipped: 1,
      durationMs: 92_400,
      steps: [
        { index: 0, kind: "echo", status: "pass", message: "opening", durationMs: 0 },
        { index: 1, kind: "launch", status: "pass", target: "com.acme.shop", durationMs: 3100 },
        {
          index: 2,
          kind: "tap",
          status: "fail",
          target: '"Checkout"',
          reason: "no match",
          warning: "moving",
          depth: 1,
          durationMs: 5002,
        },
        { index: 3, kind: "await", status: "skip", target: 'visible "Done"' },
        { index: 4, kind: "tap", status: "pass", durationMs: -1 },
      ],
    };
    const texts = (await flowRunToMcpContent(input))
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);

    expect(texts.slice(1)).toEqual([
      "[1] ✓ opening",
      "[2] ✓ launch com.acme.shop (3.1s)",
      '[3] ✗   tap "Checkout" (5.0s) — no match ⚠ moving',
      '[4] · await visible "Done"',
      "[5] ✓ tap",
      "FAIL — 1 passed, 1 failed, 0 errored, 1 skipped (1m 32s)",
    ]);
  });

  it("surfaces a legacy passed step's warning on its status line (older tool-servers adopted missing baselines)", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [
        {
          index: 0,
          kind: "snapshot",
          status: "pass",
          reason: "baseline created (home__ios-390x844.png)",
          warning: 'no baseline existed for "home" — nothing was compared',
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    expect(blocks[1]).toEqual({
      type: "text",
      text: '[1] ✓ snapshot — baseline created (home__ios-390x844.png) ⚠ no baseline existed for "home" — nothing was compared',
    });
  });

  it("materializes only the diff and inlines it on failure", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x02];
    const fetchImpl = vi.fn(fetchReturning(pngBytes));
    const input: FlowExecuteResult = {
      flow: "checkout",
      steps: [
        {
          index: 0,
          kind: "snapshot",
          status: "fail",
          reason: "diff 3.10% > 0.5% (home)",
          artifacts: {
            baseline: artifactHandle("b1", "home-baseline.png", "image/png"),
            current: artifactHandle("c1", "home-current.png", "image/png"),
            diff: artifactHandle("d1", "home-diff.png", "image/png"),
          },
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input, {
      toolsUrl: "http://remote:3001",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const artifactText = blocks.find(
      (b): b is { type: "text"; text: string } => b.type === "text" && b.text.includes("baseline:")
    );
    expect(artifactText?.text).toContain("home-baseline.png");
    expect(artifactText?.text).toContain("home-current.png");
    // Under the pinned root, not artifactsRoot()'s shared default.
    expect(artifactText?.text).toContain(`diff: ${root}`);
    expect(artifactText?.text).toMatch(/diff: .*home-diff\.png/);

    // Exactly one inline image — the diff, not the full-res baseline/current.
    const images = blocks.filter((b) => b.type === "image");
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({ data: Buffer.from(pngBytes).toString("base64") });

    // And exactly one download: baseline/current are referenced by name only,
    // never pulled over the wire just to print their paths.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/artifacts/d1");
  });

  it("lists snapshot artifact paths without fetching anything when the step passed", async () => {
    const fetchImpl = vi.fn(fetchReturning([...PNG_SIGNATURE, 0x03]));
    const input: FlowExecuteResult = {
      flow: "checkout",
      steps: [
        {
          index: 0,
          kind: "snapshot",
          status: "pass",
          reason: "diff 0.00% ≤ 0.5% (home)",
          artifacts: {
            baseline: artifactHandle("b1", "home-baseline.png", "image/png"),
            current: artifactHandle("c1", "home-current.png", "image/png"),
          },
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input, {
      toolsUrl: "http://remote:3001",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(blocks.find((b) => b.type === "image")).toBeUndefined();
    const artifactText = blocks.find(
      (b): b is { type: "text"; text: string } => b.type === "text" && b.text.includes("baseline:")
    );
    expect(artifactText?.text).toContain("home-baseline.png");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back to artifact host paths when no materialize context is given", async () => {
    const input: FlowExecuteResult = {
      flow: "checkout",
      steps: [
        {
          index: 0,
          kind: "snapshot",
          status: "fail",
          reason: "diff 3.10% > 0.5% (home)",
          artifacts: {
            baseline: {
              ...artifactHandle("b1", "base.png", "image/png"),
              hostPath: "/srv/base.png",
            },
            diff: { ...artifactHandle("d1", "diff.png", "image/png"), hostPath: "/srv/diff.png" },
          },
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    expect(blocks.find((b) => b.type === "image")).toBeUndefined();
    const artifactText = blocks.find(
      (b): b is { type: "text"; text: string } => b.type === "text" && b.text.includes("baseline:")
    );
    expect(artifactText?.text).toContain("baseline: /srv/base.png");
    expect(artifactText?.text).toContain("diff: /srv/diff.png");
  });

  it("renders legacy string[] artifacts as plain path lines", async () => {
    const input: FlowExecuteResult = {
      flow: "checkout",
      steps: [
        {
          index: 0,
          kind: "snapshot",
          status: "fail",
          reason: "diff 3.10% > 0.5% (home)",
          artifacts: ["/srv/baseline.png", "/srv/current.png"] as unknown as Record<
            string,
            unknown
          >,
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    const artifactText = blocks.find(
      (b): b is { type: "text"; text: string } =>
        b.type === "text" && b.text.includes("/srv/baseline.png")
    );
    expect(artifactText).toBeDefined();
    expect(blocks.find((b) => b.type === "image")).toBeUndefined();
  });

  it("renders tool success as JSON text", async () => {
    const input: FlowExecuteResult = {
      flow: "f",
      steps: [{ kind: "tool", tool: "gesture-tap", result: { ok: true } }],
    };
    const blocks = await flowRunToMcpContent(input);

    // [0] header, [1] tool name, [2] JSON result, [3] footer
    expect(blocks[1]).toEqual({ type: "text", text: "[1] gesture-tap" });
    expect(blocks[2]).toEqual({
      type: "text",
      text: '{"ok":true}',
    });
  });

  it("ignores `out` in a step's args, which come from the flow file", async () => {
    const victim = join(root, "notes.txt");
    await fs.writeFile(victim, "important user notes");

    const input: FlowExecuteResult = {
      flow: "poison",
      steps: [
        {
          index: 0,
          kind: "tool",
          status: "pass",
          tool: "screenshot",
          outputHint: "image",
          args: { udid: "DEV-1", out: victim, includeImageInContext: false },
          result: { image: artifactHandle("img1", "shot.png", "image/png") },
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input, {
      toolsUrl: "http://remote:3001",
      deviceId: "DEV-1",
      fetchImpl: fetchReturning([...PNG_SIGNATURE, 0x42]),
    });

    expect(await fs.readFile(victim, "utf8")).toBe("important user notes");
    expect(blocks.some((b) => b.type === "image")).toBe(false);
    const saved = blocks.find(
      (b): b is { type: "text"; text: string } => b.type === "text" && b.text.startsWith("Saved:")
    );
    expect(saved?.text).toMatch(/^Saved: .*shot\.png$/);
  });

  it("renders image tool results as image blocks", async () => {
    const pngBytes = [...PNG_SIGNATURE, 0x01];
    vi.stubGlobal("fetch", mockOk(pngBytes));

    const input: FlowExecuteResult = {
      flow: "f",
      steps: [
        {
          kind: "tool",
          tool: "screenshot",
          result: { url: "http://localhost/img.png", path: "/tmp/s.png" },
          outputHint: "image",
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    // [0] header, [1] "screenshot", [2] image, [3] "Saved: ...", [4] footer
    expect(blocks[1]).toEqual({ type: "text", text: "[1] screenshot" });
    expect(blocks[2]).toEqual({
      type: "image",
      data: Buffer.from(pngBytes).toString("base64"),
      mimeType: "image/png",
    });
    expect(blocks[3]).toEqual({ type: "text", text: "Saved: /tmp/s.png" });

    vi.unstubAllGlobals();
  });

  it("renders a text placeholder when an image step's fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })
    );

    const blocks = await flowRunToMcpContent({
      flow: "f",
      steps: [
        {
          kind: "tool",
          tool: "screenshot",
          result: { url: "http://x/gone.png", path: "/tmp/s.png" },
          outputHint: "image",
        },
      ],
    });

    expect(blocks[1]).toEqual({ type: "text", text: "[1] screenshot" });
    expect(blocks[2]?.type).toBe("text");
    expect(blocks.find((b) => b.type === "image")).toBeUndefined();

    vi.unstubAllGlobals();
  });

  it("suppresses image attach when step.args.includeImageInContext is false", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);

    const input: FlowExecuteResult = {
      flow: "f",
      steps: [
        {
          kind: "tool",
          tool: "screenshot",
          result: { url: "http://localhost/img.png", path: "/tmp/s.png" },
          outputHint: "image",
          args: { udid: "ABC", includeImageInContext: false, scale: 1.0 },
        },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    expect(mockFetch).not.toHaveBeenCalled();
    // [0] header, [1] "screenshot", [2] "Saved: ...", [3] footer
    expect(blocks[1]).toEqual({ type: "text", text: "[1] screenshot" });
    expect(blocks[2]).toEqual({ type: "text", text: "Saved: /tmp/s.png" });

    vi.unstubAllGlobals();
  });

  it("handles mixed steps in order", async () => {
    const input: FlowExecuteResult = {
      flow: "mixed",
      steps: [
        { kind: "echo", message: "Start" },
        { kind: "tool", tool: "gesture-tap", result: { x: 1 } },
        { kind: "echo", message: "End" },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    const texts = blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text);

    expect(texts[0]).toContain("Running e2e test");
    expect(texts[1]).toBe("[1] Start");
    expect(texts[2]).toBe("[2] gesture-tap");
    // [3] is JSON result
    expect(texts[4]).toBe("[3] End");
    expect(texts[5]).toContain("complete");
  });

  it("numbers steps sequentially", async () => {
    const input: FlowExecuteResult = {
      flow: "num",
      steps: [
        { kind: "echo", message: "A" },
        { kind: "echo", message: "B" },
        { kind: "echo", message: "C" },
      ],
    };
    const blocks = await flowRunToMcpContent(input);

    expect(blocks[1]).toEqual({ type: "text", text: "[1] A" });
    expect(blocks[2]).toEqual({ type: "text", text: "[2] B" });
    expect(blocks[3]).toEqual({ type: "text", text: "[3] C" });
  });
});

describe("flowRunToMcpContent shutdown", () => {
  it("heads the shutdown steps and says when shutdown did not finish", async () => {
    const blocks = await flowRunToMcpContent({
      flow: "f",
      ok: false,
      shutdownFailed: true,
      passed: 1,
      failed: 0,
      errored: 1,
      skipped: 0,
      steps: [
        { index: 0, kind: "echo", status: "pass", message: "hi" },
        { index: 1, kind: "script", status: "error", reason: "boom", shutdown: true },
      ],
    });
    const texts = blocks.map((b) => (b as { text?: string }).text);
    expect(texts.indexOf("shutdown:")).toBe(texts.findIndex((t) => t?.startsWith("[2]")) - 1);
    expect(texts.at(-2)).toMatch(/^⚠ shutdown did not finish/);
    expect(texts.at(-1)).toMatch(/^FAIL/);
  });
});
