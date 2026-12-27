import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TIMEOUT_MS = 2_000;
const APPEARS_MS = 2_000;
const QUITS_MS = 2_000;
const POLL_MS = 50;

/** Asks an app to quit, as its menu does, unless it shows by now. */
const QUIT_IF_HIDDEN = `function run([pid]) {
  ObjC.import("AppKit");
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
  if (!app.isNil() && app.hidden && !app.active) app.terminate;
}`;

export interface Mac {
  /** Runs a command and gives its output, or nothing when it fails. */
  run(command: string, args: string[]): Promise<string>;
  /** Calls back when the app comes to the front, or when nobody can tell any more. */
  onFront(bundleId: string, shown: () => void): { stop(): void };
}

export const thisMac: Mac = {
  run: (command, args) =>
    execFileAsync(command, args, { timeout: TIMEOUT_MS }).then(
      ({ stdout }) => stdout.trim(),
      () => ""
    ),
  onFront(bundleId, shown) {
    const listener = spawn("lsappinfo", ["listen", "+becameFrontmost", "forever"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    listener.on("error", shown);
    listener.on("exit", shown);
    createInterface({ input: listener.stdout }).on("line", (line) => {
      if (line.includes(`"${bundleId}"`)) shown();
    });
    return { stop: () => void listener.kill() };
  },
};

/** An app started without a window and without the focus, so that `open` only has to show it. */
export class HiddenApp {
  private starting: Promise<boolean> | undefined;
  private startedPid = "";
  private wasShown = false;
  private watch: { stop(): void } | undefined;

  constructor(
    private readonly bundleId: string,
    private readonly mac: Mac = thisMac,
    private readonly launch: () => Promise<unknown> = () =>
      mac.run("open", ["-g", "-j", "-b", bundleId])
  ) {}

  /** Tells whether this started the app, and it didn't run already. */
  start(): Promise<boolean> {
    this.starting ??= this.startOnce();
    return this.starting;
  }

  private async startOnce(): Promise<boolean> {
    if (await this.pid()) return false;
    this.watch = this.mac.onFront(this.bundleId, () => (this.wasShown = true));
    await this.launch();
    this.startedPid = await this.pidOnceStarted();
    return this.startedPid !== "";
  }

  private async pidOnceStarted(): Promise<string> {
    const giveUpAt = Date.now() + APPEARS_MS;
    let pid = await this.pid();
    while (!pid && Date.now() < giveUpAt) {
      await sleep(POLL_MS);
      pid = await this.pid();
    }
    return pid;
  }

  /** The app is the user's from now on. */
  leaveOpen(): void {
    this.watch?.stop();
  }

  /** Quits the app that `start` started, unless anybody has seen it since. */
  async quit(): Promise<void> {
    await this.starting;
    const mayQuit = this.startedPid !== "" && !this.wasShown;
    this.watch?.stop();
    if (mayQuit && this.startedPid === (await this.pid())) {
      await this.mac.run("osascript", ["-l", "JavaScript", "-e", QUIT_IF_HIDDEN, this.startedPid]);
      await this.isGone();
    }
  }

  /** An app that is still quitting can't be opened. */
  private async isGone(): Promise<void> {
    const giveUpAt = Date.now() + QUITS_MS;
    while (Date.now() < giveUpAt && (await this.pid()) === this.startedPid) await sleep(POLL_MS);
  }

  private async pid(): Promise<string> {
    const info = await this.mac.run("lsappinfo", ["info", "-only", "pid", this.bundleId]);
    return /pid"?\s*=\s*(\d+)/.exec(info)?.[1] ?? "";
  }
}
