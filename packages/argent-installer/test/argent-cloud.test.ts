import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ArgentCloudInstallError, installArgentCloud } from "../src/argent-cloud.js";

const ASSET = "argent-cloud-test-target";
const BINARY = '#!/bin/sh\necho "argent-cloud 1.4.0"\n';

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function serve(files: Record<string, string>): Promise<Server> {
  const server = createServer((req, res) => {
    const body = files[path.basename(req.url ?? "")];
    res.writeHead(body === undefined ? 404 : 200);
    res.end(body);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe.skipIf(process.platform === "win32")("installArgentCloud", () => {
  let home: string;
  let server: Server | undefined;
  const savedHome = process.env.HOME;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "argent-cloud-install-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    server?.close();
    server = undefined;
    process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function installFrom(files: Record<string, string>) {
    server = await serve(files);
    const { port } = server.address() as AddressInfo;
    return installArgentCloud({ asset: ASSET, version: null, baseUrl: `http://127.0.0.1:${port}` });
  }

  it("installs a download that matches SHA256SUMS and points sim-remote at it", async () => {
    const binDir = path.join(home, ".local", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "sim-remote"), "old");

    const installed = await installFrom({
      [ASSET]: BINARY,
      SHA256SUMS: `${sha256("other")}  argent-cloud-other\n${sha256(BINARY)}  ${ASSET}\n`,
    });

    expect(installed).toEqual({ path: path.join(binDir, "argent-cloud"), version: "1.4.0" });
    expect(fs.readlinkSync(path.join(binDir, "sim-remote"))).toBe("argent-cloud");
  });

  it("fails when the installed binary does not report a recent enough version", async () => {
    const old = '#!/bin/sh\necho "argent-cloud 1.2.0"\n';

    await expect(
      installFrom({ [ASSET]: old, SHA256SUMS: `${sha256(old)}  ${ASSET}\n` })
    ).rejects.toThrow("does not report argent-cloud 1.3.0 or newer");
  });

  it("installs nothing when the download does not match SHA256SUMS", async () => {
    const install = installFrom({
      [ASSET]: BINARY,
      SHA256SUMS: `${sha256("tampered")}  ${ASSET}\n`,
    });

    await expect(install).rejects.toThrow(ArgentCloudInstallError);
    await expect(install).rejects.toThrow("does not match its SHA256SUMS entry");
    expect(fs.existsSync(path.join(home, ".local", "bin", "argent-cloud"))).toBe(false);
  });
});
