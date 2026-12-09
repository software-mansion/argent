import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

vi.unmock("../src/utils/argent-cloud-login-memory");

const DAY = 24 * 60 * 60 * 1000;
let home: string;

async function load() {
  vi.resetModules();
  return import("../src/utils/argent-cloud-login-memory");
}

describe("Argent Cloud login memory", () => {
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "argent-cloud-login-"));
    process.env.ARGENT_HOME_DIR = home;
  });

  afterEach(async () => {
    delete process.env.ARGENT_HOME_DIR;
    await rm(home, { recursive: true, force: true });
  });

  it("remembers a listing for 30 days, across tool-server restarts", async () => {
    const now = 1_000 * DAY;
    let memory = await load();
    expect(await memory.usedArgentCloudRecently(now)).toBe(false);

    await memory.rememberArgentCloudLogin(now);
    expect(JSON.parse(await readFile(join(home, "argent-cloud-login.json"), "utf8"))).toEqual({
      lastLoggedInAt: now,
    });

    memory = await load();
    expect(await memory.usedArgentCloudRecently(now + 29 * DAY)).toBe(true);
    expect(await memory.usedArgentCloudRecently(now + 31 * DAY)).toBe(false);
  });

  it("writes the file at most once a day", async () => {
    const memory = await load();
    await memory.rememberArgentCloudLogin(10 * DAY);
    await memory.rememberArgentCloudLogin(10 * DAY + 60_000);
    expect(JSON.parse(await readFile(join(home, "argent-cloud-login.json"), "utf8"))).toEqual({
      lastLoggedInAt: 10 * DAY,
    });
  });
});
