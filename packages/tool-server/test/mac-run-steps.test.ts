import { describe, expect, it } from "vitest";
import { parseScript, writeStep } from "../src/tools/mac-run/steps";

describe("parseScript", () => {
  it("reads an action, its text and its options from a line", () => {
    expect(parseScript("click Delete | near Draft 2 | nth 2 | hold command+shift")).toMatchObject([
      { action: "click", text: "Delete", near: "Draft 2", nth: 2, hold: ["command", "shift"] },
    ]);
  });

  it("takes list markers, quotes, other names of an action and blank lines", () => {
    const steps = parseScript('```\n1. tap "Save as copy"\n\n- press command+s\n```');
    expect(steps).toMatchObject([
      { action: "click", text: "Save as copy" },
      { action: "key", text: "command+s" },
    ]);
  });

  it("keeps a pipe in a text to type, and still finds the options after it", () => {
    expect(parseScript("type ls | wc -l\\n | into shell")).toMatchObject([
      { action: "type", text: "ls | wc -l\n", into: "shell" },
    ]);
  });

  it.each([
    ["type  4160", " 4160"],
    ["type   4160 | append", " 4160"],
    ["type 4160", "4160"],
    ['type  "4160"', "4160"],
    ["type  4160 | into Total", "4160"],
  ])("keeps a space that a text to type starts with: `%s`", (line, text) => {
    expect(parseScript(line)).toMatchObject([{ action: "type", text }]);
  });

  it("takes any number of spaces after another action", () => {
    expect(parseScript("click  Save")).toMatchObject([{ action: "click", text: "Save" }]);
  });

  it("adds the lines after a type to its text", () => {
    expect(parseScript("type Dear all,\nsee you on Monday\nkey command+s")).toMatchObject([
      { action: "type", text: "Dear all,\nsee you on Monday" },
      { action: "key", text: "command+s" },
    ]);
  });

  it("reads a pair of numbers as a point", () => {
    expect(parseScript("drag [10, 20] | to [30, 40]")).toMatchObject([
      { action: "drag", point: [10, 20], to: [30, 40] },
    ]);
  });

  it("takes the name of a read without a separator", () => {
    expect(parseScript("read Total as sum\nread Total | as sum")).toMatchObject([
      { action: "read", text: "Total", as: "sum" },
      { action: "read", text: "Total", as: "sum" },
    ]);
  });

  it("takes the end of a drag without a separator", () => {
    expect(parseScript("drag a.txt to Old\ndrag e19 | to e35")).toMatchObject([
      { action: "drag", text: "a.txt", to: "Old" },
      { action: "drag", text: "e19", to: "e35" },
    ]);
  });

  it("puts the indented lines under an each in its body", () => {
    const steps = parseScript("each a.txt, b.txt\n  click {{item}}\nexpect Done");
    expect(steps).toHaveLength(2);
    expect(steps[0]!.body).toMatchObject([{ action: "click", text: "{{item}}" }]);
  });

  it("names the line that it cannot read", () => {
    expect(() => parseScript("open Notes\nplease save")).toThrow(/line 2/);
    expect(() => parseScript("open Notes\nclick Save | loudly")).toThrow(/line 2: "loudly"/);
  });
});

describe("the new text of a replace", () => {
  it.each([
    ["a\\nb\\tc", "a\nb\tc"],
    ["C:\\\\new\\data\\\\temp", "C:\\new\\data\\temp"],
    ["\\d+\\s\\w \\\\server", "\\d+\\s\\w \\\\server"],
    ["make \\\\\\nall", "make \\\nall"],
  ])(
    "has line breaks, tabs, and a backslash that is written twice before them: %s",
    (written, text) => {
      expect(parseScript(`replace x | with ${written}`)[0]!.with).toBe(text);
    }
  );
});

describe("writeStep", () => {
  it.each([
    "click Delete | near Draft 2 | nth 2 | hold command+shift",
    'type " indented" | into Notes | append',
    "type ls | wc -l\\n | into shell",
    "drag [10, 20] | to [30, 40]",
    "click Don't Save | optional | timeout 3",
    "each a.txt, b.txt\n  click {{item}}\n  key delete",
    "replace \\nTotal: | with \\nTotal:\\t5 \\\\new \\d",
    "screenshot",
  ])("writes the lines that parse to the step again: %s", (script) => {
    const steps = parseScript(script);
    expect(parseScript(steps.map(writeStep).join("\n"))).toEqual(steps);
  });
});
