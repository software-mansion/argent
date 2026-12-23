import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { sendWithoutFetch, type HttpResponse } from "./http-request";

export type UploadResponse = HttpResponse;

export interface UploadRequest {
  method: "POST" | "PUT";
  /** Credentials and the like. A `Content-Type` here replaces the default. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface MultipartFields {
  /** The form field that carries the file, e.g. `file`. */
  fileField: string;
  /** Text fields sent before the file. */
  fields?: Record<string, string>;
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

/** The first `size` bytes of the file. A shorter body than its Content-Length would hang the hub. */
async function* fileChunks(localPath: string, size: number) {
  let sent = 0;
  if (size > 0) {
    for await (const chunk of createReadStream(localPath, { end: size - 1 })) {
      sent += (chunk as Buffer).length;
      yield chunk as Buffer;
    }
  }
  if (sent !== size) throw new Error(`${basename(localPath)} changed during the upload`);
}

async function* concat(head: Buffer, file: AsyncIterable<Buffer>, tail: Buffer) {
  yield head;
  yield* file;
  yield tail;
}

function quoted(value: string): string {
  return value.replace(/["\r\n]/g, (char) => encodeURIComponent(char));
}

/** Sends the file alone as the request body, for raw uploads and presigned URLs. */
export async function uploadFile(
  url: string,
  localPath: string,
  { method, headers, signal }: UploadRequest
): Promise<UploadResponse> {
  const { size } = await stat(localPath);
  return sendWithoutFetch(url, {
    method,
    headers: {
      "Content-Type": "application/octet-stream",
      ...headers,
      "Content-Length": String(size),
    },
    body: fileChunks(localPath, size),
    signal,
  });
}

/**
 * Sends a `multipart/form-data` body with text fields and the file. Throws on
 * HTTP 401 and 403: the hub refused the credentials.
 */
export async function uploadMultipart(
  url: string,
  localPath: string,
  { fileField, fields = {} }: MultipartFields,
  { method, headers, signal }: UploadRequest
): Promise<UploadResponse> {
  const boundary = `argent-${randomBytes(12).toString("hex")}`;
  const text = Object.entries(fields).map(
    ([name, value]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(name)}"\r\n\r\n${value}\r\n`
  );
  const head = Buffer.from(
    `${text.join("")}--${boundary}\r\nContent-Disposition: form-data; name="${quoted(fileField)}"; ` +
      `filename="${quoted(basename(localPath))}"\r\nContent-Type: application/octet-stream\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const { size } = await stat(localPath);
  const response = await sendWithoutFetch(url, {
    method,
    headers: {
      ...headers,
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": String(head.length + size + tail.length),
    },
    body: concat(head, fileChunks(localPath, size), tail),
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    throw new UploadAuthRejectedError(response.status, response.text);
  }
  return response;
}
