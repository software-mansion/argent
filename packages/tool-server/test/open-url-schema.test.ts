import { describe, expect, it } from "vitest";
import { Registry } from "@argent/registry";
import { createOpenUrlTool } from "../src/tools/open-url";

const schema = createOpenUrlTool(new Registry()).zodSchema!;

function parses(url: string): boolean {
  return schema.safeParse({ udid: "emulator-5554", url }).success;
}

describe("open-url url validation", () => {
  it.each(["", "  ", "http://", "https://", "HTTP://", "http:// /path"])("rejects %s", (url) => {
    expect(parses(url)).toBe(false);
  });

  it.each([
    "https://example.com",
    "http://localhost:8081/path?q=1",
    "myapp://",
    "myapp://path",
    "tel:123",
    "mailto:a@example.com",
  ])("accepts %s", (url) => {
    expect(parses(url)).toBe(true);
  });

  it("trims surrounding whitespace", () => {
    expect(schema.parse({ udid: "emulator-5554", url: "  https://example.com \n" }).url).toBe(
      "https://example.com"
    );
  });
});
