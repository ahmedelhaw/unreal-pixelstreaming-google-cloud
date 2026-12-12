import {
  LAUNCH_STEPS,
  RESOLUTION_OPTIONS,
  availabilityHint,
  formatElapsed,
  formatResolutionLabel,
  groupExperiences,
  launchMessage,
  launchStepIndex,
  pickVariant,
  pingOf,
  probeRegionLatency,
  rankRegions,
} from './library-model.js';

const REGIONS = [
  { id: 'us-west4', area: 'US West', name: 'Las Vegas', gcpRegion: 'us-west4' },
  { id: 'us-east4', area: 'US East', name: 'Virginia', gcpRegion: 'us-east4' },
  { id: 'europe-west4', area: 'EU West', name: 'Netherlands', gcpRegion: 'europe-west4' },
  { id: 'europe-north1', area: 'EU North', name: 'Finland', gcpRegion: 'europe-north1' },
  { id: 'asia-south1', area: 'APAC', name: 'Mumbai', gcpRegion: 'asia-south1' },
  { id: 'asia-northeast1', area: 'APAC', name: 'Tokyo', gcpRegion: 'asia-northeast1' },
];

const REGION_STORAGE_KEY = 'ps_server_region';
const RESOLUTION_STORAGE_KEY = 'ps_launch_resolution';
// Search and filter chips only earn their space once the library is this large.
const SEARCH_MIN_EXPERIENCES = 7;

function loadPinnedRegion() {
  try {
    const saved = localStorage.getItem(REGION_STORAGE_KEY) || '';
    return REGIONS.some((r) => r.id === saved) ? saved : '';
  } catch {
    return '';
  }
}

function loadSelectedResolution() {
  try {
    const saved = (localStorage.getItem(RESOLUTION_STORAGE_KEY) || '').trim().toLowerCase();
    return RESOLUTION_OPTIONS.some((opt) => opt.id === saved) ? saved : '';
  } catch {
    return '';
  }
}

const state = {
  loaded: false, // true once the first status response has arrived
  experiences: [],
  pools: [],
  nodes: [],
  summary: null,
  serverRegion: 'asia-south1',
  onDemandMode: false,
  isAdmin: false,
  pinnedRegion: loadPinnedRegion(), // '' = automatic (closest available server)
  selectedResolution: loadSelectedResolution(), // '' = experience default resolution
  regionStunEndpoints: {},
  regionPings: {},
  pingInProgress: false,
  initialPingDone: false,
  filter: 'all',
  search: '',
  hoveringMouse: true,
  activePlayerExperience: null,
  activeSession: null, // { reservationId, streamerId, node }
  negotiatedCodec: '',
  lastAvgQp: 0,
  // The one launch this visitor has in flight, or null. While it is set, every Play button and
  // the server menu are locked.
  //   kind: 'requesting' | 'cold_start' | 'switching' | 'failed'
  //   { kind, gameId, title, region, experience, startedAt, reservationId, jobId, job,
  //     nodeKey, expectedStreamerId, poolLabel, missedPolls, error, failedStep }
  launch: null,
  // Launches the visitor cancelled here; never re-attach to them from a late server response.
  dismissedLaunchIds: new Set(),
  pollTimer: null,
  jobPollTimer: null,
  launchClockTimer: null,
};

const els = {
  portalTitle: document.getElementById('portal-title'),
  feedbackLink: document.getElementById('feedback-link'),
  adminLink: document.getElementById('admin-link'),
  gpuPill: document.getElementById('gpu-pill'),
  gpuPillText: document.getElementById('gpu-pill-text'),
  lobbyPill: document.getElementById('lobby-pill'),
  lobbyPillText: document.getElementById('lobby-pill-text'),
  lobbyPanel: document.getElementById('lobby-panel'),
  lobbySummary: document.getElementById('lobby-summary'),
  lobbyEditNameBtn: document.getElementById('lobby-edit-name-btn'),
  lobbyNameForm: document.getElementById('lobby-name-form'),
  lobbyNameInput: document.getElementById('lobby-name-input'),
  lobbyPlayingCount: document.getElementById('lobby-playing-count'),
  lobbyPlayingList: document.getElementById('lobby-playing-list'),
  lobbyBrowsingCount: document.getElementById('lobby-browsing-count'),
  lobbyBrowsingList: document.getElementById('lobby-browsing-list'),
  refreshBtn: document.getElementById('refresh-btn'),
  userAvatar: document.getElementById('user-avatar'),
  userEmail: document.getElementById('user-email'),
  regionControl: document.getElementById('region-control'),
  regionBtn: document.getElementById('region-btn'),
  regionBtnValue: document.getElementById('region-btn-value'),
  regionMenu: document.getElementById('region-menu'),
  resolutionControl: document.getElementById('resolution-control'),
  resolutionBtn: document.getElementById('resolution-btn'),
  resolutionBtnValue: document.getElementById('resolution-btn-value'),
  resolutionMenu: document.getElementById('resolution-menu'),
  searchWrap: document.getElementById('search-wrap'),
  searchInput: document.getElementById('search-input'),
  filterBar: document.getElementById('filter-bar'),
  experiencesGrid: document.getElementById('experiences-grid'),
  emptyState: document.getElementById('empty-state'),
  emptyTitle: document.getElementById('empty-title'),
  emptyReason: document.getElementById('empty-reason'),
  launchDialog: document.getElementById('launch-dialog'),
  launchTitle: document.getElementById('launch-title'),
  launchServer: document.getElementById('launch-server'),
  launchSteps: document.getElementById('launch-steps'),
  launchMessage: document.getElementById('launch-message'),
  launchNote: document.getElementById('launch-note'),
  launchDetails: document.getElementById('launch-details'),
  launchDetailsBody: document.getElementById('launch-details-body'),
  launchElapsed: document.getElementById('launch-elapsed'),
  launchRetryBtn: document.getElementById('launch-retry-btn'),
  launchCancelBtn: document.getElementById('launch-cancel-btn'),
  playerOverlay: document.getElementById('player-overlay'),
  playerHud: document.getElementById('player-hud'),
  playerFrame: document.getElementById('player-frame'),
  backBtn: document.getElementById('back-btn'),
  hudSignal: document.getElementById('hud-signal'),
  hudSignalFill: document.getElementById('hud-signal-fill'),
  hudExperienceTitle: document.getElementById('hud-experience-title'),
  hudExperienceSpecs: document.getElementById('hud-experience-specs'),
  hudMouseBtn: document.getElementById('hud-mouse-btn'),
  hudSettingsBtn: document.getElementById('hud-settings-btn'),
  hudStatsBtn: document.getElementById('hud-stats-btn'),
  hudReloadBtn: document.getElementById('hud-reload-btn'),
  hudFullscreenBtn: document.getElementById('hud-fullscreen-btn'),
  hudDirectLink: document.getElementById('hud-direct-link'),
  hudToggleBtn: document.getElementById('hud-toggle-btn'),
  hudRestoreBtn: document.getElementById('hud-restore-btn'),
  toast: document.getElementById('toast'),
};

let toastTimer = null;
function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 4200);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function resolveBrowserPreferredCodec(requestedCodec) {
  const req = String(requestedCodec || '').trim().toUpperCase();
  if (!req || req === 'AUTO') return '';
  try {
    const caps = typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function'
      ? RTCRtpReceiver.getCapabilities('video')
      : null;
    const supported = Array.isArray(caps?.codecs)
      ? caps.codecs.map((c) => String(c.mimeType || '').toLowerCase())
      : [];
    if (supported.length > 0) {
      if (supported.includes(`video/${req.toLowerCase()}`)) return req;
      if (supported.includes('video/h264')) return 'H264';
      return '';
    }
  } catch {
    // Fall back to requested codec if capability probe is unavailable
  }
  return req;
}

function buildPlayerUrl(experience, explicitStreamerId = '') {
  const params = new URLSearchParams({
    AutoConnect: 'true',
    AutoPlayVideo: 'true',
    MatchViewportRes: 'false',
    UseMic: 'true',
    HoveringMouse: state.hoveringMouse ? 'true' : 'false',
    SuppressBrowserKeys: 'true',
    StartVideoMuted: 'false',
    UseModalForTextInput: 'false',
    WaitForStreamer: 'true',
    MaxReconnectAttempts: '10',
  });
  const preferredCodec = resolveBrowserPreferredCodec(experience.codec);
  if (preferredCodec) {
    params.set('PreferredCodec', preferredCodec);
  }
  const sid = explicitStreamerId || experience.streamerId || '';
  if (sid && !/^UnknownStreamer\d*$/i.test(sid)) {
    params.set('StreamerId', sid);
  }
  return `/player.html?${params.toString()}`;
}

function releaseReservation(reservationId, useBeacon = false) {
  if (!reservationId) return;
  const url = `/api/sessions/${encodeURIComponent(reservationId)}/release`;
  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon(url);
    return;
  }
  fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
}

let embeddedObserver = null;

function getEmbeddedFrame() {
  try {
    const win = els.playerFrame.contentWindow;
    const doc = els.playerFrame.contentDocument;
    if (!win || !doc) return null;
    return { win, doc, stream: win.pixelStreaming || null };
  } catch {
    return null;
  }
}

function syncEmbeddedPanelButtons() {
  const frame = getEmbeddedFrame();
  if (!frame) {
    els.hudSettingsBtn.classList.remove('hud-btn--active');
    els.hudStatsBtn.classList.remove('hud-btn--active');
    return;
  }
  const settingsOpen = frame.doc.getElementById('settings-panel')?.classList.contains('panel-wrap-visible') || false;
  const statsOpen = frame.doc.getElementById('stats-panel')?.classList.contains('panel-wrap-visible') || false;
  els.hudSettingsBtn.classList.toggle('hud-btn--active', settingsOpen);
  els.hudStatsBtn.classList.toggle('hud-btn--active', statsOpen);
}

function setEmbeddedHudHiddenClass(hidden) {
  const frame = getEmbeddedFrame();
  if (frame?.doc?.body) {
    frame.doc.body.classList.toggle('portal-hud-hidden', hidden);
  }
}

function extractNegotiatedVideoCodec(aggregatedStats) {
  if (!aggregatedStats) return '';
  const codecId = aggregatedStats.inboundVideoStats?.codecId;
  if (!codecId || !aggregatedStats.codecs) return '';
  const entry =
    typeof aggregatedStats.codecs.get === 'function'
      ? aggregatedStats.codecs.get(codecId)
      : aggregatedStats.codecs[codecId];
  const mime = String(entry?.mimeType || '').trim();
  if (!mime) return '';
  return mime.replace(/^video\//i, '').toUpperCase();
}

function updateHudExperienceSpecs() {
  const experience = state.activePlayerExperience;
  if (!experience || !els.hudExperienceSpecs) return;
  const nodeLabel = state.activeSession?.node?.poolLabel || state.activeSession?.node?.gpuName || '';
  const configured = String(experience.codec || '').trim().toUpperCase();
  const activeCodec = state.negotiatedCodec || configured;
  const codecLabel =
    state.negotiatedCodec && configured && state.negotiatedCodec !== configured
      ? `${state.negotiatedCodec} (auto-fallback)`
      : activeCodec;
  const activeResolution =
    state.activeSession?.resolution ||
    state.activeSession?.node?.activeResolution ||
    experience.resolution;
  const specsParts = [activeResolution, codecLabel];
  if (nodeLabel) specsParts.push(nodeLabel);
  els.hudExperienceSpecs.textContent = specsParts.filter(Boolean).join(' · ');
}

function updateSignalStrength(qp, codecOverride = '') {
  if (!els.hudSignal || !els.hudSignalFill) return;
  els.hudSignal.className = 'hud-signal';

  if (typeof qp !== 'number' || qp <= 0) {
    state.lastAvgQp = 0;
    els.hudSignal.classList.add('hud-signal--muted');
    els.hudSignalFill.style.width = '14%';
    els.hudSignal.title = 'Signal: Connecting...';
    return;
  }

  state.lastAvgQp = qp;
  const codec = String(
    codecOverride || state.negotiatedCodec || state.activePlayerExperience?.codec || 'H264'
  ).toUpperCase();
  // H.264 NVENC QP spans 0–51; AV1 / VP8 / VP9 QP spans 0–255.
  const isWideQp = codec === 'AV1' || codec === 'VP8' || codec === 'VP9' || qp > 51;
  const goodMax = isWideQp ? 125 : 26;
  const fairMax = isWideQp ? 175 : 35;
  const qpCeiling = isWideQp ? 255 : 51;
  const rounded = Math.round(qp);
  const codecTag = codec ? `${codec} · ` : '';

  if (qp > fairMax) {
    const span = Math.max(1, qpCeiling - fairMax);
    const pct = Math.max(16, Math.min(35, Math.round(35 - ((qp - fairMax) / span) * 19)));
    els.hudSignal.classList.add('hud-signal--danger');
    els.hudSignalFill.style.width = `${pct}%`;
    els.hudSignal.title = `Signal: Poor encoding quality (${codecTag}QP ${rounded})`;
  } else if (qp > goodMax) {
    const span = Math.max(1, fairMax - goodMax);
    const pct = Math.max(45, Math.min(70, Math.round(70 - ((qp - goodMax) / span) * 25)));
    els.hudSignal.classList.add('hud-signal--warn');
    els.hudSignalFill.style.width = `${pct}%`;
    els.hudSignal.title = `Signal: Fair encoding quality (${codecTag}QP ${rounded})`;
  } else {
    const span = Math.max(1, goodMax - 1);
    const pct = Math.max(78, Math.min(100, Math.round(100 - ((qp - 1) / span) * 22)));
    els.hudSignal.classList.add('hud-signal--good');
    els.hudSignalFill.style.width = `${pct}%`;
    els.hudSignal.title = `Signal: Clear encoding quality (${codecTag}QP ${rounded})`;
  }
}

function consolidateEmbeddedOverlay(attempt = 0) {
  if (!state.activePlayerExperience) return;
  const frame = getEmbeddedFrame();
  if (!frame) return;

  const { doc, stream } = frame;

  // Inject consolidated CSS immediately so Epic's floating corner buttons never flash
  if (!doc.getElementById('portal-consolidated-overlay')) {
    const style = doc.createElement('style');
    style.id = 'portal-consolidated-overlay';
    style.textContent = `
      #controls,
      #connection {
        display: none !important;
      }
      .panel-wrap {
        top: 68px !important;
        bottom: 16px !important;
        right: 16px !important;
        height: auto !important;
        max-height: calc(100vh - 84px) !important;
        border-radius: 12px !important;
        overflow-x: hidden !important;
        overflow-y: auto !important;
        overscroll-behavior: contain !important;
        scrollbar-width: thin !important;
        scrollbar-color: rgba(154, 160, 166, 0.5) transparent !important;
        background: rgba(40, 42, 45, 0.96) !important;
        backdrop-filter: none !important;
        border: 1px solid #3c4043 !important;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5) !important;
        transition: transform 0.25s ease, top 0.2s ease !important;
      }
      .panel-wrap .panel {
        overflow-y: visible !important;
        padding-bottom: 1.5rem !important;
      }
      .panel-wrap::-webkit-scrollbar {
        width: 7px;
      }
      .panel-wrap::-webkit-scrollbar-track {
        background: transparent;
      }
      .panel-wrap::-webkit-scrollbar-thumb {
        background: rgba(154, 160, 166, 0.45);
        border-radius: 999px;
      }
      .panel-wrap::-webkit-scrollbar-thumb:hover {
        background: rgba(154, 160, 166, 0.75);
      }
      .panel-wrap:not(.panel-wrap-visible) {
        transform: translateX(calc(100% + 24px)) !important;
        pointer-events: none !important;
      }
      body.portal-hud-hidden .panel-wrap {
        top: 16px !important;
        max-height: calc(100vh - 32px) !important;
      }
    `;
    (doc.head || doc.documentElement).appendChild(style);
  }

  const settingsPanel = doc.getElementById('settings-panel');
  const statsPanel = doc.getElementById('stats-panel');

  if (!settingsPanel || !statsPanel || !stream) {
    if (attempt < 40) {
      setTimeout(() => consolidateEmbeddedOverlay(attempt + 1), 100);
    }
    return;
  }

  setEmbeddedHudHiddenClass(els.playerHud.classList.contains('hud-hidden'));

  if (embeddedObserver) {
    embeddedObserver.disconnect();
  }
  embeddedObserver = new MutationObserver(syncEmbeddedPanelButtons);
  embeddedObserver.observe(settingsPanel, { attributes: true, attributeFilter: ['class'] });
  embeddedObserver.observe(statsPanel, { attributes: true, attributeFilter: ['class'] });
  syncEmbeddedPanelButtons();

  // Keep HUD Mouse button and horizontal signal bar synced with live stream events
  try {
    stream.addEventListener('settingsChanged', (event) => {
      if (event?.data?.id === 'HoveringMouse') {
        state.hoveringMouse = Boolean(event.data.value);
        els.hudMouseBtn.textContent = state.hoveringMouse ? 'Mouse: Hover' : 'Mouse: Locked';
      }
    });
    stream.addEventListener('videoEncoderAvgQP', (event) => {
      if (typeof event?.data?.avgQP === 'number') {
        updateSignalStrength(event.data.avgQP);
      }
    });
    stream.addEventListener('statsReceived', (event) => {
      const liveCodec = extractNegotiatedVideoCodec(event?.data?.aggregatedStats);
      if (liveCodec && liveCodec !== state.negotiatedCodec) {
        state.negotiatedCodec = liveCodec;
        updateHudExperienceSpecs();
        if (state.lastAvgQp > 0) {
          updateSignalStrength(state.lastAvgQp, liveCodec);
        }
      }
    });
    stream.addEventListener('webRtcDisconnected', () => {
      state.negotiatedCodec = '';
      updateSignalStrength(0);
    });
  } catch {
    // Ignore if embedded frontend version differs
  }

  // Allow Esc inside the focused stream iframe to restore a hidden HUD
  if (!frame.win.__portalEscBound) {
    frame.win.__portalEscBound = true;
    frame.win.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.activePlayerExperience && !document.fullscreenElement && els.playerHud.classList.contains('hud-hidden')) {
        els.playerHud.classList.remove('hud-hidden');
        els.hudRestoreBtn.classList.add('hidden');
        setEmbeddedHudHiddenClass(false);
      }
    });
  }

  els.playerFrame.focus();
}

function openPlayer(experience, session = null) {
  const streamerId = session?.streamerId || experience?.streamerId || '';
  if (!experience || !streamerId) {
    showToast('This experience is not currently live yet.');
    return;
  }
  const url = buildPlayerUrl(experience, streamerId);
  state.activePlayerExperience = experience;
  state.activeSession = session || {
    reservationId: null,
    streamerId,
    node: experience.liveNode || null,
  };
  // The launch (if any) is over: stop tracking it, close the launch dialog and unlock the page.
  stopJobPolling();
  state.launch = null;
  closeLaunchDialog();
  restartPollingInterval();

  state.negotiatedCodec = '';
  state.lastAvgQp = 0;
  els.hudExperienceTitle.textContent = experience.title;
  updateHudExperienceSpecs();
  els.hudMouseBtn.textContent = state.hoveringMouse ? 'Mouse: Hover' : 'Mouse: Locked';
  els.hudSettingsBtn.classList.remove('hud-btn--active');
  els.hudStatsBtn.classList.remove('hud-btn--active');
  updateSignalStrength(0);
  els.hudDirectLink.href = url;
  els.playerFrame.src = url;
  els.playerOverlay.classList.remove('hidden');
  els.playerOverlay.setAttribute('aria-hidden', 'false');
  els.playerHud.classList.remove('hud-hidden');
  els.hudRestoreBtn.classList.add('hidden');
  document.body.style.overflow = 'hidden';
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

function closePlayer() {
  if (embeddedObserver) {
    embeddedObserver.disconnect();
    embeddedObserver = null;
  }
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  if (state.activeSession?.reservationId) {
    releaseReservation(state.activeSession.reservationId);
  }
  state.activePlayerExperience = null;
  state.activeSession = null;
  state.negotiatedCodec = '';
  state.lastAvgQp = 0;
  els.hudSettingsBtn.classList.remove('hud-btn--active');
  els.hudStatsBtn.classList.remove('hud-btn--active');
  els.playerFrame.src = 'about:blank';
  els.playerOverlay.classList.add('hidden');
  els.playerOverlay.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
  renderLibrary();
  fetchExperiences();
}

// Only touch the DOM when the markup actually changed, so polling does not restart animations,
// reload thumbnails or steal keyboard focus.
function setHtml(el, html) {
  if (el.__renderedHtml === html) return;
  el.innerHTML = html;
  el.__renderedHtml = html;
}

// ---------------------------------------------------------------------------
// Server location: picked automatically from measured ping, with a manual override
// ---------------------------------------------------------------------------

function getRegionMeta(regionId) {
  return (
    REGIONS.find((r) => r.id === regionId) || {
      id: regionId,
      area: '',
      name: regionId || 'Unknown location',
      gcpRegion: regionId,
    }
  );
}

function getPingClass(ms) {
  if (typeof ms !== 'number') return 'region-ping--muted';
  if (ms <= 90) return 'region-ping--good';
  if (ms <= 170) return 'region-ping--warn';
  return 'region-ping--bad';
}

function regionLabel(regionId) {
  const meta = getRegionMeta(regionId);
  const ms = state.regionPings[regionId];
  return typeof ms === 'number' ? `${meta.name} · ${ms} ms` : meta.name;
}

function getLibraryGroups() {
  return groupExperiences(state.experiences, state.serverRegion);
}

function pickFor(group) {
  return pickVariant(group, {
    pings: state.regionPings,
    pinnedRegion: state.pinnedRegion,
    serverRegion: state.serverRegion,
  });
}

// Regions that host at least one experience.
function getServedRegionIds() {
  const ids = new Set();
  for (const exp of state.experiences) ids.add(exp.region || state.serverRegion);
  return ids;
}

// The closest region that hosts something, used for the "Auto" label. Uses the same ranking as
// the cards so the label and the cards agree when two regions measure the same ping.
function getAutoRegionId() {
  return rankRegions(getServedRegionIds(), state.regionPings, state.serverRegion)[0] || state.serverRegion;
}

// Sent with every launch so the gateway fails over to the next-closest region when the
// chosen one has no capacity.
function getLatencyOrderedRegions(primaryRegion) {
  const others = REGIONS.map((r) => r.id)
    .filter((id) => id !== primaryRegion)
    .sort((a, b) => pingOf(state.regionPings, a) - pingOf(state.regionPings, b));
  return [primaryRegion, ...others];
}

function setPinnedRegion(regionId) {
  state.pinnedRegion = regionId || '';
  try {
    if (state.pinnedRegion) localStorage.setItem(REGION_STORAGE_KEY, state.pinnedRegion);
    else localStorage.removeItem(REGION_STORAGE_KEY);
  } catch {
    // Storage unavailable (private mode): the choice simply lasts for this visit.
  }
}

function isRegionMenuOpen() {
  return !els.regionMenu.classList.contains('hidden');
}

function closeRegionMenu({ focusButton = false } = {}) {
  els.regionMenu.classList.add('hidden');
  els.regionBtn.setAttribute('aria-expanded', 'false');
  if (focusButton) els.regionBtn.focus();
}

function setSelectedResolution(resolutionId) {
  const clean = String(resolutionId || '').trim().toLowerCase();
  state.selectedResolution = RESOLUTION_OPTIONS.some((opt) => opt.id === clean) ? clean : '';
  try {
    if (state.selectedResolution) localStorage.setItem(RESOLUTION_STORAGE_KEY, state.selectedResolution);
    else localStorage.removeItem(RESOLUTION_STORAGE_KEY);
  } catch {
    // Storage unavailable (private mode): the choice simply lasts for this visit.
  }
}

function isResolutionMenuOpen() {
  return Boolean(els.resolutionMenu) && !els.resolutionMenu.classList.contains('hidden');
}

function closeResolutionMenu({ focusButton = false } = {}) {
  if (!els.resolutionMenu || !els.resolutionBtn) return;
  els.resolutionMenu.classList.add('hidden');
  els.resolutionBtn.setAttribute('aria-expanded', 'false');
  if (focusButton) els.resolutionBtn.focus();
}

function openResolutionMenu() {
  if (state.launch || !els.resolutionMenu || !els.resolutionBtn) return;
  if (isRegionMenuOpen()) closeRegionMenu();
  renderResolutionMenu();
  els.resolutionMenu.classList.remove('hidden');
  els.resolutionBtn.setAttribute('aria-expanded', 'true');
  const current =
    els.resolutionMenu.querySelector('[aria-checked="true"]') || els.resolutionMenu.querySelector('button');
  current?.focus();
}

function renderResolutionMenu() {
  if (!els.resolutionMenu) return;
  const [autoOpt, ...presetOpts] = RESOLUTION_OPTIONS;
  const renderOpt = (opt) => {
    const checked = state.selectedResolution === opt.id;
    const tagHtml = opt.tag ? `<span class="region-option-tag">${escapeHtml(opt.tag)}</span>` : '';
    const rightHtml = opt.dims
      ? `<span class="region-ping region-ping--muted">${escapeHtml(opt.dims)}</span>`
      : '';
    return `
      <button type="button" role="menuitemradio" aria-checked="${checked}" class="region-option" data-resolution="${escapeHtml(opt.id)}">
        <span class="region-option-check" aria-hidden="true"></span>
        <span class="region-option-text">
          <span class="region-option-main">${escapeHtml(opt.label)} ${tagHtml}</span>
          <span class="region-option-sub">${escapeHtml(opt.hint)}</span>
        </span>
        ${rightHtml}
      </button>`;
  };
  setHtml(
    els.resolutionMenu,
    `${renderOpt(autoOpt)}<div class="region-menu-sep" role="separator"></div>${presetOpts.map(renderOpt).join('')}`
  );
}

function renderResolutionControl() {
  if (!els.resolutionBtn || !els.resolutionBtnValue) return;
  const locked = Boolean(state.launch);
  els.resolutionBtn.disabled = locked;
  if (locked && isResolutionMenuOpen()) closeResolutionMenu();
  const current = RESOLUTION_OPTIONS.find((opt) => opt.id === state.selectedResolution) || RESOLUTION_OPTIONS[0];
  els.resolutionBtnValue.textContent = current.shortLabel;
  if (isResolutionMenuOpen()) renderResolutionMenu();
}

function openRegionMenu() {
  if (state.launch) return;
  if (isResolutionMenuOpen()) closeResolutionMenu();
  renderRegionMenu();
  els.regionMenu.classList.remove('hidden');
  els.regionBtn.setAttribute('aria-expanded', 'true');
  const current =
    els.regionMenu.querySelector('[aria-checked="true"]') || els.regionMenu.querySelector('button');
  current?.focus();
}

function renderRegionMenu() {
  const served = [...getServedRegionIds()].sort(
    (a, b) =>
      pingOf(state.regionPings, a) - pingOf(state.regionPings, b) ||
      getRegionMeta(a).name.localeCompare(getRegionMeta(b).name)
  );

  const optionsHtml = served
    .map((regionId) => {
      const meta = getRegionMeta(regionId);
      const ms = state.regionPings[regionId];
      const pingLabel = typeof ms === 'number' ? `${ms} ms` : state.pingInProgress ? 'Testing' : '';
      const checked = state.pinnedRegion === regionId;
      return `
        <button type="button" role="menuitemradio" aria-checked="${checked}" class="region-option" data-region="${escapeHtml(regionId)}">
          <span class="region-option-check" aria-hidden="true"></span>
          <span class="region-option-text">
            <span class="region-option-main">${escapeHtml(meta.name)}</span>
            ${meta.area ? `<span class="region-option-sub">${escapeHtml(meta.area)}</span>` : ''}
          </span>
          <span class="region-ping ${getPingClass(ms)}">${escapeHtml(pingLabel)}</span>
        </button>`;
    })
    .join('');

  setHtml(
    els.regionMenu,
    `
      <button type="button" role="menuitemradio" aria-checked="${state.pinnedRegion === ''}" class="region-option" data-region="">
        <span class="region-option-check" aria-hidden="true"></span>
        <span class="region-option-text">
          <span class="region-option-main">Automatic <span class="region-option-tag">Recommended</span></span>
          <span class="region-option-sub">Closest available server</span>
        </span>
      </button>
      <div class="region-menu-sep" role="separator"></div>
      ${optionsHtml}
      <div class="region-menu-sep" role="separator"></div>
      <button type="button" role="menuitem" class="region-option region-option--action" data-action="retest" ${state.pingInProgress ? 'disabled' : ''}>
        ${state.pingInProgress ? 'Testing connection...' : 'Re-test connection'}
      </button>`
  );
}

function renderRegionControl() {
  const served = getServedRegionIds();
  // Forget a saved choice that no longer hosts anything.
  if (state.pinnedRegion && state.loaded && !served.has(state.pinnedRegion)) {
    setPinnedRegion('');
  }

  const locked = Boolean(state.launch);
  els.regionBtn.disabled = locked;
  if (locked && isRegionMenuOpen()) closeRegionMenu();

  let value = 'Automatic';
  if (state.pinnedRegion) value = regionLabel(state.pinnedRegion);
  else if (state.loaded && served.size > 0) value = `Auto · ${regionLabel(getAutoRegionId())}`;
  els.regionBtnValue.textContent = value;

  // With a single location there is nothing to choose.
  els.regionControl.classList.toggle('hidden', served.size <= 1 && !state.pinnedRegion);
  if (isRegionMenuOpen()) renderRegionMenu();
}

async function pingSameOriginGateway() {
  const makeUrl = () =>
    `/api/ping?_ping=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  try {
    await fetch(makeUrl(), {
      method: 'GET',
      mode: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(3500),
    });
  } catch {
    return null;
  }

  let bestMs = null;
  for (let i = 0; i < 2; i++) {
    const t0 = performance.now();
    try {
      await fetch(makeUrl(), {
        method: 'GET',
        mode: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(3500),
      });
      const elapsed = Math.round(performance.now() - t0);
      if (bestMs === null || elapsed < bestMs) {
        bestMs = elapsed;
      }
    } catch {
      // Ignore single probe error
    }
  }
  return bestMs;
}

async function runRegionPingTests() {
  if (state.pingInProgress) return;
  state.pingInProgress = true;
  renderRegionControl();

  const servedIds = [...getServedRegionIds()];
  const targetRegionIds = servedIds.length > 0 ? servedIds : [state.serverRegion];
  // Deduplicate probes when sibling regions share a macro-region Coturn relay.
  const inflightByStun = new Map();

  await Promise.all(
    targetRegionIds.map(async (regionId) => {
      const stunUrl = state.regionStunEndpoints[regionId] || '';
      let ms = null;
      if (stunUrl) {
        if (!inflightByStun.has(stunUrl)) {
          inflightByStun.set(
            stunUrl,
            probeRegionLatency({
              stunUrl,
              isServerRegion: false,
            })
          );
        }
        ms = await inflightByStun.get(stunUrl);
      }
      if (ms === null && regionId === state.serverRegion) {
        ms = await probeRegionLatency({
          stunUrl: '',
          isServerRegion: true,
          pingSameOrigin: pingSameOriginGateway,
        });
      }
      if (typeof ms === 'number') {
        state.regionPings[regionId] = ms;
        renderLibrary();
      }
    })
  );

  state.pingInProgress = false;
  renderLibrary();
}

// ---------------------------------------------------------------------------
// Launch: one at a time, shown in a dialog that locks the page until it ends
// ---------------------------------------------------------------------------

function stopJobPolling() {
  if (state.jobPollTimer) {
    clearInterval(state.jobPollTimer);
    state.jobPollTimer = null;
  }
}

function stopLaunchClock() {
  if (state.launchClockTimer) {
    clearInterval(state.launchClockTimer);
    state.launchClockTimer = null;
  }
}

function startLaunchClock() {
  stopLaunchClock();
  const tick = () => {
    const launch = state.launch;
    if (!launch || launch.kind === 'failed') return;
    els.launchElapsed.textContent = `Elapsed ${formatElapsed(Date.now() - launch.startedAt)}`;
  };
  tick();
  state.launchClockTimer = setInterval(tick, 1000);
}

function openLaunchDialog() {
  renderLaunchDialog();
  if (!els.launchDialog.open) els.launchDialog.showModal();
  startLaunchClock();
}

function closeLaunchDialog() {
  stopLaunchClock();
  if (els.launchDialog.open) els.launchDialog.close();
  els.launchDetails.open = false;
}

function attemptChipsHtml(attempts) {
  return attempts
    .map((a) => {
      const icon = a.status === 'ready' ? '✓' : a.status === 'failed' ? '✗' : '…';
      const cls =
        a.status === 'ready'
          ? 'attempt-chip--ok'
          : a.status === 'failed'
          ? 'attempt-chip--fail'
          : 'attempt-chip--active';
      const pingMs = state.regionPings[a.region];
      const pingTxt = typeof pingMs === 'number' ? ` ${pingMs}ms` : '';
      const reasonTxt = a.reason ? ` — ${a.reason}` : a.detail ? ` — ${a.detail}` : '';
      return `<span class="attempt-chip ${cls}" title="${escapeHtml(a.detail || a.reason || '')}">${icon} ${escapeHtml(a.zone)} · ${escapeHtml(a.machineType)} · ${escapeHtml(a.mode)} (${escapeHtml(a.action)})${escapeHtml(pingTxt)}${escapeHtml(reasonTxt)}</span>`;
    })
    .join('');
}

function renderLaunchDialog() {
  const launch = state.launch;
  if (!launch || launch.kind === 'requesting') return;

  const failed = launch.kind === 'failed';
  const job = launch.job || null;
  const activeStep = failed ? launch.failedStep ?? 0 : launchStepIndex(launch.kind, job?.phase);

  els.launchTitle.textContent = failed ? `Could not start ${launch.title}` : `Starting ${launch.title}`;

  const movedRegion =
    job && job.requestedRegion && job.currentRegion && job.currentRegion !== job.requestedRegion;
  const serverText = movedRegion
    ? `Server: ${regionLabel(launch.region)} (no free server in ${getRegionMeta(job.requestedRegion).name})`
    : `Server: ${regionLabel(launch.region)}`;
  const targetRes = launch.resolution || job?.resolution || '';
  els.launchServer.textContent = targetRes
    ? `${serverText} · Resolution: ${formatResolutionLabel(targetRes)}`
    : serverText;

  setHtml(
    els.launchSteps,
    LAUNCH_STEPS.map((label, idx) => {
      let cls = 'launch-step--pending';
      let stateText = 'not started';
      if (idx < activeStep) {
        cls = 'launch-step--done';
        stateText = 'done';
      } else if (idx === activeStep) {
        cls = failed ? 'launch-step--failed' : 'launch-step--active';
        stateText = failed ? 'failed' : 'in progress';
      }
      const current = idx === activeStep && !failed ? ' aria-current="step"' : '';
      return `<li class="launch-step ${cls}"${current}><span class="launch-step-marker" aria-hidden="true"></span><span class="launch-step-label">${escapeHtml(label)}</span><span class="visually-hidden">, ${stateText}</span></li>`;
    }).join('')
  );

  els.launchMessage.textContent = failed
    ? launch.error || 'Something went wrong while starting this experience.'
    : launchMessage(launch.kind, job);
  els.launchMessage.classList.toggle('launch-message--error', failed);
  els.launchNote.textContent =
    launch.notice || 'Keep this tab open. The experience opens by itself when it is ready.';
  els.launchNote.classList.toggle('hidden', failed);

  const serverLine = job?.currentZone
    ? [job.currentZone, job.currentMachineType, job.currentProvisioning].filter(Boolean).join(' · ')
    : launch.poolLabel || '';
  const technical = [
    ...new Set(
      [job?.error, job?.message, launch.kind === 'switching' ? state.summary?.statusMessage : ''].filter(Boolean)
    ),
  ];
  const chips = attemptChipsHtml(Array.isArray(job?.attempts) ? job.attempts : []);
  setHtml(
    els.launchDetailsBody,
    [
      serverLine ? `<div class="launch-details-line">${escapeHtml(serverLine)}</div>` : '',
      ...technical.map((line) => `<div class="launch-details-line">${escapeHtml(line)}</div>`),
      chips ? `<div class="attempt-log">${chips}</div>` : '',
    ].join('') || '<div class="launch-details-line">No details yet.</div>'
  );

  els.launchRetryBtn.classList.toggle('hidden', !failed);
  els.launchCancelBtn.textContent = failed ? 'Close' : 'Cancel';
  els.launchCancelBtn.disabled = Boolean(launch.cancelling);
  if (failed) els.launchElapsed.textContent = '';
}

// End the launch and unlock the page.
function clearLaunch() {
  stopJobPolling();
  state.launch = null;
  closeLaunchDialog();
  restartPollingInterval();
  renderLibrary();
}

function failLaunch(message) {
  const launch = state.launch;
  if (!launch) return;
  stopJobPolling();
  stopLaunchClock();
  if (launch.kind !== 'failed') {
    // Mark the step the launch had reached, not the terminal 'failed' phase.
    launch.failedStep = launch.lastStep ?? launchStepIndex(launch.kind, launch.job?.phase);
  }
  launch.kind = 'failed';
  launch.error = message;
  openLaunchDialog();
  renderLibrary();
}

// The regional copy of an experience to hand to the player.
function findVariant(gameId, region) {
  const group = getLibraryGroups().find((g) => g.id === gameId);
  if (!group) return null;
  return group.variants.find((v) => v.region === region) || pickFor(group).variant || group.variants[0];
}

// Attach this page to a launch the gateway says this visitor already has (after a reload, or
// when a second tab tries to start something else).
function adoptServerLaunch(active, notice = '') {
  if (!active || !active.gameId) return false;
  const launchId = active.jobId || active.reservationId;
  if (launchId && state.dismissedLaunchIds.has(launchId)) return false;
  if (active.reservationId && state.dismissedLaunchIds.has(active.reservationId)) return false;

  const experience = findVariant(active.gameId, active.region) || {
    id: active.gameId,
    title: active.gameTitle || active.gameId,
    region: active.region,
    codec: '',
    resolution: '',
  };

  state.launch = {
    kind: active.kind === 'cold_start' ? 'cold_start' : 'switching',
    gameId: active.gameId,
    title: experience.title || active.gameTitle || active.gameId,
    region: active.region || experience.region || state.serverRegion,
    resolution: active.resolution || active.job?.resolution || '',
    experience,
    startedAt: Date.parse(active.startedAt) || Date.now(),
    reservationId: active.reservationId || '',
    jobId: active.jobId || '',
    job: active.job || null,
    nodeKey: active.nodeKey || '',
    expectedStreamerId: active.expectedStreamerId || '',
    poolLabel: active.poolLabel || '',
    missedPolls: 0,
    notice,
  };
  state.launch.lastStep = launchStepIndex(state.launch.kind, state.launch.job?.phase);

  openLaunchDialog();
  if (state.launch.kind === 'cold_start' && state.launch.jobId) {
    startJobPolling(state.launch.jobId);
  }
  restartPollingInterval();
  renderLibrary();
  return true;
}

function startJobPolling(jobId) {
  stopJobPolling();
  const poll = async () => {
    const launch = state.launch;
    if (!launch || launch.kind !== 'cold_start' || launch.jobId !== jobId) {
      stopJobPolling();
      return;
    }
    try {
      const res = await fetch(`/api/dispatch/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      if (state.launch !== launch) return; // cancelled or finished while waiting
      if (res.status === 404) {
        failLaunch('The server lost track of this launch. Please try again.');
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      const job = data.job;
      if (!job || state.launch !== launch) return;

      launch.job = job;
      if (job.currentRegion) launch.region = job.currentRegion;
      if (job.state === 'running') launch.lastStep = launchStepIndex('cold_start', job.phase);

      if (job.state === 'ready' && job.streamerId) {
        stopJobPolling();
        const experience = findVariant(launch.gameId, launch.region) || launch.experience;
        openPlayer(experience, {
          reservationId: job.reservationId || null,
          streamerId: job.streamerId,
          resolution: job.resolution || launch.resolution || '',
          node: job.node || null,
        });
      } else if (job.state === 'failed') {
        // The gateway's own wording stays under "Technical details".
        failLaunch('No server is free right now in any location. Please try again in a few minutes.');
        fetchExperiences();
      } else if (job.state === 'cancelled') {
        clearLaunch();
        showToast('The launch was cancelled.');
        fetchExperiences();
      } else {
        renderLaunchDialog();
      }
    } catch {
      // Ignore a transient network error; the next poll retries.
    }
  };
  poll();
  state.jobPollTimer = setInterval(poll, 2000);
}

async function startLaunch(gameId) {
  if (state.launch || state.activePlayerExperience) return;
  const group = getLibraryGroups().find((g) => g.id === gameId);
  if (!group) return;

  // Pick again at click time so the latest ping results are used.
  const picked = pickFor(group);
  const experience = picked.variant;
  if (!experience || !picked.launchable) return;

  // Ad-hoc external streamers that are not in the catalog connect directly.
  if (!experience.gcsUri && experience.streamerId && !experience.liveNode) {
    openPlayer(experience, { reservationId: null, streamerId: experience.streamerId, node: null });
    return;
  }

  const region = experience.region || state.serverRegion;
  const requestedResolution = state.selectedResolution || '';
  const launch = {
    kind: 'requesting',
    gameId: experience.id,
    title: experience.title,
    region,
    resolution: requestedResolution || experience.resolution || '',
    experience,
    startedAt: Date.now(),
    reservationId: '',
    jobId: '',
    job: null,
    nodeKey: '',
    expectedStreamerId: '',
    poolLabel: '',
    missedPolls: 0,
  };
  state.launch = launch;
  renderLibrary();

  try {
    const res = await fetch(`/api/experiences/${encodeURIComponent(experience.id)}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        region,
        regionOrder: getLatencyOrderedRegions(region),
        regionPings: state.regionPings,
        resolution: requestedResolution,
      }),
    });
    const data = await res.json().catch(() => ({}));

    // The gateway allows one launch per visitor: show the one already in flight, and say why
    // inside the dialog (a toast would sit dimmed behind it).
    if (res.status === 409 && data.launchInProgress) {
      state.launch = null;
      const startingTitle = data.activeLaunch?.gameTitle || 'Another experience';
      const notice = `${startingTitle} was already starting, so ${experience.title} was not started. Cancel to choose something else.`;
      if (!adoptServerLaunch(data.activeLaunch, notice)) {
        clearLaunch();
        showToast('Your previous launch is still being cancelled. Try again in a few seconds.');
      }
      return;
    }

    if (!res.ok) {
      clearLaunch();
      showToast(data.error || 'Could not start this experience. Please try again.');
      await fetchExperiences();
      return;
    }

    if (data.status === 'ready' && data.streamerId) {
      openPlayer(experience, {
        reservationId: data.reservationId || null,
        streamerId: data.streamerId,
        resolution: data.resolution || launch.resolution || '',
        node: data.node || null,
      });
      return;
    }

    if (data.status === 'cold_starting' && data.jobId) {
      launch.kind = 'cold_start';
      launch.jobId = data.jobId;
      launch.job = data.job || null;
      launch.resolution = data.job?.resolution || launch.resolution;
      launch.lastStep = launchStepIndex('cold_start', data.job?.phase);
      launch.reservationId = data.reservationId || data.job?.reservationId || '';
      if (data.job?.createdAt) launch.startedAt = Date.parse(data.job.createdAt) || launch.startedAt;
      openLaunchDialog();
      startJobPolling(data.jobId);
      restartPollingInterval();
      return;
    }

    if (data.status === 'switching') {
      launch.kind = 'switching';
      launch.lastStep = launchStepIndex('switching');
      launch.reservationId = data.reservationId || '';
      launch.nodeKey = data.node?.key || '';
      launch.expectedStreamerId = data.expectedStreamerId || '';
      launch.resolution = data.resolution || launch.resolution;
      launch.poolLabel = data.node?.poolLabel || '';
      if (data.node?.region) {
        launch.region = data.node.region;
        launch.experience = findVariant(launch.gameId, launch.region) || experience;
      }
      openLaunchDialog();
      restartPollingInterval();
      await fetchExperiences();
      return;
    }

    clearLaunch();
    showToast('Could not start this experience. Please try again.');
  } catch (err) {
    clearLaunch();
    showToast(`Could not start this experience: ${err.message}`);
  }
}

async function cancelLaunch() {
  const launch = state.launch;
  if (!launch) return;
  if (launch.kind === 'failed') {
    clearLaunch();
    return;
  }
  if (launch.cancelling) return;
  launch.cancelling = true;
  els.launchCancelBtn.disabled = true;

  if (launch.jobId) state.dismissedLaunchIds.add(launch.jobId);
  if (launch.reservationId) state.dismissedLaunchIds.add(launch.reservationId);

  if (launch.kind === 'cold_start' && launch.jobId) {
    await fetch(`/api/dispatch/${encodeURIComponent(launch.jobId)}/cancel`, { method: 'POST' }).catch(() => {});
  } else if (launch.reservationId) {
    releaseReservation(launch.reservationId);
  }

  clearLaunch();
  showToast('Launch cancelled.');
  fetchExperiences();
}

// A running GPU that is loading a different build has no job to poll: watch the regular
// status feed until its streamer is up.
function checkSwitchReady() {
  const launch = state.launch;
  if (!launch || launch.kind !== 'switching' || state.activePlayerExperience) return;

  const exp =
    state.experiences.find(
      (item) => item.id === launch.gameId && (item.region || state.serverRegion) === launch.region
    ) || state.experiences.find((item) => item.id === launch.gameId);
  if (!exp) return;

  // Prefer the exact GPU node we were dispatched onto.
  const targetNode = state.nodes.find((n) => n.key === launch.nodeKey);
  const resMatches = (node) =>
    !launch.resolution || !node?.activeResolution || node.activeResolution === launch.resolution;
  if (
    targetNode &&
    targetNode.status !== 'switching' &&
    targetNode.streamerId &&
    targetNode.playersCount === 0 &&
    resMatches(targetNode) &&
    (targetNode.streamerId === launch.expectedStreamerId || targetNode.activeGameId === launch.gameId)
  ) {
    openPlayer(exp, {
      reservationId: launch.reservationId,
      streamerId: targetNode.streamerId,
      resolution: launch.resolution || targetNode.activeResolution || '',
      node: targetNode,
    });
    return;
  }

  // Fallback: the experience became ready on another free node at the requested resolution.
  if (exp.status === 'live' && exp.streamerId && resMatches(exp.liveNode)) {
    openPlayer(exp, {
      reservationId: launch.reservationId,
      streamerId: exp.streamerId,
      resolution: launch.resolution || exp.liveNode?.activeResolution || '',
      node: exp.liveNode || null,
    });
  }
}

// Reconcile this page with what the gateway reports for this visitor on every status poll.
function syncLaunchWithServer(serverLaunch) {
  if (state.activePlayerExperience) return;
  const launch = state.launch;

  if (!launch) {
    if (serverLaunch) adoptServerLaunch(serverLaunch);
    return;
  }
  if (launch.kind !== 'switching') return;

  checkSwitchReady();
  if (state.launch !== launch) return; // the player opened

  if (serverLaunch && serverLaunch.reservationId === launch.reservationId) {
    launch.missedPolls = 0;
    renderLaunchDialog();
    return;
  }
  // The gateway no longer holds our reservation and the stream never came up.
  launch.missedPolls = (launch.missedPolls || 0) + 1;
  if (launch.missedPolls >= 4) {
    failLaunch('The server took too long to load this experience. Please try again.');
  }
}

// ---------------------------------------------------------------------------
// Library: one card per experience
// ---------------------------------------------------------------------------

function buildCardModels() {
  return getLibraryGroups()
    .map((group) => ({ group, ...pickFor(group) }))
    .filter((model) => model.variant);
}

function filteredCardModels(models) {
  const q = state.search.trim().toLowerCase();
  return models.filter(({ variant: item, launchable }) => {
    if (state.filter === 'live' && !(launchable && item.status === 'live')) return false;
    if (state.filter.startsWith('genre:') && item.genre !== state.filter.slice(6)) return false;
    if (!q) return true;
    const haystack = [item.title, item.subtitle, item.description, item.genre, ...(item.tags || [])]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

function renderFilters(models) {
  const showTools = models.length >= SEARCH_MIN_EXPERIENCES;
  els.searchWrap.classList.toggle('hidden', !showTools);
  els.filterBar.classList.toggle('hidden', !showTools);
  if (!showTools) {
    state.filter = 'all';
    if (state.search) {
      state.search = '';
      els.searchInput.value = '';
    }
    return;
  }

  const genres = [...new Set(models.map((m) => m.variant.genre).filter(Boolean))];
  const buttons = [
    { key: 'all', label: 'All experiences' },
    { key: 'live', label: 'Ready now' },
    ...genres.map((g) => ({ key: `genre:${g}`, label: g })),
  ];
  if (!buttons.some((b) => b.key === state.filter)) state.filter = 'all';

  setHtml(
    els.filterBar,
    buttons
      .map(
        (b) =>
          `<button type="button" role="tab" aria-selected="${state.filter === b.key}" class="chip ${state.filter === b.key ? 'active' : ''}" data-filter="${escapeHtml(b.key)}">${escapeHtml(b.label)}</button>`
      )
      .join('')
  );
}

const PLAY_ICON =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>';

function renderCards(models) {
  if (!state.loaded) {
    els.emptyState.classList.add('hidden');
    return;
  }

  const list = filteredCardModels(models);
  if (list.length === 0) {
    setHtml(els.experiencesGrid, '');
    els.emptyState.classList.remove('hidden');
    if (models.length === 0) {
      els.emptyTitle.textContent = 'No experiences available yet';
      els.emptyReason.textContent = 'Check back soon.';
    } else {
      els.emptyTitle.textContent = 'No matching experiences';
      els.emptyReason.textContent = 'Try a different search or filter.';
    }
    return;
  }

  els.emptyState.classList.add('hidden');
  const themes = ['cyber', 'emerald', 'sunset', 'amber'];
  const launch = state.launch;
  const locked = Boolean(launch);
  const multiRegion = getServedRegionIds().size > 1;

  const html = list
    .map(({ variant: experience, launchable, reason }, idx) => {
      const theme = themes.includes(experience.theme) ? experience.theme : themes[idx % themes.length];
      const coverContent = experience.thumbnailUrl
        ? `<img src="${escapeHtml(experience.thumbnailUrl)}" alt="" loading="lazy" />`
        : `<div class="card-art card-art--${theme}">
             <div class="card-art-grid"></div>
           </div>`;

      const tagsHtml = (experience.tags || [])
        .slice(0, 4)
        .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
        .join('');

      const isLaunching = locked && launch.gameId === experience.id && launch.kind !== 'failed';
      let actionHtml;
      if (isLaunching) {
        actionHtml = '<button type="button" class="btn btn-disabled" disabled>Starting...</button>';
      } else if (!launchable) {
        const label =
          experience.status === 'busy' ? 'In use' : experience.status === 'switching' ? 'Starting...' : 'Unavailable';
        actionHtml = `<button type="button" class="btn btn-disabled" disabled>${label}</button>`;
      } else if (locked) {
        actionHtml = `<button type="button" class="btn btn-disabled" disabled title="Another experience is starting">${PLAY_ICON}Play</button>`;
      } else {
        actionHtml = `<button type="button" class="btn btn-primary" data-action="play" data-id="${escapeHtml(experience.id)}" aria-label="Play ${escapeHtml(experience.title)}">${PLAY_ICON}Play</button>`;
      }

      const noBreak = (text) => text.replaceAll(' ', '\u00a0');
      let hint = availabilityHint(experience, launchable);
      const regionId = experience.region || state.serverRegion;
      let locationText = '';
      if (isLaunching) {
        // Follow the launch itself: the gateway may have moved it to another location.
        hint = 'Starting...';
        locationText = regionLabel(launch.region);
      } else if (launchable && reason === 'pinned-unavailable') {
        locationText = `Not available in ${noBreak(getRegionMeta(state.pinnedRegion).name)}. Using ${noBreak(regionLabel(regionId))}`;
      } else if (launchable && multiRegion) {
        locationText = regionLabel(regionId);
      }

      let badgeHtml = '';
      if (launchable && experience.status === 'live') {
        badgeHtml = '<span class="badge badge--live"><span class="dot dot--live"></span>Ready now</span>';
      } else if (!launchable && experience.status === 'busy') {
        badgeHtml = '<span class="badge badge--busy">In use</span>';
      } else if (!launchable && experience.status === 'switching') {
        badgeHtml = '<span class="badge badge--switching">Starting</span>';
      }

      // Stream and hardware details are for operators only.
      const specsHtml = state.isAdmin
        ? `<div class="spec-pills">
             <span class="spec-pill">${escapeHtml(experience.resolution)}</span>
             <span class="spec-pill">${escapeHtml(experience.codec)}</span>
           </div>`
        : '';
      const poolBadgeHtml =
        state.isAdmin && experience.preferredPoolLabel
          ? `<span class="pool-tag" title="Preferred GPU pool${experience.allowPoolOverflow ? ' (overflow enabled)' : ' (strict)'}">${escapeHtml(experience.preferredPoolLabel)}</span>`
          : '';

      const cardState = isLaunching
        ? 'switching'
        : launchable
        ? experience.status
        : experience.status === 'busy'
        ? 'busy'
        : 'offline';

      return `
        <article class="experience-card experience-card--${escapeHtml(cardState)}">
          <div class="card-cover">
            <div class="cover-badges">
              ${badgeHtml || '<span></span>'}
              ${specsHtml}
            </div>
            ${coverContent}
            <div class="card-cover-text">
              <div class="card-pool-row">
                <span class="card-genre">${escapeHtml(experience.genre)}</span>
                ${poolBadgeHtml}
              </div>
              <h3 class="card-title">${escapeHtml(experience.title)}</h3>
              ${experience.subtitle ? `<p class="card-subtitle">${escapeHtml(experience.subtitle)}</p>` : ''}
            </div>
          </div>

          <div class="card-body">
            <p class="card-desc">${escapeHtml(experience.description)}</p>
            ${tagsHtml ? `<div class="card-tags">${tagsHtml}</div>` : ''}

            <div class="card-footer">
              <div class="card-availability">
                <span class="card-hint">${escapeHtml(hint)}</span>
                ${locationText ? `<span class="card-location">${escapeHtml(locationText)}</span>` : ''}
              </div>
              ${actionHtml}
            </div>
          </div>
        </article>`;
    })
    .join('');

  setHtml(els.experiencesGrid, html);
}

function renderStatusPill(models) {
  els.gpuPill.className = 'status-pill';
  const summary = state.summary || {};

  if (!state.loaded) {
    els.gpuPill.classList.add('status-pill--muted');
    els.gpuPillText.textContent = 'Checking servers...';
    return;
  }

  // Operators see the fleet; visitors see whether they can play.
  if (state.isAdmin) {
    const totalNodes = summary.totalNodes ?? 0;
    const onlineNodes = summary.onlineNodes ?? 0;
    const freeNodes = summary.freeNodes ?? 0;
    const switchingNodes = summary.switchingNodes ?? 0;
    if (onlineNodes > 0 && freeNodes > 0) {
      els.gpuPill.classList.add('status-pill--live');
      els.gpuPillText.textContent = `${freeNodes}/${onlineNodes} GPUs free`;
    } else if (switchingNodes > 0 || summary.switchingTo) {
      els.gpuPill.classList.add('status-pill--warn');
      els.gpuPillText.textContent = 'Launching on GPU...';
    } else if (onlineNodes > 0) {
      els.gpuPill.classList.add('status-pill--warn');
      els.gpuPillText.textContent = `0/${onlineNodes} GPUs free`;
    } else {
      els.gpuPill.classList.add('status-pill--muted');
      els.gpuPillText.textContent = state.onDemandMode
        ? `0/${totalNodes} GPUs running (on demand)`
        : 'All GPUs offline';
    }
    els.gpuPill.title = state.nodes
      .map((n) => `${n.name} (${n.poolLabel}): ${n.status}${n.activeGameId ? ` · ${n.activeGameId}` : ''}`)
      .join('\n');
    return;
  }

  els.gpuPill.title = '';
  const anyReady = models.some((m) => m.launchable && m.variant.status === 'live');
  const anyLaunchable = models.some((m) => m.launchable);
  if (anyReady) {
    els.gpuPill.classList.add('status-pill--live');
    els.gpuPillText.textContent = 'Ready to play';
  } else if (anyLaunchable) {
    els.gpuPillText.textContent = 'Press Play to start';
  } else if (models.length > 0) {
    els.gpuPill.classList.add('status-pill--warn');
    els.gpuPillText.textContent = 'All servers are busy';
  } else {
    els.gpuPill.classList.add('status-pill--muted');
    els.gpuPillText.textContent = 'No servers available';
  }
}

function renderLibrary() {
  const models = buildCardModels();
  renderResolutionControl();
  renderRegionControl();
  renderFilters(models);
  renderCards(models);
  renderStatusPill(models);
}

function renderStatusHeader(data) {
  const { user, portalTitle, serverRegion } = data;
  if (portalTitle) {
    document.title = portalTitle;
    if (els.portalTitle) els.portalTitle.textContent = portalTitle;
  }
  if (serverRegion) {
    state.serverRegion = serverRegion;
  }
  state.onDemandMode = Boolean(data.onDemandMode);
  state.isAdmin = Boolean(user?.isAdmin);

  if (user?.email) {
    els.userEmail.textContent = user.email;
    els.userAvatar.textContent = user.email[0].toUpperCase();
  }
  if (els.adminLink) {
    els.adminLink.classList.toggle('hidden', !state.isAdmin);
  }

  // Optional feedback form, configured by the operator. Only https links are accepted.
  if (els.feedbackLink) {
    let feedbackUrl = '';
    try {
      const parsed = new URL(String(data.feedbackUrl || ''));
      if (parsed.protocol === 'https:') feedbackUrl = parsed.href;
    } catch {
      feedbackUrl = '';
    }
    if (feedbackUrl) els.feedbackLink.href = feedbackUrl;
    else els.feedbackLink.removeAttribute('href');
    els.feedbackLink.classList.toggle('hidden', !feedbackUrl);
  }
}

function formatElapsedShort(isoTs) {
  if (!isoTs) return '';
  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(isoTs)) / 1000));
  if (Number.isNaN(sec)) return '';
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

let guestNameSynced = false;

function renderLobby(lobby) {
  if (!lobby) return;
  const members = Array.isArray(lobby.members) ? lobby.members : [];
  const playing = members.filter((m) => m.status === 'playing');
  const browsing = members.filter((m) => m.status !== 'playing');

  if (els.lobbyPillText) {
    const parts = [`${lobby.onlineCount || members.length} Online`];
    if (playing.length > 0) parts.push(`${playing.length} Playing`);
    els.lobbyPillText.textContent = parts.join(' · ');
  }

  if (els.lobbySummary) {
    const parts = [`${lobby.onlineCount || members.length} online`];
    if (playing.length > 0) parts.push(`${playing.length} playing`);
    if (lobby.launchingCount > 0) parts.push(`${lobby.launchingCount} launching`);
    els.lobbySummary.textContent = parts.join(' · ');
  }

  if (els.lobbyEditNameBtn) {
    els.lobbyEditNameBtn.classList.toggle('hidden', !Boolean(lobby.publicMode));
  }

  if (lobby.publicMode && !guestNameSynced) {
    guestNameSynced = true;
    const saved = (localStorage.getItem('ps_lobby_name') || '').trim();
    if (saved && saved !== lobby.selfDisplayName) {
      fetch('/api/lobby/name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: saved }),
      }).catch(() => {});
    }
  }

  if (els.lobbyPlayingCount) els.lobbyPlayingCount.textContent = String(playing.length);
  if (els.lobbyBrowsingCount) els.lobbyBrowsingCount.textContent = String(browsing.length);

  if (els.lobbyPlayingList) {
    if (playing.length === 0) {
      els.lobbyPlayingList.innerHTML = '<li class="lobby-empty">No active streams right now.</li>';
    } else {
      els.lobbyPlayingList.innerHTML = playing
        .map((m) => {
          const elapsed = formatElapsedShort(m.startedAt);
          const regMeta = m.region ? getRegionMeta(m.region).name : '';
          const metaParts = [m.experienceTitle || 'Streaming', regMeta, elapsed].filter(Boolean);
          return `
            <li class="lobby-item lobby-item--playing">
              <div class="lobby-avatar">${escapeHtml(m.initial)}<span class="lobby-status-dot lobby-status-dot--playing"></span></div>
              <div class="lobby-item-body">
                <div class="lobby-item-name">
                  <span>${escapeHtml(m.name)}</span>
                  ${m.isSelf ? '<span class="lobby-you-tag">You</span>' : ''}
                </div>
                <div class="lobby-item-meta">${escapeHtml(metaParts.join(' · '))}</div>
              </div>
            </li>`;
        })
        .join('');
    }
  }

  if (els.lobbyBrowsingList) {
    if (browsing.length === 0) {
      els.lobbyBrowsingList.innerHTML = '<li class="lobby-empty">No one else in lobby.</li>';
    } else {
      els.lobbyBrowsingList.innerHTML = browsing
        .map((m) => {
          const isLaunching = m.status === 'launching';
          const dotCls = isLaunching ? 'lobby-status-dot--launching' : '';
          const itemCls = isLaunching ? 'lobby-item--launching' : '';
          const statusTxt = isLaunching
            ? `Launching ${m.experienceTitle || 'experience'}${m.region ? ` (${getRegionMeta(m.region).name})` : ''}...`
            : 'In lobby';
          return `
            <li class="lobby-item ${itemCls}">
              <div class="lobby-avatar">${escapeHtml(m.initial)}<span class="lobby-status-dot ${dotCls}"></span></div>
              <div class="lobby-item-body">
                <div class="lobby-item-name">
                  <span>${escapeHtml(m.name)}</span>
                  ${m.isSelf ? '<span class="lobby-you-tag">You</span>' : ''}
                </div>
                <div class="lobby-item-meta">${escapeHtml(statusTxt)}</div>
              </div>
            </li>`;
        })
        .join('');
    }
  }
}

async function fetchExperiences() {
  try {
    const res = await fetch('/api/experiences', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.experiences = data.experiences || data.games || [];
    state.pools = data.pools || [];
    state.nodes = data.nodes || [];
    state.summary = data.summary || {};
    if (data.regionStunEndpoints && typeof data.regionStunEndpoints === 'object') {
      state.regionStunEndpoints = data.regionStunEndpoints;
    }
    state.loaded = true;

    renderStatusHeader(data);
    renderLobby(data.lobby);
    renderLibrary();
    syncLaunchWithServer(data.activeLaunch || null);
    if (!state.initialPingDone) {
      state.initialPingDone = true;
      runRegionPingTests();
    }
  } catch (err) {
    els.gpuPill.className = 'status-pill status-pill--muted';
    els.gpuPillText.textContent = 'Connection problem';
    console.error('Failed to fetch /api/experiences:', err);
  }
}

function restartPollingInterval() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  const intervalMs = state.launch ? 2500 : 5000;
  state.pollTimer = setInterval(() => {
    if (!state.activePlayerExperience) fetchExperiences();
  }, intervalMs);
}

els.searchInput.addEventListener('input', (e) => {
  state.search = e.target.value;
  renderLibrary();
});

els.filterBar.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-filter]');
  if (!chip) return;
  state.filter = chip.dataset.filter;
  renderLibrary();
});

// One delegated handler for every Play button, so cards can be re-rendered freely.
els.experiencesGrid.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action="play"]');
  if (!btn || btn.disabled) return;
  startLaunch(btn.dataset.id);
});

els.resolutionBtn?.addEventListener('click', () => {
  if (isResolutionMenuOpen()) closeResolutionMenu();
  else openResolutionMenu();
});

els.resolutionMenu?.addEventListener('click', (e) => {
  const option = e.target.closest('button');
  if (!option || option.disabled) return;
  setSelectedResolution(option.dataset.resolution || '');
  closeResolutionMenu({ focusButton: true });
  renderResolutionControl();
});

els.resolutionMenu?.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
  const items = [...els.resolutionMenu.querySelectorAll('button:not(:disabled)')];
  if (items.length === 0) return;
  e.preventDefault();
  const idx = items.indexOf(document.activeElement);
  let next = 0;
  if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
  else if (e.key === 'ArrowUp') next = idx <= 0 ? items.length - 1 : idx - 1;
  else if (e.key === 'End') next = items.length - 1;
  items[next].focus();
});

els.regionBtn.addEventListener('click', () => {
  if (isRegionMenuOpen()) closeRegionMenu();
  else openRegionMenu();
});

els.regionMenu.addEventListener('click', (e) => {
  const option = e.target.closest('button');
  if (!option || option.disabled) return;
  if (option.dataset.action === 'retest') {
    runRegionPingTests();
    return;
  }
  setPinnedRegion(option.dataset.region || '');
  closeRegionMenu({ focusButton: true });
  renderLibrary();
});

els.regionMenu.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
  const items = [...els.regionMenu.querySelectorAll('button:not(:disabled)')];
  if (items.length === 0) return;
  e.preventDefault();
  const idx = items.indexOf(document.activeElement);
  let next = 0;
  if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
  else if (e.key === 'ArrowUp') next = idx <= 0 ? items.length - 1 : idx - 1;
  else if (e.key === 'End') next = items.length - 1;
  items[next].focus();
});

document.addEventListener('click', (e) => {
  if (isRegionMenuOpen() && !els.regionControl.contains(e.target)) closeRegionMenu();
  if (isResolutionMenuOpen() && els.resolutionControl && !els.resolutionControl.contains(e.target)) {
    closeResolutionMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isRegionMenuOpen()) {
    closeRegionMenu({ focusButton: true });
  }
  if (e.key === 'Escape' && isResolutionMenuOpen()) {
    closeResolutionMenu({ focusButton: true });
  }
});

els.launchCancelBtn.addEventListener('click', cancelLaunch);

els.launchRetryBtn.addEventListener('click', () => {
  const gameId = state.launch?.gameId;
  clearLaunch();
  if (gameId) startLaunch(gameId);
});

// Esc must not silently hide a launch that is still running on the server: it only closes the
// dialog once the launch has failed. Cancelling takes the Cancel button.
els.launchDialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  if (state.launch?.kind === 'failed') clearLaunch();
});

els.refreshBtn.addEventListener('click', () => {
  fetchExperiences();
  showToast('Refreshed.');
});

els.playerFrame.addEventListener('load', () => {
  if (!state.activePlayerExperience || els.playerFrame.src === 'about:blank') return;
  consolidateEmbeddedOverlay();
});

els.backBtn.addEventListener('click', closePlayer);

els.hudMouseBtn.addEventListener('click', () => {
  state.hoveringMouse = !state.hoveringMouse;
  els.hudMouseBtn.textContent = state.hoveringMouse ? 'Mouse: Hover' : 'Mouse: Locked';
  if (!state.activePlayerExperience) return;

  const url = buildPlayerUrl(state.activePlayerExperience, state.activeSession?.streamerId || '');
  els.hudDirectLink.href = url;

  const frame = getEmbeddedFrame();
  if (frame?.stream?.config) {
    frame.stream.config.setFlagEnabled('HoveringMouse', state.hoveringMouse);
    els.playerFrame.focus();
  } else {
    els.playerFrame.src = url;
  }
});

els.hudSettingsBtn.addEventListener('click', () => {
  const frame = getEmbeddedFrame();
  frame?.doc?.getElementById('settingsBtn')?.click();
  syncEmbeddedPanelButtons();
});

els.hudStatsBtn.addEventListener('click', () => {
  const frame = getEmbeddedFrame();
  frame?.doc?.getElementById('statsBtn')?.click();
  syncEmbeddedPanelButtons();
});

els.hudReloadBtn.addEventListener('click', () => {
  if (!state.activePlayerExperience) return;
  const frame = getEmbeddedFrame();
  if (frame?.stream?.reconnect) {
    frame.stream.reconnect();
    els.playerFrame.focus();
  } else {
    els.playerFrame.src = buildPlayerUrl(state.activePlayerExperience, state.activeSession?.streamerId || '');
  }
});

els.hudFullscreenBtn.addEventListener('click', () => {
  if (!document.fullscreenElement) {
    els.playerOverlay.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
});

els.hudToggleBtn.addEventListener('click', () => {
  els.playerHud.classList.add('hud-hidden');
  els.hudRestoreBtn.classList.remove('hidden');
  setEmbeddedHudHiddenClass(true);
});

els.hudRestoreBtn.addEventListener('click', () => {
  els.playerHud.classList.remove('hud-hidden');
  els.hudRestoreBtn.classList.add('hidden');
  setEmbeddedHudHiddenClass(false);
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.activePlayerExperience && !document.fullscreenElement) {
    els.playerHud.classList.remove('hud-hidden');
    els.hudRestoreBtn.classList.add('hidden');
    setEmbeddedHudHiddenClass(false);
  }
});

els.lobbyPill?.addEventListener('click', () => {
  els.lobbyPanel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

els.lobbyEditNameBtn?.addEventListener('click', () => {
  if (!els.lobbyNameForm) return;
  els.lobbyNameForm.classList.toggle('hidden');
  if (!els.lobbyNameForm.classList.contains('hidden')) {
    els.lobbyNameInput.value = localStorage.getItem('ps_lobby_name') || '';
    els.lobbyNameInput.focus();
  }
});

els.lobbyNameForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = (els.lobbyNameInput?.value || '').trim().slice(0, 24);
  try {
    const res = await fetch('/api/lobby/name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (res.ok) {
      if (name) localStorage.setItem('ps_lobby_name', name);
      else localStorage.removeItem('ps_lobby_name');
      els.lobbyNameForm.classList.add('hidden');
      showToast(name ? `Display name set to "${name}".` : 'Display name reset.');
      fetchExperiences();
    }
  } catch {
    showToast('Could not update display name.');
  }
});

window.addEventListener('pagehide', () => {
  if (navigator.sendBeacon) {
    navigator.sendBeacon('/api/lobby/leave');
  }
  if (state.activeSession?.reservationId) {
    releaseReservation(state.activeSession.reservationId, true);
  }
  // A launch in flight is deliberately left alone: a reload re-attaches to it, and the gateway
  // cancels it by itself if this page never comes back.
});

renderLibrary();
fetchExperiences();
restartPollingInterval();
