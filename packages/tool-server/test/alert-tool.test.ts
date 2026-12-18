import { afterEach, describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { createAlertTool, handleAlert, nonEmptyTree } from "../src/tools/alert/index";
import type { UiTree } from "../src/tools/ui-tree/index";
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

  it("presses Android back when that is how the dialog is dismissed", async () => {
    const { registry, invokeTool } = fakeRegistry();
    const back = {
      label: "back",
      key: "back" as const,
      frame: { x: 0, y: 0, width: 0, height: 0 },
    };
    const list: FoundAlert = { title: "Choose a color", buttons: [], source: "app", cancel: back };
    const read = vi.fn().mockResolvedValueOnce(list).mockResolvedValue(undefined);
    const result = await handleAlert(registry, { udid: "emulator-5554", action: "dismiss" }, read);
    expect(invokeTool).toHaveBeenCalledWith("button", { udid: "emulator-5554", button: "back" });
    expect(result).toMatchObject({ pressed: "back", closed: true });
  });

  it("keeps checking when one read after the tap fails", async () => {
    vi.useFakeTimers();
    const { registry } = fakeRegistry();
    const read = vi
      .fn()
      .mockResolvedValueOnce(dialog)
      .mockRejectedValueOnce(new Error("empty tree"))
      .mockResolvedValue(undefined);
    const result = handleAlert(registry, { udid: "sim", button: "Cancel" }, read);
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(400);
    expect(await result).toMatchObject({ pressed: "Cancel", closed: true });
  });

  it("refuses to answer from an empty accessibility tree", () => {
    const tree = (roots: unknown[]) =>
      ({ schemaVersion: 1, source: "ax-service", roots, truncated: false }) as unknown as UiTree;
    expect(() => nonEmptyTree(tree([]))).toThrow(/tree is empty/);
    expect(() => nonEmptyTree(tree([{ role: "AXGroup", children: [] }]))).toThrow(/tree is empty/);
  });

  it("leaves out closed when the screen cannot be read after the tap", async () => {
    vi.useFakeTimers();
    const { registry } = fakeRegistry();
    const read = vi.fn().mockResolvedValueOnce(dialog).mockRejectedValue(new Error("no tree"));
    const pending = handleAlert(registry, { udid: "sim", button: "Cancel" }, read);
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pending;
    expect(result.pressed).toBe("Cancel");
    expect(result).not.toHaveProperty("closed");
  });

  it("is hidden from MCP", () => {
    const { registry } = fakeRegistry();
    expect(createAlertTool(registry).hideFromMcp).toBe(true);
  });
});
