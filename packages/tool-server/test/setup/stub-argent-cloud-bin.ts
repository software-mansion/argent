import { beforeEach, vi } from "vitest";

// The Argent Cloud client resolver loads the `argent-cloud` package and returns
// the host's bundled binary, so a test that reaches a real spawn would depend on
// what the host has installed. Pin it suite-wide to a client spawned as
// `argent-cloud`, the name the tests' `execFile` mocks match on.
// test/argent-cloud-bin.test.ts opts back in to the real module with vi.unmock.
vi.mock("../../src/utils/argent-cloud-bin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/argent-cloud-bin")>();
  return {
    ...actual,
    argentCloudBin: vi.fn(async () => "argent-cloud"),
    argentCloudUnavailableReason: vi.fn(async () => null),
    forgetArgentCloudBin: vi.fn(actual.forgetArgentCloudBin),
  };
});

// list-devices remembers a logged-in client in the Argent home directory; keep
// that in memory, forgotten before each test, so no test writes to the
// developer's ~/.argent or sees what an earlier one listed.
const loginMemory = vi.hoisted(() => ({ last: 0 }));
vi.mock("../../src/utils/argent-cloud-login-memory", () => {
  const memory = loginMemory;
  return {
    rememberArgentCloudLogin: vi.fn(async (now: number = Date.now()) => {
      memory.last = now;
    }),
    usedArgentCloudRecently: vi.fn(
      async (now: number = Date.now()) => now - memory.last < 30 * 86_400_000
    ),
  };
});
beforeEach(() => {
  loginMemory.last = 0;
});
