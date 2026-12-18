/**
 * Argent reaches a hosted simulator over QUIC through a native module that some
 * computers cannot load (a missing platform package, an older glibc). It then
 * uses the WebSocket of the endpoint. The connect error alone - "no transport
 * available" - gives the agent nothing to act on when that fails too, so the
 * reason QUIC is missing has to go with it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const sdk = vi.hoisted(() => ({
  loadError: undefined as Error | undefined,
  connect: (): Promise<unknown> => Promise.resolve({}),
}));

vi.mock("@swmansion/argent-cloud-sdk", () => ({
  MoqDeviceSession: class {
    closed = new Promise<void>(() => {});
    close(): void {}
  },
  connectMoq: () => sdk.connect(),
}));

vi.mock("@moq/web-transport", () => ({
  get default() {
    if (sdk.loadError) throw sdk.loadError;
    return class {};
  },
  WebTransportError: Error,
}));

vi.mock("../src/utils/sim-remote", () => ({ moqInfo: () => Promise.resolve({}) }));

const NO_TRANSPORT = () =>
  Promise.reject(new Error("MoQ connect to https://x failed: no transport available"));

/** The shape napi-rs throws: an unrelated npm hint, the real reason in the chain. */
const loaderError = (...reasons: string[]) =>
  new Error("Cannot find native binding. npm has a bug related to optional dependencies", {
    cause: reasons.reduceRight<Error | undefined>(
      (cause, reason) => new Error(reason, { cause }),
      undefined
    ),
  });

/** The module loads once per process, so each test needs its own copy of the client. */
async function openClient() {
  vi.resetModules();
  const { openMoqClient } = await import("../src/utils/moq-client");
  return openMoqClient("remote:AAAA");
}

beforeEach(() => {
  sdk.loadError = undefined;
  sdk.connect = () => Promise.resolve({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a MoQ connect without the native QUIC module", () => {
  it("fails with the reason QUIC is missing", async () => {
    sdk.loadError = loaderError("Cannot find module '@moq/web-transport-linux-x64-gnu'");
    sdk.connect = NO_TRANSPORT;

    const failure = openClient();

    await expect(failure).rejects.toThrow(
      /no transport available\. QUIC is unavailable: no native module is installed for /
    );
    // A fixed installation does not help a running tool server.
    await expect(failure).rejects.toThrow(/argent server stop/);
  });

  it("names the load failure of an installed module, not the npm hint", async () => {
    sdk.loadError = loaderError(
      "Cannot find module '@moq/web-transport-wasm32-wasi'",
      "/lib/aarch64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found",
      "Cannot find module './web-transport.linux-arm64-gnu.node'"
    );
    sdk.connect = NO_TRANSPORT;

    const failure = openClient();

    await expect(failure).rejects.toThrow(/did not load \(.*GLIBC_2\.38' not found\)/);
    await expect(failure).rejects.not.toThrow(/npm has a bug/);
  });

  it("still connects when the endpoint offers a WebSocket", async () => {
    sdk.loadError = loaderError("Cannot find module '@moq/web-transport-linux-x64-gnu'");
    vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await expect(openClient()).resolves.toBeDefined();
  });

  it("leaves a failure alone when QUIC is there", async () => {
    sdk.connect = NO_TRANSPORT;

    await expect(openClient()).rejects.toThrow(/no transport available$/);
  });
});
