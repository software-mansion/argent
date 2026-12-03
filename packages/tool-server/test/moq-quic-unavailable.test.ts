/**
 * Argent reaches a hosted simulator over QUIC through a native module that a
 * package manager leaves missing when it runs no install scripts (pnpm's build
 * gate, `--ignore-scripts`). The connect error alone - "no transport
 * available" - gives the agent nothing to act on. The SDK knows why QUIC is
 * missing, and the tool server must pass that on with the failure.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const sdk = vi.hoisted(() => ({
  quic: { available: true } as { available: true } | { available: false; cause: Error },
  connect: (): Promise<unknown> => Promise.resolve({}),
}));

vi.mock("@swmansion/argent-cloud-sdk", () => ({
  MoqDeviceSession: class {
    closed = new Promise<void>(() => {});
    close(): void {}
  },
  connectMoq: () => sdk.connect(),
}));

vi.mock("@swmansion/argent-cloud-sdk/node", () => ({
  installNodeWebTransport: () => Promise.resolve(sdk.quic),
}));

vi.mock("../src/utils/sim-remote", () => ({ moqInfo: () => Promise.resolve({}) }));

import { openMoqClient } from "../src/utils/moq-client";

const NO_TRANSPORT = () =>
  Promise.reject(new Error("MoQ connect to https://x failed: no transport available"));
const MISSING = new Error(
  "QUIC is unavailable: the native addon did not load. Let its install script run."
);

beforeEach(() => {
  sdk.quic = { available: true };
  sdk.connect = () => Promise.resolve({});
});

describe("a MoQ connect without the native QUIC module", () => {
  it("fails with the reason QUIC is missing", async () => {
    sdk.quic = { available: false, cause: MISSING };
    sdk.connect = NO_TRANSPORT;

    const failure = openMoqClient("remote:AAAA");

    await expect(failure).rejects.toThrow(/no transport available\. QUIC is unavailable: /);
    // A fixed installation does not help a running tool server.
    await expect(failure).rejects.toThrow(/argent server stop/);
  });

  it("still connects when the endpoint offers another transport", async () => {
    sdk.quic = { available: false, cause: MISSING };
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await expect(openMoqClient("remote:AAAA")).resolves.toBeDefined();
    stderr.mockRestore();
  });

  it("leaves a failure alone when QUIC is there", async () => {
    sdk.connect = NO_TRANSPORT;

    await expect(openMoqClient("remote:AAAA")).rejects.toThrow(/no transport available$/);
  });
});
