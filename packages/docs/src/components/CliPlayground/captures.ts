export type Frame = "home" | "launch" | "tap" | "pack" | "back" | "type" | "dark" | "url";

export type Clip = Exclude<Frame, "home">;

export type ElementBox = {
  role: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type E2eFile = {
  path: string;
  yaml: string;
};

export type Command = {
  id: string;
  title: string;
  command: string;
  file?: E2eFile;
  output: string;
  before?: Frame;
  after?: Frame;
  clip?: Clip;
  boxes?: boolean;
  shutter?: boolean;
};

const TMP = "/var/folders/…/media";

export const DESCRIBE_TREE = `Source: ax-service | Mode: flat | Frame: (x,y,w,h) [0,1]
  AXHeading "Packing list" (0.04,0.137,0.449,0.047)
  AXHeading "1 of 4 packed" (0.05,0.192,0.9,0.043)
  AXButton "Passport" (0.05,0.236,0.9,0.061)
  AXImage "selected" id="checkmark.circle.fill" (0.087,0.251,0.065,0.029)
  AXButton "Charger" (0.05,0.296,0.9,0.061)
  AXImage "circle" id="circle" (0.087,0.312,0.065,0.029)
  AXButton "Headphones" (0.05,0.357,0.9,0.061)
  AXImage "circle" id="circle" (0.087,0.373,0.065,0.029)
  AXButton "Sunscreen" (0.05,0.418,0.9,0.061)
  AXImage "circle" id="circle" (0.087,0.433,0.065,0.029)
  AXTextField value="Add an item" id="new-item" (0.09,0.518,0.821,0.051)`;

const TREE_LINE =
  /^\s+(AX\w+)\s+(?:"([^"]*)"|value="([^"]*)").*\(([\d.]+),([\d.]+),([\d.]+),([\d.]+)\)$/;

function parseTreeLine(line: string): ElementBox | null {
  const match = TREE_LINE.exec(line);
  if (!match) {
    return null;
  }
  const [, role, label, value, x, y, w, h] = match;
  return {
    role: role.replace(/^AX/, ""),
    label: label ?? value ?? "",
    x: Number(x),
    y: Number(y),
    w: Number(w),
    h: Number(h),
  };
}

export function treeLineLabel(line: string): string | null {
  return parseTreeLine(line)?.label ?? null;
}

export const ELEMENT_BOXES: ElementBox[] = DESCRIBE_TREE.split("\n")
  .map(parseTreeLine)
  .filter((box): box is ElementBox => box !== null && box.role !== "Image");

const LAUNCH_OUTPUT = `{
  "launched": true,
  "bundleId": "com.swmansion.argentdocs.packing"
}
Screen after action: ${TMP}/611490000-1796922695646.png
--- Elements after action (describe) ---
${DESCRIBE_TREE}`;

export const COMMANDS: Command[] = [
  {
    id: "launch",
    title: "Open an app",
    command: "argent run launch-app --bundleId com.swmansion.argentdocs.packing",
    output: LAUNCH_OUTPUT,
    before: "home",
    after: "launch",
    clip: "launch",
  },
  {
    id: "describe",
    title: "Read the screen",
    command: "argent run describe | jq -r .description",
    output: `${DESCRIBE_TREE}\nScreen after action: ${TMP}/707304000-1796922916714.png`,
    before: "launch",
    after: "launch",
    boxes: true,
  },
  {
    id: "tap",
    title: "Tap by text",
    command: "argent e2e run open-charger",
    file: {
      path: ".argent/e2e/open-charger.yaml",
      yaml: "steps:\n  - tap: { text: Charger }\n  - await: { idle: true }",
    },
    output: `E2E test "open-charger"
  ✓  1 tap "Charger" (0.3s)
  ✓  2 idle (1.2s)

PASS (started on <UDID>) — 2 passed, 0 failed, 0 errored, 0 skipped (1.9s)`,
    before: "launch",
    after: "tap",
    clip: "tap",
  },
  {
    id: "type",
    title: "Type into a field",
    command: "argent e2e run add-item",
    file: {
      path: ".argent/e2e/add-item.yaml",
      yaml: "steps:\n  - type: { into: { id: new-item }, text: Snacks }\n  - await: { idle: true }",
    },
    output: `E2E test "add-item"
  ✓  1 type into id=new-item ← "Snacks" (1.3s)
  ✓  2 idle (0.9s)

PASS (started on <UDID>) — 2 passed, 0 failed, 0 errored, 0 skipped (2.5s)`,
    before: "back",
    after: "type",
    clip: "type",
  },
  {
    id: "dark",
    title: "Switch to dark mode",
    command: `argent run system-settings --settings-json '{"appearance":"dark"}'`,
    output: `{
  "settings": {
    "appearance": {
      "value": "dark",
      "previous": "light",
      "applies": "live"
    }
  },
  "restore": {
    "appearance": "light"
  }
}`,
    before: "type",
    after: "dark",
    clip: "dark",
  },
  {
    id: "screenshot",
    title: "Save a screenshot",
    command: "argent run screenshot --out ./screen.png",
    output: `Saved screenshot: ${TMP}/404854000-1796922731410.png\nWrote: ./screen.png`,
    before: "dark",
    after: "dark",
    shutter: true,
  },
  {
    id: "url",
    title: "Open a URL",
    command: "argent run open-url --url https://docs.swmansion.com/argent/docs/reference/cli/",
    output: `{
  "opened": true,
  "url": "https://docs.swmansion.com/argent/docs/reference/cli/",
  "note": "This is a web URL — it opens the native app only if an app installed on this device is verified for the link's domain (iOS Universal Links / Android App Links); otherwise it opens in the browser. On iOS simulators it may open in Safari even when the owning app is installed. To reliably open an installed app, use its custom scheme (scheme://path) or launch-app with its bundle id."
}
Screen after action: ${TMP}/568251000-1796922734594.png
--- Elements after action (describe) ---
Source: ax-service | Mode: flat | Frame: (x,y,w,h) [0,1]
  AXButton "Back" id="BackButton" (0.085,0.906,0.119,0.055)
  AXButton "More" id="MoreMenuButton" (0.796,0.906,0.119,0.055)
  AXButton id="PageFormatMenuButton" (0.234,0.911,0.1,0.046)
  AXTextField "Address" value="‎docs.swmansion.com" id="TabBarItemTitle" (0.338,0.922,0.329,0.023)
  AXButton "Close" id="StopButton" (0.7,0.922,0.044,0.023)`,
    before: "dark",
    after: "url",
    clip: "url",
  },
  {
    id: "tools",
    title: "List the tools",
    command: "argent tools",
    output: `  audio-input                             Set what apps in an iOS Simulator hear as microphone input: an audio file, a to…
  await-network-request                   Wait for an HTTP request or check for no match with \`absent: true\`. Requires a…
  await-screen-idle                       Block until the screen has rendered content and held it for minStableMs, or the…
  await-ui-element                        Block server-side until a UI element matches \`condition\` on the \`describe\` tree…
  boot-device                             Start a target device or app and wait until ready: iOS simulator, Android emula…
  button                                  Press a device hardware button (iOS simulator or physical device, Android emula…
  …
  screenshot                              Capture a PNG screenshot of the device screen.
  system-settings                         Read or change device-wide settings like dark mode or text size on a booted loc…
  …

94 tools. Run \`argent tools describe <name>\` for details.`,
  },
];

const PACK_COMMAND: Command = {
  id: "pack",
  title: "Flip a switch",
  command: "argent e2e run pack-it",
  file: {
    path: ".argent/e2e/pack-it.yaml",
    yaml: "steps:\n  - tap: { id: packed-switch }\n  - await: { idle: true }",
  },
  output: `E2E test "pack-it"
  ✓  1 tap id=packed-switch (0.3s)
  ⚠  2 idle (0.9s)
       ⚠ the screen settled, but a small part of it was still changing while it did — a spinner, a caret, a progress dot. If it is a loading spinner then the screen had not finished loading, and stillness cannot tell those apart: look at what is moving, and gate the next action on the element the loading produces rather than on this settle.

PASS (started on <UDID>) — 2 passed, 0 failed, 0 errored, 0 skipped, 1 warning (1.5s)`,
  before: "tap",
  after: "pack",
  clip: "pack",
};

const BACK_COMMAND: Command = {
  id: "back",
  title: "Go back",
  command: "argent e2e run go-back",
  file: {
    path: ".argent/e2e/go-back.yaml",
    yaml: "steps:\n  - tap: { id: BackButton }\n  - await: { idle: true }",
  },
  output: `E2E test "go-back"
  ✓  1 tap id=BackButton (0.3s)
  ✓  2 idle (1.2s)

PASS (started on <UDID>) — 2 passed, 0 failed, 0 errored, 0 skipped (1.8s)`,
  before: "pack",
  after: "back",
  clip: "back",
};

export function commandById(id: string): Command {
  const found = [...COMMANDS, PACK_COMMAND, BACK_COMMAND].find((command) => command.id === id);
  if (!found) {
    throw new Error(`Unknown playground command: ${id}`);
  }
  return found;
}
