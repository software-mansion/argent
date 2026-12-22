import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setFlag } from "@argent/configuration-core";
import { run } from "../src/run.js";

const SHOT = { localPath: "/tmp/after.png", data: Buffer.from("png"), mimeType: "image/png" };

const client = vi.hoisted(() => ({
  fetchTool: vi.fn(),
  callTool: vi.fn(),
  baseUrl: vi.fn(async () => ({ url: "http://127.0.0.1:1", token: "t" })),
}));

vi.mock("@argent/tools-client", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createToolsClient: vi.fn(() => client),
    materializeArtifacts: vi.fn(async (result: unknown) => ({
      result,
      images: result === "shot-handle" ? [SHOT] : [],
    })),
  };
});

vi.mock("@argent/telemetry", () => ({
  init: vi.fn(),
  shutdown: vi.fn(async () => undefined),
  track: vi.fn(),
}));

const gestureTap = {
  name: "gesture-tap",
  description: "",
  inputSchema: {
    type: "object",
    properties: { udid: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
  },
};

describe("argent run after an interaction tool", () => {
  let tmp: string;
  let logs: string[];
  let errs: string[];
  const savedHome = process.env.HOME;

  beforeEach(() => {
    vi.clearAllMocks();
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-capture-out-")));
    fs.writeFileSync(path.join(tmp, "package.json"), "{}");
    process.env.HOME = tmp;
    vi.spyOn(process, "cwd").mockReturnValue(tmp);
    logs = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
    errs = [];
    vi.spyOn(console, "error").mockImplementation((...a) => void errs.push(a.join(" ")));
    client.fetchTool.mockResolvedValue(gestureTap);
    client.callTool.mockImplementation(async (name: string) => {
      if (name === "gesture-tap") return { data: { tapped: true } };
      if (name === "await-screen-idle") return { data: { settled: true } };
      if (name === "screenshot") return { data: "shot-handle" };
      return { data: { description: "button Done (0.1,0.2,0.3,0.1)" } };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.HOME = savedHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const mockExit = () =>
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit:${code}`);
    }) as typeof process.exit);

  const tapArgs = ["gesture-tap", "--udid", "SIM-1", "--x", "0.5", "--y", "0.5"];

  it("returns the gesture result without requesting another device operation", async () => {
    await run(tapArgs, { paths: {} as never });

    expect(logs).toEqual([JSON.stringify({ tapped: true }, null, 2)]);
    expect(errs).toEqual([]);
    expect(client.callTool.mock.calls.map(([name]) => name)).toEqual(["gesture-tap"]);
  });

  it("prints only the raw result with --json, without waiting", async () => {
    await run([...tapArgs, "--json"], { paths: {} as never });

    expect(logs).toEqual([JSON.stringify({ tapped: true }, null, 2)]);
    expect(client.callTool).toHaveBeenCalledTimes(1);
  });

  it.each([{ flags: [] }, { flags: ["--json"] }])(
    "captures on request with $flags",
    async ({ flags }) => {
      await run([...tapArgs, "--capture", ...flags], { paths: {} as never });

      expect(logs).toEqual([JSON.stringify({ tapped: true }, null, 2)]);
      expect(errs).toContain("Screen after action: /tmp/after.png");
      expect(errs).toContain("button Done (0.1,0.2,0.3,0.1)");
      const settle = client.callTool.mock.calls.find(([name]) => name === "await-screen-idle");
      expect(settle![2].headers).toEqual({ "x-argent-after-action": "1" });
    }
  );

  it("saves the screen after the action to --out", async () => {
    const out = path.join(tmp, "shots", "after.png");

    await run([...tapArgs, "--out", out], { paths: {} as never });

    expect(fs.readFileSync(out)).toEqual(SHOT.data);
    expect(logs).toEqual([JSON.stringify({ tapped: true }, null, 2)]);
    // The tree is read and printed only for --capture.
    expect(errs).toEqual(["Screen after action: /tmp/after.png", `Wrote: ${out}`]);
    expect(client.callTool.mock.calls.map(([name]) => name)).toEqual([
      "gesture-tap",
      "await-screen-idle",
      "screenshot",
    ]);
  });

  it("creates a missing directory that `..` in --out steps back out of", async () => {
    const out = `${tmp}/missing/../after.png`;

    await run([...tapArgs, "--out", out], { paths: {} as never });

    expect(fs.readFileSync(path.join(tmp, "after.png"))).toEqual(SHOT.data);
    expect(fs.statSync(path.join(tmp, "missing")).isDirectory()).toBe(true);
  });

  it("refuses an --out that is not a regular file", async () => {
    mockExit();

    await expect(run([...tapArgs, "--out", tmp], { paths: {} as never })).rejects.toThrow(
      "process.exit:1"
    );

    expect(errs.at(-1)).toBe(`Failed to save image: ${tmp} is not a regular file`);
  });

  it.each([
    { label: "keyboard", args: ["keyboard", "--udid", "SIM-1", "--text", "{{secret:PIN}}"] },
    {
      label: "run-sequence",
      args: [
        "run-sequence",
        "--udid",
        "SIM-1",
        "--steps-json",
        '[{"tool":"keyboard","args":{"text":"{{secret:PIN}}"}},{"tool":"keyboard","args":{"key":"enter"}}]',
      ],
    },
  ])("refuses --out before a $label call that types a secret", async ({ args }) => {
    const out = path.join(tmp, "after.png");
    fs.writeFileSync(out, "stale");
    client.fetchTool.mockResolvedValue({
      name: args[0],
      description: "",
      inputSchema: {
        type: "object",
        properties: {
          udid: { type: "string" },
          text: { type: "string" },
          steps: { type: "array" },
        },
      },
    });
    mockExit();

    await expect(run([...args, "--out", out], { paths: {} as never })).rejects.toThrow(
      "process.exit:2"
    );

    expect(client.callTool).not.toHaveBeenCalled();
    expect(fs.readFileSync(out, "utf8")).toBe("stale");
    expect(errs.join("\n")).toContain(
      "--out cannot save the screen after a call with a {{secret:...}} placeholder"
    );
  });

  it("exits 1 when --out was not written because no screen was captured", async () => {
    const out = path.join(tmp, "after.png");
    fs.writeFileSync(out, "stale");
    client.callTool.mockImplementation(async (name: string) => {
      if (name === "gesture-tap") return { data: { tapped: true } };
      if (name === "await-screen-idle") return { data: { settled: true } };
      throw new Error(`${name} timed out`);
    });
    mockExit();

    await expect(run([...tapArgs, "--out", out], { paths: {} as never })).rejects.toThrow(
      "process.exit:1"
    );

    expect(fs.readFileSync(out, "utf8")).toBe("stale");
    expect(logs).toEqual([JSON.stringify({ tapped: true }, null, 2)]);
    expect(errs).toEqual([`No screen was captured, so ${out} was not written.`]);
  });

  it("notes on stderr when --capture gets no screen because the capture failed", async () => {
    client.callTool.mockImplementation(async (name: string) => {
      if (name === "gesture-tap") return { data: { tapped: true } };
      if (name === "await-screen-idle") return { data: { settled: true } };
      throw new Error(`${name} timed out`);
    });
    const exit = mockExit();

    await run([...tapArgs, "--capture"], { paths: {} as never });

    expect(exit).not.toHaveBeenCalled();
    expect(client.callTool.mock.calls.map(([name]) => name)).toEqual([
      "gesture-tap",
      "await-screen-idle",
      "screenshot",
      "describe",
    ]);
    expect(logs).toEqual([JSON.stringify({ tapped: true }, null, 2)]);
    expect(errs).toEqual([
      "Note: no screen was captured after the action because the capture failed or timed out.",
    ]);
  });

  it("captures screenshot and tree with --capture even when disable-auto flags are on", async () => {
    setFlag("disable-auto-screenshot", true, "global");
    setFlag("disable-auto-describe", true, "project");

    await run([...tapArgs, "--capture"], { paths: {} as never });

    expect(client.callTool.mock.calls.map(([name]) => name)).toEqual([
      "gesture-tap",
      "await-screen-idle",
      "screenshot",
      "describe",
    ]);
    expect(logs).toEqual([JSON.stringify({ tapped: true }, null, 2)]);
    expect(errs).toContain("Screen after action: /tmp/after.png");
    expect(errs).toContain("button Done (0.1,0.2,0.3,0.1)");
  });

  it("writes --out even when disable-auto-screenshot is on", async () => {
    const out = path.join(tmp, "after.png");
    setFlag("disable-auto-screenshot", true, "global");

    await run([...tapArgs, "--out", out], { paths: {} as never });

    expect(fs.readFileSync(out)).toEqual(SHOT.data);
    expect(errs.at(-1)).toBe(`Wrote: ${out}`);
  });

  it.each([{ flags: [] }, { flags: ["--json"] }])(
    "refuses --out before calling a tool that neither returns an image nor captures ($flags)",
    async ({ flags }) => {
      const out = path.join(tmp, "unused.png");
      client.fetchTool.mockResolvedValue({
        name: "list-devices",
        description: "",
        inputSchema: { type: "object", properties: {} },
      });
      mockExit();

      await expect(
        run(["list-devices", "--out", out, ...flags], { paths: {} as never })
      ).rejects.toThrow("process.exit:2");

      expect(client.callTool).not.toHaveBeenCalled();
      expect(fs.existsSync(out)).toBe(false);
      expect(errs.join("\n")).toContain(
        "--out only saves an image result or the screen after an action (`list-devices` does neither)"
      );
      if (flags.includes("--json")) {
        expect(logs).toEqual([]);
      }
    }
  );

  it("refuses --out before calling menu-bar with action=list", async () => {
    const out = path.join(tmp, "unused.png");
    client.fetchTool.mockResolvedValue({
      name: "menu-bar",
      description: "",
      inputSchema: {
        type: "object",
        properties: { udid: { type: "string" }, action: { type: "string" } },
        required: ["udid", "action"],
      },
    });
    mockExit();

    await expect(
      run(["menu-bar", "--udid", "SIM-1", "--action", "list", "--out", out], {
        paths: {} as never,
      })
    ).rejects.toThrow("process.exit:2");

    expect(client.callTool).not.toHaveBeenCalled();
    expect(fs.existsSync(out)).toBe(false);
    expect(errs.join("\n")).toContain(
      "--out only works when the call captures a screen (`menu-bar` with these arguments does not)"
    );
  });

  it("prints a note on stderr when --capture is passed to a tool that does not capture", async () => {
    client.fetchTool.mockResolvedValue({
      name: "list-devices",
      description: "",
      inputSchema: { type: "object", properties: {} },
    });
    client.callTool.mockResolvedValue({ data: { devices: [] } });

    await run(["list-devices", "--capture", "--json"], { paths: {} as never });

    expect(logs).toEqual([JSON.stringify({ devices: [] }, null, 2)]);
    expect(errs).toEqual(["Note: list-devices does not capture the screen after an action."]);
  });

  it("prints a note on stderr when --capture is passed to an image tool", async () => {
    const out = path.join(tmp, "shot.png");
    client.fetchTool.mockResolvedValue({
      name: "screenshot",
      description: "",
      outputHint: "image",
      inputSchema: { type: "object", properties: { udid: { type: "string" } } },
    });
    client.callTool.mockResolvedValue({ data: "shot-handle" });

    await run(["screenshot", "--udid", "SIM-1", "--out", out, "--capture"], {
      paths: {} as never,
    });

    expect(fs.readFileSync(out)).toEqual(SHOT.data);
    expect(logs).toEqual(["Saved screenshot: /tmp/after.png", `Wrote: ${out}`]);
    expect(errs).toEqual([
      "Note: screenshot already returns an image; --capture applies after interaction tools.",
    ]);
  });

  it("refuses --out before calling a non-capturing tool even when --capture is also set", async () => {
    const out = path.join(tmp, "unused.png");
    client.fetchTool.mockResolvedValue({
      name: "list-devices",
      description: "",
      inputSchema: { type: "object", properties: {} },
    });
    mockExit();

    await expect(
      run(["list-devices", "--out", out, "--capture"], { paths: {} as never })
    ).rejects.toThrow("process.exit:2");

    expect(client.callTool).not.toHaveBeenCalled();
    expect(fs.existsSync(out)).toBe(false);
    expect(errs.join("\n")).not.toContain("Note:");
  });

  it("prints a note on stderr when --capture is passed to menu-bar with action=list", async () => {
    client.fetchTool.mockResolvedValue({
      name: "menu-bar",
      description: "",
      inputSchema: {
        type: "object",
        properties: { udid: { type: "string" }, action: { type: "string" } },
      },
    });
    client.callTool.mockResolvedValue({ data: { items: [] } });

    await run(["menu-bar", "--udid", "SIM-1", "--action", "list", "--capture"], {
      paths: {} as never,
    });

    expect(logs).toEqual([JSON.stringify({ items: [] }, null, 2)]);
    expect(errs).toEqual([
      "Note: menu-bar with these arguments does not capture the screen after an action.",
    ]);
  });

  it("names the profiler when an interaction with --out gets no screen while it records", async () => {
    const out = path.join(tmp, "after.png");
    client.callTool.mockImplementation(async (name: string) => {
      if (name === "gesture-tap") return { data: { tapped: true }, profiling: true };
      return { data: { settled: true } };
    });
    mockExit();

    await expect(run([...tapArgs, "--out", out], { paths: {} as never })).rejects.toThrow(
      "process.exit:1"
    );

    expect(fs.existsSync(out)).toBe(false);
    expect(errs.at(-1)).toBe(`A profiler is recording on this device, so ${out} was not written.`);
  });

  it("refuses --out with exit 2 before calling describe", async () => {
    const out = path.join(tmp, "after.png");
    client.fetchTool.mockResolvedValue({ ...gestureTap, name: "describe" });
    mockExit();

    await expect(
      run(["describe", "--udid", "SIM-1", "--out", out], { paths: {} as never })
    ).rejects.toThrow("process.exit:2");

    expect(client.callTool).not.toHaveBeenCalled();
    expect(fs.existsSync(out)).toBe(false);
    expect(errs.join("\n")).toContain(
      "--out only saves an image result or the screen after an action (`describe` does neither)"
    );
  });
});
