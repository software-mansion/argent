/** Convert raw tool results into MCP content blocks (text / image). */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  materializeArtifacts,
  isArtifactHandle,
  type MaterializeContext,
} from "@argent/tools-client";

export type ContentBlock =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/**
 * Context for resolving artifact handles. Omitted ⇒ rendering falls back to the
 * legacy `{ url, path }` screenshot shape of older tool-servers.
 */
export type ContentContext = MaterializeContext;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function imageBlock(data: Buffer, mimeType: string): ContentBlock {
  return { type: "image", data: data.toString("base64"), mimeType };
}

// Without the signature check a 404 or an HTML error page would be base64'd
// and labelled `image/png`, which the model API rejects with "Image could not
// be processed" (issue #255).
//
// `file://` needs fs — Node's `fetch` only supports `http(s)://`, and the
// ios-remote screenshot transport writes PNGs to a temp dir under a `file://`
// URL.
async function fetchPngBytes(url: string, signal?: AbortSignal): Promise<Buffer | null> {
  try {
    let buf: Buffer;
    if (url.startsWith("file://")) {
      const { readFile } = await import("node:fs/promises");
      const { fileURLToPath } = await import("node:url");
      buf = await readFile(fileURLToPath(url));
    } else {
      const res = await fetch(url, { signal });
      if (!res.ok) return null;
      buf = Buffer.from(await res.arrayBuffer());
    }
    if (buf.length < PNG_SIGNATURE.length) return null;
    if (!buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
    return buf;
  } catch {
    return null;
  }
}

export async function toMcpContent(
  result: unknown,
  outputHint?: string,
  ctx?: ContentContext,
  args?: unknown
): Promise<ContentBlock[]> {
  // `includeImageInContext: false` asks for the saved-path text only — no inline image.
  const suppressImage = isRecord(args) && args.includeImageInContext === false;

  // Tools producing files (screenshots, profiler exports) return artifact
  // handles rather than host paths, so resolving them here works regardless of
  // where the tool-server runs.
  if (ctx) {
    const { result: rewritten, images } = await materializeArtifacts(result, ctx);

    if (outputHint === "image") {
      if (images.length > 0) {
        const saved: ContentBlock = {
          type: "text",
          text: await savedText(images[0]!.localPath, images[0]!.data, args),
        };
        if (suppressImage) return [saved];
        const blocks: ContentBlock[] = images.map((img) => imageBlock(img.data, img.mimeType));
        blocks.push(saved);
        return blocks;
      }
      // No image artifact — fall back to older tool-servers' `{ url, path }`.
      const legacy = await legacyImageContent(rewritten, suppressImage, ctx.signal);
      const out = requestedOut(args);
      if (!out) return legacy;
      const notSaved = `Could not save to ${out}: no image file came back, so any file already there is not this capture.`;
      return [...legacy, { type: "text", text: notSaved }];
    }

    const blocks: ContentBlock[] = [{ type: "text", text: stringifyForText(rewritten) }];
    // Surface any images that rode along on a non-image result.
    if (!suppressImage) for (const img of images) blocks.push(imageBlock(img.data, img.mimeType));
    return blocks;
  }

  if (outputHint === "image") {
    return legacyImageContent(result, suppressImage);
  }

  return [{ type: "text" as const, text: stringifyForText(result) }];
}

interface MacRunResult {
  report: string;
  images?: unknown[];
}

export function isMacRunResult(value: unknown): value is MacRunResult {
  return isRecord(value) && typeof value.report === "string";
}

/** The report of `mac-run` as plain text, then its pictures. */
export async function macRunToMcpContent(
  result: MacRunResult,
  ctx: ContentContext
): Promise<ContentBlock[]> {
  const { images } = await materializeArtifacts(result.images ?? [], ctx);
  return [
    { type: "text", text: escapeControlChars(result.report) },
    ...images.map((image) => imageBlock(image.data, image.mimeType)),
  ];
}

function requestedOut(args: unknown): string {
  return isRecord(args) && typeof args.out === "string" ? args.out.trim() : "";
}

async function savedText(scratchPath: string, data: Buffer, args: unknown): Promise<string> {
  const out = requestedOut(args);
  if (!out) return `Saved: ${scratchPath}`;
  // The tool-server accepts Windows-absolute paths, which are cwd-relative on POSIX.
  if (!isAbsolute(out)) {
    return `Saved: ${scratchPath}\nCould not save to ${out}: not an absolute path on this computer`;
  }
  try {
    // Not normalized: path.resolve treats `..` and a trailing separator unlike the kernel.
    await mkdir(dirname(out), { recursive: true });
    // A FIFO would block the write and a device would take the bytes.
    if ((await stat(out).catch(() => null))?.isFile() === false) {
      throw new Error("not a regular file");
    }
    await writeFile(out, data);
    return `Saved: ${out}`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return `Saved: ${scratchPath}\nCould not save to ${out}: ${reason}`;
  }
}

type TextBlock = Extract<ContentBlock, { type: "text" }>;

/**
 * Joins the blocks of a result that has no image into one text block, each
 * starting on a new line. Claude Code shows such a result as one string with
 * nothing between its blocks, which ran the tool result, the
 * unchanged-screenshot note, the element tree and its `Tree id` together. A
 * result with an image keeps its blocks, which reach the agent apart.
 */
export function joinTextOnlyContent(blocks: ContentBlock[]): ContentBlock[] {
  if (blocks.length < 2 || !blocks.every((b): b is TextBlock => b.type === "text")) return blocks;
  return [{ type: "text", text: blocks.map((b) => b.text).join("\n") }];
}

/**
 * Inline length past which containers break their entries onto separate lines
 * (without indentation), keeping lists and nested trees scannable without the
 * whitespace tax of pretty-printed JSON.
 */
const LINE_BREAK_THRESHOLD = 160;

function isJsonOmitted(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function isObjectWithoutToJson(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { toJSON?: unknown }).toJSON !== "function"
  );
}

function isMultilineText(value: unknown): value is string {
  return typeof value === "string" && value.includes("\n") && value.trim().length > 0;
}

interface FormattedNode {
  text: string;
  multiline: boolean;
}

interface ArrayFormatFrame {
  kind: "array";
  source: unknown[];
  nextIndex: number;
  items: FormattedNode[];
  hasStructured: boolean;
}

interface ObjectFormatFrame {
  kind: "object";
  source: Record<string, unknown>;
  entries: [string, unknown][];
  nextIndex: number;
  parts: Array<{ key: string; val: FormattedNode; structured: boolean }>;
  topLevel: boolean;
  pendingKey: string;
  pendingStructured: boolean;
}

type FormatFrame = ArrayFormatFrame | ObjectFormatFrame;

/**
 * Iterative single-pass compact JSON formatter that breaks long containers
 * across lines without indentation:
 * - Short values (<= LINE_BREAK_THRESHOLD) stay on one line.
 * - Arrays of objects/arrays put one item per line; scalar arrays stay inline.
 * - Leaf record objects (e.g. a network request row) stay on one line; top-level
 *   objects and containers holding large nested values break one entry per line.
 * Uses an explicit stack so deeply nested results (such as React fiber trees)
 * never overflow the JS call stack. Output is always valid JSON equivalent to
 * JSON.stringify(value ?? null).
 */
function formatJsonNode(rootValue: unknown, rootTopLevel: boolean): FormattedNode {
  const stack: FormatFrame[] = [];
  const ancestors = new Set<object>();

  const enter = (value: unknown, topLevel: boolean): FormattedNode | undefined => {
    if (isJsonOmitted(value)) return { text: "null", multiline: false };
    if (Array.isArray(value)) {
      if (value.length === 0) return { text: "[]", multiline: false };
      if (ancestors.has(value)) throw new TypeError("Converting circular structure to JSON");
      ancestors.add(value);
      stack.push({
        kind: "array",
        source: value,
        nextIndex: 0,
        items: [],
        hasStructured: false,
      });
      return undefined;
    }
    if (isObjectWithoutToJson(value)) {
      const entries = Object.entries(value).filter(([, v]) => !isJsonOmitted(v));
      if (entries.length === 0) return { text: "{}", multiline: false };
      if (ancestors.has(value)) throw new TypeError("Converting circular structure to JSON");
      ancestors.add(value);
      stack.push({
        kind: "object",
        source: value,
        entries,
        nextIndex: 0,
        parts: [],
        topLevel,
        pendingKey: "",
        pendingStructured: false,
      });
      return undefined;
    }
    return { text: JSON.stringify(value) ?? "null", multiline: false };
  };

  const rootLeaf = enter(rootValue, rootTopLevel);
  if (rootLeaf !== undefined) return rootLeaf;

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    let completed: FormattedNode;

    if (frame.kind === "array") {
      if (frame.nextIndex < frame.source.length) {
        const el = frame.source[frame.nextIndex++]!;
        if (el !== null && typeof el === "object") frame.hasStructured = true;
        const leaf = enter(el, false);
        if (leaf !== undefined) frame.items.push(leaf);
        continue;
      }
      stack.pop();
      ancestors.delete(frame.source);
      const anyMultiline = frame.items.some((item) => item.multiline);
      let flatLen = 2 + frame.items.length - 1;
      for (const item of frame.items) flatLen += item.text.length;
      completed =
        !anyMultiline && (flatLen <= LINE_BREAK_THRESHOLD || !frame.hasStructured)
          ? { text: `[${frame.items.map((i) => i.text).join(",")}]`, multiline: false }
          : { text: `[\n${frame.items.map((i) => i.text).join(",\n")}\n]`, multiline: true };
    } else {
      if (frame.nextIndex < frame.entries.length) {
        const [k, v] = frame.entries[frame.nextIndex++]!;
        const key = JSON.stringify(k);
        const structured = v !== null && typeof v === "object";
        const leaf = enter(v, false);
        if (leaf !== undefined) {
          frame.parts.push({ key, val: leaf, structured });
        } else {
          frame.pendingKey = key;
          frame.pendingStructured = structured;
        }
        continue;
      }
      stack.pop();
      ancestors.delete(frame.source);
      const anyMultiline = frame.parts.some((p) => p.val.multiline);
      const hasBigNested = frame.parts.some(
        (p) => p.val.multiline || (p.structured && p.val.text.length > LINE_BREAK_THRESHOLD)
      );
      let flatLen = 2 + frame.parts.length - 1;
      for (const p of frame.parts) flatLen += p.key.length + 1 + p.val.text.length;
      completed =
        !anyMultiline && (flatLen <= LINE_BREAK_THRESHOLD || (!frame.topLevel && !hasBigNested))
          ? {
              text: `{${frame.parts.map((p) => `${p.key}:${p.val.text}`).join(",")}}`,
              multiline: false,
            }
          : {
              text: `{\n${frame.parts.map((p) => `${p.key}:${p.val.text}`).join(",\n")}\n}`,
              multiline: true,
            };
    }

    const parent = stack[stack.length - 1];
    if (!parent) return completed;
    if (parent.kind === "array") {
      parent.items.push(completed);
    } else {
      parent.parts.push({
        key: parent.pendingKey,
        val: completed,
        structured: parent.pendingStructured,
      });
    }
  }

  return { text: "null", multiline: false };
}

// C0 control characters other than tab and newline, plus DEL and the C1 range.
// C1 holds the 8-bit CSI (U+009B). A reader cannot see these characters. A
// terminal that prints the result may also act on an escape sequence they form.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Write control characters as `\uXXXX`, as `JSON.stringify` does for C0. This is
 * for text sent without JSON escaping, such as a page label in an element tree.
 */
export function escapeControlChars(text: string): string {
  return text.replace(CONTROL_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function stringifyForText(value: unknown): string {
  return escapeControlChars(formatForText(value));
}

/**
 * Format a tool result for an MCP text block without wasting tokens on JSON
 * escaping or indentation while keeping structured data easy for models to read:
 * - Non-empty strings pass through raw (no quotes or `\n`/`\"` escaping).
 * - Objects with top-level multi-line text fields (e.g. `describe`'s
 *   `description`, profiler `report`) emit compact JSON metadata first — so
 *   warnings/paths stay at the top — followed by each multi-line field raw.
 * - Everything else uses compact line-broken JSON (`formatJsonNode`).
 * `stringifyForText` then escapes control characters in all three.
 */
function formatForText(value: unknown): string {
  if (typeof value === "string") {
    // Avoid emitting an empty MCP text block, which some model APIs reject.
    return value.length > 0 ? value : '""';
  }
  if (isObjectWithoutToJson(value)) {
    const entries = Object.entries(value).filter(([, v]) => !isJsonOmitted(v));
    const multiline = entries.filter(([, v]) => isMultilineText(v)) as [string, string][];
    if (multiline.length > 0) {
      const rest = Object.fromEntries(entries.filter(([, v]) => !isMultilineText(v)));
      const sections: string[] = [];
      if (Object.keys(rest).length > 0) {
        sections.push(formatJsonNode(rest, true).text);
      }
      for (const [k, v] of multiline) {
        sections.push(`${k}:\n${v}`);
      }
      return sections.join("\n\n");
    }
  }
  return formatJsonNode(value, true).text;
}

/**
 * Screenshot rendering for older tool-servers that return `{ url, path }`
 * instead of an artifact handle: fetch the media URL directly, validating it is
 * a real PNG (issue #255) before shipping it as an image.
 */
async function legacyImageContent(
  result: unknown,
  suppressImage: boolean,
  signal?: AbortSignal
): Promise<ContentBlock[]> {
  if (result && typeof result === "object" && "url" in result) {
    const r = result as { url: string; path?: string };
    if (suppressImage) {
      return [{ type: "text" as const, text: `Saved: ${r.path ?? ""}` }];
    }
    const buf = await fetchPngBytes(r.url, signal);
    if (buf) {
      return [imageBlock(buf, "image/png"), { type: "text", text: `Saved: ${r.path ?? ""}` }];
    }
    return [
      {
        type: "text" as const,
        text: `(Screenshot unavailable: no valid PNG at ${r.url}. Take a new screenshot.)`,
      },
    ];
  }
  return [{ type: "text", text: stringifyForText(result) }];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** `diffPath` / `contextDiffPath`: artifact handles now, raw host paths on older tool-servers. */
interface ScreenshotDiffResult {
  summary: string;
  diffPath?: unknown;
  contextDiffPath?: unknown;
}

export function isScreenshotDiffResult(value: unknown): value is ScreenshotDiffResult {
  if (!isRecord(value)) return false;
  return typeof value.summary === "string";
}

export async function screenshotDiffToMcpContent(
  result: ScreenshotDiffResult,
  ctx?: ContentContext
): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];

  // The context diff's bytes come back in `images` whether the file was already
  // on this machine or had to be downloaded from a remote tool-server.
  let contextDiffPath = result.contextDiffPath;
  let diffPath = result.diffPath;
  let materializedImages: { localPath: string; data: Buffer; mimeType: string }[] = [];
  if (ctx) {
    const { result: rewritten, images } = await materializeArtifacts(result, ctx);
    contextDiffPath = (rewritten as ScreenshotDiffResult).contextDiffPath;
    diffPath = (rewritten as ScreenshotDiffResult).diffPath;
    materializedImages = images;
  }

  if (typeof contextDiffPath === "string") {
    const fromMaterializer = materializedImages.find((img) => img.localPath === contextDiffPath);
    if (fromMaterializer) {
      blocks.push({
        type: "image" as const,
        data: fromMaterializer.data.toString("base64"),
        mimeType: fromMaterializer.mimeType,
      });
    } else {
      // Older tool-server: a raw host path the materializer passed through,
      // readable only when co-located.
      try {
        const buf = await readFile(contextDiffPath);
        blocks.push({
          type: "image" as const,
          data: buf.toString("base64"),
          mimeType: "image/png" as const,
        });
      } catch {
        // Image unavailable; the summary below still renders.
      }
    }
  }

  blocks.push({ type: "text" as const, text: result.summary });
  // The summary refers the agent to these fields by name; null ⇒ the fetch failed.
  const paths = [
    ["diffPath", diffPath],
    ["contextDiffPath", contextDiffPath],
  ] as const;
  for (const [key, value] of paths) {
    if (value === undefined) continue;
    const text = `${key}: ${typeof value === "string" ? value : "(unavailable)"}`;
    blocks.push({ type: "text", text });
  }
  return blocks;
}

type FlowStepResult = {
  index?: number;
  kind: string;
  status?: "pass" | "fail" | "skip" | "error";
  reason?: string;
  /**
   * The step passed, but the WAY it passed weakens it as proof; rendered as a
   * "⚠" suffix (see StepReport.warning in the tool-server's flow-run).
   */
  warning?: string;
  tool?: string;
  message?: string;
  result?: unknown;
  outputHint?: string;
  args?: unknown;
  flow?: string;
  /** Human-readable step target (selector / snapshot name), set by the runner. */
  target?: string;
  /**
   * Nesting depth: absent/0 at top level, +1 inside each nesting step (`when:`
   * guarded steps, `run:` fragment steps). Pre-depth tool-servers send none and
   * the report renders flat.
   */
  depth?: number;
  /**
   * Snapshot-step artifacts keyed by role (baseline/current/diff). Untrusted
   * wire data: a non-handle value renders as text or is skipped.
   */
  artifacts?: Record<string, unknown>;
  scriptLog?: string;
  scriptLogTruncated?: boolean;
  durationMs?: number;
  /** The step is from a `shutdown:` block, which runs after the test's steps. */
  shutdown?: boolean;
  /** Legacy field from pre-report flow-execute results. */
  error?: string;
};

export type FlowExecuteResult = {
  e2eTest?: string;
  /** The `e2eTest` of a tool-server that predates that field. */
  flow?: string;
  device?: string;
  executionPrerequisite?: string;
  ok?: boolean;
  /** A `shutdown:` step failed, so the run cleaned up only partly. */
  shutdownFailed?: boolean;
  passed?: number;
  failed?: number;
  skipped?: number;
  errored?: number;
  steps: FlowStepResult[];
  startedAt?: number;
  durationMs?: number;
  /**
   * The baselines a run over a link returned: each the path the client
   * wrote, or `{ path, error }` for one it could not write.
   */
  baselineWrites?: unknown[];
  /** A test of the same name that this one hides. */
  warning?: string;
};

const STATUS_GLYPH: Record<string, string> = {
  pass: "✓",
  fail: "✗",
  error: "✗",
  skip: "·",
};

/**
 * Display cap on the nesting indent — not a producer bound: the tool-server's
 * run-chain and per-file block-nesting limits accumulate, so legitimate depth
 * can exceed it and such steps keep the maximum indent. Depth is untrusted wire
 * data, so the cap also keeps a huge value out of `repeat()`.
 */
const MAX_RENDER_DEPTH = 20;

/** Indentation for a step's nesting depth; absent/invalid depth renders flat. */
function stepIndent(depth: unknown): string {
  if (typeof depth !== "number" || !Number.isInteger(depth) || depth <= 0) return "";
  return "  ".repeat(Math.min(depth, MAX_RENDER_DEPTH));
}

function durationSuffix(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return ` (${(tenths / 10).toFixed(1)}s)`;
  const seconds = Math.round(ms / 1000);
  return ` (${Math.floor(seconds / 60)}m ${seconds % 60}s)`;
}

function stepLabel(step: FlowStepResult): string {
  if (step.kind === "echo") return step.message ?? "";
  if (step.tool) return step.tool;
  // A run step's target is the as-written path — `run ios/login.yaml` and
  // `run android/login.yaml` must render distinctly, not as one stem.
  if (step.target) return `${step.kind} ${step.target}`;
  // A pre-target tool-server sends only the fragment stem, in `flow`.
  if (step.kind === "run") return `run ${step.flow ?? ""}`.trim();
  return step.kind;
}

/**
 * Unpack flow-execute's structured step report into MCP content blocks. Only
 * steps that carry a tool result surface their (image-bearing) content inline;
 * every other kind renders as a status line, with a `script` step's captured
 * output following it as a block of its own.
 */
export async function flowRunToMcpContent(
  result: FlowExecuteResult,
  ctx?: ContentContext
): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  const name = result.e2eTest ?? result.flow;

  if (result.executionPrerequisite) {
    blocks.push({ type: "text", text: `Prerequisite: ${result.executionPrerequisite}` });
  }

  blocks.push({
    type: "text",
    text: `Running e2e test "${name}"${result.device ? ` on ${result.device}` : ""} (${result.steps.length} steps)`,
  });
  if (typeof result.warning === "string")
    blocks.push({ type: "text", text: `⚠ ${result.warning}` });

  let inShutdown = false;
  for (let i = 0; i < result.steps.length; i++) {
    const step = result.steps[i]!;
    if (step.shutdown === true && !inShutdown) {
      inShutdown = true;
      blocks.push({ type: "text", text: "shutdown:" });
    }
    const num = step.index !== undefined ? step.index + 1 : i + 1;
    // Status-less results (older tool-servers) render without a glyph.
    const glyph = step.status ? `${STATUS_GLYPH[step.status] ?? "•"} ` : "";
    // `error` is the legacy spelling of `reason`.
    const reason = step.reason ?? step.error;
    // A reason can quote a multi-line error: its later lines stay indented
    // under the step, as its artifact lines are.
    const continued = `\n  ${stepIndent(step.depth)}`;
    const suffix = reason ? ` — ${String(reason).replaceAll("\n", continued)}` : "";
    const warning = step.warning ? ` ⚠ ${step.warning}` : "";
    const timing = step.kind === "echo" ? "" : durationSuffix(step.durationMs);
    blocks.push({
      type: "text",
      text: `[${num}] ${glyph}${stepIndent(step.depth)}${stepLabel(step)}${timing}${suffix}${warning}`,
    });

    const scriptLog = typeof step.scriptLog === "string" ? step.scriptLog : "";
    const scriptLogTruncated = step.scriptLogTruncated === true;
    if (scriptLog || scriptLogTruncated) {
      const parts = [`${stepIndent(step.depth)}script output:`];
      if (scriptLog) parts.push(scriptLog.endsWith("\n") ? scriptLog.slice(0, -1) : scriptLog);
      if (scriptLogTruncated) parts.push("… output truncated");
      blocks.push({ type: "text", text: parts.join("\n") });
    }

    if (step.result !== undefined) {
      // Step args come from the flow file, whose `out` must not write on this machine.
      const renderArgs = isRecord(step.args)
        ? { includeImageInContext: step.args.includeImageInContext }
        : undefined;
      blocks.push(...(await toMcpContent(step.result, step.outputHint, ctx, renderArgs)));
    }

    // Snapshot steps carry artifacts instead of a result.
    if (isRecord(step.artifacts)) {
      blocks.push(...(await stepArtifactBlocks(step.artifacts, step.status, ctx, step.depth)));
    }
  }

  // A baseline the run reports written but this client could not store:
  // the step passed, the file is not there.
  for (const write of result.baselineWrites ?? []) {
    const { path, error } = (isRecord(write) ? write : {}) as { path?: unknown; error?: unknown };
    if (typeof path === "string" && typeof error === "string") {
      blocks.push({ type: "text", text: `✗ baseline not written: ${path}: ${error}` });
    }
  }

  if (result.shutdownFailed === true) {
    blocks.push({
      type: "text",
      text: "⚠ shutdown did not finish: a shutdown step failed, so the run may have left state behind.",
    });
  }

  if (result.ok !== undefined) {
    // Echo steps are narration and go uncounted, so an all-echo flow counts
    // nothing — say so rather than reporting four zeros on a passing run.
    const counted =
      (result.passed ?? 0) + (result.failed ?? 0) + (result.errored ?? 0) + (result.skipped ?? 0);
    const note = result.ok && counted === 0 ? " (no test steps)" : "";
    blocks.push({
      type: "text",
      text: `${result.ok ? "PASS" : "FAIL"} — ${result.passed ?? 0} passed, ${result.failed ?? 0} failed, ${result.errored ?? 0} errored, ${result.skipped ?? 0} skipped${note}${durationSuffix(result.durationMs)}`,
    });
  } else {
    blocks.push({ type: "text", text: `E2E test "${name}" complete.` });
  }
  return blocks;
}

/**
 * One text block listing a step's artifacts, plus the annotated diff image
 * inline when the step failed — otherwise the agent cannot see WHAT differed.
 * Only that diff is materialized; baseline and current are full-res PNGs nobody
 * renders, so their handles print as paths without pulling bytes over the wire.
 * Lines carry the step's depth indent so they stay attached to a nested step's
 * label, matching the CLI renderer.
 */
async function stepArtifactBlocks(
  artifacts: Record<string, unknown>,
  status: string | undefined,
  ctx?: ContentContext,
  depth?: number
): Promise<ContentBlock[]> {
  const failed = status === "fail" || status === "error";
  const entries: [string, string][] = [];
  let diffImage: ContentBlock | undefined;

  for (const [k, v] of Object.entries(artifacts)) {
    if (ctx && failed && k === "diff" && isArtifactHandle(v)) {
      // Materialize so the inline image also works against a remote tool-server.
      const { result, images } = await materializeArtifacts(v, ctx);
      // null ⇒ the handle couldn't be fetched; say so, don't dangle a reference.
      entries.push([k, typeof result === "string" ? result : "(unavailable)"]);
      const img = images.find((i) => i.localPath === result);
      if (img) diffImage = imageBlock(img.data, img.mimeType);
    } else if (isArtifactHandle(v)) {
      entries.push([k, v.hostPath ?? v.filename]);
    } else if (typeof v === "string") {
      entries.push([k, v]);
    }
  }

  const indent = stepIndent(depth);
  const blocks: ContentBlock[] =
    entries.length > 0
      ? [{ type: "text", text: entries.map(([k, v]) => `  ${indent}${k}: ${v}`).join("\n") }]
      : [];
  if (diffImage) blocks.push(diffImage);
  return blocks;
}
