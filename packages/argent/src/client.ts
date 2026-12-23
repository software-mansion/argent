/**
 * `@swmansion/argent/client`: call argent tools from Node. Talks to the same
 * tool-server as `argent run` and the MCP server, starting it when none is
 * running, and honours `argent link` / `ARGENT_TOOLS_URL` the same way.
 *
 * The public types are declared here rather than re-exported, so the emitted
 * client.d.ts references no private workspace package.
 */
import { argentHomeFrom, FLAG_REGISTRY, isFeatureEnabled } from "@argent/configuration-core";
import {
  argentHomeRefusal,
  createToolsClient,
  fetchDeviceUsage,
  getDeviceIdFromArgs,
  killToolServer,
  clientCloudProfile,
  materializeArtifacts,
  SESSION_HEADER,
  ToolInvocationError,
  UnsafeArgentHomeError,
  type CallToolOptions as ToolsCallOptions,
  type ToolsClient,
} from "@argent/tools-client";
import { BUNDLED_RUNTIME_PATHS } from "./bundled-paths.js";
import type { ArgentToolArgs } from "./tool-args.generated.js";

export type { ArgentToolArgs };
export type ArgentToolName = keyof ArgentToolArgs;

export interface ArgentTool {
  name: string;
  description: string;
  /** JSON Schema of the tool's arguments. */
  inputSchema: Record<string, unknown>;
}

export interface ArgentToolResult<T = unknown> {
  /** The tool's result. Artifacts (screenshots, recordings) are local file paths. */
  data: T;
  /** Optional advisory note the tool attached to the result. */
  note?: string;
  /**
   * Why the call did not do its job though it returned, such as an e2e test
   * that does not pass. See the tool-server API reference for the list.
   */
  failure?: string;
}

/**
 * A node of the `ui-tree` result. A flag is set only when true; a field named in
 * `UiTree.unsupportedFields` is unknown when absent.
 */
export interface UiTreeNode {
  role: string;
  label?: string;
  value?: string;
  identifier?: string;
  checked?: boolean;
  disabled?: boolean;
  password?: boolean;
  focused?: boolean;
  selected?: boolean;
  /** Normalized to `screen` like gesture-tap, but not clamped: it can fall outside 0..1. */
  frame?: { x: number; y: number; width: number; height: number };
  /** Android: the view class. iOS: the XCUIElementType name, e.g. `TextField`. */
  type?: string;
  /** iOS: the accessibility trait names. */
  traits?: string[];
  roleDescription?: string;
  /** Android: the raw content-desc. */
  contentDescription?: string;
  /** Roots: the app's bundle id (iOS) or package (Android). */
  bundleId?: string;
  editable?: boolean;
  heading?: boolean;
  /** On screen, but behind an in-app presentation (iOS) or a system alert. */
  covered?: boolean;
  placeholder?: string;
  /** The input shows its placeholder: it holds no text, and `value` is unset. */
  hintShowing?: boolean;
  /** No part of the frame is on screen inside its ancestors: scrolled out or clipped. */
  hidden?: boolean;
  /**
   * iOS web content only: the frame is on screen, but AX finds no point of it
   * showing, because a CSS `overflow` clips it or something covers it.
   */
  obscured?: boolean;
  children: UiTreeNode[];
}

export interface UiTree {
  schemaVersion: 1;
  source: "ax-service" | "android-devtools";
  /** Native units: iOS points, Android pixels. */
  screen?: { width: number; height: number };
  /**
   * iOS: while a system alert shows, the system app first and the app it covers
   * second. Android: one root per window, topmost first.
   */
  roots: UiTreeNode[];
  truncated: boolean;
  alertVisible?: boolean;
  keyboardVisible?: boolean;
  /**
   * The bundle id or package of the app in front, under any system alert.
   * Android: unset when the alert hides the app's window.
   */
  foregroundApp?: string;
  /**
   * iOS: the interface orientation, as UIKit names it. The frames and `screen`
   * are in the UI's upright space, as the user sees it.
   */
  interfaceOrientation?: "portrait" | "portraitUpsideDown" | "landscapeLeft" | "landscapeRight";
  /**
   * Fields this source cannot report. On Android they depend on the API level:
   * `placeholder` and `hintShowing` need 26, `heading` 28.
   */
  unsupportedFields: string[];
}

/** The `foreground-app` result: which app is in front, as `UiTree.foregroundApp` reports it. */
export interface ForegroundApp {
  /** iOS bundle id or Android package of the app in front; under a system alert, the app it covers. Unset when unknown. */
  bundleId?: string;
  /** iOS: the app's display name. */
  name?: string;
  /** A system alert or dialog covers the app. Unset when unknown. */
  alertVisible?: boolean;
}

/**
 * The `fill` result. It never carries the field's text or the text that was
 * asked for: either may be a credential. A field that does not read back the
 * text fails with FILL_NOT_VERIFIED instead.
 */
export interface FillResult {
  /** The field was read back and holds the text. False on a physical iPhone, where nothing can read it back. */
  verified: boolean;
}

export interface CallToolOptions {
  /** Receive progress events while a long-running tool works. */
  onProgress?: (event: unknown) => void;
  /** Stop waiting for the call. It rejects with the signal's reason, not ArgentToolError. */
  signal?: AbortSignal;
  /** The Argent session of this call, in place of the client's `session`. */
  session?: string;
}

/** Each option replaces the environment variable it names. */
export interface ArgentClientOptions {
  /**
   * The Argent home, in place of `ARGENT_HOME_DIR`. Its link and tool-server
   * are used, also when `ARGENT_TOOLS_URL` is set. A relative path is resolved
   * against the working directory.
   */
  homeDir?: string;
  /** A tool-server to call, in place of `ARGENT_TOOLS_URL` and `argent link`. */
  toolsUrl?: string;
  /** The token of `toolsUrl`, in place of `ARGENT_AUTH_TOKEN`. */
  authToken?: string;
  /** The Argent session of every call, in place of `ARGENT_SESSION`. */
  session?: string;
}

/** The tool-server rejected or failed a call. */
export class ArgentToolError extends Error {
  /** Stable failure code, when the server sent one. */
  readonly code?: string;
  /** Failure category, e.g. "subprocess", when the server sent one. */
  readonly kind?: string;
  /** Schema issues of a rejected argument object; set only on a validation failure. */
  readonly issues?: readonly unknown[];
  constructor(
    message: string,
    details: { code?: string; kind?: string; issues?: readonly unknown[] } = {}
  ) {
    super(message);
    this.name = "ArgentToolError";
    this.code = details.code;
    this.kind = details.kind;
    this.issues = details.issues;
  }
}

export interface ArgentFlag {
  name: string;
  description: string;
  /** Effective state, as `argent flags` reports it. */
  enabled: boolean;
}

/** Feature flags and their effective state: project overrides global, then the default. */
export function listFlags(): ArgentFlag[] {
  return FLAG_REGISTRY.map(({ name, description }) => ({
    name,
    description,
    enabled: isFeatureEnabled(name),
  }));
}

/** A device that an Argent tool call used. */
export interface DeviceUsage {
  /** The id `list-devices` shows. For a device a provider lends, its own udid or serial, not the `ext:` id. A UDID is upper case. */
  id: string;
  /** The platform the shape of `id` names. Absent when the tool-server runs an older Argent version. */
  platform?:
    "ios" | "ios-remote" | "android" | "chromium" | "vega" | "harmony" | "macos" | "webdriver";
  /** When a tool call last used the device, in ms since epoch. While `busy`, the time of the request. */
  lastUsedAt: number;
  /** A tool call is using the device now, or a capture runs on it. */
  busy: boolean;
  /**
   * The session that holds the device with `claim-device` and `hold`, and when
   * that hold lapses without another call, in ms since epoch.
   */
  heldBy?: { session: string; until: number };
}

/**
 * The devices that the tool-servers of this Argent home use, merged by id.
 * Starts no tool-server and does not count as activity, so a program can poll
 * it. Empty when no tool-server runs. Rejects when a running tool-server does
 * not list its devices, which are then unknown.
 */
export function getDeviceUsage(options?: { homeDir?: string }): Promise<DeviceUsage[]> {
  return fetchDeviceUsage(absoluteHome(options?.homeDir));
}

function absoluteHome(homeDir: string | undefined): string | undefined {
  return argentHomeFrom(homeDir) ?? undefined;
}

/** `args` may be omitted only when the tool has no required argument. */
type CallToolParams<N extends ArgentToolName> =
  Record<never, never> extends ArgentToolArgs[N]
    ? [args?: ArgentToolArgs[N], options?: CallToolOptions]
    : [args: ArgentToolArgs[N], options?: CallToolOptions];

export interface ArgentClient {
  listTools(options?: { signal?: AbortSignal }): Promise<ArgentTool[]>;
  callTool<N extends ArgentToolName, T = unknown>(
    name: N,
    ...params: CallToolParams<N>
  ): Promise<ArgentToolResult<T>>;
  /**
   * Stop this install's local tool-server in the client's Argent home, like
   * `argent server stop`. The next call starts a fresh one. Resolves false
   * when none was running.
   */
  stopServer(): Promise<boolean>;
}

function toolsClientFor(options: ArgentClientOptions): ToolsClient {
  const { homeDir, toolsUrl, authToken, session } = options;
  return createToolsClient({
    paths: BUNDLED_RUNTIME_PATHS,
    homeDir,
    ...(toolsUrl !== undefined
      ? {
          baseUrl: async () => ({
            url: toolsUrl.replace(/\/+$/, ""),
            token: authToken ?? "",
            remote: true,
          }),
        }
      : {}),
    ...(session !== undefined
      ? { headers: () => ({ [SESSION_HEADER]: session }), ignoreEnvSession: true }
      : {}),
  });
}

async function stopToolServer(homeDir: string | undefined): Promise<boolean> {
  const refusal = argentHomeRefusal(homeDir);
  if (refusal) throw new UnsafeArgentHomeError(refusal);
  const { bundlePath } = BUNDLED_RUNTIME_PATHS;
  return homeDir === undefined
    ? killToolServer(bundlePath, clientCloudProfile())
    : killToolServer(bundlePath, clientCloudProfile(), homeDir);
}

export function createArgentClient(options: ArgentClientOptions = {}): ArgentClient {
  const clientOptions = { ...options, homeDir: absoluteHome(options.homeDir) };
  let client = toolsClientFor(clientOptions);

  async function stopServer(): Promise<boolean> {
    // The server this client reaches, not another session's.
    const stopped = await stopToolServer(clientOptions.homeDir);
    // The tools client caches the server it reached; drop it with the server.
    client = toolsClientFor(clientOptions);
    return stopped;
  }

  async function listTools(options?: { signal?: AbortSignal }): Promise<ArgentTool[]> {
    const tools = await client.fetchTools({ signal: options?.signal });
    // A former tool id stays callable but is not listed.
    return tools
      .filter((tool) => tool.aliasOf === undefined)
      .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  async function callTool<T>(
    name: string,
    args: Record<string, unknown> = {},
    options?: CallToolOptions
  ): Promise<ArgentToolResult<T>> {
    try {
      const response = await client.callTool(name, args, withSessionHeader(options));
      const { url, token } = await client.baseUrl();
      // Aborted after the reply: skip materialization, which can copy or download files.
      options?.signal?.throwIfAborted();
      // Same artifact handling as `argent run`: a handle becomes a local path,
      // read in place when the tool-server shares this filesystem and
      // downloaded otherwise.
      const { result } = await materializeArtifacts(response.data, {
        toolsUrl: url,
        authToken: token,
        deviceId: getDeviceIdFromArgs(args),
        signal: options?.signal,
        argentHome: clientOptions.homeDir,
      });
      // An aborted download reads as a missing file; report the abort instead.
      options?.signal?.throwIfAborted();
      return {
        data: result as T,
        note: response.note,
        ...(response.failure !== undefined ? { failure: response.failure } : {}),
      };
    } catch (err) {
      if (err instanceof ToolInvocationError) {
        throw new ArgentToolError(err.message, {
          code: err.errorCode,
          kind: err.errorKind,
          issues: err.issues,
        });
      }
      throw err;
    }
  }

  return { listTools, callTool, stopServer };
}

function withSessionHeader(options: CallToolOptions | undefined): ToolsCallOptions | undefined {
  if (options?.session === undefined) return options;
  const { session, ...rest } = options;
  return { ...rest, headers: { [SESSION_HEADER]: session } };
}
