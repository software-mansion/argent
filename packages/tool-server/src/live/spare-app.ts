import { HiddenApp } from "./hidden-app";

/** Apps that start hidden without a window, a sound, or a question, and quit again as quietly. */
const STARTS_QUIETLY: ReadonlyMap<string, string> = new Map([
  ["Activity Monitor", "com.apple.ActivityMonitor"],
  ["AirPort Utility", "com.apple.airport.airportutility"],
  ["Audio MIDI Setup", "com.apple.audio.AudioMIDISetup"],
  ["Automator", "com.apple.Automator"],
  ["Boot Camp Assistant", "com.apple.bootcampassistant"],
  ["Calculator", "com.apple.calculator"],
  ["Calendar", "com.apple.iCal"],
  ["Chess", "com.apple.Chess"],
  ["ColorSync Utility", "com.apple.ColorSyncUtility"],
  ["Console", "com.apple.Console"],
  ["Contacts", "com.apple.AddressBook"],
  ["Dictionary", "com.apple.Dictionary"],
  ["Disk Utility", "com.apple.DiskUtility"],
  ["Font Book", "com.apple.FontBook"],
  ["Freeform", "com.apple.freeform"],
  ["Grapher", "com.apple.grapher"],
  ["Notes", "com.apple.Notes"],
  ["Passwords", "com.apple.Passwords"],
  ["Photos", "com.apple.Photos"],
  ["Preview", "com.apple.Preview"],
  ["Print Center", "com.apple.printcenter"],
  ["QuickTime Player", "com.apple.QuickTimePlayerX"],
  ["Reminders", "com.apple.reminders"],
  ["Script Editor", "com.apple.ScriptEditor2"],
  ["Shortcuts", "com.apple.shortcuts"],
  ["Stickies", "com.apple.Stickies"],
  ["System Settings", "com.apple.systempreferences"],
  ["TextEdit", "com.apple.TextEdit"],
  ["Tips", "com.apple.helpviewer"],
  ["VoiceOver Utility", "com.apple.VoiceOverUtility"],
]);

const QUIET_IDS: ReadonlySet<string> = new Set(STARTS_QUIETLY.values());

export const startsQuietly = (bundleId: string) => QUIET_IDS.has(bundleId);

const LONGEST_WAIT_MS = 20_000;

interface Hidden {
  start(): Promise<unknown>;
  quit(): Promise<void>;
}

/** The one app that the sentence in hand seems to need, started before the sentence is over. */
export class SpareApp {
  private app: Hidden | undefined;
  private timer: NodeJS.Timeout | undefined;
  private quitting: Promise<void> = Promise.resolve();
  private starting: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly known = STARTS_QUIETLY,
    private readonly hide: (bundleId: string) => Hidden = (bundleId) => new HiddenApp(bundleId)
  ) {}

  /** Starts the first of these apps that may start hidden, unless one was started already. */
  async start(names: readonly string[]): Promise<void> {
    const name = names.find((candidate) => this.known.has(candidate));
    if (this.app || !name) return;
    const app = this.hide(this.known.get(name)!);
    this.app = app;
    this.timer = setTimeout(() => void this.release(), LONGEST_WAIT_MS);
    this.starting = this.quitting.then(() => app.start());
    await this.starting;
  }

  /** Ends once the app that was asked for last has started. */
  hasStarted(): Promise<unknown> {
    return this.starting;
  }

  /** The sentence is over, or it means something else: quits the app if nobody has seen it. */
  release(): Promise<void> {
    clearTimeout(this.timer);
    const { app } = this;
    this.app = undefined;
    if (app) this.quitting = this.quitting.then(() => app.quit());
    return this.quitting;
  }
}
