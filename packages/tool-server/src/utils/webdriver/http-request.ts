import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface HttpResponse {
  status: number;
  text: string;
  /** Where a redirect points. */
  location?: string;
}

interface HttpRequest {
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  body: Iterable<Buffer> | AsyncIterable<Buffer>;
  signal?: AbortSignal;
}

/**
 * A request `fetch` cannot make: it gives up after 300 s without response
 * headers, which a queued session can exceed, and keeps a streamed body in memory.
 */
export function sendWithoutFetch(
  url: string,
  { method, headers, body, signal }: HttpRequest
): Promise<HttpResponse> {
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
        resolve({
          status: res.statusCode ?? 0,
          text: Buffer.concat(chunks).toString("utf8"),
          location: res.headers.location,
        })
      );
    });
    pipeline(Readable.from(body), req).catch(reject);
  });
}
