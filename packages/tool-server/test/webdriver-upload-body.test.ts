import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fileChangedDuringUpload,
  uploadFile,
  uploadMultipart,
} from "../src/utils/webdriver/upload-body";

const dir = mkdtempSync(join(tmpdir(), "argent-upload-body-"));
let close = () => {};

afterEach(() => close());

/** A hub that runs `onRequest` before it reads the body, and answers with what it got. */
async function hub(onRequest: () => void = () => {}) {
  const srv = createServer((req: IncomingMessage, res) => {
    onRequest();
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => res.end(Buffer.concat(chunks)));
    req.on("error", () => {});
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  close = () => {
    srv.closeAllConnections();
    srv.close();
  };
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

describe("app upload", () => {
  it("sends the fields and the file as multipart form data", async () => {
    const app = join(dir, "My App.apk");
    writeFileSync(app, "apk bytes");

    const { status, text } = await uploadMultipart(
      await hub(),
      app,
      { fileField: "file", fields: { name: "x" } },
      { method: "POST" }
    );

    expect(status).toBe(200);
    expect(text).toContain('name="name"\r\n\r\nx\r\n');
    expect(text).toContain('name="file"; filename="My App.apk"');
    expect(text).toContain("\r\n\r\napk bytes\r\n--argent-");
  });

  it.each([
    [
      "multipart",
      (url: string, app: string) =>
        uploadMultipart(url, app, { fileField: "file" }, { method: "POST" }),
    ],
    ["raw", (url: string, app: string) => uploadFile(url, app, { method: "PUT" })],
  ])("fails a %s upload, saying so, when the file changes during it", async (kind, upload) => {
    const app = join(dir, `rebuilt-${kind}.apk`);
    writeFileSync(app, Buffer.alloc(64 * 1024 * 1024, 1));
    const url = await hub(() => appendFileSync(app, "more"));

    const error = await upload(url, app).catch((err: unknown) => err);

    expect(fileChangedDuringUpload(error)?.message).toBe(
      `rebuilt-${kind}.apk changed during the upload. Wait until the build that writes it ` +
        "finishes, then call boot-device again."
    );
  });
});
