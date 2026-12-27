import { beforeEach, describe, expect, it } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import type { LeanNode } from "../src/tools/describe/platforms/macos-desktop-lean";
import { consentGuard, NeedsConsent, riskOfLabel } from "../src/tools/mac-run/consent";
import type { MacApp } from "../src/tools/mac-run/screen";
import { parseScript } from "../src/tools/mac-run/steps";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { fakeMacosApp } from "./helpers/macos-input-fake";
import { axNode, rect } from "./helpers/macos-tree-fixture";

interface Window {
  title?: string;
  /** The label of the field in focus. */
  field?: string;
  takesText?: boolean;
  button?: string;
  /** What the button beside the title says of the document. */
  state?: string;
}

function appShowing(bundleId: string, window: Window = {}): MacApp {
  const {
    title = "Window",
    field,
    takesText = field !== undefined,
    button = "Close",
    state,
  } = window;
  const content = [
    axNode("AXTextField", rect(0.1, 0.1, 0.5, 0.1), {
      description: field,
      focused: true,
      element: 1,
    }),
    axNode("AXButton", rect(0.7, 0.7, 0.1, 0.1), { title: button }),
    axNode("AXMenuButton", rect(0.4, 0, 0.1, 0.05), { title: state }),
  ];
  const root = axNode("AXWindow", rect(0, 0, 1, 1), { title }, content);
  const { app } = fakeMacosApp({
    "Files.selection": () => ({ names: ["a.txt"], count: 1 }),
    "Accessibility.getTree": () => ({
      source: "accessibility",
      outOfProcess: true,
      windows: [{ number: 0, kind: "window", root }],
    }),
    "App.answers": () => ({ buttons: [], default: null, focused: null }),
    "Input.textFocus": () => ({ takesText, role: "AXTextField", element: 1, checksFocus: true }),
    "Element.takesKeys": () => ({ takesKeys: true }),
  });
  const api = { ...app, bundleId } as MacosAppApi;
  return { api, udid: "", name: "App", starting: false, lazyTree: false };
}

const stepOf = (line: string) => parseScript(line)[0]!;

async function riskOf(line: string, app: MacApp): Promise<string | undefined> {
  try {
    await consentGuard.beforeOpen(stepOf(line));
    await consentGuard.beforeStep(stepOf(line), app);
    return undefined;
  } catch (err) {
    if (err instanceof NeedsConsent) return err.risk.kind;
    throw err;
  }
}

beforeEach(() => resetMacosDesktopState());

const NOTES = "com.apple.Notes";
const TEXTEDIT = "com.apple.TextEdit";
const FINDER = "com.apple.finder";
const SLACK = "com.tinyspeck.slackmacgap";
const SAFARI = "com.apple.Safari";

describe("steps that need a yes", () => {
  it.each([
    ["send", "key enter", appShowing(SLACK, { field: "Message #general" })],
    ["send", "type On my way\\n", appShowing(SLACK, { field: "Message #general" })],
    ["send", "key command+enter", appShowing(SAFARI, { field: "Body" })],
    ["send", "key enter", appShowing(SAFARI, { field: "Write a comment" })],
    ["send", "menu Message > Send", appShowing("com.apple.mail")],
    ["send", "menu Wiadomość > Wyślij", appShowing("com.apple.mail")],
    ["delete", "key command+backspace", appShowing(FINDER)],
    ["delete", "key delete", appShowing(NOTES, { takesText: false })],
    ["delete", "menu File > Move to Trash", appShowing(FINDER)],
    ["delete", "menu Plik > Przenieś do Kosza", appShowing(FINDER)],
    ["delete", "drag a.txt | to Trash", appShowing(FINDER)],
    ["lose", "key command+q", appShowing(NOTES, { title: "Untitled — Edited" })],
    ["lose", "key command+q", appShowing(TEXTEDIT, { title: "plan.txt", state: "Edited" })],
    ["lose", "key command+q", appShowing(TEXTEDIT, { title: "plan.txt", state: "Edytowano" })],
    ["lose", "menu TextEdit > Quit TextEdit", appShowing(NOTES, { title: "Plan — Edited" })],
    ["lose", "menu Apple > Shut Down…", appShowing(FINDER)],
    ["run", "type ls\\n", appShowing("com.apple.Terminal", { field: "shell" })],
    ["run", "open ~/Downloads/setup.command", appShowing(FINDER)],
  ])("finds a %s in %j", async (kind, line, app) => {
    expect(await riskOf(line, app)).toBe(kind);
  });

  it.each([
    ["type Buy milk\\nEggs\\n", appShowing(NOTES, { field: "Note" })],
    ["key enter", appShowing(SAFARI, { field: "Search or enter website name" })],
    ["key enter", appShowing(SLACK, { field: "Search" })],
    ["key backspace", appShowing(NOTES, { field: "Note" })],
    ["key command+q", appShowing(NOTES, { title: "Plan" })],
    ["key command+w", appShowing(NOTES)],
    ["menu File > New Note", appShowing(NOTES)],
    ["open Calculator", appShowing(FINDER)],
  ])("lets %j through", async (line, app) => {
    expect(await riskOf(line, app)).toBeUndefined();
  });
});

describe("clicks that need a yes", () => {
  const node = (role: string, label: string) =>
    ({ role, label, flags: [], children: [] }) as unknown as LeanNode;

  const notes = appShowing(NOTES);

  it("goes by the label of the button, however the script named it", async () => {
    for (const label of ["Delete Note", "Zapłać teraz"]) {
      await expect(consentGuard.beforePress(node("button", label), notes)).rejects.toThrow(
        NeedsConsent
      );
    }
  });

  it("does not take the name of a row or a checkbox for a command", async () => {
    await consentGuard.beforePress(node("checkbox", "Send expenses"), notes);
    await consentGuard.beforePress(node("row", "Buy milk"), notes);
  });

  it("finds the button under a point of a picture", async () => {
    const app = appShowing(SAFARI, { button: "Place order" });
    await expect(consentGuard.beforePressAt({ x: 0.75, y: 0.75 }, app)).rejects.toThrow(
      NeedsConsent
    );
    await expect(consentGuard.beforePressAt({ x: 0.2, y: 0.5 }, app)).resolves.toBeUndefined();
  });

  it.each(["Sender", "Postpone", "Deleted Items", "Payments", "Replacement", "Usunięte"])(
    "does not take %j for a command",
    (label) => {
      expect(riskOfLabel(label)).toBeUndefined();
    }
  );
});
