import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@argent/registry";
import { setFlagTool } from "../src/tools/system/set-flag";
import { setConfigTool } from "../src/tools/system/set-config";

// A home, the folder the tool-server started in, and the project the agent works
// in: three places, so a test can tell which one a write landed in.
let home: string;
let serverRoot: string;
let project: string;
let sandbox: string;

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const globalFile = (name: string) => path.join(home, ".argent", name);
const projectFile = (name: string) => path.join(project, ".argent", name);

const setFlag = (params: Record<string, unknown>, ctx: Partial<ToolContext> = {}) =>
  setFlagTool.execute({}, params as never, ctx as ToolContext);
const setConfig = (params: Record<string, unknown>, ctx: Partial<ToolContext> = {}) =>
  setConfigTool.execute({}, params as never, ctx as ToolContext);

/** The message set-config refuses these params with before it runs; empty when it takes them. */
function refusal(params: unknown): string {
  const parsed = setConfigTool.zodSchema!.safeParse(params);
  return parsed.success ? "" : parsed.error.issues.map((issue) => issue.message).join("\n");
}

beforeEach(() => {
  // realpath: macOS reaches its temp folder through a symlink.
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "argent-settings-")));
  home = path.join(sandbox, "home");
  serverRoot = path.join(sandbox, "server");
  project = path.join(sandbox, "project");
  fs.mkdirSync(path.join(home, ".argent"), { recursive: true });
  fs.mkdirSync(path.join(serverRoot, ".git"), { recursive: true });
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("ARGENT_HOME_DIR", "");
  vi.spyOn(process, "cwd").mockReturnValue(serverRoot);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe("set-flag", () => {
  it("turns an opt-in flag on globally, and off by removing its entry", async () => {
    const on = await setFlag({ name: "harmonyos", enabled: true });
    expect(readJson(globalFile("flags.json"))).toEqual({ flags: { harmonyos: true } });
    expect(on).toMatchObject({ scope: "global", file: globalFile("flags.json"), effective: true });

    const off = await setFlag({ name: "harmonyos", enabled: false });
    expect(fs.existsSync(globalFile("flags.json"))).toBe(false);
    expect(off.effective).toBe(false);
  });

  it("keeps an explicit false for a flag that is on by default", async () => {
    const off = await setFlag({ name: "video-watermark", enabled: false });
    expect(readJson(globalFile("flags.json"))).toEqual({ flags: { "video-watermark": false } });
    expect(off.effective).toBe(false);
  });

  it("writes a project flag into the project the agent names, from any folder in it", async () => {
    const result = await setFlag({
      name: "harmonyos",
      enabled: true,
      scope: "project",
      project_root: path.join(project, "src"),
    });
    expect(readJson(projectFile("flags.json"))).toEqual({ flags: { harmonyos: true } });
    expect(fs.existsSync(globalFile("flags.json"))).toBe(false);
    expect(fs.existsSync(path.join(serverRoot, ".argent"))).toBe(false);
    expect(result.file).toBe(projectFile("flags.json"));
  });

  it("says when this tool-server does not read the project it wrote to", async () => {
    const result = await setFlag({
      name: "harmonyos",
      enabled: true,
      scope: "project",
      project_root: project,
    });
    expect(result.effective).toBe(false);
    expect(result.message).toContain(
      `This tool-server reads project settings from ${serverRoot}, not from ${project}.`
    );
  });

  it("says which file keeps a flag off after a global write", async () => {
    const shadow = path.join(serverRoot, ".argent", "flags.json");
    fs.mkdirSync(path.dirname(shadow), { recursive: true });
    fs.writeFileSync(shadow, JSON.stringify({ flags: { harmonyos: false } }));

    const result = await setFlag({ name: "harmonyos", enabled: true });
    expect(result.effective).toBe(false);
    expect(result.message).toContain(`its project flags file ${shadow} sets it to false`);
  });

  it("refuses a project scope it cannot place", async () => {
    const call = (extra: Record<string, unknown>, ctx?: Partial<ToolContext>) =>
      setFlag({ name: "harmonyos", enabled: true, scope: "project", ...extra }, ctx);

    await expect(call({})).rejects.toThrow(/needs project_root/);
    await expect(call({ project_root: "project" })).rejects.toThrow(/needs project_root/);
    await expect(call({ project_root: path.join(sandbox, "missing") })).rejects.toThrow(
      /is not a directory/
    );
    // A folder of the home with no project marker: the CLI would write the global file there.
    const stray = path.join(home, "stray");
    fs.mkdirSync(stray);
    await expect(call({ project_root: stray })).rejects.toThrow(/is not inside a project/);
    // Over a link the folder is on the caller's machine, not the tool-server's.
    await expect(call({ project_root: project }, { linked: true })).rejects.toThrow(
      /does not work over `argent link`/
    );
    expect(fs.existsSync(projectFile("flags.json"))).toBe(false);
    expect(fs.existsSync(globalFile("flags.json"))).toBe(false);
  });

  it("refuses a project_root that the scope would ignore", async () => {
    const stray = /^project_root goes with scope "project", and this call writes globally\./;
    await expect(
      setFlag({ name: "harmonyos", enabled: true, project_root: project })
    ).rejects.toThrow(stray);
    await expect(
      setFlag({ name: "harmonyos", enabled: true, scope: "global", project_root: project })
    ).rejects.toThrow(stray);
    expect(fs.existsSync(globalFile("flags.json"))).toBe(false);
    expect(fs.existsSync(projectFile("flags.json"))).toBe(false);
  });

  it("says that a flag the MCP server reads applies when that server restarts", async () => {
    const restart =
      'Argent\'s MCP server reads "whats-new" when it starts: the change applies after the user reconnects that server or starts a new session.';
    const off = await setFlag({ name: "whats-new", enabled: false });
    expect(readJson(globalFile("flags.json"))).toEqual({ flags: { "whats-new": false } });
    expect(off.message).toContain(restart);
    // A flag the tool-server reads at each call has no such sentence.
    const other = await setFlag({ name: "video-watermark", enabled: false });
    expect(other.message).not.toContain("when it starts");

    // Read where the MCP server works, in the project the agent names.
    const inProject = await setFlag({
      name: "disable-auto-screenshot",
      enabled: true,
      scope: "project",
      project_root: project,
    });
    expect(inProject.effective).toBe(true);
    expect(inProject.message).not.toContain("This tool-server");

    // A project value that wins over a global write is named as that project's.
    const shadow = path.join(serverRoot, ".argent", "flags.json");
    fs.mkdirSync(path.dirname(shadow), { recursive: true });
    fs.writeFileSync(shadow, JSON.stringify({ flags: { "disable-auto-describe": false } }));
    const shadowed = await setFlag({ name: "disable-auto-describe", enabled: true });
    expect(shadowed.effective).toBe(false);
    expect(shadowed.message).toContain(
      `In ${serverRoot}, "disable-auto-describe" is still off: the project flags file ${shadow} sets it to false.`
    );
  });

  it("leaves a flag the MCP server reads to the user over a link", async () => {
    for (const ctx of [{ linked: true }, { linkedCaller: true }]) {
      await expect(setFlag({ name: "whats-new", enabled: false }, ctx)).rejects.toThrow(
        /^"whats-new" is read on the user's machine, by Argent's MCP server, .* Ask the user to run `argent disable whats-new` on their machine\.$/
      );
      await expect(
        setFlag(
          {
            name: "disable-auto-screenshot",
            enabled: true,
            scope: "project",
            project_root: project,
          },
          ctx
        )
      ).rejects.toThrow("`argent enable disable-auto-screenshot --scope project`");
    }
    expect(fs.existsSync(globalFile("flags.json"))).toBe(false);
  });

  it("leaves a flag the caller's client sends to the user over a link", async () => {
    // The client read the flag in its own files, and its value wins in each call.
    const clientFlags = { "video-watermark": true };
    for (const ctx of [{ linked: true }, { linkedCaller: true }]) {
      await expect(
        setFlag({ name: "video-watermark", enabled: false }, { ...ctx, clientFlags })
      ).rejects.toThrow(
        /^"video-watermark" is read on the user's machine, by the Argent client, .* Ask the user to run `argent disable video-watermark` on their machine\.$/
      );
    }
    expect(fs.existsSync(globalFile("flags.json"))).toBe(false);

    // An older client sends no value, so the files of the tool-server decide.
    const old = await setFlag({ name: "video-watermark", enabled: false }, { linked: true });
    expect(readJson(globalFile("flags.json"))).toEqual({ flags: { "video-watermark": false } });
    expect(old.message).toContain("The file is on the machine of the linked tool-server.");
  });

  it("reports a flag the caller's client sends as that client reads it", async () => {
    const result = await setFlag(
      { name: "video-watermark", enabled: false, scope: "project", project_root: project },
      { clientFlags: { "video-watermark": true } }
    );
    expect(readJson(projectFile("flags.json"))).toEqual({ flags: { "video-watermark": false } });
    // The tool-server started elsewhere, and the client's value wins over its files.
    expect(result.effective).toBe(false);
    expect(result.message).not.toContain("This tool-server");
    // The client reads the flag at each call.
    expect(result.message).not.toContain("when it starts");
  });

  it("leaves a user-only flag to the user, and answers a wrong name with the names", async () => {
    await expect(setFlag({ name: "forward-secrets", enabled: true })).rejects.toThrow(
      /^Only the user changes "forward-secrets", with `argent enable forward-secrets`/
    );
    await expect(setFlag({ name: "harmony", enabled: true })).rejects.toThrow(
      /^No flag is named "harmony"\. Flags: .*\bharmonyos\b/
    );
    expect(fs.existsSync(globalFile("flags.json"))).toBe(false);
  });
});

describe("set-config", () => {
  it("stores text with the type the key takes, as the CLI does", async () => {
    const result = await setConfig({ key: "android.adbServerPort", value: "5038" });
    expect(readJson(globalFile("config.json"))).toEqual({ android: { adbServerPort: 5038 } });
    expect(result).toMatchObject({ value: 5038, effective: 5038, scope: "global" });
    expect(result.message).toContain("applies android.adbServerPort only when it starts");
  });

  it("names the value a key takes when it refuses one", async () => {
    await expect(setConfig({ key: "android.adbServerPort", value: "adb" })).rejects.toThrow(
      /expected a TCP port, 1-65535\. Example: 5038/
    );
    expect(fs.existsSync(globalFile("config.json"))).toBe(false);
  });

  it("removes a stored value, and says when there was none", async () => {
    await setConfig({ key: "lens.agent", value: "claude" });
    const removed = await setConfig({ key: "lens.agent", unset: true });
    expect(removed).toMatchObject({ value: null, effective: null });
    expect(removed.message).toMatch(/^Removed lens\.agent/);

    const again = await setConfig({ key: "lens.agent", unset: true });
    expect(again.message).toMatch(/^lens\.agent was not set/);
  });

  it("writes a project value into the project the agent names", async () => {
    const result = await setConfig({
      key: "ios.additionalDeviceSets",
      value: '["~/DeviceSets/ci"]',
      scope: "project",
      project_root: project,
    });
    expect(readJson(projectFile("config.json"))).toEqual({
      ios: { additionalDeviceSets: ["~/DeviceSets/ci"] },
    });
    expect(fs.existsSync(globalFile("config.json"))).toBe(false);
    expect(result).toMatchObject({ value: ["~/DeviceSets/ci"], effective: null });
    expect(result.message).toContain(
      `not from ${project}. It reads ios.additionalDeviceSets as (unset).`
    );
  });

  it("reports a key the client reads as a client in that project reads it", async () => {
    const result = await setConfig({
      key: "recordings.directory",
      value: "videos",
      scope: "project",
      project_root: project,
    });
    expect(readJson(projectFile("config.json"))).toEqual({ recordings: { directory: "videos" } });
    // The tool-server started elsewhere, and it never reads this key.
    expect(result).toMatchObject({ value: "videos", effective: "videos" });
    expect(result.message).not.toContain("tool-server");

    await setConfig({ key: "recordings.directory", value: "~/Movies" });
    const removed = await setConfig({
      key: "recordings.directory",
      unset: true,
      scope: "project",
      project_root: project,
    });
    expect(removed).toMatchObject({ value: null, effective: "~/Movies" });
    expect(removed.message).toContain(
      `In ${project}, recordings.directory is ~/Movies after the project and global values merge.`
    );

    // `argent lens` reads lens.agent, in the project where the user runs it.
    const agent = await setConfig({
      key: "lens.agent",
      value: "claude",
      scope: "project",
      project_root: project,
    });
    expect(agent).toMatchObject({ value: "claude", effective: "claude" });
    expect(agent.message).not.toContain("tool-server");
  });

  it("leaves a key the client reads to the user over a link", async () => {
    const linked = { linked: true };
    await expect(
      setConfig({ key: "recordings.directory", value: "~/Movies" }, linked)
    ).rejects.toThrow(
      /^recordings\.directory is read on the user's machine, .* Ask the user to run `argent config set recordings\.directory <value>` on their machine\.$/
    );
    await expect(setConfig({ key: "recordings.directory", unset: true }, linked)).rejects.toThrow(
      "`argent config unset recordings.directory` on their machine."
    );
    // Not the advice to use the global scope, which the link refuses as well.
    await expect(
      setConfig(
        { key: "recordings.directory", value: "videos", scope: "project", project_root: project },
        linked
      )
    ).rejects.toThrow("`argent config set recordings.directory <value> --scope project`");
    await expect(setConfig({ key: "lens.agent", value: "claude" }, linked)).rejects.toThrow(
      /^lens\.agent is read on the user's machine, .* Ask the user to run `argent config set lens\.agent <value>` on their machine\.$/
    );
    expect(fs.existsSync(globalFile("config.json"))).toBe(false);

    // A key the tool-server reads is still written, on its machine.
    const result = await setConfig(
      { key: "ios.additionalDeviceSets", value: '["~/DeviceSets/ci"]' },
      linked
    );
    expect(readJson(globalFile("config.json"))).toEqual({
      ios: { additionalDeviceSets: ["~/DeviceSets/ci"] },
    });
    expect(result.message).toContain("The file is on the machine of the linked tool-server.");
  });

  it("refuses a project_root that the scope would ignore", async () => {
    await expect(
      setConfig({ key: "lens.agent", value: "claude", project_root: project })
    ).rejects.toThrow(/^project_root goes with scope "project"/);
    expect(fs.existsSync(globalFile("config.json"))).toBe(false);
    expect(fs.existsSync(projectFile("config.json"))).toBe(false);
  });

  it("reports a key that only a project stores as that project has it", async () => {
    const result = await setConfig({
      key: "e2e.baselinesDirectory",
      value: "e2e-baselines",
      scope: "project",
      project_root: project,
    });
    expect(readJson(projectFile("config.json"))).toEqual({
      e2e: { baselinesDirectory: "e2e-baselines" },
    });
    // An e2e run reads the key in the project of the test, wherever the tool-server started.
    expect(result).toMatchObject({ value: "e2e-baselines", effective: "e2e-baselines" });
    expect(result.message).not.toContain("tool-server");
  });

  it("refuses a scope the key does not have", async () => {
    await expect(
      setConfig({
        key: "autoUpdate.enabled",
        value: "false",
        scope: "project",
        project_root: project,
      })
    ).rejects.toThrow(/cannot be set at project scope/);
  });

  it("leaves user-only keys to the user, and takes either a value or unset", () => {
    expect(refusal({ key: "telemetry.enabled", value: "false" })).toMatch(
      /^Only the user changes "telemetry.enabled", with `argent telemetry`/
    );
    expect(refusal({ key: "scripts.maxTimeoutMs", value: "900000" })).toMatch(
      /^Only the user changes "scripts.maxTimeoutMs", with `argent config set scripts.maxTimeoutMs <value>`/
    );
    // It names the `adb` and `emulator` that argent runs when PATH has none.
    expect(refusal({ key: "android.sdkRoot", value: "/tmp/sdk" })).toMatch(
      /^Only the user changes "android.sdkRoot", with `argent config set android.sdkRoot <value>`/
    );
    expect(refusal({ key: "android.sdkRoot", unset: true })).toMatch(
      /^Only the user changes "android.sdkRoot"/
    );
    const either = /Pass either value or unset: true/;
    expect(refusal({ key: "lens.agent" })).toMatch(either);
    expect(refusal({ key: "lens.agent", value: "claude", unset: true })).toMatch(either);
    expect(refusal({ key: "lens.agent", value: "claude" })).toBe("");
  });
});

describe("settings tools in the tool list", () => {
  it("are marked as tools that overwrite data", () => {
    // A write replaces or removes a stored setting, a global one for every project.
    expect(setFlagTool.destructive).toBe(true);
    expect(setConfigTool.destructive).toBe(true);
    expect(setFlagTool.readOnly ?? false).toBe(false);
    expect(setConfigTool.readOnly ?? false).toBe(false);
  });
});

describe("settings tools as a step of a linked run", () => {
  // `e2e-execute` and the recorder call a `tool:` step without the mark of a
  // linked call, and pass on that the caller is linked.
  const step = { linkedCaller: true };

  it("refuse a project scope, which names a folder of the caller's machine", async () => {
    const refused = /^scope "project" does not work over `argent link`/;
    await expect(
      setFlag({ name: "argent-lens", enabled: true, scope: "project", project_root: project }, step)
    ).rejects.toThrow(refused);
    await expect(
      setConfig(
        {
          key: "ios.additionalDeviceSets",
          value: '["~/DeviceSets/ci"]',
          scope: "project",
          project_root: project,
        },
        step
      )
    ).rejects.toThrow(refused);
    // The folder exists on this machine too, and nothing was written into it.
    expect(fs.existsSync(path.join(project, ".argent"))).toBe(false);
  });

  it("refuse a key the client reads, and say where a global write landed", async () => {
    await expect(
      setConfig({ key: "recordings.directory", value: "~/Movies" }, step)
    ).rejects.toThrow(/^recordings\.directory is read on the user's machine/);
    await expect(setConfig({ key: "lens.agent", value: "claude" }, step)).rejects.toThrow(
      /^lens\.agent is read on the user's machine/
    );
    expect(fs.existsSync(globalFile("config.json"))).toBe(false);

    const result = await setFlag({ name: "argent-lens", enabled: true }, step);
    expect(result.message).toContain("The file is on the machine of the linked tool-server.");
  });
});
