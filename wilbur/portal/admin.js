const els = {
  portalTitle: document.getElementById('admin-portal-title'),
  adminAvatar: document.getElementById('admin-avatar'),
  adminEmail: document.getElementById('admin-email'),
  subtitle: document.getElementById('admin-subtitle'),
  lastUpdated: document.getElementById('last-updated'),
  autoRefreshCb: document.getElementById('auto-refresh-cb'),
  exportJsonBtn: document.getElementById('export-json-btn'),
  refreshBtn: document.getElementById('refresh-admin-btn'),
  kpiGrid: document.getElementById('kpi-grid'),
  topologyPanel: document.getElementById('topology-panel'),
  topologySubtitle: document.getElementById('topology-subtitle'),
  topologyToggleBtn: document.getElementById('topology-toggle-btn'),
  topologyBody: document.getElementById('topology-body'),
  topologyStage: document.getElementById('topology-stage'),
  topologySvg: document.getElementById('topology-svg'),
  topologyLabelsSvg: document.getElementById('topology-labels-svg'),
  topologyGrid: document.getElementById('topology-grid'),
  topologyInspector: document.getElementById('topology-inspector'),
  usersCountPill: document.getElementById('users-count-pill'),
  usersTbody: document.getElementById('users-tbody'),
  sessionsCountPill: document.getElementById('sessions-count-pill'),
  sessionsTbody: document.getElementById('sessions-tbody'),
  nodesCountPill: document.getElementById('nodes-count-pill'),
  syncAllIdleBtn: document.getElementById('sync-all-idle-btn'),
  confirmDialog: document.getElementById('confirm-dialog'),
  confirmTitle: document.getElementById('confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  confirmOk: document.getElementById('confirm-ok'),
  nodesTbody: document.getElementById('nodes-tbody'),
  catalogTbody: document.getElementById('catalog-tbody'),
  systemGrid: document.getElementById('system-grid'),
  recentCountPill: document.getElementById('recent-count-pill'),
  recentTbody: document.getElementById('recent-tbody'),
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
  toast: document.getElementById('toast'),
};

let latestData = null;
let refreshTimer = null;
let toastTimer = null;
const pendingSyncNodes = new Set();
const pendingSwitchNodes = new Set();
const pendingSyncGames = new Set();
let pendingSyncAll = false;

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

const TOPO_ICONS = {
  iap: '/portal/assets/icons/iap.png',
  cloudRun: '/portal/assets/icons/cloud-run.png',
  computeEngine: '/portal/assets/icons/compute-engine.png',
  cloudStorage: '/portal/assets/icons/cloud-storage.png',
  unreal: '/portal/assets/unreal-engine-logo.png',
};

const topoState = {
  collapsed: false,
  selectedNodeId: null,
  nodesMap: new Map(),
  edges: [],
  rafId: 0,
  resizeObserver: null,
};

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
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour12: false })}`;
}

function nodeStatusPill(status) {
  switch (status) {
    case 'ready':
      return '<span class="pill pill--live">Free · Live</span>';
    case 'idle':
      return '<span class="pill pill--info">Free · Idle</span>';
    case 'in_use':
      return '<span class="pill pill--warn">In Use (1:1)</span>';
    case 'reserved':
      return '<span class="pill pill--warn">Reserved</span>';
    case 'switching':
      return '<span class="pill pill--info">Switching</span>';
    default:
      return '<span class="pill pill--muted">Offline</span>';
  }
}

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

function renderKpis(data) {
  const { summary, server } = data;
  const gpuClass = summary.freeNodes > 0 ? 'kpi-value--good' : summary.onlineNodes > 0 ? 'kpi-value--warn' : '';
  const gpuCardTone = summary.freeNodes > 0 ? 'kpi-card--good' : summary.onlineNodes > 0 ? 'kpi-card--warn' : '';
  const wilburClass = server.wilburReady ? 'kpi-value--good' : 'kpi-value--warn';
  const wilburCardTone = server.wilburReady ? 'kpi-card--good' : 'kpi-card--warn';
  const streamsCardTone = summary.activeStreamsCount > 0 ? 'kpi-card--good' : '';

  els.kpiGrid.innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Authenticated Users</div>
      <div class="kpi-value kpi-value--accent">${summary.authenticatedUsersCount}</div>
      <div class="kpi-sub">Unique IAP identities seen</div>
    </div>
    <div class="kpi-card ${streamsCardTone}">
      <div class="kpi-label">Active Live Streams</div>
      <div class="kpi-value ${summary.activeStreamsCount > 0 ? 'kpi-value--good' : ''}">${summary.activeStreamsCount}</div>
      <div class="kpi-sub">${summary.wilburActiveSubscribers} Wilbur subscriber(s) · ${summary.activeReservationsCount} lease(s)</div>
    </div>
    <div class="kpi-card ${gpuCardTone}">
      <div class="kpi-label">GPU Pool Capacity</div>
      <div class="kpi-value ${gpuClass}">${summary.freeNodes} / ${summary.onlineNodes} Free</div>
      <div class="kpi-sub">${summary.totalNodes} configured · ${summary.busyNodes} busy · ${summary.switchingNodes} switching</div>
    </div>
    <div class="kpi-card ${wilburCardTone}">
      <div class="kpi-label">Wilbur Signalling</div>
      <div class="kpi-value ${wilburClass}">${server.wilburReady ? 'Healthy' : 'Starting'}</div>
      <div class="kpi-sub">${server.wilburStreamersCount} live streamer(s) registered</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Gateway Uptime</div>
      <div class="kpi-value">${formatDuration(server.uptimeSec)}</div>
      <div class="kpi-sub">RAM: ${server.memoryMb.rss} MB RSS · ${server.memoryMb.heapUsed} MB heap</div>
    </div>
  `;
}

function parseUrlHostPort(rawUrl, fallbackPort = 8890) {
  try {
    const u = new URL(rawUrl);
    return {
      host: u.hostname || '',
      port: Number.parseInt(u.port || String(fallbackPort), 10) || fallbackPort,
    };
  } catch {
    return { host: '', port: fallbackPort };
  }
}

function topoBadgeHtml(label, tone = 'muted', withDot = false) {
  const dot = withDot ? '<span class="topo-dot" aria-hidden="true"></span>' : '';
  return `<span class="topo-badge topo-badge--${tone}">${dot}${esc(label)}</span>`;
}

function topoGpuStatusInfo(node) {
  switch (node.status) {
    case 'in_use':
      return { label: `In Use · ${node.playersCount}`, badgeTone: 'warn', cardTone: 'warn' };
    case 'reserved':
      return { label: 'Reserved', badgeTone: 'warn', cardTone: 'warn' };
    case 'switching':
      return { label: 'Syncing / Switch', badgeTone: 'blue', cardTone: 'active' };
    case 'ready':
      return { label: 'Free · Live', badgeTone: 'good', cardTone: 'healthy' };
    case 'idle':
      return { label: 'Free · Idle', badgeTone: 'blue', cardTone: 'active' };
    default:
      return { label: 'Offline', badgeTone: 'muted', cardTone: 'muted' };
  }
}

function topoClientSvgIcon(kind = 'live') {
  if (kind === 'lease') {
    return `<svg class="topo-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>`;
  }
  return `<svg class="topo-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`;
}

function renderTopoKvRows(rows) {
  return rows
    .filter((r) => r && r.v !== undefined && r.v !== null && r.v !== '')
    .map((r) => {
      const valCls = r.tone ? ` topo-kv-v--${r.tone}` : '';
      return `<div class="topo-kv"><span class="topo-kv-k">${esc(r.k)}</span><span class="topo-kv-v${valCls}" title="${esc(r.title || r.v)}">${esc(r.v)}</span></div>`;
    })
    .join('');
}

function renderTopologyInspector(data) {
  if (!els.topologyInspector) return;
  const selId = topoState.selectedNodeId;
  const node = selId ? topoState.nodesMap.get(selId) : null;

  if (!node) {
    const topo = data?.topology || {};
    const summary = data?.summary || {};
    const turn = topo.turn || {};
    const turnSummary = !turn.configured
      ? 'STUN fallback'
      : turn.online
        ? `TURN online (${turn.latencyMs != null ? `${turn.latencyMs}ms` : 'OK'})`
        : 'TURN unreachable';

    els.topologyInspector.innerHTML = `
      <div class="topo-inspector-idle">
        <span>Click any service, client, or GPU node to inspect real IPs, ports, and trace its live traffic paths.</span>
        <span class="topo-inspector-summary">${summary.activeStreamsCount || 0} live stream(s) · ${summary.onlineNodes || 0}/${summary.totalNodes || 0} GPU bridges online · ${esc(turnSummary)}</span>
      </div>`;
    return;
  }

  const connectedEdges = topoState.edges.filter((e) => e.from === selId || e.to === selId);
  const flowChipsHtml = connectedEdges.length
    ? connectedEdges
        .map((e) => {
          const peerId = e.from === selId ? e.to : e.from;
          const peer = topoState.nodesMap.get(peerId);
          const dir = e.from === selId ? '→' : '←';
          const chipTone = e.tone && e.tone !== 'muted' ? ` topo-flow-chip--${e.tone}` : '';
          return `<span class="topo-flow-chip${chipTone}">${dir} ${esc(peer?.shortTitle || peerId)} · ${esc(e.protocol)}</span>`;
        })
        .join('')
    : '<span class="topo-flow-chip">No active links</span>';

  const details = node.details || [];
  const iconHtml = node.icon
    ? `<img src="${esc(node.icon)}" alt="" class="topo-inspector-icon" />`
    : '';

  els.topologyInspector.innerHTML = `
    <div class="topo-inspector-active">
      <div class="topo-inspector-head">
        <div class="topo-inspector-title-wrap">
          ${iconHtml}
          <div>
            <div class="topo-inspector-title">${esc(node.title)} ${topoBadgeHtml(node.badgeLabel, node.badgeTone, true)}</div>
            <div class="topo-inspector-sub">${esc(node.serviceLabel)}</div>
          </div>
        </div>
        <button id="topology-clear-sel-btn" class="admin-action-btn admin-action-btn--text admin-action-btn--sm" type="button">Clear selection</button>
      </div>
      <div class="topo-inspector-grid">
        ${details
          .filter((d) => d && d.v !== undefined && d.v !== null && d.v !== '')
          .map(
            (d) => `
          <div class="topo-inspector-item">
            <div class="topo-inspector-k">${esc(d.k)}</div>
            <div class="topo-inspector-v">${esc(d.v)}</div>
          </div>`
          )
          .join('')}
        <div class="topo-inspector-item topo-inspector-item--wide">
          <div class="topo-inspector-k">Connected Flows (${connectedEdges.length})</div>
          <div class="topo-flow-chips">${flowChipsHtml}</div>
        </div>
      </div>
    </div>`;

  document.getElementById('topology-clear-sel-btn')?.addEventListener('click', () => {
    selectTopologyNode(null);
  });
}

function applyTopologySelectionVisuals() {
  const selId = topoState.selectedNodeId;
  const connectedNodes = new Set();
  if (selId) {
    connectedNodes.add(selId);
    for (const e of topoState.edges) {
      if (e.from === selId) connectedNodes.add(e.to);
      if (e.to === selId) connectedNodes.add(e.from);
    }
  }

  els.topologyGrid?.querySelectorAll('[data-topo-node]').forEach((card) => {
    const id = card.dataset.topoNode;
    card.classList.toggle('topo-node--selected', Boolean(selId && id === selId));
    card.classList.toggle('topo-node--dimmed', Boolean(selId && !connectedNodes.has(id)));
    card.setAttribute('aria-pressed', selId && id === selId ? 'true' : 'false');
  });

  if (els.topologySvg) {
    els.topologySvg.querySelectorAll('path[data-edge-from]').forEach((el) => {
      const from = el.getAttribute('data-edge-from');
      const to = el.getAttribute('data-edge-to');
      const isMatch = Boolean(selId && (from === selId || to === selId));
      el.classList.toggle('topo-edge-path--highlight', isMatch);
      el.classList.toggle('topo-edge-path--dimmed', Boolean(selId && !isMatch));
    });
  }

  if (els.topologyLabelsSvg) {
    els.topologyLabelsSvg.querySelectorAll('[data-edge-from]').forEach((el) => {
      const from = el.getAttribute('data-edge-from');
      const to = el.getAttribute('data-edge-to');
      const isMatch = Boolean(selId && (from === selId || to === selId));
      el.classList.toggle('topo-edge-label-group--dimmed', Boolean(selId && !isMatch));
    });
  }
}

function selectTopologyNode(nodeId) {
  topoState.selectedNodeId = topoState.selectedNodeId === nodeId ? null : nodeId;
  applyTopologySelectionVisuals();
  if (latestData) renderTopologyInspector(latestData);
}

function scheduleDrawTopologyEdges() {
  if (topoState.rafId) cancelAnimationFrame(topoState.rafId);
  topoState.rafId = requestAnimationFrame(() => {
    topoState.rafId = 0;
    drawTopologyEdges();
  });
}

function cubicPoint(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
  };
}

function drawTopologyEdges() {
  const svg = els.topologySvg;
  const labelsSvg = els.topologyLabelsSvg;
  const stage = els.topologyStage;
  if (!svg || !stage || topoState.collapsed) return;

  const stageRect = stage.getBoundingClientRect();
  if (stageRect.width < 10 || stageRect.height < 10) return;

  // On stacked mobile viewports, SVG is hidden via CSS.
  if (window.getComputedStyle(svg).display === 'none') {
    svg.innerHTML = '';
    if (labelsSvg) labelsSvg.innerHTML = '';
    return;
  }

  const rects = new Map();
  els.topologyGrid.querySelectorAll('[data-topo-node]').forEach((el) => {
    const r = el.getBoundingClientRect();
    rects.set(el.dataset.topoNode, {
      left: r.left - stageRect.left,
      right: r.right - stageRect.left,
      top: r.top - stageRect.top,
      bottom: r.bottom - stageRect.top,
      width: r.width,
      height: r.height,
      cx: r.left - stageRect.left + r.width / 2,
      cy: r.top - stageRect.top + r.height / 2,
    });
  });

  const col2El = els.topologyGrid.querySelector('.topo-col--control');
  const col3El = els.topologyGrid.querySelector('.topo-col--gpus');
  const col2Rect = col2El ? col2El.getBoundingClientRect() : null;
  const col3Rect = col3El ? col3El.getBoundingClientRect() : null;
  const gap23X =
    col2Rect && col3Rect
      ? (col2Rect.right - stageRect.left + (col3Rect.left - stageRect.left)) / 2
      : stageRect.width * 0.5;
  const col2CenterX = col2Rect ? col2Rect.left - stageRect.left + col2Rect.width / 2 : stageRect.width * 0.36;

  const viewBox = `0 0 ${Math.round(stageRect.width)} ${Math.round(stageRect.height)}`;
  svg.setAttribute('viewBox', viewBox);
  if (labelsSvg) labelsSvg.setAttribute('viewBox', viewBox);

  const markerColors = {
    blue: '#8ab4f8',
    green: '#81c995',
    amber: '#fdd663',
    gcs: '#a8c7fa',
    muted: '#5f6368',
  };

  const defs = `<defs>${Object.entries(markerColors)
    .map(
      ([tone, color]) =>
        `<marker id="topo-arrow-${tone}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M 1 1 L 7 4 L 1 7 z" fill="${color}"/></marker>`
    )
    .join('')}</defs>`;

  const pathsHtml = [];
  const labelsHtml = [];

  for (const edge of topoState.edges) {
    const a = rects.get(edge.from);
    const b = rects.get(edge.to);
    if (!a || !b) continue;

    let d = '';
    let lx = 0;
    let ly = 0;

    if (edge.kind === 'v') {
      const x1 = a.cx;
      const y1 = a.bottom + 2;
      const x2 = b.cx;
      const y2 = b.top - 4;
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      lx = (x1 + x2) / 2;
      ly = (y1 + y2) / 2;
    } else if (edge.kind === 'top-arch') {
      // GCS top -> top corridor (y=14) -> Col 2-3 gap -> Wilbur top-right
      const startX = a.cx;
      const startY = a.top - 2;
      const topY = 14;
      const turnX = gap23X;
      const endX = b.right + 4;
      const endY = b.top + Math.min(22, b.height * 0.22);
      const r = 10;
      d = [
        `M ${startX.toFixed(1)} ${startY.toFixed(1)}`,
        `L ${startX.toFixed(1)} ${(topY + r).toFixed(1)}`,
        `Q ${startX.toFixed(1)} ${topY.toFixed(1)} ${(startX - r).toFixed(1)} ${topY.toFixed(1)}`,
        `L ${(turnX + r).toFixed(1)} ${topY.toFixed(1)}`,
        `Q ${turnX.toFixed(1)} ${topY.toFixed(1)} ${turnX.toFixed(1)} ${(topY + r).toFixed(1)}`,
        `L ${turnX.toFixed(1)} ${(endY - r).toFixed(1)}`,
        `Q ${turnX.toFixed(1)} ${endY.toFixed(1)} ${(turnX - r).toFixed(1)} ${endY.toFixed(1)}`,
        `L ${endX.toFixed(1)} ${endY.toFixed(1)}`,
      ].join(' ');
      lx = col3Rect ? col3Rect.left - stageRect.left + col3Rect.width / 2 : (startX + turnX) / 2;
      ly = topY;
    } else if (edge.kind === 'bottom-arch') {
      // Live Client left-margin -> bottom corridor -> GPU VM (avoids crossing other Client or Col 2 cards)
      const startX = a.left - 2;
      const startY = a.bottom - 16;
      const railX = Math.max(8, a.left - 13 - (edge.xOffset || 0));
      const bottomY = stageRect.height - 14;
      const r = 8;
      if (edge.isBottomGpu) {
        const endX = b.cx;
        const endY = b.bottom + 4;
        d = [
          `M ${startX.toFixed(1)} ${startY.toFixed(1)}`,
          `L ${(railX + r).toFixed(1)} ${startY.toFixed(1)}`,
          `Q ${railX.toFixed(1)} ${startY.toFixed(1)} ${railX.toFixed(1)} ${(startY + r).toFixed(1)}`,
          `L ${railX.toFixed(1)} ${(bottomY - r).toFixed(1)}`,
          `Q ${railX.toFixed(1)} ${bottomY.toFixed(1)} ${(railX + r).toFixed(1)} ${bottomY.toFixed(1)}`,
          `L ${(endX - r).toFixed(1)} ${bottomY.toFixed(1)}`,
          `Q ${endX.toFixed(1)} ${bottomY.toFixed(1)} ${endX.toFixed(1)} ${(bottomY - r).toFixed(1)}`,
          `L ${endX.toFixed(1)} ${endY.toFixed(1)}`,
        ].join(' ');
      } else {
        const turnX = gap23X - 5;
        const endX = b.left - 4;
        const endY = b.bottom - 12;
        d = [
          `M ${startX.toFixed(1)} ${startY.toFixed(1)}`,
          `L ${(railX + r).toFixed(1)} ${startY.toFixed(1)}`,
          `Q ${railX.toFixed(1)} ${startY.toFixed(1)} ${railX.toFixed(1)} ${(startY + r).toFixed(1)}`,
          `L ${railX.toFixed(1)} ${(bottomY - r).toFixed(1)}`,
          `Q ${railX.toFixed(1)} ${bottomY.toFixed(1)} ${(railX + r).toFixed(1)} ${bottomY.toFixed(1)}`,
          `L ${(turnX - r).toFixed(1)} ${bottomY.toFixed(1)}`,
          `Q ${turnX.toFixed(1)} ${bottomY.toFixed(1)} ${turnX.toFixed(1)} ${(bottomY - r).toFixed(1)}`,
          `L ${turnX.toFixed(1)} ${(endY + r).toFixed(1)}`,
          `Q ${turnX.toFixed(1)} ${endY.toFixed(1)} ${(turnX + r).toFixed(1)} ${endY.toFixed(1)}`,
          `L ${endX.toFixed(1)} ${endY.toFixed(1)}`,
        ].join(' ');
      }
      lx = col2CenterX;
      ly = bottomY;
    } else {
      // Standard left-to-right or right-to-left cubic Bezier between columns
      const leftToRight = a.cx <= b.cx;
      const x1 = leftToRight ? a.right + 2 : a.left - 2;
      const x2 = leftToRight ? b.left - 4 : b.right + 4;
      const y1 = a.top + a.height * (edge.fromAnchor ?? 0.5);
      const y2 = b.top + b.height * (edge.toAnchor ?? 0.5);
      const dx = Math.abs(x2 - x1);
      const bend = Math.max(24, dx * 0.48);
      const c1x = leftToRight ? x1 + bend : x1 - bend;
      const c2x = leftToRight ? x2 - bend : x2 + bend;
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${y1.toFixed(1)}, ${c2x.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const pt = cubicPoint(
        { x: x1, y: y1 },
        { x: c1x, y: y1 },
        { x: c2x, y: y2 },
        { x: x2, y: y2 },
        edge.labelT ?? 0.5
      );
      lx = pt.x;
      ly = pt.y + (edge.labelDy || 0);
    }

    const pathClasses = [
      'topo-edge-path',
      `topo-edge-path--${edge.tone}`,
      edge.active ? 'topo-edge-path--active' : edge.dashed ? 'topo-edge-path--dashed' : '',
    ]
      .filter(Boolean)
      .join(' ');

    pathsHtml.push(
      `<path class="${pathClasses}" d="${d}" marker-end="url(#topo-arrow-${edge.tone})" data-edge-from="${esc(edge.from)}" data-edge-to="${esc(edge.to)}" />`
    );

    if (edge.label) {
      const w = Math.max(46, Math.round(edge.label.length * 5.8 + 14));
      const h = 16;
      const rx = lx - w / 2;
      const ry = ly - h / 2;
      labelsHtml.push(
        `<g class="topo-edge-label-group" data-edge-from="${esc(edge.from)}" data-edge-to="${esc(edge.to)}">` +
          `<rect class="topo-edge-label-bg topo-edge-label-bg--${edge.tone}" x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${w}" height="${h}" rx="4" />` +
          `<text class="topo-edge-label-text topo-edge-label-text--${edge.tone}" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}">${esc(edge.label)}</text>` +
          `</g>`
      );
    }
  }

  svg.innerHTML = defs + pathsHtml.join('');
  if (labelsSvg) {
    labelsSvg.innerHTML = labelsHtml.join('');
  } else {
    svg.innerHTML += labelsHtml.join('');
  }
  applyTopologySelectionVisuals();
}

function renderTopology(data) {
  if (!els.topologyGrid) return;

  const server = data.server || {};
  const auth = data.auth || {};
  const summary = data.summary || {};
  const nodes = data.nodes || [];
  const activeSessions = data.activeSessions || [];
  const reservations = data.reservations || [];
  const catalog = data.catalog || [];
  const users = data.users || [];

  const topo = data.topology || {};
  const vpc = topo.vpc || {
    name: 'pixelstreaming-vpc',
    subnet: `pixelstreaming-${server.region || 'asia-south1'}`,
    cidr: '',
    region: server.region || 'asia-south1',
  };
  const iap = topo.iap || {
    enforced: Boolean(auth.enforceIapHeader),
    port: 443,
    allowedDomainsCount: (auth.allowedDomains || []).length,
    allowedEmailsCount: (auth.allowedEmails || []).length,
    adminEmailsCount: (auth.adminEmails || []).length,
    authenticatedUsersCount: summary.authenticatedUsersCount || users.length,
    activeStreamsCount: activeSessions.length,
  };
  const gw = topo.gateway || {
    serviceName: 'pixelstreaming-wilbur',
    revision: 'local',
    port: 8080,
    wilburPlayerPort: 8081,
    wilburStreamerPort: 8888,
    wilburSfuPort: 8889,
    iapEnforced: Boolean(auth.enforceIapHeader),
    wilburReady: Boolean(server.wilburReady),
    streamersCount: server.wilburStreamersCount || 0,
    subscribersCount: summary.wilburActiveSubscribers || 0,
  };
  const turn = topo.turn || {
    configured: Boolean(server.turnConfigured),
    vmName: server.turnConfigured ? 'pixelstreaming-turn' : '',
    zone: '',
    machineType: '',
    publicIp: server.turnConfigured ? String(server.turnEndpoint || '').split(':')[0] : '',
    internalIp: '',
    port: 3478,
    relayRange: '49152-65535',
    online: Boolean(server.turnConfigured),
    latencyMs: null,
    lastChecked: null,
  };
  const storage = topo.storage || {
    bucket: server.buildsBucket || '',
    portalAssetsPrefix: 'portal-assets/',
    portalAssetsUri: server.portalAssetsUri || '',
    catalogCount: catalog.length,
    syncingNodes: nodes.filter((n) => n.status === 'switching').map((n) => n.key),
  };

  if (els.topologySubtitle) {
    const cidrText = vpc.cidr ? ` (${vpc.cidr})` : '';
    els.topologySubtitle.textContent =
      `VPC ${vpc.name}${cidrText} · ${vpc.region || server.region} · Cloud IAP → Cloud Run Direct VPC Egress → GPU Pools & GCS`;
  }

  topoState.nodesMap.clear();
  topoState.edges = [];

  const registerNode = (id, meta) => {
    topoState.nodesMap.set(id, meta);
  };

  // --- 1. Build Clients Column ---
  const clientCardsHtml = [];
  const clientItems = [];
  for (const s of activeSessions) {
    clientItems.push({ kind: 'ws', data: s });
  }
  for (const r of reservations) {
    clientItems.push({ kind: 'lease', data: r });
  }

  const MAX_CLIENT_CARDS = 4;
  const visibleClients = clientItems.slice(0, MAX_CLIENT_CARDS);
  const hiddenClientCount = Math.max(0, clientItems.length - visibleClients.length);
  const visibleClientIds = [];

  if (visibleClients.length === 0) {
    const standbyId = 'client:standby';
    visibleClientIds.push({ id: standbyId, kind: 'standby' });
    const latestUser = users[0];
    registerNode(standbyId, {
      title: 'Standby Browser Clients',
      shortTitle: 'Standby Clients',
      serviceLabel: 'Connected Clients · Idle',
      badgeLabel: '0 live streams',
      badgeTone: 'muted',
      details: [
        { k: 'Active Streams', v: '0 WebSocket player sessions' },
        { k: 'Authenticated IAP Users', v: `${iap.authenticatedUsersCount} user(s) seen since start` },
        { k: 'Latest Seen User', v: latestUser ? `${latestUser.email} (${latestUser.lastIp})` : 'None yet' },
        { k: 'Ingress Path', v: `HTTPS / WSS :443 → Cloud IAP → ${gw.serviceName}` },
        { k: 'Media Transport', v: turn.configured ? `WebRTC UDP :1024-65535 + Coturn :${turn.port}` : 'WebRTC UDP :1024-65535 (STUN fallback)' },
      ],
    });
    clientCardsHtml.push(`
      <button type="button" class="topo-node topo-node--muted topo-node--standby" data-topo-node="${standbyId}">
        <div class="topo-node-top">
          <div class="topo-icon-wrap topo-icon-wrap--standby">${topoClientSvgIcon('standby')}</div>
          <div class="topo-node-head">
            <div class="topo-kicker-row">
              <span class="topo-service-kicker">Browser · WebRTC</span>
              ${topoBadgeHtml('0 live', 'muted')}
            </div>
            <span class="topo-node-title">Standby Clients</span>
          </div>
        </div>
        <div class="topo-node-meta">
          ${renderTopoKvRows([
            { k: 'IAP Auth', v: `${iap.authenticatedUsersCount} user(s) seen`, tone: iap.authenticatedUsersCount > 0 ? 'blue' : '' },
            { k: 'Latest IP', v: latestUser?.lastIp || 'Waiting for viewer' },
            { k: 'Signalling', v: 'HTTPS / WSS :443' },
          ])}
        </div>
      </button>`);
  } else {
    visibleClients.forEach((item, idx) => {
      if (item.kind === 'ws') {
        const s = item.data;
        const id = `client:ws:${s.id || idx}`;
        visibleClientIds.push({ id, kind: 'ws', nodeKey: s.nodeKey || '' });
        const shortName = String(s.email || 'viewer').split('@')[0];
        registerNode(id, {
          title: s.email || 'Active Viewer',
          shortTitle: shortName,
          serviceLabel: 'Live WebRTC / WebSocket Viewer',
          badgeLabel: `Live · ${formatDuration(s.durationSec)}`,
          badgeTone: 'good',
          details: [
            { k: 'User Email', v: s.email },
            { k: 'Client IP', v: s.ip || 'unknown' },
            { k: 'Browser / OS', v: s.browser || 'Unknown' },
            { k: 'Experience', v: s.experienceTitle || s.experienceId || 'Connecting...' },
            { k: 'Streamer ID', v: s.streamerId || 'Pending subscribe' },
            { k: 'Assigned GPU', v: s.nodeKey || 'Resolving...' },
            { k: 'Connected Since', v: `${formatTime(s.connectedAt)} (${formatDuration(s.durationSec)})` },
          ],
        });
        clientCardsHtml.push(`
          <button type="button" class="topo-node topo-node--healthy" data-topo-node="${esc(id)}">
            <div class="topo-node-top">
              <div class="topo-icon-wrap topo-icon-wrap--live">${topoClientSvgIcon('live')}</div>
              <div class="topo-node-head">
                <div class="topo-kicker-row">
                  <span class="topo-service-kicker">Live WS Viewer</span>
                  ${topoBadgeHtml(formatDuration(s.durationSec), 'good', true)}
                </div>
                <span class="topo-node-title" title="${esc(s.email)}">${esc(s.email)}</span>
              </div>
            </div>
            <div class="topo-node-meta">
              ${renderTopoKvRows([
                { k: 'IP', v: s.ip || 'unknown', tone: 'strong' },
                { k: 'Agent', v: s.browser || 'Browser' },
                { k: 'Stream', v: s.nodeKey ? `${s.experienceId || s.experienceTitle} → ${s.nodeKey}` : s.experienceTitle || 'Connecting', tone: 'good' },
              ])}
            </div>
          </button>`);
      } else {
        const r = item.data;
        const id = `client:lease:${r.nodeKey || idx}`;
        visibleClientIds.push({ id, kind: 'lease', nodeKey: r.nodeKey || '' });
        const shortName = String(r.userEmail || 'viewer').split('@')[0];
        registerNode(id, {
          title: r.userEmail || 'Reserved Viewer',
          shortTitle: shortName,
          serviceLabel: '1:1 GPU Reservation Lease',
          badgeLabel: `Lease · ${r.state}`,
          badgeTone: 'warn',
          details: [
            { k: 'User Email', v: r.userEmail },
            { k: 'Lease State', v: `${r.state} (TTL ${r.expiresInSec}s)` },
            { k: 'Target Experience', v: r.gameId },
            { k: 'Reserved GPU', v: `${r.nodeName || r.nodeKey} (${r.poolLabel || r.nodeKey})` },
            { k: 'Expected Streamer', v: r.expectedStreamerId },
            { k: 'Overflow Route', v: r.overflow ? 'Yes (overflow pool)' : 'No (preferred pool)' },
          ],
        });
        clientCardsHtml.push(`
          <button type="button" class="topo-node topo-node--warn" data-topo-node="${esc(id)}">
            <div class="topo-node-top">
              <div class="topo-icon-wrap topo-icon-wrap--warn">${topoClientSvgIcon('lease')}</div>
              <div class="topo-node-head">
                <div class="topo-kicker-row">
                  <span class="topo-service-kicker">Lease</span>
                  ${topoBadgeHtml(`${r.state} · ${r.expiresInSec}s`, 'warn', true)}
                </div>
                <span class="topo-node-title" title="${esc(r.userEmail)}">${esc(r.userEmail)}</span>
              </div>
            </div>
            <div class="topo-node-meta">
              ${renderTopoKvRows([
                { k: 'Target', v: `${r.gameId} → ${r.nodeKey}`, tone: 'warn' },
                { k: 'Pool', v: r.poolLabel || r.nodeName || r.nodeKey },
              ])}
            </div>
          </button>`);
      }
    });
    if (hiddenClientCount > 0) {
      clientCardsHtml.push(`<div class="topo-more-pill">+${hiddenClientCount} more active session(s)</div>`);
    }
  }

  // --- 2. Build Edge Auth, Signalling & Relay Column ---
  const publicHost = window.location.host || gw.serviceName;
  const iapBadge = iap.enforced ? { label: 'Strict :443', tone: 'good' } : { label: 'Local Dev', tone: 'warn' };
  registerNode('iap', {
    title: 'Identity-Aware Proxy (Direct IAP)',
    shortTitle: 'Cloud IAP',
    serviceLabel: 'Google Cloud Security & Identity · Edge Gate',
    icon: TOPO_ICONS.iap,
    badgeLabel: iapBadge.label,
    badgeTone: iapBadge.tone,
    details: [
      { k: 'Public Endpoint', v: `https://${publicHost}:443` },
      { k: 'Header Enforcement', v: iap.enforced ? 'Strict (X-Goog-Authenticated-User-Email)' : 'Bypassed (Local Dev Mode)' },
      { k: 'Allowed Principals', v: `${iap.allowedEmailsCount} email(s) · ${iap.allowedDomainsCount} domain(s) · ${iap.adminEmailsCount} admin(s)` },
      { k: 'Active Authenticated Users', v: `${iap.authenticatedUsersCount} seen · ${activeSessions.length} live stream(s)` },
      { k: 'Upstream Target', v: `Cloud Run ${gw.serviceName} (HTTP/1.1 + WS :${gw.port})` },
    ],
  });

  const gwBadge = gw.wilburReady ? { label: 'Healthy', tone: 'good' } : { label: 'Starting', tone: 'warn' };
  registerNode('wilbur', {
    title: gw.serviceName,
    shortTitle: gw.serviceName,
    serviceLabel: 'Google Cloud Run · Gateway & Wilbur Signalling',
    icon: TOPO_ICONS.cloudRun,
    badgeLabel: gwBadge.label,
    badgeTone: gwBadge.tone,
    details: [
      { k: 'Cloud Run Service', v: `${gw.serviceName} (${vpc.region})` },
      { k: 'Active Revision', v: gw.revision },
      { k: 'Gateway Port', v: `:${gw.port} (HTTP / WSS multiplexer)` },
      { k: 'Internal Wilbur Ports', v: `Player :${gw.wilburPlayerPort} · Streamer :${gw.wilburStreamerPort} · SFU :${gw.wilburSfuPort}` },
      { k: 'Live Signalling State', v: `${gw.streamersCount} streamer(s) · ${gw.subscribersCount} subscriber(s)` },
      { k: 'VPC Egress', v: `${vpc.name} / ${vpc.subnet}${vpc.cidr ? ` (${vpc.cidr})` : ''}` },
      { k: 'Runtime', v: `${server.nodeVersion || 'Node.js'} · RAM ${server.memoryMb?.rss ?? '—'} MB RSS` },
    ],
  });

  const turnNodes = Array.isArray(turn.nodes) && turn.nodes.length > 0 ? turn.nodes : [];
  const multiTurn = turnNodes.length > 1;
  const turnOnlineCount = turnNodes.filter((t) => t.online).length;

  const turnStatus = !turn.configured
    ? { label: 'STUN Only', badgeTone: 'muted', cardTone: 'muted' }
    : multiTurn
      ? turnOnlineCount === turnNodes.length
        ? { label: `Online · ${turnOnlineCount}/${turnNodes.length}`, badgeTone: 'good', cardTone: 'healthy' }
        : turnOnlineCount > 0
          ? { label: `Degraded · ${turnOnlineCount}/${turnNodes.length}`, badgeTone: 'warn', cardTone: 'warn' }
          : { label: `Offline · 0/${turnNodes.length}`, badgeTone: 'error', cardTone: 'error' }
      : turn.online
        ? {
            label: turn.latencyMs != null ? `Online · ${turn.latencyMs}ms` : 'Online',
            badgeTone: 'good',
            cardTone: 'healthy',
          }
        : { label: 'Unreachable', badgeTone: 'error', cardTone: 'error' };

  const turnDetails = multiTurn
    ? [
        { k: 'Topology', v: `${turnNodes.length} Regional Coturn Relays (${turnOnlineCount}/${turnNodes.length} online)` },
        { k: 'Machine Type', v: turn.machineType || 'e2-small' },
        { k: 'UDP Relay Range', v: `UDP ${turn.relayRange} (Per-Region Auto-Routing)` },
        ...turnNodes.map((t) => ({
          k: `${t.region}${t.primary ? ' (Primary)' : ''}`,
          v: `${t.online ? `Online${t.latencyMs != null ? ` · ${t.latencyMs}ms` : ''}` : 'Unreachable'} · ${t.publicIp}:${t.port} (VPC ${t.internalIp})`,
        })),
      ]
    : [
        { k: 'Instance Name', v: turn.vmName || 'Not provisioned (STUN fallback)' },
        { k: 'Machine & Zone', v: [turn.machineType, turn.zone].filter(Boolean).join(' · ') || '—' },
        { k: 'Public Endpoint', v: turn.publicIp ? `${turn.publicIp}:${turn.port} (TCP/UDP)` : server.turnEndpoint || 'stun.l.google.com:19302' },
        { k: 'VPC Internal IP', v: turn.internalIp ? `${turn.internalIp}:${turn.port}` : '—' },
        { k: 'UDP Relay Range', v: `UDP ${turn.relayRange}` },
        { k: 'Health Probe', v: turn.configured ? `${turn.online ? 'TCP reachable' : 'TCP probe failed'}${turn.latencyMs != null ? ` (${turn.latencyMs} ms)` : ''}${turn.lastChecked ? ` at ${formatTime(turn.lastChecked)}` : ''}` : 'Disabled' },
      ];

  registerNode('turn', {
    title: multiTurn ? `Regional Coturn Relays (${turnNodes.length})` : turn.vmName || 'Coturn STUN / TURN Relay',
    shortTitle: multiTurn ? `Coturn (${turnNodes.length} regions)` : turn.vmName || 'Coturn TURN',
    serviceLabel: 'Compute Engine · Coturn WebRTC Relay',
    icon: TOPO_ICONS.computeEngine,
    badgeLabel: turnStatus.label,
    badgeTone: turnStatus.badgeTone,
    details: turnDetails,
  });

  const controlCardsHtml = `
    <button type="button" class="topo-node topo-node--${iap.enforced ? 'healthy' : 'warn'}" data-topo-node="iap">
      <div class="topo-node-top">
        <div class="topo-icon-wrap">
          <img src="${TOPO_ICONS.iap}" alt="Cloud IAP" class="topo-icon" />
        </div>
        <div class="topo-node-head">
          <div class="topo-kicker-row">
            <span class="topo-service-kicker">Cloud IAP</span>
            ${topoBadgeHtml(iapBadge.label, iapBadge.tone, true)}
          </div>
          <span class="topo-node-title">Identity-Aware Proxy</span>
        </div>
      </div>
      <div class="topo-node-meta">
        ${renderTopoKvRows([
          { k: 'Host', v: `${publicHost}:443`, tone: 'strong' },
          { k: 'Policy', v: `${iap.allowedEmailsCount} emails · ${iap.allowedDomainsCount} domains` },
          { k: 'Users', v: `${iap.authenticatedUsersCount} seen · ${activeSessions.length} active`, tone: activeSessions.length > 0 ? 'good' : 'blue' },
        ])}
      </div>
    </button>

    <button type="button" class="topo-node topo-node--${gw.wilburReady ? 'healthy' : 'warn'}" data-topo-node="wilbur">
      <div class="topo-node-top">
        <div class="topo-icon-wrap">
          <img src="${TOPO_ICONS.cloudRun}" alt="Cloud Run" class="topo-icon" />
        </div>
        <div class="topo-node-head">
          <div class="topo-kicker-row">
            <span class="topo-service-kicker">Cloud Run</span>
            ${topoBadgeHtml(gwBadge.label, gwBadge.tone, true)}
          </div>
          <span class="topo-node-title" title="${esc(gw.serviceName)}">${esc(gw.serviceName)}</span>
        </div>
      </div>
      <div class="topo-node-meta">
        ${renderTopoKvRows([
          { k: 'Revision', v: gw.revision },
          { k: 'Ports', v: `GW :${gw.port} · WS :${gw.wilburPlayerPort} · UE :${gw.wilburStreamerPort}`, tone: 'strong' },
          { k: 'Wilbur', v: `${gw.streamersCount} streamer(s) · ${gw.subscribersCount} sub(s)`, tone: gw.streamersCount > 0 ? 'good' : '' },
        ])}
      </div>
    </button>

    <button type="button" class="topo-node topo-node--${turnStatus.cardTone}" data-topo-node="turn">
      <div class="topo-node-top">
        <div class="topo-icon-wrap">
          <img src="${TOPO_ICONS.computeEngine}" alt="Compute Engine Coturn" class="topo-icon" />
        </div>
        <div class="topo-node-head">
          <div class="topo-kicker-row">
            <span class="topo-service-kicker">Coturn TURN</span>
            ${topoBadgeHtml(turnStatus.label, turnStatus.badgeTone, true)}
          </div>
          <span class="topo-node-title" title="${esc(multiTurn ? `${turnNodes.length} Regional Coturn Relays` : turn.vmName || 'Coturn TURN')}">${esc(multiTurn ? `Regional Coturn (${turnNodes.length})` : turn.vmName || 'STUN Fallback')}</span>
        </div>
      </div>
      <div class="topo-node-meta">
        ${renderTopoKvRows(
          multiTurn
            ? [
                { k: 'Spec', v: `${turn.machineType || 'e2-small'} · ${turnNodes.length} regions` },
                { k: 'Regions', v: turnNodes.map((t) => t.region).join(', '), tone: 'strong' },
                { k: 'Relay', v: `UDP ${turn.relayRange} · Per-Region` },
              ]
            : [
                { k: 'Spec', v: [turn.machineType, turn.zone].filter(Boolean).join(' · ') || 'Managed fallback' },
                { k: 'Public', v: turn.publicIp ? `${turn.publicIp}:${turn.port}` : 'stun.l.google.com:19302', tone: 'strong' },
                { k: 'VPC / Relay', v: turn.internalIp ? `${turn.internalIp} · UDP ${turn.relayRange}` : `UDP ${turn.relayRange}` },
              ]
        )}
      </div>
    </button>`;

  // --- 3. Build GPU Compute Pools Column (VPC Subnet) ---
  const gpuCardsHtml =
    nodes.length === 0
      ? `<div class="topo-more-pill">No GPU compute nodes configured</div>`
      : nodes
          .map((n) => {
            const id = `gpu:${n.key}`;
            const parsed = parseUrlHostPort(n.url, 8890);
            const internalIp = n.internalIp || parsed.host || '—';
            const bridgePort = n.bridgePort || parsed.port || 8890;
            const st = topoGpuStatusInfo(n);
            const streamVal = n.switchingTo
              ? `Syncing ${n.switchingTo}...`
              : n.streamerId || n.activeGameId || 'Idle (no UE running)';

            registerNode(id, {
              title: n.name,
              shortTitle: n.name,
              serviceLabel: `Compute Engine · ${n.poolLabel} (${n.key})`,
              icon: TOPO_ICONS.computeEngine,
              badgeLabel: st.label,
              badgeTone: st.badgeTone,
              details: [
                { k: 'VM & Key', v: `${n.name} (${n.key})` },
                { k: 'Machine & GPU', v: `${n.machineType || '—'} · ${n.gpuName || n.poolLabel}` },
                { k: 'Zone', v: n.zone || '—' },
                { k: 'VPC Bridge Endpoint', v: `${internalIp}:${bridgePort} (${n.bridgeConnected ? 'Connected' : 'Down'})` },
                { k: 'Public IP & WebRTC', v: n.publicIp ? `${n.publicIp} · UDP 1024-65535` : 'UDP 1024-65535' },
                { k: 'Unreal Engine', v: `${n.unrealConnected ? 'Connected (:8888)' : 'Idle'} · ${streamVal}` },
                { k: 'Viewers / Lease', v: n.reservation ? `${n.playersCount} live · Lease ${n.reservation.userEmail} (${n.reservation.state})` : `${n.playersCount} live viewer(s)` },
                { k: 'Status & Heartbeat', v: `${n.statusMessage || '—'}${n.lastSeen ? ` · ${formatTime(n.lastSeen)}` : ''}` },
              ],
            });

            const ueBadgeHtml = n.unrealConnected
              ? `<span class="topo-ue-badge" title="Unreal Engine Pixel Streaming connected"><img src="${TOPO_ICONS.unreal}" alt="UE" /></span>`
              : '';

            return `
              <button type="button" class="topo-node topo-node--${st.cardTone}" data-topo-node="${esc(id)}">
                <div class="topo-node-top">
                  <div class="topo-icon-wrap">
                    <img src="${TOPO_ICONS.computeEngine}" alt="Compute Engine GPU" class="topo-icon" />
                    ${ueBadgeHtml}
                  </div>
                  <div class="topo-node-head">
                    <div class="topo-kicker-row">
                      <span class="topo-service-kicker">${esc(n.poolLabel || 'GPU Pool')}</span>
                      ${topoBadgeHtml(st.label, st.badgeTone, true)}
                    </div>
                    <span class="topo-node-title" title="${esc(n.name)}">${esc(n.name)}</span>
                  </div>
                </div>
                <div class="topo-node-meta">
                  ${renderTopoKvRows([
                    { k: 'Spec', v: [n.machineType, n.zone].filter(Boolean).join(' · ') },
                    { k: 'VPC Bridge', v: `${internalIp}:${bridgePort}`, tone: n.bridgeConnected ? 'good' : '' },
                    { k: 'Public UDP', v: n.publicIp ? `${n.publicIp} · 1024-65535` : 'UDP 1024-65535' },
                    { k: 'Streamer', v: streamVal, tone: n.switchingTo ? 'blue' : n.playersCount > 0 ? 'warn' : n.unrealConnected ? 'strong' : '' },
                  ])}
                </div>
              </button>`;
          })
          .join('');

  // --- 4. Build Cloud Storage Column ---
  const syncingCount = (storage.syncingNodes || []).length;
  const gcsBadge = syncingCount > 0
    ? { label: `Syncing (${syncingCount})`, tone: 'blue', cardTone: 'active' }
    : storage.bucket
      ? { label: 'Connected', tone: 'good', cardTone: 'healthy' }
      : { label: 'Not Configured', tone: 'muted', cardTone: 'muted' };

  const bucketTitle = storage.bucket ? `gs://${storage.bucket}` : 'Local Assets Only';
  registerNode('gcs', {
    title: bucketTitle,
    shortTitle: storage.bucket || 'Cloud Storage',
    serviceLabel: 'Google Cloud Storage · Builds & Portal Assets',
    icon: TOPO_ICONS.cloudStorage,
    badgeLabel: gcsBadge.label,
    badgeTone: gcsBadge.tone,
    details: [
      { k: 'Bucket URI', v: bucketTitle },
      { k: 'Portal Assets', v: storage.portalAssetsUri || 'Bundled local assets' },
      { k: 'Unreal Catalog', v: `${storage.catalogCount} experience(s) configured (folder rsync / .zip)` },
      { k: 'Active GPU Syncs', v: syncingCount > 0 ? (storage.syncingNodes || []).join(', ') : 'None in progress' },
      { k: 'Access Paths', v: 'HTTPS JSON API (Cloud Run portal-assets) · gcloud storage rsync/cp (GPU VMs)' },
    ],
  });

  const gcsCardHtml = `
    <button type="button" class="topo-node topo-node--${gcsBadge.cardTone}" data-topo-node="gcs">
      <div class="topo-node-top">
        <div class="topo-icon-wrap">
          <img src="${TOPO_ICONS.cloudStorage}" alt="Cloud Storage" class="topo-icon" />
        </div>
        <div class="topo-node-head">
          <div class="topo-kicker-row">
            <span class="topo-service-kicker">Cloud Storage</span>
            ${topoBadgeHtml(gcsBadge.label, gcsBadge.tone, true)}
          </div>
          <span class="topo-node-title" title="${esc(bucketTitle)}">${esc(bucketTitle)}</span>
        </div>
      </div>
      <div class="topo-node-meta">
        ${renderTopoKvRows([
          { k: 'Builds', v: `${storage.catalogCount} experience(s) · rsync/zip`, tone: 'strong' },
          { k: 'Assets', v: storage.portalAssetsPrefix || 'portal-assets/', tone: 'blue' },
          { k: 'Syncing', v: syncingCount > 0 ? (storage.syncingNodes || []).join(', ') : 'Idle (on-demand)', tone: syncingCount > 0 ? 'blue' : '' },
        ])}
      </div>
    </button>`;

  // --- Render 4-Column Stage Markup ---
  const vpcLabel = `${vpc.name}${vpc.cidr ? ` · ${vpc.cidr}` : ''}`;
  els.topologyGrid.innerHTML = `
    <div class="topo-col topo-col--clients">
      <div class="topo-col-label">
        <span>1. Connected Clients</span>
        <span class="topo-col-count">${activeSessions.length} live · ${reservations.length} lease</span>
      </div>
      ${clientCardsHtml.join('')}
    </div>

    <div class="topo-mobile-flow" aria-hidden="true">↓ HTTPS / WSS :443 (IAP) · STUN/TURN :${turn.port} ↓</div>

    <div class="topo-col topo-col--control">
      <div class="topo-col-label">
        <span>2. IAP, Signalling &amp; Relay</span>
        <span class="topo-col-count">${esc(vpc.region || server.region)}</span>
      </div>
      ${controlCardsHtml}
    </div>

    <div class="topo-mobile-flow" aria-hidden="true">↓ VPC Egress :8890 · WebRTC UDP :1024-65535 ↓</div>

    <div class="topo-col topo-col--gpus">
      <div class="topo-col-label">
        <span>3. GPU Compute Pools</span>
        <span class="topo-col-count">${summary.onlineNodes || 0}/${nodes.length} online</span>
      </div>
      <div class="topo-vpc-box">
        <div class="topo-vpc-tag" title="Private VPC Subnet ${esc(vpcLabel)}">
          <span class="topo-vpc-dot" aria-hidden="true"></span>
          <span>VPC · ${esc(vpcLabel)}</span>
        </div>
        ${gpuCardsHtml}
      </div>
    </div>

    <div class="topo-mobile-flow" aria-hidden="true">↑ GCS rsync / cp · HTTPS /portal/assets/ ↑</div>

    <div class="topo-col topo-col--storage">
      <div class="topo-col-label">
        <span>4. Cloud Storage</span>
        <span class="topo-col-count">${storage.catalogCount} builds</span>
      </div>
      ${gcsCardHtml}
    </div>`;

  // --- Construct Real Directed Traffic Edges ---
  const hasActiveTraffic = activeSessions.length > 0 || reservations.length > 0;

  // Clients -> IAP (:443) and Clients -> Coturn (:3478)
  visibleClientIds.forEach((c, idx) => {
    const spread = visibleClientIds.length === 1 ? 0.5 : 0.28 + (idx / (visibleClientIds.length - 1)) * 0.44;
    const isLiveClient = c.kind !== 'standby';
    topoState.edges.push({
      from: c.id,
      to: 'iap',
      kind: 'h',
      tone: 'blue',
      active: isLiveClient,
      dashed: !isLiveClient,
      fromAnchor: 0.36,
      toAnchor: spread,
      label: idx === 0 ? 'WSS :443' : '',
      labelT: 0.5,
      protocol: 'HTTPS / WSS :443 (IAP)',
    });

    if (turn.configured && (c.kind === 'ws' || c.kind === 'standby')) {
      const turnActive = c.kind === 'ws' && turn.online;
      topoState.edges.push({
        from: c.id,
        to: 'turn',
        kind: 'h',
        tone: turn.online ? 'amber' : 'muted',
        active: turnActive,
        dashed: !turnActive,
        fromAnchor: 0.72,
        toAnchor: 0.45,
        label: idx === 0 ? `TURN :${turn.port}` : '',
        labelT: 0.54,
        protocol: `STUN/TURN :${turn.port}`,
      });
    }
  });

  // IAP -> Cloud Run (:8080)
  topoState.edges.push({
    from: 'iap',
    to: 'wilbur',
    kind: 'v',
    tone: 'blue',
    active: hasActiveTraffic,
    dashed: false,
    label: `JWT → :${gw.port}`,
    protocol: `IAP JWT → HTTP/WS :${gw.port}`,
  });

  // Cloud Run -> Coturn (HMAC-SHA1 credentials)
  if (turn.configured) {
    topoState.edges.push({
      from: 'wilbur',
      to: 'turn',
      kind: 'v',
      tone: turn.online ? 'amber' : 'muted',
      active: activeSessions.length > 0 && turn.online,
      dashed: true,
      label: 'HMAC cred',
      protocol: 'Ephemeral HMAC-SHA1 TURN cred',
    });
  }

  // Cloud Run -> GPU VMs (VPC Bridge :8890), Coturn -> GPU VMs (UDP Relay), GCS -> GPU VMs (rsync/cp)
  const gpuCount = nodes.length;
  const bottomOnlineIdx = nodes.reduce((last, n, i) => (n.online ? i : last), -1);
  let labelledTurnRelay = false;
  let labelledGcsSync = false;

  nodes.forEach((n, idx) => {
    const gpuId = `gpu:${n.key}`;
    const parsed = parseUrlHostPort(n.url, 8890);
    const bridgePort = n.bridgePort || parsed.port || 8890;
    const fanAnchor = gpuCount === 1 ? 0.5 : 0.25 + (idx / (gpuCount - 1)) * 0.5;
    const bridgeActive = n.bridgeConnected && (n.playersCount > 0 || n.status === 'switching' || n.status === 'reserved');

    topoState.edges.push({
      from: 'wilbur',
      to: gpuId,
      kind: 'h',
      tone: n.bridgeConnected ? 'green' : 'muted',
      active: bridgeActive,
      dashed: !n.bridgeConnected,
      fromAnchor: fanAnchor,
      toAnchor: 0.34,
      label: `VPC :${bridgePort}`,
      labelT: 0.54,
      protocol: `VPC Egress WS :${bridgePort} ↔ UE :8888`,
    });

    if (turn.configured && n.online) {
      const relayActive = turn.online && n.playersCount > 0;
      const showLabel = relayActive || (!labelledTurnRelay && idx === bottomOnlineIdx);
      if (showLabel) labelledTurnRelay = true;
      topoState.edges.push({
        from: 'turn',
        to: gpuId,
        kind: 'h',
        tone: turn.online ? 'amber' : 'muted',
        active: relayActive,
        dashed: !relayActive,
        fromAnchor: fanAnchor,
        toAnchor: 0.74,
        label: showLabel ? 'UDP Relay' : '',
        labelT: 0.44,
        protocol: `TURN UDP Relay (${turn.relayRange})`,
      });
    }

    if (storage.bucket) {
      const isSyncing = n.status === 'switching';
      const showGcsLabel = isSyncing || (!labelledGcsSync && idx === 0);
      if (showGcsLabel) labelledGcsSync = true;
      topoState.edges.push({
        from: 'gcs',
        to: gpuId,
        kind: 'h',
        tone: isSyncing ? 'gcs' : n.online ? 'gcs' : 'muted',
        active: isSyncing,
        dashed: !isSyncing,
        fromAnchor: fanAnchor,
        toAnchor: 0.5,
        label: showGcsLabel ? (isSyncing ? 'Syncing…' : 'GCS rsync') : '',
        labelT: 0.5,
        protocol: `gcloud storage rsync/cp (${bucketTitle})`,
      });
    }
  });

  // Cloud Storage -> Cloud Run (portal-assets over top corridor)
  if (storage.bucket && storage.portalAssetsUri) {
    topoState.edges.push({
      from: 'gcs',
      to: 'wilbur',
      kind: 'top-arch',
      tone: 'gcs',
      active: false,
      dashed: true,
      label: 'HTTPS /portal/assets/',
      protocol: `HTTPS GCS cache (${storage.portalAssetsUri})`,
    });
  }

  // Active Live Stream Clients -> Assigned GPU VM (Direct WebRTC UDP over bottom corridor)
  let labelledDirectUdp = false;
  visibleClientIds.forEach((c, idx) => {
    if (c.kind !== 'ws' || !c.nodeKey) return;
    const gpuId = `gpu:${c.nodeKey}`;
    if (!topoState.nodesMap.has(gpuId)) return;
    const gpuIdx = nodes.findIndex((n) => n.key === c.nodeKey);
    const isBottomGpu = gpuIdx === nodes.length - 1;
    const showLabel = !labelledDirectUdp;
    labelledDirectUdp = true;
    topoState.edges.push({
      from: c.id,
      to: gpuId,
      kind: 'bottom-arch',
      tone: 'amber',
      active: true,
      dashed: false,
      isBottomGpu,
      xOffset: idx * 8,
      label: showLabel ? 'WebRTC UDP :1024-65535' : '',
      protocol: 'Direct WebRTC Media UDP :1024-65535',
    });
  });

  // Preserve selection across 4s auto-refresh if the selected node still exists
  if (topoState.selectedNodeId && !topoState.nodesMap.has(topoState.selectedNodeId)) {
    topoState.selectedNodeId = null;
  }

  els.topologyGrid.querySelectorAll('[data-topo-node]').forEach((card) => {
    card.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectTopologyNode(card.dataset.topoNode);
    });
  });

  applyTopologySelectionVisuals();
  renderTopologyInspector(data);
  scheduleDrawTopologyEdges();
}

function renderUsers(data) {
  const users = data.users || [];
  els.usersCountPill.textContent = `${users.length} user${users.length === 1 ? '' : 's'}`;
  if (users.length === 0) {
    els.usersTbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No users recorded yet.</td></tr>';
    return;
  }

  els.usersTbody.innerHTML = users
    .map((u) => {
      const rolePill = u.isAdmin
        ? '<span class="pill pill--admin">Admin</span>'
        : '<span class="pill pill--muted">Viewer</span>';
      const statusPill =
        u.activeStreams > 0
          ? '<span class="pill pill--live">Streaming</span>'
          : '<span class="pill pill--info">Authenticated</span>';
      const lastExp = u.lastExperienceTitle
        ? `${esc(u.lastExperienceTitle)}${u.lastNodeKey ? `<span class="muted-sub mono">${esc(u.lastNodeKey)}</span>` : ''}`
        : '<span class="muted-sub">Portal only</span>';
      return `
        <tr>
          <td>
            <strong>${esc(u.email)}</strong> ${rolePill}
            ${u.iapSubject ? `<span class="muted-sub mono">IAP ID: ${esc(u.iapSubject)}</span>` : ''}
          </td>
          <td>${statusPill}</td>
          <td>${u.activeStreams} active <span class="muted-sub">${u.totalSessions} total</span></td>
          <td>${u.dispatchCount} <span class="muted-sub">${u.pageVisits} visits · ${u.apiRequests} API</span></td>
          <td>${formatDuration(u.totalStreamSeconds)}</td>
          <td>${lastExp}</td>
          <td>
            <span class="mono">${esc(u.lastIp)}</span>
            <span class="muted-sub" title="${esc(u.userAgent)}">${esc(u.browser)}</span>
          </td>
          <td>
            <span>${formatTime(u.lastSeen)}</span>
            <span class="muted-sub">First: ${formatDateTime(u.firstSeen)}</span>
          </td>
        </tr>`;
    })
    .join('');
}

function renderSessions(data) {
  const active = data.activeSessions || [];
  const reservations = data.reservations || [];
  const total = active.length + reservations.length;
  els.sessionsCountPill.textContent = `${active.length} stream${active.length === 1 ? '' : 's'} · ${reservations.length} lease${reservations.length === 1 ? '' : 's'}`;

  if (total === 0) {
    els.sessionsTbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No active streams or GPU reservations right now.</td></tr>';
    return;
  }

  const rows = [];
  for (const s of active) {
    rows.push(`
      <tr>
        <td><span class="pill pill--live">Live WS</span></td>
        <td><strong>${esc(s.email)}</strong></td>
        <td>
          ${esc(s.experienceTitle || 'Connecting...')}
          ${s.streamerId ? `<span class="muted-sub mono">${esc(s.streamerId)}</span>` : ''}
        </td>
        <td class="mono">${esc(s.nodeKey || '—')}</td>
        <td>${formatDuration(s.durationSec)} <span class="muted-sub">since ${formatTime(s.connectedAt)}</span></td>
        <td><span class="mono">${esc(s.ip)}</span><span class="muted-sub">${esc(s.browser)}</span></td>
        <td><span class="muted-sub">Active WebRTC</span></td>
      </tr>`);
  }

  for (const r of reservations) {
    rows.push(`
      <tr>
        <td><span class="pill pill--warn">Lease · ${esc(r.state)}</span></td>
        <td><strong>${esc(r.userEmail)}</strong></td>
        <td>
          ${esc(r.gameId)}${r.overflow ? ' <span class="pill pill--info">Overflow</span>' : ''}
          <span class="muted-sub mono">${esc(r.expectedStreamerId)}</span>
        </td>
        <td>${esc(r.poolLabel)}<span class="muted-sub mono">${esc(r.nodeKey)}</span></td>
        <td>TTL ${r.expiresInSec}s <span class="muted-sub">at ${formatTime(r.createdAt)}</span></td>
        <td><span class="muted-sub">—</span></td>
        <td>
          <button class="admin-action-btn admin-action-btn--danger admin-action-btn--sm" data-release-node="${esc(r.nodeKey)}">
            Release Lease
          </button>
        </td>
      </tr>`);
  }

  els.sessionsTbody.innerHTML = rows.join('');
  els.sessionsTbody.querySelectorAll('[data-release-node]').forEach((btn) => {
    btn.addEventListener('click', () => releaseNodeLease(btn.dataset.releaseNode));
  });
}

function renderNodes(data) {
  const nodes = data.nodes || [];
  const catalog = data.catalog || [];
  els.nodesCountPill.textContent = `${nodes.length} node${nodes.length === 1 ? '' : 's'}`;

  if (nodes.length === 0) {
    els.nodesTbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No GPU nodes configured.</td></tr>';
    return;
  }

  const optionsHtml = catalog
    .map((c) => `<option value="${esc(c.id)}">${esc(c.title)}</option>`)
    .join('');

  els.nodesTbody.innerHTML = nodes
    .map((n) => {
      const bridgePill = n.bridgeConnected
        ? '<span class="pill pill--live">Bridge OK</span>'
        : '<span class="pill pill--muted">Bridge Down</span>';
      const uePill = n.unrealConnected
        ? '<span class="pill pill--live">UE OK</span>'
        : '<span class="pill pill--muted">UE Idle</span>';

      return `
        <tr>
          <td>
            <strong>${esc(n.name)}</strong>
            <span class="muted-sub">${esc(n.poolLabel)} · <span class="mono">${esc(n.key)}</span> (${esc(n.zone)})</span>
          </td>
          <td>
            <span class="mono">${esc(n.machineType)}</span>
            <span class="muted-sub">${esc(n.gpuName || 'Detecting GPU...')}</span>
          </td>
          <td>${nodeStatusPill(n.status)}</td>
          <td>${bridgePill} ${uePill}<span class="muted-sub mono">${esc(n.url)}</span></td>
          <td>
            <strong>${esc(n.activeGameId || (n.switchingTo ? `Switching -> ${n.switchingTo}` : 'None'))}</strong>
            ${n.streamerId ? `<span class="muted-sub mono">${esc(n.streamerId)}</span>` : ''}
          </td>
          <td>${n.playersCount}</td>
          <td>
            <span>${esc(n.statusMessage || '—')}</span>
            <span class="muted-sub">Heartbeat: ${formatTime(n.lastSeen)}</span>
          </td>
          <td>
            <div class="node-actions">
              <span class="node-switch">
                <select class="node-select" data-switch-select="${esc(n.key)}" ${!n.online || pendingSwitchNodes.has(n.key) || pendingSyncNodes.has(n.key) ? 'disabled' : ''}>
                  ${optionsHtml}
                </select>
                <button class="admin-action-btn admin-action-btn--sm" data-switch-btn="${esc(n.key)}" ${!n.online || pendingSwitchNodes.has(n.key) || pendingSyncNodes.has(n.key) ? 'disabled' : ''}>
                  ${pendingSwitchNodes.has(n.key) ? 'Switching...' : 'Switch'}
                </button>
              </span>
              <button
                class="admin-action-btn admin-action-btn--sm"
                data-sync-node="${esc(n.key)}"
                data-sync-viewers="${Number(n.playersCount) || 0}"
                data-sync-reserved="${n.reservation ? '1' : '0'}"
                data-sync-reserved-by="${esc(n.reservation?.userEmail || '')}"
                ${!n.online || n.status === 'switching' || !n.activeGameId || pendingSyncNodes.has(n.key) || pendingSwitchNodes.has(n.key) ? 'disabled' : ''}
                title="${
                  !n.activeGameId
                    ? 'No active experience on this node — use Switch to launch one first'
                    : 'Check GCS for updates on this node and restart Unreal only if files changed'
                }"
              >
                ${pendingSyncNodes.has(n.key) ? 'Syncing...' : 'Sync'}
              </button>
              ${
                n.reservation
                  ? `<button class="admin-action-btn admin-action-btn--danger admin-action-btn--sm" data-node-release="${esc(n.key)}">Clear Lease</button>`
                  : ''
              }
            </div>
          </td>
        </tr>`;
    })
    .join('');

  els.nodesTbody.querySelectorAll('[data-sync-node]').forEach((btn) => {
    btn.addEventListener('click', () => {
      syncSingleNode(btn.dataset.syncNode, {
        viewers: Number(btn.dataset.syncViewers) || 0,
        reserved: btn.dataset.syncReserved === '1',
        reservedBy: btn.dataset.syncReservedBy || '',
      });
    });
  });

  els.nodesTbody.querySelectorAll('[data-switch-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.switchBtn;
      const sel = els.nodesTbody.querySelector(`[data-switch-select="${CSS.escape(key)}"]`);
      if (sel?.value) forceSwitchNode(key, sel.value);
    });
  });

  els.nodesTbody.querySelectorAll('[data-node-release]').forEach((btn) => {
    btn.addEventListener('click', () => releaseNodeLease(btn.dataset.nodeRelease));
  });
}

function renderCatalog(data) {
  const catalog = data.catalog || [];
  if (catalog.length === 0) {
    els.catalogTbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No experiences configured.</td></tr>';
    return;
  }

  els.catalogTbody.innerHTML = catalog
    .map((c) => {
      const modePill =
        c.syncMode === 'folder-rsync'
          ? '<span class="pill pill--live">Folder rsync</span>'
          : '<span class="pill pill--info">Zip Archive</span>';
      const isSyncing = pendingSyncGames.has(c.id) || pendingSyncAll;
      return `
        <tr>
          <td>
            <strong>${esc(c.title)}</strong>
            <span class="muted-sub mono">${esc(c.id)}</span>
          </td>
          <td>
            ${modePill}
            <span class="muted-sub mono">${esc(c.gcsUri)}</span>
          </td>
          <td>
            <span>${esc(c.preferredPoolLabel)}</span>
            <span class="muted-sub">${c.allowPoolOverflow ? 'Overflow enabled' : 'Strict pool'}</span>
          </td>
          <td class="mono">${esc(c.resolution)}<span class="muted-sub">${esc(c.codec)}</span></td>
          <td>
            <button class="admin-action-btn admin-action-btn--sm" data-sync-game="${esc(c.id)}" ${isSyncing ? 'disabled' : ''} title="Sync latest GCS build onto idle GPUs currently running ${esc(c.title)}">
              ${pendingSyncGames.has(c.id) ? 'Syncing...' : 'Sync idle GPUs'}
            </button>
          </td>
        </tr>`;
    })
    .join('');

  els.catalogTbody.querySelectorAll('[data-sync-game]').forEach((btn) => {
    btn.addEventListener('click', () => syncFleet(btn.dataset.syncGame));
  });
}

function renderSystem(data) {
  const { server, auth, wilburStreamers } = data;
  const streamersText =
    wilburStreamers && wilburStreamers.length > 0
      ? wilburStreamers.map((s) => `${s.id} (${(s.subscribers || []).length} sub)`).join(', ')
      : 'None connected';

  const items = [
    { k: 'Region', v: server.region },
    { k: 'Dispatch Mode', v: server.dispatchMode },
    { k: 'TURN / STUN Relay', v: server.turnEndpoint },
    { k: 'GCS Builds Bucket', v: server.buildsBucket || '—' },
    { k: 'Portal Assets GCS', v: server.portalAssetsUri || 'Bundled local assets' },
    { k: 'IAP Header Enforced', v: auth.enforceIapHeader ? 'Yes (Strict)' : 'No (Local Dev)' },
    { k: 'Admin Emails', v: (auth.adminEmails || []).join(', ') || 'None' },
    { k: 'Allowed Emails', v: (auth.allowedEmails || []).join(', ') || 'All domain users' },
    { k: 'Allowed Domains', v: (auth.allowedDomains || []).join(', ') || 'None (email allowlist only)' },
    { k: 'Node.js Runtime', v: `${server.nodeVersion} · started ${formatDateTime(server.startedAt)}` },
    { k: 'Wilbur Streamers', v: streamersText },
  ];

  els.systemGrid.innerHTML = items
    .map(
      (item) => `
      <div class="kv-item">
        <div class="kv-label">${esc(item.k)}</div>
        <div class="kv-value mono">${esc(item.v)}</div>
      </div>`
    )
    .join('');
}

function renderRecentSessions(data) {
  const list = data.recentSessions || [];
  els.recentCountPill.textContent = `${list.length} recent`;
  if (list.length === 0) {
    els.recentTbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No completed streaming sessions recorded yet.</td></tr>';
    return;
  }

  els.recentTbody.innerHTML = list
    .slice(0, 30)
    .map(
      (s) => `
      <tr>
        <td><strong>${esc(s.email)}</strong></td>
        <td>${esc(s.experienceTitle || '—')}<span class="muted-sub mono">${esc(s.streamerId || '')}</span></td>
        <td class="mono">${esc(s.nodeKey || '—')}</td>
        <td>${formatDuration(s.durationSec)}</td>
        <td><span class="mono">${esc(s.ip)}</span><span class="muted-sub">${esc(s.browser)}</span></td>
        <td>${formatDateTime(s.endedAt)}</td>
      </tr>`
    )
    .join('');
}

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
    showToast(`Cleared reservation lease on ${nodeKey}.`);
    await fetchOverview();
  } catch (err) {
    showToast(`Error: ${err.message}`);
  }
}

async function promptForceSync(nodeKey, { viewers = 0, reserved = false, reservedBy = '' } = {}) {
  if (viewers > 0) {
    const who = viewers === 1 ? '1 viewer is' : `${viewers} viewers are`;
    return confirmDanger({
      title: `Force sync ${nodeKey}?`,
      message: `${who} connected to this node. Syncing checks GCS and restarts Unreal if updated (disconnecting active viewers).`,
      confirmLabel: 'Disconnect and sync',
    });
  }
  if (reserved) {
    const holder = reservedBy ? `${reservedBy} holds` : 'A viewer holds';
    return confirmDanger({
      title: `Clear lease and sync ${nodeKey}?`,
      message: `${holder} an active reservation lease on this node. Forcing sync clears their lease so this node can update.`,
      confirmLabel: 'Clear lease and sync',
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
    showToast(data.message || `GCS sync started on ${nodeKey}.`);
    await fetchOverview();
  } catch (err) {
    showToast(`Sync failed: ${err.message}`, 'error');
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
      data.message || 'GCS sync triggered on idle GPUs.',
      hasFailed ? 'warn' : 'default'
    );
    await fetchOverview();
  } catch (err) {
    showToast(`Sync failed: ${err.message}`, 'error');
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
    showToast(data.message || `Switching ${nodeKey} to ${gameId}...`);
    await fetchOverview();
  } catch (err) {
    showToast(`Switch failed: ${err.message}`, 'error');
  } finally {
    pendingSwitchNodes.delete(nodeKey);
    if (latestData) renderNodes(latestData);
  }
}

async function fetchOverview() {
  try {
    const res = await fetch('/api/admin/overview', { cache: 'no-store' });
    if (res.status === 403) {
      els.subtitle.textContent = '403 Forbidden: Admin privileges required.';
      showToast('Access denied: Admin privileges required.');
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    latestData = data;

    if (data.portalTitle) {
      document.title = `Admin Console · ${data.portalTitle}`;
      els.portalTitle.textContent = data.portalTitle;
    }
    if (data.user?.email) {
      els.adminEmail.textContent = data.user.email;
      els.adminAvatar.textContent = data.user.email[0].toUpperCase();
    }
    els.subtitle.textContent = `Region ${data.server.region} · ${data.pools.length} heterogeneous GPU pool(s) · Exclusive 1:1 viewer dispatch`;
    els.lastUpdated.textContent = `Updated ${formatTime(data.generatedAt)}`;

    renderKpis(data);
    renderTopology(data);
    renderUsers(data);
    renderSessions(data);
    renderNodes(data);
    renderCatalog(data);
    renderSystem(data);
    renderRecentSessions(data);
    renderAuditLog(data);
  } catch (err) {
    showToast(`Failed to load telemetry: ${err.message}`);
  }
}

function scheduleRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  if (els.autoRefreshCb.checked) {
    refreshTimer = setInterval(fetchOverview, 4000);
  }
}

els.autoRefreshCb.addEventListener('change', scheduleRefresh);
els.refreshBtn.addEventListener('click', () => {
  fetchOverview();
  showToast('Telemetry refreshed.');
});
els.topologyToggleBtn?.addEventListener('click', () => {
  topoState.collapsed = !topoState.collapsed;
  els.topologyBody?.classList.toggle('hidden', topoState.collapsed);
  els.topologyPanel?.classList.toggle('topo-panel--collapsed', topoState.collapsed);
  els.topologyToggleBtn.textContent = topoState.collapsed ? 'Expand' : 'Collapse';
  els.topologyToggleBtn.setAttribute('aria-expanded', topoState.collapsed ? 'false' : 'true');
  if (!topoState.collapsed) {
    scheduleDrawTopologyEdges();
  }
});
els.topologyStage?.addEventListener('click', (ev) => {
  if (!ev.target.closest('[data-topo-node]') && topoState.selectedNodeId) {
    selectTopologyNode(null);
  }
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && topoState.selectedNodeId && !els.confirmDialog?.open) {
    selectTopologyNode(null);
  }
});
if (typeof ResizeObserver !== 'undefined' && els.topologyStage) {
  topoState.resizeObserver = new ResizeObserver(() => {
    if (!topoState.collapsed) scheduleDrawTopologyEdges();
  });
  topoState.resizeObserver.observe(els.topologyStage);
}
window.addEventListener('resize', () => {
  if (!topoState.collapsed) scheduleDrawTopologyEdges();
});
els.syncAllIdleBtn?.addEventListener('click', () => {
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
  const blob = new Blob([JSON.stringify(latestData, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `stream-3d-worlds-admin-${new Date().toISOString().replaceAll(':', '-')}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});
els.clearAuditBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/admin/audit/clear', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    showToast('Audit log cleared.');
    await fetchOverview();
  } catch (err) {
    showToast(`Failed to clear log: ${err.message}`);
  }
});

fetchOverview();
scheduleRefresh();
