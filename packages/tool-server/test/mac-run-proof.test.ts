import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { LeanNode } from "../src/tools/describe/platforms/macos-desktop-lean";
import {
  itemProof,
  openProof,
  saveProof,
  textProof,
  toggleProof,
  undisturbed,
  windowProof,
  type Typed,
} from "../src/tools/mac-run/proof";
import type { TextFocus } from "../src/tools/mac-run/focus";
import type { MacApp } from "../src/tools/mac-run/screen";

function appThat(replies: Record<string, () => unknown>): MacApp {
  const call = async (method: string) => replies[method]!();
  return { name: "Notes", api: { call } } as unknown as MacApp;
}

const withState = (state: object) =>
  appThat({ "App.state": () => ({ alert: null, otherInFront: null, document: null, ...state }) });

const checkbox = (flags: string[]) =>
  ({
    role: "checkbox",
    axRole: "AXCheckBox",
    label: "Magnification",
    handle: 4,
    flags,
  }) as LeanNode;

describe("a switch that was clicked", () => {
  it("proves itself once it shows the other state", async () => {
    const asked = Date.now();
    const app = appThat({
      "Element.value": () => ({ value: Date.now() - asked > 30 ? "1" : "0" }),
    });
    expect(await toggleProof(app, checkbox([]))).toBe('"Magnification" is on now');
  });

  it("proves nothing when the app puts the old state back", async () => {
    const asked = Date.now();
    const app = appThat({
      "Element.value": () => ({ value: Date.now() - asked < 50 ? "1" : "0" }),
    });
    expect(await toggleProof(app, checkbox([]))).toBeUndefined();
  });

  it("proves nothing while it shows the state from before", async () => {
    const app = appThat({ "Element.value": () => ({ value: "1" }) });
    expect(await toggleProof(app, checkbox(["checked"]))).toBeUndefined();
  });
});

describe("a document that was saved", () => {
  it("proves itself only by a file written since the save", async () => {
    const folder = await mkdtemp(join(tmpdir(), "mac-run-"));
    const file = join(folder, "my notes.txt");
    const url = pathToFileURL(file).href;
    await writeFile(file, "old");
    const sentAt = Date.now() + 5;
    expect(await saveProof(url, sentAt + 60_000)).toBeUndefined();
    const writing = new Promise((resolve) => setTimeout(resolve, 60)).then(() =>
      writeFile(file, "new")
    );
    expect(await saveProof(url, sentAt)).toBe('the file "my notes.txt" is saved');
    await writing;
    await rm(folder, { recursive: true });
  });

  it("proves nothing for what has no file", async () => {
    expect(await saveProof("https://example.com", 0)).toBeUndefined();
    expect(await saveProof("file:///no/such/file.txt", 0)).toBeUndefined();
  });
});

describe("a menu item that was chosen", () => {
  const item = { title: "Show Tab Bar", enabled: true, marked: false };

  it("proves itself by its new mark", async () => {
    expect(await itemProof(item, async () => ({ ...item, marked: true }))).toContain("is on now");
  });

  it("proves nothing with another title, which can be that of another item", async () => {
    const other = { ...item, title: "Make Lower Case" };
    expect(await itemProof(item, async () => other)).toBeUndefined();
    expect(await itemProof(item, async () => ({ ...other, marked: true }))).toBeUndefined();
  });

  it("proves nothing when it stays the same or can't be read", async () => {
    expect(await itemProof(item, async () => item)).toBeUndefined();
    expect(await itemProof(item, async () => undefined)).toBeUndefined();
  });
});

describe("a window in front", () => {
  it("is another one only when more than the mark of an edit changed", async () => {
    expect(await windowProof(withState({ title: "Untitled 2" }), "Untitled")).toContain(
      "Untitled 2"
    );
    const edited = withState({ title: "Untitled \u2014 Edited" });
    expect(await windowProof(edited, "Untitled")).toBeUndefined();
  });

  it("does not prove an app that another one covers", async () => {
    expect(await openProof(withState({ title: "Notes" }))).toContain("in front");
    expect(await openProof(withState({ title: "Notes", otherInFront: "Mail" }))).toBeUndefined();
  });

  it("is disturbed by an alert", async () => {
    const alert = { text: "Turn off?", buttons: ["OK"] };
    expect(await undisturbed(withState({ alert }), "it is on")).toBeUndefined();
    expect(await undisturbed(withState({}), "it is on")).toBe("it is on");
  });
});

describe("a text that was typed", () => {
  const inDocument = (value: string, element = 1) => ({ role: "AXTextArea", element, value });
  const inField = (value: string | null) => ({ role: "AXTextField", element: 1, value });
  const field = 'the field "Message"';

  function proofOf(typed: Partial<Typed>, later?: TextFocus, holds = later !== undefined) {
    const app = appThat({
      "App.state": () => ({ alert: null, otherInFront: null, document: null, title: "Plan" }),
      "Input.textFocus": () => later,
    });
    const now = inField("milk");
    return textProof(
      app,
      { text: "milk", atEnd: false, before: inField(""), now, isMessage: false, ...typed },
      holds
    );
  }

  it("is proved by the document that holds it since then", async () => {
    const now = inDocument("buy milk");
    const before = { ...inDocument("buy "), selection: { start: 4, length: 0 } };
    const proof = await proofOf({ before, now });
    expect(proof).toBe('the document in the window "Plan" holds "milk"');
  });

  it("is not proved by the same text from before, or by another document", async () => {
    const same = inDocument("milk");
    expect(await proofOf({ before: same, now: same })).toBeUndefined();
    expect(await proofOf({ before: inDocument(""), now: inDocument("milk", 2) })).toBeUndefined();
  });

  it("is proved by the field that holds it", async () => {
    expect(await proofOf({ field })).toBe('the field "Message" holds "milk"');
    expect(await proofOf({ field }, inField("milk"))).toBe('the field "Message" holds "milk"');
  });

  it("is a text in a field, and in no document, where it can still be sent", async () => {
    const message = { before: inDocument(""), now: inDocument("milk"), isMessage: true };
    expect(await proofOf({ ...message, field })).toBe('the field "Message" holds "milk"');
    expect(await proofOf(message)).toBeUndefined();
  });

  it("is not proved by a field that does not keep it", async () => {
    expect(await proofOf({ field }, inField(""))).toBeUndefined();
  });

  it("is not proved in a field after a Return, or by a field that hides its text", async () => {
    expect(await proofOf({ field, text: "milk\n" })).toBeUndefined();
    expect(await proofOf({ field, before: inField(null), now: inField(null) })).toBeUndefined();
  });

  it("is not proved by a field that the step named only loosely", async () => {
    expect(await proofOf({})).toBeUndefined();
  });
});
