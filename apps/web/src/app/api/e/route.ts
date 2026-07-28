import { BufferedEventSchema, IngestEventSchema } from "@enumerator/shared";
import { getDailySalt } from "../../../server/lib/env";
import { INGEST_QUEUE_KEY, redis } from "../../../server/lib/redis";
import { visitorHash } from "../../../server/lib/visitor-hash";

export async function POST(request: Request): Promise<Response> {
  try {
    const body: unknown = await request.json();
    const parsedEvent = IngestEventSchema.parse(body);

    // The IP is an input to the hash and nothing else — it must never reach
    // the queue payload, a log, or a response.
    const ip = (
      (request.headers.get("x-forwarded-for") ?? "").split(",")[0] ?? ""
    ).trim();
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
