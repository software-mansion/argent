import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { kobitonProvider } from "../src/utils/webdriver/providers/kobiton";
import { UploadAuthRejectedError } from "../src/utils/webdriver/upload-body";

vi.mock("../src/utils/timing", () => ({ sleepOrAbort: async () => true }));

let stop = () => {};
afterEach(() => {
  stop();
  vi.unstubAllEnvs();
});

/** Kobiton's app API and storage; `answers` holds the replies per `METHOD path`, the last one repeats. */
async function kobiton(answers: Record<string, Array<[status: number, body: unknown]>>) {
  const server = createServer((req, res) => {
    const replies = answers[`${req.method} ${req.url}`] ?? [[404, {}]];
    const [status, body] = replies.length > 1 ? replies.shift()! : replies[0]!;
    req.resume().on("end", () => res.writeHead(status).end(JSON.stringify(body)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stop = () => server.close();
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  answers["POST /v2/apps/upload-url"] ??= [
    [200, { app_path: "users/1/demo.apk", url: `${origin}/s3` }],
  ];
  vi.stubEnv("KOBITON_USER", "user");
  vi.stubEnv("KOBITON_API_KEY", "key");
  vi.stubEnv("KOBITON_PORTAL", `${origin}/wd/hub/`);
  return kobitonProvider.hub()!;
}

function appFile(): string {
  const path = join(mkdtempSync(join(tmpdir(), "kobiton-")), "demo.apk");
  writeFileSync(path, "apk");
  return path;
}

const PARSING = "GET /v2/apps/parsing-status?appVersionId=7";

it("uploads an app and waits until Kobiton has processed it", async () => {
  const hub = await kobiton({
    "PUT /s3": [[200, ""]],
    "POST /v2/apps": [[200, { app_id: 1, version_id: 7 }]],
    [PARSING]: [
      [200, { state: "PARSING" }],
      [200, { state: "OK" }],
    ],
  });
  await expect(kobitonProvider.uploadApp!(hub, appFile())).resolves.toBe("kobiton-store:v7");
});

it("blames the credentials for a refusal by the API only, not by the storage", async () => {
  const refusedByApi = await kobiton({ "POST /v2/apps/upload-url": [[401, "Unauthorized"]] });
  await expect(kobitonProvider.uploadApp!(refusedByApi, appFile())).rejects.toBeInstanceOf(
    UploadAuthRejectedError
  );
  stop();
  const refusedByStorage = await kobiton({ "PUT /s3": [[403, "Request has expired"]] });
  await expect(kobitonProvider.uploadApp!(refusedByStorage, appFile())).rejects.toThrow(
    /^HTTP 403: .*Request has expired/
  );
});

it("sends appium:app as kobiton:app, over one passed with it", () => {
  const prepared = kobitonProvider.prepareCapabilities({
    "platformName": "Android",
    "appium:app": "kobiton-store:v2",
    "kobiton:app": "kobiton-store:1",
  });
  expect(prepared).toMatchObject({
    "kobiton:app": "kobiton-store:v2",
    "kobiton:runtime": "appium",
  });
  expect(prepared).not.toHaveProperty("appium:app");
});
