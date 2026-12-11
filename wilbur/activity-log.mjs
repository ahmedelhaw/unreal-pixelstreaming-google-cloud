// In-memory activity history for the admin console: who visited and who played, per hour.
// Pure (no gateway state, no I/O) so it can be unit-tested with Node
// (see wilbur/test/activity-log.test.mjs).
//
// The history lives in this process only. It starts empty whenever the gateway starts, which
// on Cloud Run means on every deploy or instance restart.

export const HOUR_MS = 3_600_000;
export const DEFAULT_RETENTION_HOURS = 30 * 24;
export const DEFAULT_MAX_EVENTS = 400;
// Reloading the page does not add a new "visited" line to the feed within this window.
export const VISIT_EVENT_GAP_MS = 10 * 60_000;

export function hourStart(ts) {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

export function createActivityLog({
  retentionHours = DEFAULT_RETENTION_HOURS,
  maxEvents = DEFAULT_MAX_EVENTS,
  startedAt = Date.now(),
} = {}) {
  const hours = new Map(); // hour start (ms) -> bucket
  const events = []; // newest first
  const lastVisitEventAt = new Map(); // email -> ms

  function cutoffFor(now) {
    return hourStart(now) - (retentionHours - 1) * HOUR_MS;
  }

  function prune(now) {
    const cutoff = cutoffFor(now);
    for (const t of hours.keys()) {
      if (t < cutoff) hours.delete(t);
    }
    for (const [email, at] of lastVisitEventAt) {
      if (now - at > VISIT_EVENT_GAP_MS) lastVisitEventAt.delete(email);
    }
  }

  function bucketFor(ts) {
    const t = hourStart(ts);
    let bucket = hours.get(t);
    if (!bucket) {
      bucket = {
        t,
        visitors: new Set(),
        players: new Set(),
        newPeople: new Set(),
        visits: 0,
        sessions: 0,
        playMs: 0,
      };
      hours.set(t, bucket);
      prune(ts);
    }
    return bucket;
  }

  function pushEvent(event) {
    events.unshift(event);
    if (events.length > maxEvents) events.length = maxEvents;
  }

  return {
    // The first time an identity is seen at all.
    recordNewPerson(email, ts = Date.now()) {
      if (!email) return;
      bucketFor(ts).newPeople.add(email);
      lastVisitEventAt.set(email, ts);
      pushEvent({ ts, email, kind: 'first_visit' });
    },

    // The portal page was opened.
    recordVisit(email, ts = Date.now()) {
      if (!email) return;
      const bucket = bucketFor(ts);
      bucket.visitors.add(email);
      bucket.visits += 1;
      const last = lastVisitEventAt.get(email);
      if (last === undefined || ts - last >= VISIT_EVENT_GAP_MS) {
        pushEvent({ ts, email, kind: 'visit' });
      }
      lastVisitEventAt.set(email, ts);
    },

    // A stream connection was opened.
    recordPlayStart(email, ts = Date.now()) {
      if (!email) return;
      const bucket = bucketFor(ts);
      bucket.players.add(email);
      bucket.sessions += 1;
    },

    // A stream connection was closed. Play time is credited to each hour it covered.
    recordPlayEnd(email, startTs, endTs = Date.now(), { title = '', region = '' } = {}) {
      if (!email) return;
      const start = Math.min(startTs, endTs);
      const cutoff = cutoffFor(endTs);
      for (let t = Math.max(hourStart(start), cutoff); t <= endTs; t += HOUR_MS) {
        const overlap = Math.min(endTs, t + HOUR_MS) - Math.max(start, t);
        if (overlap <= 0) continue;
        const bucket = bucketFor(t);
        bucket.players.add(email);
        bucket.playMs += overlap;
      }
      pushEvent({
        ts: endTs,
        email,
        kind: 'play_end',
        title,
        region,
        durationSec: Math.max(0, Math.round((endTs - start) / 1000)),
      });
    },

    // Compact form for the admin console. People are listed once and referenced by index, so
    // the browser can count unique people over any range in its own time zone.
    serialize(now = Date.now()) {
      prune(now);
      const people = [];
      const indexOf = new Map();
      const idx = (email) => {
        let i = indexOf.get(email);
        if (i === undefined) {
          i = people.length;
          people.push(email);
          indexOf.set(email, i);
        }
        return i;
      };
      const sorted = [...hours.values()].sort((a, b) => a.t - b.t);
      return {
        startedAt: new Date(startedAt).toISOString(),
        generatedAt: new Date(now).toISOString(),
        retentionHours,
        hours: sorted.map((b) => ({
          t: b.t,
          v: [...b.visitors].map(idx),
          p: [...b.players].map(idx),
          n: [...b.newPeople].map(idx),
          visits: b.visits,
          sessions: b.sessions,
          playSec: Math.round(b.playMs / 1000),
        })),
        people,
        events: events.map((e) => ({ ...e, ts: new Date(e.ts).toISOString() })),
      };
    },
  };
}
