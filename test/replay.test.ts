import { describe, expect, it } from "vitest";
import { SecretMemory, headerLines, parseHeaderLines } from "../src/inject/replay";
import { toLensEvent } from "../src/shared/classify";

const BASE = "https://stoat.chat/app";

describe("SecretMemory", () => {
  it("puts the real token back for the same site", () => {
    const m = new SecretMemory();
    m.remember("/api/users/@me", { "X-Session-Token": "real" }, BASE);
    const out = m.fill("https://stoat.chat/api/sync/unreads", { "x-session-token": "[redacted]", "content-type": "application/json" }, BASE);
    expect(out).toEqual({ headers: { "x-session-token": "real", "content-type": "application/json" }, missing: [] });
  });
  it("won't send it to another site", () => {
    const m = new SecretMemory();
    m.remember("/api/", { "x-session-token": "real" }, BASE);
    const out = m.fill("https://evil.example/api/", { "x-session-token": "[redacted]" }, BASE);
    expect(out).toEqual({ headers: {}, missing: ["x-session-token"] });
  });
  it("only keeps secret headers, and keeps the newest", () => {
    const m = new SecretMemory();
    m.remember("/api/", { "x-session-token": "old", "content-type": "text/plain" }, BASE);
    m.remember("/api/", { "x-session-token": "new" }, BASE);
    expect(m.fill("/api/", { "x-session-token": "[redacted]", "content-type": "[redacted]" }, BASE)).toEqual({
      headers: { "x-session-token": "new" },
      missing: ["content-type"],
    });
  });
  it("doesn't remember [redacted] itself", () => {
    const m = new SecretMemory();
    m.remember("/api/", { "x-session-token": "[redacted]" }, BASE);
    expect(m.fill("/api/", { "x-session-token": "[redacted]" }, BASE).missing).toEqual(["x-session-token"]);
  });
});

describe("header lines", () => {
  it("round trips and skips junk", () => {
    const h = { "content-type": "application/json", "x-session-token": "[redacted]" };
    expect(parseHeaderLines(headerLines(h))).toEqual(h);
    expect(parseHeaderLines("no colon here\n: no name\n  x-a :  b:c  \n")).toEqual({ "x-a": "b:c" });
  });
});

describe("replay events", () => {
  it("are labelled", () => {
    const e = toLensEvent(0, { kind: "http", via: "fetch", method: "GET", url: "https://stoat.chat/api/", status: 200, durationMs: 5, requestHeaders: {}, responseHeaders: {}, replay: "r1" });
    expect(e.title.endsWith("[replay]")).toBe(true);
  });
});
