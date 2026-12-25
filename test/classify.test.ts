import { describe, expect, it } from "vitest";
import { classify } from "../src/shared/classify";
import type { RawEvent } from "../src/shared/types";

const http = (status: number | undefined, extra: Partial<Extract<RawEvent, { kind: "http" }>> = {}): RawEvent => ({
  kind: "http",
  via: "fetch",
  method: "GET",
  url: "https://stoat.chat/api/users/@me",
  status,
  durationMs: 50,
  requestHeaders: {},
  responseHeaders: {},
  ...extra,
});

describe("http", () => {
  it("is info when it works", () => {
    expect(classify(http(200))).toMatchObject({ level: "info", title: "GET /api/users/@me → 200" });
  });

  it("puts the Stoat error type in the title", () => {
    expect(classify(http(401, { responseBody: { type: "InvalidSession" } }))).toMatchObject({
      level: "error",
      title: "GET /api/users/@me → 401 InvalidSession",
    });
  });

  it("treats missing permissions as an error and other 4xx as warnings", () => {
    expect(classify(http(403, { responseBody: { type: "MissingPermission" } })).level).toBe("error");
    expect(classify(http(404)).level).toBe("warning");
  });

  it("shows how long to wait when rate limited", () => {
    const c = classify(http(429, { responseHeaders: { "x-ratelimit-reset-after": "8400" } }));
    expect(c.level).toBe("warning");
    expect(c.title).toContain("retry in 8400 ms");
  });

  it("warns when the rate limit runs out even if the request worked", () => {
    expect(classify(http(200, { responseHeaders: { "X-RateLimit-Remaining": "0" } })).level).toBe("warning");
  });

  it("warns on slow requests", () => {
    expect(classify(http(200, { durationMs: 5000 })).title).toContain("slow");
  });

  it("is an error when there's no response", () => {
    expect(classify(http(undefined, { error: "Failed to fetch" }))).toMatchObject({ level: "error" });
  });

  it("decodes emoji in reaction urls", () => {
    const c = classify(http(204, { method: "PUT", url: "https://stoat.chat/api/channels/a/messages/b/reactions/%F0%9F%91%8D" }));
    expect(c.title).toContain("/reactions/👍");
  });
});

describe("websocket", () => {
  const msg = (data: unknown, direction: "in" | "out" = "in"): RawEvent => ({ kind: "ws-message", connId: 1, direction, data, size: 10, binary: false });

  it("is an error when the server sends Error", () => {
    expect(classify(msg({ type: "Error", data: { type: "InvalidSession" } }))).toMatchObject({ level: "error", title: "↓ Error: InvalidSession" });
  });

  it("hides heartbeats and typing under verbose", () => {
    expect(classify(msg({ type: "Pong", data: 1 })).level).toBe("debug");
    expect(classify(msg({ type: "ChannelStartTyping", id: "c", user: "u" })).level).toBe("debug");
  });

  it("counts events in a Bulk", () => {
    expect(classify(msg({ type: "Bulk", v: [{}, {}, {}] })).title).toBe("↓ Bulk (3 events)");
  });

  it("warns on an unexpected close and explains the code", () => {
    const c = classify({ kind: "ws-close", connId: 1, code: 1006, reason: "", wasClean: false });
    expect(c.level).toBe("warning");
    expect(c.title).toContain("connection dropped");
    expect(classify({ kind: "ws-close", connId: 1, code: 1000, reason: "", wasClean: true }).level).toBe("info");
  });

  it("groups everything on one socket", () => {
    expect(classify(msg({ type: "Ready" })).group).toBe("ws#1");
  });
});

describe("console and navigation", () => {
  it("maps console methods to levels", () => {
    expect(classify({ kind: "console", method: "error", args: ["boom"] }).level).toBe("error");
    expect(classify({ kind: "console", method: "warn", args: ["hm"] }).level).toBe("warning");
    expect(classify({ kind: "console", method: "debug", args: ["x"] }).level).toBe("debug");
  });

  it("uses the message of logged errors", () => {
    expect(classify({ kind: "console", method: "error", args: ["Failed:", { __error: true, message: "nope" }] }).title).toBe("Failed: nope");
  });

  it("flags being sent to the login page", () => {
    expect(classify({ kind: "navigation", how: "replace", url: "https://stoat.chat/login/auth" }).level).toBe("warning");
    expect(classify({ kind: "navigation", how: "load", url: "https://stoat.chat/login" }).level).toBe("info");
    expect(classify({ kind: "navigation", how: "push", url: "https://stoat.chat/loginhelp" }).level).toBe("info");
  });
});

