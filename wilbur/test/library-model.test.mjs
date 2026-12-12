import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RESOLUTION_OPTIONS,
  WARM_PING_ALLOWANCE_MS,
  availabilityHint,
  formatElapsed,
  formatResolutionLabel,
  groupExperiences,
  isFirstTimeServer,
  isLaunchable,
  launchMessage,
  launchStepIndex,
  measureStunRtt,
  pickVariant,
  probeRegionLatency,
  rankRegions,
} from '../portal/library-model.js';

const exp = (id, region, status, canLaunch = true) => ({ id, region, status, canLaunch, title: id });

test('groupExperiences merges regional copies and keeps catalog order', () => {
  const groups = groupExperiences(
    [
      exp('tensor', 'asia-south1', 'standby'),
      exp('basic', 'asia-south1', 'standby'),
      exp('tensor', 'europe-west4', 'standby'),
      { id: 'adhoc', status: 'live' }, // no region -> server region
    ],
    'asia-south1'
  );
  assert.deepEqual(groups.map((g) => g.id), ['tensor', 'basic', 'adhoc']);
  assert.deepEqual(groups[0].variants.map((v) => v.region), ['asia-south1', 'europe-west4']);
  assert.equal(groups[2].variants[0].region, 'asia-south1');
});

test('groupExperiences tolerates empty input', () => {
  assert.deepEqual(groupExperiences(undefined, 'asia-south1'), []);
  assert.deepEqual(groupExperiences([null, {}], 'asia-south1'), []);
});

test('isLaunchable: live always, standby/available need canLaunch, busy/switching never', () => {
  assert.equal(isLaunchable(exp('a', 'r', 'live', false)), true);
  assert.equal(isLaunchable(exp('a', 'r', 'standby', true)), true);
  assert.equal(isLaunchable(exp('a', 'r', 'standby', false)), false);
  assert.equal(isLaunchable(exp('a', 'r', 'available', true)), true);
  assert.equal(isLaunchable(exp('a', 'r', 'busy', true)), false);
  assert.equal(isLaunchable(exp('a', 'r', 'switching', true)), false);
  assert.equal(isLaunchable(exp('a', 'r', 'offline', false)), false);
});

test('pickVariant auto: lowest ping wins', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'asia-south1', 'standby'), exp('tensor', 'europe-west4', 'standby')] };
  const picked = pickVariant(group, { pings: { 'asia-south1': 140, 'europe-west4': 30 }, serverRegion: 'asia-south1' });
  assert.equal(picked.variant.region, 'europe-west4');
  assert.equal(picked.reason, 'auto');
  assert.equal(picked.launchable, true);
});

test('pickVariant auto: a running GPU within the allowance beats a closer cold one', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'europe-west4', 'standby'), exp('tensor', 'europe-north1', 'live')] };
  const within = pickVariant(group, { pings: { 'europe-west4': 30, 'europe-north1': 30 + WARM_PING_ALLOWANCE_MS } });
  assert.equal(within.variant.region, 'europe-north1');

  const beyond = pickVariant(group, { pings: { 'europe-west4': 30, 'europe-north1': 31 + WARM_PING_ALLOWANCE_MS } });
  assert.equal(beyond.variant.region, 'europe-west4');
});

test('pickVariant auto: among warm servers, one already running the experience is preferred', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'europe-west4', 'available'), exp('tensor', 'europe-north1', 'live')] };
  const picked = pickVariant(group, { pings: { 'europe-west4': 30, 'europe-north1': 45 } });
  assert.equal(picked.variant.region, 'europe-north1');
});

test('pickVariant auto: skips a busy closest region', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'europe-west4', 'busy'), exp('tensor', 'us-east4', 'standby')] };
  const picked = pickVariant(group, { pings: { 'europe-west4': 30, 'us-east4': 110 } });
  assert.equal(picked.variant.region, 'us-east4');
  assert.equal(picked.launchable, true);
});

test('pickVariant pinned: honoured when the region can run the experience', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'asia-south1', 'standby'), exp('tensor', 'europe-west4', 'live')] };
  const picked = pickVariant(group, { pings: { 'asia-south1': 140, 'europe-west4': 30 }, pinnedRegion: 'asia-south1' });
  assert.equal(picked.variant.region, 'asia-south1');
  assert.equal(picked.reason, 'pinned');
});

test('pickVariant pinned: falls back when the region does not host the experience', () => {
  const group = { id: 'basic', variants: [exp('basic', 'asia-south1', 'standby')] };
  const picked = pickVariant(group, { pings: { 'asia-south1': 140, 'asia-northeast1': 20 }, pinnedRegion: 'asia-northeast1' });
  assert.equal(picked.variant.region, 'asia-south1');
  assert.equal(picked.reason, 'pinned-unavailable');
  assert.equal(picked.launchable, true);
});

test('pickVariant pinned: falls back when the pinned region is busy', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'asia-south1', 'busy'), exp('tensor', 'europe-west4', 'standby')] };
  const picked = pickVariant(group, { pings: { 'asia-south1': 20, 'europe-west4': 130 }, pinnedRegion: 'asia-south1' });
  assert.equal(picked.variant.region, 'europe-west4');
  assert.equal(picked.reason, 'pinned-unavailable');
});

test('pickVariant: nothing launchable anywhere reports the closest region as not launchable', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'asia-south1', 'busy'), exp('tensor', 'europe-west4', 'busy')] };
  const picked = pickVariant(group, { pings: { 'asia-south1': 140, 'europe-west4': 30 } });
  assert.equal(picked.variant.region, 'europe-west4');
  assert.equal(picked.launchable, false);
});

test('pickVariant: before any ping is measured the server region is used', () => {
  const group = { id: 'tensor', variants: [exp('tensor', 'europe-west4', 'standby'), exp('tensor', 'asia-south1', 'standby')] };
  const picked = pickVariant(group, { pings: {}, serverRegion: 'asia-south1' });
  assert.equal(picked.variant.region, 'asia-south1');
});

test('pickVariant: empty group', () => {
  assert.deepEqual(pickVariant({ id: 'x', variants: [] }), { variant: null, reason: 'auto', launchable: false });
});

test('launchStepIndex maps gateway phases to the four dialog steps', () => {
  assert.equal(launchStepIndex('cold_start', 'selecting'), 0);
  assert.equal(launchStepIndex('cold_start', 'checking_vm'), 0);
  assert.equal(launchStepIndex('cold_start', 'creating_vm'), 1);
  assert.equal(launchStepIndex('cold_start', 'starting_vm'), 1);
  assert.equal(launchStepIndex('cold_start', 'booting_vm'), 1);
  assert.equal(launchStepIndex('cold_start', 'launching_game'), 2);
  assert.equal(launchStepIndex('cold_start', 'ready'), 3);
  assert.equal(launchStepIndex('cold_start', 'something_new'), 0);
  assert.equal(launchStepIndex('switching', ''), 2);
});

test('isFirstTimeServer looks at the latest attempt on the current node', () => {
  const job = {
    phase: 'booting_vm',
    currentNodeKey: 'n2',
    attempts: [
      { nodeKey: 'n1', action: 'create', status: 'failed' },
      { nodeKey: 'n2', action: 'create', status: 'booting' },
    ],
  };
  assert.equal(isFirstTimeServer(job), true);
  assert.match(launchMessage('cold_start', job), /5 to 7 minutes/);

  const restart = { phase: 'booting_vm', currentNodeKey: 'n1', attempts: [{ nodeKey: 'n1', action: 'start', status: 'booting' }] };
  assert.equal(isFirstTimeServer(restart), false);
  assert.match(launchMessage('cold_start', restart), /1 to 2 minutes/);
});

test('availabilityHint wording', () => {
  assert.equal(availabilityHint(exp('a', 'r', 'live'), true), 'Ready now');
  assert.equal(availabilityHint(exp('a', 'r', 'standby'), true), 'Starts in about 2 minutes');
  assert.equal(availabilityHint(exp('a', 'r', 'busy'), false), 'All servers are in use');
  assert.equal(availabilityHint(null, false), 'Unavailable');
});

test('rankRegions: closest first, ties to the server region then alphabetically', () => {
  const pings = { 'europe-west4': 153, 'europe-north1': 153, 'asia-south1': 190 };
  assert.deepEqual(rankRegions(['europe-west4', 'asia-south1', 'europe-north1'], pings, 'asia-south1'), [
    'europe-north1',
    'europe-west4',
    'asia-south1',
  ]);
  assert.deepEqual(rankRegions(new Set(['europe-west4', 'europe-north1']), pings, 'europe-west4'), [
    'europe-west4',
    'europe-north1',
  ]);
  // Nothing measured yet: the server region leads.
  assert.equal(rankRegions(['us-east4', 'asia-south1'], {}, 'asia-south1')[0], 'asia-south1');
  assert.deepEqual(rankRegions([], pings, 'asia-south1'), []);
});

test('the Auto label and the card agree when two regions measure the same ping', () => {
  const pings = { 'europe-west4': 153, 'europe-north1': 153 };
  const group = { id: 'tensor', variants: [exp('tensor', 'europe-west4', 'standby'), exp('tensor', 'europe-north1', 'standby')] };
  const card = pickVariant(group, { pings, serverRegion: 'asia-south1' }).variant.region;
  const label = rankRegions(['europe-west4', 'europe-north1'], pings, 'asia-south1')[0];
  assert.equal(card, label);
});

test('formatElapsed', () => {
  assert.equal(formatElapsed(0), '0:00');
  assert.equal(formatElapsed(65_400), '1:05');
  assert.equal(formatElapsed(-5), '0:00');
});

test('measureStunRtt measures host-to-srflx RTT and always closes RTCPeerConnection', async () => {
  let clock = 100;
  let closed = false;
  let receivedConfig = null;

  class FakeRTCPeerConnection {
    constructor(config) {
      receivedConfig = config;
      this.iceGatheringState = 'new';
      this.onicecandidate = null;
      this.onicegatheringstatechange = null;
    }
    createDataChannel() {}
    async createOffer() {
      return { type: 'offer', sdp: 'v=0' };
    }
    async setLocalDescription() {
      clock = 105;
      this.onicecandidate?.({ candidate: { type: 'host', candidate: 'candidate:1 1 udp 1 192.168.1.2 5000 typ host' } });
      clock = 147;
      this.onicecandidate?.({ candidate: { candidate: 'candidate:2 1 udp 1 203.0.113.5 5000 typ srflx' } });
    }
    close() {
      closed = true;
    }
  }

  const rtt = await measureStunRtt('stun:34.1.2.3:3478', {
    RTCPeerConnectionCtor: FakeRTCPeerConnection,
    now: () => clock,
    timeoutMs: 500,
  });

  assert.equal(rtt, 42);
  assert.equal(closed, true);
  assert.deepEqual(receivedConfig, { iceServers: [{ urls: 'stun:34.1.2.3:3478' }] });
});

test('measureStunRtt returns null and closes connection when gathering completes without srflx', async () => {
  let closed = false;

  class BlockedUdpPeerConnection {
    constructor() {
      this.iceGatheringState = 'new';
      this.onicecandidate = null;
    }
    createDataChannel() {}
    async createOffer() {
      return { type: 'offer', sdp: 'v=0' };
    }
    async setLocalDescription() {
      this.onicecandidate?.({ candidate: { type: 'host', candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host' } });
      this.onicecandidate?.({ candidate: null });
    }
    close() {
      closed = true;
    }
  }

  const rtt = await measureStunRtt('stun:34.1.2.3:3478', {
    RTCPeerConnectionCtor: BlockedUdpPeerConnection,
    timeoutMs: 500,
  });

  assert.equal(rtt, null);
  assert.equal(closed, true);
});

test('measureStunRtt returns null when RTCPeerConnection is unavailable or stunUrl is empty', async () => {
  assert.equal(await measureStunRtt('', { RTCPeerConnectionCtor: null }), null);
  assert.equal(await measureStunRtt('stun:34.1.2.3:3478', { RTCPeerConnectionCtor: null }), null);
});

test('probeRegionLatency runs warmup + timed STUN samples and keeps the minimum', async () => {
  const samples = [88, 36, 29];
  const calls = [];
  const ms = await probeRegionLatency({
    stunUrl: 'stun:34.1.2.3:3478',
    isServerRegion: true,
    measureStun: async (url) => {
      calls.push(url);
      return samples.shift();
    },
    pingSameOrigin: async () => 999,
  });

  assert.equal(ms, 29);
  assert.equal(calls.length, 3);
});

test('probeRegionLatency falls back to /api/ping only for serverRegion when STUN fails', async () => {
  let fallbackCalled = 0;
  const serverMs = await probeRegionLatency({
    stunUrl: 'stun:34.1.2.3:3478',
    isServerRegion: true,
    measureStun: async () => null,
    pingSameOrigin: async () => {
      fallbackCalled += 1;
      return 51;
    },
  });
  assert.equal(serverMs, 51);
  assert.equal(fallbackCalled, 1);

  const remoteMs = await probeRegionLatency({
    stunUrl: '',
    isServerRegion: false,
    measureStun: async () => null,
    pingSameOrigin: async () => {
      fallbackCalled += 1;
      return 51;
    },
  });
  assert.equal(remoteMs, null);
  assert.equal(fallbackCalled, 1);
});

test('RESOLUTION_OPTIONS and formatResolutionLabel cover expected presets', () => {
  assert.deepEqual(
    RESOLUTION_OPTIONS.map((o) => o.id),
    ['', '960x540', '1280x720', '1600x900', '1920x1080', '2560x1440']
  );
  assert.equal(formatResolutionLabel(''), 'Auto');
  assert.equal(formatResolutionLabel('1280x720'), '720p (1280×720)');
  assert.equal(formatResolutionLabel('1920X1080'), '1080p (1920×1080)');
  assert.equal(formatResolutionLabel('3840x2160'), '3840×2160');
});
