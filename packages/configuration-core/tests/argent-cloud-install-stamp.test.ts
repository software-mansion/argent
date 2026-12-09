/**
 * The tool-server loads `argent-cloud` again only when its install on disk
 * changed, so the stamp must stay the same while nothing is reinstalled.
 */
import { describe, expect, it } from "vitest";
import { argentCloudInstallStamp } from "../src/argent-cloud.js";

describe("argentCloudInstallStamp", () => {
  it("stays the same while nothing is reinstalled, and covers every platform package", () => {
    const stamp = argentCloudInstallStamp();
    expect(stamp).toMatch(/^\d+:[\d.]+(\|(\d+:[\d.]+|missing))+$/);
    expect(argentCloudInstallStamp()).toBe(stamp);
  });
});
