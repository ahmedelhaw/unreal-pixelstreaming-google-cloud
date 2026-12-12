// Pure helpers for the portal library page. No DOM access, so they can be unit-tested with Node
// (see wilbur/test/library-model.test.mjs) and imported by app.js in the browser.

// A GPU that is already running is preferred over a closer one that has to be started,
// as long as it adds no more than this much latency.
export const WARM_PING_ALLOWANCE_MS = 50;

export const RESOLUTION_OPTIONS = Object.freeze([
  { id: '', label: 'Auto', shortLabel: 'Auto', hint: 'Experience default', tag: 'Default' },
  { id: '960x540', label: '540p', shortLabel: '540p', hint: 'Very low bandwidth', dims: '960×540' },
  { id: '1280x720', label: '720p HD', shortLabel: '720p', hint: 'Low bandwidth', dims: '1280×720' },
  { id: '1600x900', label: '900p HD+', shortLabel: '900p', hint: 'Balanced', dims: '1600×900' },
  { id: '1920x1080', label: '1080p Full HD', shortLabel: '1080p', hint: 'Standard', dims: '1920×1080' },
  { id: '2560x1440', label: '1440p QHD', shortLabel: '1440p', hint: 'High bandwidth', dims: '2560×1440' },
]);

export function formatResolutionLabel(resolution) {
  const clean = String(resolution || '').trim().toLowerCase();
  const found = RESOLUTION_OPTIONS.find((opt) => opt.id === clean);
  if (found) return found.dims ? `${found.shortLabel} (${found.dims})` : found.label;
  return clean ? clean.replace('x', '×') : 'Auto';
}

const UNKNOWN_PING_MS = 99999;
const LAUNCHABLE_STATUSES = new Set(['live', 'available', 'standby']);
const WARM_STATUSES = new Set(['live', 'available']);

export function pingOf(pings, region) {
  const ms = pings ? pings[region] : undefined;
  return typeof ms === 'number' && Number.isFinite(ms) ? ms : UNKNOWN_PING_MS;
}

// Regions ordered closest first. Ties go to the gateway's own region, then alphabetically, so
// every place that ranks regions (cards, the "Auto" label, the menu) agrees.
export function rankRegions(regionIds, pings, serverRegion = '') {
  return [...regionIds].sort(
    (a, b) =>
      pingOf(pings, a) - pingOf(pings, b) ||
      Number(b === serverRegion) - Number(a === serverRegion) ||
      String(a).localeCompare(String(b))
  );
}

// Can this visitor start this experience in this region right now?
export function isLaunchable(variant) {
  if (!variant) return false;
  if (variant.status === 'live') return true;
  return LAUNCHABLE_STATUSES.has(variant.status) && Boolean(variant.canLaunch);
}

// The gateway returns one card per (experience, region). The library shows one card per
// experience, so merge the regional copies into groups, keeping the gateway's catalog order.
export function groupExperiences(experiences, serverRegion) {
  const groups = new Map();
  for (const exp of experiences || []) {
    if (!exp || !exp.id) continue;
    const region = exp.region || serverRegion;
    if (!groups.has(exp.id)) groups.set(exp.id, { id: exp.id, variants: [] });
    groups.get(exp.id).variants.push({ ...exp, region });
  }
  return [...groups.values()];
}

// Choose which regional copy of an experience the Play button should use.
//   reason 'pinned'             - the visitor picked this region and it can run the experience
//   reason 'pinned-unavailable' - the visitor picked a region that cannot run it right now
//   reason 'auto'               - chosen automatically
export function pickVariant(group, { pings = {}, pinnedRegion = '', serverRegion = '' } = {}) {
  const variants = group?.variants || [];
  if (variants.length === 0) return { variant: null, reason: 'auto', launchable: false };

  const ms = (v) => pingOf(pings, v.region);
  const byPing = (a, b) =>
    ms(a) - ms(b) ||
    Number(b.region === serverRegion) - Number(a.region === serverRegion) ||
    String(a.region).localeCompare(String(b.region));

  const launchable = variants.filter(isLaunchable).sort(byPing);
  const pinned = pinnedRegion ? variants.find((v) => v.region === pinnedRegion) : null;

  if (pinned && isLaunchable(pinned)) {
    return { variant: pinned, reason: 'pinned', launchable: true };
  }

  if (launchable.length === 0) {
    // Nothing can start anywhere: show the pinned region's state, otherwise the closest one.
    const fallback = pinned || [...variants].sort(byPing)[0];
    return { variant: fallback, reason: pinned ? 'pinned' : 'auto', launchable: false };
  }

  const nearest = launchable[0];
  const warm = launchable.filter(
    (v) => WARM_STATUSES.has(v.status) && ms(v) <= ms(nearest) + WARM_PING_ALLOWANCE_MS
  );
  const chosen = warm.find((v) => v.status === 'live') || warm[0] || nearest;
  return { variant: chosen, reason: pinnedRegion ? 'pinned-unavailable' : 'auto', launchable: true };
}

// The four steps shown in the launch dialog.
export const LAUNCH_STEPS = ['Finding a server', 'Starting the server', 'Loading the experience', 'Connecting'];

const PHASE_TO_STEP = {
  selecting: 0,
  checking_vm: 0,
  creating_vm: 1,
  starting_vm: 1,
  booting_vm: 1,
  launching_game: 2,
  ready: 3,
};

// kind 'cold_start' follows the gateway job phase; kind 'switching' means a running GPU is
// loading a different build, so the server steps are already done.
export function launchStepIndex(kind, phase) {
  if (kind === 'switching') return 2;
  const idx = PHASE_TO_STEP[phase];
  return typeof idx === 'number' ? idx : 0;
}

// True when the job is creating a brand-new VM in its current zone (much slower than a restart).
export function isFirstTimeServer(job) {
  const attempts = Array.isArray(job?.attempts) ? job.attempts : [];
  for (let i = attempts.length - 1; i >= 0; i--) {
    const a = attempts[i];
    if (job.currentNodeKey && a.nodeKey !== job.currentNodeKey) continue;
    return a.action === 'create' && a.status !== 'failed';
  }
  return false;
}

export function launchMessage(kind, job) {
  if (kind === 'switching') return 'Loading the experience onto a running server.';
  switch (job?.phase) {
    case 'creating_vm':
      return 'Setting up a new server. The first start in a location takes about 5 to 7 minutes.';
    case 'starting_vm':
    case 'booting_vm':
      return isFirstTimeServer(job)
        ? 'Setting up a new server. The first start in a location takes about 5 to 7 minutes.'
        : 'Starting the server. This usually takes 1 to 2 minutes.';
    case 'launching_game':
      return 'The server is on. Loading the experience.';
    case 'ready':
      return 'Connecting you now.';
    default:
      return 'Finding the closest available server.';
  }
}

// Short line under the Play button.
export function availabilityHint(variant, launchable) {
  if (!variant) return 'Unavailable';
  if (launchable) {
    if (variant.status === 'live') return 'Ready now';
    if (variant.status === 'available') return 'Server running, loads shortly';
    return 'Starts in about 2 minutes';
  }
  if (variant.status === 'busy') return 'All servers are in use';
  if (variant.status === 'switching') return 'Starting for another visitor';
  return 'Unavailable right now';
}

export function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

function candidateTypeOf(candidate) {
  if (!candidate) return '';
  if (typeof candidate.type === 'string' && candidate.type) return candidate.type.toLowerCase();
  const match = String(candidate.candidate || '').match(/\btyp\s+([a-z0-9]+)\b/i);
  return match ? match[1].toLowerCase() : '';
}

// Measure UDP round-trip latency to a Coturn server via an unauthenticated WebRTC STUN Binding
// request on :3478/udp. Requires zero extra firewall rules and produces zero HTTP console errors.
export async function measureStunRtt(
  stunUrl,
  {
    RTCPeerConnectionCtor = typeof RTCPeerConnection === 'function' ? RTCPeerConnection : null,
    now = () => performance.now(),
    timeoutMs = 2500,
  } = {}
) {
  if (!stunUrl || typeof RTCPeerConnectionCtor !== 'function') return null;

  let pc = null;
  let timeoutId = null;
  try {
    pc = new RTCPeerConnectionCtor({ iceServers: [{ urls: stunUrl }] });
    return await new Promise((resolve) => {
      let settled = false;
      let startedAt = now();
      let hostSeen = false;

      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        resolve(value);
      };

      timeoutId = setTimeout(() => finish(null), timeoutMs);

      pc.onicecandidate = (event) => {
        if (!event?.candidate) {
          finish(null);
          return;
        }
        const kind = candidateTypeOf(event.candidate);
        if (kind === 'host' && !hostSeen) {
          hostSeen = true;
          startedAt = now();
        } else if (kind === 'srflx') {
          finish(Math.max(1, Math.round(now() - startedAt)));
        }
      };

      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') finish(null);
      };

      Promise.resolve()
        .then(() => {
          pc.createDataChannel('ping');
          return pc.createOffer();
        })
        .then((offer) => {
          startedAt = now();
          return pc.setLocalDescription(offer);
        })
        .catch(() => finish(null));
    });
  } catch {
    return null;
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    if (pc) {
      try {
        pc.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

// Measure a region's latency using its Coturn STUN endpoint (1 warmup + 2 timed probes, keeping
// the minimum). Falls back to same-origin /api/ping only for the gateway's own region if UDP
// STUN is blocked or unavailable. Never hits external GCS URLs that log HTTP 400 errors.
export async function probeRegionLatency({
  stunUrl = '',
  isServerRegion = false,
  measureStun = measureStunRtt,
  pingSameOrigin = null,
  timedSamples = 2,
} = {}) {
  if (stunUrl) {
    const warm = await measureStun(stunUrl);
    if (typeof warm === 'number' && Number.isFinite(warm)) {
      let bestMs = null;
      for (let i = 0; i < timedSamples; i++) {
        const ms = await measureStun(stunUrl);
        if (typeof ms === 'number' && Number.isFinite(ms)) {
          if (bestMs === null || ms < bestMs) bestMs = ms;
        }
      }
      return bestMs !== null ? bestMs : warm;
    }
  }

  if (isServerRegion && typeof pingSameOrigin === 'function') {
    return await pingSameOrigin();
  }

  return null;
}
