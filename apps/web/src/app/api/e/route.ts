import { BufferedEventSchema, IngestEventSchema } from "@enumerator/shared";
import { clientIp } from "../../../server/lib/client-ip";
import { env, getDailySalt } from "../../../server/lib/env";
import { originMatches } from "../../../server/lib/origin";
import { isRequestAllowed } from "../../../server/lib/rate-limit";
import { INGEST_QUEUE_KEY, redis } from "../../../server/lib/redis";
import { resolveSite } from "../../../server/lib/site-cache";
import { visitorHash } from "../../../server/lib/visitor-hash";

// 8192 bytes: comfortably above the ~4.3 KB body an event with a large
// unknown field can legitimately need (see T-09), while still rejecting
// abusive payloads before we spend any work parsing them (ADR-008: cheapest
// checks first).
const MAX_BODY_BYTES = 8192;

// Fixed window, not configurable: a site or IP either fits in one minute of
// budget or it doesn't; letting the window itself vary would just move the
// forgeable knob from the limit to the window.
const RATE_LIMIT_WINDOW_SECONDS = 60;

export async function POST(request: Request): Promise<Response> {
  try {
    // Guard 1 (cheap): if the client told us the size and it's over the cap,
    // reject without reading the body at all.
    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return new Response(null, { status: 204 });
    }

    // Guard 2: Content-Length is client-supplied — it can be missing
    // (chunked encoding) or a lie — so measure the body we actually received,
    // in bytes (not `.length`, which undercounts multi-byte UTF-8), before
    // parsing it.
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
      return new Response(null, { status: 204 });
    }

    const body: unknown = JSON.parse(text);
    const parsedEvent = IngestEventSchema.parse(body);

    // Guard 3: drop requests for a site we don't know before doing any more
    // work — a cache lookup is cheaper than the hash below (ADR-008: cheapest
    // checks first).
    const site = resolveSite(parsedEvent.siteId);
    if (site === undefined) {
      return new Response(null, { status: 204 });
    }

    // Guard 4: a request with no Origin header at all is indistinguishable
    // from a forged one made outside a browser (e.g. curl) — treat a missing
    // header as a mismatch, not as something to pass through.
    const origin = request.headers.get("origin") ?? undefined;
    // expectedOrigin is stored as a full origin (scheme included, e.g.
    // "https://example.com"); originMatches compares against a bare host, so
    // strip the scheme/port here before handing it off.
    const registeredDomain = new URL(site.expectedOrigin).hostname;
    if (!originMatches(origin, registeredDomain)) {
      return new Response(null, { status: 204 });
    }

    // The IP is an input to the hash and to the per-IP rate-limit key. It
    // must never reach the queue payload, a log, or a response.
    const ip = clientIp(request.headers);

    // Guard 5: both limits, not just one — ADR-008: "a per-site limit alone
    // caps nothing, because the site ID is public and forgeable." Runs before
    // visitorHash so an over-limit request never pays for the hash it is
    // about to have discarded.
    const siteAllowed = await isRequestAllowed(
      `enumerator:ratelimit:site:${parsedEvent.siteId}`,
      env.RATE_LIMIT_PER_SITE,
      RATE_LIMIT_WINDOW_SECONDS,
    );
    if (!siteAllowed) {
      return new Response(null, { status: 204 });
    }
    const ipAllowed = await isRequestAllowed(
      `enumerator:ratelimit:ip:${ip}`,
      env.RATE_LIMIT_PER_IP,
      RATE_LIMIT_WINDOW_SECONDS,
    );
    if (!ipAllowed) {
      return new Response(null, { status: 204 });
    }

    const userAgent = request.headers.get("user-agent");

    const bufferedEvent = BufferedEventSchema.parse({
      ...parsedEvent,
      // Stamped here, by the route, not the worker and not a DB default: the
      // composite key is (event_id, received_at), so reassigning this on
      // replay would write a second row and conflict-ignore does nothing.
      receivedAt: new Date().toISOString(),
      visitorHash: visitorHash(
        getDailySalt(),
        ip,
        userAgent ?? "",
        parsedEvent.siteId,
      ),
      country: null,
      userAgent,
    });

    await redis.rpush(INGEST_QUEUE_KEY, JSON.stringify(bufferedEvent));
  } catch (error) {
    // Log only the message — never the payload, which may carry the IP or
    // other request data.
    console.error(
      "[ingest]",
      error instanceof Error ? error.message : "unknown error",
    );
  }

  // Every response is 204 with an empty body, whatever happens — valid,
  // malformed, forged, or Redis being down. Callers must not be able to tell
  // these apart from outside (spec: "Every response is 204").
  return new Response(null, { status: 204 });
}
