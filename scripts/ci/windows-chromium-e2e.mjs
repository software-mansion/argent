// End-to-end smoke for Argent's Chromium (CDP) control plane, driving the running
// tool-server over HTTP exactly as an MCP client would. Chromium control is pure
// host-side TypeScript + CDP — the Rust simulator-server is not involved — so a
// hosted Windows runner with no virtualization verifies it fully. Also runnable on
// macOS/Linux for local debugging.

import { mkdirSync, copyFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.ARGENT_E2E_URL ?? "http://127.0.0.1:3033";
const OUT = process.env.ARGENT_E2E_OUT ?? tmpdir();
mkdirSync(OUT, { recursive: true });

const PAGE_URL = new URL("./e2e-chromium-page.html", import.meta.url).href;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg, extra) {
  console.error(`\n❌ E2E FAILED: ${msg}`);
  if (extra !== undefined)
    console.error(typeof extra === "string" ? extra : JSON.stringify(extra, null, 2));
  process.exit(1);
}

async function callTool(name, body = {}) {
  const res = await fetch(`${BASE}/tools/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${name}: non-JSON response (${res.status}): ${text.slice(0, 300)}`);
  }
  if (!res.ok || json.error) {
    throw new Error(
      `${name}: HTTP ${res.status} ${json.error ? `- ${json.error}` : text.slice(0, 300)}`
    );
  }
  return json.data ?? json;
}

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/tools`);
      if (res.ok) {
        console.log(`✓ tool-server up at ${BASE} (t+${i}s)`);
        return;
      }
    } catch {
      // not up yet
    }
    await sleep(1000);
  }
  fail(`tool-server never responded at ${BASE}/tools within 60s`);
}

async function main() {
  await waitForServer();

  // list-devices discovers Chromium by probing CDP ports.
  const devices = await callTool("list-devices");
  const list = devices.devices ?? [];
  console.log(
    `list-devices → ${list.length} device(s): ${list.map((d) => `${d.platform}:${d.id ?? d.udid ?? d.serial}`).join(", ") || "(none)"}`
  );
  const chromium = list.find((d) => d.platform === "chromium");
  if (!chromium)
    fail(
      "no chromium device discovered — is Chrome running with --remote-debugging-port?",
      devices
    );
  console.log(`✓ discovered chromium device: ${chromium.id}`);
  await drive(chromium.id, "chromium");

  // boot-device finds the installed Chrome and launches it on a profile and port of its own.
  const booted = await callTool("boot-device", {
    browser: "chrome",
    electronArgs: ["--headless=new", "--disable-gpu", PAGE_URL],
  });
  if (booted?.platform !== "chromium" || booted.booted !== true || booted.id === chromium.id)
    fail("boot-device with browser did not return a new chromium device", booted);
  console.log(`✓ boot-device launched ${booted.appPath} as ${booted.id}`);
  await drive(booted.id, "booted");

  console.log(
    "\n✅ Chromium E2E passed on this host — discover, boot, screenshot, describe, and tap all work."
  );
}

/** Screenshot, describe and tap the e2e page on `udid`; `tag` names its screenshots. */
async function drive(udid, tag) {
  // Screenshot must return real pixels.
  const shot = await callTool("screenshot", { udid });
  const hostPath = shot?.image?.hostPath;
  if (!hostPath || !existsSync(hostPath)) fail("screenshot returned no readable hostPath", shot);
  const size = statSync(hostPath).size;
  console.log(`✓ screenshot: ${hostPath} (${size} bytes)`);
  if (size < 1000) fail(`screenshot suspiciously small (${size} bytes) — likely a blank frame`);
  copyFileSync(hostPath, join(OUT, `${tag}-before.png`));

  // describe surfaces the DOM.
  const before = await callTool("describe", { udid });
  const beforeText =
    typeof before === "string" ? before : (before.description ?? JSON.stringify(before));
  if (!/ArgentTapTarget/i.test(beforeText)) {
    fail(
      "describe did not surface the page's tap target (ArgentTapTarget)",
      beforeText.slice(0, 800)
    );
  }
  console.log("✓ describe surfaced the DOM (found ArgentTapTarget)");

  // A row clipped by its overflow ancestor is hidden; its painted sibling, and a
  // row in a mirrored overflow box, are visible at frames the click really hits.
  for (const [text, condition] of [
    ["ArgentClippedRow", "hidden"],
    ["ArgentRotatedClippedRow", "exists"],
    ["ArgentRotatedClippedRow", "hidden"],
    ["ArgentVisibleRow", "visible"],
    ["ArgentMirroredRow", "visible"],
  ]) {
    const wait = await callTool("await-ui-element", {
      udid,
      condition,
      selector: { text },
      timeoutMs: 3000,
    });
    if (wait?.success !== true) fail(`await-ui-element ${condition} ${text} did not succeed`, wait);
    console.log(`✓ ${text} is ${condition}`);
  }
  for (const [row, clicked] of [
    ["ArgentVisibleRow", "ArgentRowClicked"],
    ["ArgentMirroredRow", "ArgentMirrorClicked"],
  ]) {
    const rowLine = beforeText.split("\n").find((line) => line.includes(row));
    const tapMatch = rowLine?.match(/@\(([\d.]+),([\d.]+)\)\s*$/);
    const frameMatch = rowLine?.match(/\(([\d.]+),([\d.]+),([\d.]+),([\d.]+)\)\s*$/);
    const tapPoint = tapMatch
      ? [Number(tapMatch[1]), Number(tapMatch[2])]
      : frameMatch
        ? [
            Number(frameMatch[1]) + Number(frameMatch[3]) / 2,
            Number(frameMatch[2]) + Number(frameMatch[4]) / 2,
          ]
        : null;
    if (!tapPoint) fail(`describe printed no tap point or frame for ${row}`, rowLine);
    const [tx, ty] = tapPoint;
    await callTool("gesture-tap", { udid, x: tx, y: ty });
    const rowTapped = await callTool("await-ui-element", {
      udid,
      condition: "exists",
      selector: { text: clicked },
      timeoutMs: 5000,
    });
    if (rowTapped?.success !== true) fail(`tap at ${row}'s tap point missed it`, rowTapped);
    console.log(`✓ tap at ${row}'s tap point clicked it`);
  }

  // gesture-tap dispatches a real click.
  const tap = await callTool("gesture-tap", { udid, x: 0.5, y: 0.5 });
  if (!(tap?.tapped === true)) fail("gesture-tap did not report tapped:true", tap);
  console.log("✓ gesture-tap reported tapped:true");

  // e2e-chromium-page.html's click handler rewrites the button to TAPPED-OK.
  let observed = false;
  for (let i = 0; i < 10; i++) {
    const after = await callTool("describe", { udid });
    const afterText =
      typeof after === "string" ? after : (after.description ?? JSON.stringify(after));
    if (/TAPPED-OK/i.test(afterText)) {
      observed = true;
      break;
    }
    await sleep(500);
  }
  const finalShot = await callTool("screenshot", { udid });
  if (finalShot?.image?.hostPath && existsSync(finalShot.image.hostPath)) {
    copyFileSync(finalShot.image.hostPath, join(OUT, `${tag}-after.png`));
  }
  if (!observed) fail("tap did not mutate the DOM (TAPPED-OK never appeared in describe)");
  console.log(`✓ tap mutated the DOM of ${udid} (TAPPED-OK observed)`);
}

main().catch((err) => fail(err.message ?? String(err), err.stack));
