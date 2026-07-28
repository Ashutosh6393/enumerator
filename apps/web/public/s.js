// Enumerator tracking script. Served from /s.js — the filename is deliberately
// meaningless because ad blockers match on path and filename (ADR-008).
//
// Scope: ONE pageview per page load, then it stops. Heartbeat pings, visibility
// handling, sendBeacon and SPA navigation are ADR-007 / build step 2, and this
// script gets replaced there rather than extended around.
//
// Usage: <script src="https://.../s.js" data-site-id="..." defer></script>
(function () {
  // currentScript is only readable synchronously at top level — it is null by
  // the time any callback runs.
  var tag = document.currentScript;
  if (!tag) return;

  var siteId = tag.getAttribute("data-site-id");
  if (!siteId) return;

  try {
    fetch(new URL("/api/e", tag.src).href, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The response is always 204 with an empty body (ADR-004), so there is
      // nothing to read and nothing the browser could do about a rejection.
      body: JSON.stringify({
        siteId: siteId,
        eventId: crypto.randomUUID(),
        // pathname only. A query string can carry personal data and would
        // change the legal position (CONTEXT.md, constraints).
        path: location.pathname,
        referrer: document.referrer || undefined,
      }),
      // Survive the pageview that is already navigating away.
      keepalive: true,
      mode: "cors",
      credentials: "omit",
    }).catch(function () {
      // A customer's console is not ours to write in.
    });
  } catch (_) {
    // Same reason. Analytics must never surface as an error on a customer page.
  }
})();
