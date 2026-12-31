import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import {
  audioRecordingSessionUrn,
  type AudioRecordingSession,
} from "../../../blueprints/audio-recording-session";
import { requireArtifacts, type ArtifactHandle } from "../../../artifacts";
import { assertSupported } from "../../../utils/capability";
import { resolveDevice } from "../../../utils/device-info";
import { encodeWav, measureLevels, type Levels } from "./wav";

const zodSchema = z.object({
  udid: z.string().describe("The simulator passed to `audio-record-start`."),
  expectSound: z
    .boolean()
    .optional()
    .describe("true fails a silent recording, false fails one with sound."),
});

interface AudioRecordStopResult extends Levels {
  path: ArtifactHandle;
  /** Null when a quiet recording is incomplete. */
  silent: boolean | null;
  checkFailed?: true;
  warning?: string;
}

const capability = { apple: { simulator: true } } as const;

export const audioRecordStopTool: ToolDefinition<
  z.infer<typeof zodSchema>,
  AudioRecordStopResult
> = {
  id: "audio-record-stop",
  description:
    "Stop and save a PCM16 WAV. sounds lists when it reaches -60 dBFS RMS, in ms from the start of the recording. silent is null when it is quiet but incomplete: check warning. checkFailed: true means that expectSound did not hold. The WAV is saved either way.",
  zodSchema,
  searchHint: "stop retrieve save sound audio volume silence wav",
  interaction: {
    startedMsg: () => "Stopping audio recording",
    completedMsg: ({ result }) => `Saved audio recording ${result.path.filename}`,
    failedMsg: ({ failureSignal }) => `Failed to stop audio recording: ${failureSignal.error_code}`,
  },
  capability,
  services: ({ udid }) => ({ session: audioRecordingSessionUrn(udid) }),
  async execute(services, params, ctx) {
    assertSupported("audio-record-stop", capability, resolveDevice(params.udid));
    const samples = await (services.session as AudioRecordingSession).stop(ctx?.session);
    const levels = measureLevels(samples);
    const { warning } = samples;
    const silent = levels.sounds.length ? false : warning ? null : true;
    const { expectSound } = params;

    const filename = `audio-${randomUUID()}.wav`;
    const hostPath = join(tmpdir(), `argent-${filename}`);
    await writeFile(hostPath, encodeWav(samples), { mode: 0o600 });
    const path = await requireArtifacts(ctx).register({
      hostPath,
      filename,
      kind: "audio-recording",
      saveDir: ".argent/recordings",
    });
    return {
      path,
      ...levels,
      silent,
      ...(expectSound !== undefined && silent !== !expectSound
        ? { checkFailed: true as const }
        : {}),
      ...(warning ? { warning } : {}),
    };
  },
};
