import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const registry = vi.hoisted(() => ({
  times: {} as Record<string, string>,
  minReleaseAgeMs: 0,
  pmVersion: "10.34.9",
}));
const host = vi.hoisted(() => ({
  clientCode: null as string | null,
  owns: true,
  published: null as unknown,
}));
vi.mock("@argent/update-core", () => ({
  fetchRegistryInfo: async () => ({
    latest: { version: "1.6.0", publishedAt: null },
    times: registry.times,
  }),
  fetchRegistryDocument: async () =>
    host.published === "failed"
      ? { status: "failed" }
      : host.published === null
        ? { status: "not-found" }
        : { status: "ok", json: host.published },
  detectMinReleaseAgeMsForPm: async () => registry.minReleaseAgeMs,
}));
vi.mock("@argent/configuration-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/configuration-core")>()),
  resolveArgentCloudClient: async () =>
    host.clientCode
      ? { ok: false, code: host.clientCode, message: "no client here" }
      : { ok: true, path: "/x/argent-cloud", source: "bundled" },
}));
vi.mock("../src/package-manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/package-manager.js")>()),
  ownsGlobalInstall: () => host.owns,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: () => `${registry.pmVersion}\n`,
}));

import {
  argentCloudRefreshCommand,
  pickArgentCloudTarget,
  planArgentCloudRefresh,
  readInstalledArgentCloud,
} from "../src/argent-cloud-refresh.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-08T00:00:00Z");
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

describe("pickArgentCloudTarget", () => {
  const times = {
    "created": ago(100),
    "modified": ago(0),
    "1.5.2": ago(30),
    "1.5.3": ago(10),
    "1.6.0": ago(1),
    "1.7.0-beta.1": ago(0),
    "2.0.0": ago(5),
  };

  it("picks the newest stable release in range that is newer than the installed one", () => {
    expect(pickArgentCloudTarget("^1.5.2", "1.5.2", times, 0, NOW)).toBe("1.6.0");
    expect(pickArgentCloudTarget("~1.5.2", "1.5.2", times, 0, NOW)).toBe("1.5.3");
    expect(pickArgentCloudTarget("^1.5.2", "1.6.0", times, 0, NOW)).toBeNull();
  });

  it("honors the minimum release age", () => {
    expect(pickArgentCloudTarget("^1.5.2", "1.5.2", times, 3 * DAY, NOW)).toBe("1.5.3");
    expect(pickArgentCloudTarget("^1.5.2", "1.5.2", times, 20 * DAY, NOW)).toBeNull();
  });

  it("picks one when none is installed", () => {
    expect(pickArgentCloudTarget("^1.5.2", null, times, 0, NOW)).toBe("1.6.0");
  });
});

describe("argentCloudRefreshCommand", () => {
  it("re-resolves the dependency under each package manager, keeping Argent's version", () => {
    expect(argentCloudRefreshCommand("npm", "0.38.0")).toEqual({
      bin: "npm",
      args: ["install", "-g", "@swmansion/argent@0.38.0"],
    });
    expect(argentCloudRefreshCommand("pnpm", "0.38.0")).toEqual({
      bin: "pnpm",
      args: ["update", "-g", "--depth", "Infinity", "argent-cloud"],
    });
    expect(argentCloudRefreshCommand("bun", "0.38.0")).toEqual({
      bin: "bun",
      args: ["update", "-g", "argent-cloud"],
    });
    expect(argentCloudRefreshCommand("yarn", "0.38.0")).toEqual({
      bin: "yarn",
      args: ["global", "upgrade", "@swmansion/argent@0.38.0"],
    });
    // Yarn clears the lock entries of the spec Argent was added with.
    expect(argentCloudRefreshCommand("yarn", "0.38.0", "^0.38.0")).toEqual({
      bin: "yarn",
      args: ["global", "upgrade", "@swmansion/argent@^0.38.0"],
    });
  });
});

describe("readInstalledArgentCloud", () => {
  let root: string;

  const write = (file: string, json: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(json));
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-cloud-refresh-")));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads Argent's range and a nested or hoisted argent-cloud", () => {
    const argent = path.join(root, "lib", "node_modules", "@swmansion", "argent");
    write(path.join(argent, "package.json"), { dependencies: { "argent-cloud": "^1.5.2" } });
    expect(readInstalledArgentCloud(argent)).toEqual({ range: "^1.5.2", version: null });

    // Hoisted (Bun, Yarn classic).
    write(path.join(root, "lib", "node_modules", "argent-cloud", "package.json"), {
      version: "1.5.2",
    });
    expect(readInstalledArgentCloud(argent)?.version).toBe("1.5.2");

    // Nested (npm) wins, and is read anew after an update.
    const nested = path.join(argent, "node_modules", "argent-cloud", "package.json");
    write(nested, { version: "1.5.3" });
    expect(readInstalledArgentCloud(argent)?.version).toBe("1.5.3");
    write(nested, { version: "1.6.0" });
    expect(readInstalledArgentCloud(argent)?.version).toBe("1.6.0");
  });

  it.skipIf(process.platform === "win32")(
    "follows a pnpm store symlink to the version it points at now",
    () => {
      const store = path.join(root, ".pnpm");
      const argent = path.join(store, "argent@1", "node_modules", "@swmansion", "argent");
      write(path.join(argent, "package.json"), { dependencies: { "argent-cloud": "^1.5.2" } });
      const link = path.join(store, "argent@1", "node_modules", "argent-cloud");
      for (const v of ["1.5.2", "1.5.3"]) {
        const real = path.join(store, `argent-cloud@${v}`, "node_modules", "argent-cloud");
        write(path.join(real, "package.json"), { version: v });
        if (fs.existsSync(link)) fs.unlinkSync(link);
        fs.symlinkSync(real, link);
        expect(readInstalledArgentCloud(argent)?.version).toBe(v);
      }
    }
  );

  it("is null when Argent declares no argent-cloud", () => {
    write(path.join(root, "package.json"), { dependencies: {} });
    expect(readInstalledArgentCloud(root)).toBeNull();
  });
});

describe("planArgentCloudRefresh", () => {
  let root: string;
  let argent: string;

  const write = (file: string, json: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(json));
  };

  beforeEach(() => {
    // The plan reads the real clock, and the release ages below count from NOW.
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-cloud-plan-")));
    // A pnpm/Bun/Yarn-style global project listing Argent.
    write(path.join(root, "package.json"), { dependencies: { "@swmansion/argent": "^0.38.0" } });
    argent = path.join(root, "node_modules", "@swmansion", "argent");
    write(path.join(argent, "package.json"), { dependencies: { "argent-cloud": "^1.5.2" } });
    write(path.join(root, "node_modules", "argent-cloud", "package.json"), { version: "1.5.2" });
    registry.times = { "1.5.2": ago(30), "1.5.3": ago(10), "1.6.0": ago(1) };
    registry.minReleaseAgeMs = 0;
    registry.pmVersion = "10.34.9";
    host.clientCode = null;
    host.owns = true;
    // The published manifest of the installed Argent: the same dependencies.
    host.published = {
      name: "@swmansion/argent",
      version: "0.38.0",
      dependencies: { "argent-cloud": "^1.5.2" },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is null when the client is the newest in range", async () => {
    registry.times = { "1.5.2": ago(30) };
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toBeNull();
  });

  it("updates Yarn through the spec Argent was added with", async () => {
    expect(await planArgentCloudRefresh("yarn", argent, "0.38.0")).toEqual({
      kind: "refresh",
      installed: "1.5.2",
      target: "1.6.0",
      command: { bin: "yarn", args: ["global", "upgrade", "@swmansion/argent@^0.38.0"] },
    });
  });

  it("skips when a newer release in range is held by the release-age policy", async () => {
    registry.minReleaseAgeMs = 3 * DAY;
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      target: "1.5.3",
      reason: "v1.6.0 is still held by your minimum-release-age policy",
    });
  });

  it("skips pnpm and Bun when a standalone argent-cloud is installed beside Argent", async () => {
    write(path.join(root, "package.json"), {
      dependencies: { "@swmansion/argent": "^0.38.0", "argent-cloud": "^1.5.0" },
    });
    for (const pm of ["pnpm", "bun"] as const) {
      expect(await planArgentCloudRefresh(pm, argent, "0.38.0")).toMatchObject({
        kind: "skip",
        reason: `a standalone argent-cloud is installed globally with ${pm}, and ${pm} would update it too`,
      });
    }
    // Yarn upgrades Argent only.
    expect((await planArgentCloudRefresh("yarn", argent, "0.38.0"))?.kind).toBe("refresh");
  });

  it("offers nothing where no client can run", async () => {
    host.clientCode = "UNSUPPORTED_PLATFORM";
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toBeNull();
    host.clientCode = "UNSUPPORTED_NODE";
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toBeNull();
    // A missing platform package is what a refresh can fix.
    host.clientCode = "BINARY_NOT_INSTALLED";
    expect((await planArgentCloudRefresh("npm", argent, "0.38.0"))?.kind).toBe("refresh");
  });

  it("skips an Argent that is not a registry install", async () => {
    host.owns = false;
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      why: "not_from_registry",
    });
    host.owns = true;

    // npm: a local tarball whose dependencies differ from the published release.
    host.published = {
      name: "@swmansion/argent",
      version: "0.38.0",
      dependencies: { "argent-cloud": "^1.5.0" },
    };
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      why: "not_from_registry",
    });
    host.published = null;
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      why: "not_from_registry",
    });
    // A registry that does not answer, or answers with something other than
    // the manifest, says nothing about the install.
    host.published = { error: "Internal Server Error" };
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toMatchObject({
      why: "registry_unreachable",
    });
    host.published = "failed";
    expect(await planArgentCloudRefresh("npm", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      why: "registry_unreachable",
      reason: expect.stringContaining("the npm registry did not answer"),
    });

    // Yarn, pnpm, and Bun record the spec Argent was added with.
    write(path.join(root, "package.json"), {
      dependencies: { "@swmansion/argent": "file:/tmp/argent.tgz" },
    });
    expect(await planArgentCloudRefresh("yarn", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      reason: expect.stringContaining("file:/tmp/argent.tgz"),
    });
  });

  it("skips pnpm 11 quietly, and Bun before 1.4 with a reason", async () => {
    registry.pmVersion = "11.1.0";
    expect(await planArgentCloudRefresh("pnpm", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      why: "package_manager",
      quiet: true,
    });
    registry.pmVersion = "1.3.9";
    expect(await planArgentCloudRefresh("bun", argent, "0.38.0")).toMatchObject({
      kind: "skip",
      why: "package_manager",
    });
    registry.pmVersion = "1.4.5";
    expect((await planArgentCloudRefresh("bun", argent, "0.38.0"))?.kind).toBe("refresh");
  });
});
