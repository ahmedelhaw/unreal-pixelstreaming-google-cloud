// Saving the admin console's history (people, sessions, hourly activity) to one JSON object in
// the bucket, so it survives gateway restarts. Pure logic with the storage behind a small
// interface, so it can be unit-tested with Node (see wilbur/test/portal-state.test.mjs).
//
// How it stays correct when two gateway instances overlap (every deploy, for up to an hour):
// - Each instance only ever writes its own contribution, under its own id. Contributions are
//   added together when read, so nothing is counted twice and nobody overwrites anybody.
// - Writes use the object's generation as a precondition and retry when another instance got
//   there first.
// - Contributions from instances that stopped updating are folded into a single archive.

import { DEFAULT_MAX_EVENTS, DEFAULT_RETENTION_HOURS, HOUR_MS, hourStart } from './activity-log.mjs';

export const STATE_VERSION = 1;
// A live instance refreshes its entry at least this often, even when nothing happened.
export const HEARTBEAT_MS = 30 * 60_000;
// An entry untouched for this long belongs to an instance that is gone.
export const INSTANCE_STALE_MS = 3 * HOUR_MS;
export const PEOPLE_RETENTION_MS = 90 * 24 * HOUR_MS;
export const MAX_PEOPLE = 5000;
export const MAX_SESSIONS = 300;
const FOLDED_MEMORY_MS = 7 * 24 * HOUR_MS;
const MAX_IPS_PER_PERSON = 20;
const MAX_SAVE_ATTEMPTS = 4;

export function emptySnapshot() {
  return { startedAt: null, activity: { hours: [], events: [] }, users: [], sessions: [] };
}

const sum = (a, b) => (Number(a) || 0) + (Number(b) || 0);
const earlier = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

// Two records of the same person from different instances: counters add up, the first/last
// sightings widen, and descriptive fields come from whichever record is more recent.
export function mergeUser(a, b) {
  if (!a) return b;
  if (!b) return a;
  const [older, newer] = String(a.lastSeen || '') <= String(b.lastSeen || '') ? [a, b] : [b, a];
  const pick = (field) => newer[field] || older[field] || '';
  return {
    email: a.email,
    displayName: pick('displayName'),
    iapSubject: pick('iapSubject'),
    iapAuthenticated: Boolean(newer.iapAuthenticated),
    isAdmin: Boolean(newer.isAdmin),
    firstSeen: earlier(a.firstSeen, b.firstSeen),
    lastSeen: later(a.lastSeen, b.lastSeen),
    lastIp: pick('lastIp'),
    ips: [...new Set([...(newer.ips || []), ...(older.ips || [])])].slice(0, MAX_IPS_PER_PERSON),
    userAgent: pick('userAgent'),
    browser: pick('browser'),
    pageVisits: sum(a.pageVisits, b.pageVisits),
    apiRequests: sum(a.apiRequests, b.apiRequests),
    dispatchCount: sum(a.dispatchCount, b.dispatchCount),
    totalSessions: sum(a.totalSessions, b.totalSessions),
    totalStreamSeconds: sum(a.totalStreamSeconds, b.totalStreamSeconds),
    lastPath: pick('lastPath'),
    lastExperienceId: pick('lastExperienceId'),
    lastExperienceTitle: pick('lastExperienceTitle'),
    lastNodeKey: pick('lastNodeKey'),
    portalVisited: Boolean(a.portalVisited || b.portalVisited),
  };
}

// People not seen for 90 days are dropped, and the list is capped at the most recently seen.
export function mergeUserLists(lists, { now = Date.now() } = {}) {
  const byEmail = new Map();
  for (const list of lists) {
    for (const user of list || []) {
      if (!user || !user.email) continue;
      byEmail.set(user.email, mergeUser(byEmail.get(user.email), user));
    }
  }
  const cutoff = new Date(now - PEOPLE_RETENTION_MS).toISOString();
  return [...byEmail.values()]
    .filter((u) => !u.lastSeen || u.lastSeen >= cutoff)
    .sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')))
    .slice(0, MAX_PEOPLE);
}

export function mergeActivity(
  states,
  { now = Date.now(), retentionHours = DEFAULT_RETENTION_HOURS, maxEvents = DEFAULT_MAX_EVENTS } = {}
) {
  const cutoff = hourStart(now) - (retentionHours - 1) * HOUR_MS;
  const byHour = new Map();
  const seenEvents = new Set();
  const events = [];

  for (const state of states) {
    for (const h of state?.hours || []) {
      if (!Number.isFinite(h?.t) || h.t < cutoff) continue;
      let merged = byHour.get(h.t);
      if (!merged) {
        merged = { t: h.t, v: new Set(), p: new Set(), n: new Set(), visits: 0, sessions: 0, playSec: 0 };
        byHour.set(h.t, merged);
      }
      for (const e of h.v || []) merged.v.add(e);
      for (const e of h.p || []) merged.p.add(e);
      for (const e of h.n || []) merged.n.add(e);
      merged.visits += Number(h.visits) || 0;
      merged.sessions += Number(h.sessions) || 0;
      merged.playSec += Number(h.playSec) || 0;
    }
    for (const e of state?.events || []) {
      if (!e || !e.ts) continue;
      const key = `${e.ts}|${e.email}|${e.kind}`;
      if (seenEvents.has(key)) continue;
      seenEvents.add(key);
      events.push(e);
    }
  }

  return {
    hours: [...byHour.values()]
      .sort((a, b) => a.t - b.t)
      .map((h) => ({ ...h, v: [...h.v], p: [...h.p], n: [...h.n] })),
    events: events.sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, maxEvents),
  };
}

export function mergeSessions(lists, max = MAX_SESSIONS) {
  const byId = new Map();
  for (const list of lists) {
    for (const s of list || []) {
      if (s && s.id && !byId.has(s.id)) byId.set(s.id, s);
    }
  }
  return [...byId.values()]
    .sort((a, b) => String(b.endedAt || '').localeCompare(String(a.endedAt || '')))
    .slice(0, max);
}

// Adds contributions together. Only ever call this with contributions from different
// instances (or the archive): merging the same contribution twice would double its counts.
export function mergeSnapshots(snapshots, { now = Date.now() } = {}) {
  const list = (snapshots || []).filter(Boolean);
  return {
    startedAt: list.reduce((first, s) => earlier(first, s.startedAt), null),
    activity: mergeActivity(
      list.map((s) => s.activity),
      { now }
    ),
    users: mergeUserLists(
      list.map((s) => s.users),
      { now }
    ),
    sessions: mergeSessions(list.map((s) => s.sessions)),
  };
}

function freshDocument() {
  return { version: STATE_VERSION, updatedAt: null, archive: null, instances: {}, folded: {} };
}

// Everything in the document except this instance's own entry.
export function othersSnapshot(doc, instanceId, { now = Date.now() } = {}) {
  if (!doc) return emptySnapshot();
  const others = Object.entries(doc.instances || {})
    .filter(([id]) => id !== instanceId)
    .map(([, entry]) => entry?.snapshot);
  return mergeSnapshots([doc.archive, ...others], { now });
}

// Returns the document to write: this instance's entry replaced with `snapshot`, and entries
// of instances that are gone folded into the archive.
// `retired: true` means this instance was itself presumed gone and archived by another one
// (it stopped updating for hours). Writing its full contribution again would count its
// earlier activity twice, so it must stop saving.
export function foldDocument(doc, { instanceId, snapshot, now = Date.now() }) {
  const current = doc || freshDocument();
  if (current.folded && current.folded[instanceId]) {
    return { doc: current, retired: true };
  }

  const instances = { ...(current.instances || {}) };
  instances[instanceId] = { updatedAt: new Date(now).toISOString(), snapshot };

  const folded = {};
  for (const [id, at] of Object.entries(current.folded || {})) {
    if (now - Date.parse(at) < FOLDED_MEMORY_MS) folded[id] = at;
  }

  let archive = current.archive || null;
  const gone = Object.entries(instances).filter(
    ([id, entry]) => id !== instanceId && !(now - Date.parse(entry?.updatedAt) < INSTANCE_STALE_MS)
  );
  if (gone.length > 0) {
    archive = mergeSnapshots([archive, ...gone.map(([, entry]) => entry?.snapshot)], { now });
    for (const [id] of gone) {
      delete instances[id];
      folded[id] = new Date(now).toISOString();
    }
  }

  return {
    doc: { version: STATE_VERSION, updatedAt: new Date(now).toISOString(), archive, instances, folded },
    retired: false,
  };
}

// Keeps one instance's contribution saved and its view of everyone else's up to date.
//   store.read()                 -> { doc, generation } | null (nothing saved yet); throws on failure
//   store.write(doc, generation) -> { conflict: boolean }; generation 0 means "only if absent"
//   getLocalSnapshot()           -> what this instance has seen since it started
export function createStateSync({ store, instanceId, getLocalSnapshot, now = () => Date.now(), log = () => {} }) {
  let others = emptySnapshot();
  let loaded = false;
  let retired = false;
  let lastSavedAt = null;
  let lastReadAt = null;
  let lastError = '';
  let queue = Promise.resolve();

  function checkVersion(doc) {
    if (doc && doc.version !== STATE_VERSION) {
      throw new Error(`the saved history has an unknown format (version ${doc.version})`);
    }
  }

  async function loadOnce() {
    const found = await store.read();
    checkVersion(found?.doc);
    others = othersSnapshot(found?.doc, instanceId, { now: now() });
    loaded = true;
    lastReadAt = now();
    lastError = '';
    return true;
  }

  async function saveOnce() {
    if (retired) return false;
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
      const found = await store.read();
      checkVersion(found?.doc);
      const at = now();
      const { doc, retired: gone } = foldDocument(found?.doc, { instanceId, snapshot: getLocalSnapshot(), now: at });
      if (gone) {
        retired = true;
        others = othersSnapshot(found.doc, instanceId, { now: at });
        lastError = 'this gateway instance was idle for hours and has been archived; new activity is not being saved until it restarts';
        log(lastError);
        return false;
      }
      const result = await store.write(doc, found ? found.generation : 0);
      if (result?.conflict) continue; // another instance saved first: read again and retry
      others = othersSnapshot(doc, instanceId, { now: at });
      loaded = true;
      lastReadAt = at;
      lastSavedAt = at;
      lastError = '';
      return true;
    }
    throw new Error('the history file kept changing while saving; will try again');
  }

  // One operation at a time, and a failure never rejects: it is reported through status().
  function enqueue(operation) {
    const run = queue.then(operation).catch((err) => {
      lastError = err?.message || String(err);
      log(`history storage: ${lastError}`);
      return false;
    });
    queue = run;
    return run;
  }

  return {
    load: () => enqueue(loadOnce),
    save: () => enqueue(saveOnce),
    // What other instances and the archive hold (never this instance's own contribution).
    others: () => others,
    status: () => ({ loaded, retired, lastSavedAt, lastReadAt, lastError }),
  };
}
