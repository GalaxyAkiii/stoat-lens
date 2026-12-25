import { describe, expect, it } from "vitest";
import { REDACTED, redactHeaders, redactUrl, redactValue } from "../src/shared/redact";

describe("redactHeaders", () => {
  it("blanks session and bot tokens whatever the casing", () => {
    expect(redactHeaders({ "X-Session-Token": "abc", "x-bot-token": "def", "content-type": "application/json" })).toEqual({
      "X-Session-Token": REDACTED,
      "x-bot-token": REDACTED,
      "content-type": "application/json",
    });
  });
});

describe("redactUrl", () => {
  it("blanks the token in the events url", () => {
    expect(redactUrl("wss://stoat.chat/events?version=1&format=json&token=secret")).toBe(
      `wss://stoat.chat/events?version=1&format=json&token=${REDACTED}`,
    );
  });

  it("blanks codes in verification links", () => {
    expect(redactUrl("https://stoat.chat/login/verify/abc123")).toBe(`https://stoat.chat/login/verify/${REDACTED}`);
    expect(redactUrl("https://stoat.chat/api/auth/account/verify/abc123")).toBe(`https://stoat.chat/api/auth/account/verify/${REDACTED}`);
  });

  it("leaves normal urls alone", () => {
    const url = "https://stoat.chat/api/channels/01J0A/messages?limit=50";
    expect(redactUrl(url)).toBe(url);
  });
});

describe("redactValue", () => {
  it("blanks nested secrets without touching the original", () => {
    const login = { email: "a@b.c", password: "hunter2", nested: [{ token: "t" }] };
    expect(redactValue(login)).toEqual({ email: "a@b.c", password: REDACTED, nested: [{ token: REDACTED }] });
    expect(login.password).toBe("hunter2");
  });

  it("blanks the token in the socket Authenticate message", () => {
    expect(redactValue({ type: "Authenticate", token: "abc" })).toEqual({ type: "Authenticate", token: REDACTED });
  });
});
