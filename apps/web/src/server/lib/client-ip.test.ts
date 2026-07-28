import { describe, expect, test } from "bun:test";
import { clientIp } from "./client-ip";

// Documentation-range IPs only (TEST-NET-2/3) — never a real address.
describe("clientIp", () => {
  test("reads the client IP from x-forwarded-for", () => {
    const headers = new Headers({ "x-forwarded-for": "203.0.113.5" });
    expect(clientIp(headers)).toBe("203.0.113.5");
  });

  // Vercel sets a single value, but the parsing must still be defined for a
  // list — take the first entry.
  test("takes the first entry when the header holds a comma-separated list", () => {
    const headers = new Headers({
      "x-forwarded-for": "203.0.113.5, 198.51.100.9",
    });
    expect(clientIp(headers)).toBe("203.0.113.5");
  });

  test("trims surrounding whitespace from the first entry", () => {
    const headers = new Headers({
      "x-forwarded-for": "  203.0.113.5  , 198.51.100.9",
    });
    expect(clientIp(headers)).toBe("203.0.113.5");
  });

  // The route feeds this straight into visitorHash — it must never throw or
  // return undefined when the header is simply absent.
  test("returns an empty string when the header is absent", () => {
    const headers = new Headers();
    expect(clientIp(headers)).toBe("");
  });

  // ADR-015: x-vercel-forwarded-for is NOT overwritten by Vercel when a proxy
  // sits in front of it, so despite the name it can carry an attacker's own
  // value. x-forwarded-for is the header Vercel guarantees is overwritten at
  // its edge, so it's the only one this accessor may trust. A future
  // contributor "hardening" this into reading x-vercel-forwarded-for would
  // silently reopen the spoofing path ADR-015 closes — this test fails if
  // that happens.
  test("reads x-forwarded-for and ignores x-vercel-forwarded-for", () => {
    const headers = new Headers({
      "x-forwarded-for": "203.0.113.5",
      "x-vercel-forwarded-for": "198.51.100.9",
    });
    expect(clientIp(headers)).toBe("203.0.113.5");
  });
});
