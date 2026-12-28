import type { Samples } from "./recorder";

export interface Levels {
  durationMs: number;
  sampleRate: number;
  channels: number;
  rmsDbfs: number;
  peakDbfs: number;
  /** Where the recording is loud enough to hear. A pause under 200 ms does not split a sound. */
  sounds: { startMs: number; endMs: number }[];
}

const CHANNELS = 2;
const FRAME_BYTES = CHANNELS * 2;
const SILENCE_POWER = 10 ** (-60 / 10);
const MERGE_MS = 200;

export function encodeWav({ pcm, sampleRate }: Samples): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * FRAME_BYTES, 28);
  header.writeUInt16LE(FRAME_BYTES, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function measureLevels({ pcm, sampleRate }: Samples): Levels {
  const windowBytes = Math.round(sampleRate / 50) * FRAME_BYTES;
  let peak = 0;
  let total = 0;
  const sounds: Levels["sounds"] = [];
  const ms = (bytes: number) => Math.round((bytes * 1000) / (sampleRate * FRAME_BYTES));
  for (let offset = 0; offset < pcm.length; offset += windowBytes) {
    const end = Math.min(offset + windowBytes, pcm.length);
    let energy = 0;
    for (let i = offset; i < end; i += 2) {
      const value = pcm.readInt16LE(i) / 32768;
      energy += value * value;
      peak = Math.max(peak, Math.abs(value));
    }
    total += energy;
    if (energy < SILENCE_POWER * ((end - offset) / 2)) continue;
    const last = sounds.at(-1);
    if (last && ms(offset) - last.endMs < MERGE_MS) last.endMs = ms(end);
    else sounds.push({ startMs: ms(offset), endMs: ms(end) });
  }
  const db = (amplitude: number) => Math.round(2000 * Math.log10(Math.max(1e-6, amplitude))) / 100;
  return {
    durationMs: ms(pcm.length),
    sampleRate,
    channels: CHANNELS,
    rmsDbfs: db(Math.sqrt(total / (pcm.length / 2))),
    peakDbfs: db(peak),
    sounds,
  };
}
