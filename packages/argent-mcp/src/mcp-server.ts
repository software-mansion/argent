import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server";
import {
  SESSION_HEADER,
  REUSE_SETTLED_TREE_HEADER,
  AFTER_ACTION_HEADER,
  COMPACT_TREE_HEADER,
  canonicalToolId,
  assertPrivateArgentHome,
  ensureToolsServer,
  linkedCloudCredentialNotice,
  getResolvedToolsUrl,
  getDeviceIdFromArgs,
  autoScreenshotEnabled,
  alwaysAutoScreenshotEnabled,
  containsSecretPlaceholder,
  getUdidFromArgs,
  shouldAutoScreenshot,
  autoDescribeEnabled,
  shouldAutoDescribe,
  isVisualActionTool,
  evaluateAdaptiveScreenshot,
  describedTree,
  compactDescribedTree,
  awaitScreenSettled,
  captureSettledScreen,
  AUTO_DESCRIBE_HEADER,
  CAPTURE_TIMEOUT_MS,
  PROFILING_CAPTURE_SKIPPED_NOTE,
  SECRET_CAPTURE_SKIPPED_NOTE,
  type AdaptiveScreenshotDecision,
  type AdaptiveScreenshotReason,
  type CaptureToolCall,
  type ScreenSettledResult,
  type ToolsServerPaths,
  callerPreferenceHeaders,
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
  escapeControlChars,
  flowRunToMcpContent,
  screenshotDiffToMcpContent,
  isScreenshotDiffResult,
  joinTextOnlyContent,
  type ContentContext,
  type ContentBlock,
  type FlowExecuteResult,
} from "./content.js";
import { createTreeMemory, treeIdLine } from "./unchanged-tree.js";
import { createScreenshotMemory, screenshotIdLine } from "./unchanged-screenshot.js";
import { toMcpToolList } from "./tool-mapping.js";
import { listDevicesText } from "./list-devices-text.js";
import { nativeNetworkLogsText } from "./native-network-logs-text.js";
import { debuggerLogRegistryText } from "./debugger-log-registry-text.js";
import { getSkillText } from "./get-skill-text.js";
import { actionReceipt } from "./action-receipt.js";
import { describeText } from "./describe-text.js";
import { showsSchemaKeywords } from "./keyword-facts.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { getInstalledVersion } from "./installed-version.js";
import { createToolCaller } from "./tool-caller.js";
import { releaseOnExit } from "./release-on-exit.js";
import { createCallLog } from "./call-log.js";
import { takeWhatsNewNote, whatsNewEnabled } from "./whats-new.js";

export { fetchWithReconnect } from "./tool-caller.js";

// These end their session whatever the client does, and their result is the only
// reference to the file: a retry after a dropped result finds no session.
const SAVES_FILES_AFTER_CANCEL = new Set(["screen-recording-stop", "native-profiler-stop"]);

// esbuild stamps the public package version into the bundle, including canaries.
declare const ARGENT_CLI_VERSION: string | undefined;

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

function readSteadyTree(describeResult: unknown): boolean {
  return (describeResult as { steady?: unknown } | undefined)?.steady === true;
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
  const alwaysAutoScreenshotOn = alwaysAutoScreenshotEnabled();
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
    const notice = linkedCloudCredentialNotice();
    if (notice) process.stderr.write(`${notice}\n`);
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

  const sessionId = crypto.randomUUID();
  let sessionCalledTools = false;
  let sessionEnded = false;

  function callerHeaders(): Record<string, string> {
    if (sessionEnded) return aiClientHeaders();
    return { ...aiClientHeaders(), [SESSION_HEADER]: sessionId };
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
    extraHeaders: callerHeaders,
  });

  const callForCapture: CaptureToolCall = async (name, args, signal) =>
    (await callTool(name, args, { signal, headers: { [AFTER_ACTION_HEADER]: "1" } })).result;

  async function logReadiness(toolName: string, settled: ScreenSettledResult): Promise<void> {
    if (!settled.readiness) return;
    await spyLog({
      ts: new Date().toISOString(),
      event: "auto_screenshot_readiness",
      name: toolName,
      ...settled.readiness,
    });
  }

  async function captureScreenshotBlocks(
    udid: string,
    toolName: string,
    signal: AbortSignal,
    reason?: AdaptiveScreenshotReason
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
        ...(reason ? { reason } : {}),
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
    } catch (e) {
      await spyLog({
        ts: new Date().toISOString(),
        event: "auto_screenshot",
        name: toolName,
        durationMs: Date.now() - t1,
        ...(reason ? { reason } : {}),
        error: String(e instanceof Error ? e.message : e),
      });
      return []; /* best-effort */
    }
  }

  interface TreeCaptureOutcome {
    describeResult: unknown;
    treeText: string | undefined;
    unchangedFromPrevious: boolean;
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
    signal: AbortSignal,
    onOutcome?: (outcome: TreeCaptureOutcome) => void
  ): Promise<ContentBlock[]> {
    const t1 = Date.now();
    try {
      const { result } = await callTool(
        "describe",
        { udid },
        { signal, headers: { [REUSE_SETTLED_TREE_HEADER]: "1", [COMPACT_TREE_HEADER]: "1" } }
      );
      const tree = compactDescribedTree(result);
      const shown = tree === undefined ? undefined : trees.afterAction(udid, tree, toolName);
      onOutcome?.({
        describeResult: result,
        treeText: describedTree(result),
        unchangedFromPrevious: shown?.unchangedFromPrevious ?? false,
      });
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
      });
      if (shown === undefined) return [];
      const text = `${AUTO_DESCRIBE_HEADER}\n${escapeControlChars(shown.text)}`;
      return [{ type: "text" as const, text }];
    } catch (e) {
      onOutcome?.({
        describeResult: undefined,
        treeText: undefined,
        unchangedFromPrevious: false,
      });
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
    sessionCalledTools = true;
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
      const { result, outputHint, note, profiling, failure } = await callTool(
        params.name,
        params.arguments,
        { signal: callSignal, headers: { [COMPACT_TREE_HEADER]: "1" } }
      );

      await spyLog({
        ts: new Date().toISOString(),
        event: "tool_result",
        name: params.name,
        durationMs: Date.now() - t0,
        isError: failure !== undefined,
        // Under `error`, like a thrown failure, so the call observer shows it.
        ...(failure !== undefined ? { error: failure } : {}),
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
              : toolId === "get-skill"
                ? getSkillText(result)
                : toolId === "describe"
                  ? describeText(result)
                  : actionReceipt(toolId, result, params.arguments);
      let content: ContentBlock[];
      if (compactText !== undefined) {
        content = [{ type: "text" as const, text: escapeControlChars(compactText) }];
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
        const tree = compactDescribedTree(result);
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
        // pixels, and the element tree would hand it back as text.
        content = [...content, { type: "text" as const, text: SECRET_CAPTURE_SKIPPED_NOTE }];
      } else if (udid && (wantScreenshot || wantTree) && profiling) {
        // The screenshot and describe load the app a profiler is recording on
        // this device, distorting the profile. Keep the idle wait so any
        // follow-up screen read the agent issues sees the post-action state.
        await logReadiness(
          params.name,
          await awaitScreenSettled(callForCapture, udid, params.name, signal, captureTimeoutMs)
        );
        content = [...content, { type: "text" as const, text: PROFILING_CAPTURE_SKIPPED_NOTE }];
      } else if (udid && (wantScreenshot || wantTree)) {
        if (wantTree) treeUdid = udid;
        const visualAction = isVisualActionTool(params.name, params.arguments);
        const deferScreenshotToTree =
          wantScreenshot && wantTree && !alwaysAutoScreenshotOn && !visualAction;
        let settledOutcome = false;
        let treeOutcome: TreeCaptureOutcome | undefined;
        let screenshotDecision: AdaptiveScreenshotDecision | undefined;
        const defaultScreenshotReason = (): AdaptiveScreenshotReason =>
          alwaysAutoScreenshotOn
            ? "always-flag"
            : visualAction
              ? "visual-action"
              : !wantTree
                ? "no-tree"
                : !settledOutcome
                  ? "unsettled"
                  : "no-tree";

        const captured = await captureSettledScreen({
          call: callForCapture,
          udid,
          toolName: params.name,
          signal,
          captureTimeoutMs,
          screenshot: wantScreenshot
            ? (s) => {
                screenshotUdid = udid;
                return captureScreenshotBlocks(
                  udid,
                  params.name,
                  s,
                  screenshotDecision?.reason ?? defaultScreenshotReason()
                );
              }
            : undefined,
          tree: wantTree
            ? (s) =>
                captureTreeBlocks(udid, params.name, s, (outcome) => {
                  treeOutcome = outcome;
                })
            : undefined,
          shouldCaptureScreenshotAfterTree: deferScreenshotToTree
            ? () => {
                screenshotDecision = evaluateAdaptiveScreenshot({
                  toolName: params.name,
                  args: params.arguments,
                  alwaysFlag: alwaysAutoScreenshotOn,
                  settled: settledOutcome || readSteadyTree(treeOutcome?.describeResult),
                  treeEnabled: wantTree,
                  describeResult: treeOutcome?.describeResult,
                  treeText: treeOutcome?.treeText,
                  treeUnchanged: treeOutcome?.unchangedFromPrevious,
                });
                return screenshotDecision.capture;
              }
            : undefined,
          onSettled: async (settled) => {
            settledOutcome = settled.settled;
            await logReadiness(params.name, settled);
          },
        });
        if (screenshotDecision && !screenshotDecision.capture) {
          await spyLog({
            ts: new Date().toISOString(),
            event: "auto_screenshot_skipped",
            name: params.name,
            reason: screenshotDecision.reason,
          });
        }
        content = [...content, ...captured];
      }

      if (note) {
        content = [{ type: "text" as const, text: note }, ...content];
      }
      // The tool returned a failure instead of throwing it: a failed e2e test,
      // an unmet wait, a debugger with no connection. The result still holds
      // what the agent needs to recover, so it stays, led by the reason.
      if (failure !== undefined) {
        content = [
          { type: "text" as const, text: escapeControlChars(`Failed: ${failure}`) },
          ...content,
        ];
      }
      content = [...content, ...whatsNewBlocks()];

      // The client gave up on this call (an interrupt, its tool timeout), and
      // the SDK drops the response. The agent never gets the tree or screenshot
      // recorded above, so a later note must not name them.
      if (treeUdid !== undefined && signal.aborted) trees.forget(treeUdid);
      if (screenshotUdid !== undefined && signal.aborted) screenshots.forget(screenshotUdid);

      // Marked an error only when it holds no image: some clients (Claude Code)
      // pass only the text of an error result to the model, and the screen is
      // what the agent needs to recover from a failed test or an unmet wait.
      // The `Failed: ` line still leads the result either way.
      const marksError = failure !== undefined && content.every((block) => block.type === "text");
      return {
        ...(marksError ? { isError: true } : {}),
        content: joinTextOnlyContent(content),
      };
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

  let release: Promise<unknown> | undefined;
  function releaseSessionDevices(): Promise<unknown> {
    if (!sessionCalledTools) return Promise.resolve();
    release ??= fetch(`${TOOLS_URL}/tools/release-device`, {
      method: "POST",
      headers: {
        ...authHeader(),
        ...callerHeaders(),
        ...callerPreferenceHeaders(),
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(2_000),
    }).catch(() => {});
    // Follow-up calls of a call still in flight would claim the device again.
    sessionEnded = true;
    return release;
  }

  server.onclose = () => void releaseSessionDevices();
  if (!options.transport) releaseOnExit(releaseSessionDevices);

  if (process.env.ARGENT_TOOL_SERVER_SHUTDOWN_ON_MCP_EXIT === "1") {
    process.stdin.on("close", () => {
      if (!remote) {
        fetch(`${TOOLS_URL}/shutdown`, { method: "POST", headers: authHeader() }).catch(() => {});
      }
      setTimeout(() => process.exit(0), 5_000);
    });
  }
}
