import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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

  it("records each client session apart, and counts a listing in any of them", async () => {
    const memory = await load();
    await memory.rememberArgentCloudLogin(10 * DAY);
    await memory.rememberArgentCloudLogin(40 * DAY, { ARGENT_CLOUD_SESSION: "ci" });
    expect(JSON.parse(await readFile(join(home, "argent-cloud-login.json"), "utf8"))).toEqual({
      lastLoggedInAt: 10 * DAY,
    });
    expect(JSON.parse(await readFile(join(home, "argent-cloud-login-ci.json"), "utf8"))).toEqual({
      lastLoggedInAt: 40 * DAY,
    });
    // A session that is new here, or the default one whose own record lapsed.
    expect(await memory.usedArgentCloudRecently(45 * DAY)).toBe(true);
    expect(await memory.usedArgentCloudRecently(80 * DAY)).toBe(false);

    await memory.rememberArgentCloudLogin(90 * DAY, { SIM_REMOTE_SESSION: "__proto__" });
    expect(await readdir(home)).toContain("argent-cloud-login-__proto__.json");
    expect(await memory.usedArgentCloudRecently(91 * DAY)).toBe(true);
  });

  it("ignores other files in the Argent home", async () => {
    await writeFile(
      join(home, "argent-cloud-login.json.tmp"),
      JSON.stringify({ lastLoggedInAt: DAY })
    );
    await writeFile(join(home, "other.json"), JSON.stringify({ lastLoggedInAt: DAY }));
    expect(await (await load()).usedArgentCloudRecently(2 * DAY)).toBe(false);
  });
});
