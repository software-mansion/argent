import { vi } from "vitest";

// Every `simctl` and `devicectl` call site asks whether Xcode's component install
// is pending, which reads the host's real Xcode. Pin the answer to "installed"
// suite-wide, so a test that expects such a call gets the same answer on any host.
//
// With the check stubbed, a test that reaches the real wrapper would start the
// install on a Mac with a pending Xcode; block-real-simctl.ts refuses those calls.
//
// Tests of the pending state mock the module themselves with their own answer,
// and test/xcode-first-launch.test.ts opts back in to the real module with
// vi.unmock.
vi.mock("../../src/utils/xcode-first-launch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/xcode-first-launch")>()),
  xcodeFirstLaunchPending: () => false,
}));
