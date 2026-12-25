import { describe, expect, it } from "vitest";
import { toLensEvent } from "../src/shared/classify";
import { buildReport, relatedTo } from "../src/shared/report";

const t = 1_700_000_000_000;
const events = [
  toLensEvent(t, { kind: "navigation", how: "load", url: "https://stoat.chat/app" }),
  toLensEvent(t + 60_000, { kind: "ws-close", connId: 1, code: 1006, reason: "", wasClean: false }),
  toLensEvent(t + 60_500, { kind: "console", method: "debug", args: ["noise"] }),
  toLensEvent(t + 61_000, {
    kind: "http", via: "fetch", method: "GET", url: "https://stoat.chat/api/users/@me", status: 401, durationMs: 40,
    requestHeaders: {}, responseHeaders: {}, responseBody: { type: "InvalidSession" },
  }),
];

describe("relatedTo", () => {
  it("finds what happened around an event and skips verbose ones", () => {
    const related = relatedTo(events[3], events).map((e) => e.id);
    expect(related).toEqual([events[1].id]);
  });
});

describe("buildReport", () => {
  it("lists problems with what happened around them", () => {
    const report = buildReport(events, { pageUrl: "https://stoat.chat/app", version: "0.1.0" });
    expect(report).toContain("1 error, 1 warning");
    expect(report).toContain("Connection closed (1006");
    expect(report).toContain("401 InvalidSession");
    expect(report).toContain('"type":"InvalidSession"');
    expect(report).not.toContain("noise");
    expect(report).not.toContain("Page loaded");
  });

  it("says so when nothing went wrong", () => {
    expect(buildReport([events[0]], { version: "0.1.0" })).toContain("No errors or warnings");
  });
});
