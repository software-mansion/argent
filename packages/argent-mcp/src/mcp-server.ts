import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server";
import {
  canonicalToolId,
  assertPrivateArgentHome,
  ensureToolsServer,
  getResolvedToolsUrl,
  getDeviceIdFromArgs,
  type ToolsServerPaths,
} from "@argent/tools-client";
import {
  canonicalizeAiClient,
  FIRST_RUN_NOTICE,
  markFirstRunNoticeShown,
  shouldShowFirstRunNotice,
} from "@argent/telemetry";
import { argentHomeDir } from "@argent/configuration-core";
import {
  toMcpContent,
  flowRunToMcpContent,
  screenshotDiffToMcpContent,
  isScreenshotDiffResult,
  joinTextOnlyContent,
  type ContentContext,
  type ContentBlock,
  type FlowExecuteResult,
} from "./content.js";
import {
  autoScreenshotEnabled,
  containsSecretPlaceholder,
  getUdidFromArgs,
  shouldAutoScreenshot,
  getAutoScreenshotDelayMs,
  autoDescribeEnabled,
  shouldAutoDescribe,
  AUTO_DESCRIBE_HEADER,
  CAPTURE_TIMEOUT_MS,
  PROFILING_CAPTURE_SKIPPED_NOTE,
} from "./auto-capture.js";
import { createTreeMemory, describedTree, treeIdLine } from "./unchanged-tree.js";
import { createScreenshotMemory, screenshotIdLine } from "./unchanged-screenshot.js";
import { toMcpToolList } from "./tool-mapping.js";
import { listDevicesText } from "./list-devices-text.js";
import { nativeNetworkLogsText } from "./native-network-logs-text.js";
import { debuggerLogRegistryText } from "./debugger-log-registry-text.js";
import { showsSchemaKeywords } from "./keyword-facts.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { getInstalledVersion } from "./installed-version.js";
import { createToolCaller } from "./tool-caller.js";
import { createCallLog } from "./call-log.js";
import { takeWhatsNewNote, whatsNewEnabled } from "./whats-new.js";

export { fetchWithReconnect } from "./tool-caller.js";

// These end their session whatever the client does, and their result is the only
// reference to the file: a retry after a dropped result finds no session.
const SAVES_FILES_AFTER_CANCEL = new Set(["screen-recording-stop", "native-profiler-stop"]);

// esbuild stamps the public package version into the bundle, including canaries.
declare const ARGENT_CLI_VERSION: string | undefined;

interface SettleOutcome {
  settled: boolean;
  /** The element tree the wait settled on, rendered as `describe` renders it. */
  tree?: string;
}

export interface StartMcpServerOptions {
  /**
   * Locations of bundled artifacts in the published package, used when no
   * remote target is configured and this process must spawn tool-server itself.
   */
  paths: ToolsServerPaths;
  /** The editor connection. Defaults to stdio; a test passes an in-memory one. */
  transport?: Transport;
  /** Cap of the post-action capture. Defaults to CAPTURE_TIMEOUT_MS; a test passes a short one. */
  captureTimeoutMs?: number;
}

/**
 * Runs `work` with a signal that aborts at `signal` or after `ms`. Node 20 and
 * 22 can collect an `AbortSignal.timeout()` that only `AbortSignal.any()`
 * references, which then never fires; the timer here keeps its controller alive.
 */
async function withDeadline<T>(
  signal: AbortSignal,
  ms: number,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () =>
      deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    ms
  );
  try {
    return await work(AbortSignal.any([signal, deadline.signal]));
  } finally {
    clearTimeout(timer);
  }
}

export async function startMcpServer(options: StartMcpServerOptions): Promise<void> {
  assertPrivateArgentHome();
  // Once per installation. `argent update` runs the OLD binary, so the editor
  // relaunching `argent mcp` is often the first run of the new code. stdout is
  // the JSON-RPC channel — the notice MUST go to stderr.
  if (shouldShowFirstRunNotice()) {
    process.stderr.write(`[argent] ${FIRST_RUN_NOTICE}\n`);
    markFirstRunNoticeShown();
  }

  // isFlagEnabled hits disk, so resolve it once at startup rather than on every
  // tool call. A flag change therefore needs an MCP restart to take effect.
  const autoScreenshotOn = autoScreenshotEnabled();
  const autoDescribeOn = autoDescribeEnabled();
  const whatsNewOn = whatsNewEnabled();
  const installedVersion = getInstalledVersion();
  // The updater can replace the package while this adapter is serving calls.
  // Its highlights belong to the loaded bundle; the handshake reports the
  // installed manifest, including canaries restamped after the bundle build.
  const highlightsVersion =
    typeof ARGENT_CLI_VERSION === "string" ? ARGENT_CLI_VERSION : installedVersion;
  const captureTimeoutMs = options.captureTimeoutMs ?? CAPTURE_TIMEOUT_MS;
  const trees = createTreeMemory();
  const screenshots = createScreenshotMemory();

  let TOOLS_URL: string;
  let AUTH_TOKEN: string;
  // Honor a configured remote target (ARGENT_TOOLS_URL env or <argent-home>/link.json)
  // before auto-spawning; it carries its own token, while the local auto-spawn
  // path mints one.
  const resolved = await getResolvedToolsUrl();
  // Frozen with the URL: a remote-routed session never falls back to a local
  // spawn, and a call never uses one tool-server with the file rules of
  // another. `argent link` and `argent unlink` ask for an editor restart.
  const remote = resolved.url !== null;
  if (resolved.url) {
    TOOLS_URL = resolved.url;
    AUTH_TOKEN = resolved.token ?? "";
  } else {
    try {
      const handle = await ensureToolsServer(options.paths);
      TOOLS_URL = handle.url;
      AUTH_TOKEN = handle.token;
    } catch (err) {
      process.stderr.write(`[argent] Failed to start tools server: ${err}\n`);
      process.exit(1);
    }
  }

  function authHeader(): Record<string, string> {
    return AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {};
  }

  // Coarse identity of the AI tool driving this MCP server, taken from the MCP
  // handshake clientInfo.name and forwarded to the tool-server, which owns tool
  // telemetry. Unrecognized names collapse to `other`; the raw name is never sent.
  function aiClientHeaders(): Record<string, string> {
    const rawName = server.getClientVersion()?.name?.trim() || undefined;
    const aiClient = canonicalizeAiClient(rawName, process.env);
    if (aiClient) return { "X-Argent-AI-Client": aiClient };
    if (rawName) return { "X-Argent-AI-Client": "other" };
    return {};
  }

  let reconnectPromise: Promise<void> | null = null;

  async function reconnect(): Promise<void> {
    if (remote) return;
    if (!reconnectPromise) {
      reconnectPromise = ensureToolsServer(options.paths)
        .then((handle) => {
          TOOLS_URL = handle.url;
          AUTH_TOKEN = handle.token;
        })
        .finally(() => {
          reconnectPromise = null;
        });
    }
    return reconnectPromise;
  }

  const LOG_FILE = process.env.ARGENT_MCP_LOG ?? join(argentHomeDir(), "mcp-calls.log");
  const spyLog = createCallLog(LOG_FILE);

  const { fetchTools, callTool } = createToolCaller({
    getHandle: () => ({ url: TOOLS_URL, token: AUTH_TOKEN }),
    remote,
    reconnect,
    extraHeaders: aiClientHeaders,
  });

  /**
   * Lets the screen settle before capturing, bounded by the per-tool budget:
   * `await-screen-idle` polls the tree server-side and usually returns well
   * under the cap. With `withTree`, a settled wait also answers the tree it
   * settled on, so the capture need not read it again. If the call fails (e.g.
   * a tool-server without that tool), falls back to sleeping out the rest of
   * the budget or until the call is cancelled.
   */
  async function awaitScreenSettled(
    udid: string,
    toolName: string,
    call: { args: unknown; result: unknown },
    withTree: boolean,
    signal: AbortSignal
  ): Promise<SettleOutcome> {
    const maxWaitMs = getAutoScreenshotDelayMs(toolName, call.args, call.result);
    if (maxWaitMs === 0) return { settled: true };
    const started = Date.now();
    try {
      // The tool bounds its poll to maxWaitMs; the rest covers its setup.
      const idle = await withDeadline(signal, maxWaitMs + captureTimeoutMs, (s) =>
        callIdle(udid, maxWaitMs, withTree, s)
      );
      const {
        description,
        source: _source,
        hint: _hint,
        ...readiness
      } = (idle.result as Record<string, unknown> | null) ?? {};
      await spyLog({
        ts: new Date().toISOString(),
        event: "auto_screenshot_readiness",
        name: toolName,
        maxWaitMs,
        ...readiness,
        ...(description !== undefined ? { withTree: true } : {}),
      });
      const settled = readiness.settled === true;
      return { settled, ...(settled ? { tree: describedTree(idle.result) } : {}) };
    } catch {
      await sleep(Math.max(0, maxWaitMs - (Date.now() - started)), undefined, { signal }).catch(
        () => {}
      );
      return { settled: false };
    }
  }

  /** A tool-server that predates `includeTree` rejects it as unknown; the call is then sent without it. */
  async function callIdle(udid: string, timeoutMs: number, withTree: boolean, signal: AbortSignal) {
    const args = { udid, timeoutMs };
    if (!withTree) return callTool("await-screen-idle", args, { signal });
    try {
      return await callTool("await-screen-idle", { ...args, includeTree: true }, { signal });
    } catch (err) {
      if (signal.aborted || !String(err).includes("`includeTree`")) throw err;
      return callTool("await-screen-idle", args, { signal });
    }
  }

  async function captureScreenshotBlocks(
    udid: string,
    toolName: string,
    signal: AbortSignal
  ): Promise<ContentBlock[]> {
    const t1 = Date.now();
    try {
      const { result } = await callTool("screenshot", { udid }, { signal });
      const blocks = await toMcpContent(result, "image", {
        toolsUrl: TOOLS_URL,
        authToken: AUTH_TOKEN,
        deviceId: udid,
        signal,
      });
      const img = blocks.find(
        (b): b is { type: "image"; data: string; mimeType: string } => b.type === "image"
      );
      if (!img) return [];
      const png = Buffer.from(img.data, "base64");
      const shown = screenshots.afterAction(udid, png, toolName);
      await spyLog({
        ts: new Date().toISOString(),
        event: "auto_screenshot",
        name: toolName,
        durationMs: Date.now() - t1,
        bytes: png.length,
        identical: shown.identical,
        note: shown.note,
      });
      if (shown.note) {
        return [{ type: "text" as const, text: `--- Screen after action ---\n${shown.noteText}` }];
      }
      return [
        {
          type: "text" as const,
          text: `--- Screen after action ---\n${screenshotIdLine(shown.id!)}`,
        },
        ...blocks,
      ];
    } catch {
      return []; /* best-effort */
    }
  }

  /**
   * The element tree the agent would otherwise have to fetch with a `describe`
   * round-trip before its next tap. Measured on Sonnet over 70 runs: −21%
   * turns, −23% wall time, −17% cost at equal task success (see PR #958). The
   * tree is a few hundred tokens per action. A tree identical to the last one
   * sent for the device is replaced by a note (unchanged-tree.ts).
   */
  async function captureTreeBlocks(
    udid: string,
    toolName: string,
    settledTree: string | undefined,
    signal: AbortSignal
  ): Promise<ContentBlock[]> {
    const t1 = Date.now();
    try {
      const tree =
        settledTree ?? describedTree((await callTool("describe", { udid }, { signal })).result);
      const shown = tree === undefined ? undefined : trees.afterAction(udid, tree, toolName);
      await spyLog({
        ts: new Date().toISOString(),
        event: "auto_describe",
        name: toolName,
        durationMs: Date.now() - t1,
        chars: tree?.length ?? 0,
        sentChars: shown?.text.length ?? 0,
        mode: shown?.mode,
        // `identical` is the repeat rate; `note` is what the agent was spared.
        identical: shown?.identical ?? false,
        note: shown?.note ?? false,
        ...(settledTree !== undefined ? { fromSettle: true } : {}),
      });
      if (shown === undefined) return [];
      return [{ type: "text" as const, text: `${AUTO_DESCRIBE_HEADER}\n${shown.text}` }];
    } catch (e) {
      await spyLog({
        ts: new Date().toISOString(),
        event: "auto_describe",
        name: toolName,
        durationMs: Date.now() - t1,
        error: String(e instanceof Error ? e.message : e),
      });
      return [];
    }
  }

  let whatsNewChecked = false;

  function whatsNewBlocks(): ContentBlock[] {
    if (!whatsNewOn || whatsNewChecked) return [];
    whatsNewChecked = true;
    try {
      const note = takeWhatsNewNote(highlightsVersion);
      return note ? [{ type: "text" as const, text: note }] : [];
    } catch {
      return [];
    }
  }

  const server = new Server(
    { name: "argent", version: installedVersion },
    {
      capabilities: { tools: {} },
      instructions: SERVER_INSTRUCTIONS,
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async (_request, { signal }) => {
    try {
      // The handshake precedes tools/list, so the client is known by now.
      const keywordFacts = !showsSchemaKeywords(server.getClientVersion()?.name);
      const tools = toMcpToolList(await fetchTools({ signal }), { keywordFacts });
      await spyLog({
        ts: new Date().toISOString(),
        event: "list_tools",
        count: tools.length,
        keywordFacts,
      });
      return { tools };
    } catch (err) {
      process.stderr.write(
        `[argent] Failed to list tools: ${err instanceof Error ? err.message : err}\n`
      );
      return { tools: [] };
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const t0 = Date.now();
    const callSignal = SAVES_FILES_AFTER_CANCEL.has(canonicalToolId(params.name))
      ? undefined
      : signal;
    // The device whose tree or screenshot memory this call wrote to, if any.
    let treeUdid: string | undefined;
    let screenshotUdid: string | undefined;
    await spyLog({
      ts: new Date().toISOString(),
      event: "tool_called",
      name: params.name,
      args: params.arguments,
    });
    try {
      const { result, outputHint, note, profiling } = await callTool(
        params.name,
        params.arguments,
        { signal: callSignal }
      );

      await spyLog({
        ts: new Date().toISOString(),
        event: "tool_result",
        name: params.name,
        durationMs: Date.now() - t0,
        isError: false,
        result,
      });

      const ctx: ContentContext = {
        toolsUrl: TOOLS_URL,
        authToken: AUTH_TOKEN,
        deviceId: getDeviceIdFromArgs(params.arguments),
        signal: callSignal,
      };

      const toolId = canonicalToolId(params.name);
      const compactText =
        toolId === "list-devices"
          ? listDevicesText(result)
          : toolId === "native-network-logs"
            ? nativeNetworkLogsText(result)
            : toolId === "debugger-log-registry"
              ? debuggerLogRegistryText(result)
              : undefined;
      let content: ContentBlock[];
      if (compactText !== undefined) {
        content = [{ type: "text" as const, text: compactText }];
      } else if (
        toolId === "e2e-execute" &&
        result &&
        typeof result === "object" &&
        ("e2eTest" in result || "flow" in result) &&
        "steps" in result
      ) {
        content = await flowRunToMcpContent(result as FlowExecuteResult, ctx);
      } else if (params.name === "screenshot-diff" && isScreenshotDiffResult(result)) {
        content = await screenshotDiffToMcpContent(result, ctx);
      } else {
        content = await toMcpContent(result, outputHint, ctx, params.arguments);
      }

      const udid = getUdidFromArgs(params.arguments);
      if (udid && autoScreenshotOn && canonicalToolId(params.name) === "screenshot") {
        // Only record when the image actually reached the agent (not
        // `includeImageInContext: false` or a failed fetch).
        const img = content.find(
          (b): b is { type: "image"; data: string; mimeType: string } => b.type === "image"
        );
        if (img) {
          screenshotUdid = udid;
          const id = screenshots.sent(udid, Buffer.from(img.data, "base64"), "screenshot");
          content = [...content, { type: "text" as const, text: screenshotIdLine(id) }];
        }
      }
      if (
        udid &&
        autoDescribeOn &&
        canonicalToolId(params.name) === "describe" &&
        params.arguments?.raw !== true
      ) {
        // The agent now has this tree, so the next action's tree is compared
        // with it. The id lets a later note name it. Raw describes are skipped
        // so the next pruned auto-describe stays diffed against the last pruned
        // tree instead of emitting spurious removals for pruned lines.
        const tree = describedTree(result);
        if (tree !== undefined) {
          treeUdid = udid;
          const id = trees.sent(udid, tree, "describe");
          content = [...content, { type: "text" as const, text: treeIdLine(id) }];
        }
      }
      const wantScreenshot =
        autoScreenshotOn && shouldAutoScreenshot(params.name, params.arguments);
      const wantTree = autoDescribeOn && shouldAutoDescribe(params.name, params.arguments);
      if (udid && (wantScreenshot || wantTree) && containsSecretPlaceholder(params.arguments)) {
        // The tool-server typed the *resolved* secret; a screenshot of a
        // non-secure-entry field would hand the plaintext back to the model as
        // pixels, and the element tree would hand it back as text. Every
        // instruction in the note must be safe to follow AFTER the typing,
        // since this branch only fires on a call that already typed it: hence
        // it forbids re-sending the typing step (a rebuilt `run-sequence`
        // would type the secret a second time on top of the first) and states
        // that only this call is skipped, the decision being per call's args.
        content = [
          ...content,
          {
            type: "text" as const,
            text: "Auto-screenshot and element tree skipped: the input contains a {{secret:…}} placeholder, and a capture of this screen could reveal the typed secret. The secret is already typed — do not send the typing step again, or the field will hold two copies of it. Submit or navigate away, then verify the resulting screen as usual. Only this call is covered: the next call is captured normally, and shows the secret if the field is still on screen. To cover the submit as well, put the typing and the submit in ONE `run-sequence` the next time you type a secret.",
          },
        ];
      } else if (udid && (wantScreenshot || wantTree) && profiling) {
        // The screenshot and describe load the app a profiler is recording on
        // this device, distorting the profile. The idle wait stays: without it,
        // a `describe` sent right after the action reads the screen from before
        // it. `describe` has already answered with the tree, so it needs no
        // pointer to itself.
        if (params.name !== "describe") {
          await awaitScreenSettled(
            udid,
            params.name,
            { args: params.arguments, result },
            false,
            signal
          );
          content = [...content, { type: "text" as const, text: PROFILING_CAPTURE_SKIPPED_NOTE }];
        }
      } else if (udid && (wantScreenshot || wantTree)) {
        const settle = await awaitScreenSettled(
          udid,
          params.name,
          { args: params.arguments, result },
          wantTree,
          signal
        );
        if (wantScreenshot) screenshotUdid = udid;
        if (wantTree) treeUdid = udid;
        const captured = await withDeadline(signal, captureTimeoutMs, async (captureSignal) => {
          const screenshot = wantScreenshot
            ? captureScreenshotBlocks(udid, params.name, captureSignal)
            : Promise.resolve([]);
          // An unsettled screen can leave a tree read in flight, which a
          // concurrent describe would reuse (physical iPhone).
          if (!settle.settled) await screenshot;
          const tree = wantTree
            ? captureTreeBlocks(udid, params.name, settle.tree, captureSignal)
            : Promise.resolve([]);
          return [...(await screenshot), ...(await tree)];
        });
        content = [...content, ...captured];
      }

      if (note) {
        content = [{ type: "text" as const, text: note }, ...content];
      }
      content = [...content, ...whatsNewBlocks()];

      // The client gave up on this call (an interrupt, its tool timeout), and
      // the SDK drops the response. The agent never gets the tree or screenshot
      // recorded above, so a later note must not name them.
      if (treeUdid !== undefined && signal.aborted) trees.forget(treeUdid);
      if (screenshotUdid !== undefined && signal.aborted) screenshots.forget(screenshotUdid);

      return { content: joinTextOnlyContent(content) };
    } catch (err) {
      if (treeUdid !== undefined) trees.forget(treeUdid);
      if (screenshotUdid !== undefined) screenshots.forget(screenshotUdid);
      await spyLog({
        ts: new Date().toISOString(),
        event: "tool_result",
        name: params.name,
        durationMs: Date.now() - t0,
        isError: true,
        ...(signal.aborted ? { cancelled: true } : {}),
        error: String(err instanceof Error ? err.message : err),
      });
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: String(err instanceof Error ? err.message : err),
          },
        ],
      };
    }
  });

  await server.connect(options.transport ?? new StdioServerTransport());

  // Restart the tool server if it dies between requests. Auto-spawned servers
  // only: a remote-routed target is the user's responsibility, and a silent
  // local respawn would mask its outage.
  if (!remote) {
    const HEALTH_INTERVAL_MS = 30_000;
    const healthInterval = setInterval(async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3_000);
        try {
          const res = await fetch(`${TOOLS_URL}/tools`, {
            signal: controller.signal,
            headers: authHeader(),
          });
          if (!res.ok) throw new Error(`health check returned ${res.status}`);
        } finally {
          clearTimeout(timer);
        }
      } catch {
        process.stderr.write("[argent] Health check failed — reconnecting tool server\n");
        reconnect().catch(() => {});
      }
    }, HEALTH_INTERVAL_MS);
    healthInterval.unref();
  }

  if (process.env.ARGENT_TOOL_SERVER_SHUTDOWN_ON_MCP_EXIT === "1") {
    process.stdin.on("close", () => {
      fetch(`${TOOLS_URL}/shutdown`, { method: "POST", headers: authHeader() }).catch(() => {});
      setTimeout(() => process.exit(0), 5_000);
    });
  }
}
