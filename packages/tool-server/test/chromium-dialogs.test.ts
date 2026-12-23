import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import { chromiumCdpBlueprint, type ChromiumCdpApi } from "../src/blueprints/chromium-cdp";
import { isBlindRead } from "../src/tools/describe/blind-read";
import { describeChromium } from "../src/tools/describe/platforms/chromium";
import { fillChromium } from "../src/tools/fill/chromium";
import { gestureTapTool } from "../src/tools/gesture-tap";
import { makeChromiumImpl } from "../src/tools/keyboard/platforms/chromium";
import { chromiumImpl as openUrlChromium } from "../src/tools/open-url/platforms/chromium";
import type { KeyboardParams } from "../src/tools/keyboard/types";
import { resolveDevice } from "../src/utils/device-info";
import { tapDialog } from "../src/utils/chromium-dialog";

type Dialog = { type: string; message?: string; defaultPrompt?: string };
type Answer = { targetId: string; accept: boolean; promptText?: string };

/**
 * A browser with one renderer process per tab. As in Chromium, a page under a
 * dialog leaves page commands unanswered until the dialog closes, and a session
 * can answer only a dialog that opened after its own `Page.enable`.
 */
class FakeBrowser {
  readonly answers: Answer[] = [];
  readonly input: string[] = [];
  readonly navigations: string[] = [];
  /** Dialogs the next event of each type opens, in order. */
  readonly opens = new Map<string, Dialog[]>();
  port = 0;
  private readonly server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    const ws = `ws://127.0.0.1:${this.port}/devtools`;
    if (req.url === "/json/version") {
      res.end(JSON.stringify({ webSocketDebuggerUrl: `${ws}/browser/b` }));
    } else {
      const page = (id: string) => ({
        ...this.info(id),
        id,
        webSocketDebuggerUrl: `${ws}/page/${id}`,
      });
      res.end(JSON.stringify(this.tabs.map(page)));
    }
  });
  private readonly wss = new WebSocketServer({ server: this.server });
  private readonly open = new Map<string, Dialog & { seenBy: Set<string> }>();
  private readonly queued = new Map<string, Array<() => void>>();
  private readonly enabled = new Map<string, { targetId: string; send: (msg: object) => void }>();
  private browser?: WebSocket;

  constructor(readonly tabs: string[] = ["A"]) {
    this.wss.on("connection", (ws, req) => {
      const path = req.url!.split("/");
      const isBrowser = path.at(-2) === "browser";
      if (isBrowser) this.browser = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        const targetId = isBrowser ? msg.sessionId?.slice(2) : path.at(-1)!;
        this.handle(ws, msg, targetId, msg.sessionId ?? `page-${path.at(-1)}`);
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    await new Promise((resolve) => this.server.close(resolve));
  }

  openDialog(targetId: string, dialog: Dialog): void {
    const seenBy = new Set<string>();
    this.open.set(targetId, { ...dialog, seenBy });
    for (const [session, page] of this.enabled) {
      if (page.targetId !== targetId) continue;
      seenBy.add(session);
      page.send({
        method: "Page.javascriptDialogOpening",
        params: { message: "", defaultPrompt: "", ...dialog },
      });
    }
  }

  closeDialog(targetId: string, next?: Dialog): void {
    this.open.delete(targetId);
    for (const page of this.enabled.values()) {
      if (page.targetId === targetId)
        page.send({ method: "Page.javascriptDialogClosed", params: {} });
    }
    if (next) return this.openDialog(targetId, next);
    for (const run of this.queued.get(targetId) ?? []) run();
    this.queued.delete(targetId);
  }

  private info(targetId: string) {
    return { targetId, type: "page", title: targetId, url: `http://${targetId}.test/` };
  }

  private handle(ws: WebSocket, msg: any, targetId: string | undefined, session: string): void {
    const send = (out: object) => ws.send(JSON.stringify({ sessionId: msg.sessionId, ...out }));
    const reply = (result: object = {}) => send({ id: msg.id, result });
    if (msg.method === "Target.setDiscoverTargets") {
      for (const id of this.tabs) {
        send({ method: "Target.targetCreated", params: { targetInfo: this.info(id) } });
      }
      return reply();
    }
    if (msg.method === "Target.attachToTarget") {
      return reply({ sessionId: `s-${msg.params.targetId}` });
    }
    // The browser process answers these, dialog or not.
    if (targetId === undefined || msg.method === "Page.stopScreencast") return reply();
    if (msg.method === "Page.enable") this.enabled.set(session, { targetId, send });
    if (msg.method === "Page.handleJavaScriptDialog") {
      if (!this.open.get(targetId)?.seenBy.has(session)) {
        return send({ id: msg.id, error: { code: -32602, message: "No dialog is showing" } });
      }
      this.answers.push({ targetId, ...msg.params });
      reply();
      return this.closeDialog(targetId, this.opens.get("next")?.shift());
    }
    const run = () => {
      if (msg.method === "Page.navigate") this.navigations.push(msg.params.url);
      if (msg.method.startsWith("Input.")) this.input.push(msg.params.type);
      const dialog = this.opens.get(msg.params?.type ?? msg.method)?.shift();
      if (dialog) {
        this.openDialog(targetId, dialog);
        this.queued.set(targetId, [() => reply()]);
        return;
      }
      if (msg.method !== "Runtime.evaluate") return reply();
      const value = JSON.stringify({ w: 800, h: 600, dpr: 1 });
      reply({ result: { type: "string", value } });
    };
    // Leaving the page closes its dialog.
    if (this.open.has(targetId) && msg.method === "Page.navigate") {
      run();
      return this.closeDialog(targetId);
    }
    if (this.open.has(targetId)) {
      this.queued.set(targetId, [...(this.queued.get(targetId) ?? []), run]);
    } else {
      run();
    }
  }
}

const registryWith = (api: ChromiumCdpApi) =>
  ({ resolveService: async () => api }) as unknown as Registry;

describe("JavaScript dialogs on Chromium", () => {
  let browser: FakeBrowser;
  let dispose: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    browser = await new FakeBrowser(["A", "B"]).start();
  });
  afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    await browser.stop();
  });

  async function connect(options: object = {}): Promise<ChromiumCdpApi> {
    const device = resolveDevice(`chromium-cdp-${browser.port}`);
    const instance = await chromiumCdpBlueprint.factory({}, device, { device, ...options });
    dispose = () => instance.dispose();
    return instance.api;
  }

  const connectWith = async (dialog: Dialog): Promise<ChromiumCdpApi> => {
    const api = await connect();
    browser.openDialog("A", dialog);
    await expect.poll(() => api.dialogs!.current()?.type).toBe(dialog.type);
    return api;
  };

  const press = (api: ChromiumCdpApi, params: Omit<KeyboardParams, "udid">) => {
    const device = resolveDevice(`chromium-cdp-${browser.port}`);
    return makeChromiumImpl(registryWith(api)).handler({}, { udid: device.id, ...params }, device);
  };

  const labels = async (api: ChromiumCdpApi) =>
    (await describeChromium(api)).tree.children[0]!.children.map((n) => n.label);

  const tapButton = async (api: ChromiumCdpApi, label: string) => {
    const buttons = (await describeChromium(api)).tree.children[0]!.children;
    const { frame } = buttons.find((n) => n.label === label)!;
    return tapDialog(api, frame.x + frame.width / 2, frame.y + frame.height / 2);
  };

  it.each([
    ["alert", "OK", ["Hi", "OK"], true],
    ["confirm", "Cancel", ["Hi", "Cancel", "OK"], false],
    ["confirm", "OK", ["Hi", "Cancel", "OK"], true],
  ])("describes an open %s, and tapping %s answers it", async (type, button, shown, accept) => {
    const api = await connectWith({ type, message: "Hi" });

    expect(await labels(api)).toEqual(shown);
    expect(await tapButton(api, button)).toBe(true);

    expect(browser.answers).toEqual([{ targetId: "A", accept }]);
    expect(api.dialogs!.current()).toBeUndefined();
    await expect(api.evaluate("1")).resolves.toBeDefined();
  });

  it("fails page commands at once, naming the dialog, and taps nothing off its buttons", async () => {
    const api = await connectWith({ type: "confirm", message: "Delete?" });

    const shot = await api.captureScreenshot().catch((e: unknown) => e);
    expect(getFailureSignal(shot)?.error_code).toBe(FAILURE_CODES.CHROMIUM_DIALOG_OPEN);
    expect((shot as Error).message).toContain('confirm dialog ("Delete?")');
    await expect(tapDialog(api, 0.02, 0.02)).rejects.toThrow("nothing was tapped");
    await expect(press(api, { text: "x" })).rejects.toThrow("no text field");
    expect(browser.answers).toEqual([]);
  });

  it("types into a prompt over its default text, and enter accepts it", async () => {
    const api = await connectWith({ type: "prompt", defaultPrompt: "Ann" });

    await press(api, { text: "Zo" });
    await press(api, { text: "ëy" });
    await press(api, { key: "backspace" });
    await press(api, { key: "enter" });

    expect(browser.answers).toEqual([{ targetId: "A", accept: true, promptText: "Zoë" }]);
  });

  it("fills a prompt, and escape dismisses it", async () => {
    const api = await connectWith({ type: "prompt" });
    await fillChromium(registryWith(api), resolveDevice(`chromium-cdp-${browser.port}`), "filled");
    expect(api.dialogs!.current()?.promptText).toBe("filled");
    await press(api, { key: "escape" });
    expect(browser.answers).toMatchObject([{ accept: false }]);
  });

  it("completes a tap whose release opens a dialog, and shows the next dialog after an answer", async () => {
    const api = await connect();
    browser.opens.set("mouseReleased", [{ type: "alert", message: "first" }]);
    browser.opens.set("next", [{ type: "alert", message: "second" }]);

    await gestureTapTool.execute(
      { chromium: api },
      { udid: `chromium-cdp-${browser.port}`, x: 0.5, y: 0.5, clickCount: 2 }
    );
    expect(browser.input.filter((type) => type === "mousePressed")).toHaveLength(1);
    expect(await labels(api)).toEqual(["first", "OK"]);

    await tapButton(api, "OK");
    expect(await labels(api)).toEqual(["second", "OK"]);
  });

  it("stops repeated keys at the dialog one of them opens", async () => {
    const api = await connect();
    browser.opens.set("keyDown", [{ type: "alert" }]);
    await expect(press(api, { key: "enter", repeat: 3, delayMs: 0 })).rejects.toThrow(
      "opened after 1 of 3 keys"
    );
    expect(browser.input).toEqual(["keyDown"]);
  });

  it("reports a beforeunload dialog that holds open-url, and accepting it leaves the page", async () => {
    const api = await connect();
    const device = resolveDevice(`chromium-cdp-${browser.port}`);
    browser.opens.set("Page.navigate", [{ type: "beforeunload" }]);

    const params = { udid: device.id, url: "http://next.test/" };
    await expect(openUrlChromium.handler({ chromium: api }, params, device)).rejects.toThrow(
      "The navigation waits for the answer"
    );
    await tapButton(api, "Leave");
    expect(browser.answers).toEqual([{ targetId: "A", accept: true }]);
  });

  it("ignores a beforeunload dialog that closes itself at once, as in Electron", async () => {
    const api = await connect();
    browser.openDialog("A", { type: "beforeunload" });
    browser.closeDialog("A");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(api.dialogs!.current()).toBeUndefined();
  });

  it("keeps a dialog answerable after switching to another tab and back", async () => {
    const api = await connectWith({ type: "confirm", message: "Hi" });
    const [first, second] = await api.server.tabs.list();

    await api.server.tabs.select(second!.tabId);
    await expect(api.evaluate("1")).resolves.toBeDefined();
    expect((await api.server.tabs.list())[0]!.dialog).toEqual({ type: "confirm", message: "Hi" });

    await api.server.tabs.select(first!.tabId);
    await tapButton(api, "OK");
    expect(browser.answers).toEqual([{ targetId: "A", accept: true }]);
  });

  it("does not take an element under a dialog as gone", async () => {
    const read = await describeChromium(await connectWith({ type: "alert" }));
    expect(isBlindRead(read, false, "hidden")).toBe(true);
    expect(isBlindRead(read, false, "visible")).toBe(false);
  });

  it("explains a dialog that opened before the connect, and open-url leaves it", async () => {
    browser.openDialog("A", { type: "alert" });
    await expect(connect({ answerTimeoutMs: 200 })).rejects.toThrow(
      "opened before Argent connected"
    );

    const api = await connect({ answerTimeoutMs: 200, leaveBlockedPage: true });
    expect(browser.navigations).toEqual(["about:blank"]);
    await expect(api.evaluate("1")).resolves.toBeDefined();
  });
});
