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

  it("sees a login that another tool-server recorded", async () => {
    const mine = await load();
    expect(await mine.usedArgentCloudRecently(10 * DAY)).toBe(false);
    const other = await load();
    await other.rememberArgentCloudLogin(10 * DAY);
    expect(await mine.usedArgentCloudRecently(10 * DAY + 60_000)).toBe(true);
  });

  it("does not trust a time in the future, and replaces it", async () => {
    const memory = await load();
    await memory.rememberArgentCloudLogin(500 * DAY);
    expect(await memory.usedArgentCloudRecently(10 * DAY)).toBe(false);
    await memory.rememberArgentCloudLogin(10 * DAY);
    expect(await memory.usedArgentCloudRecently(11 * DAY)).toBe(true);
  });

  it("keeps each client session apart", async () => {
    const memory = await load();
    await memory.rememberArgentCloudLogin(10 * DAY, { ARGENT_CLOUD_SESSION: "ci" });
    expect(await memory.usedArgentCloudRecently(11 * DAY, {})).toBe(false);
    expect(await memory.usedArgentCloudRecently(11 * DAY, { ARGENT_CLOUD_SESSION: "ci" })).toBe(
      true
    );
    expect(await memory.usedArgentCloudRecently(11 * DAY, { SIM_REMOTE_SESSION: "ci" })).toBe(true);
    await memory.rememberArgentCloudLogin(10 * DAY, { ARGENT_CLOUD_SESSION: "__proto__" });
    expect(
      await memory.usedArgentCloudRecently(11 * DAY, { ARGENT_CLOUD_SESSION: "__proto__" })
    ).toBe(true);
  });
});
