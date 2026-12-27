import { describe, expect, it } from "vitest";
import { HiddenApp, type Mac } from "../src/live/hidden-app";
import { SpareApp } from "../src/live/spare-app";

function settingsOnMac({ pid = "" } = {}) {
  const state = { pid, commands: [] as string[], show: () => {}, isWatched: false };
  const mac: Mac = {
    async run(command, args) {
      if (command === "lsappinfo") return state.pid && `"pid"=${state.pid}`;
      state.commands.push(
        command === "open" ? [command, ...args].join(" ") : `quit ${args.at(-1)}`
      );
      state.pid = command === "open" ? "42" : "";
      return "";
    },
    onFront(_bundleId, shown) {
      state.show = shown;
      state.isWatched = true;
      return { stop: () => (state.isWatched = false) };
    },
  };
  return { state, mac, settings: new HiddenApp(SETTINGS, mac) };
}

const SETTINGS = "com.apple.systempreferences";
const START = "open -g -j -b com.apple.systempreferences";

describe("an app behind the scenes", () => {
  it("quits the app that it started", async () => {
    const { state, settings } = settingsOnMac();
    await settings.start();
    await settings.quit();
    expect(state.commands).toEqual([START, "quit 42"]);
    expect(state.isWatched).toBe(false);
  });

  it("quits the app when the end comes during the start", async () => {
    const { state, settings } = settingsOnMac();
    void settings.start();
    await settings.quit();
    expect(state.commands).toEqual([START, "quit 42"]);
  });

  it("quits an app whose process shows up a moment after the request", async () => {
    const { state, mac } = settingsOnMac();
    const settings = new HiddenApp(SETTINGS, mac, async () => {
      setTimeout(() => (state.pid = "42"), 80);
    });
    expect(await settings.start()).toBe(true);
    await settings.quit();
    expect(state.commands).toEqual(["quit 42"]);
  });

  it("leaves an app alone that ran before", async () => {
    const { state, settings } = settingsOnMac({ pid: "7" });
    await settings.start();
    await settings.quit();
    expect(state.commands).toEqual([]);
  });

  it("leaves the app open once it was shown", async () => {
    const { state, settings } = settingsOnMac();
    await settings.start();
    state.show();
    await settings.quit();
    expect(state.commands).toEqual([START]);
  });

  it("leaves an app alone that the user started again", async () => {
    const { state, settings } = settingsOnMac();
    await settings.start();
    state.pid = "43";
    await settings.quit();
    expect(state.commands).toEqual([START]);
  });
});

describe("the app that a sentence seems to need", () => {
  function spareApps() {
    const log: string[] = [];
    const known = new Map([
      ["Notes", "notes"],
      ["Maps", "maps"],
    ]);
    const spare = new SpareApp(known, (id) => ({
      start: async () => void log.push(`start ${id}`),
      quit: async () => void log.push(`quit ${id}`),
    }));
    return { log, spare };
  }

  it("is one at most, and only one that starts quietly", async () => {
    const { log, spare } = spareApps();
    await spare.start(["FaceTime"]);
    await spare.start(["FaceTime", "Notes"]);
    await spare.start(["Maps"]);
    expect(log).toEqual(["start notes"]);
  });

  it("tells when it has started", async () => {
    const { log, spare } = spareApps();
    void spare.start(["Notes"]);
    await spare.hasStarted();
    expect(log).toEqual(["start notes"]);
  });

  it("is gone before the next one starts", async () => {
    const { log, spare } = spareApps();
    await spare.start(["Notes"]);
    void spare.release();
    await spare.start(["Notes"]);
    expect(log).toEqual(["start notes", "quit notes", "start notes"]);
  });
});
