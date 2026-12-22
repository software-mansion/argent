import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Registry } from "@argent/registry";

const PAGE =
  '<root><window width="1920" height="1080">' +
  '<view role="button" focusable="true" focused="true" x="0" y="0" width="200" height="80">' +
  "<text>Search</text></view></window></root>";
vi.mock("../src/utils/vega-inspect", () => ({ fetchVegaPageSource: async () => PAGE }));
let touch = false;
vi.mock("../src/utils/vega-input", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/vega-input")>()),
  vegaTouchWorks: async () => touch,
}));

import { createDescribeTool } from "../src/tools/describe";
import { __primeDepCacheForTests } from "../src/utils/check-deps";

const describeTool = createDescribeTool({} as Registry);

async function header(): Promise<string> {
  const result = await describeTool.execute!({}, { udid: "vega-TV01" } as never);
  return (result as { description: string }).description.split("\n").slice(0, 2).join("\n");
}

beforeEach(() => {
  __primeDepCacheForTests(["vega-bridge"]);
});

describe("describe on Vega", () => {
  it("tells the agent that touch works on a device with a touchscreen input", async () => {
    touch = true;
    expect(await header()).toMatch(/takes `gesture-\*` touch/);
  });

  it("keeps the D-pad-only header on a device without one", async () => {
    touch = false;
    const text = await header();
    expect(text).toMatch(/remote-driven \(no tap\)/);
    expect(text).not.toMatch(/gesture-\*/);
  });
});
