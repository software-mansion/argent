import { expect, it, vi } from "vitest";
import { askingApp, responsibleApp } from "../src/utils/macos-agenda";

const mac = vi.hoisted(() => ({ responsible: "" }));

vi.mock("../src/utils/macos-desktop", () => ({
  // As the helper does once Accessibility is granted.
  hostRequest: async (_: string, { only }: { only?: string }) =>
    only === "control" ? { accessibility: true } : { responsible: mac.responsible },
}));

it.each([
  ["/System/Applications/Utilities/Terminal.app", "Terminal", "Terminal"],
  ["/usr/libexec/sshd-keygen-wrapper", undefined, "the app that runs argent"],
])("names the app that macOS holds responsible: %s", async (path, app, asked) => {
  mac.responsible = path;
  expect(await responsibleApp()).toBe(app);
  expect(await askingApp()).toBe(asked);
});
