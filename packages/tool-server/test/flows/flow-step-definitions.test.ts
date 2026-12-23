import { describe, it, expect } from "vitest";
import {
  summarizeStep,
  summarizeSteps,
  stepTarget,
  describeWhenCondition,
} from "../../src/tools/flows/flow-step-definitions";
import { parseFlow, serializeFlow, type FlowStep } from "../../src/tools/flows/flow-utils";

interface Case<S extends FlowStep = FlowStep> {
  /** What the step reads as in a finished recording's summary, first line of its flow. */
  summary: string;
  /** What a run report names as the step's target, or undefined for a step that addresses nothing. */
  target: string | undefined;
  step: S;
}

/**
 * One case per step kind. Keying by {@link FlowStep} kind makes a kind added
 * without wording here fail to compile — the same gate the definitions
 * themselves carry. The value type closes what a bare `readonly Case[]` left
 * open: a NON-EMPTY tuple of cases whose `step` is narrowed to the key's own
 * kind, so neither an empty list nor a case for some other kind can pass for a
 * kind's coverage.
 */
type CaseTable = {
  [K in FlowStep["kind"]]: readonly [
    Case<Extract<FlowStep, { kind: K }>>,
    ...Case<Extract<FlowStep, { kind: K }>>[],
  ];
};

const CASES = {
  "tool": [
    {
      step: { kind: "tool", name: "keyboard", args: { text: "hi" } },
      summary: '1. tool: keyboard {"text":"hi"}',
      target: undefined,
    },
    {
      // The pre-step sleep changes what replays, so the summary spells it; the
      // report target still names nothing, because a tool step addresses no element.
      step: { kind: "tool", name: "screenshot", args: { scale: 0.2 }, delayMs: 500 },
      summary: '1. tool: screenshot {"scale":0.2} (after 500ms)',
      target: undefined,
    },
    {
      // The ceiling itself: setTimeout accepts 2³¹−1, so this is a real
      // ~24.8-day sleep the runner performs and the label must keep.
      step: { kind: "tool", name: "screenshot", args: {}, delayMs: 2 ** 31 - 1 },
      summary: "1. tool: screenshot {} (after 2147483647ms)",
      target: undefined,
    },
    {
      // One past it sleeps a clamped tick instead, so the summary describes no
      // delay. This bound is not hand-edit-only: `flow-add-step`'s `delayMs` is
      // `z.number().int().min(0)` with no ceiling, so the recorder's own
      // per-step line renders it too.
      step: { kind: "tool", name: "screenshot", args: {}, delayMs: 2 ** 31 },
      summary: "1. tool: screenshot {}",
      target: undefined,
    },
    {
      // Below setTimeout's 1ms floor, likewise no delay to describe. This one
      // IS hand-edit-only — that `.int()` admits no value between 0 and 1.
      step: { kind: "tool", name: "screenshot", args: {}, delayMs: 0.5 },
      summary: "1. tool: screenshot {}",
      target: undefined,
    },
    {
      // A summary entry is one line: a line break in the name must not split it.
      step: { kind: "tool", name: "key\nboard", args: {} },
      summary: "1. tool: key\\nboard {}",
      target: undefined,
    },
  ],
  "echo": [
    {
      step: { kind: "echo", message: "checkout starts here" },
      summary: "1. echo: checkout starts here",
      target: undefined,
    },
    {
      step: { kind: "echo", message: "first\r\nsecond\u001b[2J" },
      summary: "1. echo: first\\r\\nsecond\\u001b[2J",
      target: undefined,
    },
  ],
  "launch": [
    {
      step: { kind: "launch", app: "com.example.app" },
      summary: "1. launch: com.example.app",
      target: undefined,
    },
    {
      step: { kind: "launch", app: "com.example\napp" },
      summary: "1. launch: com.example\\napp",
      target: undefined,
    },
    {
      step: { kind: "launch", app: { ios: "com.example.ios", android: "com.example.android" } },
      summary: '1. launch: {"ios":"com.example.ios","android":"com.example.android"}',
      target: undefined,
    },
  ],
  "run": [
    {
      step: { kind: "run", flow: "../shared/login.yaml" },
      summary: "1. run: ../shared/login.yaml",
      target: "../shared/login.yaml",
    },
    {
      // Only the basename is pattern-checked, so a directory can carry a line break.
      step: { kind: "run", flow: "sub\ndir/login.yaml" },
      summary: "1. run: sub\\ndir/login.yaml",
      target: "sub\\ndir/login.yaml",
    },
  ],
  "device": [
    {
      step: { kind: "device", device: "alice", steps: [{ kind: "echo", message: "hi" }] },
      summary: "1. device: alice (1 step)",
      target: "alice",
    },
  ],
  "when": [
    {
      step: {
        kind: "when",
        condition: { kind: "platform", platform: "ios" },
        steps: [{ kind: "echo", message: "ios only" }],
      },
      summary: "1. when: platform ios (1 step)",
      target: "platform ios",
    },
    {
      step: {
        kind: "when",
        condition: {
          kind: "ui",
          condition: "text",
          selector: { identifier: "status" },
          expectedText: "Ready",
          textMatch: "equals",
        },
        steps: [
          { kind: "echo", message: "ready" },
          { kind: "wait", ms: 10 },
        ],
      },
      // The plural arm; `when #1` above pins the singular one. `parseFlow`
      // refuses an empty guarded block, so no count below 1 is renderable.
      summary: '1. when: text {"id":"status"} == "Ready" (2 steps)',
      target: 'id=status equals "Ready"',
    },
  ],
  "tap": [
    {
      step: { kind: "tap", selector: { text: "Submit" } },
      summary: '1. tap: {"text":"Submit"}',
      target: '"Submit"',
    },
    {
      // A state prints bare, after the fields and before the scopes.
      step: {
        kind: "tap",
        selector: { role: "Switch", checked: false, next: { text: "Wi-Fi" } },
      },
      summary: '1. tap: {"checked":false,"next":{"text":"Wi-Fi"},"role":"Switch"}',
      target: 'role=Switch checked=false next ("Wi-Fi")',
    },
    {
      // An index prints after the states and before the scopes.
      step: {
        kind: "tap",
        selector: { text: "Row", index: 1, within: { identifier: "list" } },
      },
      summary: '1. tap: {"index":1,"text":"Row","within":{"id":"list"}}',
      target: '"Row" index=1 within (id=list)',
    },
    {
      step: { kind: "tap", x: 0.5, y: 0.25 },
      summary: "1. tap: (0.5, 0.25)",
      target: "(0.5, 0.25)",
    },
    {
      // Not `times: 2` — that is the count a constant `×2` would also produce.
      step: { kind: "tap", selector: { text: "Submit" }, times: 3 },
      summary: '1. tap: {"text":"Submit"} ×3',
      target: '"Submit"',
    },
    {
      // A selector carrying several fields at once. The summary's key order is
      // normalised (sorted), so a raw in-memory step and a parsed one, whose
      // keys arrive in the zod schema's order, render the same; the report
      // target keeps its own fixed concatenation order instead.
      step: {
        kind: "tap",
        selector: { text: "Save", identifier: "save-btn", role: "button" },
      },
      summary: '1. tap: {"id":"save-btn","role":"button","text":"Save"}',
      target: '"Save" id=save-btn role=button',
    },
    {
      // parseTapTimes normalizes `times: 1` to absent, so no file spells a
      // single tap with a count and `×1` must never render.
      step: { kind: "tap", x: 0.5, y: 0.25, times: 1 },
      summary: "1. tap: (0.5, 0.25)",
      target: "(0.5, 0.25)",
    },
    {
      // The universal selector prints as CSS spells it — the `*` is what keeps
      // a scope-only target from rendering as an empty label. A scopeless
      // `{ any: true }` is not authorable: selectorToYaml rejects it, so the
      // scoped shape below is the reachable one.
      step: { kind: "tap", selector: { any: true, within: { identifier: "nav" } } },
      summary: '1. tap: {"any":true,"within":{"id":"nav"}}',
      target: "* within (id=nav)",
    },
  ],
  "long-press": [
    {
      // A loose selector spells as the bare string the YAML carries.
      step: { kind: "long-press", selector: { text: "row-1", loose: true }, duration: 900 },
      summary: '1. long-press: "row-1" for 900ms',
      target: '"row-1"',
    },
    {
      step: { kind: "long-press", x: 0.4, y: 0.5 },
      summary: "1. long-press: (0.4, 0.5)",
      target: "(0.4, 0.5)",
    },
  ],
  "swipe": [
    {
      step: { kind: "swipe", direction: "left" },
      summary: "1. swipe: left",
      target: "left",
    },
    {
      // A `from` anchor reads the same on both surfaces, each in its own
      // selector spelling.
      step: {
        kind: "swipe",
        from: { selector: { text: "Card", loose: true } },
        direction: "right",
      },
      summary: '1. swipe: right from "Card"',
      target: 'right from "Card"',
    },
    {
      step: { kind: "swipe", by: { x: 0.25, y: -0.4 } },
      summary: "1. swipe: by x=0.25, y=-0.4",
      target: "by x=0.25, y=-0.4",
    },
    {
      // The two target shapes crossed: a point anchor travelling to a selector.
      step: {
        kind: "swipe",
        from: { x: 0.1, y: 0.2 },
        to: { selector: { identifier: "destination" } },
      },
      summary: '1. swipe: to {"id":"destination"} from (0.1, 0.2)',
      target: "to id=destination from (0.1, 0.2)",
    },
    {
      // `momentum` and `duration` change what replays, so the summary spells
      // them; the report's target names the travel alone, as the other
      // gestures' targets do.
      step: { kind: "swipe", direction: "left", momentum: false, duration: 800 },
      summary: "1. swipe: left (momentum-free, 800ms)",
      target: "left",
    },
  ],
  "type": [
    {
      step: { kind: "type", into: { identifier: "email" }, text: "a@b.c" },
      summary: '1. type: {"id":"email"} ← "a@b.c"',
      target: 'into id=email ← "a@b.c"',
    },
    {
      // The text is JSON-quoted, so embedded quotes and control characters
      // stay unambiguous in the one-line summary.
      step: { kind: "type", into: { identifier: "bio" }, text: 'say "hi"\none' },
      summary: '1. type: {"id":"bio"} ← "say \\"hi\\"\\none"',
      target: 'into id=bio ← "say \\"hi\\"\\none"',
    },
    {
      // Two steps differing only by the typed text must not collapse to the
      // same report target, the way await/assert targets carry their
      // expectation.
      step: { kind: "type", into: { identifier: "email" }, text: "other@b.c" },
      summary: '1. type: {"id":"email"} ← "other@b.c"',
      target: 'into id=email ← "other@b.c"',
    },
    {
      // `clear` changes what the field holds after replay, so the summary
      // spells it; the target names the field and text alone.
      step: { kind: "type", into: { identifier: "email" }, text: "a@b.c", clear: true },
      summary: '1. type: {"id":"email"} ← "a@b.c" (clear first)',
      target: 'into id=email ← "a@b.c"',
    },
  ],
  "await": [
    {
      step: {
        kind: "await",
        condition: "visible",
        selector: { text: "Home", within: { identifier: "nav" } },
      },
      summary: '1. await: visible {"text":"Home","within":{"id":"nav"}}',
      target: 'visible "Home" within (id=nav)',
    },
  ],
  "assert": [
    {
      step: {
        kind: "assert",
        condition: "text",
        selector: { identifier: "status" },
        expectedText: "Done",
        textMatch: "matches",
      },
      summary: '1. assert: text {"id":"status"} matches /Done/',
      target: "id=status matches /Done/",
    },
    {
      // A block scalar (`matches: |`) ends the pattern in a newline.
      step: {
        kind: "assert",
        condition: "text",
        selector: { identifier: "status" },
        expectedText: "^Done\\d\n",
        textMatch: "matches",
      },
      summary: '1. assert: text {"id":"status"} matches /^Done\\d\\n/',
      target: "id=status matches /^Done\\d\\n/",
    },
  ],
  // Summarized under `await`, the key the flow file spells it with, not under
  // its kind; its tuning fields are not part of either rendering.
  "idle": [
    { step: { kind: "idle" }, summary: "1. await: screen idle", target: undefined },
    {
      step: { kind: "idle", stableFor: 500, timeout: 8000 },
      summary: "1. await: screen idle",
      target: undefined,
    },
  ],
  "wait": [{ step: { kind: "wait", ms: 250 }, summary: "1. wait: 250ms", target: undefined }],
  "scroll-to": [
    {
      step: { kind: "scroll-to", target: { text: "Footer" }, direction: "up" },
      summary: '1. scroll-to: {"text":"Footer"} (up)',
      target: '"Footer" (up)',
    },
    {
      // The report omits the default direction; the summary spells it, because
      // it is the line read against the YAML, where the direction is either
      // explicit or the bare-string sugar's implicit `down`.
      step: { kind: "scroll-to", target: { text: "Footer" }, direction: "down" },
      summary: '1. scroll-to: {"text":"Footer"} (down)',
      target: '"Footer"',
    },
    {
      step: {
        kind: "scroll-to",
        target: { text: "Footer" },
        direction: "down",
        within: { identifier: "list" },
      },
      summary: '1. scroll-to: {"text":"Footer"} (down) within {"id":"list"}',
      target: '"Footer" in scroll container (id=list)',
    },
    {
      // The scroll container and a scope ON the target selector are different
      // relationships, and a step may carry both: the report has to keep them
      // apart, or these two steps read alike while scrolling different things.
      step: {
        kind: "scroll-to",
        target: { text: "Footer", within: { identifier: "list" } },
        direction: "down",
      },
      summary: '1. scroll-to: {"text":"Footer","within":{"id":"list"}} (down)',
      target: '"Footer" within (id=list)',
    },
    {
      step: {
        kind: "scroll-to",
        target: { text: "Delete", within: { identifier: "cards" } },
        direction: "up",
        within: { identifier: "settings" },
      },
      summary:
        '1. scroll-to: {"text":"Delete","within":{"id":"cards"}} (up) within {"id":"settings"}',
      target: '"Delete" within (id=cards) (up) in scroll container (id=settings)',
    },
  ],
  "pinch": [
    {
      step: { kind: "pinch", selector: { identifier: "map" }, scale: 2 },
      summary: '1. pinch: scale 2 on {"id":"map"}',
      target: "id=map (scale 2)",
    },
    { step: { kind: "pinch", scale: 0.5 }, summary: "1. pinch: scale 0.5", target: "scale 0.5" },
  ],
  "rotate": [
    {
      step: { kind: "rotate", selector: { identifier: "photo" }, by: 90 },
      summary: '1. rotate: by 90° on {"id":"photo"}',
      target: "id=photo (by 90°)",
    },
    { step: { kind: "rotate", by: -45 }, summary: "1. rotate: by -45°", target: "by -45°" },
  ],
  "fold": [
    { step: { kind: "fold", posture: "open" }, summary: "1. fold: open", target: "open" },
    { step: { kind: "fold", angle: 120 }, summary: "1. fold: 120°", target: "120°" },
  ],
  "system-settings": [
    {
      step: {
        kind: "system-settings",
        settings: { appearance: "dark", language: ["de-DE", "en-US"], boldText: true },
      },
      summary: "1. system-settings: appearance=dark, language=[de-DE, en-US], boldText=true",
      target: "appearance=dark, language=[de-DE, en-US], boldText=true",
    },
  ],
  "snapshot": [
    { step: { kind: "snapshot", name: "home" }, summary: "1. snapshot: home", target: '"home"' },
    {
      step: { kind: "snapshot", name: "home", cropOn: { identifier: "card" } },
      summary: '1. snapshot: home cropOn {"id":"card"}',
      target: '"home" cropOn id=card',
    },
    {
      step: { kind: "snapshot", name: "home", maxMismatch: 2.5 },
      summary: "1. snapshot: home maxMismatch 2.5",
      target: '"home"',
    },
    {
      // `maxMismatch: 0` — pixel-exact, the strictest setting a flow can ask
      // for and the one value a truthiness guard would drop from the line.
      step: { kind: "snapshot", name: "home", maxMismatch: 0 },
      summary: "1. snapshot: home maxMismatch 0",
      target: '"home"',
    },
    {
      // Both suffixes together: the order they concatenate in is otherwise
      // pinned by nothing, and this is the shape a real baseline step takes.
      step: { kind: "snapshot", name: "cart", cropOn: { identifier: "total" }, maxMismatch: 1.5 },
      summary: '1. snapshot: cart cropOn {"id":"total"} maxMismatch 1.5',
      target: '"cart" cropOn id=total',
    },
  ],
  "script": [
    {
      step: { kind: "script", path: "scripts/seed.mjs" },
      summary: "1. script: scripts/seed.mjs",
      target: "scripts/seed.mjs",
    },
    {
      step: { kind: "script", path: "sub\ndir/seed.mjs" },
      summary: "1. script: sub\\ndir/seed.mjs",
      target: "sub\\ndir/seed.mjs",
    },
    {
      // `timeout` changes what replays, so it rides the summary — the report
      // target names only the file the step runs.
      step: { kind: "script", path: "scripts/seed.mjs", timeout: 30000 },
      summary: "1. script: scripts/seed.mjs (timeout 30000ms)",
      target: "scripts/seed.mjs",
    },
    {
      // A flow-relative path that climbs out of the flow's own directory: the
      // as-written spelling reaches both surfaces unchanged, so the author can
      // find the file the step names.
      step: { kind: "script", path: "../shared/seed.mjs" },
      summary: "1. script: ../shared/seed.mjs",
      target: "../shared/seed.mjs",
    },
  ],
  "output-check": [
    {
      // Spelled `assert:` in the file, so the summary says so.
      step: {
        kind: "output-check",
        check: { path: "user.role", test: "equals", expected: "admin" },
      },
      summary: '1. assert: output user.role equals "admin"',
      target: 'output user.role equals "admin"',
    },
  ],
} satisfies CaseTable;

const CASE_LIST: [string, Case][] = Object.entries(CASES).flatMap(([kind, cases]) =>
  (cases as readonly Case[]).map((c, i): [string, Case] => [
    cases.length > 1 ? `${kind} #${i + 1}` : kind,
    c,
  ])
);

describe("flow step definitions", () => {
  describe.each(CASE_LIST)("%s", (_label, testCase) => {
    it("summarizes the recorded step", () => {
      expect(summarizeSteps({ executionPrerequisite: "", steps: [testCase.step] })).toEqual([
        testCase.summary,
      ]);
    });

    it("names what the step acts on", () => {
      expect(stepTarget(testCase.step)).toBe(testCase.target);
    });
  });

  it("numbers summary lines by position in the flow", () => {
    expect(
      summarizeSteps({
        executionPrerequisite: "",
        steps: [
          { kind: "echo", message: "first" },
          { kind: "wait", ms: 5 },
          { kind: "echo", message: "third" },
        ],
      })
    ).toEqual(["1. echo: first", "2. wait: 5ms", "3. echo: third"]);
  });

  it("marks a cyclic tool args body instead of failing the whole summary", () => {
    const args: Record<string, unknown> = { text: "hi" };
    args.self = args;
    expect(
      summarizeSteps({
        executionPrerequisite: "",
        steps: [
          { kind: "tool", name: "keyboard", args },
          { kind: "echo", message: "still summarized" },
        ],
      })
    ).toEqual(["1. tool: keyboard [cyclic args]", "2. echo: still summarized"]);
  });

  it("keeps a step's summary across a serialize-then-parse round trip", () => {
    // A step's `recorded` line renders the in-memory step, and the finish
    // summary renders the step parsed back from the file. The whole table goes
    // through the trip, so the two lines agree for every kind.
    for (const [label, testCase] of CASE_LIST) {
      const devices = testCase.step.kind === "device" ? { devices: { alice: {}, bob: {} } } : {};
      const flow = { version: 3, executionPrerequisite: "", steps: [testCase.step], ...devices };
      const parsed = parseFlow(serializeFlow(flow)).steps[0];
      expect(`${label} ${summarizeStep(parsed, 1)}`).toBe(
        `${label} ${summarizeStep(testCase.step, 1)}`
      );
    }
  });

  it("escapes every selector field value into a one-line report target", () => {
    // Selector fields are free text out of the flow file, and a report target
    // is one line of stdout: a raw newline in any of the four splits one step
    // across two lines, and a raw escape byte repaints the terminal. `text`
    // additionally takes JSON's quotes, so a quote in the content cannot pass
    // for the closing delimiter.
    expect(stepTarget({ kind: "tap", selector: { text: 'Delete "all"\nnow' } })).toBe(
      '"Delete \\"all\\"\\nnow"'
    );
    // The pattern's own backslash is content and survives; only the newline is
    // spelled out, or the target would print a regex nobody could copy back.
    expect(stepTarget({ kind: "tap", selector: { textMatches: "^Row\n\\d+$" } })).toBe(
      "/^Row\\n\\d+$/"
    );
    expect(stepTarget({ kind: "tap", selector: { identifier: "row\n1" } })).toBe("id=row\\n1");
    expect(stepTarget({ kind: "tap", selector: { role: "but\u001bton" } })).toBe(
      "role=but\\u001bton"
    );
  });

  it("escapes DEL and C1 controls inside JSON-quoted values", () => {
    // JSON.stringify escapes C0 only; U+009B is a one-byte CSI to a terminal.
    const raw = "a\u009b2J\u007f";
    const esc = "a\\u009b2J\\u007f";
    const summary = (step: FlowStep) =>
      summarizeSteps({ executionPrerequisite: "", steps: [step] })[0];
    const status = { kind: "assert", condition: "text", selector: { identifier: "s" } } as const;

    expect(summary({ kind: "launch", app: { ios: raw } })).toBe(`1. launch: {"ios":"${esc}"}`);
    expect(summary({ kind: "tap", selector: { text: raw } })).toBe(`1. tap: {"text":"${esc}"}`);
    expect(summary({ kind: "tap", selector: { text: raw, loose: true } })).toBe(`1. tap: "${esc}"`);
    expect(summary({ kind: "tool", name: "keyboard", args: { text: raw } })).toBe(
      `1. tool: keyboard {"text":"${esc}"}`
    );
    const type: FlowStep = { kind: "type", into: { identifier: "bio" }, text: raw };
    expect(summary(type)).toBe(`1. type: {"id":"bio"} ← "${esc}"`);
    expect(stepTarget(type)).toBe(`into id=bio ← "${esc}"`);
    expect(stepTarget({ ...type, text: raw.repeat(60) })).toBe(
      `into id=bio ← "${esc.repeat(40)}"…(+100 chars)`
    );
    for (const [textMatch, mode, op] of [
      ["equals", "equals", "=="],
      ["contains", "contains", "contains"],
    ] as const) {
      const step: FlowStep = { ...status, expectedText: raw, textMatch };
      expect(summary(step)).toBe(`1. assert: text {"id":"s"} ${op} "${esc}"`);
      expect(stepTarget(step)).toBe(`id=s ${mode} "${esc}"`);
    }
    expect(stepTarget({ kind: "tap", selector: { text: raw } })).toBe(`"${esc}"`);
    expect(
      describeWhenCondition({ kind: "ui", condition: "visible", selector: { identifier: raw } })
    ).toBe(`visible id="${esc}"`);
  });

  it("bounds the typed text a report target quotes, and only there", () => {
    // The summary runs once at authoring time and is the step anchor, so it
    // carries the text whole; the target is emitted on every replay, into the
    // agent's context and an unrotated log, so it stops at the cap.
    const text = "x".repeat(250);
    const step: FlowStep = { kind: "type", into: { identifier: "bio" }, text };
    expect(stepTarget(step)).toBe(`into id=bio ← "${"x".repeat(200)}"…(+50 chars)`);
    expect(summarizeSteps({ executionPrerequisite: "", steps: [step] })).toEqual([
      `1. type: {"id":"bio"} ← "${text}"`,
    ]);
    // One char under the cap is still quoted whole, with no elision marker.
    const atCap = "y".repeat(200);
    expect(stepTarget({ kind: "type", into: { identifier: "bio" }, text: atCap })).toBe(
      `into id=bio ← "${atCap}"`
    );
    // The cap counts CODE POINTS: an astral char is two UTF-16 units, so
    // counting units calls these 201 and 203 long and quotes half a pair.
    const astralAtCap = `${"x".repeat(199)}\u{1F600}`;
    expect(stepTarget({ kind: "type", into: { identifier: "bio" }, text: astralAtCap })).toBe(
      `into id=bio ← "${astralAtCap}"`
    );
    expect(
      stepTarget({ kind: "type", into: { identifier: "bio" }, text: `${astralAtCap}\u{1F389}` })
    ).toBe(`into id=bio ← "${astralAtCap}"…(+1 chars)`);
  });

  it("describes a when guard for report reasons with the failure-prose selector spelling", () => {
    expect(describeWhenCondition({ kind: "platform", platform: "android" })).toBe(
      "platform android"
    );
    expect(
      describeWhenCondition({
        kind: "ui",
        condition: "text",
        selector: { identifier: "status", within: { text: "Cart" } },
        expectedText: "Ready",
        textMatch: "equals",
      })
    ).toBe('id="status" within (text="Cart") equals "Ready"');
    // Same one-line-per-report constraint as the target spelling above, on the
    // other surface: `describeSelector` quotes its values, so they need the
    // same escaping inside those quotes.
    expect(
      describeWhenCondition({
        kind: "ui",
        condition: "visible",
        selector: { text: 'Say "hi"\nnow', identifier: "st\u001batus" },
      })
    ).toBe('visible text="Say \\"hi\\"\\nnow" id="st\\u001batus"');
    // And on its regex arm, which the quoting above does not reach.
    expect(
      describeWhenCondition({
        kind: "ui",
        condition: "visible",
        selector: { textMatches: "^Row\n\\d+$" },
      })
    ).toBe("visible text=/^Row\\n\\d+$/");
    // And on a text condition's `matches` pattern.
    expect(
      describeWhenCondition({
        kind: "ui",
        condition: "text",
        selector: { identifier: "total" },
        expectedText: "^\\$\\d+$\n",
        textMatch: "matches",
      })
    ).toBe('id="total" matches /^\\$\\d+$\\n/');
  });
});
