import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { runSnapshot, warmSnapshotCapture } from "../../src/tools/flows/flow-visual";
import { HostProjectAccess } from "../../src/tools/flows/project-access";
import { ArtifactStore } from "../../src/artifacts";
import {
  compareScreenshots,
  writeContextDiff,
  type CompareScreenshotsOptions,
} from "../../src/tools/screenshot-diff/screenshot-diff";
import { settleOnPixels, settlesOnPixels } from "../../src/tools/flows/flow-pixels";
import {
  settleTree,
  invokeOnDevice,
  waitForFrame,
  type ActionEnv,
} from "../../src/tools/flows/flow-actions";
import { redirectTmpdir } from "../helpers/tmpdir-env";
import {
  __resetUiOrientationForTests,
  setUiOrientationSourceProvider,
} from "../../src/utils/ios-ui-orientation";
import { nativePointToUi } from "../../src/utils/ui-orientation";

// Stub settle + capture so the tests exercise only the baseline write/diff decision.
const h = vi.hoisted(() => ({
  shotPath: "",
  mismatchPercentage: 0,
  writeContextDiff: false,
  /** Set by the differ mock: the context diff it wrote inside outputDir. */
  contextDiffPath: "",
  /** Set by the context-diff mock: the scratch dir runSnapshot asked it to write into. */
  outputDir: "",
  /** Set by the differ mock: the currentPath it was asked to compare. */
  diffCurrentPath: "",
  /** Set by the differ mock: that file's bytes, which a pass sweeps from scratch. */
  diffCurrentBytes: Buffer.alloc(0),
  /** Set by the differ mock: the top-mask policy it was passed. */
  diffTopMask: "" as "" | NonNullable<CompareScreenshotsOptions["topMask"]>,
  /** What the waitForFrame mock resolves a cropOn selector to. */
  cropFrame: undefined as
    undefined | "aborted" | { x: number; y: number; width: number; height: number },
  /** The warning the waitForFrame mock gives with the frame (a part match on a cut tree). */
  cropWarning: undefined as undefined | string,
  /** When set, the waitForFrame mock rejects with this (a tree-source outage). */
  cropFrameError: null as null | Error,
  dimensionMismatch: null as null | {
    expected: { width: number; height: number };
    actual: { width: number; height: number };
  },
}));

vi.mock("../../src/tools/flows/flow-actions", () => ({
  settleTree: vi.fn(async () => ({})),
  invokeOnDevice: vi.fn(async () => ({ image: { hostPath: h.shotPath } })),
  waitForFrame: vi.fn(async () => {
    if (h.cropFrameError) throw h.cropFrameError;
    if (h.cropFrame === undefined) return { fail: { ok: false, reason: CROP_MISS } };
    if (h.cropFrame === "aborted") return { fail: { ok: false, aborted: true } };
    return { frame: h.cropFrame, ...(h.cropWarning ? { warning: h.cropWarning } : {}) };
  }),
}));

vi.mock("../../src/tools/screenshot-diff/screenshot-diff", () => ({
  compareScreenshots: vi.fn(async (options: CompareScreenshotsOptions) => {
    h.diffCurrentPath = options.currentPath;
    h.diffCurrentBytes = await (await import("node:fs/promises")).readFile(options.currentPath);
    h.diffTopMask = options.topMask ?? "status-bar";
    if (h.dimensionMismatch) {
      return { mismatchPercentage: 0, dimensionMismatch: h.dimensionMismatch };
    }
    return { mismatchPercentage: h.mismatchPercentage };
  }),
  writeContextDiff: vi.fn(async (_comparison: unknown, destination: string) => {
    const { writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    h.outputDir = dirname(destination);
    if (!h.writeContextDiff) return false;
    await writeFile(destination, Buffer.alloc(4));
    h.contextDiffPath = destination;
    return true;
  }),
}));

vi.mock("../../src/tools/flows/flow-pixels", () => ({
  settlesOnPixels: vi.fn(async () => false),
  settleOnPixels: vi.fn(async () => "still"),
}));

/** The reason the waitForFrame mock gives for a cropOn miss. */
const CROP_MISS = 'no visible element matched selector text="Header"';

const env = {
  device: { platform: "ios", id: "SIM" },
  signal: undefined,
  ctx: { artifacts: new ArtifactStore() },
} as unknown as ActionEnv;

/** The same simulator model, reached over sim-remote instead of locally. */
const remoteEnv = {
  device: { platform: "ios-remote", id: "remote:SIM" },
  signal: undefined,
  ctx: { artifacts: new ArtifactStore() },
} as unknown as ActionEnv;

let tmpDir = "";
let osTmpdir: string;
let restoreTmpdir: () => void = () => {};

/** Minimal PNG stand-in: runSnapshot reads only the IHDR width/height bytes. */
async function writeFakePng(file: string, w = 390, h_ = 844): Promise<void> {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h_, 20);
  await fs.writeFile(file, buf);
}

/** Real PNG for the cropOn tests — the crop decodes actual pixel data. */
async function writeRealPng(file: string, w: number, h_: number): Promise<void> {
  const png = new PNG({ width: w, height: h_ });
  png.data.fill(128);
  await fs.writeFile(file, PNG.sync.write(png));
}

async function pngSize(file: string): Promise<{ w: number; h: number }> {
  const png = PNG.sync.read(await fs.readFile(file));
  return { w: png.width, h: png.height };
}

/**
 * Coordinate-encoded PNG: every pixel's channels name its own position
 * (r = x, g = y, b = x + y), so a test can assert exactly WHICH region of the
 * capture a crop contains — a transposed or shifted rect carries the wrong
 * coordinates, where a uniform fill would make wrong pixels look right.
 */
async function writeCoordPng(file: string, w: number, h_: number): Promise<void> {
  const png = new PNG({ width: w, height: h_ });
  for (let y = 0; y < h_; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      png.data[i] = x & 0xff;
      png.data[i + 1] = y & 0xff;
      png.data[i + 2] = (x + y) & 0xff;
      png.data[i + 3] = 255;
    }
  }
  await fs.writeFile(file, PNG.sync.write(png));
}

async function pngPixel(file: string, x: number, y: number): Promise<[number, number, number]> {
  const png = PNG.sync.read(await fs.readFile(file));
  const i = (y * png.width + x) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2]];
}

function opts(overrides: Partial<Parameters<typeof runSnapshot>[1]> = {}) {
  return {
    baselineDir: path.join(tmpDir, "__baselines__", "checkout"),
    name: "home",
    maxMismatch: 0.5,
    updateBaselines: false,
    appIdentity: "/apps/app-a",
    seenKeys: new Map<string, string>(),
    project: new HostProjectAccess(),
    ...overrides,
  };
}

const baselinePath = () => path.join(tmpDir, "__baselines__", "checkout", "home__ios-390x844.png");

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-visual-"));
  // runSnapshot mkdtemps its crop and diff scratch dirs under os.tmpdir() and
  // deliberately leaves whichever file it registered as an artifact in place —
  // from there the dir belongs to whoever consumes the artifact. Here that is
  // the test, so os.tmpdir() points inside tmpDir and the sweep below takes it.
  osTmpdir = path.join(tmpDir, "os-tmpdir");
  await fs.mkdir(osTmpdir);
  restoreTmpdir = redirectTmpdir(osTmpdir);
  h.shotPath = path.join(tmpDir, "shot.png");
  h.mismatchPercentage = 0;
  h.writeContextDiff = false;
  h.contextDiffPath = "";
  h.outputDir = "";
  h.diffCurrentPath = "";
  h.diffTopMask = "";
  h.cropFrame = undefined;
  h.cropFrameError = null;
  h.dimensionMismatch = null;
  await writeFakePng(h.shotPath);
});
afterEach(async () => {
  restoreTmpdir();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("runSnapshot baselines", () => {
  it("carries the capture's warning, and none without one", async () => {
    // A foldable whose panel could not be resolved: the screenshot tool warns,
    // and the step owes that to the report on whatever outcome it reaches.
    const warning = "The panel this foldable simulator renders to could not be resolved (…)";
    vi.mocked(invokeOnDevice).mockResolvedValueOnce({ image: { hostPath: h.shotPath }, warning });
    const warned = await runSnapshot(env, opts({ updateBaselines: true }));
    expect(warned.status).toBe("pass");
    expect(warned.warning).toBe(warning);

    const plain = await runSnapshot(env, opts());
    expect(plain).not.toHaveProperty("warning");
  });

  it("captures at full resolution, kept out of the agent context", async () => {
    // The baseline key carries the capture's WxH, so any other scale misses
    // every baseline committed at full resolution.
    vi.mocked(invokeOnDevice).mockClear();
    await runSnapshot(env, opts());
    expect(vi.mocked(invokeOnDevice)).toHaveBeenCalledWith(env, "screenshot", {
      scale: 1.0,
      includeImageInContext: false,
    });
  });

  it("fails a missing baseline without seeding one", async () => {
    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("fail");
    expect(r.reason).toContain('no baseline for "home"');
    expect(r.reason).toContain("--update-baselines");
    // Nothing written: seeding on failure would make this unreviewed capture
    // the truth a re-run silently passes against.
    await expect(fs.access(baselinePath())).rejects.toThrow();
    expect(r.artifacts?.current).toMatchObject({ hostPath: h.shotPath });
    expect(r.artifacts?.baseline).toBeUndefined();
  });

  it("writes a missing baseline and passes under updateBaselines", async () => {
    const r = await runSnapshot(env, opts({ updateBaselines: true }));

    expect(r.status).toBe("pass");
    expect(r.reason).toContain("baseline written");
    await expect(fs.access(baselinePath())).resolves.toBeUndefined();
    // The baseline travels as an artifact handle, not a raw host path.
    expect(r.artifacts?.baseline).toMatchObject({
      __argentArtifact: true,
      kind: "screenshot",
      hostPath: baselinePath(),
      mimeType: "image/png",
    });
    // Full-screen keys carry no `-crop-` suffix — that is cropOn-only identity.
    expect(r.snapshotKey).toBe("home__ios-390x844");
    expect(r.snapshotKey).not.toContain("-crop-");
  });

  it("refreshes an existing baseline under updateBaselines", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    const r = await runSnapshot(env, opts({ updateBaselines: true }));

    expect(r.status).toBe("pass");
    expect(r.reason).toContain("baseline updated");
  });

  it("diffs against an existing baseline", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("pass");
    expect(r.reason).toContain("diff 0.00%");
    expect(h.diffTopMask).toBe("status-bar");
    // A clean pass carries no artifacts — there is nothing to look at, and
    // handles would make renderers fetch two full-res PNGs just to print paths.
    expect(r.artifacts).toBeUndefined();
    expect(r.snapshotKey).toBeUndefined();
  });

  it("compares a Mac window's top band: it is the title bar and toolbar, not a status bar", async () => {
    const macEnv = { ...env, device: { platform: "macos", id: "macos-app-com.example.notes" } };
    const macBaseline = path.join(tmpDir, "__baselines__", "checkout", "home__macos-390x844.png");
    await fs.mkdir(path.dirname(macBaseline), { recursive: true });
    await writeFakePng(macBaseline);

    const r = await runSnapshot(macEnv as unknown as ActionEnv, opts());

    expect(r.status).toBe("pass");
    expect(h.diffTopMask).toBe("none");
  });

  it("fails a dimension-mismatch bail instead of passing its 0% mismatch", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());
    h.dimensionMismatch = {
      expected: { width: 844, height: 390 },
      actual: { width: 390, height: 844 },
    };

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("fail");
    expect(r.reason).toContain("844x390");
    expect(r.reason).toContain("390x844");
    expect(r.reason).toContain("nothing was compared");
    expect(r.artifacts?.baseline).toMatchObject({ __argentArtifact: true });
    expect(r.artifacts?.current).toMatchObject({ hostPath: h.shotPath });
  });

  it("fails an over-threshold diff and exposes the context diff as an artifact", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());
    h.mismatchPercentage = 3.1;
    h.writeContextDiff = true;

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("fail");
    expect(r.reason).toContain("diff 3.10% > 0.5%");
    // The key an exporter (CLI --output) names the three roles by.
    expect(r.snapshotKey).toBe("home__ios-390x844");
    expect(r.artifacts?.baseline).toMatchObject({ __argentArtifact: true });
    expect(r.artifacts?.current).toMatchObject({ hostPath: h.shotPath });
    expect(r.artifacts?.diff).toMatchObject({
      __argentArtifact: true,
      kind: "screenshot-diff-context",
      hostPath: h.contextDiffPath,
      filename: "home__ios-390x844-diff.png",
    });
  });

  it("passes a diff exactly at maxMismatch despite float error, and fails one pixel over", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    // 3000x4800: 100800 px is exactly 0.7% but computes 0.7000000000000001.
    h.mismatchPercentage = (100800 / 14_400_000) * 100;
    expect((await runSnapshot(env, opts({ maxMismatch: 0.7 }))).status).toBe("pass");

    h.mismatchPercentage = (100801 / 14_400_000) * 100;
    expect((await runSnapshot(env, opts({ maxMismatch: 0.7 }))).status).toBe("fail");

    // 1206x2622: 59505 px is one over 1.8818%, yet within 1e-9 points of it.
    h.mismatchPercentage = (59505 / 3_162_132) * 100;
    expect((await runSnapshot(env, opts({ maxMismatch: 1.8818 }))).status).toBe("fail");
  });

  it("fails without a diff artifact when the differ produced no context image", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());
    h.mismatchPercentage = 100;

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("fail");
    expect(r.artifacts?.baseline).toMatchObject({ __argentArtifact: true });
    expect(r.artifacts?.current).toMatchObject({ hostPath: h.shotPath });
    expect(r.artifacts?.diff).toBeUndefined();
  });
});

describe("runSnapshot cross-app key collision", () => {
  // The run already captured this key from another app — flow-run's seenKeys
  // record, pre-seeded the way a prior snapshot step would leave it.
  const seenFromAppB = () => new Map([["home__ios-390x844", "/apps/app-b"]]);

  it("fails a key already captured from a different app instead of overwriting its baseline", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await fs.writeFile(baselinePath(), Buffer.from("app-b pixels"));

    const r = await runSnapshot(env, opts({ updateBaselines: true, seenKeys: seenFromAppB() }));

    expect(r.status).toBe("fail");
    expect(r.reason).toContain(
      'snapshot "home" was already captured in this run on another device or from another app (/apps/app-b)'
    );
    expect(r.reason).toContain("home__ios-390x844.png");
    expect(r.reason).toContain("its own snapshot names");
    expect(r.snapshotKey).toBe("home__ios-390x844");
    // The other app's baseline survived — updateBaselines wrote nothing.
    await expect(fs.readFile(baselinePath(), "utf8")).resolves.toBe("app-b pixels");
  });

  it("fails before comparing anything in plain compare mode", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());
    vi.mocked(compareScreenshots).mockClear();

    const r = await runSnapshot(env, opts({ seenKeys: seenFromAppB() }));

    expect(r.status).toBe("fail");
    expect(r.reason).toContain(
      "already captured in this run on another device or from another app"
    );
    expect(vi.mocked(compareScreenshots)).not.toHaveBeenCalled();
  });

  it("allows recapturing a key from the same app", async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    const r = await runSnapshot(
      env,
      opts({ seenKeys: new Map([["home__ios-390x844", "/apps/app-a"]]) })
    );

    expect(r.status).toBe("pass");
  });
});

describe("runSnapshot settle", () => {
  it("proceeds to capture when the tree source is down", async () => {
    // settleTree throws when every read attempt failed (native devtools
    // disconnected). The capture reads pixels, not the tree — the snapshot
    // must still capture and compare instead of reporting an error.
    vi.mocked(settleTree).mockRejectedValueOnce(new Error("native devtools is unavailable"));
    vi.mocked(invokeOnDevice).mockClear();
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("pass");
    expect(vi.mocked(invokeOnDevice)).toHaveBeenCalledWith(env, "screenshot", expect.anything());
  });

  it("skips without capturing when the run was aborted during settle", async () => {
    vi.mocked(settleTree).mockResolvedValueOnce(undefined);
    vi.mocked(invokeOnDevice).mockClear();
    const abortedEnv = { ...env, signal: { aborted: true } } as unknown as ActionEnv;

    const r = await runSnapshot(abortedEnv, opts());

    expect(r.status).toBe("skip");
    expect(r.reason).toContain("aborted");
    expect(vi.mocked(invokeOnDevice)).not.toHaveBeenCalled();
  });

  it("settles a tree-sourced platform before capturing", async () => {
    vi.mocked(settleTree).mockClear();
    vi.mocked(invokeOnDevice).mockClear();
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    await runSnapshot(env, opts());

    expect(vi.mocked(settleTree)).toHaveBeenCalledOnce();
    expect(vi.mocked(invokeOnDevice)).toHaveBeenCalledWith(env, "screenshot", expect.anything());
  });

  it("settles on captures where they are cheap, without reading the tree", async () => {
    vi.mocked(settlesOnPixels).mockResolvedValueOnce(true);
    vi.mocked(settleOnPixels).mockClear();
    vi.mocked(settleTree).mockClear();
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("pass");
    expect(vi.mocked(settleOnPixels)).toHaveBeenCalledOnce();
    expect(vi.mocked(settleTree)).not.toHaveBeenCalled();
  });

  it("captures after a capture settle that never stopped moving, without a tree settle", async () => {
    vi.mocked(settlesOnPixels).mockResolvedValueOnce(true);
    vi.mocked(settleOnPixels).mockResolvedValueOnce("moving");
    vi.mocked(settleTree).mockClear();
    vi.mocked(invokeOnDevice).mockClear();
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    await runSnapshot(env, opts());

    expect(vi.mocked(settleTree)).not.toHaveBeenCalled();
    expect(vi.mocked(invokeOnDevice)).toHaveBeenCalledWith(env, "screenshot", expect.anything());
  });

  it("falls back to the tree settle when no two captures could be compared", async () => {
    vi.mocked(settlesOnPixels).mockResolvedValueOnce(true);
    vi.mocked(settleOnPixels).mockResolvedValueOnce("blind");
    vi.mocked(settleTree).mockClear();
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());

    await runSnapshot(env, opts());

    expect(vi.mocked(settleTree)).toHaveBeenCalledOnce();
  });

  it("skips the settle on a platform with no flow tree source, and still captures", async () => {
    // Flows have no harmony tree source, so a settle read would always fail.
    vi.mocked(settleTree).mockClear();
    vi.mocked(invokeOnDevice).mockClear();
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(path.join(tmpDir, "__baselines__", "checkout", "home__harmony-390x844.png"));
    const harmonyEnv = {
      ...env,
      device: { platform: "harmony", kind: "device", id: "harmony-127.0.0.1:5555" },
    } as unknown as ActionEnv;

    const r = await runSnapshot(harmonyEnv, opts());

    expect(r.status).toBe("pass");
    expect(vi.mocked(settleTree)).not.toHaveBeenCalled();
    expect(vi.mocked(invokeOnDevice)).toHaveBeenCalledWith(
      harmonyEnv,
      "screenshot",
      expect.anything()
    );
  });
});

describe("runSnapshot diff-dir cleanup", () => {
  const seedBaseline = async () => {
    await fs.mkdir(path.dirname(baselinePath()), { recursive: true });
    await writeFakePng(baselinePath());
  };

  const leftoverDiffDirs = async () =>
    (await fs.readdir(osTmpdir)).filter((entry) => entry.startsWith("argent-e2e-diff-"));

  it("writes no diff and removes the whole scratch dir on a within-tolerance pass", async () => {
    await seedBaseline();
    h.mismatchPercentage = 0.2;
    vi.mocked(writeContextDiff).mockClear();

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("pass");
    expect(vi.mocked(writeContextDiff)).not.toHaveBeenCalled();
    await expect(leftoverDiffDirs()).resolves.toEqual([]);
  });

  it("keeps only the registered context diff on failure", async () => {
    await seedBaseline();
    h.mismatchPercentage = 3.1;
    h.writeContextDiff = true;

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("fail");
    // The registered artifact's host path must survive for materialization…
    await expect(fs.access(h.contextDiffPath)).resolves.toBeUndefined();
    // …and it is the only leftover — the unregistered full-res diff is gone.
    await expect(fs.readdir(h.outputDir)).resolves.toEqual([path.basename(h.contextDiffPath)]);
  });

  it("removes the scratch dir when a failure produced no context diff", async () => {
    await seedBaseline();
    h.mismatchPercentage = 100;

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("fail");
    await expect(fs.access(h.outputDir)).rejects.toThrow();
  });

  it("removes the scratch dir on a dimension-mismatch bail", async () => {
    await seedBaseline();
    h.dimensionMismatch = {
      expected: { width: 844, height: 390 },
      actual: { width: 390, height: 844 },
    };

    const r = await runSnapshot(env, opts());

    expect(r.status).toBe("fail");
    await expect(leftoverDiffDirs()).resolves.toEqual([]);
  });
});

describe("runSnapshot cropOn", () => {
  const cropOn = { text: "Header", loose: true };
  // A cropOn key = full-capture dims + hash of the canonical selector identity
  // ([text, textMatches, identifier, role, loose]) — recomputed here
  // independently to pin the on-disk format.
  const cropKey = `home__ios-100x200-crop-${createHash("sha256")
    .update(JSON.stringify(["Header", null, null, null, true]))
    .digest("hex")
    .slice(0, 8)}`;
  // 100×200 capture; the frame's pixel rect is x 25–75, y 50–100 → a 50×50 crop.
  const frame = { x: 0.25, y: 0.25, width: 0.5, height: 0.25 };
  const cropBaselinePath = () => path.join(tmpDir, "__baselines__", "checkout", `${cropKey}.png`);

  beforeEach(async () => {
    await writeRealPng(h.shotPath, 100, 200);
    h.cropFrame = frame;
    h.cropWarning = undefined;
  });

  it("carries the crop element's warning onto the outcome", async () => {
    h.cropWarning = "The UI tree was cut at a size limit, and ...";
    await fs.mkdir(path.dirname(cropBaselinePath()), { recursive: true });
    await writeRealPng(cropBaselinePath(), 50, 50);

    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("pass");
    expect(r.warning).toBe(h.cropWarning);
  });

  it("stores the cropped region as the baseline, keyed by the full capture", async () => {
    vi.mocked(settleTree).mockClear();

    const r = await runSnapshot(env, opts({ updateBaselines: true, cropOn }));

    expect(r.status).toBe("pass");
    expect(vi.mocked(waitForFrame)).toHaveBeenCalledWith(env, cropOn);
    // waitForFrame settles internally — the plain settle must not run too.
    expect(vi.mocked(settleTree)).not.toHaveBeenCalled();
    // Key: the FULL capture's dimensions (device-class identity) plus the
    // selector hash (crop identity). Content: the crop.
    expect(r.snapshotKey).toBe(cropKey);
    await expect(pngSize(cropBaselinePath())).resolves.toEqual({ w: 50, h: 50 });
  });

  it("keys a crop with a state apart from the same crop without one", async () => {
    const r = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { ...cropOn, loose: false, checked: true } })
    );
    const stateless = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { ...cropOn, loose: false } })
    );
    expect(r.snapshotKey).toMatch(/^home__ios-100x200-crop-[0-9a-f]{8}$/);
    expect(r.snapshotKey).not.toBe(stateless.snapshotKey);
  });

  it("keeps the key of a scoped crop, and keys a `has` crop apart", async () => {
    // [own, any, within, after, next]: the format before `has`, recomputed
    // independently, so committed baselines of scoped crops keep their names.
    const card = [null, null, "card", null, false];
    const scopedKey = `home__ios-100x200-crop-${createHash("sha256")
      .update(JSON.stringify(["Header", null, null, null, false, false, card, null, null]))
      .digest("hex")
      .slice(0, 8)}`;
    const scoped = { text: "Header", within: { identifier: "card" } };

    const r = await runSnapshot(env, opts({ updateBaselines: true, cropOn: scoped }));
    const withHas = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { ...scoped, has: { text: "Title" } } })
    );

    expect(r.snapshotKey).toBe(scopedKey);
    expect(withHas.snapshotKey).toMatch(/^home__ios-100x200-crop-[0-9a-f]{8}$/);
    expect(withHas.snapshotKey).not.toBe(scopedKey);
  });

  it("keys crops that differ only in index apart, and keeps the key without one", async () => {
    const keyOf = async (index?: number) =>
      (
        await runSnapshot(
          env,
          opts({
            updateBaselines: true,
            cropOn: { ...cropOn, ...(index === undefined ? {} : { index }) },
          })
        )
      ).snapshotKey;

    const keys = [await keyOf(), await keyOf(0), await keyOf(1)];

    expect(keys[0]).toBe(cropKey);
    expect(new Set(keys).size).toBe(3);
  });

  it("keys crops of two exact texts apart", async () => {
    const follow = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { textEquals: "Follow" } })
    );
    const save = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { textEquals: "Save" } })
    );
    expect(follow.snapshotKey).toMatch(/^home__ios-100x200-crop-[0-9a-f]{8}$/);
    expect(follow.snapshotKey).not.toBe(save.snapshotKey);
  });

  it("compares the cropped image and sweeps the crop scratch dir on a pass", async () => {
    await fs.mkdir(path.dirname(cropBaselinePath()), { recursive: true });
    await writeRealPng(cropBaselinePath(), 50, 50);

    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("pass");
    // The differ compared the cropped scratch file, not the full capture…
    expect(h.diffCurrentPath).not.toBe(h.shotPath);
    expect(path.basename(h.diffCurrentPath)).toBe(`${cropKey}.png`);
    // Crops are never top-masked — the top of a crop is element content, not
    // the full screen's status bar.
    expect(h.diffTopMask).toBe("none");
    // …and the unregistered crop did not outlive the call.
    await expect(fs.access(path.dirname(h.diffCurrentPath))).rejects.toThrow();
  });

  it("never masks a crop, even one overlapping the status-bar band", async () => {
    // y 0.02–0.10 overlaps the top band — but masking a crop's overlap would
    // degenerate into comparing NOTHING for an element fully inside the band
    // (a vacuous pass), so a crop compares every pixel wherever it sits.
    h.cropFrame = { x: 0, y: 0.02, width: 0.5, height: 0.08 };
    await fs.mkdir(path.dirname(cropBaselinePath()), { recursive: true });
    await writeRealPng(cropBaselinePath(), 50, 16);

    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("pass");
    expect(h.diffTopMask).toBe("none");
  });

  it("crops exactly the frame's pixel rect from the capture", async () => {
    await writeCoordPng(h.shotPath, 100, 200);

    const r = await runSnapshot(env, opts({ updateBaselines: true, cropOn }));

    expect(r.status).toBe("pass");
    // frame {x: 0.25, y: 0.25, w: 0.5, h: 0.25} on 100×200 → rect x 25–75,
    // y 50–100. The corner pixels' coordinate encoding pins the exact rect.
    await expect(pngPixel(cropBaselinePath(), 0, 0)).resolves.toEqual([25, 50, 75]);
    await expect(pngPixel(cropBaselinePath(), 49, 0)).resolves.toEqual([74, 50, 124]);
    await expect(pngPixel(cropBaselinePath(), 0, 49)).resolves.toEqual([25, 99, 124]);
    await expect(pngPixel(cropBaselinePath(), 49, 49)).resolves.toEqual([74, 99, 173]);
  });

  it("propagates a tree-source outage while resolving cropOn as an error", async () => {
    // Deliberate asymmetry with the full-screen path's swallowed settle
    // outage: without a tree there is no frame, and degrading to a full-screen
    // capture would "compare" the whole screen against a cropped baseline.
    // flow-run's snapshot arm turns the throw into a step error.
    h.cropFrameError = new Error("native devtools disconnected");
    vi.mocked(invokeOnDevice).mockClear();

    await expect(runSnapshot(env, opts({ cropOn }))).rejects.toThrow(
      "native devtools disconnected"
    );
    // Failed before capturing — no screenshot was taken.
    expect(vi.mocked(invokeOnDevice)).not.toHaveBeenCalled();
  });

  it("returns the cropped image as `current` on a missing baseline", async () => {
    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("fail");
    expect(r.reason).toContain('no baseline for "home"');
    const current = r.artifacts?.current as { hostPath: string };
    expect(current.hostPath).not.toBe(h.shotPath);
    // The artifact is what would have been compared — the crop, kept alive
    // past the scratch-dir sweep for later materialization.
    await expect(pngSize(current.hostPath)).resolves.toEqual({ w: 50, h: 50 });
  });

  it("keeps only the registered cropped `current` on an over-threshold failure", async () => {
    await fs.mkdir(path.dirname(cropBaselinePath()), { recursive: true });
    await writeRealPng(cropBaselinePath(), 50, 50);
    h.mismatchPercentage = 3.1;

    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("fail");
    const current = r.artifacts?.current as { hostPath: string; filename: string };
    await expect(pngSize(current.hostPath)).resolves.toEqual({ w: 50, h: 50 });
    await expect(fs.readdir(path.dirname(current.hostPath))).resolves.toEqual([`${cropKey}.png`]);
    // The crop file on disk shares the baseline's basename, and a remote client
    // materializes downloads by filename — the two handles must not collide.
    expect(current.filename).toBe(`${cropKey}-current.png`);
    expect(r.artifacts?.baseline).toMatchObject({ filename: `${cropKey}.png` });
  });

  it("fails with the reason of the miss without capturing when cropOn never resolves", async () => {
    h.cropFrame = undefined;
    vi.mocked(invokeOnDevice).mockClear();

    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("fail");
    expect(r.reason).toBe(CROP_MISS);
    expect(vi.mocked(invokeOnDevice)).not.toHaveBeenCalled();
  });

  it("skips without capturing when the run is aborted while resolving cropOn", async () => {
    h.cropFrame = "aborted";
    vi.mocked(invokeOnDevice).mockClear();

    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("skip");
    expect(r.reason).toContain("aborted");
    expect(vi.mocked(invokeOnDevice)).not.toHaveBeenCalled();
  });

  it("names element-size drift on a dimension-mismatch bail", async () => {
    await fs.mkdir(path.dirname(cropBaselinePath()), { recursive: true });
    await writeRealPng(cropBaselinePath(), 50, 60);
    h.dimensionMismatch = {
      expected: { width: 50, height: 60 },
      actual: { width: 50, height: 50 },
    };

    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("fail");
    expect(r.reason).toContain("cropOn region is 50x50");
    expect(r.reason).toContain("crop a fixed-size container");
    // Same collision risk as the over-threshold path: both handles download.
    expect(r.artifacts?.current).toMatchObject({ filename: `${cropKey}-current.png` });
    expect(r.artifacts?.baseline).toMatchObject({ filename: `${cropKey}.png` });
  });

  it("fails a sub-pixel crop region instead of writing an empty PNG", async () => {
    h.cropFrame = { x: 0.5, y: 0.5, width: 0.001, height: 0.001 };
    const r = await runSnapshot(env, opts({ cropOn }));

    expect(r.status).toBe("fail");
    expect(r.reason).toContain("empty at this resolution");
    // The key still names the failure for an exporter (CLI --output), and the
    // FULL capture is attached as `current` — no crop exists to show.
    expect(r.snapshotKey).toBe(cropKey);
    expect(r.artifacts?.current).toMatchObject({ hostPath: h.shotPath });
    // The crop scratch dir (which never received a file) was swept. os.tmpdir()
    // is this test's own, so the listing shows this run's crop dirs and nothing
    // a concurrent run left in flight.
    const leftoverCropDirs = (await fs.readdir(osTmpdir)).filter((e) =>
      e.startsWith("argent-flow-crop-")
    );
    expect(leftoverCropDirs).toEqual([]);
  });

  it("keys same-name snapshots with different cropOn selectors to distinct baselines", async () => {
    const r1 = await runSnapshot(env, opts({ updateBaselines: true, cropOn: { text: "Header" } }));
    const r2 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { identifier: "hdr" } })
    );

    expect(r1.snapshotKey).toContain("-crop-");
    expect(r2.snapshotKey).toContain("-crop-");
    expect(r1.snapshotKey).not.toBe(r2.snapshotKey);
    // Two baseline files on disk — the second write did not clobber the first.
    const files = await fs.readdir(path.join(tmpDir, "__baselines__", "checkout"));
    expect(files.sort()).toEqual([`${r1.snapshotKey}.png`, `${r2.snapshotKey}.png`].sort());
  });

  it("keys same-name crops that differ only by scope to distinct baselines", async () => {
    const r1 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { text: "Toggle", within: { identifier: "row-1" } } })
    );
    const r2 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { text: "Toggle", within: { identifier: "row-2" } } })
    );

    expect(r1.snapshotKey).not.toBe(r2.snapshotKey);
    // Two baseline files on disk — row-2 did not overwrite row-1's baseline.
    const files = await fs.readdir(path.join(tmpDir, "__baselines__", "checkout"));
    expect(files.sort()).toEqual([`${r1.snapshotKey}.png`, `${r2.snapshotKey}.png`].sort());
  });

  it("keys the same scope reached through different relations apart", async () => {
    const r1 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { text: "Toggle", after: { identifier: "row" } } })
    );
    const r2 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { text: "Toggle", next: { identifier: "row" } } })
    );

    expect(r1.snapshotKey).not.toBe(r2.snapshotKey);
  });

  it("keys an unscoped selector by its own fields alone", async () => {
    // Committed baselines predate scope-aware keys; adding a scope must not
    // rename the file an unscoped crop already writes.
    const r = await runSnapshot(env, opts({ updateBaselines: true, cropOn }));

    expect(r.snapshotKey).toBe(cropKey);
  });

  it("keys a selector canonically regardless of property insertion order", async () => {
    const r1 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { text: "a", role: "b" } })
    );
    const r2 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { role: "b", text: "a" } })
    );

    expect(r1.snapshotKey).toBe(r2.snapshotKey);
  });

  it("keys loose and strict spellings of the same text differently", async () => {
    // `loose` changes resolution (identifier-first fallback) — a different element.
    const r1 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { text: "foo", loose: true } })
    );
    const r2 = await runSnapshot(env, opts({ updateBaselines: true, cropOn: { text: "foo" } }));

    expect(r1.snapshotKey).not.toBe(r2.snapshotKey);
  });

  it("fails a crop key recaptured from another app, like any other key", async () => {
    const seenKeys = new Map<string, string>();

    const r1 = await runSnapshot(env, opts({ updateBaselines: true, cropOn, seenKeys }));
    const r2 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn, seenKeys, appIdentity: "/apps/app-b" })
    );

    expect(r1.status).toBe("pass");
    expect(r2.status).toBe("fail");
    expect(r2.reason).toContain(
      "already captured in this run on another device or from another app (/apps/app-a)"
    );
    expect(r2.reason).toContain(`${cropKey}.png`);
    // One file on disk: app-b never wrote over app-a's crop.
    const files = await fs.readdir(path.join(tmpDir, "__baselines__", "checkout"));
    expect(files).toEqual([`${cropKey}.png`]);
  });

  it("lets two apps share a snapshot name when they crop different elements", async () => {
    // The keys carry the selector, so the two never share a baseline file —
    // a guard keyed on the snapshot NAME would wrongly reject this.
    const seenKeys = new Map<string, string>();

    const r1 = await runSnapshot(
      env,
      opts({ updateBaselines: true, cropOn: { text: "Header" }, seenKeys })
    );
    const r2 = await runSnapshot(
      env,
      opts({
        updateBaselines: true,
        cropOn: { identifier: "hdr" },
        seenKeys,
        appIdentity: "/apps/app-b",
      })
    );

    expect(r1.status).toBe("pass");
    expect(r2.status).toBe("pass");
    expect(r1.snapshotKey).not.toBe(r2.snapshotKey);
    const files = await fs.readdir(path.join(tmpDir, "__baselines__", "checkout"));
    expect(files.sort()).toEqual([`${r1.snapshotKey}.png`, `${r2.snapshotKey}.png`].sort());
  });
});

describe("runSnapshot on a remote simulator", () => {
  it("matches the baseline a local run of the same device class committed", async () => {
    // The key names a device class, not a host: a cloud run must compare
    // against the committed baseline instead of failing as if none existed,
    // which would force every baseline to be captured and reviewed twice.
    const seeded = await runSnapshot(env, opts({ updateBaselines: true }));
    expect(seeded.snapshotKey).toBe("home__ios-390x844");

    const r = await runSnapshot(remoteEnv, opts());

    expect(r.status).toBe("pass");
    // A clean pass carries no key or artifacts, so the reason names the file
    // that was actually compared: the one the local run wrote.
    expect(r.reason).toContain("home__ios-390x844.png");
    // One file: the remote run neither wrote nor demanded an `ios-remote` copy.
    const files = await fs.readdir(path.join(tmpDir, "__baselines__", "checkout"));
    expect(files).toEqual(["home__ios-390x844.png"]);
  });

  it("rewrites the local baseline in place under updateBaselines, and says so", async () => {
    // The fold works in the write direction too: a remote refresh replaces the
    // file a local run seeded instead of writing a copy beside it, so the
    // reason is the only place the report shows a cloud capture took over.
    const local = await runSnapshot(env, opts({ updateBaselines: true }));
    expect(local.reason).toBe("baseline written (home__ios-390x844.png)");
    const seeded = await fs.readFile(baselinePath());

    // Same IHDR, so the same key; the trailing bytes make the capture distinct.
    await fs.writeFile(h.shotPath, Buffer.concat([seeded, Buffer.from("remote capture")]));
    const remote = await runSnapshot(remoteEnv, opts({ updateBaselines: true }));

    expect(remote.status).toBe("pass");
    expect(remote.snapshotKey).toBe(local.snapshotKey);
    expect(remote.reason).toBe("baseline updated from a remote simulator (home__ios-390x844.png)");
    const rewritten = await fs.readFile(baselinePath());
    expect(rewritten).not.toEqual(seeded);
    expect(rewritten).toEqual(await fs.readFile(h.shotPath));
    const files = await fs.readdir(path.join(tmpDir, "__baselines__", "checkout"));
    expect(files).toEqual(["home__ios-390x844.png"]);
  });

  it("keys a crop the same way a local run does", async () => {
    // The fold applies to the whole key, not just its uncropped spelling.
    await writeRealPng(h.shotPath, 100, 200);
    h.cropFrame = { x: 0.25, y: 0.25, width: 0.5, height: 0.25 };
    const cropOn = { text: "Header", loose: true };

    const local = await runSnapshot(env, opts({ updateBaselines: true, cropOn }));
    const remote = await runSnapshot(remoteEnv, opts({ cropOn }));

    expect(local.snapshotKey).toContain("__ios-100x200-crop-");
    expect(remote.status).toBe("pass");
    expect(remote.reason).toContain(`${local.snapshotKey}.png`);
    const files = await fs.readdir(path.join(tmpDir, "__baselines__", "checkout"));
    expect(files).toEqual([`${local.snapshotKey}.png`]);
  });
});

describe("runSnapshot against a baseline an older Argent took of a landscape iOS UI", () => {
  const sim = {
    device: { platform: "ios", kind: "simulator", id: "405655A7-F5FD-4101-9168-148F0F0953D1" },
    signal: undefined,
    ctx: { artifacts: new ArtifactStore() },
  } as unknown as ActionEnv;
  const dir = () => path.join(tmpDir, "__baselines__", "checkout");

  beforeEach(() => {
    __resetUiOrientationForTests();
    setUiOrientationSourceProvider(async () => ({
      orientation: async () => ({ interfaceOrientation: "landscapeRight" }),
    }));
  });
  afterEach(() => setUiOrientationSourceProvider(undefined));

  it("compares the capture, turned back to the native space, against the sideways key", async () => {
    // An upright landscape capture, 8x4; the old baseline was native, 4x8.
    await writeCoordPng(h.shotPath, 8, 4);
    await fs.mkdir(dir(), { recursive: true });
    await writeFakePng(path.join(dir(), "home__ios-4x8.png"), 4, 8);

    const r = await runSnapshot(sim, opts());

    expect(r.status).toBe("pass");
    expect(r.reason).toContain("home__ios-4x8.png");
    expect(r.warning).toContain("older Argent");
    expect(r.warning).toContain("home__ios-8x4.png");
    const turned = PNG.sync.read(h.diffCurrentBytes);
    expect({ w: turned.width, h: turned.height }).toEqual({ w: 4, h: 8 });
    // Each native pixel holds the upright pixel the turn maps it to.
    for (const [x, y] of [
      [0, 0],
      [3, 7],
      [1, 5],
    ] as const) {
      const p = nativePointToUi({ x: (x + 0.5) / 4, y: (y + 0.5) / 8 }, "landscapeRight");
      const i = (y * 4 + x) * 4;
      expect([turned.data[i], turned.data[i + 1]]).toEqual([
        Math.floor(p.x * 8),
        Math.floor(p.y * 4),
      ]);
    }
  });

  it("prefers an upright baseline, and writes one under updateBaselines", async () => {
    await writeCoordPng(h.shotPath, 8, 4);
    await fs.mkdir(dir(), { recursive: true });
    await writeFakePng(path.join(dir(), "home__ios-4x8.png"), 4, 8);
    const written = await runSnapshot(sim, opts({ updateBaselines: true }));
    expect(written.reason).toContain("home__ios-8x4.png");
    await expect(fs.access(path.join(dir(), "home__ios-8x4.png"))).resolves.toBeUndefined();

    const r = await runSnapshot(sim, opts());
    expect(r.reason).toContain("home__ios-8x4.png");
    expect(r).not.toHaveProperty("warning");
    expect(h.diffCurrentPath).toBe(h.shotPath);
  });
});

describe("warmSnapshotCapture", () => {
  const device = { platform: "ios", kind: "simulator", id: "SIM" } as const;

  it("starts the simulator-server where a snapshot settles on captures", async () => {
    vi.mocked(settlesOnPixels).mockResolvedValueOnce(true);
    const resolveService = vi.fn(async () => ({}));

    await warmSnapshotCapture({ resolveService } as never, device);

    expect(resolveService).toHaveBeenCalledWith("SimulatorServer:SIM", { device });
    expect(resolveService).toHaveBeenCalledTimes(2);
  });

  it("also starts the accessibility service on an iOS simulator, without reading the orientation", async () => {
    vi.mocked(settlesOnPixels).mockResolvedValueOnce(true);
    __resetUiOrientationForTests();
    const resolveService = vi.fn(async (_urn: string) => ({}));
    const orientation = vi.fn(async () => ({ interfaceOrientation: "portrait" as const }));
    setUiOrientationSourceProvider(async () => ({ orientation }));

    try {
      await warmSnapshotCapture({ resolveService } as never, device);
      expect(resolveService.mock.calls.map(([urn]) => urn)).toEqual([
        "SimulatorServer:SIM",
        expect.stringMatching(/^AXService:/),
      ]);
      expect(orientation).not.toHaveBeenCalled();
    } finally {
      setUiOrientationSourceProvider(undefined);
    }
  });

  it("starts nothing where a snapshot settles on the tree", async () => {
    vi.mocked(settlesOnPixels).mockResolvedValueOnce(false);
    const resolveService = vi.fn(async () => ({}));

    await warmSnapshotCapture({ resolveService } as never, device);

    expect(resolveService).not.toHaveBeenCalled();
  });

  it("swallows a backend that fails to start", async () => {
    vi.mocked(settlesOnPixels).mockResolvedValueOnce(true);
    const resolveService = vi.fn(async () => {
      throw new Error("simulator-server exited");
    });

    await expect(warmSnapshotCapture({ resolveService } as never, device)).resolves.toBeUndefined();
  });
});
