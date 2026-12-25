import { describe, expect, it } from "vitest";
import { bucketsFor, formatMs, niceTicks, percentile, pickStep, problemCounts, serverCounts, summarize } from "../src/panel/graphs";
import type { LensEvent, RawEvent } from "../src/shared/types";

let id = 0;
function ev(ts: number, over: Partial<LensEvent> = {}, raw?: RawEvent): LensEvent {
  return { id: ++id, ts, source: "console", side: "client", level: "info", title: "", tag: "", raw: raw ?? { kind: "console", method: "log", args: [] }, ...over };
}
const http = (ts: number, durationMs: number, status?: number) =>
  ev(ts, { source: "network" }, { kind: "http", via: "fetch", method: "GET", url: "https://stoat.chat/api/", status, durationMs, requestHeaders: {}, responseHeaders: {} });
const log = (ts: number, service: string) => ev(ts, { source: "server", side: "server", tag: service });

describe("axes", () => {
  it("picks a round bucket width for about 60 bars", () => {
    expect(pickStep(30_000)).toBe(1000);
    expect(pickStep(95_000)).toBe(2000);
    expect(pickStep(3_600_000)).toBe(60_000);
  });
  it("rounds the top of the axis up", () => {
    expect(niceTicks(5)).toEqual([0, 2, 4, 6]);
    expect(niceTicks(4120)).toEqual([0, 2000, 4000, 6000]);
    expect(niceTicks(9)).toEqual([0, 2.5, 5, 7.5, 10]);
    expect(niceTicks(9, 4, true)).toEqual([0, 5, 10]);
    expect(niceTicks(1, 4, true)).toEqual([0, 1]);
  });
  it("formats times", () => {
    expect(formatMs(98.4)).toBe("98 ms");
    expect(formatMs(4120)).toBe("4.1 s");
    expect(formatMs(3000)).toBe("3 s");
    expect(formatMs(12_400)).toBe("12 s");
  });
});

describe("summarize", () => {
  it("counts requests, failures and reconnects", () => {
    const opens = [1, 2, 3].map((n) => ev(n, { source: "websocket" }, { kind: "ws-open", connId: n, url: "" }));
    const s = summarize([http(0, 100, 200), http(1, 300, 401), http(2, 50), ...opens, ev(3, { side: "server", level: "error" })]);
    expect(s).toMatchObject({ requests: 3, failed: 1, p50: 100, p95: 300, reconnects: 2, serverErrors: 1 });
  });
  it("counts a request with no response as failed", () => {
    const e = http(0, 10);
    if (e.raw.kind === "http") e.raw.error = "Failed to fetch";
    expect(summarize([e]).failed).toBe(1);
  });
  it("takes the nearest-rank percentile", () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([], 50)).toBeUndefined();
  });
});

describe("buckets", () => {
  it("counts errors and warnings in the right bucket", () => {
    const events = [ev(10_500, { level: "error" }), ev(11_200, { level: "warning" }), ev(14_000, { level: "error" }), ev(14_100)];
    const b = bucketsFor(events)!;
    expect(b).toEqual({ start: 10_000, step: 1000, count: 5 });
    expect(problemCounts(events, b)).toEqual({ errors: [1, 0, 0, 0, 1], warnings: [0, 1, 0, 0, 0] });
  });
  it("keeps services in name order and folds the rest into Other", () => {
    const names = ["web", "api", "db", "a1", "a2", "a3", "a4", "a5", "a6"];
    const events = names.map((n, i) => log(i, n));
    const series = serverCounts(events, bucketsFor(events)!);
    expect(series.map((s) => s.name)).toEqual(["a1", "a2", "a3", "a4", "a5", "a6", "api", "Other (2)"]);
    expect(series[7].counts.reduce((a, n) => a + n)).toBe(2);
  });
  it("doesn't fold when everything fits", () => {
    const events = ["b", "a"].map((n, i) => log(i, n));
    expect(serverCounts(events, bucketsFor(events)!).map((s) => s.name)).toEqual(["a", "b"]);
  });
});
