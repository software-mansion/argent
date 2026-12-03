import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceState, type DeviceInfo, type Registry } from "@argent/registry";
import type { DescribeFrame, UiOrientation } from "../../src/tools/describe/contract";
import { uiPointToNative } from "../../src/utils/ui-orientation";
import type { UiTree, UiTreeNode } from "../../src/tools/ui-tree";

vi.mock("../../src/utils/external-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/external-devices")>()),
  externalClaimForAnyId: vi.fn(() => undefined),
}));

import { externalClaimForAnyId } from "../../src/utils/external-devices";
import {
  MAX_HIT_POINTS,
  readIosHitCovers as readHit,
  type HitCover,
} from "../../src/tools/flows/flow-ios-hit";

/** The covers of a read, or undefined when it has none (no answer, or a record). */
async function readIosHitCovers(
  ...args: Parameters<typeof readHit>
): Promise<Map<UiTreeNode, HitCover> | undefined> {
  const read = await readHit(...args);
  return read instanceof Map ? read : undefined;
}

afterEach(() => vi.mocked(externalClaimForAnyId).mockReset());

const UDID = "00000000-0000-0000-0000-0000000000CD";
const SIMULATOR = { platform: "ios", id: UDID, kind: "simulator" } as DeviceInfo;
const APP = "com.example.app";
const READ: Pick<UiTree, "foregroundApp" | "alertVisible" | "interfaceOrientation"> = {
  foregroundApp: APP,
  alertVisible: false,
  interfaceOrientation: "portrait",
};

type Point = [number, number, string | null, string | null];
type Answer = Record<string, unknown>;

function frame(x: number, y: number, width: number, height: number): DescribeFrame {
  return { x, y, width, height };
}

function el(
  role: string,
  f: DescribeFrame,
  extra: Partial<UiTreeNode> = {},
  children: UiTreeNode[] = []
): UiTreeNode {
  return { role, frame: f, children, ...extra };
}

/** The points a call sent, their coordinates rounded to a thousandth. */
const sent = (points: Point[]) =>
  points.map(([x, y, id, label]) => [
    Math.round(x * 1000) / 1000,
    Math.round(y * 1000) / 1000,
    id,
    label,
  ]);

/**
 * A registry whose native devtools service is running with the app connected,
 * and whose library answers each point with `answer`.
 */
function rig(
  answer: (point: Point) => Answer,
  options: {
    state?: ServiceState;
    connected?: boolean;
    fails?: boolean;
    short?: boolean;
    timesOut?: boolean;
  } = {}
) {
  const query = vi.fn(async (_bundleId: string, _method: string, params: { points: Point[] }) => {
    if (options.fails) throw new Error("Unsupported method: ViewHierarchy.hitTestPoints");
    if (options.timesOut) throw new Error("native devtools RPC timed out after 1000ms");
    const results = params.points.map(answer);
    return { results: options.short ? results.slice(1) : results };
  });
  const api = { isConnected: () => options.connected ?? true, queryViewHierarchy: query };
  const resolveService = vi.fn(async () => api);
  const registry = {
    getServiceState: () => options.state ?? ServiceState.RUNNING,
    resolveService,
  } as unknown as Registry;
  return { registry, query, resolveService };
}

/**
 * The customer case: a full-width row under the floating tab bar, whose
 * center goes to the tab button, and a free row above it.
 */
function tabBarScreen() {
  const title = el("AXStaticText", frame(0.4, 0.92, 0.2, 0.03), { label: "Under Tab" });
  const row = el(
    "AXButton",
    frame(0, 0.9, 1, 0.07),
    { identifier: "under-tab-btn", label: "Under Tab" },
    [title]
  );
  const free = el("AXButton", frame(0, 0.2, 1, 0.07), { identifier: "row-1", label: "Row 1" });
  const scroll = el("AXGroup", frame(0, 0, 1, 1), { identifier: "home-scroll" }, [free, row]);
  const tab = el("AXButton", frame(0.49, 0.91, 0.23, 0.06), {
    identifier: "tab-form",
    label: "Form",
  });
  const bar = el("AXGroup", frame(0, 0.9, 1, 0.1), { label: "Tab Bar" }, [tab]);
  const window = el("AXGroup", frame(0, 0, 1, 1), {}, [scroll, bar]);
  return { window, row, title, free, tab, bar };
}

const tabButton = (point: Point): Answer =>
  point[2] === "under-tab-btn"
    ? {
        view: { cls: "_UITabButton" },
        owner: {
          cls: "_UITabButton",
          id: "tab-form",
          label: "Form",
          ax: true,
          f: [0.49, 0.91, 0.23, 0.06],
        },
      }
    : { self: true };

describe("readIosHitCovers", () => {
  it("covers a row whose center goes to the tab button, and its title with it", async () => {
    const { window, row, title, free, tab, bar } = tabBarScreen();
    const { registry, query } = rig(tabButton);

    const covers = await readIosHitCovers(registry, SIMULATOR, READ, [window]);

    const cover = { role: "AXButton", label: "Form", identifier: "tab-form" };
    expect(covers?.get(row)).toEqual(cover);
    expect(covers?.get(title)).toEqual(cover);
    for (const free_ of [free, tab, bar]) expect(covers?.has(free_)).toBe(false);
    // One call. A point only where an unrelated node holds the center, with the
    // names the library looks for; the title shares its row's point.
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![1]).toBe("ViewHierarchy.hitTestPoints");
    expect(sent(query.mock.calls[0]![2].points)).toEqual([
      [0.5, 0.935, "under-tab-btn", "Under Tab"],
      [0.5, 0.95, null, "Tab Bar"],
      [0.605, 0.94, "tab-form", "Form"],
    ]);
  });

  it("asks nothing when no unrelated node holds a center", async () => {
    const { free } = tabBarScreen();
    const { registry, query } = rig(tabButton);
    const window = el("AXGroup", frame(0, 0, 1, 1), {}, [free]);

    expect(await readIosHitCovers(registry, SIMULATOR, READ, [window])).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  describe("gives no answer for the read", () => {
    const cases: Array<
      [string, { device?: DeviceInfo; read?: Partial<typeof READ> } & Parameters<typeof rig>[1]]
    > = [
      ["on a physical iPhone", { device: { ...SIMULATOR, kind: "device" } as DeviceInfo }],
      [
        "for an Apple app, which takes no library",
        { read: { foregroundApp: "com.apple.Preferences" } },
      ],
      ["while a system alert shows", { read: { alertVisible: true } }],
      ["when the read names no interface orientation", { read: { interfaceOrientation: undefined } }],
      ["when the answer has a different number of points", { short: true }],
      ["when the call times out", { timesOut: true }],
    ];
    it.each(cases)("%s", async (_name, { device, read, ...options }) => {
      const { window } = tabBarScreen();
      const { registry } = rig(tabButton, options);
      const hit = await readHit(registry, device ?? SIMULATOR, { ...READ, ...read }, [window]);
      expect(hit).toBeUndefined();
    });
  });

  describe("records why the library could not answer, when it would be asked", () => {
    const REMOTE = { platform: "ios-remote", id: "remote:abc", kind: "simulator" } as DeviceInfo;
    const cases: Array<[string, DeviceInfo, Parameters<typeof rig>[1], object]> = [
      [
        "the service is not running",
        SIMULATOR,
        { state: ServiceState.IDLE },
        { cause: "no-service" },
      ],
      ["the app is not connected", SIMULATOR, { connected: false }, { cause: "not-connected" }],
      [
        "the library has no hitTestPoints",
        SIMULATOR,
        { fails: true },
        { cause: "too-old", error: "Unsupported method: ViewHierarchy.hitTestPoints" },
      ],
      [
        "the app is not connected, on a remote simulator",
        REMOTE,
        { connected: false },
        { cause: "not-connected" },
      ],
    ];
    it.each(cases)("%s", async (_name, device, options, record) => {
      const { window } = tabBarScreen();
      const { registry, resolveService } = rig(tabButton, options);
      expect(await readHit(registry, device, READ, [window])).toEqual({ ...record, bundleId: APP });
      // Never starts the service: it is resolved only when it already runs.
      if (options?.state) expect(resolveService).not.toHaveBeenCalled();
    });

    it("the service this tool-server never created", async () => {
      const { window } = tabBarScreen();
      const { registry } = rig(tabButton);
      vi.spyOn(registry, "getServiceState").mockImplementation(() => {
        throw new Error('Service "NativeDevtools:x" not found');
      });
      expect(await readHit(registry, SIMULATOR, READ, [window])).toEqual({
        cause: "no-service",
        bundleId: APP,
      });
    });

    it("not on a provider's device, whose lent agent the runner cannot wait for", async () => {
      vi.mocked(externalClaimForAnyId).mockReturnValue({} as never);
      const { window } = tabBarScreen();
      for (const options of [{ state: ServiceState.IDLE }, { connected: false }, { fails: true }]) {
        const { registry } = rig(tabButton, options);
        expect(await readHit(registry, SIMULATOR, READ, [window])).toBeUndefined();
      }
    });

    it("not when no point needs the library", async () => {
      const { free } = tabBarScreen();
      const { registry } = rig(tabButton, { connected: false });
      const window = el("AXGroup", frame(0, 0, 1, 1), {}, [free]);
      expect(await readHit(registry, SIMULATOR, READ, [window])).toBeUndefined();
    });
  });

  describe("names a cover only when the tap reaches an unrelated element", () => {
    // `target` at the center of the screen, `other` overlapping it, so that it
    // gets a point, in a `card` whose center is elsewhere.
    const scene = (inWeb = false) => {
      const target = el("AXButton", frame(0.3, 0.45, 0.4, 0.1), {
        identifier: "save",
        label: "Save",
      });
      const other = el("AXButton", frame(0.2, 0.4, 0.6, 0.2), {
        identifier: "sheet",
        label: "Sheet",
      });
      const card = el("AXGroup", frame(0, 0.3, 1, 0.45), { identifier: "card" }, [target]);
      const content = inWeb ? el("AXGroup", frame(0, 0, 1, 1), { type: "WebView" }, [card]) : card;
      return { target, window: el("AXGroup", frame(0, 0, 1, 1), {}, [content, other]) };
    };
    const coverWith = async (answer: Answer, inWeb = false) => {
      const { target, window } = scene(inWeb);
      const { registry } = rig((p) => (p[2] === "save" ? answer : { self: true }));
      return (await readIosHitCovers(registry, SIMULATOR, READ, [window]))?.get(target);
    };
    const view = (extra: Answer) => ({
      view: { cls: "UIView" },
      owner: { cls: "UIView", ...extra },
    });

    it("not when the library says the tap reaches the element, or it is drawn on top", async () => {
      expect(
        await coverWith({ ...view({ id: "sheet", f: [0.2, 0.4, 0.6, 0.2] }), self: true })
      ).toBeUndefined();
    });

    it("not inside web or SwiftUI content, which the hit test names only as a surface", async () => {
      expect(
        await coverWith({ ...view({ id: "sheet", f: [0.2, 0.4, 0.6, 0.2] }), opaque: "swiftui" })
      ).toBeUndefined();
    });

    it("a tree node the receiver belongs to, by its role, label and id", async () => {
      expect(await coverWith(view({ id: "sheet", f: [0.2, 0.4, 0.6, 0.2] }))).toEqual({
        role: "AXButton",
        label: "Sheet",
        identifier: "sheet",
      });
    });

    it("not a container of the element, which the tap reaches through it", async () => {
      expect(await coverWith(view({ id: "card", f: [0, 0.3, 1, 0.45] }))).toBeUndefined();
    });

    it("a named view the tree does not have, by its class, over part of the element", async () => {
      expect(
        await coverWith(
          view({ cls: "ToastView", id: "toast", label: "Saved", f: [0, 0.48, 1, 0.2] })
        )
      ).toEqual({ role: "ToastView", label: "Saved", identifier: "toast" });
    });

    it("not a named view the tree does not have that holds the element, as a wrapper does", async () => {
      expect(
        await coverWith(view({ cls: "Wrapper", id: "wrap", f: [0, 0.3, 1, 0.5] }))
      ).toBeUndefined();
    });

    it("not a view with nothing to name, also over web content", async () => {
      // The host view of an SFSafariViewController takes the touches of the
      // web page another process draws in it.
      expect(await coverWith({ view: { cls: "UIView" } })).toBeUndefined();
      expect(await coverWith({ view: { cls: "UIView" } }, true)).toBeUndefined();
    });

    it("never quotes a label the library cut, which a split secret could leak from", async () => {
      expect(
        await coverWith(
          view({
            cls: "ToastView",
            id: "toast",
            label: "Connected with key sk_live_abc",
            labelCut: true,
            f: [0, 0.48, 1, 0.2],
          })
        )
      ).toEqual({ role: "ToastView", identifier: "toast" });
    });

    it("finds the node of a cut label by its start, whatever the cut's length", async () => {
      // The library backs up from the cut to keep an emoji whole, so a cut
      // label can be one unit short: the flag, not the length, says it was cut.
      const long = "a".repeat(999) + "\u{1F600}tail";
      const child = el("AXStaticText", frame(0.1, 0.45, 0.8, 0.1), { label: long });
      const card = el("AXGroup", frame(0, 0.3, 1, 0.4), { label: "Card" }, [child]);
      const bg = el("AXImage", frame(0, 0, 1, 1), { identifier: "bg" });
      const window = el("AXGroup", frame(0, 0, 1, 1), {}, [bg, card]);
      const { registry } = rig((p) =>
        p[3] === "Card"
          ? {
              view: { cls: "UILabel" },
              owner: {
                cls: "UILabel",
                label: long.slice(0, 999),
                labelCut: true,
                f: [0.1, 0.45, 0.8, 0.1],
              },
            }
          : { self: true }
      );
      expect(
        (await readIosHitCovers(registry, SIMULATOR, READ, [window]))?.get(card)
      ).toBeUndefined();
    });

    it("not a view inside an element that has no name for the library to look for", async () => {
      const icon = el("AXImage", frame(0.3, 0.45, 0.4, 0.1));
      const badge = el("AXButton", frame(0.45, 0.48, 0.1, 0.04), { identifier: "badge" });
      const window = el("AXGroup", frame(0, 0, 1, 1), {}, [icon, badge]);
      const { registry } = rig((p) =>
        p[2] === null && p[3] === null
          ? view({ id: "badge", f: [0.45, 0.48, 0.1, 0.04] })
          : { self: true }
      );
      expect(
        (await readIosHitCovers(registry, SIMULATOR, READ, [window]))?.get(icon)
      ).toBeUndefined();
    });
  });

  describe("in a UI that is not portrait, which lies turned in the library's fixed space", () => {
    /** An upright frame as the library frames it: [x, y, w, h] in the fixed space. */
    const fixedRect = (f: DescribeFrame, o: UiOrientation): number[] => {
      const a = uiPointToNative({ x: f.x, y: f.y }, o);
      const b = uiPointToNative({ x: f.x + f.width, y: f.y + f.height }, o);
      return [
        Math.min(a.x, b.x),
        Math.min(a.y, b.y),
        Math.abs(a.x - b.x),
        Math.abs(a.y - b.y),
      ];
    };
    const turned: UiOrientation[] = ["landscapeRight", "landscapeLeft", "portraitUpsideDown"];

    it.each(turned)("%s: sends fixed-space points and reads fixed-space frames", async (o) => {
      const { window, row, title, free, tab } = tabBarScreen();
      const { registry, query } = rig((p) =>
        p[2] === "under-tab-btn"
          ? {
              view: { cls: "_UITabButton" },
              owner: {
                cls: "_UITabButton",
                id: "tab-form",
                label: "Form",
                ax: true,
                f: fixedRect(tab.frame!, o),
              },
            }
          : { self: true }
      );
      const covers = await readIosHitCovers(
        registry,
        SIMULATOR,
        { ...READ, interfaceOrientation: o },
        [window]
      );
      const cover = { role: "AXButton", label: "Form", identifier: "tab-form" };
      expect(covers?.get(row)).toEqual(cover);
      expect(covers?.get(title)).toEqual(cover);
      expect(covers?.has(free)).toBe(false);
      const native = uiPointToNative({ x: 0.5, y: 0.935 }, o);
      expect(sent(query.mock.calls[0]![2].points)[0]).toEqual(
        sent([[native.x, native.y, "under-tab-btn", "Under Tab"]])[0]
      );
    });

    it.each(turned)("%s: a wrapper that holds the element is still no cover", async (o) => {
      // Only with its frame turned does the wrapper hold the row: compared
      // unturned, its frame lies across the row, and the rules would name it.
      const { window, row } = tabBarScreen();
      const { registry } = rig((p) =>
        p[2] === "under-tab-btn"
          ? {
              view: { cls: "UIView" },
              owner: { cls: "Wrapper", id: "wrap", f: fixedRect(frame(0, 0.85, 1, 0.15), o) },
            }
          : { self: true }
      );
      const covers = await readIosHitCovers(
        registry,
        SIMULATOR,
        { ...READ, interfaceOrientation: o },
        [window]
      );
      expect(covers?.has(row)).toBe(false);
    });
  });

  it(`asks about ${MAX_HIT_POINTS} points at most, in tree order`, async () => {
    // A transparent named overlay over a column of buttons: every center is held.
    const buttons = Array.from({ length: MAX_HIT_POINTS + 20 }, (_, i) =>
      el("AXButton", frame(0, i / 200, 1, 1 / 200), { identifier: `b${i}` })
    );
    const overlay = el("AXGroup", frame(0, 0, 1, 1), { identifier: "portal" });
    const window = el("AXGroup", frame(0, 0, 1, 1), {}, [...buttons, overlay]);
    const { registry, query } = rig(() => ({ self: true }));
    await readIosHitCovers(registry, SIMULATOR, READ, [window]);
    const points = query.mock.calls[0]![2].points;
    expect(points).toHaveLength(MAX_HIT_POINTS);
    expect(points[0]![2]).toBe("b0");
  });

  it("sends a point the screen frame clamps, at the center of its on-screen part", async () => {
    const row = el("AXButton", frame(0, 0.9, 1, 0.2), { identifier: "tall" });
    const bar = el("AXGroup", frame(0, 0.9, 1, 0.1), { identifier: "bar" });
    const { registry, query } = rig(() => ({ self: true }));
    await readIosHitCovers(registry, SIMULATOR, READ, [
      el("AXGroup", frame(0, 0, 1, 1), {}, [row, bar]),
    ]);
    expect(sent(query.mock.calls[0]![2].points)[0]).toEqual([0.5, 0.95, "tall", null]);
  });
});
