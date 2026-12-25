// decides what a simulated fault does to each request. the page wiring
// that acts on it is in hooks.ts
import type { Fault } from "../shared/types";

export interface Active {
  fault: Fault;
  /** ms since epoch, drop-socket is over straight away */
  until: number;
}

export type FetchPlan =
  | { type: "pass" }
  | { type: "delay"; ms: number }
  | { type: "respond"; status: number; statusText: string; headers: Record<string, string>; body: unknown }
  | { type: "fail"; message: string };

/** Only the API is faulted, so the app itself and its files still load */
export function isApiUrl(url: string, pageOrigin: string): boolean {
  try {
    const u = new URL(url, pageOrigin);
    return /^api\./.test(u.hostname) || /^\/api(\/|$)/.test(u.pathname);
  } catch {
    return false;
  }
}

export class FaultState {
  private list: Active[] = [];

  start(fault: Fault, now: number): Active {
    const seconds = "seconds" in fault ? fault.seconds : 0;
    const active = { fault, until: now + seconds * 1000 };
    // one of each kind, starting it again restarts the clock
    this.list = this.list.filter((a) => a.fault.kind !== fault.kind);
    if (seconds) this.list.push(active);
    return active;
  }

  stop(): void {
    this.list = [];
  }

  get(kind: Fault["kind"], now: number): Active | undefined {
    this.list = this.list.filter((a) => a.until > now);
    return this.list.find((a) => a.fault.kind === kind);
  }

  any(now: number): boolean {
    this.list = this.list.filter((a) => a.until > now);
    return this.list.length > 0;
  }
}

export function planFetch(state: FaultState, url: string, pageOrigin: string, now: number): FetchPlan {
  if (!isApiUrl(url, pageOrigin)) return { type: "pass" };
  if (state.get("offline", now)) return { type: "fail", message: "Failed to fetch" };
  if (state.get("expire-session", now)) {
    return { type: "respond", status: 401, statusText: "Unauthorized", headers: {}, body: { type: "InvalidSession" } };
  }
  const limited = state.get("rate-limit", now);
  if (limited) {
    // same shape as the real thing, reset-after is in ms
    const left = String(Math.max(0, limited.until - now));
    return {
      type: "respond",
      status: 429,
      statusText: "Too Many Requests",
      headers: { "x-ratelimit-limit": "20", "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": left },
      body: { type: "RateLimited", retry_after: Number(left) },
    };
  }
  const slow = state.get("slow", now);
  if (slow && slow.fault.kind === "slow") return { type: "delay", ms: slow.fault.ms };
  return { type: "pass" };
}
