// Pure helpers behind the "one launch per visitor" rule. Kept free of gateway state so they can
// be unit-tested with Node (see wilbur/test/launch-guard.test.mjs).

// A cold-start job whose owner has stopped polling for this long is treated as abandoned
// (tab closed, device asleep). The margin is wide because browsers throttle timers in
// background tabs to roughly one tick per minute.
export const ABANDONED_JOB_TIMEOUT_MS = 120_000;

// Returns the launch this visitor already has in flight, or null.
//   jobs  - iterable of dispatch jobs   ({ id, state, userEmail, gameId, ... })
//   nodes - iterable of GPU node states ({ key, region, reservation })
// Short-lived 'connecting' reservations are deliberately ignored so that a crashed tab can
// never block the visitor from starting again.
export function findActiveLaunch({ email, jobs = [], nodes = [], now = Date.now() }) {
  if (!email) return null;

  for (const job of jobs) {
    if (job && job.state === 'running' && !job.cancelled && job.userEmail === email) {
      return {
        kind: 'cold_start',
        jobId: job.id,
        gameId: job.gameId,
        gameTitle: job.gameTitle || job.gameId,
        region: job.currentRegion || job.requestedRegion || '',
        reservationId: job.reservationId || '',
        nodeKey: job.currentNodeKey || '',
        resolution: job.resolution || '',
        startedAt: job.createdAt || now,
      };
    }
  }

  for (const node of nodes) {
    const r = node?.reservation;
    if (r && r.userEmail === email && r.state === 'switching' && now < r.expiresAt) {
      return {
        kind: 'switching',
        jobId: '',
        gameId: r.gameId,
        gameTitle: r.gameId,
        region: node.region || '',
        reservationId: r.id || '',
        nodeKey: node.key || '',
        expectedStreamerId: r.expectedStreamerId || '',
        resolution: r.resolution || '',
        startedAt: r.createdAt || now,
      };
    }
  }

  return null;
}

// Should a new dispatch for `gameId` be refused because of `active`?
// Asking again for the same experience is allowed: the gateway re-attaches to the launch.
export function blocksNewLaunch(active, gameId) {
  return Boolean(active) && active.gameId !== gameId;
}

export function isJobAbandoned(job, now = Date.now(), timeoutMs = ABANDONED_JOB_TIMEOUT_MS) {
  if (!job || job.state !== 'running' || job.cancelled) return false;
  const lastSeen = job.lastPolledAt || job.createdAt || 0;
  return now - lastSeen > timeoutMs;
}
