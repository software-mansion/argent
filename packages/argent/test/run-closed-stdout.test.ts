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

const workspaceSources: esbuild.Plugin = {
  name: "workspace-sources",
  setup(build) {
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

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-run-closed-stdout-")));
  cliEntry = path.join(tmp, "cli.mjs");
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
}

async function tapIntoEarlyClosingReader(tapResult: Record<string, unknown>): Promise<RunResult> {
  let closeReader = () => {};
  const readerClosed = new Promise<void>((resolve) => (closeReader = resolve));
  const server = await startToolServer(tapResult, readerClosed);
  const { port } = server.address() as AddressInfo;
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  try {
    const { exitCode, stderr } = await new Promise<Omit<RunResult, "fatalLogged">>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [cliEntry, "gesture-tap", "--udid", "SIM-1", "--x", "0.5", "--y", "0.5"],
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
              DO_NOT_TRACK: "1",
            },
          }
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
        child.stdout.once("data", () => {
          child.stdout.destroy();
          closeReader();
        });
        child.on("error", reject);
        child.on("exit", (code) => resolve({ exitCode: code, stderr }));
      }
    );
    return {
      exitCode,
      stderr,
      fatalLogged: fs.existsSync(path.join(home, ".argent", "mcp-fatal.log")),
    };
  } finally {
    server.close();
  }
}

describe("argent run into a reader that closes early", () => {
  it("exits 0 without an error once the result was read", async () => {
    const result = await tapIntoEarlyClosingReader({ data: { tapped: true } });

    expect(result).toEqual({ exitCode: 0, stderr: "", fatalLogged: false });
  });

  it("still exits 1 with the reason when the result reports a failure", async () => {
    const result = await tapIntoEarlyClosingReader({
      data: { tapped: false },
      failure: "The tap did not land.",
    });

    expect(result).toEqual({
      exitCode: 1,
      stderr: "The tap did not land.\n",
      fatalLogged: false,
    });
  });
});
