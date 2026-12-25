import { describe, expect, it } from "vitest";
import { toMatchPattern } from "../src/shared/origins";

describe("toMatchPattern", () => {
  it("accepts what people actually type", () => {
    expect(toMatchPattern("chat.example.com")).toBe("https://chat.example.com/*");
    expect(toMatchPattern(" https://Chat.Example.com:8080/app ")).toBe("https://chat.example.com/*");
    expect(toMatchPattern("http://192.168.1.20:5173")).toBe("http://192.168.1.20/*");
    expect(toMatchPattern("*.example.com")).toBe("https://*.example.com/*");
    expect(toMatchPattern("https://example.com/*")).toBe("https://example.com/*");
  });

  it("rejects junk", () => {
    expect(toMatchPattern("")).toBeUndefined();
    expect(toMatchPattern("not a site")).toBeUndefined();
    expect(toMatchPattern("ftp://example.com")).toBeUndefined();
  });
});
