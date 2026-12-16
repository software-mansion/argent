#!/usr/bin/env node
//
// Captures the screens of the element tree explorer on "How interaction works".
//
//   node scripts/capture-element-tree.mjs <SIMULATOR_UDID>
//
// For each screen, the script launches the app on a booted iOS simulator with the
// global `argent` CLI, saves a WebP screenshot to static/img/element-tree/, and
// writes the real `describe` output, with the frame of each line, to
// src/components/ElementTreeExplorer/screens/. Needs `argent`, `cwebp`, and
// `webpinfo` on PATH.
//
// `describe` prints a tap point for most lines. The frame of such a line comes from
// a second `describe` call with `raw: true`, by role, label, and center.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCREENS = [
  { id: "settings", app: "Settings", bundleId: "com.apple.Preferences" },
  { id: "contacts", app: "Contacts", bundleId: "com.apple.MobileAddressBook" },
];

const IMAGE_WIDTH = 480;
const CENTER_TOLERANCE = 0.0015;

const docsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const imageDir = path.join(docsDir, "static/img/element-tree");
const dataDir = path.join(docsDir, "src/components/ElementTreeExplorer/screens");

const LOCATION_RE =
  /\s(?:@\((?<px>[\d.]+),(?<py>[\d.]+)\)|\((?<x>-?[\d.]+),(?<y>-?[\d.]+),(?<w>[\d.]+),(?<h>[\d.]+)\)(?: tap=\([\d.]+,[\d.]+\))?)$/;
const LABEL_RE = /^"(?<label>.*?)"(?= value=| id=| hint=| \[|$)/;

function argent(args) {
  return execFileSync("argent", ["run", ...args], { encoding: "utf8" });
}

function describe(udid, raw) {
  const args = ["describe", "--udid", udid, "--json"];
  if (raw) {
    args.push("--raw-json", "true");
  }
  return JSON.parse(argent(args));
}

function parseLine(text) {
  const location = LOCATION_RE.exec(text);
  const head = location ? text.slice(0, location.index) : text;
  const trimmed = head.trimStart();
  const role = trimmed.split(" ", 1)[0];
  const rest = trimmed.slice(role.length + 1);
  const label = LABEL_RE.exec(rest)?.groups.label;
  const groups = location?.groups ?? {};
  const frame =
    groups.w === undefined
      ? undefined
      : {
          x: Number(groups.x),
          y: Number(groups.y),
          width: Number(groups.w),
          height: Number(groups.h),
        };
  const point =
    groups.px === undefined ? undefined : { x: Number(groups.px), y: Number(groups.py) };
  return { text, role, label, frame, point };
}

function clampedCenter(frame) {
  const clamp = (n) => Math.min(1, Math.max(0, n));
  const x1 = clamp(frame.x);
  const x2 = clamp(frame.x + frame.width);
  const y1 = clamp(frame.y);
  const y2 = clamp(frame.y + frame.height);
  return { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
}

function isNear(a, b) {
  return Math.abs(a.x - b.x) <= CENTER_TOLERANCE && Math.abs(a.y - b.y) <= CENTER_TOLERANCE;
}

function frameForPoint(line, rawLines) {
  const match = rawLines.find(
    (raw) =>
      raw.frame &&
      raw.role === line.role &&
      raw.label === line.label &&
      isNear(clampedCenter(raw.frame), line.point)
  );
  return match?.frame;
}

const HEADER_RE = /^(Source:|ROOT) /;

function toLines(description) {
  return description.split("\n").filter((text) => text.trim().length > 0 && !HEADER_RE.test(text));
}

function buildLines(description, rawDescription) {
  const rawLines = toLines(rawDescription).map(parseLine);
  return toLines(description).map((text) => {
    const line = parseLine(text);
    const frame = line.frame ?? (line.point ? frameForPoint(line, rawLines) : undefined);
    return { text, role: line.role, label: line.label, frame };
  });
}

function saveScreenshot(udid, id, workDir) {
  const png = path.join(workDir, `${id}.png`);
  argent(["screenshot", "--udid", udid, "--out", png]);
  const webp = path.join(imageDir, `${id}.webp`);
  execFileSync("cwebp", [
    "-quiet",
    "-q",
    "80",
    "-resize",
    String(IMAGE_WIDTH),
    "0",
    png,
    "-o",
    webp,
  ]);
  const info = execFileSync("webpinfo", [webp], { encoding: "utf8" });
  const width = Number(/Width: (\d+)/.exec(info)[1]);
  const height = Number(/Height: (\d+)/.exec(info)[1]);
  return { width, height };
}

function captureScreen(udid, screen, workDir) {
  argent(["button", "--udid", udid, "--button", "home"]);
  argent(["launch-app", "--udid", udid, "--bundleId", screen.bundleId]);
  argent(["await-screen-idle", "--udid", udid]);
  const image = saveScreenshot(udid, screen.id, workDir);
  const plain = describe(udid, false);
  const raw = describe(udid, true);
  const data = {
    app: screen.app,
    source: plain.source,
    image: { src: `/img/element-tree/${screen.id}.webp`, ...image },
    lines: buildLines(plain.description, raw.description),
  };
  writeFileSync(path.join(dataDir, `${screen.id}.json`), `${JSON.stringify(data, null, 2)}\n`);
  const unmatched = data.lines.filter((line) => !line.frame).length;
  console.log(`${screen.id}: ${data.lines.length} lines, ${unmatched} without a frame`);
}

const udid = process.argv[2];
if (!udid) {
  console.error("usage: node scripts/capture-element-tree.mjs <SIMULATOR_UDID>");
  process.exit(1);
}

execFileSync("xcrun", [
  "simctl",
  "status_bar",
  udid,
  "override",
  "--time",
  "9:41",
  "--batteryState",
  "charged",
  "--batteryLevel",
  "100",
  "--wifiBars",
  "3",
]);

const workDir = mkdtempSync(path.join(tmpdir(), "element-tree-"));
try {
  for (const screen of SCREENS) {
    captureScreen(udid, screen, workDir);
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
