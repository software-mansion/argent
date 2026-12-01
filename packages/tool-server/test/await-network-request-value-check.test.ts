import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import {
  checkValue,
  jwtPayload,
  valueCheckOf,
  valueCheckSchema,
} from "../src/tools/await-network-request/value-check";
import { chromiumBodyText, jsBodyText } from "../src/tools/network/network-request";
import { createNetworkManager } from "../src/chromium-server/network";
import type { CDPClient } from "../src/utils/debugger/cdp-client";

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
    expect(checkValue(check({ exists: true }), png, "response body")).toMatchObject({
      verdict: "pass",
      value: "[binary image/png]",
    });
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

  it("compares an integer too large for a number by the digits the server sent", () => {
    const body = { kind: "text" as const, text: '{"id":12345678901234567890,"n":7,"x":1.5}' };
    expect(checkValue(check({ path: "id", equals: "12345678901234567890" }), body, "b")).toEqual({
      verdict: "pass",
      reason: 'b.id is "12345678901234567890"',
      value: "12345678901234567890",
    });
    expect(checkValue(check({ path: "n", equals: 7 }), body, "b").verdict).toBe("pass");
    expect(checkValue(check({ path: "x", equals: "1.5" }), body, "b").verdict).toBe("pass");
  });

  it("compares a JWT claim too large for a number by the digits the token holds", () => {
    // JSON.stringify cannot write this payload: 9007199254740993 is not a double.
    const payload = Buffer.from('{"id":9007199254740993}').toString("base64url");
    const body = { kind: "text" as const, text: `${part({ alg: "RS256" })}.${payload}.sig` };
    const claim = (id: string) => checkValue(check({ claim: "id", equals: id }), body, "b").verdict;
    expect(claim("9007199254740993")).toBe("pass");
    expect(claim("9007199254740992")).toBe("fail");
  });

  it("describes the check as written", () => {
    expect(check({ path: "a.0", claim: "b", equals: 3 }).description).toBe(
      'a.0 JWT claim b equals "3"'
    );
    expect(check({ exists: false }).description).toBe("is absent");
  });
});

describe("body text", () => {
  it("leaves a JS response body that the capture did not keep unjudged", () => {
    const finished = { state: "finished", response: { status: 200, mimeType: "application/json" } };
    expect(jsBodyText({ ...finished, encodedDataLength: 2 }, "response")).toEqual({
      kind: "unknown",
      reason: "the capture did not keep the response body",
      final: true,
    });
    expect(jsBodyText({ ...finished, encodedDataLength: 0 }, "response")).toEqual({ kind: "none" });
    // With no size, the app may still read the body, which the capture then stores.
    expect(jsBodyText(finished, "response")).toMatchObject({ kind: "unknown", final: false });
    expect(
      jsBodyText({ state: "finished", response: { status: 204, mimeType: "" } }, "response")
    ).toEqual({ kind: "none" });
  });

  it("does not judge what stands in for a JS request body that is not text", () => {
    const sent = (postData: string, postDataShown: "form" | "blob" | "binary" | "bytes") =>
      jsBodyText(
        { request: { postData, postDataShown, headers: { "Content-Type": "image/png" } } },
        "request"
      );
    expect(sent("[Blob 3 bytes]", "blob")).toMatchObject({ kind: "unknown", final: true });
    expect(sent("[FormData] a=1", "form")).toMatchObject({ kind: "unknown", final: true });
    expect(sent("[binary 12 bytes]", "binary")).toEqual({ kind: "binary", mimeType: "image/png" });
    expect(sent("[binary 12 bytes]", "bytes")).toMatchObject({ kind: "unknown", final: true });
    // An older interceptor gives the same description with no flag.
    expect(jsBodyText({ request: { postData: "[Blob 3 bytes]" } }, "request")).toMatchObject({
      kind: "unknown",
      final: true,
    });
    expect(jsBodyText({ request: { postData: "[FormData] a=1" } }, "request")).toMatchObject({
      kind: "unknown",
    });
    expect(jsBodyText({ request: { postData: '{"a":"[Blob 3 bytes]"}' } }, "request")).toEqual({
      kind: "text",
      text: '{"a":"[Blob 3 bytes]"}',
    });
  });

  it("does not take a Chromium upload that Chrome left out of its event for no body", async () => {
    const events = new EventEmitter();
    const network = createNetworkManager({
      cdp: { events, send: async () => ({}) } as unknown as CDPClient,
    });
    events.emit("event", "Network.requestWillBeSent", {
      requestId: "1",
      request: { method: "POST", url: "https://api.test/upload", hasPostData: true },
      timestamp: 1,
    });
    events.emit("event", "Network.requestWillBeSent", {
      requestId: "2",
      request: { method: "GET", url: "https://api.test/feed" },
      timestamp: 1,
    });
    const cdp = { send: async () => ({}) };

    expect(await chromiumBodyText(cdp, network.get("1")!, "request")).toEqual({
      kind: "unknown",
      reason: "Chrome did not report the request body",
      final: true,
    });
    expect(await chromiumBodyText(cdp, network.get("2")!, "request")).toEqual({ kind: "none" });
  });
});
