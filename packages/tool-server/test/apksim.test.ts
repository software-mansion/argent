import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  apksimDevtoolsInstance,
  apksimSimulatorServerInstance,
  parseControlReply,
  pressApksimButton,
  pressKeyOnApksim,
  rememberLaunchedApp,
  typeOnApksim,
  viewDumpToUiautomatorXml,
  type ViewDump,
} from "../src/utils/apksim";
import { parseManifestLauncherActivity } from "../src/utils/apk-package";
import { parseUiAutomatorDump } from "../src/tools/describe/platforms/android/uiautomator-parser";
import { adaptFullAndroidHierarchyToDescribeResult } from "../src/tools/flows/flow-android-tree";
import type { DescribeNode } from "../src/tools/describe/contract";
import type { DeviceInfo } from "@argent/registry";

function flatten(node: DescribeNode): DescribeNode[] {
  return [node, ...node.children.flatMap(flatten)];
}

const composeScreen: ViewDump = {
  display: { width: 1080, height: 2400, rotation: 0 },
  windows: [
    {
      title: "dev.example/dev.example.MainActivity",
      type: 1,
      root: {
        class: "com.android.internal.policy.DecorView",
        bounds: [0, 0, 1080, 2400],
        children: [
          {
            class: "androidx.compose.ui.platform.AndroidComposeView",
            bounds: [0, 0, 1080, 2400],
            children: [
              {
                virtual: true,
                class: "android.widget.TextView",
                text: "Shapes",
                bounds: [63, 32, 451, 171],
              },
              {
                virtual: true,
                class: "android.view.View",
                id: "open_sheet",
                desc: "Pick a color",
                clickable: true,
                bounds: [63, 1813, 1017, 1981],
              },
              {
                virtual: true,
                class: "android.widget.Switch",
                text: "Dark mode",
                checked: true,
                clickable: true,
                bounds: [63, 2000, 1017, 2100],
              },
              {
                class: "android.widget.ScrollView",
                bounds: [0, 2100, 1080, 2400],
                children: [
                  {
                    class: "android.widget.TextView",
                    text: "Scrolled row",
                    bounds: [63, 2150, 1017, 2250],
                  },
                ],
              },
              {
                class: "android.widget.TextView",
                resourceId: "#0x1f",
                text: "Generated id",
                bounds: [63, 2150, 1017, 2250],
              },
              {
                virtual: true,
                class: "android.widget.TextView",
                text: "Offscreen",
                shown: false,
                bounds: [0, 0, 10, 10],
              },
            ],
          },
        ],
      },
    },
  ],
};

describe("apksim view dump", () => {
  it("gives describe the Compose labels and test tags, without the view scaffolding", () => {
    const tree = parseUiAutomatorDump(viewDumpToUiautomatorXml(composeScreen), 1080, 2400);
    const nodes = flatten(tree);
    expect(nodes.find((n) => n.label === "Shapes")?.role).toBe("StaticText");
    expect(nodes.find((n) => n.label === "Pick a color")?.identifier).toBe("open_sheet");
    expect(nodes.some((n) => n.label === "Offscreen")).toBe(false);
    expect(nodes.find((n) => n.label === "Dark mode")).toMatchObject({ checked: true });
    expect(nodes.find((n) => n.label === "Generated id")?.identifier).toBeFalsy();
    expect(nodes.some((n) => /DecorView|ComposeView/.test(n.role))).toBe(false);
    expect(nodes.find((n) => n.children.some((c) => c.label === "Scrolled row"))?.role).toBe(
      "ScrollView"
    );
  });
});

describe("apksim dialog window", () => {
  it("reads a dialog over the activity as part of the app, not as the keyboard", () => {
    const sheet: ViewDump = {
      display: composeScreen.display,
      windows: [
        composeScreen.windows[0]!,
        {
          title: "",
          type: 2,
          root: {
            class: "android.view.View",
            desc: "Lime swatch",
            clickable: true,
            bounds: [400, 1600, 680, 1800],
          },
        },
      ],
    };
    const tree = adaptFullAndroidHierarchyToDescribeResult(
      viewDumpToUiautomatorXml(sheet),
      1080,
      2400
    );
    const swatch = flatten(tree).find((n) => n.label === "Lime swatch");
    expect(swatch).toBeDefined();
    expect(swatch?.keyboard).toBeFalsy();
  });
});

/** Apps under a scratch DROIDSIM_ROOT, each answering its control socket with `answer`. */
function useFakeApksim() {
  const droidsimRoot = process.env.DROIDSIM_ROOT;
  const servers: Server[] = [];
  const fake = { root: "" };

  beforeEach(() => {
    fake.root = mkdtempSync("/tmp/apksim-");
    process.env.DROIDSIM_ROOT = fake.root;
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    servers.length = 0;
    rmSync(fake.root, { recursive: true, force: true });
    if (droidsimRoot === undefined) delete process.env.DROIDSIM_ROOT;
    else process.env.DROIDSIM_ROOT = droidsimRoot;
  });

  async function runApp(bundleId: string, answer: (command: string) => string): Promise<void> {
    mkdirSync(join(fake.root, "run", bundleId), { recursive: true });
    const server = createServer((socket) =>
      socket.on("data", (data) => socket.end(answer(data.toString().trim())))
    );
    servers.push(server);
    const path = join(fake.root, "run", bundleId, "control.sock");
    await new Promise<void>((resolve) => server.listen(path, resolve));
  }

  return { fake, runApp };
}

function ok(body = ""): string {
  return `OK ${Buffer.byteLength(body)}\n${body}`;
}

describe("apksim with two apps running", () => {
  const { fake, runApp } = useFakeApksim();

  async function recordApp(bundleId: string, received: string[]): Promise<void> {
    await runApp(bundleId, (command) => {
      received.push(`${bundleId} ${command}`);
      return ok();
    });
  }

  /** A process that exits without closing its server leaves the socket file behind. */
  function leaveStaleSocket(bundleId: string): void {
    mkdirSync(join(fake.root, "run", bundleId), { recursive: true });
    const path = JSON.stringify(join(fake.root, "run", bundleId, "control.sock"));
    execFileSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${path}, () => process.exit(0))`,
    ]);
  }

  it("drives the app launched last, even when another app started after it", async () => {
    const received: string[] = [];
    await recordApp("dev.example.first", received);
    await recordApp("dev.example.second", received);
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(fake.root, "run", "dev.example.first", "control.sock"), past, past);

    rememberLaunchedApp("emulator-5570", "dev.example.first");
    await pressApksimButton("emulator-5570", "back");

    expect(received).toEqual(["dev.example.first back"]);
  });

  it("drives another running app once the app launched last has stopped", async () => {
    const received: string[] = [];
    await recordApp("dev.example.first", received);
    leaveStaleSocket("dev.example.stopped");

    rememberLaunchedApp("emulator-5571", "dev.example.stopped");
    await pressApksimButton("emulator-5571", "back");

    expect(received).toEqual(["dev.example.first back"]);
  });
});

describe("apksim text input", () => {
  const { runApp } = useFakeApksim();

  /**
   * One focused field, unless `focused` is false, with `selected` characters at
   * its end selected. Text and compositions replace the selection or the last
   * composition. Like a Compose field, it shows an edit in the view tree one
   * read late; with `masked`, as bullets.
   */
  async function runFieldApp(opts: {
    text: string;
    selected?: number;
    focused?: boolean;
    masked?: boolean;
  }) {
    const field = { text: opts.text, shown: opts.text, commands: [] as string[] };
    let replaceable = opts.selected ?? 0;
    const replaceTail = (text: string, composing: boolean) => {
      field.text = field.text.slice(0, field.text.length - replaceable) + text;
      replaceable = composing ? text.length : 0;
    };
    const argument = (command: string) =>
      JSON.parse(command.split(" ").slice(2).join(" ")) as string;
    await runApp("dev.example.form", (command) => {
      field.commands.push(command);
      if (command.startsWith("input delete ")) {
        field.text = replaceable ? field.text.slice(-replaceable) : "";
      }
      if (command === 'input text ""') return "ERR input text: empty text\n";
      if (command.startsWith("input text ")) replaceTail(argument(command), false);
      if (command.startsWith("input compose ")) replaceTail(argument(command), true);
      for (const key of command.startsWith("input key ") ? command.split(" ").slice(2) : []) {
        if (key === "67") field.text = field.text.slice(0, -1);
      }
      if (command !== "dump-views") return ok();
      const text = opts.masked ? "\u2022".repeat(field.shown.length) : field.shown;
      field.shown = field.text;
      const root = { class: "android.widget.EditText", focused: opts.focused ?? true, text };
      return ok(
        JSON.stringify({ display: { width: 1080, height: 2400, rotation: 0 }, windows: [{ root }] })
      );
    });
    return field;
  }

  it("types the text exactly, with its spaces, quotes and backslashes", async () => {
    const field = await runFieldApp({ text: "" });
    const text = '  say "hi" \\ 100%s  ';
    await typeOnApksim("emulator-5580", text);
    expect(field.text).toBe(text);
  });

  it("leaves the text out of the error when apksim refuses it, since it can be a secret", async () => {
    await runApp("dev.example.form", () => "ERR no window\n");
    const err = await typeOnApksim("emulator-5581", "hunter2").catch((e: Error) => e);
    expect(String(err)).toContain("input text");
    expect(String(err)).not.toContain("hunter2");
  });

  it("replaces the focused field's text and verifies it once the field shows the edit", async () => {
    const field = await runFieldApp({ text: "old" });
    const result = await apksimDevtoolsInstance("emulator-5582").api.setText("new");
    expect(result).toEqual({ focused: true, verified: true });
    expect(field.text).toBe("new");
  });

  it("presses a key as many times as asked", async () => {
    const field = await runFieldApp({ text: "abcd" });
    await pressKeyOnApksim("emulator-5585", 67, 3);
    expect(field.text).toBe("a");
  });

  it("pastes by entering the text, since apksim has no clipboard to fill", async () => {
    const field = await runFieldApp({ text: "code: " });
    const device = { id: "emulator-5586", platform: "android" } as DeviceInfo;
    await apksimSimulatorServerInstance(device).api.transport!.paste("1234");
    expect(field.text).toBe("code: 1234");
  });

  it("clears a field whose text is selected", async () => {
    const field = await runFieldApp({ text: "hello world", selected: 5 });
    const result = await apksimDevtoolsInstance("emulator-5587").api.setText("");
    expect(result).toEqual({ focused: true, verified: true });
    expect(field.text).toBe("");
  });

  it("verifies a password field that reads back as bullets", async () => {
    await runFieldApp({ text: "", masked: true });
    const result = await apksimDevtoolsInstance("emulator-5583").api.setText("hunter2");
    expect(result.verified).toBe(true);
  });

  it("types nothing when no field has focus", async () => {
    const field = await runFieldApp({ text: "old", focused: false });
    const result = await apksimDevtoolsInstance("emulator-5584").api.setText("new");
    expect(result).toEqual({ focused: false, verified: false });
    expect(field.commands.filter((command) => command.startsWith("input"))).toEqual([]);
  });
});

describe("apksim control reply", () => {
  it("waits for the whole body of a reply that arrives in pieces", () => {
    const body = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x0a]);
    const reply = Buffer.concat([Buffer.from(`OK ${body.length}\n`), body]);
    expect(parseControlReply(reply.subarray(0, 7))).toBeNull();
    expect(parseControlReply(reply)).toEqual({ ok: true, body });
    expect(parseControlReply(Buffer.from("ERR unknown command 'x'\n"))).toEqual({
      ok: false,
      error: "unknown command 'x'",
    });
  });
});

type Element = ["start", string, Record<string, string>] | ["end", string];

/** Binary AndroidManifest.xml with the given elements and a UTF-16 string pool. */
function axml(elements: Element[]): Buffer {
  const strings: string[] = [];
  const index = (s: string) => (
    strings.includes(s) ? strings : strings.push(s),
    strings.indexOf(s)
  );
  const chunks = elements.map((element) => {
    if (element[0] === "end") {
      const end = Buffer.alloc(24);
      end.writeUInt16LE(0x0103, 0);
      end.writeUInt16LE(16, 2);
      end.writeUInt32LE(24, 4);
      end.writeUInt32LE(0xffffffff, 16);
      end.writeUInt32LE(index(element[1]), 20);
      return end;
    }
    const attrs = Object.entries(element[2]);
    const start = Buffer.alloc(36 + 20 * attrs.length);
    start.writeUInt16LE(0x0102, 0);
    start.writeUInt16LE(16, 2);
    start.writeUInt32LE(start.length, 4);
    start.writeUInt32LE(0xffffffff, 16);
    start.writeUInt32LE(index(element[1]), 20);
    start.writeUInt16LE(20, 24);
    start.writeUInt16LE(20, 26);
    start.writeUInt16LE(attrs.length, 28);
    attrs.forEach(([name, value], i) => {
      const at = 36 + 20 * i;
      start.writeUInt32LE(0xffffffff, at);
      start.writeUInt32LE(index(name), at + 4);
      start.writeUInt32LE(index(value), at + 8);
      start.writeUInt16LE(8, at + 12);
      start.writeUInt8(0x03, at + 15);
      start.writeUInt32LE(index(value), at + 16);
    });
    return start;
  });

  const encoded = strings.map((s) => {
    const head = Buffer.alloc(2);
    head.writeUInt16LE(s.length);
    return Buffer.concat([head, Buffer.from(s, "utf16le"), Buffer.alloc(2)]);
  });
  const offsets = Buffer.alloc(strings.length * 4);
  let offset = 0;
  encoded.forEach((e, i) => {
    offsets.writeUInt32LE(offset, i * 4);
    offset += e.length;
  });
  const data = Buffer.concat(encoded);
  const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
  const poolHeader = Buffer.alloc(28);
  poolHeader.writeUInt16LE(0x0001, 0);
  poolHeader.writeUInt16LE(28, 2);
  poolHeader.writeUInt32LE(28 + offsets.length + padded.length, 4);
  poolHeader.writeUInt32LE(strings.length, 8);
  poolHeader.writeUInt32LE(28 + offsets.length, 20);
  const pool = Buffer.concat([poolHeader, offsets, padded]);

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.writeUInt16LE(0x0003, 0);
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(8 + pool.length + body.length, 4);
  return Buffer.concat([header, pool, body]);
}

const intentFilter = (action: string, category?: string): Element[] => [
  ["start", "intent-filter", {}],
  ["start", "action", { name: action }],
  ["end", "action"],
  ...(category
    ? ([
        ["start", "category", { name: category }],
        ["end", "category"],
      ] as Element[])
    : []),
  ["end", "intent-filter"],
];

describe("parseManifestLauncherActivity", () => {
  it("picks the activity with MAIN and LAUNCHER in one filter, not the first activity", () => {
    const manifest = axml([
      ["start", "manifest", { package: "dev.example" }],
      ["start", "application", {}],
      ["start", "activity", { name: ".SettingsActivity" }],
      ...intentFilter("android.intent.action.MAIN"),
      ...intentFilter("android.intent.action.VIEW", "android.intent.category.LAUNCHER"),
      ["end", "activity"],
      ["start", "activity", { name: "dev.example.MainActivity" }],
      ...intentFilter("android.intent.action.MAIN", "android.intent.category.LAUNCHER"),
      ["end", "activity"],
      ["end", "application"],
      ["end", "manifest"],
    ]);
    expect(parseManifestLauncherActivity(manifest)).toBe("dev.example.MainActivity");
  });
});
