import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolMeta } from "@argent/tools-client";
import { run } from "../src/run.js";

const toolsClientMock = vi.hoisted(() => ({
  fetchTool: vi.fn(),
  fetchTools: vi.fn(),
  callTool: vi.fn(),
  baseUrl: vi.fn(async () => ({ url: "http://127.0.0.1:1", token: undefined })),
}));

const telemetryMock = vi.hoisted(() => ({
  init: vi.fn(),
  shutdown: vi.fn(async () => undefined),
  track: vi.fn(),
}));

vi.mock("@argent/tools-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/tools-client")>()),
  createToolsClient: vi.fn(() => toolsClientMock),
}));

vi.mock("@argent/telemetry", () => telemetryMock);

function tool(name: string, fields: Record<string, string>): ToolMeta {
  const properties = Object.fromEntries(
    Object.entries(fields).map(([field, type]) => [field, { type }])
  );
  return {
    name,
    description: `The ${name} tool`,
    inputSchema: { type: "object", properties, required: Object.keys(fields) },
  };
}

const TOOLS = [
  tool("gesture-tap", { udid: "string", x: "number", y: "number" }),
  tool("gesture-custom", { udid: "string", events: "array" }),
  tool("button", { udid: "string", button: "string" }),
  tool("run-sequence", { udid: "string", steps: "array" }),
  tool("list-devices", {}),
  tool("reinstall-app", { udid: "string" }),
  tool("debugger-evaluate", { device_id: "string" }),
];

let errorSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  toolsClientMock.fetchTools.mockResolvedValue(TOOLS);
  toolsClientMock.fetchTool.mockImplementation(
    async (name: string) => TOOLS.find((meta) => meta.name === name) ?? null
  );
  toolsClientMock.callTool.mockResolvedValue({ data: { ok: true } });
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as typeof process.exit);
});

afterEach(() => {
  errorSpy.mockRestore();
  logSpy.mockRestore();
  exitSpy.mockRestore();
});

const invoke = (...argv: string[]) => run(argv, { paths: {} as never });
const printed = (spy: typeof logSpy) => (spy.mock.calls as unknown[][]).flat().join("\n");

describe("argent run with a short name", () => {
  it("calls the tool the name stands for", async () => {
    await invoke("tap", "--udid", "D", "--x", "0.5", "--y", "0.2");

    expect(toolsClientMock.callTool).toHaveBeenCalledWith("gesture-tap", {
      udid: "D",
      x: 0.5,
      y: 0.2,
    });
  });

  it("takes underscores for hyphens", async () => {
    await invoke("list_devices");

    expect(toolsClientMock.callTool).toHaveBeenCalledWith("list-devices", {});
  });

  it("presses a button without asking for --button", async () => {
    await invoke("home", "--udid", "D");

    expect(toolsClientMock.callTool).toHaveBeenCalledWith("button", { udid: "D", button: "home" });
  });

  it("turns long-press flags into touch events", async () => {
    await invoke("long-press", "--udid", "D", "--x", "0.5", "--y", "0.2", "--durationMs", "1200");

    expect(toolsClientMock.callTool).toHaveBeenCalledWith("gesture-custom", {
      udid: "D",
      events: [
        { type: "Down", x: 0.5, y: 0.2 },
        { type: "Up", x: 0.5, y: 0.2, delayMs: 1200 },
      ],
    });
  });

  it("names the flags of the short name when one is missing", async () => {
    await expect(invoke("long-press", "--udid", "D", "--x", "0.5")).rejects.toThrow(
      "process.exit:2"
    );

    expect(printed(errorSpy)).toContain("--y");
    expect(printed(logSpy)).toContain("argent run long-press [flags]");
    expect(printed(logSpy)).not.toContain("--events-json");
    expect(toolsClientMock.callTool).not.toHaveBeenCalled();
  });

  it("resolves short names in run-sequence steps", async () => {
    const steps = [
      { tool: "tap", args: { x: 0.5, y: 0.2 }, delayMs: 10 },
      { tool: "back" },
      { tool: "gesture-tap", args: { x: 0.1, y: 0.1 } },
    ];
    await invoke("run-sequence", "--udid", "D", "--steps-json", JSON.stringify(steps));

    expect(toolsClientMock.callTool).toHaveBeenCalledWith("run-sequence", {
      udid: "D",
      steps: [
        { tool: "gesture-tap", args: { x: 0.5, y: 0.2 }, delayMs: 10 },
        { tool: "button", args: { button: "back" } },
        { tool: "gesture-tap", args: { x: 0.1, y: 0.1 } },
      ],
    });
  });

  it("prefers a listed tool over a short name", async () => {
    const listed = tool("tap", {});
    toolsClientMock.fetchTool.mockImplementation(async (name: string) =>
      name === "tap" ? listed : null
    );
    await invoke("tap");

    expect(toolsClientMock.callTool).toHaveBeenCalledWith("tap", {});
  });
});

describe("argent run with an unknown name", () => {
  it.each([
    ["tap-element", "gesture-tap"],
    ["gesture-tpa", "gesture-tap"],
    ["install-app", "reinstall-app"],
    ["debugger-eval", "debugger-evaluate"],
  ])("suggests the closest tool for %s", async (typed, suggestion) => {
    await expect(invoke(typed)).rejects.toThrow("process.exit:1");

    expect(printed(errorSpy)).toMatch(new RegExp(`Did you mean ${suggestion}\\b`));
  });

  it("suggests nothing for a name close to no tool", async () => {
    await expect(invoke("frobnicate")).rejects.toThrow("process.exit:1");

    expect(printed(errorSpy)).toBe(
      'Tool "frobnicate" not found. Run `argent tools` to list available tools.'
    );
  });
});
