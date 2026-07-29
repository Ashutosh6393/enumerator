-- CreateTable
CREATE TABLE "raw_events" (
    "event_id" TEXT NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL,
    "site_id" TEXT NOT NULL,
    "visitor_hash" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "referrer" TEXT,
    "user_agent" TEXT,
    "country" TEXT,
    "session_id" TEXT,

    CONSTRAINT "raw_events_pkey" PRIMARY KEY ("event_id","received_at")
);

-- CreateIndex
CREATE INDEX "raw_events_site_id_received_at_idx" ON "raw_events"("site_id", "received_at");
