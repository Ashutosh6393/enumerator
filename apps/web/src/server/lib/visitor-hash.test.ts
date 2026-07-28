import { describe, expect, test } from "bun:test";
import { visitorHash } from "./visitor-hash";

const salt = "daily-salt-2026-07-28";
const ip = "203.0.113.42";
const userAgent = "Mozilla/5.0 (Test Runner)";
const siteId = "site_abc123";

const HEX_64 = /^[0-9a-f]{64}$/;

describe("visitorHash", () => {
  // T-01 — hash is deterministic: same salt, IP, UA, site → hash twice → identical.
  test("returns the same hash for identical inputs", () => {
    const first = visitorHash(salt, ip, userAgent, siteId);
    const second = visitorHash(salt, ip, userAgent, siteId);

    expect(first).toBe(second);
  });

  test("returns a 64-character lowercase hex digest", () => {
    const hash = visitorHash(salt, ip, userAgent, siteId);

    expect(hash).toMatch(HEX_64);
  });

  // T-02 — yesterday's hashes are unmatchable: same IP/UA/site, two different
  // salts → hash each → different, with no derivable relation.
  test("produces unrelated hashes when only the salt changes", () => {
    const todaysHash = visitorHash(salt, ip, userAgent, siteId);
    const yesterdaysHash = visitorHash(
      "daily-salt-2026-07-27",
      ip,
      userAgent,
      siteId,
    );

    expect(todaysHash).not.toBe(yesterdaysHash);

    // A rotated salt must not leave a recoverable trace: no shared prefix or
    // suffix of meaningful length between the two digests. This is the
    // property ADR-002 depends on — a shared run would mean the salt didn't
    // actually decorrelate the two hashes.
    const sharedPrefixLength = leadingCommonLength(todaysHash, yesterdaysHash);
    const sharedSuffixLength = leadingCommonLength(
      [...todaysHash].reverse().join(""),
      [...yesterdaysHash].reverse().join(""),
    );

    expect(sharedPrefixLength).toBeLessThan(4);
    expect(sharedSuffixLength).toBeLessThan(4);
  });

  // T-03 — hashes do not leak across sites: same visitor, two site IDs →
  // hash each → different.
  test("produces different hashes for the same visitor on different sites", () => {
    const siteAHash = visitorHash(salt, ip, userAgent, "site_a");
    const siteBHash = visitorHash(salt, ip, userAgent, "site_b");

    expect(siteAHash).not.toBe(siteBHash);
  });

  test("changing the IP alone changes the hash", () => {
    const original = visitorHash(salt, ip, userAgent, siteId);
    const withDifferentIp = visitorHash(
      salt,
      "198.51.100.7",
      userAgent,
      siteId,
    );

    expect(original).not.toBe(withDifferentIp);
  });

  test("changing the user agent alone changes the hash", () => {
    const original = visitorHash(salt, ip, userAgent, siteId);
    const withDifferentUserAgent = visitorHash(
      salt,
      ip,
      "Mozilla/5.0 (Different Browser)",
      siteId,
    );

    expect(original).not.toBe(withDifferentUserAgent);
  });

  // The IP is an input, never an output (specs/004-buffered-ingest/CLAUDE.md).
  // This only checks that the IP does not survive verbatim into the digest —
  // a guard against it being concatenated in rather than hashed. The real
  // guarantee, SHA-256 preimage resistance, isn't something a unit test can
  // assert. There's no per-octet check: a single hex-range character like
  // "0" shows up in nearly every digest by chance, so that assertion would
  // fail against a correct implementation.
  test("the output never contains the IP address as a substring", () => {
    const hash = visitorHash(salt, ip, userAgent, siteId);

    expect(hash).not.toContain(ip);
  });
});

function leadingCommonLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) {
    length++;
  }
  return length;
}
