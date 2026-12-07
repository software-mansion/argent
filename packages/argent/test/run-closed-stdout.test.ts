import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../src");
const WORKSPACE = path.resolve(import.meta.dirname, "../../..");
const RUN_SRC = path.join(WORKSPACE, "packages/argent-cli/src/run.ts");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TELEMETRY_STUB = `
import * as fs from "node:fs";
const record = (line) => fs.appendFileSync(process.env.TELEMETRY_EVENTS_FILE, line + "\\n");
export function init() {}
export function getConsentState() {
  return { enabled: true };
}
export function track(event, props) {
  record(event + " " + props.failure_stage);
}
export async function shutdown() {
  await new Promise((resolve) => setTimeout(resolve, 300));
  record("flushed");
}
`;

const workspaceSources: esbuild.Plugin = {
  name: "workspace-sources",
  setup(build) {
    build.onResolve({ filter: /^@argent\/telemetry$/ }, () => ({ path: telemetryStub }));
    build.onResolve({ filter: /^@argent\/[^/]+$/ }, (args) => ({
      path: path.join(
        fs.realpathSync(path.join(WORKSPACE, "node_modules", args.path)),
        "src/index.ts"
      ),
    }));
  },
};

const GESTURE_TAP = {
  name: "gesture-tap",
  description: "",
  inputSchema: {
    type: "object",
    properties: { udid: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
  },
};

let tmp = "";
let cliEntry = "";
let telemetryStub = "";

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-run-closed-stdout-")));
  cliEntry = path.join(tmp, "cli.mjs");
  telemetryStub = path.join(tmp, "telemetry-stub.mjs");
  fs.writeFileSync(telemetryStub, TELEMETRY_STUB);
  await esbuild.build({
    stdin: {
      contents: [
        `import { installFatalHandlers } from ${JSON.stringify(path.join(SRC, "fatal-handlers.ts"))};`,
        `import { run } from ${JSON.stringify(RUN_SRC)};`,
        `installFatalHandlers({ isMcpServer: false });`,
        `await run(process.argv.slice(2), { paths: {} });`,
      ].join("\n"),
      resolveDir: SRC,
      loader: "ts",
    },
    outfile: cliEntry,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    mainFields: ["module", "main"],
    plugins: [workspaceSources],
    external: ["node:*"],
    banner: {
      js: [
        "import { createRequire as __createRequire } from 'node:module';",
        "const require = __createRequire(import.meta.url);",
        "const __filename = import.meta.filename;",
        "const __dirname = import.meta.dirname;",
      ].join(" "),
    },
    logLevel: "silent",
  });
}, 60_000);

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function startToolServer(
  tapResult: Record<string, unknown>,
  readerClosed: Promise<void>
): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    req.resume();
    req.on("end", async () => {
      if (req.method === "GET" && req.url === "/tools") return reply(200, { tools: [GESTURE_TAP] });
      if (req.url === "/tools/gesture-tap") return reply(200, tapResult);
      if (req.url === "/tools/await-screen-idle") {
        await readerClosed;
        return reply(200, { data: { settled: true } });
      }
      if (req.url === "/tools/screenshot") {
        const { port } = server.address() as AddressInfo;
        return reply(200, {
          data: { url: `http://127.0.0.1:${port}/shot.png`, path: "/srv/shot.png" },
        });
      }
      if (req.url === "/shot.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        return res.end(PNG);
      }
      if (req.url === "/tools/describe") {
        return reply(200, { data: { description: "text Welcome (0.1,0.2,0.3,0.1)" } });
      }
      reply(500, { error: "not available" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

interface RunResult {
  exitCode: number | null;
  stderr: string;
  fatalLogged: boolean;
  events: string[];
}

async function tapIntoEarlyClosingReader(
  tapResult: Record<string, unknown>,
  extraArgs: string[] = [],
  closeAt: "first-line" | "start" = "first-line"
): Promise<RunResult> {
  let closeReader = () => {};
  const readerClosed = new Promise<void>((resolve) => (closeReader = resolve));
  const server = await startToolServer(tapResult, readerClosed);
  const { port } = server.address() as AddressInfo;
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  const eventsFile = path.join(home, "telemetry-events.log");
  try {
    const { exitCode, stderr } = await new Promise<Pick<RunResult, "exitCode" | "stderr">>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [cliEntry, "gesture-tap", "--udid", "SIM-1", "--x", "0.5", "--y", "0.5", ...extraArgs],
          {
            cwd: home,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              HOME: home,
              ARGENT_HOME_DIR: path.join(home, ".argent"),
              ARGENT_TOOLS_URL: `http://127.0.0.1:${port}`,
              ARGENT_UDID: "",
              ARGENT_AUTO_SCREENSHOT_DELAY_MS: "",
              TELEMETRY_EVENTS_FILE: eventsFile,
            },
          }
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
        const close = () => {
          child.stdout.destroy();
          closeReader();
        };
        if (closeAt === "start") close();
        else child.stdout.once("data", close);
        child.on("error", reject);
        child.on("exit", (code) => resolve({ exitCode: code, stderr }));
      }
    );
    return {
      exitCode,
      stderr,
      fatalLogged: fs.existsSync(path.join(home, ".argent", "mcp-fatal.log")),
      events: fs.existsSync(eventsFile)
        ? fs.readFileSync(eventsFile, "utf8").trim().split("\n")
        : [],
    };
  } finally {
    server.close();
  }
}

describe("argent run into a reader that closes early", () => {
  it("exits 0 without an error once the result was read", async () => {
    const result = await tapIntoEarlyClosingReader({ data: { tapped: true } });

    expect(result).toEqual({ exitCode: 0, stderr: "", fatalLogged: false, events: [] });
  });

  it("saves --out before the closed reader ends the run", async () => {
    const outFile = path.join(tmp, "after.png");

    const result = await tapIntoEarlyClosingReader({ data: { tapped: true } }, ["--out", outFile]);

    expect(result).toEqual({ exitCode: 0, stderr: "", fatalLogged: false, events: [] });
    expect(fs.readFileSync(outFile)).toEqual(PNG);
  });

  it("leaves --out unwritten and reports it when the reader closes before any output", async () => {
    const outFile = path.join(tmp, "never.png");

    const result = await tapIntoEarlyClosingReader(
      { data: { tapped: true } },
      ["--out", outFile],
      "start"
    );

    expect(result).toEqual({
      exitCode: 1,
      stderr: `The output closed before ${outFile} was written.\n`,
      fatalLogged: false,
      events: ["cli:run_fail cli_run_save_image", "flushed"],
    });
    expect(fs.existsSync(outFile)).toBe(false);
  });

  it("still exits 1 with the reason and sends the failure event when the result reports a failure", async () => {
    const result = await tapIntoEarlyClosingReader({
      data: { tapped: false },
      failure: "The tap did not land.",
    });

    expect(result).toEqual({
      exitCode: 1,
      stderr: "The tap did not land.\n",
      fatalLogged: false,
      events: ["cli:run_fail cli_run_tool_result", "flushed"],
    });
  });
});
