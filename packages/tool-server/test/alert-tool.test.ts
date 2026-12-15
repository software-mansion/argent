import { afterEach, describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { handleAlert } from "../src/tools/alert/index";
import type { FoundAlert } from "../src/tools/alert/find-alert";

const frame = { x: 0.1, y: 0.5, width: 0.4, height: 0.05 };
const dialog: FoundAlert = {
  title: "Delete draft?",
  buttons: [
    { label: "Cancel", frame },
    { label: "Delete", frame: { ...frame, x: 0.5 } },
  ],
  source: "app",
};

function fakeRegistry() {
  const invokeTool = vi.fn(async () => ({}));
  return { registry: { invokeTool } as unknown as Registry, invokeTool };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("handleAlert", () => {
  it("presses `button` when no action is given", async () => {
    const { registry, invokeTool } = fakeRegistry();
    const read = vi.fn().mockResolvedValueOnce(dialog).mockResolvedValue(undefined);
    const result = await handleAlert(registry, { udid: "sim", button: "delete" }, read);
    expect(invokeTool).toHaveBeenCalledWith(
      "gesture-tap",
      expect.objectContaining({ udid: "sim" })
    );
    expect(result).toMatchObject({ pressed: "Delete", closed: true });
  });

  it("refuses `button` with another action and taps nothing", async () => {
    const { registry, invokeTool } = fakeRegistry();
    const read = vi.fn().mockResolvedValue(dialog);
    await expect(
      handleAlert(registry, { udid: "sim", action: "accept", button: "Delete" }, read)
    ).rejects.toThrow('`button` needs action "press", not "accept".');
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("reports closed: false when the same dialog still shows after the tap", async () => {
    vi.useFakeTimers();
    const { registry } = fakeRegistry();
    const read = vi.fn().mockResolvedValue(dialog);
    const result = handleAlert(registry, { udid: "sim", action: "dismiss" }, read);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await result).toMatchObject({ pressed: "Cancel", closed: false });
  });

  it("leaves out closed when the screen cannot be read after the tap", async () => {
    const { registry } = fakeRegistry();
    const read = vi.fn().mockResolvedValueOnce(dialog).mockRejectedValue(new Error("no tree"));
    const result = await handleAlert(registry, { udid: "sim", button: "Cancel" }, read);
    expect(result.pressed).toBe("Cancel");
    expect(result).not.toHaveProperty("closed");
  });
});
