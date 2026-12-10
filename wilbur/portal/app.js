const REGIONS = [
  {
    id: 'us-west4',
    area: 'US West',
    name: 'Las Vegas',
    gcpRegion: 'us-west4',
    pingUrl: 'https://storage.us-west4.rep.googleapis.com/',
    sameOrigin: false,
  },
  {
    id: 'us-east4',
    area: 'US East',
    name: 'Virginia',
    gcpRegion: 'us-east4',
    pingUrl: 'https://storage.us-east4.rep.googleapis.com/',
    sameOrigin: false,
  },
  {
    id: 'europe-west4',
    area: 'EU West',
    name: 'Netherlands',
    gcpRegion: 'europe-west4',
    pingUrl: 'https://storage.europe-west4.rep.googleapis.com/',
    sameOrigin: false,
  },
  {
    id: 'europe-north1',
    area: 'EU North',
    name: 'Finland',
    gcpRegion: 'europe-north1',
    pingUrl: 'https://storage.europe-north1.rep.googleapis.com/',
    sameOrigin: false,
  },
  {
    id: 'asia-south1',
    area: 'APAC',
    name: 'Mumbai',
    gcpRegion: 'asia-south1',
    pingUrl: '/api/ping',
    sameOrigin: true,
  },
  {
    id: 'asia-northeast1',
    area: 'APAC',
    name: 'Tokyo',
    gcpRegion: 'asia-northeast1',
    pingUrl: 'https://storage.asia-northeast1.rep.googleapis.com/',
    sameOrigin: false,
  },
];

const state = {
  experiences: [],
  pools: [],
  nodes: [],
  summary: null,
  serverRegion: 'asia-south1',
  selectedRegion: 'asia-south1',
  userPickedRegion: false,
  regionPings: {},
  pingInProgress: false,
  filter: 'all',
  search: '',
  hoveringMouse: true,
  activePlayerExperience: null,
  activeSession: null, // { reservationId, streamerId, node }
  negotiatedCodec: '',
  lastAvgQp: 0,
  pendingDispatch: null, // { gameId, region, reservationId, nodeKey, expectedStreamerId, poolLabel, overflow, jobId, job }
  dispatchBusyId: null,
  pollTimer: null,
  jobPollTimer: null,
};

const els = {
  portalTitle: document.getElementById('portal-title'),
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
  banner: document.getElementById('status-banner'),
  bannerSpinner: document.getElementById('banner-spinner'),
  bannerTitle: document.getElementById('banner-title'),
  bannerMessage: document.getElementById('banner-message'),
  bannerAction: document.getElementById('banner-action'),
  regionGrid: document.getElementById('region-grid'),
  poolStrip: document.getElementById('pool-strip'),
  regionBestSummary: document.getElementById('region-best-summary'),
  regionBestBtn: document.getElementById('region-best-btn'),
  regionRetestBtn: document.getElementById('region-retest-btn'),
  librarySubtitle: document.getElementById('library-subtitle'),
  searchInput: document.getElementById('search-input'),
  filterBar: document.getElementById('filter-bar'),
  experiencesGrid: document.getElementById('experiences-grid'),
  emptyState: document.getElementById('empty-state'),
  emptyTitle: document.getElementById('empty-title'),
  emptyReason: document.getElementById('empty-reason'),
  emptyActionBtn: document.getElementById('empty-action-btn'),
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
  const specsParts = [experience.resolution, codecLabel];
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
  state.pendingDispatch = null;
  if (state.jobPollTimer) {
    clearInterval(state.jobPollTimer);
    state.jobPollTimer = null;
  }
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
  fetchExperiences();
}

function getLatencyOrderedRegions(primaryRegion) {
  const others = REGIONS.map((r) => r.id)
    .filter((id) => id !== primaryRegion)
    .sort((a, b) => {
      const ma = typeof state.regionPings[a] === 'number' ? state.regionPings[a] : 99999;
      const mb = typeof state.regionPings[b] === 'number' ? state.regionPings[b] : 99999;
      return ma - mb;
    });
  return [primaryRegion, ...others];
}

function renderColdStartBanner(job) {
  if (!job || !els.banner) return;
  const isRunning = job.state === 'running';
  const isFailed = job.state === 'failed';
  els.banner.classList.remove('hidden');
  els.bannerSpinner.classList.toggle('hidden', !isRunning);

  const phaseLabels = {
    selecting: 'Selecting best GPU region',
    checking_vm: 'Inspecting GPU VM',
    creating_vm: 'Provisioning 100GB GPU VM (first time)',
    starting_vm: 'Cold-starting GPU VM',
    booting_vm: 'Booting Windows & Streamer Bridge',
    launching_game: 'Starting Unreal Engine',
    ready: 'Stream ready',
    failed: 'No GPU capacity available',
    cancelled: 'Launch cancelled',
  };
  const phaseTitle = phaseLabels[job.phase] || 'Allocating GPU';
  const modeTag = job.currentProvisioning ? ` · ${job.currentProvisioning.toUpperCase()}` : '';
  const zoneTag = job.currentZone ? ` (${job.currentZone}${modeTag})` : '';
  els.bannerTitle.textContent = `${phaseTitle}: ${job.gameTitle || job.gameId}${zoneTag}`;

  const attempts = Array.isArray(job.attempts) ? job.attempts : [];
  const attemptsHtml = attempts
    .map((a) => {
      const icon =
        a.status === 'ready'
          ? '✓'
          : a.status === 'failed'
          ? '✗'
          : '…';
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

  els.bannerMessage.innerHTML =
    `<div>${escapeHtml(job.message || job.error || '')}</div>` +
    (attemptsHtml ? `<div class="attempt-log">${attemptsHtml}</div>` : '');

  if (els.bannerAction) {
    if (isRunning) {
      els.bannerAction.textContent = 'Cancel';
      els.bannerAction.classList.remove('hidden');
      els.bannerAction.onclick = async () => {
        await fetch(`/api/dispatch/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' }).catch(() => {});
        stopJobPolling();
        state.pendingDispatch = null;
        els.banner.classList.add('hidden');
        showToast('GPU launch cancelled.');
        fetchExperiences();
      };
    } else if (isFailed) {
      els.bannerAction.textContent = 'Dismiss';
      els.bannerAction.classList.remove('hidden');
      els.bannerAction.onclick = () => {
        state.pendingDispatch = null;
        els.banner.classList.add('hidden');
      };
    } else {
      els.bannerAction.classList.add('hidden');
    }
  }
}

function stopJobPolling() {
  if (state.jobPollTimer) {
    clearInterval(state.jobPollTimer);
    state.jobPollTimer = null;
  }
}

function startJobPolling(jobId, experience) {
  stopJobPolling();
  const poll = async () => {
    if (!state.pendingDispatch || state.pendingDispatch.jobId !== jobId) {
      stopJobPolling();
      return;
    }
    try {
      const res = await fetch(`/api/dispatch/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const job = data.job;
      if (!job) return;
      state.pendingDispatch.job = job;
      renderColdStartBanner(job);

      if (job.state === 'ready' && job.streamerId) {
        stopJobPolling();
        showToast(`"${experience.title}" is live in ${job.currentZone}! Connecting...`);
        openPlayer(experience, {
          reservationId: job.reservationId || null,
          streamerId: job.streamerId,
          node: job.node || null,
        });
      } else if (job.state === 'failed' || job.state === 'cancelled') {
        stopJobPolling();
        if (job.state === 'failed') {
          showToast(job.error || 'No GPU capacity available across regions.');
        }
        fetchExperiences();
      }
    } catch {
      // Ignore transient poll error
    }
  };
  poll();
  state.jobPollTimer = setInterval(poll, 2000);
}

async function dispatchAndPlay(experience) {
  if (!experience) return;

  // Ad-hoc external streamers not in Terraform catalog connect directly
  if (!experience.gcsUri && experience.streamerId && !experience.liveNode) {
    openPlayer(experience, { reservationId: null, streamerId: experience.streamerId, node: null });
    return;
  }

  if (state.dispatchBusyId) return;
  const expRegion = experience.region || state.selectedRegion || state.serverRegion;
  state.dispatchBusyId = `${experience.id}@${expRegion}`;
  renderCards();

  try {
    const regionOrder = getLatencyOrderedRegions(expRegion);
    const res = await fetch(`/api/experiences/${encodeURIComponent(experience.id)}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        region: expRegion,
        regionOrder,
        regionPings: state.regionPings,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || 'Could not allocate a GPU for this experience.');
      await fetchExperiences();
      return;
    }

    if (data.status === 'ready' && data.streamerId) {
      const gpuLabel = data.node?.poolLabel ? ` on ${data.node.poolLabel}` : '';
      showToast(`Assigned dedicated GPU${gpuLabel}. Connecting...`);
      openPlayer(experience, {
        reservationId: data.reservationId || null,
        streamerId: data.streamerId,
        node: data.node || null,
      });
      return;
    }

    if (data.status === 'cold_starting' && data.jobId) {
      state.pendingDispatch = {
        gameId: experience.id,
        region: expRegion,
        reservationId: data.reservationId || null,
        jobId: data.jobId,
        job: data.job || null,
      };
      if (data.job) renderColdStartBanner(data.job);
      startJobPolling(data.jobId, experience);
      showToast(`Starting on-demand GPU for ${experience.title}...`);
      return;
    }

    if (data.status === 'switching') {
      state.pendingDispatch = {
        gameId: experience.id,
        region: expRegion,
        reservationId: data.reservationId || null,
        nodeKey: data.node?.key || '',
        expectedStreamerId: data.expectedStreamerId || '',
        poolLabel: data.node?.poolLabel || '',
        overflow: Boolean(data.overflow),
      };
      restartPollingInterval();
      showToast(data.message || `Launching ${experience.title}...`);
      await fetchExperiences();
    }
  } catch (err) {
    showToast(`Dispatch error: ${err.message}`);
  } finally {
    state.dispatchBusyId = null;
    renderCards();
  }
}

function getRegionMeta(regionId) {
  return REGIONS.find((r) => r.id === regionId) || REGIONS[0];
}

function getExperiencesInRegion(regionId) {
  return state.experiences.filter((item) => (item.region || state.serverRegion) === regionId);
}

function getPingClass(ms) {
  if (typeof ms !== 'number') return 'region-ping--muted';
  if (ms <= 90) return 'region-ping--good';
  if (ms <= 170) return 'region-ping--warn';
  return 'region-ping--bad';
}

function getLowestPingRegion(onlyWithServers = false) {
  let best = null;
  for (const region of REGIONS) {
    if (onlyWithServers && getExperiencesInRegion(region.id).length === 0) continue;
    const ms = state.regionPings[region.id];
    if (typeof ms === 'number' && (!best || ms < best.ms)) {
      best = { region, ms };
    }
  }
  return best;
}

function getPoolsInRegion(regionId) {
  return (state.pools || []).filter((p) => (p.region || state.serverRegion) === regionId);
}

function renderPoolStrip() {
  if (!els.poolStrip) return;
  const regionPools = getPoolsInRegion(state.selectedRegion);
  if (regionPools.length === 0) {
    els.poolStrip.classList.add('hidden');
    els.poolStrip.innerHTML = '';
    return;
  }

  els.poolStrip.classList.remove('hidden');
  const chipsHtml = regionPools
    .map((pool) => {
      const chipClass =
        pool.onlineNodes === 0
          ? 'pool-chip--offline'
          : pool.freeNodes > 0
          ? 'pool-chip--free'
          : 'pool-chip--busy';
      const dotClass =
        pool.onlineNodes === 0
          ? ''
          : pool.freeNodes > 0
          ? 'dot--live'
          : 'dot--warn';
      const countText =
        pool.onlineNodes === 0
          ? `0/${pool.totalNodes} offline`
          : pool.switchingNodes > 0 && pool.freeNodes === 0
          ? 'switching'
          : `${pool.freeNodes}/${pool.onlineNodes} free`;
      const tooltip = (pool.nodes || [])
        .map((n) => `${n.name} (${n.machineType}, ${n.zone}): ${n.status}${n.activeGameId ? ` · ${n.activeGameId}` : ''}`)
        .join('\n');
      return `
        <div class="pool-chip ${chipClass}" title="${escapeHtml(tooltip)}">
          <span class="dot ${dotClass}"></span>
          <strong>${escapeHtml(pool.label)}</strong>
          <span class="pool-chip-meta">${escapeHtml(pool.machineType)}</span>
          <span class="pool-chip-count">${escapeHtml(countText)}</span>
        </div>`;
    })
    .join('');

  els.poolStrip.innerHTML = `<span class="pool-strip-label">GPU Pools · 1:1 Dispatch</span>${chipsHtml}`;
}

function renderRegionSelector() {
  if (!els.regionGrid) return;

  const lowestOverall = getLowestPingRegion(false);
  const bestAvailable = getLowestPingRegion(true);
  const fallbackRegion = bestAvailable ? bestAvailable.region : getRegionMeta(state.serverRegion);

  if (els.regionBestSummary) {
    if (state.pingInProgress && !lowestOverall) {
      els.regionBestSummary.textContent = 'Measuring ping across regions...';
    } else if (lowestOverall) {
      const lowestLabel = `${lowestOverall.region.area} · ${lowestOverall.region.name} (${lowestOverall.ms} ms)`;
      if (bestAvailable && bestAvailable.region.id === lowestOverall.region.id) {
        els.regionBestSummary.textContent = `Lowest ping & active: ${lowestLabel}`;
      } else {
        const activeMs = state.regionPings[fallbackRegion.id];
        const activePingText = typeof activeMs === 'number' ? ` (${activeMs} ms)` : '';
        els.regionBestSummary.textContent = `Lowest ping: ${lowestLabel} · Best active: ${fallbackRegion.area} · ${fallbackRegion.name}${activePingText}`;
      }
    } else {
      els.regionBestSummary.textContent = `Active regions: ${REGIONS.filter((r) => getExperiencesInRegion(r.id).length > 0 || getPoolsInRegion(r.id).length > 0)
        .map((r) => `${r.area} · ${r.name}`)
        .join(', ') || `${fallbackRegion.area} · ${fallbackRegion.name}`}`;
    }
  }

  els.regionGrid.innerHTML = REGIONS.map((region) => {
    const count = getExperiencesInRegion(region.id).length;
    const regionPools = getPoolsInRegion(region.id);
    const hasServers = count > 0 || regionPools.length > 0;
    const isSelected = state.selectedRegion === region.id;
    const isLowest = lowestOverall && lowestOverall.region.id === region.id;
    const ms = state.regionPings[region.id];
    const pingLabel =
      typeof ms === 'number'
        ? `${ms} ms`
        : state.pingInProgress
        ? 'Testing...'
        : '—';

    const poolCountSuffix =
      regionPools.length > 0
        ? ` · ${regionPools.length} pool${regionPools.length === 1 ? '' : 's'}`
        : '';

    const statusBadge = hasServers
      ? `<span class="region-status-badge region-status-badge--online">${count} active${escapeHtml(poolCountSuffix)}</span>`
      : '<span class="region-status-badge region-status-badge--empty">Empty</span>';

    return `
      <button
        type="button"
        role="tab"
        aria-selected="${isSelected ? 'true' : 'false'}"
        class="region-card ${isSelected ? 'active' : ''} ${hasServers ? '' : 'region-card--empty'}"
        data-region="${escapeHtml(region.id)}"
      >
        <div class="region-card-top">
          <span class="region-area-tag">${escapeHtml(region.area)}${isLowest ? ' <span class="region-best-pill">Best Ping</span>' : ''}</span>
          <span class="region-ping ${getPingClass(ms)}">${escapeHtml(pingLabel)}</span>
        </div>
        <div class="region-card-name">${escapeHtml(region.name)}</div>
        <div class="region-card-meta">
          <span>${escapeHtml(region.gcpRegion)}</span>
          ${statusBadge}
        </div>
      </button>`;
  }).join('');

  els.regionGrid.querySelectorAll('[data-region]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.userPickedRegion = true;
      state.selectedRegion = btn.dataset.region;
      renderRegionSelector();
      renderPoolStrip();
      updateLibrarySubtitle();
      syncGenreFilters(getExperiencesInRegion(state.selectedRegion));
      renderCards();
    });
  });

  renderPoolStrip();
}

async function pingSingleRegion(region) {
  const mode = region.sameOrigin ? 'same-origin' : 'no-cors';
  const makeUrl = () => {
    const sep = region.pingUrl.includes('?') ? '&' : '?';
    return `${region.pingUrl}${sep}_ping=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  };

  try {
    await fetch(makeUrl(), {
      method: 'GET',
      mode,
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
        mode,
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
  if (els.regionRetestBtn) els.regionRetestBtn.disabled = true;
  renderRegionSelector();

  await Promise.all(
    REGIONS.map(async (region) => {
      const ms = await pingSingleRegion(region);
      if (typeof ms === 'number') {
        state.regionPings[region.id] = ms;
        renderRegionSelector();
      }
    })
  );

  state.pingInProgress = false;
  if (els.regionRetestBtn) els.regionRetestBtn.disabled = false;
  if (!state.userPickedRegion) {
    const best = getLowestPingRegion(true) || getLowestPingRegion(false);
    if (best && best.region.id !== state.selectedRegion) {
      state.selectedRegion = best.region.id;
      updateLibrarySubtitle();
      syncGenreFilters(getExperiencesInRegion(state.selectedRegion));
      renderCards();
    }
  }
  renderRegionSelector();
}

function updateLibrarySubtitle() {
  const region = getRegionMeta(state.selectedRegion);
  const inRegion = getExperiencesInRegion(state.selectedRegion);
  const liveCount = inRegion.filter((item) => item.status === 'live').length;
  const ms = state.regionPings[region.id];
  const pingSuffix = typeof ms === 'number' ? ` · ${ms} ms` : '';

  if (inRegion.length === 0) {
    els.librarySubtitle.textContent = `${region.area} · ${region.name} (${region.gcpRegion}${pingSuffix}) · No servers deployed yet`;
  } else {
    const regionPools = getPoolsInRegion(state.selectedRegion);
    const regionFree = regionPools.reduce((sum, p) => sum + (p.freeNodes || 0), 0);
    const regionOnline = regionPools.reduce((sum, p) => sum + (p.onlineNodes || 0), 0);
    const regionTotal = regionPools.reduce((sum, p) => sum + (p.totalNodes || 0), 0);
    const capacitySuffix =
      regionTotal > 0 ? ` · ${regionFree}/${regionOnline} GPUs free` : '';
    els.librarySubtitle.textContent = `${region.area} · ${region.name} (${region.gcpRegion}${pingSuffix}) · ${inRegion.length} experience${inRegion.length === 1 ? '' : 's'} · ${liveCount} instant-play${capacitySuffix}`;
  }
}

function renderStatusHeader(data) {
  const { summary, user, portalTitle, serverRegion } = data;
  if (portalTitle) {
    document.title = portalTitle;
    if (els.portalTitle) els.portalTitle.textContent = portalTitle;
  }
  if (serverRegion) {
    state.serverRegion = serverRegion;
  }

  if (user?.email) {
    els.userEmail.textContent = user.email;
    els.userAvatar.textContent = user.email[0].toUpperCase();
  }
  if (els.adminLink) {
    els.adminLink.classList.toggle('hidden', !Boolean(user?.isAdmin));
  }

  const totalNodes = summary.totalNodes ?? 0;
  const onlineNodes = summary.onlineNodes ?? 0;
  const freeNodes = summary.freeNodes ?? 0;
  const switchingNodes = summary.switchingNodes ?? 0;

  els.gpuPill.className = 'status-pill';
  const poolNames = state.pools.map((p) => p.id.toUpperCase()).join(' + ');

  if (onlineNodes > 0 && freeNodes > 0) {
    els.gpuPill.classList.add('status-pill--live');
    els.gpuPillText.textContent =
      totalNodes > 1
        ? `${freeNodes}/${onlineNodes} GPUs Free${poolNames ? ` · ${poolNames}` : ''}`
        : summary.gpuName
        ? `GPU Free · ${summary.gpuName}`
        : '1/1 GPU Free';
  } else if (switchingNodes > 0 || summary.switchingTo) {
    els.gpuPill.classList.add('status-pill--warn');
    els.gpuPillText.textContent = 'Launching on GPU...';
  } else if (onlineNodes > 0 && freeNodes === 0) {
    els.gpuPill.classList.add('status-pill--warn');
    els.gpuPillText.textContent = `0/${onlineNodes} GPUs Free · All Busy`;
  } else {
    els.gpuPill.classList.add('status-pill--muted');
    els.gpuPillText.textContent = totalNodes > 1 ? 'All GPUs Offline' : 'GPU VM Offline';
  }

  if (state.nodes.length > 0) {
    els.gpuPill.title = state.nodes
      .map((n) => `${n.name} (${n.poolLabel}): ${n.status}${n.activeGameId ? ` · ${n.activeGameId}` : ''}`)
      .join('\n');
  }

  renderRegionSelector();
  updateLibrarySubtitle();

  if (state.pendingDispatch?.job) {
    renderColdStartBanner(state.pendingDispatch.job);
    return;
  }

  const activeSwitchId = state.pendingDispatch?.gameId || summary.switchingTo;
  if (activeSwitchId) {
    const target = state.experiences.find((item) => item.id === activeSwitchId);
    const poolHint = state.pendingDispatch?.poolLabel || summary.switchingPoolLabel || '';
    els.banner.classList.remove('hidden');
    els.bannerSpinner.classList.remove('hidden');
    els.bannerTitle.textContent = `Loading ${target ? target.title : activeSwitchId}${poolHint ? ` on ${poolHint}` : ''}`;
    els.bannerMessage.textContent = summary.statusMessage || 'Downloading package from GCS and starting Unreal Engine...';
    els.bannerAction.classList.add('hidden');
  } else {
    els.banner.classList.add('hidden');
  }
}

function syncGenreFilters(experiences) {
  const genres = [...new Set(experiences.map((item) => item.genre).filter(Boolean))];
  const baseButtons = [
    { key: 'all', label: 'All Experiences' },
    { key: 'live', label: 'Live Now' },
    { key: 'available', label: 'Ready to Launch' },
    ...genres.map((g) => ({ key: `genre:${g}`, label: g })),
  ];

  els.filterBar.innerHTML = baseButtons
    .map(
      (b) =>
        `<button class="chip ${state.filter === b.key ? 'active' : ''}" data-filter="${escapeHtml(b.key)}">${escapeHtml(b.label)}</button>`
    )
    .join('');

  els.filterBar.querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      renderCards();
      syncGenreFilters(getExperiencesInRegion(state.selectedRegion));
    });
  });
}

function filteredExperiences() {
  const q = state.search.trim().toLowerCase();
  return getExperiencesInRegion(state.selectedRegion).filter((item) => {
    if (state.filter === 'live' && item.status !== 'live') return false;
    if (state.filter === 'available' && item.status !== 'available' && item.status !== 'live') return false;
    if (state.filter.startsWith('genre:') && item.genre !== state.filter.slice(6)) return false;

    if (!q) return true;
    const haystack = [
      item.title,
      item.subtitle,
      item.description,
      item.genre,
      item.preferredPoolLabel,
      ...(item.tags || []),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

function statusBadgeHtml(experience) {
  switch (experience.status) {
    case 'live':
      return '<span class="badge badge--live"><span class="dot dot--live"></span>Live</span>';
    case 'switching':
      return '<span class="badge badge--switching">Launching...</span>';
    case 'available':
      return experience.willOverflowOnLaunch
        ? '<span class="badge badge--available">Overflow Ready</span>'
        : '<span class="badge badge--available">Ready</span>';
    case 'standby':
      return '<span class="badge badge--standby">Standby · On-Demand</span>';
    case 'busy':
      return '<span class="badge badge--busy">All GPUs Busy</span>';
    default:
      return '<span class="badge badge--offline">Offline</span>';
  }
}

function renderCards() {
  const inRegion = getExperiencesInRegion(state.selectedRegion);
  const list = filteredExperiences();
  if (list.length === 0) {
    els.experiencesGrid.innerHTML = '';
    els.emptyState.classList.remove('hidden');

    const region = getRegionMeta(state.selectedRegion);
    const activeRegion = getRegionMeta(state.serverRegion);
    if (inRegion.length === 0) {
      const ms = state.regionPings[region.id];
      const pingInfo = typeof ms === 'number' ? ` (measured ping: ${ms} ms)` : '';
      if (els.emptyTitle) {
        els.emptyTitle.textContent = `No experiences deployed in ${region.area} · ${region.name} yet`;
      }
      els.emptyReason.textContent = `This region is currently empty${pingInfo}. Switch to ${activeRegion.area} · ${activeRegion.name} to stream available experiences now.`;
      if (els.emptyActionBtn) {
        els.emptyActionBtn.textContent = `Switch to ${activeRegion.area} · ${activeRegion.name}`;
        els.emptyActionBtn.classList.remove('hidden');
      }
    } else {
      if (els.emptyTitle) {
        els.emptyTitle.textContent = 'No matching experiences found';
      }
      els.emptyReason.textContent = 'Try clearing your search filter or check that your GPU VMs are running.';
      if (els.emptyActionBtn) {
        els.emptyActionBtn.classList.add('hidden');
      }
    }
    return;
  }

  els.emptyState.classList.add('hidden');
  const themes = ['cyber', 'emerald', 'sunset', 'amber'];

  els.experiencesGrid.innerHTML = list
    .map((experience, idx) => {
      const theme = themes.includes(experience.theme) ? experience.theme : themes[idx % themes.length];
      const coverContent = experience.thumbnailUrl
        ? `<img src="${escapeHtml(experience.thumbnailUrl)}" alt="${escapeHtml(experience.title)}" loading="lazy" />`
        : `<div class="card-art card-art--${theme}">
             <div class="card-art-grid"></div>
           </div>`;

      const tagsHtml = (experience.tags || [])
        .slice(0, 4)
        .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
        .join('');

      const expRegion = experience.region || state.selectedRegion || state.serverRegion;
      const isDispatching = state.dispatchBusyId === `${experience.id}@${expRegion}`;
      let actionHtml = '<button class="btn btn-disabled" disabled>GPU VM Offline</button>';
      if (isDispatching) {
        actionHtml = '<button class="btn btn-disabled" disabled>Allocating GPU...</button>';
      } else if (experience.status === 'live') {
        actionHtml = `<button class="btn btn-primary" data-action="dispatch" data-id="${escapeHtml(experience.id)}" data-region="${escapeHtml(expRegion)}">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            Play Now
          </button>`;
      } else if (experience.status === 'switching') {
        actionHtml = '<button class="btn btn-disabled" disabled>Loading on GPU...</button>';
      } else if (experience.status === 'busy') {
        actionHtml = '<button class="btn btn-disabled" disabled>All GPUs Busy</button>';
      } else if (experience.canLaunch) {
        const launchLabel = experience.status === 'standby' ? 'Start &amp; Play' : 'Launch &amp; Play';
        actionHtml = `<button class="btn btn-secondary" data-action="dispatch" data-id="${escapeHtml(experience.id)}" data-region="${escapeHtml(expRegion)}">
            ${launchLabel}
          </button>`;
      }

      const cap = experience.eligibleCapacity || {};
      let footerMeta = 'Start GPU VM to stream';
      if (experience.status === 'live') {
        const nodeHint = experience.liveNode?.poolLabel || experience.preferredPoolLabel || 'Dedicated GPU';
        footerMeta = `Ready on ${nodeHint}`;
      } else if (experience.status === 'switching') {
        const targetPool = experience.switchingNode?.poolLabel || experience.preferredPoolLabel || 'GPU';
        footerMeta = `Starting on ${targetPool}...`;
      } else if (experience.status === 'available') {
        footerMeta = experience.willOverflowOnLaunch && experience.overflowPoolLabel
          ? `Overflow to ${experience.overflowPoolLabel}`
          : `${cap.free ?? 1} free GPU available`;
      } else if (experience.status === 'standby') {
        footerMeta = `${cap.total ?? 1} on-demand GPU zone${(cap.total ?? 1) === 1 ? '' : 's'} · auto-starts`;
      } else if (experience.status === 'busy') {
        footerMeta = `${cap.online ?? 0}/${cap.total ?? 0} GPUs in use (1:1)`;
      }

      const poolBadgeHtml = experience.preferredPoolLabel
        ? `<span class="pool-tag" title="Preferred GPU Pool${experience.allowPoolOverflow ? ' (overflow enabled)' : ' (strict)'}">${escapeHtml(experience.preferredPoolLabel)}</span>`
        : '';

      return `
        <article class="experience-card experience-card--${escapeHtml(experience.status)}">
          <div class="card-cover">
            <div class="cover-badges">
              ${statusBadgeHtml(experience)}
              <div class="spec-pills">
                <span class="spec-pill">${escapeHtml(experience.resolution)}</span>
                <span class="spec-pill">${escapeHtml(experience.codec)}</span>
              </div>
            </div>
            ${coverContent}
          </div>

          <div class="card-body">
            <div class="card-pool-row">
              <span class="card-genre">${escapeHtml(experience.genre)}</span>
              ${poolBadgeHtml}
            </div>
            <h3 class="card-title">${escapeHtml(experience.title)}</h3>
            ${experience.subtitle ? `<p class="card-subtitle">${escapeHtml(experience.subtitle)}</p>` : ''}
            <p class="card-desc">${escapeHtml(experience.description)}</p>
            ${tagsHtml ? `<div class="card-tags">${tagsHtml}</div>` : ''}

            <div class="card-footer">
              <span class="players-meta">${escapeHtml(footerMeta)}</span>
              ${actionHtml}
            </div>
          </div>
        </article>`;
    })
    .join('');

  els.experiencesGrid.querySelectorAll('[data-action="dispatch"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const experience = state.experiences.find(
        (item) => item.id === btn.dataset.id && (item.region || state.serverRegion) === btn.dataset.region
      );
      if (experience) dispatchAndPlay(experience);
    });
  });
}

function checkPendingDispatchReady() {
  if (!state.pendingDispatch || state.activePlayerExperience) return;
  const pending = state.pendingDispatch;
  const exp = state.experiences.find(
    (item) => item.id === pending.gameId && (!pending.region || (item.region || state.serverRegion) === pending.region)
  );
  if (!exp) return;

  // Prefer the exact GPU node we dispatched onto
  const targetNode = state.nodes.find((n) => n.key === pending.nodeKey);
  if (
    targetNode &&
    targetNode.streamerId &&
    targetNode.playersCount === 0 &&
    (targetNode.streamerId === pending.expectedStreamerId ||
      (targetNode.activeGameId === pending.gameId && targetNode.status !== 'switching'))
  ) {
    showToast(`"${exp.title}" is now live on ${targetNode.poolLabel}!`);
    openPlayer(exp, {
      reservationId: pending.reservationId,
      streamerId: targetNode.streamerId,
      node: targetNode,
    });
    return;
  }

  // Fallback: if the experience became live and ready on another free node
  if (exp.status === 'live' && exp.streamerId) {
    showToast(`"${exp.title}" is now live!`);
    openPlayer(exp, {
      reservationId: pending.reservationId,
      streamerId: exp.streamerId,
      node: exp.liveNode || null,
    });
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

    renderStatusHeader(data);
    renderLobby(data.lobby);
    syncGenreFilters(getExperiencesInRegion(state.selectedRegion));
    renderCards();
    checkPendingDispatchReady();
  } catch (err) {
    els.gpuPill.className = 'status-pill status-pill--muted';
    els.gpuPillText.textContent = 'Signalling unreachable';
    console.error('Failed to fetch /api/experiences:', err);
  }
}

function restartPollingInterval() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  const intervalMs = state.pendingDispatch ? 2500 : 5000;
  state.pollTimer = setInterval(() => {
    if (!state.activePlayerExperience) fetchExperiences();
  }, intervalMs);
}

els.searchInput.addEventListener('input', (e) => {
  state.search = e.target.value;
  renderCards();
});

els.regionRetestBtn?.addEventListener('click', () => {
  runRegionPingTests();
});

els.regionBestBtn?.addEventListener('click', () => {
  const bestAvailable = getLowestPingRegion(true);
  const targetId = bestAvailable ? bestAvailable.region.id : state.serverRegion;
  const target = getRegionMeta(targetId);
  state.selectedRegion = target.id;
  state.filter = 'all';
  renderRegionSelector();
  updateLibrarySubtitle();
  syncGenreFilters(getExperiencesInRegion(state.selectedRegion));
  renderCards();
  const ms = state.regionPings[target.id];
  showToast(`Selected ${target.area} · ${target.name}${typeof ms === 'number' ? ` (${ms} ms)` : ''}.`);
});

els.emptyActionBtn?.addEventListener('click', () => {
  state.selectedRegion = state.serverRegion;
  state.filter = 'all';
  renderRegionSelector();
  updateLibrarySubtitle();
  syncGenreFilters(getExperiencesInRegion(state.selectedRegion));
  renderCards();
});

els.refreshBtn.addEventListener('click', () => {
  fetchExperiences();
  showToast('Refreshed experience and GPU pool status.');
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
  if (state.pendingDispatch?.reservationId) {
    releaseReservation(state.pendingDispatch.reservationId, true);
  }
});

renderRegionSelector();
fetchExperiences();
runRegionPingTests();
restartPollingInterval();
