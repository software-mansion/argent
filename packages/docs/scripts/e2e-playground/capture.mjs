#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(HERE, "../../src/components/E2EPlayground/capture");
const FLOW_NAME = "team-favorite";
const SIM_NAME = "argent-docs-e2e-playground";
const DEVICE_TYPE = "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro";
const RUNTIME = process.env.E2E_PLAYGROUND_RUNTIME ?? "com.apple.CoreSimulator.SimRuntime.iOS-26-4";
const SCREEN_WIDTH_PX = 590;
const STATUS_BAR = [
  "--time",
  "9:41",
  "--batteryState",
  "charged",
  "--batteryLevel",
  "100",
  "--wifiBars",
  "3",
];
const BOOT_SETTLE_SECONDS = 75;
const ACTION_KINDS = new Set(["tap", "type", "long-press", "swipe", "scroll-to"]);

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
}

function simctl(...args) {
  return run("xcrun", ["simctl", ...args]);
}

function assertNoOtherDocsSimulator() {
  const booted = simctl("list", "devices", "booted");
  const other = booted.split("\n").find((line) => line.includes("argent-docs-"));
  if (other) {
    throw new Error(`Another docs simulator is booted, wait for it to shut down: ${other.trim()}`);
  }
}

function buildApp(workDir) {
  const app = path.join(workDir, "Team.app");
  fs.mkdirSync(app, { recursive: true });
  run("xcrun", [
    "--sdk",
    "iphonesimulator",
    "swiftc",
    "-target",
    "arm64-apple-ios17.0-simulator",
    "-O",
    path.join(HERE, "TeamApp.swift"),
    "-o",
    path.join(app, "Team"),
  ]);
  fs.copyFileSync(path.join(HERE, "Info.plist"), path.join(app, "Info.plist"));
  run("codesign", ["--sign", "-", "--force", app]);
  return app;
}

function writeEnglishPreferences(write) {
  write("AppleKeyboards", "-array", "en_US@sw=QWERTY;hw=Automatic", "emoji@sw=Emoji");
  write("AppleLanguages", "-array", "en-US");
  write("AppleLocale", "en_US");
}

function createSimulator() {
  const udid = simctl("create", SIM_NAME, DEVICE_TYPE, RUNTIME).trim();
  const globalPreferences = path.join(
    os.homedir(),
    "Library/Developer/CoreSimulator/Devices",
    udid,
    "data/Library/Preferences/.GlobalPreferences.plist"
  );
  writeEnglishPreferences((...args) => run("defaults", ["write", globalPreferences, ...args]));
  simctl("boot", udid);
  simctl("bootstatus", udid, "-b");
  return udid;
}

function useEnglishKeyboard(udid) {
  writeEnglishPreferences((...args) => simctl("spawn", udid, "defaults", "write", "-g", ...args));
  spawnSync("xcrun", [
    "simctl",
    "spawn",
    udid,
    "launchctl",
    "kill",
    "TERM",
    "system/com.apple.TextInput.kbd",
  ]);
}

function waitForBootBanners() {
  spawnSync("sleep", [String(BOOT_SETTLE_SECONDS)]);
}

function deleteSimulator(udid) {
  spawnSync("xcrun", ["simctl", "shutdown", udid]);
  simctl("delete", udid);
}

function instrumentFlow(yaml) {
  const lines = yaml.trimEnd().split("\n");
  const out = [];
  let step = 0;
  for (const line of lines) {
    out.push(line);
    if (!line.startsWith("  - ")) continue;
    step += 1;
    out.push("  - await: { idle: true }", "  - tool: describe", "    args: { raw: true }");
    out.push(`  - script: { path: capture-screen.mjs, env: { CAPTURE_STEP: "${step}" } }`);
  }
  return `${out.join("\n")}\n`;
}

const CAPTURE_SCREEN_SCRIPT = `import { execFileSync } from "node:child_process";
import fs from "node:fs";
fs.mkdirSync("screens", { recursive: true });
execFileSync("xcrun", ["simctl", "io", process.env.ARGENT_DEVICE_ID, "screenshot",
  \`screens/step-\${process.env.CAPTURE_STEP}.png\`]);
`;

function writeProject(projectDir, yaml) {
  const e2eDir = path.join(projectDir, ".argent", "e2e");
  fs.mkdirSync(e2eDir, { recursive: true });
  fs.writeFileSync(path.join(e2eDir, `${FLOW_NAME}.yaml`), instrumentFlow(yaml));
  fs.writeFileSync(path.join(e2eDir, "capture-screen.mjs"), CAPTURE_SCREEN_SCRIPT);
}

function runFlow(projectDir, udid, extraArgs) {
  const args = ["e2e", "run", FLOW_NAME, "--device", udid, "--platform", "ios", ...extraArgs];
  console.log(`$ argent ${args.join(" ")}`);
  return run("argent", args, { cwd: projectDir });
}

const LINE_PATTERN =
  /^\s*(\S+)(?: "((?:[^"\\]|\\.)*)")?(?: value="((?:[^"\\]|\\.)*)")?(?: id="((?:[^"\\]|\\.)*)")?(?: hint="(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])? \((-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\)/;

function unescape(text) {
  return text?.replace(/\\(.)/g, (_, char) => ({ n: "\n", r: "\r", t: "\t" })[char] ?? char);
}

function round(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

function parseDescribe(description) {
  const elements = [];
  for (const line of description.split("\n")) {
    const match = LINE_PATTERN.exec(line);
    if (!match) continue;
    const [, role, label, value, id, x, y, width, height] = match;
    elements.push({
      role,
      ...(label ? { label: unescape(label) } : {}),
      ...(value ? { value: unescape(value) } : {}),
      ...(id ? { id: unescape(id) } : {}),
      frame: [round(x), round(y), round(width), round(height)],
    });
  }
  return elements;
}

function saveScreen(projectDir, step) {
  const source = path.join(projectDir, "screens", `step-${step}.png`);
  const target = path.join(OUT_DIR, `step-${step}.jpg`);
  run("sips", [
    "--resampleWidth",
    String(SCREEN_WIDTH_PX),
    "--setProperty",
    "format",
    "jpeg",
    "--setProperty",
    "formatOptions",
    "78",
    source,
    "--out",
    target,
  ]);
  return path.basename(target);
}

function screenSize(projectDir) {
  const info = run("sips", [
    "-g",
    "pixelWidth",
    "-g",
    "pixelHeight",
    path.join(projectDir, "screens", "step-1.png"),
  ]);
  const width = Number(/pixelWidth: (\d+)/.exec(info)[1]);
  const height = Number(/pixelHeight: (\d+)/.exec(info)[1]);
  return { width, height };
}

const CAPTURE_STEPS_PER_STEP = 4;

function collectSteps(report, yaml, projectDir) {
  const lines = yaml.split("\n").filter((line) => line.startsWith("  - "));
  if (report.steps.length !== lines.length * CAPTURE_STEPS_PER_STEP) {
    throw new Error(
      `Expected ${lines.length * CAPTURE_STEPS_PER_STEP} report steps, got ${report.steps.length}`
    );
  }
  const flowSteps = lines.map((_, index) => report.steps[index * CAPTURE_STEPS_PER_STEP]);
  const captures = lines.map((_, index) =>
    parseDescribe(report.steps[index * CAPTURE_STEPS_PER_STEP + 2].result?.description ?? "")
  );
  return flowSteps.map((step, index) => {
    const screenIndex = ACTION_KINDS.has(step.kind) && index > 0 ? index - 1 : index;
    return {
      line: lines[index].slice(2),
      kind: step.kind,
      status: step.status,
      ...(step.target ? { target: step.target } : {}),
      ...(step.reason ? { reason: step.reason } : {}),
      ...(step.warning ? { warning: step.warning } : {}),
      durationMs: step.durationMs,
      screen: saveScreen(projectDir, screenIndex + 1),
      screenWhen: screenIndex === index ? "after" : "before",
      elements: captures[screenIndex],
    };
  });
}

function main() {
  assertNoOtherDocsSimulator();
  const yaml = fs.readFileSync(path.join(HERE, `${FLOW_NAME}.yaml`), "utf8");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "argent-e2e-playground-"));
  const projectDir = path.join(workDir, "project");
  writeProject(projectDir, yaml);
  const app = buildApp(workDir);
  const udid = createSimulator();
  try {
    simctl("install", udid, app);
    waitForBootBanners();
    useEnglishKeyboard(udid);
    simctl("status_bar", udid, "override", ...STATUS_BAR);
    runFlow(projectDir, udid, ["--update-baselines"]);
    fs.rmSync(path.join(projectDir, "screens"), { recursive: true, force: true });
    const report = JSON.parse(runFlow(projectDir, udid, ["--json"]));
    fs.rmSync(OUT_DIR, { recursive: true, force: true });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const capture = {
      e2eTest: report.e2eTest,
      ok: report.ok,
      durationMs: report.durationMs,
      argent: run("argent", ["--version"]).trim(),
      device: "iPhone 17 Pro",
      runtime: RUNTIME.replace(/^.*SimRuntime\./, "").replace(/-(\d+)-(\d+)$/, " $1.$2"),
      screenSize: screenSize(projectDir),
      yaml,
      steps: collectSteps(report, yaml, projectDir),
    };
    fs.writeFileSync(path.join(OUT_DIR, "capture.json"), `${JSON.stringify(capture, null, 2)}\n`);
    console.log(`Wrote ${capture.steps.length} steps to ${OUT_DIR}`);
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch (error) {
    console.error(`Capture failed. The flow and screenshots are in ${projectDir}`);
    throw error;
  } finally {
    deleteSimulator(udid);
  }
}

main();
