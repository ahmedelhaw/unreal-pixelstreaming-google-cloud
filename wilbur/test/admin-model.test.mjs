import test from 'node:test';
import assert from 'node:assert/strict';

import { createActivityLog } from '../activity-log.mjs';
import {
  describeEvent,
  displayNameOf,
  filterPeople,
  formatPlayTime,
  niceMax,
  presenceText,
  regionName,
  relativeTime,
  sortPeople,
  summarizeActivity,
  todayStats,
} from '../portal/admin-model.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GST = () => 240; // UTC+4, no daylight saving
const UTC = () => 0;

// Thursday 10 Dec 2026, 21:30 in UTC+4 (17:30 UTC)
const NOW = Date.UTC(2026, 11, 10, 17, 30, 0);
const A = 'a@example.com';
const B = 'b@example.com';
const C = 'c@example.com';

function seededLog() {
  const log = createActivityLog({ startedAt: NOW - 3 * DAY });
  // Two days ago, 23:30 local (19:30 UTC): A visits and plays 40 minutes, across local midnight.
  const d2 = Date.UTC(2026, 11, 8, 19, 30, 0);
  log.recordNewPerson(A, d2);
  log.recordVisit(A, d2);
  log.recordPlayStart(A, d2);
  log.recordPlayEnd(A, d2, d2 + 40 * 60_000, { title: 'Tensor Spaces', region: 'europe-west4' });
  // Yesterday 10:00 local: A and B visit.
  const d1 = Date.UTC(2026, 11, 9, 6, 0, 0);
  log.recordVisit(A, d1);
  log.recordNewPerson(B, d1);
  log.recordVisit(B, d1);
  // Today 09:00 and 20:10 local: A visits twice, C is new and plays 10 minutes.
  log.recordVisit(A, Date.UTC(2026, 11, 10, 5, 0, 0));
  log.recordVisit(A, Date.UTC(2026, 11, 10, 16, 10, 0));
  const c0 = Date.UTC(2026, 11, 10, 16, 15, 0);
  log.recordNewPerson(C, c0);
  log.recordVisit(C, c0);
  log.recordPlayStart(C, c0);
  log.recordPlayEnd(C, c0, c0 + 10 * 60_000, { title: 'Basic sample', region: 'asia-south1' });
  return log.serialize(NOW);
}

test('formatPlayTime', () => {
  assert.equal(formatPlayTime(0), '0s');
  assert.equal(formatPlayTime(45), '45s');
  assert.equal(formatPlayTime(60), '1m');
  assert.equal(formatPlayTime(3599), '59m');
  assert.equal(formatPlayTime(3660), '1h 01m');
  assert.equal(formatPlayTime(-5), '0s');
  assert.equal(formatPlayTime(undefined), '0s');
});

test('relativeTime', () => {
  assert.equal(relativeTime(new Date(NOW - 20_000).toISOString(), NOW), 'just now');
  assert.equal(relativeTime(new Date(NOW - 5 * 60_000).toISOString(), NOW), '5 min ago');
  assert.equal(relativeTime(new Date(NOW - 3 * HOUR).toISOString(), NOW), '3 h ago');
  assert.equal(relativeTime(new Date(NOW - 30 * HOUR).toISOString(), NOW), 'yesterday');
  assert.equal(relativeTime(new Date(NOW - 5 * DAY).toISOString(), NOW), '5 days ago');
  assert.equal(relativeTime('', NOW), '');
  assert.equal(relativeTime(new Date(NOW + 60_000).toISOString(), NOW), 'just now'); // clock skew
});

test('names, regions and presence wording', () => {
  assert.equal(displayNameOf({ email: 'guest-ab12cd34@public', displayName: 'Guest-AB12' }), 'Guest-AB12');
  assert.equal(displayNameOf({ email: 'sara@example.com' }), 'sara');
  assert.equal(displayNameOf(null), '');
  assert.equal(regionName('europe-west4'), 'Netherlands');
  assert.equal(regionName('southamerica-east1'), 'southamerica-east1');
  assert.equal(regionName(''), '');

  assert.equal(presenceText({ presence: 'playing', nowTitle: 'Tensor Spaces' }, NOW), 'Playing Tensor Spaces');
  assert.equal(presenceText({ presence: 'starting', nowTitle: '' }, NOW), 'Starting an experience');
  assert.equal(presenceText({ presence: 'online' }, NOW), 'Browsing the library');
  assert.equal(
    presenceText({ presence: 'offline', lastSeen: new Date(NOW - 2 * HOUR).toISOString() }, NOW),
    'Last seen 2 h ago'
  );
});

const people = [
  { email: A, displayName: 'Amira', presence: 'offline', pageVisits: 9, totalSessions: 3, totalStreamSeconds: 900, lastSeen: '2026-12-10T10:00:00Z', lastExperienceTitle: 'Tensor Spaces', lastIp: '10.0.0.1', browser: 'Chrome · Windows' },
  { email: B, displayName: 'Basil', presence: 'playing', pageVisits: 2, totalSessions: 1, totalStreamSeconds: 4000, lastSeen: '2026-12-10T17:00:00Z', lastExperienceTitle: 'Basic sample', lastIp: '10.0.0.2', browser: 'Safari · macOS' },
  { email: C, displayName: 'Chen', presence: 'online', pageVisits: 1, totalSessions: 0, totalStreamSeconds: 0, lastSeen: '2026-12-10T17:20:00Z', lastExperienceTitle: '', lastIp: '10.0.0.3', browser: 'Firefox · Linux' },
];
const emails = (list) => list.map((u) => u.email);

test('filterPeople by status and search', () => {
  assert.deepEqual(emails(filterPeople(people, { filter: 'online' })), [B, C]);
  assert.deepEqual(emails(filterPeople(people, { filter: 'played' })), [A, B]);
  assert.deepEqual(emails(filterPeople(people, { filter: 'never' })), [C]);
  assert.deepEqual(emails(filterPeople(people, { query: 'safari' })), [B]);
  assert.deepEqual(emails(filterPeople(people, { query: ' TENSOR ' })), [A]);
  assert.deepEqual(emails(filterPeople(people, { query: '10.0.0.3' })), [C]);
  assert.deepEqual(emails(filterPeople(people, { query: 'nobody' })), []);
  assert.deepEqual(filterPeople(undefined), []);
});

test('sortPeople', () => {
  assert.deepEqual(emails(sortPeople(people, 'lastSeen', 'desc')), [C, B, A]);
  assert.deepEqual(emails(sortPeople(people, 'name', 'asc')), [A, B, C]);
  assert.deepEqual(emails(sortPeople(people, 'status', 'asc')), [B, C, A]);
  assert.deepEqual(emails(sortPeople(people, 'playTime', 'desc')), [B, A, C]);
  assert.deepEqual(emails(sortPeople(people, 'visits', 'asc')), [C, B, A]);
  assert.deepEqual(emails(sortPeople(people, 'unknown')), [A, B, C]);
  // Ties fall back to most recently seen first.
  const tied = [
    { email: A, totalSessions: 1, lastSeen: '2026-12-01T00:00:00Z' },
    { email: B, totalSessions: 1, lastSeen: '2026-12-05T00:00:00Z' },
  ];
  assert.deepEqual(emails(sortPeople(tied, 'sessions', 'desc')), [B, A]);
  assert.deepEqual(emails(sortPeople(tied, 'sessions', 'asc')), [B, A]);
});

test('describeEvent', () => {
  const nameOf = (email) => ({ [A]: 'Amira' })[email];
  assert.equal(describeEvent({ kind: 'first_visit', email: A }, nameOf), 'Amira visited for the first time');
  assert.equal(describeEvent({ kind: 'visit', email: B }, nameOf), `${B} opened the portal`);
  assert.equal(
    describeEvent({ kind: 'play_end', email: A, title: 'Tensor Spaces', durationSec: 754, region: 'europe-west4' }, nameOf),
    'Amira played Tensor Spaces for 12m · Netherlands'
  );
  assert.equal(describeEvent({ kind: 'play_end', email: A, title: '', durationSec: 5 }, nameOf), 'Amira played an experience for 5s');
});

test('summarizeActivity by day groups hours by the local date', () => {
  const s = summarizeActivity(seededLog(), { now: NOW, range: 'week', offsetAt: GST });
  assert.equal(s.buckets.length, 7);
  assert.deepEqual(s.buckets.map((b) => b.label), ['Dec 4', 'Dec 5', 'Dec 6', 'Dec 7', 'Dec 8', 'Dec 9', 'Dec 10']);

  const [, , , dec7, dec8, dec9, dec10] = s.buckets;
  // A's session ran 23:30-00:10 local: 30 minutes on Dec 8 and 10 minutes on Dec 9.
  assert.deepEqual(
    { visitors: dec8.visitors, players: dec8.players, newPeople: dec8.newPeople, sessions: dec8.sessions, playSec: dec8.playSec },
    { visitors: 1, players: 1, newPeople: 1, sessions: 1, playSec: 1800 }
  );
  assert.deepEqual(
    { visitors: dec9.visitors, players: dec9.players, newPeople: dec9.newPeople, sessions: dec9.sessions, playSec: dec9.playSec },
    { visitors: 2, players: 1, newPeople: 1, sessions: 0, playSec: 600 }
  );
  assert.deepEqual(
    { visitors: dec10.visitors, visits: dec10.visits, players: dec10.players, newPeople: dec10.newPeople, playSec: dec10.playSec },
    { visitors: 2, visits: 3, players: 1, newPeople: 1, playSec: 600 }
  );

  // History began on Dec 7 (local): earlier days were not measured.
  assert.deepEqual(s.buckets.map((b) => b.recorded), [false, false, false, true, true, true, true]);
  assert.equal(dec7.visitors, 0);

  // Totals count each person once across the whole range.
  assert.deepEqual(s.totals, { visitors: 3, players: 2, newPeople: 3, visits: 6, sessions: 2, playSec: 3000 });
});

test('summarizeActivity uses the viewer time zone for day boundaries', () => {
  const utc = summarizeActivity(seededLog(), { now: NOW, range: 'week', offsetAt: UTC });
  const dec8 = utc.buckets.find((b) => b.label === 'Dec 8');
  const dec9 = utc.buckets.find((b) => b.label === 'Dec 9');
  // In UTC the whole 19:30-20:10 session falls on Dec 8.
  assert.equal(dec8.playSec, 2400);
  assert.equal(dec9.playSec, 0);
});

test('summarizeActivity by hour covers the last 24 hours ending with the current hour', () => {
  const s = summarizeActivity(seededLog(), { now: NOW, range: 'day', offsetAt: GST });
  assert.equal(s.buckets.length, 24);
  assert.equal(s.buckets.at(-1).label, '21:00');
  assert.equal(s.buckets[0].label, '22:00');
  const at20 = s.buckets.find((b) => b.label === '20:00');
  assert.deepEqual(
    { visitors: at20.visitors, players: at20.players, sessions: at20.sessions, playSec: at20.playSec },
    { visitors: 2, players: 1, sessions: 1, playSec: 600 }
  );
  // Yesterday 10:00 local is more than 24 hours ago, so only today's people are counted.
  assert.deepEqual(s.totals, { visitors: 2, players: 1, newPeople: 1, visits: 3, sessions: 1, playSec: 600 });
  assert.ok(s.buckets.every((b) => b.recorded));
});

test('summarizeActivity handles half-hour time zones and empty history', () => {
  const india = summarizeActivity(seededLog(), { now: NOW, range: 'day', offsetAt: () => 330 });
  assert.equal(india.buckets.at(-1).label, '22:30');

  const empty = summarizeActivity(undefined, { now: NOW, range: 'month', offsetAt: GST });
  assert.equal(empty.buckets.length, 30);
  assert.deepEqual(empty.totals, { visitors: 0, players: 0, newPeople: 0, visits: 0, sessions: 0, playSec: 0 });
  assert.equal(summarizeActivity({ hours: [] }, { now: NOW, range: 'nonsense', offsetAt: GST }).buckets.length, 7);
});

test('todayStats counts the local day and adds streams still in progress', () => {
  const base = todayStats(seededLog(), { now: NOW, offsetAt: GST });
  assert.deepEqual(base, { visitors: 2, players: 1, newPeople: 1, visits: 3, sessions: 1, playSec: 600 });

  const live = todayStats(seededLog(), {
    now: NOW,
    offsetAt: GST,
    activeSessions: [
      { connectedAt: new Date(NOW - 5 * 60_000).toISOString() }, // 5 minutes so far
      { connectedAt: new Date(NOW - 30 * HOUR).toISOString() }, // started yesterday: only today's 21.5 hours count
      { connectedAt: 'not a date' },
    ],
  });
  assert.equal(live.playSec, 600 + 300 + 21.5 * 3600);
});

test('niceMax gives round, even-halved axis maxima', () => {
  assert.equal(niceMax(0), 4);
  assert.equal(niceMax(3), 4);
  assert.equal(niceMax(5), 6);
  assert.equal(niceMax(7), 8);
  assert.equal(niceMax(9), 10);
  assert.equal(niceMax(12), 20);
  assert.equal(niceMax(25), 30);
  assert.equal(niceMax(81), 100);
  assert.equal(niceMax(101), 200);
});
