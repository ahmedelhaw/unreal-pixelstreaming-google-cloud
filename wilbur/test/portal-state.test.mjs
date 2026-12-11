import test from 'node:test';
import assert from 'node:assert/strict';

import { HOUR_MS, createActivityLog, toClientActivity } from '../activity-log.mjs';
import {
  INSTANCE_STALE_MS,
  MAX_PEOPLE,
  PEOPLE_RETENTION_MS,
  STATE_VERSION,
  createStateSync,
  emptySnapshot,
  foldDocument,
  mergeActivity,
  mergeSessions,
  mergeSnapshots,
  mergeUser,
  mergeUserLists,
  othersSnapshot,
} from '../portal-state.mjs';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const A = 'a@example.com';
const B = 'b@example.com';
const C = 'c@example.com';

// A stand-in for the bucket object, with the same generation precondition as Cloud Storage.
function memoryStore() {
  let body = null;
  let generation = 0;
  const store = {
    writes: 0,
    failRead: '',
    failWrite: '',
    conflictsToInject: 0,
    async read() {
      if (store.failRead) throw new Error(store.failRead);
      return body === null ? null : { doc: JSON.parse(body), generation };
    },
    async write(doc, expectedGeneration) {
      if (store.failWrite) throw new Error(store.failWrite);
      if (store.conflictsToInject > 0) {
        store.conflictsToInject -= 1;
        return { conflict: true };
      }
      if (expectedGeneration !== generation) return { conflict: true };
      body = JSON.stringify(doc);
      generation += 1;
      store.writes += 1;
      return { conflict: false };
    },
    peek: () => (body === null ? null : JSON.parse(body)),
    put: (doc) => {
      body = JSON.stringify(doc);
      generation += 1;
    },
  };
  return store;
}

// One gateway instance: its own activity log and people, saved through the shared store.
function instance(store, id, clock, startedAt = clock.now) {
  const log = createActivityLog({ startedAt });
  const users = new Map();
  const sessions = [];
  const touch = (email, ts, patch = {}) => {
    const rec = users.get(email) || {
      email,
      firstSeen: iso(ts),
      lastSeen: iso(ts),
      ips: [],
      pageVisits: 0,
      totalSessions: 0,
      totalStreamSeconds: 0,
      portalVisited: false,
    };
    rec.lastSeen = iso(ts);
    Object.assign(rec, patch);
    users.set(email, rec);
    return rec;
  };
  const sync = createStateSync({
    store,
    instanceId: id,
    now: () => clock.now,
    getLocalSnapshot: () => ({
      startedAt: iso(startedAt),
      activity: log.exportState(clock.now),
      users: [...users.values()].map((u) => ({ ...u })),
      sessions: [...sessions],
    }),
  });
  return {
    sync,
    visit(email, ts = clock.now) {
      const rec = touch(email, ts);
      const known = rec.portalVisited || sync.others().users.some((u) => u.email === email && u.portalVisited);
      if (!known) log.recordNewPerson(email, ts);
      rec.portalVisited = true;
      rec.pageVisits += 1;
      log.recordVisit(email, ts);
    },
    play(email, start, end, title = 'Tensor Spaces') {
      const rec = touch(email, end);
      rec.totalSessions += 1;
      rec.totalStreamSeconds += Math.round((end - start) / 1000);
      log.recordPlayStart(email, start);
      log.recordPlayEnd(email, start, end, { title });
      sessions.unshift({ id: `${id}-${sessions.length}`, email, endedAt: iso(end), durationSec: Math.round((end - start) / 1000) });
    },
    // What the admin console would show from this instance: everyone else's data plus its own.
    view() {
      const merged = mergeSnapshots(
        [sync.others(), { startedAt: iso(startedAt), activity: log.exportState(clock.now), users: [...users.values()], sessions }],
        { now: clock.now }
      );
      const totals = merged.activity.hours.reduce(
        (t, h) => ({ visits: t.visits + h.visits, sessions: t.sessions + h.sessions, playSec: t.playSec + h.playSec }),
        { visits: 0, sessions: 0, playSec: 0 }
      );
      return { merged, totals, user: (email) => merged.users.find((u) => u.email === email) };
    },
  };
}

test('mergeUser adds counters, widens first/last seen and prefers the more recent details', () => {
  const merged = mergeUser(
    { email: A, firstSeen: iso(T0), lastSeen: iso(T0 + 1000), pageVisits: 3, totalSessions: 1, totalStreamSeconds: 600, browser: 'Chrome · Windows', lastIp: '1.1.1.1', ips: ['1.1.1.1'], lastExperienceTitle: 'Tensor Spaces', portalVisited: true, displayName: 'Amira' },
    { email: A, firstSeen: iso(T0 + 5000), lastSeen: iso(T0 + 9000), pageVisits: 2, totalSessions: 2, totalStreamSeconds: 300, browser: 'Safari · macOS', lastIp: '2.2.2.2', ips: ['2.2.2.2', '1.1.1.1'], lastExperienceTitle: '', isAdmin: true }
  );
  assert.equal(merged.firstSeen, iso(T0));
  assert.equal(merged.lastSeen, iso(T0 + 9000));
  assert.equal(merged.pageVisits, 5);
  assert.equal(merged.totalSessions, 3);
  assert.equal(merged.totalStreamSeconds, 900);
  assert.equal(merged.browser, 'Safari · macOS');
  assert.equal(merged.lastIp, '2.2.2.2');
  assert.deepEqual(merged.ips, ['2.2.2.2', '1.1.1.1']);
  assert.equal(merged.lastExperienceTitle, 'Tensor Spaces'); // kept when the newer record has none
  assert.equal(merged.displayName, 'Amira');
  assert.equal(merged.isAdmin, true);
  assert.equal(merged.portalVisited, true);
  assert.equal(mergeUser(undefined, merged), merged);
});

test('mergeUserLists drops people unseen for 90 days and caps the list', () => {
  const now = T0;
  const users = mergeUserLists(
    [
      [{ email: A, lastSeen: iso(now - PEOPLE_RETENTION_MS - 1000) }, { email: B, lastSeen: iso(now - 1000) }],
      [{ email: C, lastSeen: iso(now - 5000) }, { email: '', lastSeen: iso(now) }, null],
    ],
    { now }
  );
  assert.deepEqual(users.map((u) => u.email), [B, C]);

  const many = Array.from({ length: MAX_PEOPLE + 10 }, (_, i) => ({ email: `p${i}@example.com`, lastSeen: iso(now - i * 1000) }));
  const capped = mergeUserLists([many], { now });
  assert.equal(capped.length, MAX_PEOPLE);
  assert.equal(capped[0].email, 'p0@example.com');
});

test('mergeActivity unions people, adds counts, drops old hours and duplicate feed lines', () => {
  const event = { ts: iso(T0), email: A, kind: 'visit' };
  const merged = mergeActivity(
    [
      { hours: [{ t: T0, v: [A], p: [A], n: [A], visits: 2, sessions: 1, playSec: 100 }, { t: T0 - 40 * 24 * HOUR_MS, v: [B], p: [], n: [], visits: 1, sessions: 0, playSec: 0 }], events: [event] },
      { hours: [{ t: T0, v: [A, B], p: [], n: [], visits: 3, sessions: 0, playSec: 20 }, { t: T0 + HOUR_MS, v: [C], p: [], n: [C], visits: 1, sessions: 0, playSec: 0 }], events: [event, { ts: iso(T0 + 5000), email: B, kind: 'visit' }] },
      undefined,
    ],
    { now: T0 + HOUR_MS }
  );
  assert.deepEqual(merged.hours.map((h) => h.t), [T0, T0 + HOUR_MS]);
  assert.deepEqual(merged.hours[0], { t: T0, v: [A, B], p: [A], n: [A], visits: 5, sessions: 1, playSec: 120 });
  assert.deepEqual(merged.events.map((e) => e.email), [B, A]);
});

test('mergeSessions keeps one copy of each session, newest first', () => {
  const merged = mergeSessions([
    [{ id: 's1', endedAt: iso(T0) }, { id: 's2', endedAt: iso(T0 + 5000) }],
    [{ id: 's1', endedAt: iso(T0) }, { id: 's3', endedAt: iso(T0 + 1000) }, { endedAt: iso(T0) }],
  ]);
  assert.deepEqual(merged.map((s) => s.id), ['s2', 's3', 's1']);
  assert.equal(mergeSessions([[{ id: 'a', endedAt: '2' }, { id: 'b', endedAt: '1' }]], 1).length, 1);
});

test('the first save creates the file with this instance as its only entry', async () => {
  const store = memoryStore();
  const clock = { now: T0 };
  const gw = instance(store, 'rev1-aaaa', clock);
  gw.visit(A);
  assert.equal(await gw.sync.save(), true);

  const doc = store.peek();
  assert.equal(doc.version, STATE_VERSION);
  assert.deepEqual(Object.keys(doc.instances), ['rev1-aaaa']);
  assert.equal(doc.archive, null);
  assert.equal(doc.instances['rev1-aaaa'].snapshot.users[0].email, A);
  assert.equal(gw.sync.status().lastSavedAt, T0);
  assert.equal(gw.sync.status().lastError, '');
});

test('history survives a restart and returning people are not counted as new again', async () => {
  const store = memoryStore();
  const clock = { now: T0 };

  const first = instance(store, 'rev1-aaaa', clock);
  first.visit(A);
  first.visit(B);
  first.play(A, T0, T0 + 600_000);
  clock.now = T0 + 700_000;
  await first.sync.save();

  // The gateway restarts: a new process with nothing in memory.
  clock.now = T0 + 2 * HOUR_MS;
  const second = instance(store, 'rev2-bbbb', clock);
  await second.sync.load();
  assert.equal(second.view().totals.visits, 2);
  assert.equal(second.view().user(A).totalStreamSeconds, 600);

  second.visit(A); // returning visitor
  second.visit(C); // genuinely new
  await second.sync.save();

  const view = second.view();
  assert.deepEqual(view.totals, { visits: 4, sessions: 1, playSec: 600 });
  assert.equal(view.user(A).pageVisits, 2);
  assert.equal(view.merged.startedAt, iso(T0));
  const newPeople = view.merged.activity.hours.flatMap((h) => h.n);
  assert.deepEqual(newPeople.sort(), [A, B, C]); // A appears once, not twice
  assert.deepEqual(view.merged.activity.events.map((e) => `${e.kind}:${e.email}`), [
    `first_visit:${C}`,
    `visit:${A}`,
    `play_end:${A}`,
    `first_visit:${B}`,
    `first_visit:${A}`,
  ]);

  // The browser form counts unique people across both instances.
  const client = toClientActivity(view.merged.activity, { startedAt: view.merged.startedAt, now: clock.now });
  assert.equal(client.people.length, 3);
  assert.equal(client.startedAt, iso(T0));
});

test('two overlapping instances saving in turn never lose or double-count anything', async () => {
  const store = memoryStore();
  const clock = { now: T0 };
  const oldGw = instance(store, 'rev1-aaaa', clock);
  oldGw.visit(A);
  oldGw.play(A, T0, T0 + 300_000);
  await oldGw.sync.save();

  // Deploy: the new instance starts while the old one is still finishing streams.
  clock.now = T0 + 10 * 60_000;
  const newGw = instance(store, 'rev2-bbbb', clock);
  await newGw.sync.load();

  for (let round = 1; round <= 5; round++) {
    clock.now = T0 + (10 + round) * 60_000;
    newGw.visit(B);
    oldGw.play(C, clock.now - 30_000, clock.now);
    await newGw.sync.save();
    await oldGw.sync.save();
  }
  await newGw.sync.save(); // picks up the old instance's last save

  const expected = { visits: 1 + 5, sessions: 1 + 5, playSec: 300 + 5 * 30 };
  assert.deepEqual(newGw.view().totals, expected);
  assert.deepEqual(oldGw.view().totals, { ...expected });
  assert.equal(newGw.view().user(B).pageVisits, 5);
  assert.equal(newGw.view().user(C).totalStreamSeconds, 150);
  assert.equal(newGw.view().merged.sessions.length, 6);
  assert.deepEqual(Object.keys(store.peek().instances).sort(), ['rev1-aaaa', 'rev2-bbbb']);
});

test('a write that loses the race is retried on top of the other instance\'s data', async () => {
  const store = memoryStore();
  const clock = { now: T0 };
  const gw = instance(store, 'rev1-aaaa', clock);
  gw.visit(A);
  store.conflictsToInject = 2;
  assert.equal(await gw.sync.save(), true);
  assert.equal(store.writes, 1);

  store.conflictsToInject = 10; // never succeeds
  assert.equal(await gw.sync.save(), false);
  assert.match(gw.sync.status().lastError, /kept changing/);

  store.conflictsToInject = 0;
  assert.equal(await gw.sync.save(), true);
  assert.equal(gw.sync.status().lastError, '');
});

test('storage failures are reported, never thrown, and clear once storage works again', async () => {
  const store = memoryStore();
  const clock = { now: T0 };
  const gw = instance(store, 'rev1-aaaa', clock);
  gw.visit(A);

  store.failWrite = 'not allowed to write (HTTP 403)';
  assert.equal(await gw.sync.save(), false);
  assert.equal(gw.sync.status().lastError, 'not allowed to write (HTTP 403)');
  assert.equal(gw.sync.status().lastSavedAt, null);
  assert.equal(store.peek(), null);

  store.failWrite = '';
  store.failRead = 'read failed (HTTP 500)';
  assert.equal(await gw.sync.load(), false);
  assert.equal(gw.sync.status().lastError, 'read failed (HTTP 500)');

  store.failRead = '';
  clock.now = T0 + 60_000;
  assert.equal(await gw.sync.save(), true);
  assert.deepEqual(
    { lastError: gw.sync.status().lastError, lastSavedAt: gw.sync.status().lastSavedAt },
    { lastError: '', lastSavedAt: T0 + 60_000 }
  );
  assert.equal(gw.view().totals.visits, 1); // the activity was kept in memory meanwhile
});

test('an instance that is gone is folded into the archive without changing the totals', async () => {
  const store = memoryStore();
  const clock = { now: T0 };
  const oldGw = instance(store, 'rev1-aaaa', clock);
  oldGw.visit(A);
  oldGw.play(A, T0, T0 + 120_000);
  await oldGw.sync.save();

  clock.now = T0 + HOUR_MS;
  const newGw = instance(store, 'rev2-bbbb', clock);
  await newGw.sync.load();
  newGw.visit(B);
  await newGw.sync.save();
  assert.deepEqual(Object.keys(store.peek().instances).sort(), ['rev1-aaaa', 'rev2-bbbb']);
  const before = newGw.view().totals;

  clock.now = T0 + HOUR_MS + INSTANCE_STALE_MS + 60_000;
  await newGw.sync.save();
  const doc = store.peek();
  assert.deepEqual(Object.keys(doc.instances), ['rev2-bbbb']);
  assert.ok(doc.folded['rev1-aaaa']);
  assert.equal(doc.archive.users[0].email, A);
  assert.deepEqual(newGw.view().totals, before);
  assert.deepEqual(before, { visits: 2, sessions: 1, playSec: 120 });

  // If the archived instance turns out to be alive, it must not add its data a second time.
  oldGw.visit(C);
  assert.equal(await oldGw.sync.save(), false);
  assert.equal(oldGw.sync.status().retired, true);
  assert.match(oldGw.sync.status().lastError, /archived/);
  assert.deepEqual(Object.keys(store.peek().instances), ['rev2-bbbb']);
  await newGw.sync.save();
  assert.deepEqual(newGw.view().totals, before);
});

test('a live instance is never folded while it keeps its entry fresh', () => {
  const now = T0 + 10 * HOUR_MS;
  const doc = {
    version: STATE_VERSION,
    archive: null,
    folded: { 'ancient-1': iso(now - 30 * 24 * HOUR_MS) },
    instances: {
      'rev1-aaaa': { updatedAt: iso(now - INSTANCE_STALE_MS + 60_000), snapshot: emptySnapshot() },
      'rev0-zzzz': { updatedAt: 'not a date', snapshot: emptySnapshot() },
    },
  };
  const { doc: next, retired } = foldDocument(doc, { instanceId: 'rev2-bbbb', snapshot: emptySnapshot(), now });
  assert.equal(retired, false);
  assert.deepEqual(Object.keys(next.instances).sort(), ['rev1-aaaa', 'rev2-bbbb']);
  assert.deepEqual(Object.keys(next.folded), ['rev0-zzzz']); // the 30-day-old marker is forgotten
  assert.deepEqual(othersSnapshot(next, 'rev2-bbbb', { now }).users, []);
  assert.deepEqual(othersSnapshot(null, 'x'), emptySnapshot());
});

test('a file in an unknown format is left untouched', async () => {
  const store = memoryStore();
  store.put({ version: 99, something: 'else' });
  const clock = { now: T0 };
  const gw = instance(store, 'rev1-aaaa', clock);
  gw.visit(A);

  assert.equal(await gw.sync.load(), false);
  assert.equal(await gw.sync.save(), false);
  assert.match(gw.sync.status().lastError, /unknown format \(version 99\)/);
  assert.deepEqual(store.peek(), { version: 99, something: 'else' });
});
