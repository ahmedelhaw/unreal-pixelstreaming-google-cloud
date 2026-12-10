import test from 'node:test';
import assert from 'node:assert/strict';

import { ABANDONED_JOB_TIMEOUT_MS, blocksNewLaunch, findActiveLaunch, isJobAbandoned } from '../launch-guard.mjs';

const NOW = 1_000_000;
const ME = 'me@example.com';

const job = (over = {}) => ({
  id: 'job-1',
  state: 'running',
  cancelled: false,
  userEmail: ME,
  gameId: 'tensor',
  gameTitle: 'Tensor Spaces',
  requestedRegion: 'europe-west4',
  currentRegion: '',
  reservationId: 'res-1',
  createdAt: NOW - 5000,
  ...over,
});

const node = (reservation, over = {}) => ({ key: 'node-1', region: 'asia-south1', reservation, ...over });
const reservation = (over = {}) => ({
  id: 'res-9',
  userEmail: ME,
  gameId: 'basic',
  state: 'switching',
  createdAt: NOW - 1000,
  expiresAt: NOW + 60_000,
  ...over,
});

test('a running cold-start job is the active launch', () => {
  const active = findActiveLaunch({ email: ME, jobs: [job()], nodes: [], now: NOW });
  assert.equal(active.kind, 'cold_start');
  assert.equal(active.jobId, 'job-1');
  assert.equal(active.gameId, 'tensor');
  assert.equal(active.region, 'europe-west4');
});

test('the region follows the job when it fails over', () => {
  const active = findActiveLaunch({ email: ME, jobs: [job({ currentRegion: 'europe-north1' })], now: NOW });
  assert.equal(active.region, 'europe-north1');
});

test('finished, cancelled and other visitors\' jobs are ignored', () => {
  const jobs = [
    job({ state: 'ready' }),
    job({ state: 'failed' }),
    job({ state: 'cancelled' }),
    job({ cancelled: true }),
    job({ userEmail: 'someone@else.com' }),
  ];
  assert.equal(findActiveLaunch({ email: ME, jobs, nodes: [], now: NOW }), null);
});

test('a switching reservation is the active launch', () => {
  const active = findActiveLaunch({ email: ME, jobs: [], nodes: [node(null), node(reservation())], now: NOW });
  assert.equal(active.kind, 'switching');
  assert.equal(active.gameId, 'basic');
  assert.equal(active.region, 'asia-south1');
  assert.equal(active.reservationId, 'res-9');
});

test('connecting, expired and other visitors\' reservations are ignored', () => {
  const nodes = [
    node(reservation({ state: 'connecting' })),
    node(reservation({ expiresAt: NOW - 1 })),
    node(reservation({ userEmail: 'someone@else.com' })),
  ];
  assert.equal(findActiveLaunch({ email: ME, jobs: [], nodes, now: NOW }), null);
});

test('accepts Map iterators and a missing email', () => {
  const jobs = new Map([['job-1', job()]]);
  const nodes = new Map([['node-1', node(null)]]);
  assert.equal(findActiveLaunch({ email: ME, jobs: jobs.values(), nodes: nodes.values(), now: NOW }).jobId, 'job-1');
  assert.equal(findActiveLaunch({ email: '', jobs: [job()], nodes: [], now: NOW }), null);
});

test('blocksNewLaunch: a different experience is refused, the same one is not', () => {
  const active = findActiveLaunch({ email: ME, jobs: [job()], now: NOW });
  assert.equal(blocksNewLaunch(active, 'basic'), true);
  assert.equal(blocksNewLaunch(active, 'tensor'), false);
  assert.equal(blocksNewLaunch(null, 'basic'), false);
});

test('isJobAbandoned: only running jobs whose owner stopped polling', () => {
  const fresh = job({ lastPolledAt: NOW - 10_000 });
  const stale = job({ lastPolledAt: NOW - ABANDONED_JOB_TIMEOUT_MS - 1 });
  const neverPolled = job({ lastPolledAt: 0, createdAt: NOW - ABANDONED_JOB_TIMEOUT_MS - 1 });
  assert.equal(isJobAbandoned(fresh, NOW), false);
  assert.equal(isJobAbandoned(stale, NOW), true);
  assert.equal(isJobAbandoned(neverPolled, NOW), true);
  assert.equal(isJobAbandoned({ ...stale, state: 'ready' }, NOW), false);
  assert.equal(isJobAbandoned({ ...stale, cancelled: true }, NOW), false);
});
