// Allowed launch resolution presets and helpers shared by the Wilbur gateway and unit tests.

export const DEFAULT_RESOLUTION = '1920x1080';

export const RESOLUTION_PRESETS = Object.freeze([
  '960x540',
  '1280x720',
  '1600x900',
  '1920x1080',
  '2560x1440',
]);

export const ALLOWED_RESOLUTIONS = new Set(RESOLUTION_PRESETS);

const RESOLUTION_REGEX = /^\d{3,4}x\d{3,4}$/;
const STATUS_RESOLUTION_REGEX = /\((\d{3,4}x\d{3,4})\s*,/i;

export function normalizeFallbackResolution(fallback = DEFAULT_RESOLUTION) {
  const clean = String(fallback || '').trim().toLowerCase();
  return RESOLUTION_REGEX.test(clean) ? clean : DEFAULT_RESOLUTION;
}

// Validate a client-supplied launch resolution against the allowlist.
// Empty/omitted values fall back to the experience's configured default resolution.
export function normalizeRequestedResolution(raw, fallback = DEFAULT_RESOLUTION) {
  const defaultRes = normalizeFallbackResolution(fallback);
  if (raw === undefined || raw === null) {
    return { ok: true, resolution: defaultRes, isOverride: false };
  }
  const clean = String(raw).trim().toLowerCase();
  if (!clean || clean === 'auto' || clean === 'default') {
    return { ok: true, resolution: defaultRes, isOverride: false };
  }
  if (ALLOWED_RESOLUTIONS.has(clean)) {
    return { ok: true, resolution: clean, isOverride: clean !== defaultRes };
  }
  return {
    ok: false,
    resolution: defaultRes,
    isOverride: false,
    error: `Unsupported resolution '${raw}'. Allowed values: ${RESOLUTION_PRESETS.join(', ')}.`,
  };
}

// Extract the active resolution reported by a GPU VM's /status endpoint.
// Prefers the structured `activeResolution` field and falls back to parsing `statusMessage`
// (e.g. "Running Foo.exe (1280x720, AV1)") for compatibility with older bridge scripts.
export function extractResolutionFromStatus(data) {
  if (!data || typeof data !== 'object') return '';
  const direct = String(data.activeResolution || '').trim().toLowerCase();
  if (RESOLUTION_REGEX.test(direct)) return direct;
  const msg = String(data.statusMessage || '');
  const match = msg.match(STATUS_RESOLUTION_REGEX);
  return match ? match[1].toLowerCase() : '';
}

// True when a node's running resolution matches the target resolution.
// If targetResolution is empty, any resolution matches. If activeResolution is unknown
// (e.g. an older bridge before first launch status), we require an explicit match only
// when targetResolution differs from the node's default or is explicitly requested.
export function doesNodeMatchResolution(activeResolution, targetResolution) {
  const target = String(targetResolution || '').trim().toLowerCase();
  if (!target) return true;
  const active = String(activeResolution || '').trim().toLowerCase();
  if (!active) return false;
  return active === target;
}
