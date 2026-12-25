import { describe, expect, it } from "vitest";
import { FaultState, isApiUrl, planFetch } from "../src/inject/faults";
import { activeFaults } from "../src/panel/simulate";
import { toLensEvent } from "../src/shared/classify";

const ORIGIN = "https://stoat.chat";

describe("isApiUrl", () => {
  it("only matches the API", () => {
    expect(isApiUrl("/api/users/@me", ORIGIN)).toBe(true);
    expect(isApiUrl("https://api.example.com/users/@me", ORIGIN)).toBe(true);
    expect(isApiUrl("https://stoat.chat/api", ORIGIN)).toBe(true);
    expect(isApiUrl("/assets/index.js", ORIGIN)).toBe(false);
    expect(isApiUrl("https://autumn.stoat.chat/avatars/1", ORIGIN)).toBe(false);
    expect(isApiUrl("/apis-are-fun", ORIGIN)).toBe(false);
  });
});

describe("planFetch", () => {
  const now = 1_000_000;
  it("lets everything through by default", () => {
    expect(planFetch(new FaultState(), "/api/", ORIGIN, now)).toEqual({ type: "pass" });
  });
  it("rate limits like Stoat does, with the time left in ms", () => {
    const s = new FaultState();
    s.start({ kind: "rate-limit", seconds: 30 }, now);
    const plan = planFetch(s, "/api/channels/1/messages", ORIGIN, now + 10_000);
    expect(plan).toMatchObject({ type: "respond", status: 429, body: { type: "RateLimited", retry_after: 20_000 } });
    expect(plan.type === "respond" && plan.headers["x-ratelimit-reset-after"]).toBe("20000");
    // files still load
    expect(planFetch(s, "/assets/app.js", ORIGIN, now)).toEqual({ type: "pass" });
  });
  it("wears off by itself", () => {
    const s = new FaultState();
    s.start({ kind: "offline", seconds: 15 }, now);
    expect(planFetch(s, "/api/", ORIGIN, now + 14_000).type).toBe("fail");
    expect(planFetch(s, "/api/", ORIGIN, now + 15_000).type).toBe("pass");
  });
  it("puts offline ahead of the rest", () => {
    const s = new FaultState();
    s.start({ kind: "slow", ms: 3000, seconds: 60 }, now);
    s.start({ kind: "expire-session", seconds: 30 }, now);
    expect(planFetch(s, "/api/", ORIGIN, now)).toMatchObject({ status: 401, body: { type: "InvalidSession" } });
    s.start({ kind: "offline", seconds: 15 }, now);
    expect(planFetch(s, "/api/", ORIGIN, now).type).toBe("fail");
    s.stop();
    expect(planFetch(s, "/api/", ORIGIN, now).type).toBe("pass");
  });
  it("delays when slow", () => {
    const s = new FaultState();
    s.start({ kind: "slow", ms: 3000, seconds: 60 }, now);
    expect(planFetch(s, "/api/", ORIGIN, now)).toEqual({ type: "delay", ms: 3000 });
  });
  it("doesn't keep a one-off fault around", () => {
    const s = new FaultState();
    s.start({ kind: "drop-socket" }, now);
    expect(s.any(now)).toBe(false);
  });
});

describe("activeFaults", () => {
  const now = Date.now();
  const sim = (ts: number, raw: Parameters<typeof toLensEvent>[1]) => toLensEvent(ts, raw);
  it("follows starts, finishes and stop all", () => {
    const events = [
      sim(now - 5000, { kind: "simulate", action: "start", fault: { kind: "rate-limit", seconds: 30 }, until: now + 25_000 }),
      sim(now - 4000, { kind: "simulate", action: "start", fault: { kind: "offline", seconds: 15 }, until: now + 11_000 }),
    ];
    expect(activeFaults(events, now).map((a) => a.fault.kind)).toEqual(["rate-limit", "offline"]);
    events.push(sim(now - 3000, { kind: "simulate", action: "stop", fault: { kind: "offline", seconds: 15 } }));
    expect(activeFaults(events, now).map((a) => a.fault.kind)).toEqual(["rate-limit"]);
    expect(activeFaults(events, now + 26_000)).toEqual([]);
    events.push(sim(now - 2000, { kind: "simulate", action: "stop" }));
    expect(activeFaults(events, now)).toEqual([]);
  });
  it("labels simulated events in the list", () => {
    const e = toLensEvent(now, { kind: "ws-close", connId: 1, code: 1006, reason: "", wasClean: false, simulated: true });
    expect(e.title).toBe("Connection closed (1006, connection dropped) [simulated]");
    expect(sim(now, { kind: "simulate", action: "start", fault: { kind: "slow", ms: 3000, seconds: 60 }, until: now }).title).toBe(
      "Simulating: API 3 s slower for 60 s",
    );
  });
});
