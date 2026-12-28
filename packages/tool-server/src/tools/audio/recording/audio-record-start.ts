import { z } from "zod";
import type { ToolDefinition } from "@argent/registry";
import {
  audioRecordingSessionUrn,
  type AudioRecordingSession,
} from "../../../blueprints/audio-recording-session";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../../utils/bundle-id";
import { assertSupported } from "../../../utils/capability";
import { resolveDevice } from "../../../utils/device-info";
import { resolveAudioDevice } from "../audio-target";
import { recordSimulator } from "./recorder";

const DEFAULT_TIME_LIMIT_SECONDS = 30;

const zodSchema = z.object({
  udid: z.string().describe("Target iOS Simulator UDID from `list-devices`."),
  bundleId: z
    .string()
    .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
    .optional()
    .describe(
      "Leave out the sound of other apps. Web views and system sounds stay. Omit to record the whole simulator."
    ),
  timeLimitSeconds: z
    .number()
    .int()
    .min(1)
    .max(60)
    .optional()
    .describe(`Auto-stop after 1-60 seconds (default ${DEFAULT_TIME_LIMIT_SECONDS}).`),
});

interface AudioRecordStartResult {
  scope: "app" | "simulator";
  timeLimitSeconds: number;
  startedAtEpochMs: number;
}

const capability = { apple: { simulator: true } } as const;

export const audioRecordStartTool: ToolDefinition<
  z.infer<typeof zodSchema>,
  AudioRecordStartResult
> = {
  id: "audio-record-start",
  description:
    "Record what a local iOS simulator plays (macOS host 14.2+). Recording has begun when this returns, and it follows an app that starts or restarts later. Trigger playback, then call audio-record-stop on the same simulator, even after the time limit. A gesture falls at timestampMs - startedAtEpochMs in the recording.",
  zodSchema,
  searchHint: "start record sound audio playback output speaker wav",
  interaction: {
    startedMsg: () => "Starting audio recording",
    completedMsg: () => "Started audio recording",
    failedMsg: ({ failureSignal }) =>
      `Failed to start audio recording: ${failureSignal.error_code}`,
  },
  capability,
  // The first recording on a Mac compiles the helper.
  longRunning: true,
  services: ({ udid }) => ({ session: audioRecordingSessionUrn(udid) }),
  async execute(services, params, ctx) {
    const { udid, bundleId, timeLimitSeconds = DEFAULT_TIME_LIMIT_SECONDS } = params;
    assertSupported("audio-record-start", capability, resolveDevice(udid));
    await resolveAudioDevice("audio-record-start", udid);
    const session = services.session as AudioRecordingSession;
    const { startedAtEpochMs } = await session.start(ctx?.session, timeLimitSeconds, () =>
      recordSimulator(udid, bundleId, timeLimitSeconds)
    );
    return { scope: bundleId ? "app" : "simulator", timeLimitSeconds, startedAtEpochMs };
  },
};
