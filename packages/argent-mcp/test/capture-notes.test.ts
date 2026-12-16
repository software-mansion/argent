import { describe, expect, it } from "vitest";
import { mergeCaptureNotes } from "../src/capture-notes.js";

describe("mergeCaptureNotes", () => {
  it("adds a capture's note once, and skips a per-call note the action already has", () => {
    const recording = (seconds: number) =>
      `NOTE: A screen recording is still running on device u (started ${seconds}s ago).`;
    const restart = "The hub ended the session of webdriver-appium-abc123.";

    expect(mergeCaptureNotes(recording(3), [`${recording(4)}\n\n${restart}`, restart])).toBe(
      `${recording(3)}\n\n${restart}`
    );
  });
});
