// Pure helpers for the admin console. No DOM access, so they can be unit-tested with Node
// (see wilbur/test/admin-model.test.mjs) and imported by admin.js in the browser.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const RANGES = {
  day: { label: '24 hours', buckets: 24, unit: 'hour' },
  week: { label: '7 days', buckets: 7, unit: 'day' },
  month: { label: '30 days', buckets: 30, unit: 'day' },
};

const REGION_NAMES = {
  'us-west4': 'Las Vegas',
  'us-east4': 'Virginia',
  'europe-west4': 'Netherlands',
  'europe-north1': 'Finland',
  'asia-south1': 'Mumbai',
  'asia-northeast1': 'Tokyo',
};

export function regionName(regionId) {
  return REGION_NAMES[regionId] || regionId || '';
}

// Minutes east of UTC for the viewer's own time zone at a given moment (handles daylight saving).
export function browserOffsetAt(ts) {
  return -new Date(ts).getTimezoneOffset();
}

export function formatPlayTime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  return `${h}h ${String(totalMin % 60).padStart(2, '0')}m`;
}

export function relativeTime(iso, now = Date.now()) {
  const ts = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return 'just now';
  if (diff < HOUR_MS) return `${Math.floor(diff / 60_000)} min ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)} h ago`;
  const days = Math.floor(diff / DAY_MS);
  if (days === 1) return 'yesterday';
  return `${days} days ago`;
}

export function displayNameOf(user) {
  if (!user) return '';
  if (user.displayName) return user.displayName;
  const email = String(user.email || '');
  const at = email.indexOf('@');
  return at > 0 ? email.slice(0, at) : email;
}

const PRESENCE_RANK = { playing: 0, starting: 1, online: 2, offline: 3 };

export function presenceText(user, now = Date.now()) {
  switch (user?.presence) {
    case 'playing':
      return user.nowTitle ? `Playing ${user.nowTitle}` : 'Playing';
    case 'starting':
      return user.nowTitle ? `Starting ${user.nowTitle}` : 'Starting an experience';
    case 'online':
      return 'Browsing the library';
    default: {
      const ago = relativeTime(user?.lastSeen, now);
      return ago ? `Last seen ${ago}` : 'Offline';
    }
  }
}

export function filterPeople(users, { query = '', filter = 'all' } = {}) {
  const q = query.trim().toLowerCase();
  return (users || []).filter((u) => {
    if (filter === 'online' && u.presence === 'offline') return false;
    if (filter === 'played' && !(u.totalSessions > 0)) return false;
    if (filter === 'never' && u.totalSessions > 0) return false;
    if (!q) return true;
    return [displayNameOf(u), u.email, u.lastIp, u.browser, u.lastExperienceTitle]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });
}

export function sortPeople(users, key = 'lastSeen', dir = 'desc') {
  const sign = dir === 'asc' ? 1 : -1;
  const text = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base' });
  const byLastSeenDesc = (a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || ''));
  const compare = {
    name: (a, b) => text(displayNameOf(a), displayNameOf(b)),
    // Ascending = most active first (playing, starting, online, offline).
    status: (a, b) => (PRESENCE_RANK[a.presence] ?? 9) - (PRESENCE_RANK[b.presence] ?? 9),
    visits: (a, b) => (a.pageVisits || 0) - (b.pageVisits || 0),
    sessions: (a, b) => (a.totalSessions || 0) - (b.totalSessions || 0),
    playTime: (a, b) => (a.totalStreamSeconds || 0) - (b.totalStreamSeconds || 0),
    lastPlayed: (a, b) => text(a.lastExperienceTitle, b.lastExperienceTitle),
    lastSeen: (a, b) => String(a.lastSeen || '').localeCompare(String(b.lastSeen || '')),
  }[key];
  if (!compare) return [...(users || [])];
  return [...(users || [])].sort((a, b) => compare(a, b) * sign || byLastSeenDesc(a, b));
}

export function describeEvent(event, nameOf = (email) => email) {
  const name = nameOf(event.email) || event.email;
  switch (event.kind) {
    case 'first_visit':
      return `${name} visited for the first time`;
    case 'visit':
      return `${name} opened the portal`;
    case 'play_end': {
      const where = event.region ? ` · ${regionName(event.region)}` : '';
      return `${name} played ${event.title || 'an experience'} for ${formatPlayTime(event.durationSec)}${where}`;
    }
    default:
      return `${name}: ${event.kind}`;
  }
}

function dayKeyOf(ts, offsetAt) {
  return Math.floor((ts + offsetAt(ts) * 60_000) / DAY_MS);
}

function emptyBucket() {
  return { visitors: new Set(), players: new Set(), newPeople: new Set(), visits: 0, sessions: 0, playSec: 0 };
}

function addHour(bucket, hour) {
  for (const i of hour.v || []) bucket.visitors.add(i);
  for (const i of hour.p || []) bucket.players.add(i);
  for (const i of hour.n || []) bucket.newPeople.add(i);
  bucket.visits += hour.visits || 0;
  bucket.sessions += hour.sessions || 0;
  bucket.playSec += hour.playSec || 0;
}

function finishBucket(bucket) {
  return {
    visitors: bucket.visitors.size,
    players: bucket.players.size,
    newPeople: bucket.newPeople.size,
    visits: bucket.visits,
    sessions: bucket.sessions,
    playSec: bucket.playSec,
  };
}

// Turns the gateway's hourly history into chart buckets for a range, in the viewer's time zone.
// People are counted once per bucket and once in the totals, however many hours they appear in.
// Buckets that end before the history started are flagged `recorded: false`: nothing was
// measured then, which is different from "nobody came".
export function summarizeActivity(activity, { now = Date.now(), range = 'week', offsetAt = browserOffsetAt } = {}) {
  const spec = RANGES[range] || RANGES.week;
  const hours = activity?.hours || [];
  const startedAt = Date.parse(activity?.startedAt) || 0;
  const total = emptyBucket();
  const buckets = [];

  if (spec.unit === 'hour') {
    const lastStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    const byHour = new Map(hours.map((h) => [h.t, h]));
    for (let i = spec.buckets - 1; i >= 0; i--) {
      const start = lastStart - i * HOUR_MS;
      const bucket = emptyBucket();
      const hour = byHour.get(start);
      if (hour) {
        addHour(bucket, hour);
        addHour(total, hour);
      }
      const local = new Date(start + offsetAt(start) * 60_000);
      const label = `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
      buckets.push({ start, label, recorded: start + HOUR_MS > startedAt, ...finishBucket(bucket) });
    }
  } else {
    const todayKey = dayKeyOf(now, offsetAt);
    const byDay = new Map();
    for (const hour of hours) {
      const key = dayKeyOf(hour.t, offsetAt);
      if (key > todayKey || key <= todayKey - spec.buckets) continue;
      if (!byDay.has(key)) byDay.set(key, emptyBucket());
      addHour(byDay.get(key), hour);
      addHour(total, hour);
    }
    const startedKey = startedAt ? dayKeyOf(startedAt, offsetAt) : -Infinity;
    for (let i = spec.buckets - 1; i >= 0; i--) {
      const key = todayKey - i;
      const date = new Date(key * DAY_MS);
      buckets.push({
        start: key * DAY_MS,
        label: `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`,
        recorded: key >= startedKey,
        ...finishBucket(byDay.get(key) || emptyBucket()),
      });
    }
  }

  return { range, unit: spec.unit, buckets, totals: finishBucket(total), startedAt };
}

// Today's numbers in the viewer's time zone. Play time includes streams still in progress.
export function todayStats(activity, { now = Date.now(), offsetAt = browserOffsetAt, activeSessions = [] } = {}) {
  const todayKey = dayKeyOf(now, offsetAt);
  const bucket = emptyBucket();
  for (const hour of activity?.hours || []) {
    if (dayKeyOf(hour.t, offsetAt) === todayKey) addHour(bucket, hour);
  }
  const stats = finishBucket(bucket);
  const dayStart = todayKey * DAY_MS - offsetAt(now) * 60_000;
  for (const session of activeSessions) {
    const started = Date.parse(session.connectedAt);
    if (!Number.isFinite(started)) continue;
    stats.playSec += Math.max(0, Math.round((now - Math.max(started, dayStart)) / 1000));
  }
  return stats;
}

// A round axis maximum at or above the largest value. Always even below 10 so the halfway tick
// is a whole number, and never below 4.
export function niceMax(value) {
  const v = Math.max(4, Math.ceil(Number(value) || 0));
  const magnitude = 10 ** Math.floor(Math.log10(v));
  const steps = magnitude === 1 ? [4, 6, 8, 10] : [1, 2, 3, 4, 5, 6, 8, 10];
  for (const step of steps) {
    if (v <= step * magnitude) return step * magnitude;
  }
  return 10 * magnitude;
}
