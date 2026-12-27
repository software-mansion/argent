import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ArtifactHandle, Registry, ToolContext, ToolDefinition } from "@argent/registry";
import { requireArtifacts } from "../../artifacts";
import { MACOS_CONTROL_FLAG } from "../../utils/capability";
import { assertMacosAppsEnabled } from "../../utils/macos-apps";
import { runMacScript } from "./run";
import type { WindowShot } from "./screen";

const zodSchema = z.object({
  script: z.string().min(1).describe("One step per line."),
});

type Params = z.infer<typeof zodSchema>;

interface Result {
  /** What happened, the values read, and the screen at the end. */
  report: string;
  images?: ArtifactHandle[];
  /** The script stopped before its end. */
  stopped?: true;
}

async function saveShot(shot: WindowShot, ctx: ToolContext | undefined): Promise<ArtifactHandle> {
  const folder = await mkdtemp(path.join(os.tmpdir(), "argent-mac-run-"));
  const hostPath = path.join(folder, "window.jpg");
  await writeFile(hostPath, shot.jpeg);
  return requireArtifacts(ctx).register({ hostPath, kind: "screenshot", mimeType: "image/jpeg" });
}

export function createMacRunTool(registry: Registry): ToolDefinition<Params, Result> {
  return {
    id: "mac-run",
    description: `Do a whole task in the apps of this Mac with one call: a script that runs in order, then a report of what the window shows.
Write every step up front from what you know of macOS and the app. Only when the task depends on content you have not seen, send the steps that open it first. Steps wait for their element, window or page, so add no waits. The report has the texts, values and controls on the screen, and a picture when those leave something out. Each later \`open\` adds what the window before it showed, pictures too, so look into several apps, files or folders with one call.
End with an \`expect\` that proves the result, and put any other check into the same script: a call only to check is a waste. When the report says Done, answer at once in a sentence or two. When a step fails, the report says why and shows the screen: send only the remaining steps.
One step per line: an action, its text without quotes, then options, each after " | ". \\n in a text is Return.
open Music
open ~/Documents/plan.pdf | with Preview
menu File > Print...
key command+f
type 3 | into Copies | replace
type \\nMilk | into textarea | append
click Don't Save | optional
click Wi-Fi | role switch
click Delete | near Draft 2
click .pdf | all
drag notes.txt | to Archive
read Total | as total
type {{total}}\\n
expect Wi-Fi | is on
Actions:
open: app name, file or folder path, or URL. Later steps act on it.
click, doubleClick, rightClick: visible text, a ref (e12), or [x, y] in pixels of the last picture for what only the picture shows.
menu: path in the menu bar. key: command+s, enter, arrow-down. Prefer both to clicks.
type: into the field in focus, or \`into\` a field named by its label, its placeholder or the text beside it; into a popup it chooses the item. {{secret:NAME}} works. A save panel takes a path.
read: text of an element, or clipboard. scroll: up, down, left, right, or a text to bring into view.
wait: text to appear. gone: text to disappear. expect: text that must show, with \`is\` for its value or state (on, off, selected, disabled).
system: volume 0 to 100, up, or down; mute on or off. No window needed.
screenshot: only when the user asks for a picture.
More options: nth 2, hold command+shift (click), times 3 (key, scroll), timeout 20 (seconds).`,
    zodSchema,
    searchHint:
      "mac macos desktop app click type menu open finder textedit settings script steps",
    alwaysLoad: true,
    longRunning: true,
    featureFlag: MACOS_CONTROL_FLAG,
    interaction: {
      startedMsg: () => "Running a script on the Mac",
      completedMsg: () => "Ran a script on the Mac",
      failedMsg: ({ failureSignal }) =>
        `Failed to run a script on the Mac: ${failureSignal.error_code}`,
    },
    services: () => ({}),
    async execute(_services, { script }, ctx) {
      assertMacosAppsEnabled("mac-run");
      const { text, passed, shots } = await runMacScript(script, {
        registry,
        signal: ctx?.signal,
        secrets: { clientSecrets: ctx?.clientSecrets },
      });
      const outcome = passed ? {} : { stopped: true as const };
      if (shots.length === 0) return { report: text, ...outcome };
      const images = await Promise.all(shots.map((shot) => saveShot(shot, ctx)));
      const last = shots.at(-1)!;
      const size = `${last.width}x${last.height} pixels`;
      const order = shots.map(({ taken }) => taken ?? "on request").join(", ");
      const legend =
        shots.length === 1
          ? `The image is ${size}.`
          : `The ${shots.length} images show the window ${order}. The last is ${size}.`;
      return { report: `${text}\n${legend}`, images, ...outcome };
    },
  };
}
