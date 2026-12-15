import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AUTO_DESCRIBE_HEADER,
  CAPTURE_TIMEOUT_MS,
  PROFILING_CAPTURE_SKIPPED_NOTE,
  REUSE_SETTLED_TREE_HEADER,
  SECRET_CAPTURE_SKIPPED_NOTE,
  artifactDir,
  awaitScreenSettled,
  captureSettledScreen,
  containsSecretPlaceholder,
  describedTree,
  getUdidFromArgs,
  materializeArtifacts,
  shouldAutoDescribe,
  shouldAutoScreenshot,
  type CaptureToolCall,
  type MaterializedImage,
  type ToolsClient,
} from "@argent/tools-client";

interface AfterActionCapture {
  lines: string[];
  note?: string;
  screenshot?: MaterializedImage;
}

interface AfterActionCaptureOptions {
  client: Pick<ToolsClient, "callTool" | "baseUrl">;
  toolName: string;
  payload: Record<string, unknown>;
  profiling: boolean;
  /** Also read the element tree where the tool gets one. */
  includeTree: boolean;
  /** Read what changed in the element tree since the device's last describe. */
  includeChanges?: boolean;
  /** Take the screenshot; default true. */
  includeScreenshot?: boolean;
}

interface CapturedPart {
  text: string;
  image?: MaterializedImage;
}

const NO_CAPTURE: AfterActionCapture = { lines: [] };
const CHANGES_HEADER = "--- Changes since the last describe ---";
const NO_EARLIER_DESCRIBE_NOTE =
  "Note: no earlier describe of this device to compare with, so the whole tree follows.";

function changeParts(changes: string[]): CapturedPart[] {
  const lines = changes.length > 0 ? changes : ["(no element appeared, went, or changed)"];
  return [{ text: CHANGES_HEADER }, ...lines.map((text) => ({ text }))];
}
const NEVER_ABORTED = new AbortController().signal;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export async function captureAfterAction(
  options: AfterActionCaptureOptions
): Promise<AfterActionCapture> {
  const { client, toolName, payload, profiling, includeTree } = options;
  const includeChanges = options.includeChanges === true;
  const udid = getUdidFromArgs(payload);
  const wantScreenshot =
    options.includeScreenshot !== false && shouldAutoScreenshot(toolName, payload);
  const wantTree = (includeTree || includeChanges) && shouldAutoDescribe(toolName, payload);
  if (!udid || !(wantScreenshot || wantTree)) return NO_CAPTURE;
  if (containsSecretPlaceholder(payload)) return { lines: [], note: SECRET_CAPTURE_SKIPPED_NOTE };

  const call: CaptureToolCall = async (name, args, s) =>
    (await client.callTool(name, args, { signal: s })).data;

  if (profiling) {
    await awaitScreenSettled(call, udid, toolName, NEVER_ABORTED, CAPTURE_TIMEOUT_MS);
    return { lines: [], note: PROFILING_CAPTURE_SKIPPED_NOTE };
  }

  const captureScreenshot = async (s: AbortSignal): Promise<CapturedPart[]> => {
    const image = await takeScreenshot(client, call, udid, s);
    return image ? [{ text: `Screen after action: ${image.localPath}`, image }] : [];
  };
  const captureTree = async (s: AbortSignal): Promise<CapturedPart[]> => {
    const read = await readTree(client, udid, includeChanges, s);
    if (read === undefined) return [];
    const fullTree = [{ text: AUTO_DESCRIBE_HEADER }, { text: read.tree }];
    if (!includeChanges) return fullTree;
    if (read.changes === undefined) {
      return [{ text: NO_EARLIER_DESCRIBE_NOTE }, ...fullTree];
    }
    const changes = changeParts(read.changes);
    return includeTree ? [...changes, ...fullTree] : changes;
  };

  const parts = await captureSettledScreen({
    call,
    udid,
    toolName,
    signal: NEVER_ABORTED,
    captureTimeoutMs: CAPTURE_TIMEOUT_MS,
    screenshot: wantScreenshot ? captureScreenshot : undefined,
    tree: wantTree ? captureTree : undefined,
  });
  return {
    lines: parts.map((part) => part.text),
    screenshot: parts.find((part) => part.image)?.image,
  };
}

async function takeScreenshot(
  client: Pick<ToolsClient, "baseUrl">,
  call: CaptureToolCall,
  udid: string,
  signal: AbortSignal
): Promise<MaterializedImage | undefined> {
  try {
    const data = await call("screenshot", { udid }, signal);
    const { url, token } = await client.baseUrl();
    const { images } = await materializeArtifacts(data, {
      toolsUrl: url,
      authToken: token,
      deviceId: udid,
      signal,
    });
    return images[0] ?? (await fetchLegacyScreenshot(data, udid, signal));
  } catch {
    return undefined;
  }
}

async function fetchLegacyScreenshot(
  data: unknown,
  udid: string,
  signal: AbortSignal
): Promise<MaterializedImage | undefined> {
  if (!data || typeof data !== "object") return undefined;
  const { url } = data as { url?: unknown };
  if (typeof url !== "string") return undefined;
  const res = await fetch(url, { signal });
  if (!res.ok) return undefined;
  const png = Buffer.from(await res.arrayBuffer());
  if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return undefined;
  const dir = artifactDir(udid);
  await mkdir(dir, { recursive: true });
  const localPath = join(dir, `screenshot-${Date.now()}.png`);
  await writeFile(localPath, png);
  return { localPath, data: png, mimeType: "image/png" };
}

interface TreeRead {
  tree: string;
  changes?: string[];
}

function changesOf(data: unknown): string[] | undefined {
  const changes = (data as { changes?: unknown } | null)?.changes;
  return Array.isArray(changes) ? changes.map(String) : undefined;
}

async function readTree(
  client: Pick<ToolsClient, "callTool">,
  udid: string,
  withChanges: boolean,
  signal: AbortSignal
): Promise<TreeRead | undefined> {
  try {
    const { data } = await client.callTool(
      "describe",
      { udid, ...(withChanges ? { changes: true } : {}) },
      { signal, headers: { [REUSE_SETTLED_TREE_HEADER]: "1" } }
    );
    const tree = describedTree(data);
    return tree === undefined ? undefined : { tree, changes: changesOf(data) };
  } catch {
    return undefined;
  }
}
