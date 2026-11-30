import { describe, expect, it } from "vitest";
import {
  checkValue,
  jwtPayload,
  valueCheckOf,
  valueCheckSchema,
} from "../src/tools/await-network-request/value-check";

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = `${part({ alg: "RS256" })}.${part({ sub: "u1", consents: { analytics: false } })}.sig`;

const check = (params: Record<string, unknown>) => valueCheckOf(valueCheckSchema.parse(params), {});

describe("jwtPayload", () => {
  it("decodes the payload of a token, also after a Bearer scheme in any case", () => {
    expect(jwtPayload(token)).toEqual({
      ok: true,
      payload: { sub: "u1", consents: { analytics: false } },
    });
    expect(jwtPayload(`bearer   ${token}`)).toMatchObject({ ok: true });
  });

  it("says why a value is not a signed JWT", () => {
    expect(jwtPayload("Basic dXNlcjpwYXNz")).toEqual({
      ok: false,
      why: "is not a JWT: it has 1 dot-separated part, a signed JWT has 3",
    });
    // An encrypted JWT (JWE) has five parts, and its payload cannot be read.
    expect(jwtPayload("a.b.c.d.e")).toMatchObject({ ok: false, why: expect.stringContaining("5") });
    expect(jwtPayload("a.b+c.d")).toEqual({
      ok: false,
      why: "is not a JWT: its payload is not base64url",
    });
    expect(jwtPayload(`a.${part([1])}.c`)).toEqual({
      ok: false,
      why: "is not a JWT: its payload is not a JSON object",
    });
  });
});

describe("checkValue", () => {
  it("compares a claim of a JWT in a JSON field as text", () => {
    const body = { kind: "text" as const, text: JSON.stringify({ access_token: token }) };
    expect(
      checkValue(
        check({ path: "access_token", claim: "consents.analytics", equals: false }),
        body,
        "response body"
      )
    ).toEqual({
      verdict: "pass",
      reason: 'response body.access_token JWT consents.analytics is "false"',
      value: "false",
    });
  });

  it("decodes a claim of a body that is the token itself", () => {
    expect(
      checkValue(
        check({ claim: "sub", equals: "u1" }),
        { kind: "text", text: token },
        "request body"
      ).verdict
    ).toBe("pass");
  });

  it("passes exists on a binary body, and fails a text comparison on it", () => {
    const png = { kind: "binary" as const, mimeType: "image/png" };
    expect(checkValue(check({ exists: true }), png, "response body").verdict).toBe("pass");
    expect(checkValue(check({ contains: "x" }), png, "response body")).toEqual({
      verdict: "fail",
      reason: "response body is binary (image/png)",
    });
  });

  it("leaves a body argent could not read whole unjudged", () => {
    expect(
      checkValue(
        check({ exists: false }),
        { kind: "unknown", reason: "the response has not finished", final: false },
        "response body"
      )
    ).toEqual({ verdict: "unknown", reason: "response body: the response has not finished" });
  });

  it("describes the check as written", () => {
    expect(check({ path: "a.0", claim: "b", equals: 3 }).description).toBe(
      'a.0 JWT claim b equals "3"'
    );
    expect(check({ exists: false }).description).toBe("is absent");
  });
});
