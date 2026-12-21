import { describe, expect, it } from "vitest";
import { actionReceipt } from "../src/action-receipt.js";

describe("actionReceipt", () => {
  it("says ok when the result only confirms the call", () => {
    expect(actionReceipt("gesture-tap", { tapped: true, timestampMs: 17 }, { x: 0.5 })).toBe("ok");
    expect(
      actionReceipt(
        "launch-app",
        { launched: true, bundleId: "com.example" },
        { bundleId: "com.example" }
      )
    ).toBe("ok");
  });

  it("keeps the fields the agent needs next", () => {
    expect(
      actionReceipt(
        "keyboard",
        { typed: "Ada", keys: 3, verified: false, warning: "The field shows A" },
        { text: "Ada" }
      )
    ).toBe('ok {"verified":false,"warning":"The field shows A"}');
  });

  it("keeps an echo that differs from what the agent sent", () => {
    expect(
      actionReceipt("open-url", { opened: true, url: "https://b" }, { url: "https://a" })
    ).toBe('ok {"url":"https://b"}');
  });

  it("leaves a result that reports a failure, or an unknown shape, in full", () => {
    expect(actionReceipt("gesture-tap", { tapped: false, reason: "off screen" }, {})).toBe(
      undefined
    );
    expect(actionReceipt("gesture-tap", { status: "queued" }, {})).toBe(undefined);
    expect(actionReceipt("boot-device", { udid: "emulator-5554" }, {})).toBe(undefined);
  });

  it("lists only the steps of a sequence that report something", () => {
    const args = {
      steps: [
        { tool: "gesture-tap", args: { x: 0.5, y: 0.5 } },
        { tool: "keyboard", args: { text: "Ada" } },
      ],
    };
    const steps = [
      { tool: "gesture-tap", result: { tapped: true, timestampMs: 1 } },
      { tool: "keyboard", result: { typed: "Ada", keys: 3, warning: "No field has focus" } },
    ];

    expect(actionReceipt("run-sequence", { completed: 2, total: 2, steps }, args)).toBe(
      'ok, 2 steps\nstep 2 keyboard: {"warning":"No field has focus"}'
    );
  });

  it("leaves a sequence that stopped early in full", () => {
    const steps = [{ tool: "gesture-tap", error: "off screen" }];
    expect(actionReceipt("run-sequence", { completed: 0, total: 2, steps }, { steps: [] })).toBe(
      undefined
    );
  });
});
