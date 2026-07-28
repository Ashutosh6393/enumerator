import { describe, expect, test } from "bun:test";
import { originMatches } from "./origin";

const registeredDomain = "x.com";

describe("originMatches", () => {
  // T-11 — origin normalisation: https://www.x.com/, http://x.com, x.com:443
  // vs registered x.com → all match.
  test("matches a scheme, www prefix, and trailing slash against the registered domain", () => {
    expect(originMatches("https://www.x.com/", registeredDomain)).toBe(true);
  });

  test("matches a different scheme against the registered domain", () => {
    expect(originMatches("http://x.com", registeredDomain)).toBe(true);
  });

  test("matches a bare host with an explicit port against the registered domain", () => {
    expect(originMatches("x.com:443", registeredDomain)).toBe(true);
  });

  // Edge case from design.md: a missing/empty Origin header is treated as a
  // mismatch — drop, never match.
  test("treats a missing origin as a mismatch", () => {
    expect(originMatches(undefined, registeredDomain)).toBe(false);
  });

  test("treats an empty origin string as a mismatch", () => {
    expect(originMatches("", registeredDomain)).toBe(false);
  });

  // T-13 — subdomain is not a match: origin a.x.com vs registered x.com →
  // no match. Also covers a deeper subdomain and suffix-collision hosts
  // (notx.com, evil-x.com) that a naive endsWith(registeredDomain) check
  // would wrongly accept.
  test("does not match a subdomain of the registered domain", () => {
    expect(originMatches("https://a.x.com", registeredDomain)).toBe(false);
    expect(originMatches("https://deep.a.x.com", registeredDomain)).toBe(
      false,
    );
  });

  test("does not match a host that merely ends with the registered domain", () => {
    expect(originMatches("https://notx.com", registeredDomain)).toBe(false);
    expect(originMatches("https://evil-x.com", registeredDomain)).toBe(false);
  });
});
