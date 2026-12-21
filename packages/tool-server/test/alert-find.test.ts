import { describe, it, expect } from "vitest";
import type { DescribeFrame } from "../src/tools/describe/contract";
import { adaptAndroidScreen } from "../src/tools/ui-tree/android";
import type { UiTree, UiTreeNode } from "../src/tools/ui-tree/index";
import {
  findAndroidAlert,
  findIosAlert,
  findButtonByLabel,
  pickButton,
  type FoundAlert,
} from "../src/tools/alert/find-alert";

const SCREEN = { width: 1080, height: 2400 };
const V2 = { treeVersion: 2, sdkInt: 36, captureMode: "interactive-windows" };

function node(attrs: Record<string, string>, children = ""): string {
  const raw = Object.entries(attrs)
    .map(([k, v]) => `${k}="${v}"`)
    .join(" ");
  return children ? `<node ${raw}>${children}</node>` : `<node ${raw} />`;
}

function android(...windows: string[]) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">${windows.join("")}</hierarchy>`;
  return adaptAndroidScreen({ xml, truncated: false, ...V2 }, SCREEN);
}

const button = (id: string, text: string, bounds: string) =>
  node({ "class": "android.widget.Button", "resource-id": id, text, bounds, "clickable": "true" });

const text = (id: string, value: string, bounds: string) =>
  node({ "class": "android.widget.TextView", "resource-id": id, "text": value, bounds });

const appWindow = node(
  {
    "class": "android.widget.FrameLayout",
    "window-type": "1",
    "package": "com.example",
    "bounds": "[0,0][1080,2400]",
  },
  button("com.example:id/go", "Go", "[100,300][980,420]")
);

const PC = "com.android.permissioncontroller:id/";

const locationPrompt = node(
  {
    "class": "android.widget.FrameLayout",
    "window-type": "1",
    "package": "com.google.android.permissioncontroller",
    "bounds": "[44,815][1036,1866]",
  },
  text(
    PC + "permission_message",
    "Allow Maps to access this device’s location?",
    "[110,900][970,1050]"
  ) +
    text(PC + "permission_location_accuracy_radio_fine", "Precise", "[150,1100][500,1350]") +
    text(PC + "permission_location_accuracy_radio_coarse", "Approximate", "[580,1100][930,1350]") +
    button(
      PC + "permission_allow_foreground_only_button",
      "While using the app",
      "[110,1400][970,1520]"
    ) +
    button(PC + "permission_allow_one_time_button", "Only this time", "[110,1540][970,1660]") +
    button(PC + "permission_deny_button", "Don’t allow", "[110,1680][970,1800]")
);

const appDialog = node(
  {
    "class": "android.widget.FrameLayout",
    "window-type": "1",
    "package": "com.example",
    "bounds": "[72,900][1008,1500]",
  },
  text("android:id/alertTitle", "Delete note?", "[130,950][950,1020]") +
    text("android:id/message", "This cannot be undone.", "[130,1040][950,1100]") +
    button("android:id/button2", "KEEP", "[560,1380][760,1480]") +
    button("android:id/button1", "DELETE", "[780,1380][980,1480]")
);

const choice = (label: string, i: number) =>
  text("android:id/text1", label, `[72,${1060 + i * 120}][1008,${1180 + i * 120}]`);

/** An AlertDialog with a list of choices (rows from `choice`, or other row nodes) and any buttons. */
function listDialog(rows: string[], buttons = ""): string {
  return node(
    {
      "class": "android.widget.FrameLayout",
      "window-type": "1",
      "package": "com.example",
      "bounds": "[72,900][1008,1600]",
    },
    text("android:id/alertTitle", "Choose a color", "[130,950][950,1020]") +
      node(
        {
          "class": "android.widget.ListView",
          "resource-id": "android:id/select_dialog_listview",
          "bounds": "[72,1040][1008,1440]",
        },
        rows.join("")
      ) +
      buttons
  );
}

const CANCEL = button("android:id/button2", "Cancel", "[560,1480][760,1580]");
const OK = button("android:id/button1", "OK", "[780,1480][980,1580]");

function found(labels: string[]): FoundAlert {
  return {
    buttons: labels.map((label, i) => ({
      label,
      frame: { x: 0.1, y: i / 10, width: 0.8, height: 0.05 },
    })),
    source: "system",
  };
}

describe("findAndroidAlert", () => {
  it("reads a runtime permission prompt over the app", () => {
    const alert = findAndroidAlert(android(locationPrompt, appWindow))!;
    expect(alert.message).toBeUndefined();
    expect(alert).toMatchObject({
      title: "Allow Maps to access this device’s location?",
      buttons: [
        { label: "While using the app" },
        { label: "Only this time" },
        { label: "Don’t allow" },
      ],
      source: "system",
    });
    expect(pickButton(alert, "accept").label).toBe("While using the app");
    expect(pickButton(alert, "dismiss").label).toBe("Don’t allow");
  });

  it("reads an app AlertDialog by its ids, accepts with button1 and dismisses with back", () => {
    const alert = findAndroidAlert(android(appDialog, appWindow))!;
    expect(alert).toMatchObject({
      title: "Delete note?",
      message: "This cannot be undone.",
      buttons: [{ label: "KEEP" }, { label: "DELETE" }],
      source: "app",
    });
    expect(pickButton(alert, "accept").label).toBe("DELETE");
    expect(pickButton(alert, "dismiss")).toMatchObject({ label: "back", key: "back" });
  });

  it("never dismisses with button2 or accepts with button1 when its label reads the other way", () => {
    const dialog = (negative: string, positive: string) =>
      node(
        {
          "class": "android.widget.FrameLayout",
          "window-type": "1",
          "package": "com.example",
          "bounds": "[72,900][1008,1500]",
        },
        text("android:id/alertTitle", "Your changes have not been saved", "[130,950][950,1020]") +
          button("android:id/button2", negative, "[560,1380][760,1480]") +
          button("android:id/button1", positive, "[780,1380][980,1480]")
      );
    const discard = findAndroidAlert(android(dialog("Discard", "Save"), appWindow))!;
    expect(pickButton(discard, "dismiss").label).toBe("back");
    expect(pickButton(discard, "accept").label).toBe("Save");

    const localized = findAndroidAlert(android(dialog("Abbrechen", "OK"), appWindow))!;
    expect(pickButton(localized, "dismiss").label).toBe("back");

    const reversed = findAndroidAlert(android(dialog("Delete", "Cancel"), appWindow))!;
    expect(pickButton(reversed, "dismiss").label).toBe("Cancel");
    expect(() => pickButton(reversed, "accept")).toThrow('Buttons: "Delete", "Cancel".');

    const keepEditing = findAndroidAlert(android(dialog("Discard", "Keep editing"), appWindow))!;
    expect(() => pickButton(keepEditing, "accept")).toThrow('Buttons: "Discard", "Keep editing".');
  });

  it("does not report the volume panel or another system overlay", () => {
    const volumePanel = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "3",
        "window-focused": "false",
        "package": "com.android.systemui",
        "bounds": "[900,700][1060,1700]",
      },
      text("com.android.systemui:id/volume_title", "Media", "[910,720][1050,780]") +
        button("com.android.systemui:id/settings", "Sound settings", "[920,1580][1040,1680]")
    );
    expect(findAndroidAlert(android(volumePanel, appWindow))).toBeUndefined();
    const olderHelper = volumePanel.replace('window-focused="false" ', "");
    expect(findAndroidAlert(android(olderHelper, appWindow))).toBeUndefined();
  });

  it("reads a crash dialog of the system server with back as its cancel", () => {
    const crash = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "3",
        "package": "android",
        "bounds": "[72,900][1008,1500]",
      },
      text("android:id/alertTitle", "Example keeps stopping", "[130,950][950,1020]") +
        button("android:id/aerr_close", "Close app", "[130,1300][950,1400]")
    );
    const alert = findAndroidAlert(android(crash, appWindow))!;
    expect(alert).toMatchObject({ source: "system", cancel: { key: "back" } });
    expect(pickButton(alert, "accept").label).toBe("Close app");
  });

  it("reads a SystemUI dialog in a focused system window as a system dialog", () => {
    const recordPrompt = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "3",
        "window-focused": "true",
        "package": "com.android.systemui",
        "bounds": "[72,800][1008,1600]",
      },
      text(
        "com.android.systemui:id/screen_share_dialog_title",
        "Start recording?",
        "[130,850][950,920]"
      ) + button("com.android.systemui:id/button_start", "Start", "[600,1480][980,1580]")
    );
    const alert = findAndroidAlert(android(recordPrompt, appWindow))!;
    expect(alert).toMatchObject({ source: "system", cancel: { key: "back" } });
    expect(pickButton(alert, "dismiss").label).toBe("back");
  });

  it("does not report a floating window without input focus, such as a player", () => {
    const player = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "1",
        "window-focused": "false",
        "package": "com.example",
        "bounds": "[72,900][1008,1500]",
      },
      text("com.example:id/album", "Now playing", "[130,950][950,1020]") +
        button("com.example:id/buy", "Purchase album", "[130,1380][950,1480]")
    );
    expect(findAndroidAlert(android(player, appWindow))).toBeUndefined();
  });

  it("skips keyboards, overlays, and unfocused system windows; keeps a system window without focus info", () => {
    const window = (type: string, focused?: string) =>
      node(
        {
          "class": "android.widget.FrameLayout",
          "window-type": type,
          ...(focused ? { "window-focused": focused } : {}),
          "package": "com.example.overlay",
          "bounds": "[72,900][1008,1500]",
        },
        button("android:id/button1", "OK", "[780,1380][980,1480]")
      );
    expect(findAndroidAlert(android(window("2"), appWindow))).toBeUndefined();
    expect(findAndroidAlert(android(window("4"), appWindow))).toBeUndefined();
    expect(findAndroidAlert(android(window("3", "false"), appWindow))).toBeUndefined();
    expect(findAndroidAlert(android(window("3"), appWindow))).toMatchObject({ source: "app" });

    const floatingKeyboard = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "2",
        "package": "com.example.keyboard",
        "bounds": "[72,900][1008,1500]",
      },
      button("com.example.keyboard:id/key_q", "q", "[100,1000][200,1100]")
    );
    expect(findAndroidAlert(android(floatingKeyboard, appWindow))).toBeUndefined();
  });

  it("finds nothing on a plain app screen", () => {
    expect(findAndroidAlert(android(appWindow))).toBeUndefined();
  });

  it("reads the choices of a list dialog as buttons and dismisses it with back", () => {
    const alert = findAndroidAlert(android(listDialog(["Red", "Green"].map(choice)), appWindow))!;
    expect(alert).toMatchObject({
      title: "Choose a color",
      buttons: [{ label: "Red" }, { label: "Green" }],
      source: "app",
    });
    expect(alert.message).toBeUndefined();
    expect(findButtonByLabel(alert, "green").frame.y).toBeCloseTo(1180 / 2400);
    expect(pickButton(alert, "dismiss")).toMatchObject({ label: "back", key: "back" });
    expect(() => pickButton(alert, "accept")).toThrow('Buttons: "Red", "Green".');
  });

  it("reads the choices of a list dialog with a Cancel button before the button", () => {
    const alert = findAndroidAlert(
      android(listDialog(["Red", "Green"].map(choice), CANCEL), appWindow)
    )!;
    expect(alert).toMatchObject({
      title: "Choose a color",
      buttons: [{ label: "Red" }, { label: "Green" }, { label: "Cancel" }],
      cancel: { key: "back" },
    });
    expect(findButtonByLabel(alert, "green").frame.y).toBeCloseTo(1180 / 2400);
    expect(pickButton(alert, "dismiss").label).toBe("Cancel");
    expect(() => pickButton(alert, "accept")).toThrow('Buttons: "Red", "Green", "Cancel".');
  });

  it("treats the choices of a list dialog as buttons for accept and dismiss", () => {
    const alert = (labels: string[], buttons?: string) =>
      findAndroidAlert(android(listDialog(labels.map(choice), buttons), appWindow))!;
    expect(pickButton(alert(["Camera", "Gallery", "Cancel"]), "dismiss").label).toBe("Cancel");
    expect(pickButton(alert(["Delete conversation"]), "accept").label).toBe("Delete conversation");
    expect(pickButton(alert(["Delete conversation"]), "dismiss").label).toBe("back");
    const withOk = alert(["Red", "Green"], OK);
    expect(pickButton(withOk, "accept").label).toBe("OK");
    expect(pickButton(withOk, "dismiss").label).toBe("back");
  });

  it("reports only the buttons of a single-choice list dialog with buttons", () => {
    const radio = (label: string, i: number) =>
      node({
        "class": "android.widget.CheckedTextView",
        "resource-id": "android:id/text1",
        "text": label,
        "bounds": `[72,${1060 + i * 120}][1008,${1180 + i * 120}]`,
        "checkable": "true",
        "checked": String(i === 0),
      });
    const withCheckBox = node(
      { class: "android.widget.LinearLayout", bounds: "[72,1300][1008,1420]" },
      text("com.example:id/name", "Blue", "[100,1320][800,1400]") +
        node({
          class: "android.widget.CheckBox",
          bounds: "[850,1320][990,1400]",
          checkable: "true",
        })
    );
    const alert = findAndroidAlert(
      android(listDialog([...["Red", "Green"].map(radio), withCheckBox], CANCEL + OK), appWindow)
    )!;
    expect(alert.buttons.map((b) => b.label)).toEqual(["Cancel", "OK"]);
    expect(pickButton(alert, "accept").label).toBe("OK");
    expect(pickButton(alert, "dismiss").label).toBe("Cancel");
  });

  it("does not duplicate a list row that is itself a button", () => {
    const buttonRow = (label: string, i: number) =>
      button("com.example:id/choice", label, `[72,${1060 + i * 120}][1008,${1180 + i * 120}]`);
    const alert = findAndroidAlert(
      android(listDialog(["Red", "Green"].map(buttonRow), CANCEL), appWindow)
    )!;
    expect(alert.buttons.map((b) => b.label)).toEqual(["Red", "Green", "Cancel"]);
    expect(findButtonByLabel(alert, "Green").frame.y).toBeCloseTo(1180 / 2400);
  });

  it("finds a progress dialog and a list dialog without titles by their ids", () => {
    const progress = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "1",
        "package": "com.example",
        "bounds": "[72,1000][1008,1300]",
      },
      node({
        "class": "android.widget.ProgressBar",
        "resource-id": "android:id/progress",
        "bounds": "[130,1050][250,1170]",
      }) +
        text("android:id/message", "Loading…", "[300,1080][950,1140]") +
        text("android:id/progress_percent", "45%", "[130,1200][300,1260]")
    );
    expect(findAndroidAlert(android(progress, appWindow))).toMatchObject({
      title: "Loading…",
      buttons: [],
      cancel: { key: "back" },
    });
    expect(findAndroidAlert(android(progress, appWindow))?.message).toBeUndefined();

    const list = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "1",
        "package": "com.example",
        "bounds": "[72,150][1008,2250]",
      },
      node(
        {
          "class": "android.widget.ListView",
          "resource-id": "android:id/select_dialog_listview",
          "bounds": "[72,150][1008,2250]",
        },
        text("android:id/text1", "Red", "[130,200][950,320]") +
          node(
            { class: "android.widget.LinearLayout", bounds: "[72,320][1008,440]" },
            text("com.example:id/name", "Green", "[200,340][950,420]")
          ) +
          node({
            "class": "android.widget.TextView",
            "resource-id": "android:id/text1",
            "text": "Blue",
            "bounds": "[130,440][950,560]",
            "enabled": "false",
          })
      )
    );
    const alert = findAndroidAlert(android(list, appWindow))!;
    expect(alert).toMatchObject({
      buttons: [{ label: "Red" }, { label: "Green" }, { label: "Blue", disabled: true }],
      cancel: { key: "back" },
    });
    expect(() => findButtonByLabel(alert, "Blue")).toThrow('"Blue" is disabled');
    expect(alert.title).toBeUndefined();
  });

  it("finds an androidx list dialog that does not float by its title id", () => {
    const listDialog = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "1",
        "package": "com.example",
        "bounds": "[72,150][1008,2250]",
      },
      text("com.example:id/alertTitle", "Choose a color", "[130,200][950,270]") +
        node(
          {
            "class": "android.widget.ListView",
            "resource-id": "com.example:id/select_dialog_listview",
            "bounds": "[72,280][1008,440]",
          },
          text("android:id/text1", "Red", "[130,300][950,420]")
        )
    );
    const alert = findAndroidAlert(android(listDialog, appWindow))!;
    expect(alert).toMatchObject({ title: "Choose a color", buttons: [{ label: "Red" }] });
    expect(pickButton(alert, "dismiss").label).toBe("back");
  });

  it("does not report a full-screen activity that uses an alertTitle id", () => {
    const screen = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "1",
        "package": "com.example",
        "bounds": "[0,0][1080,2400]",
      },
      text("com.example:id/alertTitle", "Storage almost full", "[40,300][1040,380]") +
        button("com.example:id/ok", "OK", "[40,400][1040,520]")
    );
    expect(findAndroidAlert(android(screen))).toBeUndefined();
  });

  it("does not press back for a floating window that is not a dialog", () => {
    const overlay = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "1",
        "package": "com.example",
        "bounds": "[600,1200][1000,1500]",
      },
      button("com.example:id/expand", "Expand", "[620,1300][980,1400]")
    );
    const alert = findAndroidAlert(android(overlay, appWindow))!;
    expect(alert.cancel).toBeUndefined();
    expect(() => pickButton(alert, "dismiss")).toThrow('Buttons: "Expand".');
  });

  it("dismisses a one-button destructive dialog with back, not its button", () => {
    const deleteDialog = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "1",
        "package": "com.example",
        "bounds": "[72,900][1008,1500]",
      },
      text("android:id/alertTitle", "Delete account?", "[130,950][950,1020]") +
        button("android:id/button1", "DELETE", "[780,1380][980,1480]")
    );
    const alert = findAndroidAlert(android(deleteDialog, appWindow))!;
    expect(pickButton(alert, "dismiss").label).toBe("back");
    expect(pickButton(alert, "accept").label).toBe("DELETE");
  });

  const systemUiWindow = (children: string, focused = "true") =>
    node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "3",
        "window-focused": focused,
        "package": "com.android.systemui",
        "bounds": "[0,0][1080,2400]",
      },
      children
    );

  it("finds a Quick Settings dialog that SystemUI draws inside a full-screen window", () => {
    const internet = systemUiWindow(
      node(
        {
          "class": "android.widget.FrameLayout",
          "resource-id": "android:id/content",
          "bounds": "[43,430][1037,2041]",
        },
        text("com.android.systemui:id/internet_dialog_title", "Internet", "[432,500][647,580]") +
          button(
            "com.android.systemui:id/share_wifi_button",
            "Share Wi‑Fi",
            "[105,1885][373,1978]"
          ) +
          button("com.android.systemui:id/done_button", "Done", "[806,1885][974,1978]")
      )
    );
    const alert = findAndroidAlert(android(internet))!;
    expect(alert).toMatchObject({ title: "Internet", source: "system" });
    expect(pickButton(alert, "dismiss").label).toBe("back");
  });

  it("does not report an unfocused SystemUI window with inset content", () => {
    const panel = systemUiWindow(
      node(
        {
          "class": "android.widget.FrameLayout",
          "resource-id": "android:id/content",
          "bounds": "[43,430][1037,2041]",
        },
        button("com.android.systemui:id/settings", "Sound settings", "[920,1580][1040,1680]")
      ),
      "false"
    );
    expect(findAndroidAlert(android(panel, appWindow))).toBeUndefined();
  });

  it("does not report the notification shade, which has no android:id/content", () => {
    const shade = systemUiWindow(
      node(
        {
          "class": "android.widget.LinearLayout",
          "resource-id": "com.android.systemui:id/content",
          "bounds": "[43,1320][1037,1680]",
        },
        button("com.android.systemui:id/clear_all", "Clear all", "[700,1560][1000,1660]")
      )
    );
    expect(findAndroidAlert(android(shade, appWindow))).toBeUndefined();
  });

  it("does not report the power menu, whose content fills the screen", () => {
    const powerMenu = systemUiWindow(
      node(
        {
          "class": "android.widget.FrameLayout",
          "resource-id": "android:id/content",
          "bounds": "[0,0][1080,2400]",
        },
        button("com.android.systemui:id/power_off", "Power off", "[300,900][780,1100]")
      )
    );
    expect(findAndroidAlert(android(powerMenu, appWindow))).toBeUndefined();
  });

  it("dismisses an app-not-responding dialog with Wait", () => {
    const anr = node(
      {
        "class": "android.widget.FrameLayout",
        "window-type": "3",
        "package": "android",
        "bounds": "[28,984][1052,1488]",
      },
      text("android:id/alertTitle", "Maps isn't responding", "[94,1040][986,1120]") +
        button("android:id/aerr_close", "Close app", "[28,1200][1052,1330]") +
        button("android:id/aerr_wait", "Wait", "[28,1340][1052,1470]")
    );
    const alert = findAndroidAlert(android(anr, appWindow))!;
    expect(pickButton(alert, "dismiss").label).toBe("Wait");
  });
});

function ax(
  type: string,
  props: Partial<UiTreeNode> = {},
  children: UiTreeNode[] = []
): UiTreeNode {
  const role = type === "Button" ? "AXButton" : type === "StaticText" ? "AXStaticText" : "AXGroup";
  return { type, role, frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 }, ...props, children };
}

function iosTree(roots: UiTreeNode[], alertVisible = false): UiTree {
  return {
    schemaVersion: 1,
    source: "ax-service",
    roots,
    truncated: false,
    alertVisible,
    unsupportedFields: [],
  };
}

const scrollBar = ax("Other", {
  role: "AXAdjustable",
  label: "Vertical scroll bar, 2 pages",
  value: "0%",
});

describe("findIosAlert", () => {
  it("reads a system permission alert from the system app over the covered app", () => {
    const title = "Allow “Maps” to use your location?";
    const tree = iosTree(
      [
        ax("Other", { label: " ", bundleId: "com.apple.springboard" }, [
          ax("Application", { covered: true }, [ax("Button", { label: "Search", covered: true })]),
          ax("Application", {}, [
            ax("Group", { label: title }, [
              ax("StaticText", { label: title }),
              ax("StaticText", {
                label: "Your location is used to show your position on the map.",
              }),
              scrollBar,
              ax("Button", { label: "Allow Once" }),
              ax("Button", { label: "Allow While Using App" }),
              ax("Button", { label: "Don’t Allow" }),
            ]),
          ]),
        ]),
        ax("Other", { label: "Maps", bundleId: "com.apple.Maps", covered: true }),
      ],
      true
    );
    const alert = findIosAlert(tree)!;
    expect(alert).toMatchObject({
      title,
      message: "Your location is used to show your position on the map.",
      buttons: [
        { label: "Allow Once" },
        { label: "Allow While Using App" },
        { label: "Don’t Allow" },
      ],
      source: "system",
    });
    expect(pickButton(alert, "accept").label).toBe("Allow While Using App");
  });

  it("reads a web page confirm() in Safari, whose text is a value", () => {
    const tree = iosTree([
      ax("Other", { label: "Safari", bundleId: "com.apple.mobilesafari" }, [
        ax("WebView", { identifier: "WebView" }, [
          ax("Other", { identifier: "SFDialogView" }, [
            ax("StaticText", { identifier: "SFDialogViewMessageText" }, [
              ax("StaticText", { value: "Delete this note?" }),
              scrollBar,
            ]),
            ax("Button", { label: "Cancel" }, [ax("StaticText", { label: "Cancel" })]),
            ax("Button", { label: "OK" }, [ax("StaticText", { label: "OK" })]),
          ]),
        ]),
        ax("Button", { label: "Back", identifier: "BackButton" }),
      ]),
    ]);
    expect(findIosAlert(tree)).toMatchObject({
      title: "Delete this note?",
      buttons: [{ label: "Cancel" }, { label: "OK" }],
      source: "app",
    });
  });

  it("reads an app alert with a text field while the keyboard covers nothing", () => {
    const field = ax("TextField", { role: "AXTextField", editable: true, value: "Jane" });
    const tree = iosTree([
      ax("Other", { label: "Notes", bundleId: "com.example.notes" }, [
        ax("Application", {}, [
          ax("Other", {}, [ax("Button", { label: "Rename" })]),
          ax("Other", {}, [
            ax("Group", { label: "Your name" }, [
              ax("StaticText", { label: "Your name" }),
              ax("StaticText", { label: "Type it" }),
              field,
              ax("Button", { label: "Cancel" }),
              ax("Button", { label: "Submit" }),
            ]),
          ]),
        ]),
        ax("Application", {}, [ax("Other", { identifier: "inputView" })]),
      ]),
    ]);
    expect(findIosAlert(tree)).toMatchObject({
      title: "Your name",
      message: "Type it",
      buttons: [{ label: "Cancel" }, { label: "Submit" }],
      source: "app",
    });
  });

  it("takes the source from the system app's root when alertVisible is false", () => {
    const tree = iosTree([
      ax("Other", { label: " ", bundleId: "com.apple.springboard" }, [
        ax("Application", {}, [
          ax("Other", {}, [
            ax("Group", { label: "Allow “Probe” to access your camera?" }, [
              ax("StaticText", { label: "Allow “Probe” to access your camera?" }),
              ax("Button", { label: "Don’t Allow" }),
              ax("Button", { label: "Allow" }),
            ]),
          ]),
        ]),
      ]),
    ]);
    expect(findIosAlert(tree)?.source).toBe("system");
  });

  it("does not report a full-width sheet, even over a covered app", () => {
    const full = { x: 0, y: 0.07, width: 1, height: 0.93 };
    const sheet = ax("Other", { frame: full }, [
      ax("Button", { label: "Cancel" }),
      ax("StaticText", { role: "AXHeading", label: "Settings Sheet" }),
      ax("Button", { label: "Done" }),
    ]);
    const back = ax("Button", { label: "Back", covered: true });
    const tree = iosTree([
      ax("Other", { bundleId: "com.example" }, [ax("Application", {}, [back, sheet])]),
    ]);
    expect(findIosAlert(tree)).toBeUndefined();
  });

  it("does not report a narrow sheet over a covered app", () => {
    const sheet = ax("Other", { frame: { x: 0.05, y: 0.07, width: 0.9, height: 0.93 } }, [
      ax("StaticText", { role: "AXHeading", label: "Edit profile" }),
      ax("Button", { label: "Done" }),
    ]);
    const back = ax("Button", { label: "Back", covered: true });
    const tree = iosTree([
      ax("Other", { bundleId: "com.example" }, [ax("Application", {}, [back, sheet])]),
    ]);
    expect(findIosAlert(tree)).toBeUndefined();
  });

  it("prefers the alert in the topmost window", () => {
    const card = ax("Group", { label: "Card" }, [ax("Button", { label: "Edit" })]);
    const alert = ax("Group", { label: "Saved" }, [
      ax("StaticText", { label: "Saved" }),
      ax("Button", { label: "Got it" }),
    ]);
    const tree = iosTree([
      ax("Other", { bundleId: "com.example" }, [
        ax("Application", {}, [ax("Other", {}, [card]), ax("Other", {}, [alert])]),
      ]),
    ]);
    expect(findIosAlert(tree)?.title).toBe("Saved");
  });

  it("taps outside a popover away from the navigation bar", () => {
    const region = ax("Other", { identifier: "PopoverDismissRegion" });
    const bar = ax("NavigationBar", { frame: { x: 0, y: 0.07, width: 1, height: 0.25 } });
    const frame = { x: 0.2, y: 0.5, width: 0.6, height: 0.3 };
    const popover = ax("Popover", { frame }, [
      ax("Group", { frame }, [
        ax("Button", { label: "Option A" }),
        ax("Button", { label: "Option B" }),
      ]),
    ]);
    const tree = iosTree([
      ax("Other", { bundleId: "com.example" }, [
        ax("Application", {}, [bar, ax("Other", {}, [region, popover])]),
      ]),
    ]);
    expect(pickButton(findIosAlert(tree)!, "dismiss").frame.y).toBe(0.88);
  });

  it("dismisses an action sheet popover outside it, and does not report a tip popover", () => {
    const region = ax("Other", { label: "dismiss popup", identifier: "PopoverDismissRegion" });
    const sheetFrame = { x: 0.2, y: 0.24, width: 0.6, height: 0.21 };
    const sheet = ax("Popover", { frame: sheetFrame }, [
      ax("Other", { frame: sheetFrame }, [
        ax("Group", { label: "Pick one", frame: sheetFrame }, [
          ax("StaticText", { label: "Pick one" }),
          ax("Button", { label: "Option A" }),
          ax("Button", { label: "Option B" }),
        ]),
      ]),
    ]);
    const app = (popover: UiTreeNode) =>
      iosTree([
        ax("Other", { bundleId: "com.example" }, [
          ax("Application", {}, [ax("Other", {}, [region, popover])]),
        ]),
      ]);
    const alert = findIosAlert(app(sheet))!;
    expect(alert.buttons.map((b) => b.label)).toEqual(["Option A", "Option B"]);
    const outside = pickButton(alert, "dismiss");
    expect(outside.label).toBe("outside the popover");
    expect(outside.frame.y).toBeGreaterThan(sheetFrame.y + sheetFrame.height);
    expect(outside.frame.y).toBeLessThanOrEqual(0.88);

    const oneOption = ax("Popover", { frame: sheetFrame }, [
      ax("Group", { label: "Photo", frame: sheetFrame }, [ax("Button", { label: "Delete photo" })]),
    ]);
    expect(pickButton(findIosAlert(app(oneOption))!, "dismiss").label).toBe("outside the popover");
    const oneDone = ax("Popover", { frame: sheetFrame }, [
      ax("Group", { label: "Export", frame: sheetFrame }, [ax("Button", { label: "Done" })]),
    ]);
    expect(pickButton(findIosAlert(app(oneDone))!, "dismiss").label).toBe("outside the popover");

    const tip = ax("Popover", { frame: { x: 0.18, y: 0.68, width: 0.8, height: 0.23 } }, [
      ax("StaticText", { role: "AXHeading", label: "View Bookmarks" }),
      ax("Button", { label: "Close", identifier: "xmark.circle.fill" }),
    ]);
    expect(findIosAlert(app(tip))).toBeUndefined();
  });

  it("finds an iPhone action sheet a few points from the screen edges", () => {
    const frame = { x: 0.02, y: 0.765, width: 0.959, height: 0.195 };
    const sheet = ax("Group", { frame }, [
      ax("Button", { label: "Delete Contact" }),
      ax("Button", { label: "Cancel" }),
    ]);
    const tree = iosTree([
      ax("Other", { bundleId: "com.apple.MobileAddressBook" }, [
        ax("Application", {}, [ax("Other", {}, [sheet])]),
      ]),
    ]);
    const alert = findIosAlert(tree)!;
    expect(alert.buttons.map((b) => b.label)).toEqual(["Delete Contact", "Cancel"]);
    expect(pickButton(alert, "dismiss").label).toBe("Cancel");
  });

  it("finds an action sheet in a popover that reaches the screen edge", () => {
    const frame = { x: 0.378, y: 0.07, width: 0.597, height: 0.21 };
    const popover = ax("Popover", { frame }, [
      ax("Group", { label: "Share to", frame }, [
        ax("StaticText", { label: "Share to" }),
        ax("Button", { label: "Copy link" }),
        ax("Button", { label: "Save" }),
      ]),
    ]);
    const tree = iosTree([
      ax("Other", { bundleId: "com.example" }, [
        ax("Application", {}, [
          ax("Other", {}, [ax("Other", { identifier: "PopoverDismissRegion" }), popover]),
        ]),
      ]),
    ]);
    const alert = findIosAlert(tree)!;
    expect(alert.buttons.map((b) => b.label)).toEqual(["Copy link", "Save"]);
    expect(pickButton(alert, "dismiss").label).toBe("outside the popover");
  });

  describe("with the keyboard up", () => {
    const screen = { x: 0, y: 0, width: 1, height: 1 };
    const predictions = { x: 0, y: 0.625, width: 1, height: 0.05 };
    // The keyboard's windows follow the app's, as the accessibility service reports them.
    const keyboardWindows = [
      ax("Application", { frame: screen }, [
        ax("Other", { frame: screen }, [
          ax("Other", { identifier: "inputView", frame: { ...predictions, height: 0.375 } }),
        ]),
      ]),
      ax("Application", { frame: screen }, [
        ax("Other", { frame: screen }, [
          ax("Other", { frame: { x: 0, y: -0.062, width: 1, height: 1.423 } }),
          ax("Other", { label: "Typing Predictions", frame: predictions }, [
            ax("Button", { label: "Probes", frame: { ...predictions, x: 0.333, width: 0.333 } }),
          ]),
          ax("Keyboard", { frame: { x: 0, y: 0.675, width: 1, height: 0.259 } }, [
            ax("Key", { label: "g", frame: { x: 0.454, y: 0.745, width: 0.098, height: 0.062 } }),
          ]),
        ]),
      ]),
    ];
    const app = (frame: DescribeFrame, buttons: string[], windows = keyboardWindows) =>
      iosTree([
        ax("Other", { bundleId: "com.example", frame: screen }, [
          ax("Application", { frame: screen }, [
            ax("Other", { frame: screen }, [
              ax("Other", {
                label: "dismiss popup",
                identifier: "PopoverDismissRegion",
                frame: screen,
              }),
              ax("Popover", { frame }, [
                ax(
                  "Group",
                  { label: "Discard?", frame },
                  buttons.map((label) => ax("Button", { label }))
                ),
              ]),
            ]),
          ]),
          ...windows,
        ]),
      ]);

    it("taps outside a popover above the keyboard and its predictions bar", () => {
      const frame = { x: 0.025, y: 0.089, width: 0.597, height: 0.193 };
      const outside = pickButton(findIosAlert(app(frame, ["Discard Changes"]))!, "dismiss");
      expect(outside.label).toBe("outside the popover");
      expect(outside.frame.y).toBeGreaterThan(frame.y + frame.height);
      expect(outside.frame.y).toBeLessThan(predictions.y);
    });

    it("taps nothing when the keyboard leaves no point outside the popover", () => {
      const frame = { x: 0.2, y: 0.1, width: 0.6, height: 0.55 };
      const alert = findIosAlert(app(frame, ["Share", "Duplicate"]))!;
      expect(alert.cancel).toBeUndefined();
      expect(() => pickButton(alert, "dismiss")).toThrow(
        /leave no point above or below the popover/
      );
      const done = findIosAlert(app(frame, ["Done"]))!;
      expect(() => pickButton(done, "dismiss")).toThrow(
        /leave no point above or below the popover/
      );
      expect(pickButton(findIosAlert(app(frame, ["Share", "Cancel"]))!, "dismiss").label).toBe(
        "Cancel"
      );
    });

    it("falls back to the buttons when nothing is in front of the popover", () => {
      const frame = { x: 0.2, y: 0.05, width: 0.6, height: 0.9 };
      expect(pickButton(findIosAlert(app(frame, ["Done"], []))!, "dismiss").label).toBe("Done");
      expect(() =>
        pickButton(findIosAlert(app(frame, ["Share", "Duplicate"], []))!, "dismiss")
      ).toThrow(/No button of the alert reads as "dismiss"/);
    });

    it("ignores the popover's own children when the popover is the root node", () => {
      const frame = { x: 0.2, y: 0.1, width: 0.6, height: 0.2 };
      const rootPopover = iosTree([
        ax("Popover", { frame }, [
          ax("Other", { identifier: "PopoverDismissRegion", frame: screen }),
          ax("Group", { label: "Discard?", frame }, [
            ax("Button", {
              label: "Discard",
              frame: { x: 0.2, y: 0.15, width: 0.6, height: 0.08 },
            }),
          ]),
        ]),
      ]);
      const outside = pickButton(findIosAlert(rootPopover)!, "dismiss");
      expect(outside.label).toBe("outside the popover");
      expect(outside.frame.y).toBeGreaterThan(frame.y + frame.height);
    });

    describe("in landscape", () => {
      // The predictions bar is inset, and a container in it reaches past the screen.
      const bar = { x: 0.086, y: 0.443, width: 0.828, height: 0.109 };
      const landscape = [
        ax("Application", { frame: screen }, [
          ax("Other", { frame: screen }, [
            ax("Other", { identifier: "SystemInputAssistantView", frame: bar }, [
              ax("Other", { identifier: "CenterPageView", frame: bar }, [
                ax("Other", { frame: { ...bar, y: -1.05, height: 3.095 } }),
                ax("Other", { label: "Typing Predictions", frame: bar }),
              ]),
            ]),
            ax("Keyboard", { frame: { ...bar, y: 0.552, height: 0.44 } }),
          ]),
        ]),
      ];

      it("reads the predictions bar by the part its containers show", () => {
        const frame = { x: 0.093, y: 0.15, width: 0.275, height: 0.1 };
        const outside = pickButton(findIosAlert(app(frame, ["Share"], landscape))!, "dismiss");
        expect(outside.label).toBe("outside the popover");
        expect(outside.frame.y).toBeGreaterThan(frame.y + frame.height);
        expect(outside.frame.y).toBeLessThan(bar.y);
      });

      it("does not tap the edge where the popover meets the bar", () => {
        const frame = { x: 0.093, y: 0.025, width: 0.275, height: bar.y - 0.002 - 0.025 };
        expect(() =>
          pickButton(findIosAlert(app(frame, ["Share"], landscape))!, "dismiss")
        ).toThrow(/leave no point above or below the popover/);
      });
    });
  });

  it("does not tap outside for an alert that is not in the popover", () => {
    const region = ax("Other", { label: "dismiss popup", identifier: "PopoverDismissRegion" });
    const tip = ax("Popover", {}, [ax("Button", { label: "Close" })]);
    const alert = ax("Group", { label: "Saved" }, [
      ax("StaticText", { label: "Saved" }),
      ax("Button", { label: "Got it" }),
    ]);
    const tree = iosTree([
      ax("Other", { bundleId: "com.example" }, [
        ax("Application", {}, [ax("Other", {}, [region, tip]), ax("Other", {}, [alert])]),
      ]),
    ]);
    expect(findIosAlert(tree)).toMatchObject({ title: "Saved", buttons: [{ label: "Got it" }] });
    expect(findIosAlert(tree)?.cancel).toBeUndefined();
  });

  it("refuses to press a disabled button", () => {
    const tree = iosTree([
      ax("Other", { bundleId: "com.example" }, [
        ax("Application", {}, [
          ax("Group", { label: "Your name" }, [
            ax("Button", { label: "Cancel" }),
            ax("Button", { label: "Submit", disabled: true }),
          ]),
        ]),
      ]),
    ]);
    const alert = findIosAlert(tree)!;
    expect(() => findButtonByLabel(alert, "Submit")).toThrow(/"Submit" is disabled/);
    expect(pickButton(alert, "dismiss").label).toBe("Cancel");
  });

  it("finds nothing on a plain screen", () => {
    const back = ax("Button", { label: "Back" });
    expect(findIosAlert(iosTree([ax("Application", {}, [back])]))).toBeUndefined();
  });
});

describe("pickButton", () => {
  it("prefers the persistent grant of an iOS location prompt", () => {
    const alert = found(["Allow Once", "Allow While Using App", "Don’t Allow"]);
    expect(pickButton(alert, "accept").label).toBe("Allow While Using App");
    expect(pickButton(alert, "dismiss").label).toBe("Don’t Allow");
  });

  it("presses the only button of a one-button alert for either action", () => {
    expect(pickButton(found(["Close"]), "accept").label).toBe("Close");
    expect(pickButton(found(["Close"]), "dismiss").label).toBe("Close");
    expect(pickButton(found(["Got it"]), "dismiss").label).toBe("Got it");
  });

  it("does not dismiss with the only button when it acts, such as Delete", () => {
    expect(() => pickButton(found(["Delete"]), "dismiss")).toThrow(
      'No button of the alert reads as "dismiss". Buttons: "Delete".'
    );
  });

  it("refuses a disabled preferred button instead of pressing another one", () => {
    const frame = { x: 0.1, y: 0.4, width: 0.8, height: 0.05 };
    const alert: FoundAlert = {
      buttons: [
        { label: "Open", frame },
        { label: "OK", frame, disabled: true },
      ],
      source: "app",
    };
    expect(() => pickButton(alert, "accept")).toThrow(/"OK" is disabled/);
  });

  it("lists the buttons when none reads as the action", () => {
    expect(() => pickButton(found(["Red", "Blue"]), "accept")).toThrow(
      'No button of the alert reads as "accept". Buttons: "Red", "Blue".'
    );
  });
});

describe("findButtonByLabel", () => {
  it("matches case and apostrophe style loosely", () => {
    const alert = found(["Allow", "Don’t Allow"]);
    expect(findButtonByLabel(alert, "don't allow").label).toBe("Don’t Allow");
  });

  it("names the buttons when the label is missing", () => {
    expect(() => findButtonByLabel(found(["Allow"]), "Later")).toThrow(
      'The alert has no button "Later". Buttons: "Allow".'
    );
  });
});
