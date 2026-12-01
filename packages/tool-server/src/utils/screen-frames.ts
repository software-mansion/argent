import { ServiceState, type DeviceInfo, type Registry } from "@argent/registry";
import { simulatorServerRef, type SimulatorServerApi } from "../blueprints/simulator-server";
import { openMjpegStream } from "../tools/screen-recording/mjpeg-stream";

const CONNECT_TIMEOUT_MS = 300;
const KEEP_CHANGES = 240;

export interface FrameState {
  /** The screen went the pause without a change at some moment that ended after `since`. */
  paused: boolean;
  /**
   * The screen changed while watched, or showed a picture other than the one
   * the last watch of this device ended on.
   */
  changed: boolean;
}

export interface ScreenFrames {
  /** Undefined until the stream sent its first frame. */
  state(since: number, now: number, pauseMs: number): FrameState | undefined;
  close(): void;
}

/** The picture each device's last watch ended on. */
const lastPictures = new Map<string, Buffer>();

/**
 * The changes of a local iOS simulator's screen, from the frame stream of the
 * simulator-server already running for it. The stream sends the current frame
 * on connect and then one frame per repaint, so a still screen sends nothing.
 * A repaint can leave every pixel as it was (SwiftUI sends some at 60 fps for
 * half a second after a tap), and its JPEG is then the same bytes: only a
 * frame that differs from the one before counts.
 * Null when no server runs (this never starts one), and for a foldable, a
 * remote simulator or an attached provider's server.
 */
export async function watchScreenFrames(
  registry: Registry,
  device: DeviceInfo
): Promise<ScreenFrames | null> {
  if (device.platform !== "ios" || device.kind === "device") return null;
  const ref = simulatorServerRef(device);
  try {
    if (registry.getServiceState(ref.urn) !== ServiceState.RUNNING) return null;
    const api = await registry.resolveService<SimulatorServerApi>(ref.urn, ref.options);
    if (!api.streamUrl || api.transport || api.external || api.display) return null;
    const changes: number[] = [];
    let first: Buffer | undefined;
    let previous: Buffer | undefined;
    const stream = await openMjpegStream(api.streamUrl, CONNECT_TIMEOUT_MS, (frame) => {
      if (previous?.equals(frame)) return;
      first ??= frame;
      previous = frame;
      changes.push(Date.now());
      if (changes.length > KEEP_CHANGES) changes.shift();
    });
    const before = lastPictures.get(device.id);
    return {
      state: (since, now, pauseMs) => {
        if (stream.error || !first) return undefined;
        return {
          paused: pausedAfter(changes, since, now, pauseMs),
          changed: changes.length > 1 || (before !== undefined && !before.equals(first)),
        };
      },
      close: () => {
        stream.close();
        if (previous) lastPictures.set(device.id, previous);
      },
    };
  } catch {
    return null;
  }
}

/**
 * Whether a gap of `pauseMs` between the change times `changes` (or after the
 * last one, up to `now`) ends after `since`.
 */
export function pausedAfter(
  changes: number[],
  since: number,
  now: number,
  pauseMs: number
): boolean {
  if (now - changes[changes.length - 1]! >= pauseMs) return true;
  for (let i = changes.length - 1; i > 0 && changes[i]! > since; i--) {
    if (changes[i]! - changes[i - 1]! >= pauseMs) return true;
  }
  return false;
}
