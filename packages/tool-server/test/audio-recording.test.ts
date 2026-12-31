import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry, type ArtifactHandle } from "@argent/registry";
import {
  AudioRecordingSession,
  audioRecordingSessionBlueprint,
} from "../src/blueprints/audio-recording-session";
import { audioRecordStopTool } from "../src/tools/audio/recording/audio-record-stop";
import { startRecorder } from "../src/tools/audio/recording/recorder";
import { encodeWav, measureLevels } from "../src/tools/audio/recording/wav";
import { toolResultVerdict } from "../src/utils/tool-result-verdict";

const RATE = 48000;
const quiet = { pcm: Buffer.alloc(RATE * 4), sampleRate: RATE };

/** One second of a 440 Hz sine at half scale. */
function tone(): Buffer {
  const pcm = Buffer.alloc(RATE * 4);
  for (let i = 0; i < RATE; i++) {
    const value = Math.round(16384 * Math.sin((2 * Math.PI * 440 * i) / RATE));
    pcm.writeInt16LE(value, 4 * i);
    pcm.writeInt16LE(-value, 4 * i + 2);
  }
  return pcm;
}

describe("WAV", () => {
  it("wraps PCM in a RIFF header that describes it", () => {
    const pcm = tone();
    const wav = encodeWav({ pcm, sampleRate: RATE });
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.readUInt32LE(24)).toBe(RATE);
    expect(wav.readUInt32LE(28)).toBe(RATE * 4);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
    expect(wav.subarray(44).equals(pcm)).toBe(true);
  });

  it("measures the levels of a half-scale sine", () => {
    expect(measureLevels({ pcm: tone(), sampleRate: RATE })).toEqual({
      channels: 2,
      sampleRate: RATE,
      durationMs: 1000,
      peakDbfs: -6.02,
      rmsDbfs: -9.03,
      sounds: [{ startMs: 0, endMs: 1000 }],
    });
  });

  it("tells when each sound plays, and does not split one at a short pause", () => {
    const silence = (ms: number) => Buffer.alloc((RATE / 1000) * ms * 4);
    const pcm = Buffer.concat([silence(500), tone(), silence(180), tone(), silence(300), tone()]);
    expect(measureLevels({ pcm, sampleRate: RATE }).sounds).toEqual([
      { startMs: 500, endMs: 2680 },
      { startMs: 2980, endMs: 3980 },
    ]);
  });

  it("hears a click in the last, partial window of a silent recording", () => {
    const pcm = Buffer.alloc(quiet.pcm.length + 4);
    pcm.writeInt16LE(-32768, pcm.length - 2);
    expect(measureLevels({ pcm, sampleRate: RATE })).toMatchObject({
      sounds: [{ startMs: 1000, endMs: 1000 }],
      peakDbfs: 0,
    });
  });
});

describe("startRecorder", () => {
  let dir: string;
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function start(body: string) {
    dir = await mkdtemp(join(tmpdir(), "argent-recorder-"));
    const file = join(dir, "helper.cjs");
    await writeFile(
      file,
      `const say = (line) => process.stderr.write(line + "\\n");
       const onStop = (then) => process.stdin.on("end", then).resume();
       ${body}`
    );
    return startRecorder(process.execPath, [file]);
  }

  it("stops the helper through stdin and returns its PCM and warning", async () => {
    const recorder = await start(
      `say("HALC noise from Core Audio"); say("READY 44100 1700000000000");
       onStop(() => { say("WARN Late."); process.stdout.write(Buffer.alloc(400, 1)); });`
    );
    expect(recorder.startedAtEpochMs).toBe(1700000000000);
    expect(await recorder.stop()).toEqual({
      pcm: Buffer.alloc(400, 1),
      sampleRate: 44100,
      warning: "Late.",
    });
  });

  it("passes on why the helper could not start", async () => {
    await expect(start(`say("ERROR No output."); process.exitCode = 1;`)).rejects.toThrow(
      "No output."
    );
  });

  it("rejects the partial output of a helper that crashed", async () => {
    const recorder = await start(
      `say("READY 48000 1700000000000"); onStop(() => { process.stdout.write("abc"); process.exitCode = 1; });`
    );
    await expect(recorder.stop()).rejects.toThrow("crashed");
  });
});

describe("AudioRecordingSession", () => {
  const recorder = (stop = async () => quiet) =>
    vi.fn(async () => ({ startedAtEpochMs: 0, stop: vi.fn(stop) }));
  afterEach(() => vi.useRealTimers());

  it("returns a recording once, and only to the session that started it", async () => {
    const session = new AudioRecordingSession();
    await session.start("a", 30, recorder());
    await expect(session.start("b", 10, recorder())).rejects.toThrow(/Another session/);
    await expect(session.stop("b")).rejects.toThrow(/no audio recording/);
    const reading = session.stop("a");
    await expect(session.stop("a")).rejects.toThrow(/no audio recording/);
    expect(await reading).toBe(quiet);
  });

  it("stops once at the time limit and keeps the result for the owner", async () => {
    vi.useFakeTimers();
    const session = new AudioRecordingSession();
    const stop = vi.fn(async () => quiet);
    await session.start(undefined, 1, async () => ({ startedAtEpochMs: 0, stop }));
    await vi.advanceTimersByTimeAsync(1050);
    expect(stop).toHaveBeenCalledOnce();
    expect(await session.stop()).toBe(quiet);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("lets another session take over a finished recording, but not a running one", async () => {
    vi.useFakeTimers();
    const session = new AudioRecordingSession();
    await session.start("gone", 5, recorder());
    await expect(session.start("next", 5, recorder())).rejects.toThrow(/Another session/);
    await vi.advanceTimersByTimeAsync(5050);
    await expect(session.start("gone", 5, recorder())).rejects.toThrow(/audio-record-stop/);
    await session.start("next", 5, recorder());
    await expect(session.stop("gone")).rejects.toThrow(/no audio recording/);
    expect(await session.stop("next")).toBe(quiet);
  });

  it("can record again after a failed start or stop", async () => {
    const session = new AudioRecordingSession();
    const fail = async () => {
      throw new Error("failed");
    };
    await expect(session.start(undefined, 1, fail)).rejects.toThrow("failed");
    await session.start(undefined, 1, recorder(fail));
    await expect(session.stop()).rejects.toThrow("failed");
    await session.start(undefined, 1, recorder());
    expect(await session.stop()).toBe(quiet);
  });

  it("stops a recorder that was still starting when the session closed", async () => {
    const session = new AudioRecordingSession();
    const stop = vi.fn(async () => quiet);
    const starting = session.start(undefined, 1, async () => ({ startedAtEpochMs: 0, stop }));
    await session.dispose();
    await expect(starting).rejects.toThrow("closed");
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("audio-record-stop", () => {
  const udid = "00000000-0000-0000-0000-000000000000";

  async function stop(samples: object, params = {}) {
    const registry = new Registry();
    registry.registerBlueprint(audioRecordingSessionBlueprint);
    registry.registerTool(audioRecordStopTool);
    try {
      const session = await registry.resolveService<AudioRecordingSession>(
        audioRecordingSessionBlueprint.getURN(udid)
      );
      await session.start(undefined, 3, async () => ({
        startedAtEpochMs: 0,
        stop: async () => ({ ...quiet, ...samples }),
      }));
      const result = await registry.invokeTool<{ path: ArtifactHandle }>("audio-record-stop", {
        udid,
        ...params,
      });
      const { length } = await readFile(result.path.hostPath);
      await unlink(result.path.hostPath);
      return { ...result, length };
    } finally {
      await registry.dispose();
    }
  }

  it.each([
    ["sound", { pcm: tone() }, false, "passes", "expected silence"],
    [
      "sound in an incomplete recording",
      { pcm: tone(), warning: "Dropped." },
      false,
      "passes",
      "expected silence",
    ],
    ["silence", {}, true, "heard no sound", "passes"],
    ["quiet that is incomplete", { warning: "Dropped." }, null, "heard no sound", "heard no sound"],
  ])("judges %s", async (_, samples, silent, expectSound, expectSilence) => {
    const verdict = async (expected: boolean) => {
      const result = await stop(samples, { expectSound: expected });
      expect(result).toMatchObject({ silent, length: 44 + quiet.pcm.length });
      return toolResultVerdict("audio-record-stop", result)?.reason ?? "passes";
    };
    expect(await verdict(true)).toContain(expectSound);
    expect(await verdict(false)).toContain(expectSilence);
  });

  it("saves the WAV with the other recordings", async () => {
    expect(await stop({})).toMatchObject({
      path: { kind: "audio-recording", mimeType: "audio/wav", saveDir: ".argent/recordings" },
    });
  });
});
