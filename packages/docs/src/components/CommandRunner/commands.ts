export type Clip = "launch" | "tap" | "type" | "dark" | "url";

export type Frame = Clip | "home" | "packed";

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
  shutter?: boolean;
};

export const COMMANDS: Command[] = [
  {
    id: "launch",
    title: "Open an app",
    command: "argent run launch-app --bundleId com.swmansion.argentdocs.packing",
    output: `{
  "launched": true,
  "bundleId": "com.swmansion.argentdocs.packing"
}`,
    before: "home",
    after: "launch",
    clip: "launch",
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
  ✓  1 tap "Charger" (1.4s)
  ✓  2 idle (1.2s)

PASS (started on <UDID>) — 2 passed, 0 failed, 0 errored, 0 skipped (3.1s)`,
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
  ✓  2 idle (1.0s)

PASS (started on <UDID>) — 2 passed, 0 failed, 0 errored, 0 skipped (3.0s)`,
    before: "packed",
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
    output: `Saved screenshot: /var/folders/…/media/940778000-1796929183952.png
Wrote: ./screen.png`,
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
}`,
    before: "dark",
    after: "url",
    clip: "url",
  },
];
