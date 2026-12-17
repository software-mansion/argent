import { beforeEach, describe, expect, it, vi } from "vitest";

interface TouchCmd {
  type: "Down" | "Up";
  x: number;
  y: number;
}
const sent: TouchCmd[] = [];
vi.mock("../../src/utils/simulator-client", () => ({
  sendCommand: async (_api: unknown, cmd: TouchCmd) => {
    sent.push(cmd);
    return {};
  },
}));

const W = 1000;
const H = 2000;
let xml = "";
vi.mock("../../src/tools/describe/platforms/android", async (importOriginal) => {
  const { parseUiAutomatorDump } =
    await import("../../src/tools/describe/platforms/android/uiautomator-parser");
  return {
    ...(await importOriginal<object>()),
    describeAndroid: async () => ({
      source: "android-devtools",
      tree: parseUiAutomatorDump(xml, W, H),
    }),
  };
});

import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import { createGestureTapTool } from "../../src/tools/gesture-tap";
import { resetElementRefs } from "../../src/utils/element-refs";

const UDID = "emulator-5554";
const services = { simulatorServer: {} } as never;
const devtools = {
  getHierarchy: async () => ({ xml }),
  getScreenSize: async () => ({ width: W, height: H }),
};
const tool = createGestureTapTool({ resolveService: async () => devtools } as unknown as Registry);

function node(attrs: Record<string, string>, ...children: string[]): string {
  const a = Object.entries({ package: "com.acme.app", ...attrs })
    .map(([k, v]) => `${k}="${v}"`)
    .join(" ");
  return children.length === 0 ? `<node ${a} />` : `<node ${a}>${children.join("")}</node>`;
}

function show(...windows: string[]): void {
  xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${windows.join("")}</hierarchy>`;
}

function win(type: string, bounds: string, ...children: string[]): string {
  return node(
    {
      "class": "android.widget.FrameLayout",
      bounds,
      "window-type": type,
      "window-bounds": bounds,
      "window-region": bounds,
    },
    ...children
  );
}

const button = (text: string, bounds: string, order: string, ...children: string[]) =>
  node(
    {
      "class": "android.widget.Button",
      text,
      "clickable": "true",
      bounds,
      "drawing-order": order,
    },
    ...children
  );

async function errorCode(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run;
  } catch (err) {
    return getFailureSignal(err)?.error_code;
  }
  return undefined;
}

function downAt(): [number, number] {
  const down = sent.find((c) => c.type === "Down")!;
  return [down.x, down.y];
}

beforeEach(() => {
  sent.length = 0;
  resetElementRefs();
});

describe("gesture-tap on Android, by what takes the tap", () => {
  it("taps a floating button listed before the rows it is drawn over", async () => {
    show(
      win(
        "1",
        "[0,0][1000,2000]",
        button("Compose", "[700,1700][950,1850]", "2"),
        button("Mail 8", "[0,1650][1000,1900]", "1")
      )
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Compose" } });

    expect(downAt()).toEqual([expect.closeTo(0.825), expect.closeTo(0.8875)]);
  });

  it("taps a popup's item over the window below, and refuses a row the popup covers", async () => {
    show(
      win("1", "[0,400][1000,800]", button("Portugal", "[0,400][1000,600]", "1")),
      win(
        "1",
        "[0,0][1000,2000]",
        button("Row 2", "[0,400][1000,600]", "1"),
        button("Row 3", "[0,600][1000,800]", "2")
      )
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Portugal" } });
    expect(downAt()).toEqual([0.5, 0.25]);

    sent.length = 0;
    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Row 3" } }))
    ).toBe(FAILURE_CODES.ELEMENT_COVERED);
    expect(sent).toEqual([]);
  });

  it("taps a card beside the button inside it, not on the button", async () => {
    show(
      win(
        "1",
        "[0,0][1000,2000]",
        node(
          {
            "class": "android.view.View",
            "content-desc": "Order 123",
            "clickable": "true",
            "bounds": "[0,400][1000,800]",
            "drawing-order": "1",
          },
          button("Cancel order", "[300,550][700,650]", "1")
        )
      )
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Order 123" } });

    const [x, y] = downAt();
    expect(x > 0.3 && x < 0.7 && y > 0.275 && y < 0.325).toBe(false);
  });

  it("taps the part of a row that a search bar drawn over it leaves free", async () => {
    show(
      win(
        "1",
        "[0,0][1000,2000]",
        button("Display", "[0,1800][1000,2000]", "1"),
        button("Search", "[200,1750][800,1920]", "2")
      )
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Display" } });
    expect(downAt()).toEqual([0.5, expect.closeTo(0.98)]);

    sent.length = 0;
    show(
      win(
        "1",
        "[0,0][1000,2000]",
        button("Display", "[0,1800][1000,2000]", "1"),
        button("Search", "[0,1750][1000,2000]", "2")
      )
    );
    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Display" } }))
    ).toBe(FAILURE_CODES.ELEMENT_COVERED);
  });

  it("refuses a button the keyboard covers", async () => {
    show(
      win("2", "[0,1200][1000,2000]", button("q", "[0,1200][100,1300]", "1")),
      win("1", "[0,0][1000,2000]", button("Pay now", "[0,1700][1000,1850]", "1"))
    );

    expect(
      await errorCode(tool.execute(services, { udid: UDID, selector: { text: "Pay now" } }))
    ).toBe(FAILURE_CODES.ELEMENT_UNDER_KEYBOARD);
  });

  it("taps a key of the keyboard", async () => {
    show(
      win("2", "[0,1200][1000,2000]", button("Done", "[800,1800][1000,1900]", "1")),
      win("1", "[0,0][1000,2000]", button("Pay now", "[0,1700][1000,1850]", "1"))
    );

    await tool.execute(services, { udid: UDID, selector: { text: "Done" } });

    expect(downAt()).toEqual([0.9, 0.925]);
  });
});
