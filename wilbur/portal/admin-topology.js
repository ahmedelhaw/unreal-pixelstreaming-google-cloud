// Network diagram for the Operations section of the admin console: how visitors, the gateway,
// GPU servers, TURN relays and storage connect, with live traffic paths. Collapsed by default;
// nothing is drawn until it is opened.

const els = {
  topologyPanel: document.getElementById('topology-panel'),
  topologySubtitle: document.getElementById('topology-subtitle'),
  topologyToggleBtn: document.getElementById('topology-toggle-btn'),
  topologyBody: document.getElementById('topology-body'),
  topologyStage: document.getElementById('topology-stage'),
  topologySvg: document.getElementById('topology-svg'),
  topologyLabelsSvg: document.getElementById('topology-labels-svg'),
  topologyGrid: document.getElementById('topology-grid'),
  topologyInspector: document.getElementById('topology-inspector'),
};

let latestData = null;

const TOPO_ICONS = {
  iap: '/portal/assets/icons/iap.png',
  cloudRun: '/portal/assets/icons/cloud-run.png',
  computeEngine: '/portal/assets/icons/compute-engine.png',
  cloudStorage: '/portal/assets/icons/cloud-storage.png',
  unreal: '/portal/assets/unreal-engine-logo.png',
};

const topoState = {
  collapsed: true,
  selectedNodeId: null,
  nodesMap: new Map(),
  edges: [],
  rafId: 0,
  resizeObserver: null,
};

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

function setTopologyCollapsed(collapsed) {
  topoState.collapsed = collapsed;
  els.topologyBody?.classList.toggle('hidden', collapsed);
  els.topologyPanel?.classList.toggle('topo-panel--collapsed', collapsed);
  if (els.topologyToggleBtn) {
    els.topologyToggleBtn.textContent = collapsed ? 'Show diagram' : 'Hide diagram';
    els.topologyToggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }
  if (!collapsed && latestData) renderTopology(latestData);
}

// Called with every fresh overview. The diagram is only rebuilt while it is open.
export function updateTopology(data) {
  latestData = data;
  if (!topoState.collapsed) renderTopology(data);
}

els.topologyToggleBtn?.addEventListener('click', () => {
  setTopologyCollapsed(!topoState.collapsed);
});
els.topologyStage?.addEventListener('click', (ev) => {
  if (!ev.target.closest('[data-topo-node]') && topoState.selectedNodeId) {
    selectTopologyNode(null);
  }
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && topoState.selectedNodeId && !document.querySelector('dialog[open]')) {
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
