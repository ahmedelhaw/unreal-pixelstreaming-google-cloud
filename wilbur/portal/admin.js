import {
  browserOffsetAt,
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
} from './admin-model.js';
import { updateTopology } from './admin-topology.js';

const OVERVIEW_REFRESH_MS = 4000;
const ACTIVITY_REFRESH_MS = 20_000;

const els = {
  portalTitle: document.getElementById('admin-portal-title'),
  adminAvatar: document.getElementById('admin-avatar'),
  adminEmail: document.getElementById('admin-email'),
  liveStatus: document.getElementById('live-status'),
  lastUpdated: document.getElementById('last-updated'),
  autoRefreshCb: document.getElementById('auto-refresh-cb'),
  refreshBtn: document.getElementById('refresh-admin-btn'),
  tabs: [...document.querySelectorAll('.admin-tab')],
  opsAlert: document.getElementById('ops-alert'),
  panelPeople: document.getElementById('panel-people'),
  panelOperations: document.getElementById('panel-operations'),

  peopleTiles: document.getElementById('people-tiles'),
  nowCount: document.getElementById('now-count'),
  nowList: document.getElementById('now-list'),
  rangeSwitch: document.getElementById('range-switch'),
  chartTotals: document.getElementById('chart-totals'),
  chart: document.getElementById('activity-chart'),
  chartNote: document.getElementById('chart-note'),
  chartTbody: document.getElementById('chart-tbody'),
  peopleCount: document.getElementById('people-count'),
  peopleSubtitle: document.getElementById('people-subtitle'),
  peopleFilters: document.getElementById('people-filters'),
  peopleSearch: document.getElementById('people-search'),
  peopleTable: document.getElementById('people-table'),
  peopleTbody: document.getElementById('people-tbody'),
  feedFilters: document.getElementById('feed-filters'),
  feedList: document.getElementById('feed-list'),

  opsTiles: document.getElementById('ops-tiles'),
  nodeFilters: document.getElementById('node-filters'),
  syncAllIdleBtn: document.getElementById('sync-all-idle-btn'),
  nodesTbody: document.getElementById('nodes-tbody'),
  catalogTbody: document.getElementById('catalog-tbody'),
  systemGrid: document.getElementById('system-grid'),
  exportJsonBtn: document.getElementById('export-json-btn'),
  auditCountPill: document.getElementById('audit-count-pill'),
  auditFilter: document.getElementById('audit-filter'),
  auditSeverityChips: document.getElementById('audit-severity-chips'),
  auditTypeFilter: document.getElementById('audit-type-filter'),
  auditUserFilter: document.getElementById('audit-user-filter'),
  auditTimeFilter: document.getElementById('audit-time-filter'),
  auditResetBtn: document.getElementById('audit-reset-btn'),
  auditTable: document.getElementById('audit-table'),
  clearAuditBtn: document.getElementById('clear-audit-btn'),
  auditTbody: document.getElementById('audit-tbody'),

  confirmDialog: document.getElementById('confirm-dialog'),
  confirmTitle: document.getElementById('confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  confirmOk: document.getElementById('confirm-ok'),
  logsDialog: document.getElementById('node-logs-dialog'),
  logsTitle: document.getElementById('logs-dialog-title'),
  logsSubtitle: document.getElementById('logs-dialog-subtitle'),
  logsCloseBtn: document.getElementById('logs-close-btn'),
  logsSourceTabs: document.getElementById('logs-source-tabs'),
  logsLinesSelect: document.getElementById('logs-lines-select'),
  logsRefreshBtn: document.getElementById('logs-refresh-btn'),
  logsCopyBtn: document.getElementById('logs-copy-btn'),
  logsMeta: document.getElementById('logs-meta'),
  logsContent: document.getElementById('logs-content'),
  toast: document.getElementById('toast'),
};

let latestData = null; // /api/admin/overview: live state, refreshed every few seconds
let latestActivity = null; // /api/admin/activity: hourly history and the people feed
let refreshTimer = null;
let activityTimer = null;
let toastTimer = null;
let connectionLost = false;
const pendingSyncNodes = new Set();
const pendingSwitchNodes = new Set();
const pendingSyncGames = new Set();
let pendingSyncAll = false;

const ui = {
  tab: 'people',
  range: 'week',
  peopleFilter: 'all',
  peopleSort: { key: 'lastSeen', dir: 'desc' },
  expandedEmail: '',
  feedFilter: 'all',
  nodeFilter: 'running',
  switchChoice: new Map(), // server key -> experience picked in its "switch to" menu
};

// Only touch the DOM when the markup actually changed, so polling does not steal focus,
// collapse open menus or restart animations.
function setHtml(el, html) {
  if (!el || el.__renderedHtml === html) return;
  el.innerHTML = html;
  el.__renderedHtml = html;
}

function showToast(msg, variant = 'default') {
  els.toast.textContent = msg;
  els.toast.className = 'toast';
  if (variant === 'error') els.toast.classList.add('toast--error');
  else if (variant === 'warn') els.toast.classList.add('toast--warn');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), variant === 'error' ? 6000 : 4500);
}

function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function nodeStatusPill(status) {
  switch (status) {
    case 'ready':
      return '<span class="pill pill--live">Free · experience loaded</span>';
    case 'idle':
      return '<span class="pill pill--info">Free · nothing loaded</span>';
    case 'in_use':
      return '<span class="pill pill--warn">In use</span>';
    case 'reserved':
      return '<span class="pill pill--warn">Reserved</span>';
    case 'switching':
      return '<span class="pill pill--info">Loading</span>';
    default:
      return '<span class="pill pill--muted">Stopped</span>';
  }
}

const AUDIT_CATEGORIES = [
  { key: 'all', label: 'All', match: () => true },
  { key: 'error', label: 'Errors', tone: 'error', match: (e) => e.severity === 'error' },
  { key: 'warn', label: 'Warnings', tone: 'warn', match: (e) => e.severity === 'warn' },
  { key: 'admin', label: 'Admin', match: (e) => e.severity === 'admin' },
  { key: 'auth', label: 'Auth', match: (e) => e.severity === 'auth' },
  { key: 'stream', label: 'Streams', match: (e) => e.severity === 'stream' },
  { key: 'dispatch', label: 'Dispatch', match: (e) => e.severity === 'dispatch' },
  { key: 'system', label: 'Bridge & System', match: (e) => e.severity === 'bridge' || e.severity === 'info' || !e.severity },
];

const auditState = {
  severity: 'all',
  type: 'all',
  user: 'all',
  timeWindowSec: 0,
  sortBy: 'ts',
  sortDir: 'desc',
  lastTypeSig: '',
  lastUserSig: '',
};

function auditBadge(type, severity) {
  const map = {
    auth: 'pill--admin',
    dispatch: 'pill--info',
    stream: 'pill--live',
    bridge: 'pill--live',
    admin: 'pill--admin',
    warn: 'pill--warn',
    error: 'pill--danger',
  };
  const cls = map[severity] || 'pill--muted';
  return `<span class="pill ${cls}">${esc(type)}</span>`;
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

function usersByEmail() {
  const map = new Map();
  for (const u of latestData?.users || []) map.set(u.email, u);
  return map;
}

// The gateway totals play time when a stream ends. Add streams still in progress so someone
// playing right now does not show as "0s".
function peopleWithLiveTime() {
  const liveSec = new Map();
  for (const s of latestData?.activeSessions || []) {
    liveSec.set(s.email, (liveSec.get(s.email) || 0) + (Number(s.durationSec) || 0));
  }
  return (latestData?.users || []).map((u) =>
    liveSec.has(u.email) ? { ...u, totalStreamSeconds: (u.totalStreamSeconds || 0) + liveSec.get(u.email) } : u
  );
}

function nameOf(email, map) {
  const known = map.get(email);
  if (known) return displayNameOf(known);
  const e = String(email || '');
  if (e.startsWith('guest-') && e.endsWith('@public')) return `Guest-${e.slice(6, 10).toUpperCase()}`;
  return displayNameOf({ email: e }) || 'Someone';
}

function personHtml(user, { showSub = true } = {}) {
  const name = displayNameOf(user) || 'Someone';
  const sub = user.isGuest ? 'Guest' : user.email;
  return `
    <span class="person">
      <span class="avatar avatar--${esc(user.presence || 'offline')}" aria-hidden="true">${esc((name[0] || '?').toUpperCase())}</span>
      <span class="person-text">
        <span class="person-name">${esc(name)}${user.isAdmin ? ' <span class="pill pill--admin">Admin</span>' : ''}</span>
        ${showSub && sub && sub !== name ? `<span class="person-sub">${esc(sub)}</span>` : ''}
      </span>
    </span>`;
}

function tileHtml({ label, value, sub, tone = '' }) {
  return `
    <div class="tile ${tone ? `tile--${tone}` : ''}">
      <div class="tile-label">${esc(label)}</div>
      <div class="tile-value">${esc(value)}</div>
      <div class="tile-sub">${esc(sub)}</div>
    </div>`;
}

function renderPeopleTiles() {
  const summary = latestData.summary || {};
  const online = summary.onlineNowCount || 0;
  const playing = summary.playingNowCount || 0;
  const starting = summary.startingNowCount || 0;
  const browsing = Math.max(0, online - playing - starting);
  const onlineParts = [
    playing ? `${playing} playing` : '',
    starting ? `${starting} starting` : '',
    browsing ? `${browsing} browsing` : '',
  ].filter(Boolean);

  const today = latestActivity
    ? todayStats(latestActivity, { activeSessions: latestData.activeSessions || [] })
    : null;
  const live = (latestData.activeSessions || []).length;

  setHtml(
    els.peopleTiles,
    [
      tileHtml({
        label: 'Online now',
        value: String(online),
        sub: onlineParts.join(' · ') || 'Nobody is on the portal',
        tone: playing ? 'good' : '',
      }),
      tileHtml({
        label: 'Visitors today',
        value: today ? String(today.visitors) : '—',
        sub: today ? `${today.newPeople} new · ${plural(today.visits, 'visit')}` : 'Loading...',
      }),
      tileHtml({
        label: 'Play sessions today',
        value: today ? String(today.sessions) : '—',
        sub: today ? `by ${plural(today.players, 'person', 'people')}` : 'Loading...',
      }),
      tileHtml({
        label: 'Play time today',
        value: today ? formatPlayTime(today.playSec) : '—',
        sub: !today ? 'Loading...' : live ? `including ${plural(live, 'stream')} in progress` : 'since midnight',
      }),
    ].join('')
  );
}

function renderNow() {
  const now = Date.now();
  const online = sortPeople(
    (latestData.users || []).filter((u) => u.presence !== 'offline'),
    'status',
    'asc'
  );
  els.nowCount.textContent = `${online.length} online`;

  if (online.length === 0) {
    setHtml(els.nowList, '<li class="list-empty">Nobody is on the portal right now.</li>');
    return;
  }

  setHtml(
    els.nowList,
    online
      .map((u) => {
        const where = u.nowRegion ? ` · ${regionName(u.nowRegion)}` : '';
        const since = Date.parse(u.nowSince);
        const elapsed =
          (u.presence === 'playing' || u.presence === 'starting') && Number.isFinite(since)
            ? formatPlayTime((now - since) / 1000)
            : '';
        return `
          <li class="now-item now-item--${esc(u.presence)}">
            ${personHtml(u, { showSub: false })}
            <span class="now-what">${esc(presenceText(u, now) + where)}</span>
            <span class="now-time">${esc(elapsed)}</span>
          </li>`;
      })
      .join('')
  );
}

const RANGE_TEXT = { day: 'Last 24 hours', week: 'Last 7 days', month: 'Last 30 days' };

function renderChart() {
  els.rangeSwitch.querySelectorAll('[data-range]').forEach((btn) => {
    btn.setAttribute('aria-pressed', btn.dataset.range === ui.range ? 'true' : 'false');
  });

  if (!latestActivity) {
    els.chartTotals.textContent = 'Loading history...';
    return;
  }

  const s = summarizeActivity(latestActivity, { range: ui.range, offsetAt: browserOffsetAt });
  const peak = Math.max(0, ...s.buckets.map((b) => Math.max(b.visitors, b.players)));
  const max = niceMax(peak);
  const pct = (value) => Math.round((value / max) * 1000) / 10;
  // Label every Nth column so labels never crowd; fewer on narrow screens.
  const narrow = window.matchMedia('(max-width: 680px)').matches;
  const stride = s.unit === 'hour' ? 4 : s.buckets.length > 10 ? (narrow ? 10 : 5) : 1;
  const last = s.buckets.length - 1;

  const cols = s.buckets
    .map((b, i) => {
      const tip = b.recorded
        ? `${b.label}: ${plural(b.visitors, 'visitor')}, ${plural(b.players, 'player')}, ${plural(b.sessions, 'session')}, ${formatPlayTime(b.playSec)} played`
        : `${b.label}: not recorded (before the last restart)`;
      const showLabel = (last - i) % stride === 0;
      return `
        <div class="chart-col ${b.recorded ? '' : 'chart-col--none'}" title="${esc(tip)}">
          <div class="chart-bars">
            <span class="bar bar--visitors ${b.visitors ? 'bar--on' : ''}" style="height:${pct(b.visitors)}%"></span>
            <span class="bar bar--players ${b.players ? 'bar--on' : ''}" style="height:${pct(b.players)}%"></span>
          </div>
          <span class="chart-x ${showLabel ? '' : 'chart-x--hidden'}">${esc(b.label)}</span>
        </div>`;
    })
    .join('');

  setHtml(
    els.chart,
    `<div class="chart-y" aria-hidden="true"><span>${max}</span><span>${max / 2}</span><span>0</span></div>
     <div class="chart-plot">${cols}</div>`
  );

  const t = s.totals;
  const totalsText = `${RANGE_TEXT[ui.range]}: ${plural(t.visitors, 'visitor')} (${t.newPeople} new) · ${plural(t.players, 'player')} · ${plural(t.sessions, 'session')} · ${formatPlayTime(t.playSec)} played`;
  els.chartTotals.textContent = totalsText;
  els.chart.setAttribute('aria-label', `Visitors and players per ${s.unit}. ${totalsText}`);

  const recordedSince = s.startedAt ? formatDateTime(new Date(s.startedAt).toISOString()) : '';
  const storage = latestActivity.storage || {};
  els.chartNote.textContent = !recordedSince
    ? ''
    : storage.enabled && !storage.lastError
    ? `Recorded since ${recordedSince}. History is saved to your storage bucket, so it survives restarts; hourly figures are kept for 30 days.`
    : storage.enabled
    ? `Recorded since ${recordedSince}. History is not being saved right now, so anything new would be lost if the gateway restarted. See Operations for the reason.`
    : `Recorded since ${recordedSince}, when the gateway last restarted. History is kept in memory, so it starts again after each deploy.`;

  setHtml(
    els.chartTbody,
    [...s.buckets]
      .reverse()
      .map((b) =>
        b.recorded
          ? `<tr><td>${esc(b.label)}</td><td class="num">${b.visitors}</td><td class="num">${b.newPeople}</td><td class="num">${b.players}</td><td class="num">${b.sessions}</td><td class="num">${esc(formatPlayTime(b.playSec))}</td></tr>`
          : `<tr class="row-muted"><td>${esc(b.label)}</td><td class="num" colspan="5">Not recorded</td></tr>`
      )
      .join('')
  );
}

function presencePill(user) {
  switch (user.presence) {
    case 'playing':
      return '<span class="pill pill--live">Playing</span>';
    case 'starting':
      return '<span class="pill pill--info">Starting</span>';
    case 'online':
      return '<span class="pill pill--info">Online</span>';
    default:
      return '<span class="pill pill--muted">Offline</span>';
  }
}

function signInMethod(user) {
  if (user.isGuest) return 'Guest (no sign-in, identified by IP address)';
  if (user.iapAuthenticated) return 'Google account';
  if (latestData?.server?.publicMode && user.isAdmin) return 'Admin access token';
  return 'Not verified (local development)';
}

function shortEventText(event) {
  switch (event.kind) {
    case 'first_visit':
      return 'First visit';
    case 'visit':
      return 'Opened the portal';
    case 'play_end':
      return `Played ${event.title || 'an experience'} for ${formatPlayTime(event.durationSec)}`;
    default:
      return event.kind;
  }
}

function personDetailHtml(user) {
  const now = Date.now();
  const ips = user.uniqueIps || [];
  const ipText = ips.length > 5 ? `${ips.slice(0, 5).join(', ')} and ${ips.length - 5} more` : ips.join(', ');

  const facts = [
    { k: user.isGuest ? 'Identity' : 'Email', v: user.email },
    { k: 'Signs in with', v: signInMethod(user) },
    { k: 'First seen', v: formatDateTime(user.firstSeen) },
    { k: 'Last seen', v: user.presence === 'offline' ? formatDateTime(user.lastSeen) : 'Now' },
    { k: 'Portal visits', v: String(user.pageVisits || 0) },
    { k: 'Play requests', v: String(user.dispatchCount || 0) },
    { k: 'Browser', v: user.browser || '—', title: user.userAgent },
    { k: ips.length > 1 ? 'IP addresses' : 'IP address', v: ipText || '—', mono: true },
    user.iapSubject ? { k: 'Google account ID', v: user.iapSubject, mono: true } : null,
  ].filter(Boolean);

  const live = (latestData.activeSessions || [])
    .filter((s) => s.email === user.email)
    .map(
      (s) =>
        `<li><span class="pill pill--live">Now</span> ${esc(s.experienceTitle || 'Connecting')}${s.region ? ` · ${esc(regionName(s.region))}` : ''} · ${esc(formatPlayTime(s.durationSec))} so far</li>`
    );
  const past = (latestData.recentSessions || [])
    .filter((s) => s.email === user.email)
    .slice(0, 5)
    .map(
      (s) =>
        `<li>${esc(s.experienceTitle || 'Unknown experience')}${s.region ? ` · ${esc(regionName(s.region))}` : ''} · ${esc(formatPlayTime(s.durationSec))} <span class="muted">· ${esc(relativeTime(s.endedAt, now))}</span></li>`
    );
  const sessions = [...live, ...past];

  const events = (latestActivity?.events || [])
    .filter((e) => e.email === user.email)
    .slice(0, 6)
    .map((e) => `<li>${esc(shortEventText(e))} <span class="muted">· ${esc(relativeTime(e.ts, now))}</span></li>`);

  return `
    <div class="person-detail">
      <dl class="fact-grid">
        ${facts
          .map(
            (f) =>
              `<div class="fact"><dt>${esc(f.k)}</dt><dd class="${f.mono ? 'mono' : ''}"${f.title ? ` title="${esc(f.title)}"` : ''}>${esc(f.v)}</dd></div>`
          )
          .join('')}
      </dl>
      <div class="detail-cols">
        <div>
          <h3>Play sessions</h3>
          <ul class="detail-list">${sessions.join('') || '<li class="muted">Has not played yet.</li>'}</ul>
        </div>
        <div>
          <h3>Latest activity</h3>
          <ul class="detail-list">${events.join('') || '<li class="muted">Nothing recorded yet.</li>'}</ul>
        </div>
      </div>
    </div>`;
}

function renderPeopleTable() {
  const now = Date.now();
  const users = peopleWithLiveTime();
  const list = sortPeople(
    filterPeople(users, { query: els.peopleSearch.value, filter: ui.peopleFilter }),
    ui.peopleSort.key,
    ui.peopleSort.dir
  );

  els.peopleSubtitle.textContent = latestData.server?.historyStorage?.enabled
    ? 'Everyone seen in the last 90 days. Select a person for details.'
    : 'Everyone seen since the gateway last restarted. Select a person for details.';

  els.peopleCount.textContent =
    list.length === users.length
      ? plural(users.length, 'person', 'people')
      : `${list.length} of ${plural(users.length, 'person', 'people')}`;

  els.peopleFilters.querySelectorAll('[data-people-filter]').forEach((btn) => {
    const active = btn.dataset.peopleFilter === ui.peopleFilter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  els.peopleTable.querySelectorAll('[data-people-sort]').forEach((btn) => {
    const active = btn.dataset.peopleSort === ui.peopleSort.key;
    btn.classList.toggle('sort-btn--active', active);
    btn.closest('th')?.setAttribute('aria-sort', active ? (ui.peopleSort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    const ind = btn.querySelector('.sort-indicator');
    if (ind) ind.textContent = active ? (ui.peopleSort.dir === 'asc' ? '↑' : '↓') : '↕';
  });

  if (list.length === 0) {
    setHtml(
      els.peopleTbody,
      `<tr><td colspan="8" class="empty-cell">${users.length === 0 ? 'Nobody has visited yet.' : 'Nobody matches this search or filter.'}</td></tr>`
    );
    return;
  }

  setHtml(
    els.peopleTbody,
    list
      .map((u, i) => {
        const open = ui.expandedEmail === u.email;
        const doing =
          u.presence === 'playing' || u.presence === 'starting'
            ? `${u.nowTitle || ''}${u.nowRegion ? ` · ${regionName(u.nowRegion)}` : ''}`
            : '';
        const lastSeen = u.presence === 'offline' ? relativeTime(u.lastSeen, now) : 'Now';
        const detailId = `person-detail-${i}`;
        return `
          <tr class="person-row ${open ? 'person-row--open' : ''}" data-email="${esc(u.email)}">
            <td>${personHtml(u)}</td>
            <td>${presencePill(u)}${doing ? `<span class="muted-sub">${esc(doing)}</span>` : ''}</td>
            <td class="num">${u.pageVisits || 0}</td>
            <td class="num">${u.totalSessions || 0}</td>
            <td class="num">${esc(formatPlayTime(u.totalStreamSeconds))}</td>
            <td>${u.lastExperienceTitle ? esc(u.lastExperienceTitle) : '<span class="muted">Has not played</span>'}</td>
            <td title="${esc(formatDateTime(u.lastSeen))}">${esc(lastSeen)}</td>
            <td class="cell-toggle">
              <button type="button" class="row-toggle" aria-expanded="${open}" aria-controls="${detailId}" aria-label="${open ? 'Hide' : 'Show'} details for ${esc(displayNameOf(u))}">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
              </button>
            </td>
          </tr>
          ${open ? `<tr class="person-detail-row" id="${detailId}"><td colspan="8">${personDetailHtml(u)}</td></tr>` : ''}`;
      })
      .join('')
  );
}

function renderFeed() {
  els.feedFilters.querySelectorAll('[data-feed-filter]').forEach((btn) => {
    const active = btn.dataset.feedFilter === ui.feedFilter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  if (!latestActivity) {
    setHtml(els.feedList, '<li class="list-empty">Loading activity...</li>');
    return;
  }

  const now = Date.now();
  const map = usersByEmail();
  const events = (latestActivity.events || []).filter((e) => {
    if (ui.feedFilter === 'visits') return e.kind === 'visit' || e.kind === 'first_visit';
    if (ui.feedFilter === 'plays') return e.kind === 'play_end';
    return true;
  });

  if (events.length === 0) {
    setHtml(els.feedList, '<li class="list-empty">Nothing recorded yet.</li>');
    return;
  }

  setHtml(
    els.feedList,
    events
      .slice(0, 80)
      .map(
        (e) => `
        <li class="feed-item feed-item--${esc(e.kind)}">
          <span class="feed-dot" aria-hidden="true"></span>
          <span class="feed-text">${esc(describeEvent(e, (email) => nameOf(email, map)))}</span>
          <time class="feed-time" datetime="${esc(e.ts)}" title="${esc(formatDateTime(e.ts))}">${esc(relativeTime(e.ts, now))}</time>
        </li>`
      )
      .join('')
  );
}

function renderPeople() {
  if (!latestData) return;
  renderPeopleTiles();
  renderNow();
  renderChart();
  renderPeopleTable();
  renderFeed();
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

// Things an administrator should look at, shown as a badge on the Operations tab.
function opsAlerts(data) {
  const alerts = [];
  if (!data.server?.wilburReady) alerts.push('Signalling is not ready');
  const turn = data.topology?.turn || {};
  if (turn.configured) {
    const relays = turn.nodes?.length ? turn.nodes : [turn];
    const down = relays.filter((r) => !r.online).length;
    if (down > 0) alerts.push(`${plural(down, 'relay')} offline`);
  }
  const storage = data.server?.historyStorage;
  if (storage?.enabled && storage.lastError) alerts.push('History is not being saved');
  return alerts;
}

function renderOpsAlert() {
  const alerts = opsAlerts(latestData);
  els.opsAlert.classList.toggle('hidden', alerts.length === 0);
  els.opsAlert.textContent = alerts.length ? String(alerts.length) : '';
  els.opsAlert.title = alerts.join(' · ');
  const tab = els.opsAlert.closest('.admin-tab');
  if (alerts.length) tab?.setAttribute('aria-label', `Operations, ${plural(alerts.length, 'issue')}: ${alerts.join(', ')}`);
  else tab?.removeAttribute('aria-label');
}

function renderOpsTiles() {
  const { summary, server } = latestData;
  const turn = latestData.topology?.turn || {};
  const gw = latestData.topology?.gateway || {};

  let turnTile;
  if (!turn.configured) {
    turnTile = { label: 'Relays (TURN)', value: 'Not used', sub: 'Direct connections only (STUN)' };
  } else {
    const relays = turn.nodes?.length ? turn.nodes : [turn];
    const up = relays.filter((r) => r.online).length;
    turnTile = {
      label: 'Relays (TURN)',
      value: `${up} of ${relays.length} online`,
      sub: relays.map((r) => regionName(r.region) || r.zone || 'relay').join(' · '),
      tone: up === relays.length ? 'good' : 'warn',
    };
  }

  setHtml(
    els.opsTiles,
    [
      tileHtml({
        label: 'GPU servers',
        value: summary.onlineNodes > 0 ? `${summary.freeNodes} free of ${summary.onlineNodes}` : 'None running',
        sub:
          summary.onlineNodes > 0
            ? `${summary.totalNodes} configured · ${summary.busyNodes} in use · ${summary.switchingNodes} loading`
            : `${summary.totalNodes} configured · start on demand`,
        tone: summary.freeNodes > 0 ? 'good' : summary.onlineNodes > 0 ? 'warn' : '',
      }),
      tileHtml({
        label: 'Signalling',
        value: server.wilburReady ? 'Healthy' : 'Not ready',
        sub: `${plural(server.wilburStreamersCount, 'stream')} registered`,
        tone: server.wilburReady ? 'good' : 'warn',
      }),
      tileHtml(turnTile),
      tileHtml({
        label: 'Gateway',
        value: `Up ${formatPlayTime(server.uptimeSec)}`,
        sub: `${server.memoryMb.rss} MB memory${gw.revision ? ` · ${gw.revision}` : ''}`,
      }),
    ].join('')
  );
}

function renderNodes(data) {
  const nodes = data.nodes || [];
  const catalog = data.catalog || [];
  const running = nodes.filter((n) => n.online);
  const map = usersByEmail();

  setHtml(
    els.nodeFilters,
    [
      { key: 'running', label: `Running (${running.length})` },
      { key: 'all', label: `All (${nodes.length})` },
    ]
      .map(
        (c) =>
          `<button type="button" class="chip ${ui.nodeFilter === c.key ? 'active' : ''}" data-node-filter="${c.key}" aria-pressed="${ui.nodeFilter === c.key}">${esc(c.label)}</button>`
      )
      .join('')
  );

  // Do not rebuild the table under an open "switch to" menu.
  if (els.nodesTbody.contains(document.activeElement) && document.activeElement?.tagName === 'SELECT') return;

  if (nodes.length === 0) {
    setHtml(els.nodesTbody, '<tr><td colspan="5" class="empty-cell">No GPU servers are configured.</td></tr>');
    return;
  }

  const list =
    ui.nodeFilter === 'running'
      ? running
      : [...nodes].sort((a, b) => Number(b.online) - Number(a.online) || String(a.name).localeCompare(String(b.name)));

  if (list.length === 0) {
    setHtml(
      els.nodesTbody,
      `<tr><td colspan="5" class="empty-cell">No servers are running. One starts when a visitor presses Play.
        <button type="button" class="link-btn" data-node-filter="all">Show all ${nodes.length} servers</button></td></tr>`
    );
    return;
  }

  setHtml(
    els.nodesTbody,
    list
      .map((n) => {
        const busy = pendingSwitchNodes.has(n.key) || pendingSyncNodes.has(n.key);
        const choice = ui.switchChoice.get(n.key) || n.activeGameId || '';
        const optionsHtml = catalog
          .map((c) => `<option value="${esc(c.id)}" ${c.id === choice ? 'selected' : ''}>${esc(c.title)}</option>`)
          .join('');
        const runningGame = catalog.find((c) => c.id === n.activeGameId);
        const runningText = n.activeGameId
          ? runningGame?.title || n.activeGameId
          : n.switchingTo
          ? `Loading ${catalog.find((c) => c.id === n.switchingTo)?.title || n.switchingTo}`
          : 'Nothing';
        const r = n.reservation;
        return `
          <tr>
            <td>
              <strong>${esc(n.name)}</strong>
              <span class="muted-sub">${esc(n.poolLabel)} · ${esc(regionName(n.region))} (${esc(n.zone)})</span>
              <span class="muted-sub mono">${esc(n.machineType)}${n.gpuName ? ` · ${esc(n.gpuName)}` : ''}</span>
            </td>
            <td>
              ${nodeStatusPill(n.status)}
              ${n.playersCount > 0 ? `<span class="muted-sub">${plural(n.playersCount, 'viewer')}</span>` : ''}
              ${r ? `<span class="muted-sub">Held for ${esc(nameOf(r.userEmail, map))} · ${Number(r.expiresInSec) || 0}s left</span>` : ''}
            </td>
            <td>
              <strong>${esc(runningText)}</strong>
              ${n.streamerId ? `<span class="muted-sub mono">${esc(n.streamerId)}</span>` : ''}
            </td>
            <td>
              ${n.bridgeConnected ? '<span class="pill pill--live">Bridge connected</span>' : '<span class="pill pill--muted">Bridge offline</span>'}
              ${n.unrealConnected ? '<span class="pill pill--live">Unreal running</span>' : '<span class="pill pill--muted">Unreal idle</span>'}
              <span class="muted-sub">${esc(n.statusMessage || '—')}</span>
              ${n.lastSeen ? `<span class="muted-sub">Last heartbeat ${esc(formatTime(n.lastSeen))}</span>` : ''}
            </td>
            <td>
              <div class="node-actions">
                <span class="node-switch">
                  <select class="node-select" data-switch-select="${esc(n.key)}" aria-label="Experience to load on ${esc(n.name)}" ${!n.online || busy ? 'disabled' : ''}>
                    ${optionsHtml}
                  </select>
                  <button type="button" class="admin-action-btn admin-action-btn--sm" data-switch-btn="${esc(n.key)}" ${!n.online || busy ? 'disabled' : ''}>
                    ${pendingSwitchNodes.has(n.key) ? 'Loading...' : 'Load'}
                  </button>
                </span>
                <button
                  type="button"
                  class="admin-action-btn admin-action-btn--sm"
                  data-sync-node="${esc(n.key)}"
                  data-sync-viewers="${Number(n.playersCount) || 0}"
                  data-sync-reserved="${r ? '1' : '0'}"
                  data-sync-reserved-by="${esc(r?.userEmail || '')}"
                  ${!n.online || n.status === 'switching' || !n.activeGameId || busy ? 'disabled' : ''}
                  title="${
                    !n.activeGameId
                      ? 'Nothing is loaded on this server. Use Load first.'
                      : 'Check storage for a newer build and restart Unreal only if files changed'
                  }"
                >
                  ${pendingSyncNodes.has(n.key) ? 'Updating...' : 'Update build'}
                </button>
                <button
                  type="button"
                  class="admin-action-btn admin-action-btn--sm"
                  data-node-logs="${esc(n.key)}"
                  data-node-logs-name="${esc(n.name)}"
                  ${!n.online ? 'disabled' : ''}
                  title="Inspect read-only runner, crash, bridge and launcher logs from this GPU VM"
                >
                  Logs
                </button>
                ${
                  r
                    ? `<button type="button" class="admin-action-btn admin-action-btn--danger admin-action-btn--sm" data-node-release="${esc(n.key)}">Release hold</button>`
                    : ''
                }
              </div>
            </td>
          </tr>`;
      })
      .join('')
  );
}

function renderCatalog(data) {
  const catalog = data.catalog || [];
  if (catalog.length === 0) {
    setHtml(els.catalogTbody, '<tr><td colspan="5" class="empty-cell">No experiences are configured.</td></tr>');
    return;
  }

  setHtml(
    els.catalogTbody,
    catalog
      .map((c) => {
        const isSyncing = pendingSyncGames.has(c.id) || pendingSyncAll;
        return `
          <tr>
            <td>
              <strong>${esc(c.title)}</strong>
              <span class="muted-sub mono">${esc(c.id)}</span>
            </td>
            <td>
              ${c.syncMode === 'folder-rsync' ? '<span class="pill pill--live">Folder sync</span>' : '<span class="pill pill--info">Zip archive</span>'}
              <span class="muted-sub mono">${esc(c.gcsUri)}</span>
            </td>
            <td>
              <span>${esc(c.preferredPoolLabel)}</span>
              <span class="muted-sub">${c.allowPoolOverflow ? 'Other pools when busy' : 'This pool only'}</span>
            </td>
            <td><span class="mono">${esc(c.resolution)}</span><span class="muted-sub">${esc(c.codec)}</span></td>
            <td>
              <button type="button" class="admin-action-btn admin-action-btn--sm" data-sync-game="${esc(c.id)}" ${isSyncing ? 'disabled' : ''} title="Fetch the latest build onto idle servers running ${esc(c.title)}">
                ${pendingSyncGames.has(c.id) ? 'Updating...' : 'Update idle servers'}
              </button>
            </td>
          </tr>`;
      })
      .join('')
  );
}

function renderSystem(data) {
  const { server, auth, wilburStreamers } = data;
  const gw = data.topology?.gateway || {};
  const access = server.publicMode
    ? 'Public: anyone with the link, no sign-in'
    : auth.enforceIapHeader
    ? 'Google sign-in required (Cloud IAP)'
    : 'Sign-in not enforced (local development)';
  const streamersText =
    wilburStreamers && wilburStreamers.length > 0
      ? wilburStreamers.map((s) => `${s.id} (${plural((s.subscribers || []).length, 'viewer')})`).join(', ')
      : 'None';

  const storage = server.historyStorage || {};
  const historyText = !storage.enabled
    ? 'Not set up: history is kept in memory and starts again after each restart'
    : storage.lastError
    ? `${storage.uri} · not saving: ${storage.lastError}`
    : `${storage.uri} · ${storage.lastSavedAt ? `last saved ${formatTime(storage.lastSavedAt)}` : 'nothing to save yet'}`;

  const items = [
    { k: 'Access', v: access },
    { k: 'Administrators', v: (auth.adminEmails || []).join(', ') || 'None' },
    { k: 'Allowed emails', v: (auth.allowedEmails || []).join(', ') || 'No individual emails listed' },
    { k: 'Allowed domains', v: (auth.allowedDomains || []).join(', ') || 'No domains listed' },
    { k: 'Home region', v: `${regionName(server.region)} (${server.region})` },
    { k: 'Sharing', v: 'Each visitor gets a GPU server to themselves' },
    { k: 'Relay (TURN)', v: server.turnEndpoint, mono: true },
    { k: 'Builds bucket', v: server.buildsBucket || '—', mono: true },
    { k: 'Portal images', v: server.portalAssetsUri || 'Bundled with the gateway', mono: true },
    { k: 'History storage', v: historyText, mono: Boolean(storage.enabled) },
    { k: 'Gateway', v: `${gw.revision || 'local'} · Node ${server.nodeVersion} · started ${formatDateTime(server.startedAt)}` },
    { k: 'Registered streams', v: streamersText, mono: true },
  ];

  setHtml(
    els.systemGrid,
    items
      .map(
        (item) => `
        <div class="kv-item">
          <div class="kv-label">${esc(item.k)}</div>
          <div class="kv-value ${item.mono ? 'mono' : ''}">${esc(item.v)}</div>
        </div>`
      )
      .join('')
  );
}

function renderOperations() {
  if (!latestData) return;
  renderOpsTiles();
  renderNodes(latestData);
  renderCatalog(latestData);
  renderSystem(latestData);
  updateTopology(latestData);
  renderAuditLog(latestData);
}

function renderActiveTab() {
  if (!latestData) return;
  renderOpsAlert();
  if (ui.tab === 'operations') renderOperations();
  else renderPeople();
}

// ---------------------------------------------------------------------------
// Event log filters and sorting
// ---------------------------------------------------------------------------

function parseIpv4Sortable(ip) {
  const m = String(ip || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function compareAuditEvents(a, b, sortBy, sortDir) {
  const dir = sortDir === 'asc' ? 1 : -1;
  const tsA = Date.parse(a.ts) || 0;
  const tsB = Date.parse(b.ts) || 0;
  const idA = Number(a.id) || 0;
  const idB = Number(b.id) || 0;
  const timeTieBreak = () => (tsB - tsA) || (idB - idA);

  if (sortBy === 'ts') {
    const diff = tsA - tsB;
    return diff !== 0 ? diff * dir : (idA - idB) * dir;
  }

  if (sortBy === 'ip') {
    const ipA = (a.ip || '').trim();
    const ipB = (b.ip || '').trim();
    if (!ipA && !ipB) return timeTieBreak();
    if (!ipA) return 1;
    if (!ipB) return -1;
    const numA = parseIpv4Sortable(ipA);
    const numB = parseIpv4Sortable(ipB);
    if (numA !== null && numB !== null && numA !== numB) {
      return (numA - numB) * dir;
    }
    const cmp = ipA.localeCompare(ipB, undefined, { numeric: true, sensitivity: 'base' });
    return cmp !== 0 ? cmp * dir : timeTieBreak();
  }

  const getField = (item) => {
    if (sortBy === 'type') return String(item.type || '');
    if (sortBy === 'email') return String(item.email || 'system');
    return String(item.message || '');
  };
  const cmp = getField(a).localeCompare(getField(b), undefined, { numeric: true, sensitivity: 'base' });
  return cmp !== 0 ? cmp * dir : timeTieBreak();
}

function syncAuditFacetOptions(allEvents) {
  if (els.auditTypeFilter) {
    const types = [...new Set(allEvents.map((e) => e.type).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    if (auditState.type !== 'all' && !types.includes(auditState.type)) {
      types.push(auditState.type);
    }
    const sig = types.join('|');
    if (sig !== auditState.lastTypeSig) {
      auditState.lastTypeSig = sig;
      els.auditTypeFilter.innerHTML =
        '<option value="all">All events</option>' +
        types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
    }
    els.auditTypeFilter.value = auditState.type;
    els.auditTypeFilter.classList.toggle('audit-select--active', auditState.type !== 'all');
  }

  if (els.auditUserFilter) {
    const users = [...new Set(allEvents.map((e) => e.email || 'system'))].sort((a, b) => a.localeCompare(b));
    if (auditState.user !== 'all' && !users.includes(auditState.user)) {
      users.push(auditState.user);
    }
    const sig = users.join('|');
    if (sig !== auditState.lastUserSig) {
      auditState.lastUserSig = sig;
      els.auditUserFilter.innerHTML =
        '<option value="all">All users</option>' +
        users.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join('');
    }
    els.auditUserFilter.value = auditState.user;
    els.auditUserFilter.classList.toggle('audit-select--active', auditState.user !== 'all');
  }

  if (els.auditTimeFilter) {
    els.auditTimeFilter.value = String(auditState.timeWindowSec);
    els.auditTimeFilter.classList.toggle('audit-select--active', auditState.timeWindowSec > 0);
  }
}

function renderAuditSeverityChips(allEvents) {
  if (!els.auditSeverityChips) return;
  els.auditSeverityChips.innerHTML = AUDIT_CATEGORIES.map((cat) => {
    const count = cat.key === 'all' ? allEvents.length : allEvents.filter(cat.match).length;
    const isActive = auditState.severity === cat.key;
    const toneClass = cat.tone ? `audit-chip--${cat.tone}` : '';
    const countClass = count > 0 ? 'audit-chip-count audit-chip-count--nonzero' : 'audit-chip-count';
    return `
      <button
        type="button"
        class="audit-chip ${toneClass} ${isActive ? 'active' : ''}"
        data-audit-severity="${esc(cat.key)}"
        aria-pressed="${isActive ? 'true' : 'false'}"
      >
        <span>${esc(cat.label)}</span>
        <span class="${countClass}">${count}</span>
      </button>`;
  }).join('');

  els.auditSeverityChips.querySelectorAll('[data-audit-severity]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.auditSeverity;
      auditState.severity = auditState.severity === next && next !== 'all' ? 'all' : next;
      if (latestData) renderAuditLog(latestData);
    });
  });
}

function updateAuditSortHeaders() {
  if (!els.auditTable) return;
  els.auditTable.querySelectorAll('[data-audit-sort]').forEach((btn) => {
    const col = btn.dataset.auditSort;
    const isActive = auditState.sortBy === col;
    const th = btn.closest('th');
    btn.classList.toggle('sort-btn--active', isActive);
    if (th) {
      th.setAttribute('aria-sort', isActive ? (auditState.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    }
    const ind = btn.querySelector('.sort-indicator');
    if (ind) {
      ind.textContent = isActive ? (auditState.sortDir === 'asc' ? '↑' : '↓') : '↕';
    }
  });
}

function hasActiveAuditFilters() {
  return Boolean(
    (els.auditFilter?.value || '').trim() ||
    auditState.severity !== 'all' ||
    auditState.type !== 'all' ||
    auditState.user !== 'all' ||
    auditState.timeWindowSec > 0
  );
}

function renderAuditLog(data) {
  const allEvents = data.auditLog || [];
  const q = (els.auditFilter.value || '').trim().toLowerCase();
  const activeCat = AUDIT_CATEGORIES.find((c) => c.key === auditState.severity) || AUDIT_CATEGORIES[0];
  const cutoffMs = auditState.timeWindowSec > 0 ? Date.now() - auditState.timeWindowSec * 1000 : 0;

  renderAuditSeverityChips(allEvents);
  syncAuditFacetOptions(allEvents);
  updateAuditSortHeaders();

  const filtered = allEvents.filter((e) => {
    if (!activeCat.match(e)) return false;
    if (auditState.type !== 'all' && e.type !== auditState.type) return false;
    const principal = e.email || 'system';
    if (auditState.user !== 'all' && principal !== auditState.user) return false;
    if (cutoffMs > 0) {
      const tsMs = Date.parse(e.ts);
      if (Number.isNaN(tsMs) || tsMs < cutoffMs) return false;
    }
    if (!q) return true;
    return [e.type, e.severity, e.email, e.ip, e.message, JSON.stringify(e.meta || {})]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  const sorted = [...filtered].sort((a, b) => compareAuditEvents(a, b, auditState.sortBy, auditState.sortDir));

  const filtering = hasActiveAuditFilters();
  if (els.auditResetBtn) {
    els.auditResetBtn.classList.toggle('hidden', !filtering);
  }
  if (els.auditCountPill) {
    els.auditCountPill.textContent = filtering
      ? `${sorted.length} of ${allEvents.length} event${allEvents.length === 1 ? '' : 's'}`
      : `${allEvents.length} event${allEvents.length === 1 ? '' : 's'}`;
  }

  if (sorted.length === 0) {
    els.auditTbody.innerHTML =
      allEvents.length === 0
        ? '<tr><td colspan="5" class="empty-cell">No audit events recorded yet.</td></tr>'
        : '<tr><td colspan="5" class="empty-cell">No audit events match the active filters.</td></tr>';
    return;
  }

  els.auditTbody.innerHTML = sorted
    .map(
      (e) => `
      <tr>
        <td class="mono" title="${esc(e.ts)}">${formatTime(e.ts)}</td>
        <td>${auditBadge(e.type, e.severity)}</td>
        <td>${esc(e.email || 'system')}</td>
        <td class="mono">${esc(e.ip || '—')}</td>
        <td>${esc(e.message)}</td>
      </tr>`
    )
    .join('');
}

// ---------------------------------------------------------------------------
// Server actions
// ---------------------------------------------------------------------------

// In-page confirmation for destructive admin actions. Resolves true only when
// the confirm button is pressed; Esc, Cancel and Enter all resolve false.
function confirmDanger({ title, message, confirmLabel }) {
  const dlg = els.confirmDialog;
  if (!dlg || typeof dlg.showModal !== 'function') {
    return Promise.resolve(window.confirm(`${title}\n\n${message}`));
  }
  if (dlg.open) return Promise.resolve(false);
  els.confirmTitle.textContent = title;
  els.confirmMessage.textContent = message;
  els.confirmOk.textContent = confirmLabel;
  return new Promise((resolve) => {
    const onClose = () => {
      dlg.removeEventListener('close', onClose);
      resolve(dlg.returnValue === 'confirm');
    };
    dlg.addEventListener('close', onClose);
    dlg.returnValue = '';
    dlg.showModal();
  });
}

async function releaseNodeLease(nodeKey) {
  try {
    const res = await fetch(`/api/admin/nodes/${encodeURIComponent(nodeKey)}/release`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    showToast(`Released the hold on ${nodeKey}.`);
    await fetchOverview();
  } catch (err) {
    showToast(`Could not release the hold: ${err.message}`, 'error');
  }
}

async function promptForceSync(nodeKey, { viewers = 0, reserved = false, reservedBy = '' } = {}) {
  if (viewers > 0) {
    const who = viewers === 1 ? '1 viewer is' : `${viewers} viewers are`;
    return confirmDanger({
      title: `Update ${nodeKey} while it is in use?`,
      message: `${who} connected to this server. If a newer build is found, Unreal restarts and they are disconnected.`,
      confirmLabel: 'Update anyway',
    });
  }
  if (reserved) {
    const holder = reservedBy ? `${reservedBy} holds` : 'A viewer holds';
    return confirmDanger({
      title: `Release the hold and update ${nodeKey}?`,
      message: `${holder} this server while their experience starts. Updating now releases that hold.`,
      confirmLabel: 'Release and update',
    });
  }
  return true;
}

async function syncSingleNode(nodeKey, { viewers = 0, reserved = false, reservedBy = '' } = {}) {
  if (pendingSyncNodes.has(nodeKey) || pendingSwitchNodes.has(nodeKey)) return;

  let force = false;
  if (viewers > 0 || reserved) {
    const ok = await promptForceSync(nodeKey, { viewers, reserved, reservedBy });
    if (!ok) return;
    force = true;
  }

  pendingSyncNodes.add(nodeKey);
  if (latestData) renderNodes(latestData);

  try {
    const sendSync = async (isForced) => {
      const res = await fetch(`/api/admin/nodes/${encodeURIComponent(nodeKey)}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: isForced }),
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    };

    let { res, data } = await sendSync(force);

    // If the node became occupied or reserved since the last 4s poll, offer confirmation instead of failing dead-end.
    if (res.status === 409 && data.busy && !force && data.reason !== 'switching') {
      const ok = await promptForceSync(nodeKey, {
        viewers: Number(data.playersCount) || 0,
        reserved: data.reason === 'reserved' || Boolean(data.reservedBy),
        reservedBy: data.reservedBy || '',
      });
      if (!ok) return;
      ({ res, data } = await sendSync(true));
    }

    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    showToast(data.message || `Checking for a newer build on ${nodeKey}.`);
    await fetchOverview();
  } catch (err) {
    showToast(`Update failed: ${err.message}`, 'error');
  } finally {
    pendingSyncNodes.delete(nodeKey);
    if (latestData) renderNodes(latestData);
  }
}

async function syncFleet(gameId = '') {
  if (!gameId && pendingSyncAll) return;
  if (gameId && (pendingSyncGames.has(gameId) || pendingSyncAll)) return;

  if (gameId) {
    pendingSyncGames.add(gameId);
  } else {
    pendingSyncAll = true;
    if (els.syncAllIdleBtn) els.syncAllIdleBtn.disabled = true;
  }
  if (latestData) renderCatalog(latestData);

  try {
    const res = await fetch('/api/admin/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gameId ? { gameId } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    const hasFailed = Array.isArray(data.failed) && data.failed.length > 0;
    showToast(
      data.message || 'Checking for newer builds on idle servers.',
      hasFailed ? 'warn' : 'default'
    );
    await fetchOverview();
  } catch (err) {
    showToast(`Update failed: ${err.message}`, 'error');
  } finally {
    if (gameId) {
      pendingSyncGames.delete(gameId);
    } else {
      pendingSyncAll = false;
      if (els.syncAllIdleBtn) els.syncAllIdleBtn.disabled = false;
    }
    if (latestData) renderCatalog(latestData);
  }
}

async function forceSwitchNode(nodeKey, gameId) {
  if (pendingSwitchNodes.has(nodeKey) || pendingSyncNodes.has(nodeKey)) return;
  pendingSwitchNodes.add(nodeKey);
  if (latestData) renderNodes(latestData);

  try {
    const res = await fetch(`/api/admin/nodes/${encodeURIComponent(nodeKey)}/switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    showToast(data.message || `Loading ${gameId} on ${nodeKey}...`);
    await fetchOverview();
  } catch (err) {
    showToast(`Could not load the experience: ${err.message}`, 'error');
  } finally {
    pendingSwitchNodes.delete(nodeKey);
    if (latestData) renderNodes(latestData);
  }
}

// ---------------------------------------------------------------------------
// Loading, tabs and events
// ---------------------------------------------------------------------------

let sessionEnded = false;

function setLiveStatus(state, text) {
  els.liveStatus.className =
    state === 'live' ? 'status-pill status-pill--live' : state === 'error' ? 'status-pill status-pill--warn' : 'status-pill';
  els.lastUpdated.textContent = text;
}

function stopRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  if (activityTimer) clearInterval(activityTimer);
  refreshTimer = null;
  activityTimer = null;
}

function scheduleRefresh() {
  stopRefresh();
  if (els.autoRefreshCb.checked && !sessionEnded) {
    refreshTimer = setInterval(fetchOverview, OVERVIEW_REFRESH_MS);
    activityTimer = setInterval(fetchActivity, ACTIVITY_REFRESH_MS);
  }
}

function handleSignedOut() {
  if (sessionEnded) return;
  sessionEnded = true;
  stopRefresh();
  setLiveStatus('error', 'Signed out');
  showToast('Your admin session has ended. Reload the page to sign in again.', 'error');
}

async function fetchActivity() {
  if (sessionEnded) return;
  try {
    const res = await fetch('/api/admin/activity', { cache: 'no-store' });
    if (res.status === 401 || res.status === 403) return handleSignedOut();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    latestActivity = await res.json();
    if (ui.tab === 'people') renderPeople();
  } catch {
    // Keep showing the previous history; the overview poll reports connection problems.
  }
}

async function fetchOverview() {
  if (sessionEnded) return;
  try {
    const res = await fetch('/api/admin/overview', { cache: 'no-store' });
    if (res.status === 401 || res.status === 403) return handleSignedOut();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    latestData = data;
    connectionLost = false;

    if (data.portalTitle) {
      document.title = `Admin · ${data.portalTitle}`;
      els.portalTitle.textContent = data.portalTitle;
    }
    if (data.user?.email) {
      els.adminEmail.textContent = data.user.email;
      els.adminAvatar.textContent = data.user.email[0].toUpperCase();
    }
    setLiveStatus(
      els.autoRefreshCb.checked ? 'live' : 'paused',
      `${els.autoRefreshCb.checked ? 'Updated' : 'Paused at'} ${formatTime(data.generatedAt)}`
    );
    renderActiveTab();
  } catch (err) {
    setLiveStatus('error', 'Connection problem');
    if (!connectionLost) {
      connectionLost = true;
      showToast(`Could not load admin data: ${err.message}`, 'error');
    }
  }
}

function selectTab(tab, { focus = false } = {}) {
  ui.tab = tab === 'operations' ? 'operations' : 'people';
  for (const btn of els.tabs) {
    const selected = btn.dataset.tab === ui.tab;
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    btn.tabIndex = selected ? 0 : -1;
    if (selected && focus) btn.focus();
  }
  els.panelPeople.hidden = ui.tab !== 'people';
  els.panelOperations.hidden = ui.tab !== 'operations';
  if (location.hash !== `#${ui.tab}`) history.replaceState(null, '', `#${ui.tab}`);
  renderActiveTab();
}

for (const btn of els.tabs) {
  btn.addEventListener('click', () => selectTab(btn.dataset.tab));
  btn.addEventListener('keydown', (e) => {
    const i = els.tabs.indexOf(btn);
    let next = -1;
    if (e.key === 'ArrowRight') next = (i + 1) % els.tabs.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + els.tabs.length) % els.tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = els.tabs.length - 1;
    if (next < 0) return;
    e.preventDefault();
    selectTab(els.tabs[next].dataset.tab, { focus: true });
  });
}
window.addEventListener('hashchange', () => {
  const wanted = location.hash === '#operations' ? 'operations' : 'people';
  if (wanted !== ui.tab) selectTab(wanted);
});

els.autoRefreshCb.addEventListener('change', () => {
  scheduleRefresh();
  if (els.autoRefreshCb.checked) {
    fetchOverview();
    fetchActivity();
  } else if (latestData) {
    setLiveStatus('paused', `Paused at ${formatTime(latestData.generatedAt)}`);
  }
});
els.refreshBtn.addEventListener('click', () => {
  fetchOverview();
  fetchActivity();
  showToast('Refreshed.');
});

// People
els.rangeSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-range]');
  if (!btn) return;
  ui.range = btn.dataset.range;
  renderChart();
});
els.peopleFilters.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-people-filter]');
  if (!btn || !latestData) return;
  ui.peopleFilter = btn.dataset.peopleFilter;
  renderPeopleTable();
});
els.peopleSearch.addEventListener('input', () => {
  if (latestData) renderPeopleTable();
});
els.peopleTable.querySelector('thead').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-people-sort]');
  if (!btn || !latestData) return;
  const key = btn.dataset.peopleSort;
  if (ui.peopleSort.key === key) {
    ui.peopleSort.dir = ui.peopleSort.dir === 'asc' ? 'desc' : 'asc';
  } else {
    // Text and status columns start A to Z / most active first; numbers and dates start highest first.
    ui.peopleSort = { key, dir: key === 'name' || key === 'lastPlayed' || key === 'status' ? 'asc' : 'desc' };
  }
  renderPeopleTable();
});
els.peopleTbody.addEventListener('click', (e) => {
  const row = e.target.closest('tr.person-row');
  if (!row || !latestData) return;
  // Selecting text in a row (to copy an email) should not toggle it.
  if (!e.target.closest('.row-toggle') && String(window.getSelection?.() || '').length > 0) return;
  const email = row.dataset.email;
  const fromButton = Boolean(e.target.closest('.row-toggle'));
  ui.expandedEmail = ui.expandedEmail === email ? '' : email;
  renderPeopleTable();
  if (fromButton) {
    els.peopleTbody.querySelector(`tr.person-row[data-email="${CSS.escape(email)}"] .row-toggle`)?.focus();
  }
});
els.feedFilters.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-feed-filter]');
  if (!btn) return;
  ui.feedFilter = btn.dataset.feedFilter;
  renderFeed();
});

// Operations
function onNodeFilterClick(e) {
  const btn = e.target.closest('[data-node-filter]');
  if (!btn || !latestData) return false;
  ui.nodeFilter = btn.dataset.nodeFilter;
  renderNodes(latestData);
  return true;
}
els.nodeFilters.addEventListener('click', onNodeFilterClick);
els.nodesTbody.addEventListener('change', (e) => {
  const sel = e.target.closest('[data-switch-select]');
  if (sel) ui.switchChoice.set(sel.dataset.switchSelect, sel.value);
});
const logsState = {
  nodeKey: '',
  nodeName: '',
  source: 'runner',
  lines: 250,
  lastContent: '',
};

function updateLogsSourceTabs(sources = null) {
  if (!els.logsSourceTabs) return;
  const availMap = new Map(Array.isArray(sources) ? sources.map((s) => [s.id, Boolean(s.available)]) : []);
  els.logsSourceTabs.querySelectorAll('[data-log-source]').forEach((btn) => {
    const src = btn.dataset.logSource;
    const active = src === logsState.source;
    btn.classList.toggle('chip--active', active);
    btn.setAttribute('aria-selected', String(active));
    if (availMap.has(src)) {
      btn.classList.toggle('chip--muted', !availMap.get(src));
    }
  });
}

async function fetchNodeLogs() {
  if (!logsState.nodeKey || !els.logsDialog) return;
  els.logsRefreshBtn.disabled = true;
  els.logsMeta.textContent = 'Loading...';
  els.logsContent.textContent = 'Fetching logs from GPU VM...';
  try {
    const url = `/api/admin/nodes/${encodeURIComponent(logsState.nodeKey)}/logs?source=${encodeURIComponent(logsState.source)}&lines=${logsState.lines}`;
    const res = await fetch(url, { cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      logsState.lastContent = '';
      els.logsMeta.textContent = `Error (${res.status})`;
      els.logsContent.textContent = data.error || `Failed to load logs (HTTP ${res.status}).`;
      if (data.sources) updateLogsSourceTabs(data.sources);
      return;
    }
    if (data.sources) updateLogsSourceTabs(data.sources);
    const metaParts = [];
    if (data.path) metaParts.push(data.path);
    if (typeof data.sizeBytes === 'number' && data.sizeBytes > 0) {
      metaParts.push(`${(data.sizeBytes / 1024).toFixed(1)} KiB`);
    }
    if (data.updatedAt) metaParts.push(`Updated ${formatTime(data.updatedAt)}`);
    if (data.truncated) metaParts.push(`Showing tail (${data.lines} lines max)`);
    els.logsMeta.textContent = metaParts.join(' · ') || 'Read-only view';

    const content = data.content || '';
    logsState.lastContent = content;
    if (!data.exists) {
      els.logsContent.textContent = `No log file found yet for "${logsState.source}"${data.path ? ` (${data.path})` : ''}.`;
    } else if (!content.trim()) {
      els.logsContent.textContent = '(Log file is empty.)';
    } else {
      els.logsContent.textContent = content;
      els.logsContent.scrollTop = els.logsContent.scrollHeight;
    }
  } catch (err) {
    logsState.lastContent = '';
    els.logsMeta.textContent = 'Request failed';
    els.logsContent.textContent = err.message || 'Could not reach gateway.';
  } finally {
    els.logsRefreshBtn.disabled = false;
  }
}

function openNodeLogs(nodeKey, nodeName) {
  if (!els.logsDialog) return;
  logsState.nodeKey = nodeKey;
  logsState.nodeName = nodeName || nodeKey;
  logsState.source = 'runner';
  logsState.lines = Number(els.logsLinesSelect?.value) || 250;
  els.logsTitle.textContent = `Logs · ${logsState.nodeName}`;
  els.logsSubtitle.textContent = `Read-only logs from ${nodeKey} (over private VPC bridge)`;
  updateLogsSourceTabs();
  if (!els.logsDialog.open) els.logsDialog.showModal();
  fetchNodeLogs();
}

els.logsCloseBtn?.addEventListener('click', () => {
  els.logsDialog?.close();
});
els.logsSourceTabs?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-log-source]');
  if (!btn) return;
  logsState.source = btn.dataset.logSource;
  updateLogsSourceTabs();
  fetchNodeLogs();
});
els.logsLinesSelect?.addEventListener('change', (e) => {
  logsState.lines = Number(e.target.value) || 250;
  fetchNodeLogs();
});
els.logsRefreshBtn?.addEventListener('click', () => {
  fetchNodeLogs();
});
els.logsCopyBtn?.addEventListener('click', async () => {
  if (!logsState.lastContent) {
    showToast('Nothing to copy.', 'warn');
    return;
  }
  try {
    await navigator.clipboard.writeText(logsState.lastContent);
    showToast('Copied logs to clipboard.');
  } catch {
    showToast('Could not copy to clipboard.', 'error');
  }
});

els.nodesTbody.addEventListener('click', (e) => {
  if (onNodeFilterClick(e)) return;
  const logsBtn = e.target.closest('[data-node-logs]');
  if (logsBtn) {
    openNodeLogs(logsBtn.dataset.nodeLogs, logsBtn.dataset.nodeLogsName || logsBtn.dataset.nodeLogs);
    return;
  }
  const syncBtn = e.target.closest('[data-sync-node]');
  if (syncBtn) {
    syncSingleNode(syncBtn.dataset.syncNode, {
      viewers: Number(syncBtn.dataset.syncViewers) || 0,
      reserved: syncBtn.dataset.syncReserved === '1',
      reservedBy: syncBtn.dataset.syncReservedBy || '',
    });
    return;
  }
  const switchBtn = e.target.closest('[data-switch-btn]');
  if (switchBtn) {
    const key = switchBtn.dataset.switchBtn;
    const sel = els.nodesTbody.querySelector(`[data-switch-select="${CSS.escape(key)}"]`);
    if (sel?.value) forceSwitchNode(key, sel.value);
    return;
  }
  const releaseBtn = e.target.closest('[data-node-release]');
  if (releaseBtn) releaseNodeLease(releaseBtn.dataset.nodeRelease);
});
els.catalogTbody.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-sync-game]');
  if (btn) syncFleet(btn.dataset.syncGame);
});
els.syncAllIdleBtn.addEventListener('click', () => {
  syncFleet('');
});
els.auditFilter.addEventListener('input', () => {
  if (latestData) renderAuditLog(latestData);
});
els.auditTypeFilter?.addEventListener('change', (e) => {
  auditState.type = e.target.value;
  if (latestData) renderAuditLog(latestData);
});
els.auditUserFilter?.addEventListener('change', (e) => {
  auditState.user = e.target.value;
  if (latestData) renderAuditLog(latestData);
});
els.auditTimeFilter?.addEventListener('change', (e) => {
  auditState.timeWindowSec = Number(e.target.value) || 0;
  if (latestData) renderAuditLog(latestData);
});
els.auditResetBtn?.addEventListener('click', () => {
  auditState.severity = 'all';
  auditState.type = 'all';
  auditState.user = 'all';
  auditState.timeWindowSec = 0;
  if (els.auditFilter) els.auditFilter.value = '';
  if (latestData) renderAuditLog(latestData);
});
els.auditTable?.querySelectorAll('[data-audit-sort]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const col = btn.dataset.auditSort;
    if (auditState.sortBy === col) {
      auditState.sortDir = auditState.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      auditState.sortBy = col;
      auditState.sortDir = col === 'ts' ? 'desc' : 'asc';
    }
    if (latestData) renderAuditLog(latestData);
  });
});
els.exportJsonBtn.addEventListener('click', () => {
  if (!latestData) return;
  const snapshot = { overview: latestData, activity: latestActivity };
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `stream-3d-worlds-admin-${new Date().toISOString().replaceAll(':', '-')}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});
els.clearAuditBtn.addEventListener('click', async () => {
  const ok = await confirmDanger({
    title: 'Clear the event log?',
    message: 'This removes every event shown in the log. It does not affect people, sessions or the activity history.',
    confirmLabel: 'Clear log',
  });
  if (!ok) return;
  try {
    const res = await fetch('/api/admin/audit/clear', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast('Event log cleared.');
    await fetchOverview();
  } catch (err) {
    showToast(`Could not clear the log: ${err.message}`, 'error');
  }
});

selectTab(location.hash === '#operations' ? 'operations' : 'people');
fetchOverview();
fetchActivity();
scheduleRefresh();
