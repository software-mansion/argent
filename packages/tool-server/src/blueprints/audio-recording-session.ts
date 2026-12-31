import {
  FAILURE_CODES,
  FailureError,
  TypedEventEmitter,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import type { Recorder, Samples } from "../tools/audio/recording/recorder";

export const AUDIO_RECORDING_SESSION_NAMESPACE = "AudioRecordingSession";

const RETRIEVAL_WINDOW_MS = 5 * 60_000;

interface Recording {
  owner?: string;
  recorder: Promise<Recorder>;
  result?: Promise<Samples>;
  limit?: NodeJS.Timeout;
  /** Set once the time limit has ended the recording. */
  expiry?: NodeJS.Timeout;
  retrieving?: boolean;
}

export class AudioRecordingSession {
  private active?: Recording;
  private disposed = false;

  async start(
    owner: string | undefined,
    seconds: number,
    open: () => Promise<Recorder>
  ): Promise<Recorder> {
    // An abandoned recording must not hold the simulator.
    if (this.active?.expiry && !this.active.retrieving && this.active.owner !== owner)
      this.release(this.active);
    if (this.disposed || this.active) {
      throw new FailureError(
        this.active?.owner === owner
          ? "This session already has a recording. Call audio-record-stop to retrieve it."
          : "Another session is recording this simulator. Retry after its time limit, at most 60 seconds.",
        {
          error_code: FAILURE_CODES.AUDIO_RECORDING_ALREADY_ACTIVE,
          failure_area: "tool_server",
          failure_stage: "audio_record_start",
          error_kind: "validation",
        }
      );
    }
    const recording: Recording = { owner, recorder: open() };
    this.active = recording;
    try {
      const recorder = await recording.recorder;
      if (this.disposed) throw new Error("The recording session closed during startup.");
      if (recording.result) return recorder;
      recording.limit = setTimeout(() => {
        // The stop call reports a failure.
        void this.finish(recording).catch(() => {});
        recording.expiry = setTimeout(() => this.release(recording), RETRIEVAL_WINDOW_MS).unref();
      }, seconds * 1000).unref();
      return recorder;
    } catch (error) {
      this.release(recording);
      throw error;
    }
  }

  async stop(owner?: string): Promise<Samples> {
    const recording = this.active;
    if (!recording || recording.owner !== owner || recording.retrieving) {
      throw new FailureError(
        "This session has no audio recording on this simulator. A finished recording expires after five minutes.",
        {
          error_code: FAILURE_CODES.AUDIO_NO_ACTIVE_RECORDING,
          failure_area: "tool_server",
          failure_stage: "audio_record_stop",
          error_kind: "not_found",
        }
      );
    }
    recording.retrieving = true;
    try {
      return await this.finish(recording);
    } finally {
      this.release(recording);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const recording = this.active;
    if (!recording) return;
    this.release(recording);
    await this.finish(recording).catch(() => {});
  }

  private finish(recording: Recording): Promise<Samples> {
    clearTimeout(recording.limit);
    return (recording.result ??= recording.recorder.then((recorder) => recorder.stop()));
  }

  private release(recording: Recording): void {
    clearTimeout(recording.limit);
    clearTimeout(recording.expiry);
    if (this.active === recording) this.active = undefined;
  }
}

export function audioRecordingSessionUrn(udid: string): string {
  return `${AUDIO_RECORDING_SESSION_NAMESPACE}:${udid}`;
}

export const audioRecordingSessionBlueprint: ServiceBlueprint<AudioRecordingSession, string> = {
  namespace: AUDIO_RECORDING_SESSION_NAMESPACE,
  getURN: audioRecordingSessionUrn,
  async factory() {
    const api = new AudioRecordingSession();
    return { api, dispose: () => api.dispose(), events: new TypedEventEmitter<ServiceEvents>() };
  },
};
