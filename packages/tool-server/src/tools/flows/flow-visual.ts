import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PNG } from "pngjs";
import { FailureError, getFailureSignal, type DeviceInfo, type Registry } from "@argent/registry";
import type { DescribeFrame, UiOrientation } from "../describe/contract";
import { isIosSimulator } from "../../utils/device-info";
import { readUiOrientation } from "../../utils/ios-ui-orientation";
import { nativePointToUi } from "../../utils/ui-orientation";
import { settleTree, invokeOnDevice, waitForFrame, type ActionEnv } from "./flow-actions";
import {
  authoringPlatform,
  describeSelector,
  SELECTOR_RELATIONS,
  SELECTOR_STATES,
  type FlowSelector,
} from "./flow-utils";
import { supportsFlowTree } from "./flow-tree";
import { compareScreenshots, writeContextDiff } from "../screenshot-diff/screenshot-diff";
import { settleOnPixels, settlesOnPixels } from "./flow-pixels";
import { simulatorServerRef } from "../../blueprints/simulator-server";
import { axServiceRef } from "../../blueprints/ax-service";
import { foldablePostureHint } from "../../utils/foldable";
import { requireArtifacts, type ArtifactHandle } from "../../artifacts";
import type { ProjectAccess } from "./project-access";

/** Default visual tolerance (percent of pixels) when a step sets none. */
export const DEFAULT_MAX_MISMATCH = 0.5;

/**
 * Files a snapshot step produced, keyed by role so a renderer can pick what to
 * surface (e.g. inline only `diff` on failure). Artifact handles — not host
 * paths — so a client on another machine can materialize them. Absent on a
 * clean pass, so renderers never fetch full-res PNGs nobody needs.
 */
export interface SnapshotArtifacts {
  baseline?: ArtifactHandle;
  current?: ArtifactHandle;
  /** Annotated context diff (changed pixels highlighted), downscaled for inline rendering. */
  diff?: ArtifactHandle;
}

interface VisualOutcome {
  status: "pass" | "fail" | "skip";
  reason?: string;
  /**
   * What the capture had to say: on a foldable whose panel could not be
   * resolved, that the capture is of the cover panel (the screenshot tool's
   * own warning).
   */
  warning?: string;
  /**
   * Baseline key stem (`<name>__<platform>-WxH`, plus `-crop-<hash>` for
   * cropOn) — present whenever `artifacts` is, so a consumer exporting the
   * files (the CLI's `--output`) can name them by the same collision-free key
   * the baseline store uses.
   */
  snapshotKey?: string;
  artifacts?: SnapshotArtifacts;
}

/** Read width/height from a PNG IHDR (bytes 16–23, big-endian). */
async function pngDimensions(file: string): Promise<{ w: number; h: number }> {
  const fh = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(24);
    await fh.read(buf, 0, 24, 0);
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  } finally {
    await fh.close();
  }
}

/**
 * Crop identity for a selector, in fixed order: the key is immune to YAML key
 * order, and to describeSelector's format (owned by failure prose). `loose`
 * counts — it changes resolution (identifier-first fallback). A scoped
 * selector appends `any` and its whole relation tree, so two crops differing
 * only by a scope select different elements and key apart; a relation-free
 * selector keeps the flat five-field tuple, so baselines committed for
 * unscoped crops keep their filenames. `has` joins the key only when present,
 * so the names of scoped baselines from before it stay as they were, and so
 * does `index`.
 */
function cropIdentityParts(s: FlowSelector): unknown[] {
  const own: unknown[] = [
    s.text ?? null,
    s.textMatches ?? null,
    s.identifier ?? null,
    s.role ?? null,
    s.loose ?? false,
  ];
  // A state joins the key only when present, so the names of baselines from
  // before selectors had states stay as they were.
  const states = SELECTOR_STATES.filter((state) => s[state] !== undefined).map((state) => [
    state,
    s[state],
  ]);
  if (states.length > 0) own.push(states);
  // So does an exact text, which came after them.
  if (s.textEquals !== undefined) own.push(["equals", s.textEquals]);
  // And an index, which came after that.
  if (s.index !== undefined) own.push(["index", s.index]);
  const scopes = SELECTOR_RELATIONS.filter((relation) => relation !== "has").map((relation) => {
    const nested = s[relation];
    return nested === undefined ? null : cropIdentityParts(nested);
  });
  if (s.has !== undefined) scopes.push(["has", cropIdentityParts(s.has)]);
  return scopes.every((scope) => scope === null) ? own : [...own, s.any ?? false, ...scopes];
}

function cropIdentity(s: FlowSelector): string {
  return JSON.stringify(cropIdentityParts(s));
}

/**
 * Remove a scratch directory, sparing only `keep` — the file registered as an
 * artifact, whose host path must stay readable for a client to materialize it
 * later. Best-effort: a failed cleanup never fails the snapshot.
 */
async function cleanupDiffDir(dir: string, keep?: string): Promise<void> {
  try {
    if (!keep) {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    }
    for (const entry of await fs.readdir(dir)) {
      const entryPath = path.join(dir, entry);
      if (entryPath !== keep) await fs.rm(entryPath, { recursive: true, force: true });
    }
  } catch {
    // best-effort cleanup
  }
}

/**
 * The differ names a PNG it cannot decode by its path on this host. For a
 * client baseline that path is the scratch copy, which is gone once the step
 * ends, so the error names the client's file instead and keeps the differ's
 * failure signal. Any other error passes through as it is.
 */
function namingClientBaseline(err: unknown, copy: string, clientPath: string): unknown {
  const signal = getFailureSignal(err);
  if (!(err instanceof Error) || signal === null || !err.message.includes(copy)) return err;
  return new FailureError(err.message.split(copy).join(clientPath), signal);
}

/**
 * Crop `src` to the pixel rect of a normalized frame and write it to `dest`.
 * Frames are fractions of the capture, so the rect is frame × capture
 * dimensions — DPR never enters. Edges are rounded independently (not
 * left + rounded width) so the rect tracks the element as closely as sub-pixel
 * frames allow, then clamped — Android trees can report frames that overhang
 * the screen. Returns null for a degenerate (sub-pixel) region instead of
 * writing a zero-extent PNG.
 */
async function cropPngFile(
  src: string,
  dest: string,
  frame: DescribeFrame
): Promise<{ w: number; h: number } | null> {
  const png = PNG.sync.read(await fs.readFile(src));
  const left = Math.max(0, Math.round(frame.x * png.width));
  const top = Math.max(0, Math.round(frame.y * png.height));
  const right = Math.min(png.width, Math.round((frame.x + frame.width) * png.width));
  const bottom = Math.min(png.height, Math.round((frame.y + frame.height) * png.height));
  const w = right - left;
  const h = bottom - top;
  if (w < 1 || h < 1) return null;
  const out = new PNG({ width: w, height: h });
  PNG.bitblt(png, out, left, top, w, h, 0, 0);
  await fs.writeFile(dest, PNG.sync.write(out));
  return { w, h };
}

/**
 * Start the capture backend, and on an iOS simulator the accessibility service
 * a capture reads the UI orientation from, while the run's first steps execute,
 * so the first snapshot does not wait for them. Best-effort: a failure here resurfaces at the
 * capture.
 */
export async function warmSnapshotCapture(registry: Registry, device: DeviceInfo): Promise<void> {
  try {
    if (!(await settlesOnPixels(device))) return;
    const refs = isIosSimulator(device)
      ? [simulatorServerRef(device), axServiceRef(device)]
      : [simulatorServerRef(device)];
    await Promise.all(refs.map((ref) => registry.resolveService(ref.urn, ref.options)));
  } catch {
    // the snapshot's own capture reports it
  }
}

/**
 * Settle so the capture is stable run-to-run rather than timed by a guess: on
 * the captures themselves where they are cheap, since a fade or a layer
 * animation moves no tree node, and on the tree everywhere else.
 *
 * Best-effort either way: the capture that follows surfaces a dead device. A
 * tree-source outage is swallowed, not lost: `settleTree` records it on
 * `ActionEnv.treeOutage` for a later gesture to spend. Skipped where neither
 * source exists.
 */
async function settleScreen(env: ActionEnv): Promise<void> {
  if ((await settlesOnPixels(env.device)) && (await settleOnPixels(env)) !== "blind") return;
  if (!supportsFlowTree(env.device.platform)) return;
  try {
    await settleTree(env);
  } catch {
    // tree-source outage: capture anyway, see above
  }
}

/**
 * Capture the current screen and compare it to a stored baseline keyed by
 * authoring platform + resolution. A missing baseline FAILS the step — adopting
 * one is always an explicit `updateBaselines` gesture. The key is derived from the
 * capture, so any device-class drift (another simulator model, a rotation, an
 * auto-detected device) lands here too; passing instead would let a CI run go
 * green having compared nothing.
 *
 * `cropOn` narrows the comparison to one element's region: the selector
 * resolves to a frame before the capture (settle + auto-wait, like the
 * directives), and the CROPPED image is what gets compared, stored as the
 * baseline, and registered as the `current` artifact.
 *
 * The baseline is read and written through `project`: in `baselineDir` on this
 * host, or, for an upload whose client sent the run's baselines with it, in
 * those files, keyed by their client paths, and a new one goes back to the
 * client with the result. The capture, the differ and every artifact stay on
 * this host.
 */
export async function runSnapshot(
  env: ActionEnv,
  opts: {
    /**
     * The directory of the run's baselines: a path on this host, or on the
     * client when `project` is the client (flow-run's `ExecState.baselineDir`).
     */
    baselineDir: string;
    /** Where the baseline is read and written. */
    project: ProjectAccess;
    name: string;
    maxMismatch: number;
    updateBaselines: boolean;
    /**
     * A recording's step line, whose `project` holds writes until the step is
     * saved: a key that `seenKeys` lacks (no saved step of the recording took
     * it), or whose baseline is missing, is written, and any other compares.
     */
    recording?: boolean;
    cropOn?: FlowSelector;
    /** The app this capture is taken from (flow-run's `snapshotAppIdentity` shape). */
    appIdentity: string;
    /** Run-scoped: the appIdentity each snapshot key was first captured from. */
    seenKeys: Map<string, string>;
  }
): Promise<VisualOutcome> {
  if (opts.cropOn === undefined) await settleScreen(env);
  if (env.signal?.aborted) {
    return { status: "skip", reason: "run aborted during snapshot settle" };
  }

  // Resolve the crop element's frame BEFORE capturing, so the pixels captured
  // are the state the frame was resolved from. `waitForFrame` settles
  // internally (the plain settle above is skipped) and auto-waits like the
  // directives, with their standard not-found reason. Unlike that best-effort
  // settle, a tree-source outage propagates as a step error here: without a
  // tree there is no frame, and degrading to a full-screen capture would
  // "compare" the whole screen against a cropped baseline.
  let cropFrame: DescribeFrame | undefined;
  // On a cut tree, the crop element matched only a part of its text.
  let cropWarning: string | undefined;
  if (opts.cropOn !== undefined) {
    const frame = await waitForFrame(env, opts.cropOn);
    if ("fail" in frame) {
      if (frame.fail.aborted) {
        return { status: "skip", reason: "run aborted while resolving cropOn" };
      }
      return { status: "fail", reason: frame.fail.reason };
    }
    cropFrame = frame.frame;
    cropWarning = frame.warning;
  }

  const store = requireArtifacts(env.ctx);

  // Full-resolution capture, not attached to any agent context — a baseline.
  // The screenshot tool already registers it, so `shot.image` is a ready-made
  // handle for the `current` artifact.
  const shot = (await invokeOnDevice(env, "screenshot", {
    scale: 1.0,
    includeImageInContext: false,
  })) as { image: ArtifactHandle; warning?: string };
  // The crop's warning (a part match on a cut tree) and the screenshot tool's
  // (a foldable whose panel could not be resolved) ride every outcome built on
  // this capture.
  const captureWarnings = [cropWarning, shot.warning].filter((w) => w !== undefined).join(" ");
  let captureWarned: { warning?: string } = captureWarnings ? { warning: captureWarnings } : {};

  // The key stays on the FULL capture's dimensions even under cropOn: its job
  // is device-class identity (wrong-simulator/rotation detection), which
  // cropped dimensions — a function of layout — would destroy. A cropOn key
  // additionally hashes the selector, so same-name snapshots cropping
  // different elements do not share a baseline file.
  const { w, h } = await pngDimensions(shot.image.hostPath);
  const cropSuffix =
    opts.cropOn === undefined
      ? ""
      : `-crop-${createHash("sha256").update(cropIdentity(opts.cropOn)).digest("hex").slice(0, 8)}`;
  // Keyed on the AUTHORING platform: the key names a device class, not a host.
  // A remote simulator of the same model renders the same pixels at the same
  // geometry, so it must reuse the baseline a local run committed rather than
  // demand a second copy that can drift. `WxH` still separates genuinely
  // different device classes, which is the check the key exists for.
  const keyFor = (width: number, height: number) =>
    `${opts.name}__${authoringPlatform(env.device.platform)}-${width}x${height}${cropSuffix}`;
  const onClient = opts.project.mode === "client";
  const baselineFor = (file: string) =>
    onClient ? path.posix.join(opts.baselineDir, file) : path.join(opts.baselineDir, file);
  const snapshotKey = keyFor(w, h);
  let key = `${snapshotKey}.png`;
  let baselinePath = baselineFor(key);

  // The key carries no app component (it names a committed, machine-portable
  // baseline file), so a run that moved onto another app can recompute a key it
  // already captured — refuse before any compare or baseline write, instead of
  // silently sharing one file between two apps.
  const priorApp = opts.seenKeys.get(snapshotKey);
  if (priorApp !== undefined && priorApp !== opts.appIdentity) {
    return {
      ...captureWarned,
      status: "fail",
      reason:
        `snapshot "${opts.name}" was already captured in this run on another device or ` +
        `from another app (${priorApp}) — both captures would share the baseline ${key}, ` +
        `nothing was compared. Give each device and app its own snapshot names`,
      snapshotKey,
    };
  }
  opts.seenKeys.set(snapshotKey, opts.appIdentity);

  // Under cropOn everything downstream (compare, baseline write, `current`
  // artifact) operates on the cropped image, written to its own scratch dir.
  // Registered lazily, only in branches that return it — the finally sweeps
  // whatever was not registered, and a registered file's host path must outlive
  // this call (same contract as the context diff below).
  let currentPath = shot.image.hostPath;
  let cropDir: string | undefined;
  let keepCropped = false;
  const currentArtifact = async (): Promise<ArtifactHandle> => {
    if (cropDir === undefined) return shot.image;
    keepCropped = true;
    // Explicit filename: the crop file's basename IS the baseline's `key`, and
    // a remote client materializes downloads by filename — defaulting to the
    // basename would land `current` on the same cache path as `baseline` and
    // clobber it (the diff artifact below disambiguates the same way).
    return store.register({
      hostPath: currentPath,
      kind: "screenshot",
      mimeType: "image/png",
      filename: `${snapshotKey}-current.png`,
    });
  };

  // The differ and the artifact store read files on THIS host, so a client
  // baseline being compared gets a copy here, under its own key filename. Not
  // in the diff scratch dir: that one keeps only the context diff, and a
  // registered baseline must outlive this call for a client to download it.
  // On the host the baseline file itself serves both.
  let baselineCopyDir: string | undefined;
  let keepBaselineCopy = false;
  const hostBaseline = async (bytes: Buffer): Promise<string> => {
    // A recording may compare with held bytes that are not on disk.
    if (!onClient && !opts.recording) return baselinePath;
    baselineCopyDir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-e2e-baseline-"));
    const copy = path.join(baselineCopyDir, key);
    await fs.writeFile(copy, bytes);
    return copy;
  };
  const baselineArtifact = (hostPath: string): Promise<ArtifactHandle> => {
    keepBaselineCopy = true;
    return store.register({ hostPath, kind: "screenshot", mimeType: "image/png" });
  };

  try {
    if (cropFrame !== undefined) {
      cropDir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-e2e-crop-"));
      const croppedPath = path.join(cropDir, key);
      const cropped = await cropPngFile(shot.image.hostPath, croppedPath, cropFrame);
      if (cropped === null) {
        return {
          ...captureWarned,
          status: "fail",
          reason:
            `cropOn matched ${describeSelector(opts.cropOn!)} but its on-screen region is ` +
            `empty at this resolution — nothing was compared`,
          snapshotKey,
          // No crop exists to show, so attach the full capture (already registered).
          artifacts: { current: shot.image },
        };
      }
      currentPath = croppedPath;
    }

    // A read error from this host's disk does not always say which file it hit
    // (a directory at the baseline path fails the read with a bare EISDIR), so
    // it names the baseline as the differ names a file it cannot decode. A
    // client's refusal names its file already.
    const readBaseline = (file: string) =>
      opts.project.readFile(file).catch((err: unknown) => {
        if (opts.project.mode !== "host" || !(err instanceof Error) || err.message.includes(file)) {
          throw err;
        }
        throw new Error(`Could not read PNG at ${file}: ${err.message}`, { cause: err });
      });
    // A recording compares with a capture an earlier step of it took. A write
    // of that capture that failed left no file, so this one writes it.
    let stored: Buffer | null | undefined;
    if (opts.recording && priorApp !== undefined) stored = await readBaseline(baselinePath);
    if (opts.updateBaselines || (opts.recording && (priorApp === undefined || stored === null))) {
      const { replaced } = await opts.project.writeBaseline(
        baselinePath,
        await fs.readFile(currentPath)
      );
      // The folded key makes this the file a local run compares against, so a
      // remote capture replacing it says so. Otherwise a cloud refresh of a
      // committed baseline reads exactly like a local one.
      const source = env.device.platform === "ios-remote" ? " from a remote simulator" : "";
      // A client's new baseline is on the client, and no file on this host is
      // it: a host path in the report would name the wrong machine. The reason
      // names the client path instead, and a crop file is swept like any
      // other scratch file. The client writes the file only once the result
      // reaches it, so the reason does not say it is written yet.
      if (onClient) {
        const write = replaced ? "updates" : "writes";
        return {
          ...captureWarned,
          status: "pass",
          reason: `baseline captured${source}; the client ${write} it when the run ends (${baselinePath})`,
          snapshotKey,
        };
      }
      const written = replaced ? `baseline updated${source}` : `baseline written${source}`;
      // A recording writes the file only once the step is saved.
      if (opts.recording) {
        return { ...captureWarned, status: "pass", reason: `${written} (${key})`, snapshotKey };
      }
      const baseline = await store.register({
        hostPath: baselinePath,
        kind: "screenshot",
        mimeType: "image/png",
        filename: key,
      });
      return {
        ...captureWarned,
        status: "pass",
        reason: `${written} (${key})`,
        snapshotKey,
        artifacts: { baseline },
      };
    }

    // A recording compares only with a capture an earlier step of it took.
    const again = opts.recording
      ? ". An earlier step of this recording took this snapshot, so this one compares with " +
        "that image. To keep both images, give this snapshot another name"
      : "";
    stored ??= await readBaseline(baselinePath);
    // A baseline an older Argent took of a landscape UI on an iOS simulator is
    // in the screen's portrait-native space: sideways, and keyed by the
    // transposed size. Compared against the capture turned back the same way,
    // so the e2e test keeps passing until its baselines are taken again.
    const sideways = stored === null ? await sidewaysOrientation(env) : undefined;
    if (sideways !== undefined) {
      const legacyKey = `${keyFor(h, w)}.png`;
      const legacyPath = baselineFor(legacyKey);
      const legacy = await readBaseline(legacyPath);
      if (legacy !== null) {
        cropDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "argent-e2e-crop-"));
        const turnedPath = path.join(cropDir, `native-${legacyKey}`);
        await turnPngToNative(currentPath, turnedPath, sideways);
        currentPath = turnedPath;
        stored = legacy;
        key = legacyKey;
        baselinePath = legacyPath;
        const note =
          `compared against ${legacyKey}, a baseline an older Argent took in the screen's ` +
          `portrait-native space, with the capture turned to match. Run with ` +
          `updateBaselines (--update-baselines) to store an upright one as ${snapshotKey}.png`;
        captureWarned = {
          warning: captureWarned.warning ? `${captureWarned.warning} ${note}` : note,
        };
      }
    }
    if (stored === null) {
      // Fail WITHOUT seeding: writing here would make this unreviewed capture
      // the truth a re-run silently passes against, and a workspace that never
      // persists baselines (ephemeral CI) would gate nothing forever.
      return {
        ...captureWarned,
        status: "fail",
        reason:
          `no baseline for "${opts.name}" on this device class — expected ${baselinePath}, ` +
          `nothing was compared. Run with updateBaselines (--update-baselines) to adopt the ` +
          `current screen, then review and commit it`,
        snapshotKey,
        artifacts: { current: await currentArtifact() },
      };
    }

    // Scratch dir for the context diff of a failing compare. Nothing in it may
    // outlive this call except a file registered as an artifact below (its
    // host path is materialized later). The finally sweeps the rest, or a
    // long-lived tool-server running snapshot flows would accrete
    // argent-e2e-diff-* directories forever.
    const localBaseline = await hostBaseline(stored);
    let outputDir: string | undefined;
    let keepInOutputDir: string | undefined;
    try {
      const result = await compareScreenshots({
        baselinePath: localBaseline,
        currentPath,
        // A crop compares EVERY pixel of the element's region, wherever it
        // sits. Masking a crop's overlap with the screen's top status-bar band
        // would degenerate into comparing nothing for an element inside the
        // band (a vacuous pass); a crop overlapping the band leans on the run's
        // best-effort pinStatusBar instead. A Mac window has no status bar: its
        // top band is the title bar and toolbar, compared like the rest.
        topMask: cropFrame === undefined && env.device.platform !== "macos" ? "status-bar" : "none",
      }).catch((err: unknown) => {
        // A client baseline that is not a PNG (empty, truncated, a Git LFS
        // pointer): name the client's file, not the copy the finally deletes.
        throw onClient ? namingClientBaseline(err, localBaseline, baselinePath) : err;
      });

      // The differ reports a dimension bail as mismatchPercentage 0, which the
      // threshold below would read as a clean pass — but nothing was compared.
      // Under cropOn, element size drift lands here too.
      if (result.dimensionMismatch) {
        const { expected, actual } = result.dimensionMismatch;
        // A full-screen mismatch on a foldable is usually a posture mismatch:
        // the panels differ in size. Wording only; the step fails either way.
        const posture = opts.cropOn
          ? undefined
          : await foldablePostureHint(env.device.id, expected, actual);
        return {
          ...captureWarned,
          status: "fail",
          reason:
            `baseline is ${expected.width}x${expected.height} but the ` +
            `${opts.cropOn ? "cropOn region" : "capture"} is ` +
            `${actual.width}x${actual.height} (${key}) — nothing was compared` +
            (opts.cropOn
              ? `. The element's size drifted — crop a fixed-size container, or re-adopt ` +
                `with updateBaselines`
              : "") +
            (posture ? `. ${posture}` : "") +
            again,
          snapshotKey,
          artifacts: {
            baseline: await baselineArtifact(localBaseline),
            current: await currentArtifact(),
          },
        };
      }

      // Relative slack absorbs float error (7 of 1000 pixels computes
      // 0.7000000000000001%) while staying under one pixel.
      const within = result.mismatchPercentage <= opts.maxMismatch * (1 + 1e-14);
      const reason = `diff ${result.mismatchPercentage.toFixed(2)}% ${within ? "≤" : ">"} ${opts.maxMismatch}% (${key})`;
      if (within) {
        return { status: "pass", reason, ...captureWarned };
      }

      const artifacts: SnapshotArtifacts = {
        baseline: await baselineArtifact(localBaseline),
        current: await currentArtifact(),
      };
      // The annotated context diff — the image a client renders inline so the
      // agent can see WHAT differed.
      outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-e2e-diff-"));
      const contextDiffPath = path.join(outputDir, `${snapshotKey}-diff.png`);
      if (await writeContextDiff(result, contextDiffPath)) {
        artifacts.diff = await store.register({
          hostPath: contextDiffPath,
          kind: "screenshot-diff-context",
          mimeType: "image/png",
          filename: `${snapshotKey}-diff.png`,
        });
        keepInOutputDir = contextDiffPath;
      }
      return { ...captureWarned, status: "fail", reason: reason + again, snapshotKey, artifacts };
    } finally {
      if (outputDir !== undefined) await cleanupDiffDir(outputDir, keepInOutputDir);
    }
  } finally {
    if (cropDir !== undefined) {
      await cleanupDiffDir(cropDir, keepCropped ? currentPath : undefined);
    }
    if (baselineCopyDir !== undefined) {
      await cleanupDiffDir(
        baselineCopyDir,
        keepBaselineCopy ? path.join(baselineCopyDir, key) : undefined
      );
    }
  }
}

/**
 * The quarter-turned interface orientation of an iOS simulator's UI, under
 * which a capture is upright but an older Argent's baseline is not. Undefined
 * on any other target, and when the orientation is not known.
 */
async function sidewaysOrientation(env: ActionEnv): Promise<UiOrientation | undefined> {
  if (!isIosSimulator(env.device)) return undefined;
  const { orientation } = await readUiOrientation(env.device.id);
  return orientation === "landscapeLeft" || orientation === "landscapeRight"
    ? orientation
    : undefined;
}

/** Write `src`, an upright image of a UI in `orientation`, in the screen's portrait-native space. */
async function turnPngToNative(
  src: string,
  dest: string,
  orientation: UiOrientation
): Promise<void> {
  const upright = PNG.sync.read(await fs.readFile(src));
  const native = new PNG({ width: upright.height, height: upright.width });
  for (let y = 0; y < native.height; y++) {
    for (let x = 0; x < native.width; x++) {
      // Pixel centres, so a quarter turn lands on a pixel and never between two.
      const p = nativePointToUi(
        { x: (x + 0.5) / native.width, y: (y + 0.5) / native.height },
        orientation
      );
      const ux = Math.min(upright.width - 1, Math.floor(p.x * upright.width));
      const uy = Math.min(upright.height - 1, Math.floor(p.y * upright.height));
      upright.data.copy(
        native.data,
        (y * native.width + x) * 4,
        (uy * upright.width + ux) * 4,
        (uy * upright.width + ux) * 4 + 4
      );
    }
  }
  await fs.writeFile(dest, PNG.sync.write(native));
}
