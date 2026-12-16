import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/*
 * App uploads go through node:http(s) with a fixed Content-Length: `fetch`
 * keeps a streamed request body in memory, and a file `Blob` (`openAsBlob`)
 * that cannot be read rejects outside `fetch` and stops the tool-server.
 */

export interface UploadRequest {
  method: "POST" | "PUT";
  /** Credentials and the like. A `Content-Type` here replaces the default. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface UploadResponse {
  status: number;
  text: string;
}

export interface MultipartFields {
  /** The form field that carries the file, e.g. `file`. */
  fileField: string;
  /** Text fields sent before the file. */
  fields?: Record<string, string>;
  /** The file name in the form. Defaults to the file's own name. */
  fileName?: string;
}

class AppFileChangedError extends Error {
  constructor(localPath: string) {
    super(
      `${basename(localPath)} changed during the upload. Wait until the build that writes it ` +
        "finishes, then call boot-device again."
    );
    this.name = "AppFileChangedError";
  }
}

/** The error for a file that changed while it was uploaded, anywhere in the cause chain of `err`. */
export function fileChangedDuringUpload(err: unknown): Error | null {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof AppFileChangedError) return e;
  }
  return null;
}

/** The hub refused the credentials of an upload request (HTTP 401 or 403). */
export class UploadAuthRejectedError extends Error {
  constructor(status: number, text: string) {
    const body = text.trim().slice(0, 300);
    super(body ? `app upload, HTTP ${status}: ${body}` : `app upload, HTTP ${status}`);
    this.name = "UploadAuthRejectedError";
  }
}

/** The error for an upload the hub refused with 401 or 403, anywhere in the cause chain of `err`. */
export function uploadAuthRejected(err: unknown): Error | null {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof UploadAuthRejectedError) return e;
  }
  return null;
}

async function assertUnchanged(localPath: string, before: Stats): Promise<void> {
  const after = await stat(localPath).catch(() => null);
  if (after?.size !== before.size || after.mtimeMs !== before.mtimeMs) {
    throw new AppFileChangedError(localPath);
  }
}

/**
 * The bytes the file had at `stat`, or an error once it changed. The last chunk
 * waits for the check: with it the hub has the whole body and answers.
 */
async function* fileChunks(localPath: string, before: Stats) {
  let held: Buffer | undefined;
  if (before.size > 0) {
    for await (const chunk of createReadStream(localPath, { start: 0, end: before.size - 1 })) {
      if (held) yield held;
      held = chunk as Buffer;
    }
  }
  await assertUnchanged(localPath, before);
  if (held) yield held;
}

async function* concat(...parts: (Buffer | AsyncIterable<Buffer>)[]) {
  for (const part of parts) {
    if (Buffer.isBuffer(part)) yield part;
    else yield* part;
  }
}

function send(
  url: string,
  body: AsyncIterable<Buffer>,
  headers: Record<string, string>,
  { method, signal }: UploadRequest
): Promise<UploadResponse> {
  const target = new URL(url);
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(target, { method, headers, signal });
    req.on("error", reject);
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") })
      );
    });
    pipeline(Readable.from(body), req).catch(reject);
  });
}

function quoted(value: string): string {
  return value.replace(/["\r\n]/g, (char) => encodeURIComponent(char));
}

/** Sends the file alone as the request body, for raw uploads and presigned URLs. */
export async function uploadFile(
  url: string,
  localPath: string,
  request: UploadRequest
): Promise<UploadResponse> {
  const file = await stat(localPath);
  const headers = {
    "Content-Type": "application/octet-stream",
    ...request.headers,
    "Content-Length": String(file.size),
  };
  return send(url, fileChunks(localPath, file), headers, request);
}

/**
 * Sends a `multipart/form-data` body with text fields and the file. Throws on
 * HTTP 401 and 403: the hub refused the credentials.
 */
export async function uploadMultipart(
  url: string,
  localPath: string,
  { fileField, fields = {}, fileName = basename(localPath) }: MultipartFields,
  request: UploadRequest
): Promise<UploadResponse> {
  const boundary = `argent-${randomBytes(12).toString("hex")}`;
  const text = Object.entries(fields).map(
    ([name, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"\r\n\r\n${value}\r\n`
  );
  const head = Buffer.from(
    `${text.join("")}--${boundary}\r\nContent-Disposition: form-data; name="${quoted(fileField)}"; ` +
      `filename="${quoted(fileName)}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const file = await stat(localPath);
  const headers = {
    ...request.headers,
    "Content-Type": `multipart/form-data; boundary=${boundary}`,
    "Content-Length": String(head.length + file.size + tail.length),
  };
  const response = await send(
    url,
    concat(head, fileChunks(localPath, file), tail),
    headers,
    request
  );
  if (response.status === 401 || response.status === 403) {
    throw new UploadAuthRejectedError(response.status, response.text);
  }
  return response;
}
