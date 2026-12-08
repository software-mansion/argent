import { vi } from "vitest";

// The Argent Cloud client resolver loads the `argent-cloud` package and returns
// the host's bundled binary, so a test that reaches a real spawn would depend on
// what the host has installed. Pin it suite-wide to a client spawned as
// `sim-remote`, the name the tests' `execFile` mocks match on.
// test/argent-cloud-bin.test.ts opts back in to the real module with vi.unmock.
vi.mock("../../src/utils/argent-cloud-bin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/argent-cloud-bin")>();
  return {
    ...actual,
    argentCloudBin: vi.fn(async () => "sim-remote"),
    argentCloudUnavailableReason: vi.fn(async () => null),
  };
});
