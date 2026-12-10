import { DESCRIBE_TREE, commandById, type E2eFile } from "./captures";
import type { Playable } from "./useStage";

export type Step = Playable & {
  command?: string;
  file?: E2eFile;
  output?: string;
  note: string;
  gap?: boolean;
};

export type Goal = {
  id: string;
  title: string;
  argent: Step[];
  bare: Step[];
  argentSummary: string;
  bareSummary: string;
};

const SIMCTL_SCREENSHOT: Step = {
  command: "xcrun simctl io booted screenshot screen.png",
  output: `Detected file type from extension: PNG
Note: No display specified. Defaulting to display: … (screenID: 1, name: LCD)
Wrote screenshot to: screen.png`,
  note: "Writes a 1206 × 2622 PNG of 138,418 bytes. The image has no labels, ids, or element frames.",
};

const SIMCTL_NO_INPUT: Step = {
  command: `xcrun simctl help | grep -iwE "tap|touch|click|type|keyboard"`,
  output: "(no output, exit code 1)",
  note: "simctl has no subcommand to tap or type. The agent needs a second tool to send input to the simulator.",
  gap: true,
};

function fromCommand(id: string, note: string): Step {
  const command = commandById(id);
  return { ...command, note };
}

const TAP: Goal = {
  id: "tap",
  title: "Open the Charger item",
  argent: [
    fromCommand(
      "tap",
      "The runner finds the element with the text Charger, taps it, and waits for the screen to settle."
    ),
  ],
  bare: [
    { ...SIMCTL_SCREENSHOT, before: "launch", after: "launch" },
    {
      note: "The agent reads the image and estimates where the Charger row is.",
      before: "launch",
      after: "launch",
    },
    { ...SIMCTL_NO_INPUT, before: "launch", after: "launch" },
    {
      ...SIMCTL_SCREENSHOT,
      note: "After the second tool taps, the agent takes a new screenshot to check the result.",
      before: "tap",
      after: "tap",
    },
  ],
  argentSummary: "1 command. The selector is the text the user sees.",
  bareSummary: "2 screenshots to read and a second tool for the tap.",
};

const TYPE: Goal = {
  id: "type",
  title: "Add Snacks to the list",
  argent: [
    fromCommand(
      "type",
      "The runner focuses the field with the id new-item, types the text, and presses Enter."
    ),
  ],
  bare: [
    { ...SIMCTL_SCREENSHOT, before: "back", after: "back" },
    {
      command: "echo -n Snacks | xcrun simctl pbcopy booted",
      output: "(no output)",
      note: "Puts Snacks on the clipboard of the simulator. simctl cannot focus the field or paste.",
      before: "back",
      after: "back",
    },
    { ...SIMCTL_NO_INPUT, before: "back", after: "back" },
    {
      ...SIMCTL_SCREENSHOT,
      note: "After the second tool taps the field and pastes, the agent checks a new screenshot.",
      before: "type",
      after: "type",
    },
  ],
  argentSummary: "1 command. The field is found by its id.",
  bareSummary: "2 screenshots, 1 clipboard call, and a second tool to focus the field and paste.",
};

const READ: Goal = {
  id: "read",
  title: "Read the screen",
  argent: [
    {
      command: "argent run describe | jq -r .description",
      output: DESCRIBE_TREE,
      note: "11 elements with role, label, id, and frame. The full JSON on stdout is 752 bytes.",
      before: "launch",
      after: "launch",
      boxes: true,
    },
  ],
  bare: [
    {
      ...SIMCTL_SCREENSHOT,
      note: "Writes a 1206 × 2622 PNG of 138,418 bytes. simctl has no command that returns the element tree.",
      before: "launch",
      after: "launch",
    },
  ],
  argentSummary: "Text with labels, ids, and frames that the agent can search.",
  bareSummary: "Pixels only. The agent must read the image.",
};

const DARK: Goal = {
  id: "dark",
  title: "Switch to dark mode",
  argent: [
    fromCommand(
      "dark",
      "Returns the previous value and a restore map. The same tool works on Android emulators."
    ),
  ],
  bare: [
    {
      command: "xcrun simctl ui booted appearance dark",
      output: "(no output, exit code 0)",
      note: "simctl also does this in one call on an iOS simulator.",
      before: "type",
      after: "dark",
    },
  ],
  argentSummary: "1 command, with an undo value in the result.",
  bareSummary: "1 command. Here simctl is enough.",
};

export const GOALS: Goal[] = [TAP, TYPE, READ, DARK];
