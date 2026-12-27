import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacosAppApi } from "../src/blueprints/macos-app";
import { createMacRunTool } from "../src/tools/mac-run";
import { typedDate } from "../src/tools/mac-run/date-field";
import { forgetLastMacApp } from "../src/tools/mac-run/run";
import { resetMacosDesktopState } from "../src/utils/macos-desktop-screen";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import { notesTree, type NotesState } from "./helpers/macos-desktop-fixture";
import { axNode, rect } from "./helpers/macos-tree-fixture";
import {
  MAC_BUNDLE_ID,
  errorOf,
  fakeMacosApp,
  macosToolRegistry,
} from "./helpers/macos-input-fake";

const mac = vi.hoisted(() => ({
  assertMacCanBeDriven: vi.fn(async () => {}),
  openOnMac: vi.fn(async () => ({
    bundleId: "com.example.Probe",
    name: "Notes",
    path: "/Applications/Notes.app",
    started: false,
    lazyTree: false,
  })),
  findInstalledMacosApp: vi.fn(async (name: string) => ({
    bundleId: `com.example.${name}`,
    name,
    path: `/Applications/${name}.app`,
  })),
  macosDesktopWindowAppears: vi.fn(async () => true),
  startMacosAppBehind: vi.fn(async () => true),
}));

vi.mock("../src/utils/macos-desktop", async (original) => ({
  ...(await original<object>()),
  ...mac,
}));

useMacosAppsFlag();

interface Screen extends NotesState {
  alert?: { text: string; buttons: string[] };
  otherInFront?: string;
  hasNoWindow?: boolean;
}

function notesScript(screen: Screen = {}, handlers: Parameters<typeof fakeMacosApp>[0] = {}) {
  const fake = fakeMacosApp({
    "Accessibility.getTree": () =>
      screen.hasNoWindow
        ? { source: "accessibility", outOfProcess: true, minimized: true, windows: [] }
        : notesTree(screen),
    "App.state": () => ({
      alert: screen.alert ?? null,
      otherInFront: screen.otherInFront ?? null,
      document: null,
    }),
    "Input.textFocus": () => ({ takesText: true, role: "AXTextArea", element: 1 }),
    "Element.act": () => ({ found: true, performed: null, center: { x: 0.3, y: 0.3 } }),
    ...handlers,
  });
  const app = fake.app as MacosAppApi & { outOfProcess?: () => boolean };
  app.outOfProcess = () => true;
  expect(app.bundleId).toBe(MAC_BUNDLE_ID);
  const { registry } = macosToolRegistry(app, (toolRegistry) => [createMacRunTool(toolRegistry)]);
  const run = async (...steps: string[]) => {
    const { report } = await registry.invokeTool<{ report: string }>("mac-run", {
      script: steps.join("\n"),
    });
    return report;
  };
  const sent = (method: string) => fake.calls.filter((call) => call.method === method);
  return { run, sent };
}

beforeEach(() => {
  vi.clearAllMocks();
  mac.assertMacCanBeDriven.mockImplementation(async () => {});
  resetMacosDesktopState();
  forgetLastMacApp();
});

describe("mac-run on a locked Mac", () => {
  const refuse = async () => {
    throw new Error("The Mac's screen is locked, so nothing was sent to any app.");
  };

  it("refuses before the first step and starts no app", async () => {
    mac.assertMacCanBeDriven.mockImplementation(refuse);
    const { run } = notesScript();
    expect((await errorOf(run("open Notes", "open Calculator")))?.message).toContain("locked");
    expect(mac.openOnMac).not.toHaveBeenCalled();
    expect(mac.startMacosAppBehind).not.toHaveBeenCalled();
  });

  it("names the lock as the reason of a step that fails after it, also of an optional one", async () => {
    const { run, sent } = notesScript(
      {},
      {
        "Input.key": () => {
          mac.assertMacCanBeDriven.mockImplementation(refuse);
          throw new Error("no answer");
        },
      }
    );
    const report = await run("open Notes", "key command+n | optional", "type milk");
    expect(report).toMatch(/^Step 2 of 3 .*screen is locked/);
    expect(sent("Input.typeText")).toEqual([]);
  });
});

describe("what mac-run tells at the end", () => {
  it("does not call a script done that ends on an app without a window", async () => {
    const { run } = notesScript({ hasNoWindow: true });
    const report = await run("open Notes");
    expect(report).toContain("Not done yet: Notes has opened no window");
  });

  it("looks at a picture after a script that only opens it, whatever an expect proved", async () => {
    const photo = {
      source: "accessibility",
      outOfProcess: true,
      windows: [
        {
          number: 0,
          kind: "window",
          root: axNode("AXWindow", rect(0, 0, 1, 1), { title: "chart.png" }, [
            axNode("AXScrollArea", rect(0, 0.1, 1, 0.9), { focused: true }, [
              axNode("AXTextArea", rect(0.1, 0.8, 0.1, 0.05), { value: "Jan", enabled: false }),
              axNode("AXTextArea", rect(0.3, 0.8, 0.1, 0.05), { value: "Feb", enabled: false }),
            ]),
          ]),
        },
      ],
    };
    const noImage = () => {
      throw new Error("no image in this test");
    };
    const { run, sent } = notesScript(
      {},
      { "Accessibility.getTree": () => photo, "Screenshot.capture": noImage }
    );
    await run("open Notes", "key command+0", "expect chart.png");
    expect(sent("Screenshot.capture")).toHaveLength(0);
    await run("open Notes", "expect chart.png");
    expect(sent("Screenshot.capture")).toHaveLength(1);
  });
});

describe("the picture at the end", () => {
  const image = () => ({
    base64: Buffer.from("jpeg").toString("base64"),
    width: 900,
    height: 600,
    frame: { x: 0, y: 0, width: 900, height: 600 },
  });
  const withPictures = () =>
    notesScript(
      {},
      {
        "Screenshot.capture": image,
        "Window.frame": () => image().frame,
        "Input.click": () => ({}),
      }
    );

  it("is taken when a step before the one that asks for it fails", async () => {
    const { run, sent } = withPictures();
    const report = await run("open Notes", "wait Level 2 | timeout 0.1", "screenshot");
    expect(report).toMatch(/^Step 2 of 3 .*nothing on the screen matches/);
    expect(sent("Screenshot.capture")).toHaveLength(1);
  });

  it("tells the helper which click on a point has one elsewhere right after it", async () => {
    const { run, sent } = withPictures();
    const points = ["[10, 10]", "[20, 20]", "[20, 20]"];
    await run("open Notes", "screenshot", ...points.map((point) => `click ${point}`));
    expect(sent("Input.click").map(({ params }) => Boolean(params.clickFollows))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("comes soon when a clicked point does not lead to what the script waits for", async () => {
    const { run } = withPictures();
    const started = Date.now();
    await run("open Notes", "screenshot", "click [10, 10]", "wait Level 2 | timeout 4");
    expect(Date.now() - started).toBeLessThan(2_300);
  });

  it("shows what clicks on points did, once no later step looks", async () => {
    const { run, sent } = withPictures();
    await run("open Notes", "screenshot", "click [10, 10]", "click [20, 20]");
    expect(sent("Screenshot.capture")).toHaveLength(2);
    await run("open Notes", "screenshot", "click [10, 10]", "expect Buy milk");
    expect(sent("Screenshot.capture")).toHaveLength(3);
  });

  it("gives points to a later script that opens the same app again", async () => {
    const { run, sent } = withPictures();
    await run("open Notes", "screenshot");
    expect(await run("open Notes", "click [10, 10]")).toMatch(/^Done/);
    expect(sent("Input.click")).toHaveLength(1);
  });
});

describe("a weaker match on a screen that hides more", () => {
  it("gives way to the exact text further down", async () => {
    const screen: Screen = { noteTitles: ["Report draft"], scrolledOutNotes: 30 };
    const { run, sent } = notesScript(screen, {
      "Element.reveal": () => {
        screen.noteTitles = ["Report"];
        return { found: true, performed: "AXScrollToVisible" };
      },
    });
    await run("open Notes", "click Report");
    expect(sent("Element.reveal").map(({ params }) => params)).toEqual([
      expect.objectContaining({ text: "Report", exact: true }),
    ]);
    expect(sent("Element.act").at(-1)?.params.label).toBe("Report");
  });

  it("gives way to the only button whose name goes on after the text", async () => {
    const sentence = axNode("AXStaticText", rect(0.1, 0.1, 0.8, 0.05), {
      value: "Decide which apps may use the camera.",
    });
    const button = axNode("AXButton", rect(0.1, 0.8, 0.8, 0.05), { title: "Camera, 0" });
    let isScrolled = false;
    const { run, sent } = notesScript(
      {},
      {
        "Accessibility.getTree": () => {
          const shown = isScrolled ? [sentence, button] : [sentence];
          return windowWith(
            axNode("AXWebArea", rect(0, 0, 1, 1), { title: "Page", element: 4 }, shown)
          );
        },
        "Element.reveal": ({ mayGoOn }) => {
          isScrolled = mayGoOn === true;
          return isScrolled ? { found: true, goesOn: "Camera, 0" } : { found: false };
        },
      }
    );
    const report = await run("open Notes", "click Camera");
    expect(sent("Element.act").at(-1)?.params.label).toBe("Camera, 0");
    expect(report).toContain('took button "Camera, 0"');
  });
});

const windowNamed = (title: string, ...children: ReturnType<typeof axNode>[]) => ({
  source: "accessibility",
  outOfProcess: true,
  windows: [
    {
      number: 0,
      kind: "window",
      root: axNode("AXWindow", rect(0, 0, 1, 1), { title }, children),
    },
  ],
});
const windowWith = (...children: ReturnType<typeof axNode>[]) => windowNamed("Main", ...children);

describe("a page that opens some time after the click", () => {
  const address = (value: string) =>
    axNode("AXTextField", rect(0.3, 0, 0.4, 0.05), { title: "Address", value });
  const page = (element: number, title: string, link: string) =>
    axNode("AXWebArea", rect(0, 0.1, 1, 0.9), { title, element }, [
      axNode("AXLink", rect(0.1, 0.2, 0.2, 0.05), { title: link }),
    ]);

  function browser(openMs: number) {
    let clickedAt = 0;
    const tree = () => {
      const isOpen = clickedAt > 0 && Date.now() - clickedAt > openMs;
      return isOpen
        ? windowWith(address("lakes.example/north"), page(9, "North", "Northern lakes"))
        : windowWith(address("lakes.example"), page(4, "Lakes", "Northern lakes"));
    };
    return notesScript(
      {},
      {
        "Accessibility.getTree": tree,
        "Input.click": () => {
          clickedAt ||= Date.now();
          return {};
        },
      }
    );
  }

  it("is what the next check looks at, not the link that was clicked", async () => {
    const { run } = browser(400);
    const report = await run("open Notes", "click Northern lakes", "expect Northern lakes");
    expect(report).toMatch(/^Done/);
    expect(report).toContain('web "North"');
  });

  it("is what the report shows, so that its refs hold", async () => {
    const { run } = browser(400);
    expect(await run("open Notes", "click Northern lakes")).toContain('web "North"');
  });

  it("is not proven by the address field, unless the check names an address", async () => {
    const { run } = browser(0);
    expect(await run("open Notes", "expect lakes | timeout 0.1")).toMatch(/^Done/);
    expect(await run("open Notes", "expect example | timeout 0.1")).toMatch(/^Step 2 of 2/);
    expect(await run("open Notes", "expect lakes.example | timeout 0.1")).toMatch(/^Done/);
  });
});

describe("a page that Safari takes a while to load", () => {
  const IS_LOADED = "BrowserView?IsPageLoaded";
  const address = () => axNode("AXTextField", rect(0.3, 0, 0.4, 0.05), { title: "Address" });
  const back = () =>
    axNode("AXButton", rect(0, 0, 0.1, 0.05), { title: "Go back", identifier: "BackButton" });
  const view = (isLoaded: boolean, element: number, title: string) =>
    axNode("AXGroup", rect(0, 0.1, 1, 0.9), { identifier: `${IS_LOADED}=${isLoaded}` }, [
      axNode("AXWebArea", rect(0, 0.1, 1, 0.9), { title, element }, [
        axNode("AXLink", rect(0.1, 0.2, 0.2, 0.05), { title: "Next lake" }),
        axNode("AXButton", rect(0.1, 0.5, 0.2, 0.05), { title: "Drop draft", element: 70 }),
        axNode("AXStaticText", rect(0.1, 0.6, 0.2, 0.05), { value: `Only on ${title}` }),
      ]),
    ]);

  interface Loading {
    /** Whether the page before was loaded at the click. */
    isOldLoaded?: boolean;
    /** How long the browser loads after the click on the link. */
    loadMs: number;
    /** How long after the click it shows that, once a page that was still loading has ended. */
    signMs?: number;
    /** Whether another page shows after that, unlike after a download. */
    opens?: boolean;
    /** The step that opens the page, in place of the click on the link. */
    by?: string;
    /** The step after it. */
    then?: string;
  }

  /** The pages that got the click on "Drop draft" which follows the one on the link, and the report. */
  async function dropAfterLink(loading: Loading) {
    const { isOldLoaded = true, loadMs, opens = true, by = "click Next lake" } = loading;
    const { signMs = 0 } = loading;
    const { then = "click Drop draft" } = loading;
    let clickedAt = 0;
    let passedMs = 0;
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + passedMs);
    const isLoading = () => clickedAt > 0 && Date.now() - clickedAt < loadMs;
    const isOpen = () => clickedAt > 0 && opens && !isLoading();
    const dropped: string[] = [];
    const leave = () => {
      clickedAt ||= Date.now();
      return {};
    };
    const press = ({ label }: Record<string, unknown>) => {
      if (by === `click ${label}`) leave();
      if (label === "Drop draft") dropped.push(isOpen() ? "North" : "Lakes");
      return { found: true, performed: "AXPress", center: { x: 0.2, y: 0.2 } };
    };
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () => {
          if (isLoading() && Date.now() - clickedAt >= signMs) passedMs += 250;
          const hasEnded = isOldLoaded || dropped.length > 0 || (signMs > 0 && clickedAt > 0);
          const isLoaded = hasEnded && !(isLoading() && Date.now() - clickedAt >= signMs);
          const shown = isOpen() ? view(true, 9, "North") : view(isLoaded, 4, "Lakes");
          const window = windowNamed(isOpen() ? "North" : "Lakes", back(), address(), shown);
          const isOnItsWay = isLoading() && Date.now() - clickedAt >= signMs;
          return { ...window, pageUnfinished: !hasEnded && !isOnItsWay && !isOpen() };
        },
        "Element.act": press,
        "Input.key": leave,
        "Input.typeText": ({ text }) => (String(text).endsWith("\n") ? leave() : {}),
      }
    );
    try {
      return { report: await run("open Notes", by, then), dropped };
    } finally {
      clock.mockRestore();
    }
  }

  it.each(["click Next lake", "click Go back", "key return", "type lakes.example/north\\n"])(
    "is what a click with a name on both pages goes to, after %s",
    async (by) => {
      expect((await dropAfterLink({ loadMs: 3_000, by })).dropped).toEqual(["North"]);
    }
  );

  it.each([
    ["still loads", { loadMs: 3_000 }],
    ["still loads, by a Return", { loadMs: 3_000, by: "key return" }],
    ["ends its own load just after it", { loadMs: 3_000, signMs: 80 }],
  ])("is what the click goes to when the page of the link %s", async (_, loading) => {
    const { dropped } = await dropAfterLink({ isOldLoaded: false, ...loading });
    expect(dropped).toEqual(["North"]);
  });

  it("fails the click when it never comes, and presses nothing on the old one", async () => {
    const { report, dropped } = await dropAfterLink({ loadMs: Infinity });
    expect(report).toContain("the page is still loading");
    expect(dropped).toEqual([]);
  });

  it("can still be stopped with Escape when it never comes", async () => {
    const { report } = await dropAfterLink({ loadMs: Infinity, then: "key escape" });
    expect(report).toMatch(/^Done/);
  });

  it.each(["expect Only on Lakes", "read Only on Lakes"])(
    "does not take the text of the old one for its own: %s",
    async (then) => {
      const { report } = await dropAfterLink({ loadMs: Infinity, then });
      expect(report).toContain("the page is still loading");
    }
  );

  it.each([
    ["a download has begun", { loadMs: 700, opens: false }],
    ["a Return has opened nothing", { by: "key return", loadMs: 0, opens: false }],
  ])("does not keep the click from the old page once %s", async (_, loading) => {
    const { dropped } = await dropAfterLink(loading);
    expect(dropped).toEqual(["Lakes"]);
  });

  it("does not fail the click when the old page was loading all along", async () => {
    const { report, dropped } = await dropAfterLink({
      isOldLoaded: false,
      loadMs: 0,
      opens: false,
    });
    expect(report).toMatch(/^Done/);
    expect(dropped).toEqual(["Lakes"]);
  });
});

describe("a sheet over the window", () => {
  const ok = () => axNode("AXButton", rect(0.4, 0.3, 0.1, 0.05), { title: "OK" });
  const sheet = (...inside: ReturnType<typeof axNode>[]) =>
    axNode("AXSheet", rect(0.3, 0.1, 0.4, 0.3), { element: 7 }, [ok(), ...inside]);
  const body = () => axNode("AXTextArea", rect(0, 0.1, 1, 0.9), { value: "Agenda" });

  it("has closed after its button before the next text goes out", async () => {
    let pressedAt = 0;
    const isOpen = () => pressedAt === 0 || Date.now() - pressedAt < 300;
    const typedWhileOpen: boolean[] = [];
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () => windowWith(body(), ...(isOpen() ? [sheet()] : [])),
        "Element.act": () => {
          pressedAt ||= Date.now();
          return { found: true, performed: "AXPress", center: { x: 0.4, y: 0.3 } };
        },
        "Input.typeText": () => {
          typedWhileOpen.push(isOpen());
          return {};
        },
      }
    );
    await run("open Notes", "click OK", "type milk");
    expect(typedWhileOpen).toEqual([false]);
  });

  it("takes no text without a field in it", async () => {
    const { run, sent } = notesScript(
      {},
      { "Input.textFocus": () => ({ takesText: false, role: "AXSheet", element: 7 }) }
    );
    expect(await run("open Notes", "type milk")).toContain("answer the dialog first");
    expect(sent("Input.typeText")).toEqual([]);
  });

  it("is named by a wait for what it keeps from showing", async () => {
    const question = { text: "Allow this?", buttons: ["OK"] };
    const { run } = notesScript(
      { alert: question },
      { "Accessibility.getTree": () => windowWith(body(), sheet()) }
    );
    expect(await run("open Notes", "wait Results")).toContain(
      'an alert is open, "Allow this?" (OK)'
    );
  });
});

describe("a step that did nothing", () => {
  it("is told why it was skipped", async () => {
    const report = await notesScript().run("open Notes", "click [5, 5] | optional");
    expect(report).toMatch(/skipped, \[5, 5\] is a point in a screenshot, and none of Notes/);
  });

  it("is told of a chord that the app does not react to, and of no other", async () => {
    const screen: Screen = {};
    const { run } = notesScript(screen, {
      "Input.key": ({ text }) => {
        if (text === "n") screen.sheet = true;
        return { reacted: false };
      },
    });
    const report = await run(
      "open Notes",
      "key command+j",
      "key command+a",
      "key command+down",
      "key command+n"
    );
    expect(report).toContain('2 key "command+j": nothing in the app changed after it');
    expect(report.match(/nothing in the app changed/g)).toHaveLength(1);
  });
});

describe("a date field", () => {
  it.each([
    ["05062027", "11/14/2023", "05/06/2027"],
    ["20270506", "2023-11-14", "2027-05-06"],
    ["050627", "11/14/23", "05/06/27"],
    ["745PM", "10:13 PM", "7:45PM"],
    ["5/6/2027", "11/14/2023", "5/6/2027"],
    ["12", "11/14/2023", "12"],
  ])("gets %s, over %s, as %s", (text, value, typed) => {
    expect(typedDate(text, value, { role: "AXDateTimeArea" })).toBe(typed);
  });

  it.each(["745 AM", "7:45AM", "7:45 AM"])("of a web page gets %s as 7:45:AM", (text) => {
    expect(typedDate(text, "0:0 PM", { role: "AXIncrementor" })).toBe("7:45:AM");
  });

  it("is read back once the text is in", async () => {
    let value = "2023-11-14";
    const { run } = notesScript(
      {},
      {
        "Input.textFocus": () => ({
          takesText: false,
          role: "AXDateTimeArea",
          dateFormat: "MM/dd/y",
          value,
        }),
        "Input.typeText": ({ text }) => {
          const [month, day, year] = (text as string).split("/");
          value = `${year}-${month}-${day}`;
          return {};
        },
      }
    );
    expect(await run("open Notes", "type 20270506")).toContain('it shows "2027-05-06" now');
  });

  it("of a web page gets each number in the segment that it is for", async () => {
    const typed = ["", "", ""];
    let at = 0;
    const segment = (title: string, index: number) =>
      axNode("AXIncrementor", rect(0.1 * index, 0.2, 0.1, 0.05), {
        title,
        value: String(Number(typed[index])),
        focused: at === index,
      });
    const field = () =>
      axNode("AXDateTimeArea", rect(0, 0.2, 0.3, 0.05), { title: "Arrival" }, [
        segment("month", 0),
        segment("day", 1),
        segment("year", 2),
      ]);
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () => windowWith(field()),
        "Input.textFocus": () => ({ takesText: false, role: "AXIncrementor", element: at }),
        "Input.key": ({ key, text }) => {
          if (key === "arrow-right") at++;
          if (text) typed[at] += text as string;
          return {};
        },
      }
    );
    expect(await run("open Notes", "type 20270506")).toContain('it shows "5/6/2027" now');
    expect(typed).toEqual(["05", "06", "2027"]);
  });

  const segmentOfTime = (tree: () => ReturnType<typeof axNode>) =>
    notesScript(
      {},
      {
        "Accessibility.getTree": () => windowWith(tree()),
        "Input.textFocus": () => ({ takesText: false, role: "AXIncrementor", value: "2" }),
        "Input.typeText": () => ({}),
      }
    );
  const halfOfDay = (value: string, focused: boolean) =>
    axNode("AXIncrementor", rect(0.3, 0.2, 0.1, 0.05), { title: "AM/PM Start", value, focused });

  it("of a web page gets nothing when none of its segments tells that it has the focus", async () => {
    const { run } = segmentOfTime(() =>
      axNode("AXDateTimeArea", rect(0, 0.2, 0.4, 0.05), { title: "Start" }, [halfOfDay("2", false)])
    );
    expect(await run("open Notes", "type 10:30 AM")).toContain(
      "does not tell what it shows, so nothing was typed"
    );
  });

  it("of a web page that kept its value fails, and quotes the text as it was asked for", async () => {
    const part = (title: string, value: string) =>
      axNode("AXIncrementor", rect(0.1, 0.2, 0.1, 0.05), { title, value });
    const { run } = segmentOfTime(() =>
      axNode("AXDateTimeArea", rect(0, 0.2, 0.4, 0.05), { title: "Start" }, [
        part("Hours Start", "1"),
        part("Minutes Start", "10"),
        halfOfDay("PM", true),
      ])
    );
    const reply = await run("open Notes", "type 10:30 AM");
    expect(reply).toContain('did not take the typed "10:30 AM" and still shows "1:10 PM"');
  });
});

describe("a control that is not ready", () => {
  it("is pressed once it is enabled", async () => {
    const started = Date.now();
    const isEnabled = () => Date.now() - started > 400;
    const button = () => {
      const [frame, title] = [rect(0.1, 0.2, 0.1, 0.05), "Continue"];
      return axNode("AXButton", frame, { title, enabled: isEnabled() });
    };
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () => windowWith(button()),
        "Element.act": () => ({ found: true, performed: "AXPress", enabled: isEnabled() }),
      }
    );
    expect(await run("open Notes", "click Continue")).toMatch(/^Done/);
  });

  it("gets a second press when the first one did not choose a radio button", async () => {
    let presses = 0;
    const radio = () =>
      axNode("AXRadioButton", rect(0.1, 0.2, 0.1, 0.05), {
        title: "Outline",
        value: presses > 1 ? "1" : "0",
      });
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () => windowWith(radio()),
        "Element.act": () => {
          presses++;
          return { found: true, performed: "AXPress" };
        },
      }
    );
    await run("open Notes", "click Outline");
    expect(presses).toBe(2);
  });
});

describe("a text view that gives each line a view of its own", () => {
  function outline(linesHaveViews: boolean) {
    const typed: string[] = [];
    const focus = () => ({
      takesText: true,
      empty: true,
      role: "AXTextArea",
      element: linesHaveViews ? typed.length + 1 : 1,
    });
    const script = notesScript(
      {},
      {
        "Input.textFocus": focus,
        "Input.typeText": ({ text }) => {
          typed.push(text as string);
          return {};
        },
      }
    );
    return { ...script, typed };
  }

  it("gets its text line by line, and an ordinary one the rest at once", async () => {
    const [views, document] = [outline(true), outline(false)];
    await views.run("open Notes", "type One\\nTwo\\nThree");
    await document.run("open Notes", "type One\\nTwo\\nThree");
    expect(views.typed).toEqual(["One\n", "Two\n", "Three"]);
    expect(document.typed).toEqual(["One\n", "Two\nThree"]);
  });

  it("has the focus again before a text goes out", async () => {
    let tabbedAt = 0;
    const isBack = () => Date.now() - tabbedAt > 100;
    const typedInto: string[] = [];
    const focus = () => ({ takesText: isBack(), role: isBack() ? "AXTextArea" : "AXWindow" });
    const { run } = notesScript(
      {},
      {
        "Input.textFocus": focus,
        "Input.key": () => {
          tabbedAt = Date.now();
          return {};
        },
        "Input.typeText": () => {
          typedInto.push(focus().role);
          return {};
        },
      }
    );
    await run("open Notes", "key tab", "type One");
    expect(typedInto).toEqual(["AXTextArea"]);
  });

  it("is told of when it reads as empty after the text", async () => {
    const report = await outline(false).run("open Notes", "type One");
    expect(report).toContain("still reads as empty");
  });

  it("is not told of when the screen shows the text", async () => {
    const row = axNode("AXStaticText", rect(0.1, 0.2, 0.3, 0.05), { value: "Incomplete, Bread" });
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () => windowWith(row),
        "Input.textFocus": () => ({ takesText: true, empty: true, role: "AXTextField" }),
      }
    );
    expect(await run("open Notes", "type Milk\\nBread")).not.toContain("reads as empty");
  });

  it("is done with a tab before the next text", async () => {
    const { run, sent } = outline(true);
    await run("open Notes", "key tab", "type One");
    expect(sent("Input.key")[0]?.params).not.toHaveProperty("settle");
  });
});

describe("a screen that a script was not written for", () => {
  const alert = { text: "Notes could not save.", buttons: ["OK"] };

  it.each(["type milk", "key command+s", "menu File > Print"])(
    "stops before `%s` when an alert is open",
    async (step) => {
      const { run, sent } = notesScript({ alert });
      expect(await run("open Notes", step)).toMatch(/^Step 2 of 2 .*Notes could not save\./);
      expect(sent("Input.typeText")).toEqual([]);
      expect(sent("Input.key")).toEqual([]);
      expect(sent("Menu.perform")).toEqual([]);
    }
  );

  it("answers an alert that a command opened, and none that came up while it typed", async () => {
    const screen: Screen = {};
    const { run, sent } = notesScript(screen, {
      "Input.typeText": () => {
        screen.alert = alert;
        return {};
      },
    });
    expect(await run("open Notes", "type milk", "key enter")).toMatch(/^Step 3 of 3/);
    expect(sent("Input.key")).toEqual([]);

    expect(await run("open Notes", "key enter")).toMatch(/^Done/);
    expect(sent("Input.key")).toHaveLength(1);
  });

  it("stops once another app has come to the front", async () => {
    const screen: Screen = {};
    const { run, sent } = notesScript(screen, {
      "Input.typeText": () => {
        screen.otherInFront = "Safari";
        return {};
      },
    });
    const report = await run("open Notes", "type milk", "key command+a");
    expect(report).toMatch(/^Step 3 of 3 .*Safari came to the front/);
    expect(sent("Input.key")).toEqual([]);
  });

  it("types nothing while a button has the focus", async () => {
    const { run, sent } = notesScript(
      {},
      { "Input.textFocus": () => ({ takesText: false, role: "AXButton", element: 1 }) }
    );
    expect(await run("open Notes", "type two words")).toContain("a button or switch has");
    expect(sent("Input.typeText")).toEqual([]);
  });

  it("clicks the button of a sheet and not the one it covers", async () => {
    const { run, sent } = notesScript({ sheet: true });
    expect(await run("open Notes", "click New Note")).toContain("a dialog is open over");
    expect(await run("open Notes", "click Cancel")).toMatch(/^Done/);
    const acted = sent("Element.act").map(({ params }) => params.label);
    expect(new Set(acted)).toEqual(new Set(["Cancel"]));
  });
});

describe("a copied document", () => {
  const windowOf = (title: string, name?: string) => ({
    source: "accessibility",
    outOfProcess: true,
    windows: [
      {
        number: 0,
        kind: "window",
        root: axNode("AXWindow", rect(0, 0, 1, 1), { title }, [
          axNode("AXTextArea", rect(0, 0.1, 1, 0.9), { value: "Agenda", focused: !name }),
          ...(name
            ? [
                axNode("AXPopover", rect(0.3, 0.1, 0.4, 0.3), {}, [
                  axNode("AXTextField", rect(0.4, 0.2, 0.2, 0.05), { value: name, focused: true }),
                ]),
              ]
            : []),
        ]),
      },
    ],
  });

  /** An app that opens the popover to rename a copy two reads after the copy. */
  function duplicating(typedName?: string) {
    let readsSinceCopy = -1;
    const tree = () => {
      if (readsSinceCopy < 0) return windowOf("plan.rtf");
      readsSinceCopy++;
      return windowOf("plan copy", readsSinceCopy > 2 ? (typedName ?? "plan copy") : undefined);
    };
    return notesScript(
      {},
      {
        "Accessibility.getTree": tree,
        "Menu.perform": () => {
          readsSinceCopy = 0;
          return { path: ["File", "Duplicate"] };
        },
        "Input.textFocus": () => ({ takesText: true, allSelected: !typedName, element: 1 }),
      }
    );
  }

  const keysOf = (calls: { params?: unknown }[]) =>
    calls.map(({ params }) => {
      const { key, text } = params as { key?: string; text?: string };
      return key ?? text;
    });

  it("closes the popover with its name before a command", async () => {
    const { run, sent } = duplicating();
    await run("open Notes", "menu File > Duplicate", "key command+s");
    expect(keysOf(sent("Input.key"))).toEqual(["escape", "s"]);
  });

  it("keeps a name that was typed into the popover", async () => {
    const { run, sent } = duplicating("budget");
    await run("open Notes", "menu File > Duplicate", "key command+s");
    expect(keysOf(sent("Input.key"))).toEqual(["s"]);
  });
});

describe("text after a menu command", () => {
  const typedAfterMove = async (
    command: string[],
    movesAfterMs: number,
    focusAnswered: boolean
  ) => {
    let chosenAt = 0;
    const isMoved = () => chosenAt > 0 && Date.now() - chosenAt > movesAfterMs;
    const typedInto: boolean[] = [];
    const { run } = notesScript(
      {},
      {
        "Menu.perform": () => {
          chosenAt = Date.now();
          return { path: command, windowAppeared: false, focusAnswered };
        },
        "Input.textFocus": () => ({
          takesText: true,
          role: isMoved() ? "AXTextField" : "AXTextArea",
          element: isMoved() ? 2 : 1,
        }),
        "Input.typeText": () => {
          typedInto.push(isMoved());
          return { into: null };
        },
      }
    );
    await run("open Notes", `menu ${command.join(" > ")}`, "type milk");
    return typedInto;
  };

  it("waits for a focus that moves some time after the text in focus answered", async () => {
    expect(await typedAfterMove(["Edit", "Find in Note"], 100, true)).toEqual([true]);
  });

  it("waits longer for a slow window when the text in focus did not answer", async () => {
    expect(await typedAfterMove(["File", "New"], 350, false)).toEqual([true]);
  });
});

describe("a choice in a popup", () => {
  const popupWindow = (value: string, isOpen: boolean) => ({
    source: "accessibility",
    outOfProcess: true,
    windows: [
      {
        number: 0,
        kind: "window",
        root: axNode("AXWindow", rect(0, 0, 1, 1), { title: "Dock" }, [
          axNode("AXPopUpButton", rect(0.5, 0.1, 0.3, 0.05), { title: "Position", value }, [
            ...(isOpen
              ? [
                  axNode("AXMenu", rect(0.5, 0.1, 0.3, 0.3), {}, [
                    axNode("AXMenuItem", rect(0.5, 0.1, 0.3, 0.1), { title: "Left" }),
                    axNode("AXMenuItem", rect(0.5, 0.2, 0.3, 0.1), { title: "Right" }),
                  ]),
                ]
              : []),
          ]),
        ]),
      },
    ],
  });

  it("is done once the popup shows it, and the next step waits for the menu to fade", async () => {
    let openedAt = 0;
    let chosenAt = 0;
    let closedBeforeNext: boolean | undefined;
    const isClosed = () => chosenAt > 0 && Date.now() - chosenAt > 150;
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () =>
          popupWindow(chosenAt ? "Right" : "Left", openedAt > 0 && !isClosed()),
        "Element.act": (params: unknown) => {
          const { role, action } = params as { role: string; action: string };
          const isItem = role === "AXMenuItem" && action === "press";
          if (isItem) chosenAt = Date.now();
          return { found: true, performed: isItem ? "AXPress" : null, center: { x: 0.6, y: 0.1 } };
        },
        "Element.value": () => ({ value: Date.now() - chosenAt > 50 ? "Right" : "Left" }),
        "Input.click": () => {
          openedAt = Date.now();
          return {};
        },
        "Input.key": () => {
          closedBeforeNext = isClosed();
          return {};
        },
      }
    );
    const report = await run("open Dock", "type Right | into Position", "key tab");
    expect(report).toContain('chose item "Right"');
    expect(closedBeforeNext).toBe(true);
  });
});

describe("a value that is read", () => {
  it("is the text in an element, where the element has only a name of its own", async () => {
    const display = axNode("AXScrollArea", rect(0, 0, 1, 0.3), { description: "Edit field" }, [
      axNode("AXStaticText", rect(0, 0, 1, 0.2), { value: "\u200e955" }),
    ]);
    const window = axNode("AXWindow", rect(0, 0, 1, 1), { title: "Calculator" }, [display]);
    const { run } = notesScript(
      {},
      {
        "Accessibility.getTree": () => ({
          source: "accessibility",
          outOfProcess: true,
          windows: [{ number: 0, kind: "window", root: window }],
        }),
      }
    );
    expect(await run("open Calculator", "read Edit field | as sum")).toContain('"955"');
  });
});

describe("text after the keys that save a document", () => {
  /** The last typed letters show up in the document only after command+s is out. */
  function savingLate(panelAfterMs: number) {
    let savedAt = 0;
    const focus = () => {
      const since = savedAt === 0 ? 0 : Date.now() - savedAt;
      const inPanel = since > panelAfterMs;
      const inDocument = since > 30 ? "Sum: 955" : "Sum: 95";
      const role = inPanel ? "AXTextField" : "AXTextArea";
      return { takesText: true, role, element: inPanel ? 2 : 1, value: inPanel ? "" : inDocument };
    };
    const typedInto: number[] = [];
    const script = notesScript(
      {},
      {
        "Input.textFocus": focus,
        "Input.key": () => {
          savedAt = Date.now();
          return {};
        },
        "Input.typeText": () => {
          typedInto.push(focus().element);
          return {};
        },
      }
    );
    return { ...script, typedInto };
  }

  it("does not take a document that still changes for the panel", async () => {
    const { run, typedInto } = savingLate(400);
    await run("open Notes", "key command+s", "type plan");
    expect(typedInto).toEqual([2]);
  });

  it("types no path when no panel came up", async () => {
    const { run, typedInto } = savingLate(60_000);
    const report = await run("open Notes", "key command+s", "type ~/Desktop/plan");
    expect(report).toContain("no panel to open or save came up");
    expect(typedInto).toEqual([]);
  });

  it.each([
    ["the document", 800],
    ["a document whose window opens before it", 200],
  ])("waits for a panel that comes up late, and does not go into %s", async (_, movesAt) => {
    let savedAt = 0;
    const focus = () => {
      const passed = savedAt > 0 ? Date.now() - savedAt : 0;
      if (passed > 800) {
        return { takesText: true, role: "AXTextField", element: 2, value: "Untitled" };
      }
      return { takesText: true, role: "AXTextArea", element: passed > movesAt ? 3 : 1, value: "" };
    };
    const typedInto: number[] = [];
    const { run } = notesScript(
      {},
      {
        "Input.textFocus": focus,
        "Input.key": () => {
          savedAt = Date.now();
          return {};
        },
        "Input.typeText": () => {
          typedInto.push(focus().element);
          return {};
        },
      }
    );
    await run("open Notes", "key command+s", "type plan");
    expect(typedInto).toEqual([2]);
  });
});

describe("an entry whose Return opens a larger form with it", () => {
  type Shown = "quick" | "nothing" | "form" | "saved";

  /** The form opens `gapMs` after the small popover has closed, and nothing has the focus until then. */
  function quickEntry({
    gapMs = 0,
    formIn = "window",
    behind = [] as ReturnType<typeof axNode>[],
    beside = [] as ReturnType<typeof axNode>[],
    renames = false,
    returnSaves = false,
    keeps = "",
  } = {}) {
    let value = "";
    let returnedAt = 0;
    let isSaved = false;
    const shown = (): Shown => {
      if (isSaved) return "saved";
      if (returnedAt === 0) return "quick";
      return Date.now() - returnedAt < gapMs ? "nothing" : "form";
    };
    const field = (title: string, element: number) =>
      axNode("AXTextField", rect(0.1, 0.2, 0.3, 0.05), { title, element, value, focused: true });
    const popover = (child: ReturnType<typeof axNode>) =>
      axNode("AXPopover", rect(0.1, 0.1, 0.5, 0.5), {}, [child]);
    const tree = () => {
      if (shown() === "quick") return windowWith(popover(field("Quick", 5)));
      if (shown() !== "form") return windowNamed(renames ? value : "Main", ...behind);
      const form = field("Event", 6);
      return windowWith(...beside, formIn === "window" ? form : popover(form));
    };
    const take = (text: string) => {
      if (shown() === "form" && !text.startsWith("\n")) value = "";
      value += text.trimEnd();
      if (!text.endsWith("\n")) return;
      if (returnedAt > 0) isSaved = returnSaves;
      else {
        returnedAt = Date.now();
        value = keeps || value;
      }
    };
    const fake = notesScript(
      {},
      {
        "Accessibility.getTree": tree,
        "Input.textFocus": () => {
          const takesText = shown() === "quick" || shown() === "form";
          return takesText
            ? { takesText, role: "AXTextField", element: 1, value, empty: value === "" }
            : { takesText, role: "AXGroup", element: 2 };
        },
        "Input.typeText": ({ text }) => {
          take(text as string);
          return {};
        },
        "Input.key": ({ key }) => {
          if (key === "enter") take("\n");
          return {};
        },
        "Input.click": () => {
          isSaved = true;
          return {};
        },
      }
    );
    return { ...fake, value: () => value };
  }

  it("keeps the next line out of the form", async () => {
    const { run, value } = quickEntry();
    const report = await run("open Notes", "type Harbor\\nMeadow");
    expect(report).toMatch(
      /^Step 2 of 2 .* failed: Return after line 1 of 2 opened no empty field/
    );
    expect(value()).toBe("Harbor");
  });

  it("keeps the text of the next step out of the form", async () => {
    const { run, value } = quickEntry({ gapMs: 300 });
    const report = await run("open Notes", "type Harbor", "key enter", "type Meadow");
    expect(report).toMatch(/^Step 4 of 4 .* failed: field "Event" ="Harbor".* still holds/);
    expect(value()).toBe("Harbor");
  });

  /** command+n closes the form `closesAfterMs` later, and then a new field opens or nothing does. */
  function nextItem({ closesAfterMs = 300, opensField = true } = {}) {
    let pressedAt = Infinity;
    const isClosed = () => Date.now() - pressedAt >= closesAfterMs;
    const field = (element: number, title: string, value = "Harbor") =>
      axNode("AXTextField", rect(0.1, 0.2, 0.3, 0.05), { title, element, value, focused: true });
    let isEntered = false;
    const { run, sent } = notesScript(
      {},
      {
        "Accessibility.getTree": () => {
          if (isClosed())
            return opensField ? windowWith(field(8, "Quick", "")) : windowNamed("Main");
          return windowWith(isEntered ? field(6, "Event") : field(5, "Quick"));
        },
        "Input.textFocus": () => {
          if (isClosed() && !opensField) return { takesText: false, role: "AXGroup", element: 1 };
          const element = isClosed() ? 8 : isEntered ? 6 : 5;
          const value = isClosed() ? "" : "Harbor";
          return { takesText: true, role: "AXTextField", element, value, empty: !value };
        },
        "Input.typeText": ({ text }) => {
          if (text === "\n") isEntered = true;
          return {};
        },
        "Input.key": () => {
          pressedAt = Date.now();
          return {};
        },
      }
    );
    const typed = () => sent("Input.typeText").map(({ params }) => params.text);
    return {
      run: () => run("open Notes", "type Harbor\\n", "key command+n", "type Meadow"),
      typed,
    };
  }

  it("types into the next new field once the form has closed after the command for it", async () => {
    const { run, typed } = nextItem();
    expect(await run()).not.toContain("failed");
    expect(typed()).toContain("Meadow");
  });

  it("types nothing when the command for a new item brought up no field", async () => {
    const { run, typed } = nextItem({ opensField: false });
    expect(await run()).toMatch(/^Step 4 of 4 .* failed: the command before it brought up no new/);
    expect(typed()).not.toContain("Meadow");
  });

  it("is not done while the form is open in the window", async () => {
    const { run } = quickEntry({ formIn: "window" });
    const open = /^Not done yet: the form with field "Event" is still open.* close it in the app/;
    expect(await run("open Notes", "type Harbor\\n")).toMatch(open);
    expect(await run("open Notes", "key enter")).toMatch(open);
  });

  it("closes the form in a popover beside it, and says that nothing confirms the entry", async () => {
    const { run, sent } = quickEntry({ formIn: "popover", gapMs: 400 });
    const report = await run("open Notes", "type Harbor\\n");
    expect(report).toMatch(/^Done/);
    expect(report).toContain('It held "Harbor", and nothing confirms that the app stored it');
    const [click] = sent("Input.click");
    const { x, y } = click!.params as { x: number; y: number };
    expect(x > 0.6 || y > 0.6 || x < 0.1 || y < 0.1).toBe(true);
  });

  it("closes the form in a popover over a grid too, as the week of Calendar has it", async () => {
    const grid = axNode("AXGrid", rect(0, 0, 1, 1), { title: "December" });
    const { run, sent } = quickEntry({ formIn: "popover", beside: [grid] });
    const report = await run("open Notes", "type Harbor\\n");
    expect(report).toMatch(/^Done/);
    expect(report).toContain('It held "Harbor", and nothing confirms that the app stored it');
    const [click] = sent("Input.click");
    const { x, y } = click!.params as { x: number; y: number };
    expect(x > 0.6 || y > 0.6 || x < 0.1 || y < 0.1).toBe(true);
  });

  it("closes the form before the next command, and does not count what it held as checked", async () => {
    const { run, sent } = quickEntry({ formIn: "popover" });
    const report = await run("open Notes", "type Harbor\\n", "key command+1", "expect Harbor");
    expect(report).toMatch(/^Done/);
    expect(report).not.toContain(" checked");
    expect(sent("Input.click")).toHaveLength(1);
  });

  it("clicks on nothing that a click could change", async () => {
    const wall = axNode("AXButton", rect(0, 0, 1, 1), { title: "Delete all" });
    const { run, sent } = quickEntry({ formIn: "popover", beside: [wall] });
    expect(await run("open Notes", "type Harbor\\n")).toMatch(/^Not done yet: the form/);
    expect(sent("Input.click")).toEqual([]);
  });

  it("is not done when the popover closes and no form opens, although the window shows the entry", async () => {
    const item = axNode("AXButton", rect(0.7, 0.2, 0.1, 0.05), { title: "Harbor" });
    const { run } = quickEntry({ gapMs: 60_000, behind: [item] });
    const report = await run("open Notes", "type Harbor\\n", "key command+1");
    expect(report).toMatch(/^Not done yet: the popover in Notes closed after "Harbor"/);
  });

  it("is done when the window has the entry as its name after the popover closed", async () => {
    const { run } = quickEntry({ gapMs: 60_000, renames: true });
    expect(await run("open Notes", "type Harbor\\n")).toMatch(/^Done/);
  });

  it("is done when another Return has closed the form", async () => {
    const { run } = quickEntry({ formIn: "popover", gapMs: 200, returnSaves: true });
    expect(await run("open Notes", "type Harbor\\n", "key enter")).toMatch(/^Done/);
  });

  it("knows the form that keeps only a part of the entry", async () => {
    const { run } = quickEntry({ keeps: "Harbor" });
    const report = await run("open Notes", "type Harbor tomorrow at 3pm\\n");
    expect(report).toMatch(/^Not done yet: the form with field "Event" is still open/);
  });

  it("is still not done when an earlier script typed it", async () => {
    const { run } = quickEntry({ gapMs: 300 });
    expect(await run("open Notes", "type Harbor")).toMatch(/^Not done yet: the edit/);
    expect(await run("open Notes", "key enter")).toMatch(/^Not done yet: the form/);
  });
});

describe("an edit that the script leaves open", () => {
  type Tree = ReturnType<typeof axNode>;

  function editing(inside: Tree[], handlers: Parameters<typeof fakeMacosApp>[0] = {}) {
    const root = axNode("AXWindow", rect(0, 0, 1, 1), { title: "Main" }, inside);
    return notesScript(
      {},
      {
        "Accessibility.getTree": () => ({
          source: "accessibility",
          outOfProcess: true,
          windows: [{ number: 0, kind: "window", root }],
        }),
        "Input.textFocus": () => ({
          takesText: true,
          empty: false,
          role: "AXTextField",
          element: 1,
        }),
        ...handlers,
      }
    );
  }

  const field = (title?: string) =>
    axNode("AXTextField", rect(0.1, 0.2, 0.3, 0.05), { title, value: "milk", focused: true });
  const inList = () => [
    axNode("AXOutline", rect(0, 0.1, 1, 0.9), { description: "Items" }, [
      axNode("AXRow", rect(0, 0.2, 1, 0.05), {}, [field()]),
    ]),
  ];
  const card = () => [
    field("First"),
    axNode("AXButton", rect(0.8, 0.9, 0.1, 0.05), { title: "Done" }),
  ];

  it("is finished in a list by moving the focus to the list, with no key sent", async () => {
    let takesText = true;
    const { run, sent } = editing(inList(), {
      "Input.textFocus": () => ({ takesText, empty: false, role: "AXTextField", element: 1 }),
      "Element.act": ({ action }) => {
        takesText = false;
        return { found: true, performed: action === "focus" ? "AXFocused" : null };
      },
    });
    const report = await run("open Notes", "type milk");
    expect(report).toMatch(/^Done/);
    expect(report).toContain('The edit in field "milk" was still open and is finished now');
    expect(sent("Element.act").map(({ params }) => params.role)).toEqual(["AXOutline"]);
    expect(sent("Input.key")).toEqual([]);
  });

  it("is told in a form, with the button that finishes it", async () => {
    const { run, sent } = editing(card());
    const report = await run("open Notes", "type milk");
    expect(report).toMatch(/^Not done yet: the edit in field "First" is still open.* click "Done"/);
    expect(sent("Element.act")).toEqual([]);
  });

  it("is told of a form after Return, and of a popover that another Return closes", async () => {
    const popover = axNode("AXPopover", rect(0.1, 0.1, 0.5, 0.5), {}, [field("Event")]);
    const inForm = await editing(card()).run("open Notes", "type milk", "key enter");
    const inPopover = await editing([popover]).run("open Notes", "type milk", "key enter");
    expect(inForm).toMatch(/the form with field "First" is still open.* click "Done"/);
    expect(inPopover).toMatch(/the form with field "Event" is still open.* `key enter`/);
  });

  it("is not told of a form that a click or a later script opened to look at it", async () => {
    let isOpen = false;
    const item = axNode("AXButton", rect(0.7, 0.2, 0.1, 0.05), { title: "Harbor visit" });
    const popover = axNode("AXPopover", rect(0.1, 0.1, 0.5, 0.5), {}, [field("Event")]);
    const root = () =>
      axNode("AXWindow", rect(0, 0, 1, 1), { title: "Main" }, isOpen ? [item, popover] : [item]);
    const { run } = editing([], {
      "Accessibility.getTree": () => ({
        source: "accessibility",
        outOfProcess: true,
        windows: [{ number: 0, kind: "window", root: root() }],
      }),
      "Input.click": () => {
        isOpen = true;
        return {};
      },
    });
    const look = "doubleClick Harbor visit";
    expect(await run("open Notes", "type milk", "key enter", look)).toMatch(/^Done/);
    expect(await run("open Notes", look)).toMatch(/^Done/);
  });

  it("is told of an alert that the text brought up, with its buttons", async () => {
    const sheet = axNode("AXSheet", rect(0.3, 0.1, 0.4, 0.3), {}, [
      axNode("AXStaticText", rect(0.3, 0.1, 0.3, 0.05), { value: "The file is locked." }),
      axNode("AXButton", rect(0.3, 0.3, 0.1, 0.05), { title: "Unlock" }),
    ]);
    let isTyped = false;
    const { run } = editing([sheet], {
      "Input.typeText": () => {
        isTyped = true;
        return {};
      },
      "Input.textFocus": () => ({ takesText: !isTyped, role: "AXTextArea", element: 1 }),
      "App.state": () => ({
        alert: isTyped ? { text: "The file is locked.", buttons: ["Unlock", "Cancel"] } : null,
        otherInFront: null,
        document: null,
      }),
    });
    expect(await run("open Notes", "type milk")).toMatch(
      /^Not done yet: an alert is open, "The file is locked\." \(Unlock, Cancel\)/
    );
  });

  it("is no concern in a search field, or once Return went out", async () => {
    const search = axNode("AXTextField", rect(0.1, 0.2, 0.3, 0.05), {
      subrole: "AXSearchField",
      value: "milk",
      focused: true,
    });
    expect(await editing([search]).run("open Notes", "type milk")).toMatch(/^Done/);
    expect(await editing([field("Address")]).run("open Notes", "type milk", "key enter")).toMatch(
      /^Done/
    );
  });
});

describe("text typed while a list has the focus", () => {
  const list = (now: () => object = () => ({})) => ({
    "Input.textFocus": () => ({ takesText: false, role: "AXTable", element: 2, ...now() }),
    "Input.typeText": () => ({ into: { role: "AXTable", label: "My Notes" } }),
  });

  it("fails when nothing shows that the list took it", async () => {
    const { run } = notesScript({}, list());
    const report = await run("open Notes", "type butter");
    expect(report).toContain('the keys went to table "My Notes", which took no text');
  });

  it("is done when the list went to the entry", async () => {
    const screen: Screen = { selectedNote: 0 };
    const { run, sent } = notesScript(screen, {
      ...list(),
      "Input.typeText": () => {
        screen.selectedNote = 4;
        return { into: { role: "AXTable" } };
      },
    });
    expect(await run("open Notes", "type Note 5")).not.toContain("took no text");
    expect(sent("Input.typeText")).toHaveLength(1);
  });

  it("is done when a field opened for it", async () => {
    let isOpen = false;
    const { run } = notesScript(
      {},
      {
        ...list(() => (isOpen ? { takesText: true, role: "AXTextField", element: 3 } : {})),
        "Input.typeText": () => {
          isOpen = true;
          return { into: { role: "AXTable" } };
        },
      }
    );
    expect(await run("open Notes", "type butter")).not.toContain("took no text");
  });

  it("goes to the empty document that a command just made beside the list", async () => {
    let hasDocument = false;
    const { run, sent } = notesScript(
      { body: "" },
      {
        ...list(() => (hasDocument ? { takesText: true, role: "AXTextArea", element: 5 } : {})),
        "Element.act": () => {
          hasDocument = true;
          return {
            found: true,
            performed: "AXFocused",
            enabled: true,
            element: 5,
            center: { x: 0.7, y: 0.5 },
          };
        },
      }
    );
    await run("open Notes", "key command+n", "type probe note");
    expect(sent("Input.typeText")[0]?.params).toMatchObject({ text: "probe note", element: 5 });
  });

  it("leaves a document with text alone", async () => {
    const { run, sent } = notesScript({}, list());
    const report = await run("open Notes", "key command+n", "type probe note");
    expect(report).toContain("took no text");
    expect(sent("Element.act")).toEqual([]);
  });
});

describe("a drag of a named item", () => {
  const DRAG = "drag Note 3 | to Recently Deleted";

  it("is not confirmed while the item stays where it was", async () => {
    const { run, sent } = notesScript();
    expect(await run("open Notes", DRAG)).toContain(
      "still shows where it was, so the drag is not confirmed"
    );
    expect(sent("Input.mouse").at(-1)?.params).toMatchObject({ type: "up" });
  });

  it("is done once the item has left its place", async () => {
    const screen: Screen = { noteTitles: ["Note 1", "Note 2", "Note 3"] };
    const { run } = notesScript(screen, {
      "Input.mouse": (params: { type?: string }) => {
        if (params.type === "up") screen.noteTitles = ["Note 1", "Note 2"];
        return {};
      },
    });
    expect(await run("open Notes", DRAG)).not.toContain("not confirmed");
  });
});

describe("an app that loses the front while it opens", () => {
  it("is asked for once more", async () => {
    const screen: Screen = { otherInFront: "Safari" };
    const opened = await mac.openOnMac();
    mac.openOnMac.mockClear();
    mac.openOnMac.mockResolvedValueOnce(opened).mockImplementationOnce(async () => {
      delete screen.otherInFront;
      return opened;
    });
    const { run } = notesScript(screen);
    expect(await run("open Notes")).toMatch(/^Done/);
    expect(mac.openOnMac).toHaveBeenCalledTimes(2);
  });

  it("is not called open when it can't keep it", async () => {
    const { run } = notesScript({ otherInFront: "Safari" });
    expect(await run("open Notes")).toContain("Notes opened, but Safari has the front again");
  });
});
