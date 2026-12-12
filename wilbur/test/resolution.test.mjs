import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALLOWED_RESOLUTIONS,
  DEFAULT_RESOLUTION,
  RESOLUTION_PRESETS,
  doesNodeMatchResolution,
  extractResolutionFromStatus,
  normalizeRequestedResolution,
} from '../resolution.mjs';

test('normalizeRequestedResolution falls back to experience default when empty or auto', () => {
  assert.deepEqual(normalizeRequestedResolution('', '1920x1080'), {
    ok: true,
    resolution: '1920x1080',
    isOverride: false,
  });
  assert.deepEqual(normalizeRequestedResolution(undefined, '2560x1440'), {
    ok: true,
    resolution: '2560x1440',
    isOverride: false,
  });
  assert.deepEqual(normalizeRequestedResolution('auto', '1280x720'), {
    ok: true,
    resolution: '1280x720',
    isOverride: false,
  });
  assert.deepEqual(normalizeRequestedResolution('', 'invalid'), {
    ok: true,
    resolution: DEFAULT_RESOLUTION,
    isOverride: false,
  });
});

test('normalizeRequestedResolution accepts all allowlisted presets (case-insensitive)', () => {
  for (const preset of RESOLUTION_PRESETS) {
    const res = normalizeRequestedResolution(preset.toUpperCase(), '1920x1080');
    assert.equal(res.ok, true);
    assert.equal(res.resolution, preset);
    assert.equal(res.isOverride, preset !== '1920x1080');
    assert.equal(ALLOWED_RESOLUTIONS.has(preset), true);
  }
});

test('normalizeRequestedResolution rejects unsupported or abusive resolutions', () => {
  for (const bad of ['99999x99999', '3840x2160', '1920x1080; calc', '720p', '0x0']) {
    const res = normalizeRequestedResolution(bad, '1920x1080');
    assert.equal(res.ok, false);
    assert.match(res.error, /Unsupported resolution/i);
  }
});

test('extractResolutionFromStatus prefers structured activeResolution and falls back to statusMessage', () => {
  assert.equal(
    extractResolutionFromStatus({ activeResolution: '1280x720', statusMessage: 'Running Game.exe (1920x1080, AV1)' }),
    '1280x720'
  );
  assert.equal(
    extractResolutionFromStatus({ statusMessage: 'Running Game.exe (1600x900, H264)' }),
    '1600x900'
  );
  assert.equal(extractResolutionFromStatus({ statusMessage: 'Ready' }), '');
  assert.equal(extractResolutionFromStatus(null), '');
});

test('doesNodeMatchResolution checks exact match when target is specified', () => {
  assert.equal(doesNodeMatchResolution('1280x720', '1280x720'), true);
  assert.equal(doesNodeMatchResolution('1920x1080', '1280x720'), false);
  assert.equal(doesNodeMatchResolution('', '1280x720'), false);
  assert.equal(doesNodeMatchResolution('', ''), true);
  assert.equal(doesNodeMatchResolution('1280x720', ''), true);
});
