import test from 'node:test';
import assert from 'node:assert/strict';

import { HOUR_MS, VISIT_EVENT_GAP_MS, createActivityLog, hourStart } from '../activity-log.mjs';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0); // an exact hour
const A = 'a@example.com';
const B = 'b@example.com';

const hourAt = (snapshot, t) => snapshot.hours.find((h) => h.t === t);
const names = (snapshot, indexes) => indexes.map((i) => snapshot.people[i]).sort();

test('hourStart floors to the hour', () => {
  assert.equal(hourStart(T0 + 59 * 60_000), T0);
  assert.equal(hourStart(T0 + HOUR_MS), T0 + HOUR_MS);
});

test('visits count every page open but unique people once per hour', () => {
  const log = createActivityLog({ startedAt: T0 });
  log.recordVisit(A, T0 + 1000);
  log.recordVisit(A, T0 + 2000);
  log.recordVisit(B, T0 + 3000);
  log.recordVisit(A, T0 + HOUR_MS + 1000);

  const snap = log.serialize(T0 + HOUR_MS + 2000);
  assert.equal(snap.hours.length, 2);
  assert.equal(hourAt(snap, T0).visits, 3);
  assert.deepEqual(names(snap, hourAt(snap, T0).v), [A, B]);
  assert.equal(hourAt(snap, T0 + HOUR_MS).visits, 1);
  assert.deepEqual(names(snap, hourAt(snap, T0 + HOUR_MS).v), [A]);
  assert.equal(snap.startedAt, new Date(T0).toISOString());
});

test('a reload inside the gap adds no feed line; a later visit does', () => {
  const log = createActivityLog({ startedAt: T0 });
  log.recordNewPerson(A, T0);
  log.recordVisit(A, T0); // same request as the first sighting
  log.recordVisit(A, T0 + 60_000); // reload
  log.recordVisit(A, T0 + 60_000 + VISIT_EVENT_GAP_MS); // came back later

  const snap = log.serialize(T0 + HOUR_MS);
  assert.deepEqual(
    snap.events.map((e) => e.kind),
    ['visit', 'first_visit']
  );
  assert.deepEqual(names(snap, hourAt(snap, T0).n), [A]);
  assert.equal(hourAt(snap, T0).visits, 3);
});

test('play time is credited to each hour the session covered', () => {
  const log = createActivityLog({ startedAt: T0 });
  const start = T0 + 50 * 60_000; // 09:50
  const end = T0 + HOUR_MS + 20 * 60_000; // 10:20
  log.recordPlayStart(A, start);
  log.recordPlayEnd(A, start, end, { title: 'Tensor Spaces', region: 'europe-west4' });

  const snap = log.serialize(end);
  assert.equal(hourAt(snap, T0).playSec, 600);
  assert.equal(hourAt(snap, T0 + HOUR_MS).playSec, 1200);
  assert.equal(hourAt(snap, T0).sessions, 1);
  assert.equal(hourAt(snap, T0 + HOUR_MS).sessions, 0);
  assert.deepEqual(names(snap, hourAt(snap, T0).p), [A]);
  assert.deepEqual(names(snap, hourAt(snap, T0 + HOUR_MS).p), [A]);

  assert.deepEqual(snap.events[0], {
    ts: new Date(end).toISOString(),
    email: A,
    kind: 'play_end',
    title: 'Tensor Spaces',
    region: 'europe-west4',
    durationSec: 1800,
  });
});

test('a session that ends exactly on the hour does not create an empty next hour of play', () => {
  const log = createActivityLog({ startedAt: T0 });
  log.recordPlayStart(A, T0 + 30 * 60_000);
  log.recordPlayEnd(A, T0 + 30 * 60_000, T0 + HOUR_MS);
  const snap = log.serialize(T0 + HOUR_MS);
  assert.equal(hourAt(snap, T0).playSec, 1800);
  assert.equal(hourAt(snap, T0 + HOUR_MS), undefined);
});

test('old hours are dropped after the retention window', () => {
  const log = createActivityLog({ retentionHours: 3, startedAt: T0 });
  log.recordVisit(A, T0);
  log.recordVisit(A, T0 + HOUR_MS);
  log.recordVisit(A, T0 + 2 * HOUR_MS);
  log.recordVisit(A, T0 + 3 * HOUR_MS);
  const snap = log.serialize(T0 + 3 * HOUR_MS + 1);
  assert.deepEqual(
    snap.hours.map((h) => h.t),
    [T0 + HOUR_MS, T0 + 2 * HOUR_MS, T0 + 3 * HOUR_MS]
  );
});

test('a very long session only credits hours inside the retention window', () => {
  const log = createActivityLog({ retentionHours: 2, startedAt: T0 });
  log.recordPlayEnd(A, T0, T0 + 5 * HOUR_MS + 60_000);
  const snap = log.serialize(T0 + 5 * HOUR_MS + 60_000);
  assert.deepEqual(
    snap.hours.map((h) => h.t),
    [T0 + 4 * HOUR_MS, T0 + 5 * HOUR_MS]
  );
  assert.equal(hourAt(snap, T0 + 4 * HOUR_MS).playSec, 3600);
  assert.equal(hourAt(snap, T0 + 5 * HOUR_MS).playSec, 60);
});

test('the feed is capped and newest first', () => {
  const log = createActivityLog({ maxEvents: 3, startedAt: T0 });
  for (let i = 0; i < 5; i++) log.recordNewPerson(`p${i}@example.com`, T0 + i * 1000);
  const snap = log.serialize(T0 + 10_000);
  assert.deepEqual(
    snap.events.map((e) => e.email),
    ['p4@example.com', 'p3@example.com', 'p2@example.com']
  );
});

test('missing identities are ignored and hours come out in time order', () => {
  const log = createActivityLog({ startedAt: T0 });
  log.recordVisit('', T0);
  log.recordNewPerson(undefined, T0);
  log.recordPlayStart(null, T0);
  log.recordPlayEnd('', T0, T0 + 1000);
  assert.deepEqual(log.serialize(T0).hours, []);

  log.recordVisit(A, T0 + 2 * HOUR_MS);
  log.recordPlayEnd(B, T0, T0 + 60_000); // recorded later, but earlier in time
  assert.deepEqual(
    log.serialize(T0 + 2 * HOUR_MS).hours.map((h) => h.t),
    [T0, T0 + 2 * HOUR_MS]
  );
});
