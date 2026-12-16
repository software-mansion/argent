/**
 * The cloud relay drops a QUIC session that is silent for 20 to 40 seconds, and
 * an agent often thinks for longer than that between two tool calls.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const quic = vi.hoisted(() => ({ datagrams: [] as number[], end: () => {} }));

vi.mock("@swmansion/argent-cloud-sdk", () => ({
  MoqDeviceSession: class {
    closed = new Promise<void>(() => {});
    close(): void {}
  },
  connectMoq: () => Promise.resolve({}),
}));

vi.mock("@moq/web-transport", () => ({
  default: class {
    ready = Promise.resolve();
    closed = new Promise<void>((resolve) => (quic.end = resolve));
    datagrams = {
      writable: new WritableStream<Uint8Array>({
        write: (chunk) => void quic.datagrams.push(chunk.byteLength),
      }),
    };
  },
  WebTransportError: Error,
}));

vi.mock("../src/utils/sim-remote", () => ({ moqInfo: () => Promise.resolve({}) }));

import type QuicSession from "@moq/web-transport";
import { openMoqClient } from "../src/utils/moq-client";

async function openSession() {
  await openMoqClient("remote:AAAA");
  const { WebTransport } = globalThis as unknown as { WebTransport: typeof QuicSession };
  const session = new WebTransport("https://x");
  await vi.advanceTimersByTimeAsync(0);
  return session;
}

beforeEach(() => {
  vi.useFakeTimers();
  quic.datagrams.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an idle QUIC session", () => {
  it("sends datagrams until it closes", async () => {
    await openSession();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(quic.datagrams).toEqual([0, 0]);

    quic.end();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(quic.datagrams).toEqual([0, 0]);
  });

  it("leaves a datagram stream for @moq/net, which locks the one it gets", async () => {
    const session = await openSession();
    const { createWritable } = session.datagrams as unknown as {
      createWritable(): WritableStream<Uint8Array>;
    };

    await createWritable().getWriter().write(new Uint8Array(3));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(quic.datagrams).toEqual([3, 0]);
  });
});
