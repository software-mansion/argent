import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseControlReply,
  pressApksimButton,
  rememberLaunchedApp,
  viewDumpToUiautomatorXml,
  type ViewDump,
} from "../src/utils/apksim";
import { parseManifestLauncherActivity } from "../src/utils/apk-package";
import { parseUiAutomatorDump } from "../src/tools/describe/platforms/android/uiautomator-parser";
import { adaptFullAndroidHierarchyToDescribeResult } from "../src/tools/flows/flow-android-tree";
import type { DescribeNode } from "../src/tools/describe/contract";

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

describe("apksim with two apps running", () => {
  const droidsimRoot = process.env.DROIDSIM_ROOT;
  const servers: Server[] = [];
  let root: string;

  beforeEach(() => {
    root = mkdtempSync("/tmp/apksim-");
    process.env.DROIDSIM_ROOT = root;
  });

  afterEach(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    servers.length = 0;
    rmSync(root, { recursive: true, force: true });
    if (droidsimRoot === undefined) delete process.env.DROIDSIM_ROOT;
    else process.env.DROIDSIM_ROOT = droidsimRoot;
  });

  async function runApp(bundleId: string, received: string[]): Promise<void> {
    mkdirSync(join(root, "run", bundleId), { recursive: true });
    const server = createServer((socket) =>
      socket.on("data", (data) => {
        received.push(`${bundleId} ${data.toString().trim()}`);
        socket.end("OK 0\n");
      })
    );
    servers.push(server);
    const path = join(root, "run", bundleId, "control.sock");
    await new Promise<void>((resolve) => server.listen(path, resolve));
  }

  /** A process that exits without closing its server leaves the socket file behind. */
  function leaveStaleSocket(bundleId: string): void {
    mkdirSync(join(root, "run", bundleId), { recursive: true });
    const path = JSON.stringify(join(root, "run", bundleId, "control.sock"));
    execFileSync(process.execPath, [
      "-e",
      `require("node:net").createServer().listen(${path}, () => process.exit(0))`,
    ]);
  }

  it("drives the app launched last, even when another app started after it", async () => {
    const received: string[] = [];
    await runApp("dev.example.first", received);
    await runApp("dev.example.second", received);
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(root, "run", "dev.example.first", "control.sock"), past, past);

    rememberLaunchedApp("emulator-5570", "dev.example.first");
    await pressApksimButton("emulator-5570", "back");

    expect(received).toEqual(["dev.example.first back"]);
  });

  it("drives another running app once the app launched last has stopped", async () => {
    const received: string[] = [];
    await runApp("dev.example.first", received);
    leaveStaleSocket("dev.example.stopped");

    rememberLaunchedApp("emulator-5571", "dev.example.stopped");
    await pressApksimButton("emulator-5571", "back");

    expect(received).toEqual(["dev.example.first back"]);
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
