import { describe, expect, it } from "vitest";
import { xcuiTestSourceToSnapshot } from "../src/tools/describe/platforms/webdriver";

const source = `<?xml version="1.0" encoding="UTF-8"?>
<AppiumAUT>
  <XCUIElementTypeApplication name="Settings" label="Settings" visible="true" x="0" y="0" width="466" height="678">
    <XCUIElementTypeOther visible="false" x="0" y="0" width="466" height="678">
      <XCUIElementTypeCell visible="false" x="20" y="300" width="362" height="52">
        <XCUIElementTypeStaticText name="General" label="General" visible="false" x="60" y="310" width="80" height="30"/>
      </XCUIElementTypeCell>
      <XCUIElementTypeCell visible="false" x="20" y="-900" width="362" height="52">
        <XCUIElementTypeStaticText name="Off screen" label="Off screen" visible="false" x="60" y="-890" width="80" height="30"/>
      </XCUIElementTypeCell>
    </XCUIElementTypeOther>
  </XCUIElementTypeApplication>
</AppiumAUT>`;

describe("xcuiTestSourceToSnapshot", () => {
  it("keeps on-screen elements that XCUITest reports as not visible", () => {
    const labels = xcuiTestSourceToSnapshot(source, { width: 466, height: 678 }).map(
      (node) => node.label
    );
    expect(labels).toContain("General");
    expect(labels).not.toContain("Off screen");
  });

  it("measures an app narrower than the screen against the screen, which the screenshot shows", () => {
    const [root] = xcuiTestSourceToSnapshot(source, { width: 600, height: 678 });
    expect(root?.rect).toEqual({ x: 0, y: 0, width: 600, height: 678 });
  });
});
