#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");

function argentHomeDir() {
  const override = process.env.ARGENT_HOME_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".argent");
}

const LOG_FILE = process.env.ARGENT_MCP_LOG ?? path.join(argentHomeDir(), "mcp-calls.log");

fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true, mode: 0o700 });
if (!fs.existsSync(LOG_FILE)) {
  fs.writeFileSync(LOG_FILE, "", { mode: 0o600 });
}

const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const RESET = "\x1b[0m";

function formatTime(ts) {
  const d = new Date(ts);
  return d.toTimeString().slice(0, 8);
}

function pad(str, len) {
  return String(str).padEnd(len);
}

function formatEntry(entry) {
  const time = formatTime(entry.ts);
  if (entry.event === "list_tools") {
    return `${DIM}${time}${RESET} ${YELLOW}·${RESET}  list_tools                 ${entry.count} tools`;
  }
  if (entry.event === "tool_called") {
    const args = entry.args ? JSON.stringify(entry.args) : "";
    return `${DIM}${time}${RESET} ${CYAN}→${RESET}  tool_called   ${pad(entry.name, 12)} ${DIM}${args}${RESET}`;
  }
  if (entry.event === "tool_result") {
    let status;
    if (entry.isError) {
      status = `${RED}✗${RESET}  ${DIM}${entry.error ?? ""}${RESET}`;
    } else {
      let resultStr = "";
      if (entry.result !== undefined) {
        const raw = typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result);
        resultStr = "  " + DIM + (raw.length > 120 ? raw.slice(0, 117) + "…" : raw) + RESET;
      }
      status = `${GREEN}✓${RESET}${resultStr}`;
    }
    return `${DIM}${time}${RESET} ${entry.isError ? RED : GREEN}←${RESET}  tool_result   ${pad(entry.name, 12)} ${entry.durationMs}ms ${status}`;
  }
  return `${DIM}${time}${RESET} ${JSON.stringify(entry)}`;
}

// Skip everything already written; tail only new lines
let fd = fs.openSync(LOG_FILE, "r");
let { ino, size: filePos } = fs.fstatSync(fd);

console.log(`Waiting for calls at ${LOG_FILE} ...\n`);

let buffer = "";

// Prints what was appended to the open file since the last read.
function drain() {
  const size = fs.fstatSync(fd).size;
  if (size < filePos) {
    // Truncated
    filePos = 0;
    buffer = "";
  }
  if (size === filePos) return;

  const len = size - filePos;
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, filePos);
  filePos = size;

  buffer += buf.toString("utf8");
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? ""; // keep incomplete last line

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      console.log(formatEntry(entry));
    } catch {
      console.log(trimmed);
    }
  }
}

function readNewLines() {
  drain();
  // The MCP server rotates the log to `<log>.1` at 10 MiB. After that the path
  // names a new file: having finished the old one, follow the new one from 0.
  let stat;
  try {
    stat = fs.statSync(LOG_FILE);
  } catch {
    return;
  }
  if (stat.ino === ino) return;
  fs.closeSync(fd);
  fd = fs.openSync(LOG_FILE, "r");
  ino = fs.fstatSync(fd).ino;
  filePos = 0;
  buffer = "";
  drain();
}

// Watch the directory, not the file: a file watch stays on the rotated file.
const LOG_NAME = path.basename(LOG_FILE);
fs.watch(path.dirname(LOG_FILE), (_event, name) => {
  if (!name || name === LOG_NAME) readNewLines();
});
