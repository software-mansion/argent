import { describe, it, expect } from "vitest";
import { similarPackages } from "../src/tools/launch-app/platforms/similar-packages";

// Launcher apps of an API 37 Google Play emulator image.
const INSTALLED = [
  "com.android.camera2",
  "com.android.chrome",
  "com.android.settings",
  "com.android.vending",
  "com.google.android.apps.docs",
  "com.google.android.apps.maps",
  "com.google.android.apps.messaging",
  "com.google.android.apps.photos",
  "com.google.android.apps.youtube.music",
  "com.google.android.calendar",
  "com.google.android.contacts",
  "com.google.android.deskclock",
  "com.google.android.dialer",
  "com.google.android.gm",
  "com.google.android.youtube",
  "com.android.stk",
  "com.google.android.apps.bard",
  "com.google.android.apps.safetyhub",
  "com.google.android.documentsui",
  "com.google.android.googlequicksearchbox",
];

describe("similarPackages", () => {
  it.each([
    ["com.android.contacts", "com.google.android.contacts"],
    ["com.android.setting", "com.android.settings"],
    ["com.android.deskclock", "com.google.android.deskclock"],
    ["com.android.clock", "com.google.android.deskclock"],
    ["com.android.calendar", "com.google.android.calendar"],
    ["Contacts", "com.google.android.contacts"],
  ])("ranks the installed app first for %s", (requested, expected) => {
    expect(similarPackages(requested, INSTALLED)[0]).toBe(expected);
  });

  it("returns at most five ids", () => {
    expect(similarPackages("com.example.app", INSTALLED)).toHaveLength(5);
  });
});
