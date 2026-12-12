import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

import { ABANDONED_JOB_TIMEOUT_MS, blocksNewLaunch, findActiveLaunch, isJobAbandoned } from './launch-guard.mjs';
import { createActivityLog, toClientActivity } from './activity-log.mjs';
import { HEARTBEAT_MS, createStateSync, mergeActivity, mergeSessions, mergeUserLists } from './portal-state.mjs';
import {
  doesNodeMatchResolution,
  extractResolutionFromStatus,
  normalizeRequestedResolution,
} from './resolution.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORTAL_DIR = path.join(__dirname, 'portal');
const GATEWAY_STARTED_AT = new Date();

// ---------------------------------------------------------------------------
// Configuration (from Cloud Run environment variables / Secret Manager)
// ---------------------------------------------------------------------------
const PORT = Number.parseInt(process.env.PORT || '8080', 10);
const WILBUR_DIR = process.env.WILBUR_DIR || '/app/wilbur/SignallingWebServer';
const WILBUR_PLAYER_PORT = Number.parseInt(process.env.WILBUR_PLAYER_PORT || '8081', 10);
const WILBUR_STREAMER_PORT = Number.parseInt(process.env.WILBUR_STREAMER_PORT || '8888', 10);
const WILBUR_SFU_PORT = Number.parseInt(process.env.WILBUR_SFU_PORT || '8889', 10);

const TURN_HOST = (process.env.TURN_HOST || '').trim();
const TURN_PORT = (process.env.TURN_PORT || '3478').trim();
const TURN_SHARED_SECRET = (process.env.TURN_SHARED_SECRET || '').trim();
const TURN_TTL = (process.env.TURN_TTL || '3600').trim();
const SERVICE_NAME = (process.env.K_SERVICE || 'pixelstreaming-wilbur').trim();
const SERVICE_REVISION = (process.env.K_REVISION || 'local-dev').trim();
const VPC_NETWORK = (process.env.VPC_NETWORK || '').trim();
const VPC_SUBNET = (process.env.VPC_SUBNET || '').trim();
const VPC_SUBNET_CIDR = (process.env.VPC_SUBNET_CIDR || '').trim();
const TURN_VM_NAME = (process.env.TURN_VM_NAME || '').trim();
const TURN_INTERNAL_IP = (process.env.TURN_INTERNAL_IP || '').trim();
const TURN_ZONE = (process.env.TURN_ZONE || '').trim();
const TURN_MACHINE_TYPE = (process.env.TURN_MACHINE_TYPE || '').trim();
const TURN_RELAY_RANGE = (process.env.TURN_RELAY_RANGE || '49152-65535').trim();
const TURN_REGIONS_RAW = (process.env.TURN_REGIONS_JSON || '').trim();

const STREAMER_BRIDGE_TOKEN = (process.env.STREAMER_BRIDGE_TOKEN || '').trim();
const PORTAL_TITLE = (process.env.PORTAL_TITLE || 'Stream 3D Worlds').trim();
// Optional link to an external feedback form (for example a Google Form). Only https links are
// passed on to the portal; anything else hides the Feedback button.
const FEEDBACK_URL = (() => {
  const raw = (process.env.FEEDBACK_URL || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
})();
const SERVER_REGION = (process.env.SERVER_REGION || 'asia-south1').trim();
const UNREAL_BUILDS_BUCKET = (process.env.UNREAL_BUILDS_BUCKET || '').trim();
// Object in the builds bucket where the admin console's history is saved (for example
// "portal-state/history.json"). Empty keeps the history in memory only.
const PORTAL_STATE_OBJECT = (process.env.PORTAL_STATE_OBJECT || '').trim().replace(/^\/+/, '');
// Standard variable for pointing Cloud Storage clients at a local emulator (used for testing).
const STORAGE_EMULATOR_HOST = (process.env.STORAGE_EMULATOR_HOST || '').trim().replace(/\/+$/, '');
const STORAGE_API_BASE = !STORAGE_EMULATOR_HOST
  ? 'https://storage.googleapis.com'
  : /^https?:\/\//i.test(STORAGE_EMULATOR_HOST)
  ? STORAGE_EMULATOR_HOST
  : `http://${STORAGE_EMULATOR_HOST}`;
const PORTAL_ASSETS_PREFIX = (process.env.PORTAL_ASSETS_PREFIX || 'portal-assets/')
  .trim()
  .replace(/^\/+/, '')
  .replace(/\/?$/, '/');
const GCS_ASSET_TTL_MS = 10_000;
const GCS_ASSET_MAX_CACHE_BYTES = 64 * 1024 * 1024;

const CONNECT_RESERVATION_TTL_MS = 35_000;
const SWITCH_RESERVATION_TTL_MS = 300_000;
const COLD_START_RESERVATION_TTL_MS = 600_000;
const LOBBY_PRESENCE_TTL_MS = 30_000;
const MAX_AUDIT_EVENTS = 300;
const MAX_RECENT_SESSIONS = 100;

const GCP_PROJECT_ID = (process.env.GCP_PROJECT_ID || '').trim();
const ON_DEMAND_GPU_MODE = (process.env.ON_DEMAND_GPU_MODE || 'false').toLowerCase() === 'true';
const PREFER_SPOT_GPUS = (process.env.PREFER_SPOT_GPUS || 'true').toLowerCase() === 'true';
const GPU_IDLE_STOP_MINUTES = Math.max(0, Number.parseInt(process.env.GPU_IDLE_STOP_MINUTES || '15', 10) || 0);
const GPU_IDLE_STOP_MS = GPU_IDLE_STOP_MINUTES * 60 * 1000;
const GPU_SERVICE_ACCOUNT = (process.env.GPU_SERVICE_ACCOUNT || '').trim();
const GPU_NETWORK_TAG = (process.env.GPU_NETWORK_TAG || 'pixelstreaming-gpu').trim();
const GPU_WINDOWS_IMAGE = (process.env.GPU_WINDOWS_IMAGE || 'windows-cloud/windows-2025').trim();
const GPU_DRIVER_INSTALLER_URL = (process.env.GPU_DRIVER_INSTALLER_URL || '').trim();
const GPU_ADMIN_USERNAME = (process.env.GPU_ADMIN_USERNAME || 'pixeladmin').trim();
const GPU_ADMIN_PASSWORD_SECRET = (process.env.GPU_ADMIN_PASSWORD_SECRET || '').trim();
const GPU_BRIDGE_SECRET = (process.env.GPU_BRIDGE_SECRET || '').trim();
const GPU_VPC_CIDRS = (process.env.GPU_VPC_CIDRS || '').trim();
const GPU_ENABLE_SECURE_BOOT = (process.env.GPU_ENABLE_SECURE_BOOT || 'true').toLowerCase() !== 'false';
const GPU_NO_EXTERNAL_IP = (process.env.GPU_NO_EXTERNAL_IP || 'false').toLowerCase() === 'true';

const ENFORCE_IAP_HEADER = (process.env.ENFORCE_IAP_HEADER || 'false').toLowerCase() === 'true';
const IS_CLOUD_RUN = Boolean((process.env.K_SERVICE || '').trim());
const ALLOW_PUBLIC_ACCESS =
  (process.env.ALLOW_PUBLIC_ACCESS || 'false').toLowerCase() === 'true' ||
  (IS_CLOUD_RUN && !ENFORCE_IAP_HEADER);
const ADMIN_ACCESS_TOKEN = (process.env.ADMIN_ACCESS_TOKEN || '').trim();
const ADMIN_SESSION_COOKIE = 'ps_admin_session';
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const ALLOWED_DOMAINS = (process.env.ALLOWED_DOMAINS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase().replace(/^@/, ''))
  .filter(Boolean);
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function parseJsonEnv(name, fallback) {
  const raw = (process.env[name] || '').trim();
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[gateway] Failed to parse ${name}: ${err.message}`);
    return fallback;
  }
}

function parseBridgeEndpoint(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return {
      host: u.hostname || '',
      port: Number.parseInt(u.port || '8890', 10) || 8890,
    };
  } catch {
    return { host: '', port: 8890 };
  }
}

function inferRegionFromZone(zone = '') {
  const parts = String(zone || '').trim().split('-').filter(Boolean);
  return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : SERVER_REGION;
}

const GAMES_CATALOG = parseJsonEnv('GAMES_CATALOG_JSON', []);
const GPU_BRIDGE_TARGETS = parseJsonEnv('GPU_BRIDGE_TARGETS_JSON', [])
  .map((entry, idx) => {
    if (typeof entry === 'string') {
      const parsed = parseBridgeEndpoint(entry);
      return {
        key: `gpu-${idx + 1}`,
        name: `gpu-${idx + 1}`,
        pool: 'default',
        poolLabel: 'GPU Pool',
        machineType: '',
        gpuLabel: '',
        region: SERVER_REGION,
        zone: '',
        defaultGameId: '',
        internalIp: parsed.host,
        publicIp: '',
        bridgePort: parsed.port,
        url: entry,
      };
    }
    if (!entry || (!entry.url && !entry.name && !entry.key)) return null;
    const key = entry.key || entry.name || `gpu-${idx + 1}`;
    const pool = entry.pool || 'default';
    const parsed = entry.url ? parseBridgeEndpoint(entry.url) : { host: '', port: 8890 };
    const zone = (entry.zone || '').trim();
    return {
      key,
      name: entry.name || key,
      pool,
      poolLabel: entry.poolLabel || `${pool.toUpperCase()}${entry.gpuLabel ? ` · ${entry.gpuLabel}` : ''}`,
      machineType: entry.machineType || '',
      gpuLabel: entry.gpuLabel || '',
      region: (entry.region || inferRegionFromZone(zone) || SERVER_REGION).trim(),
      zone,
      subnetwork: (entry.subnetwork || '').trim(),
      attachAccelerator: Boolean(entry.attachAccelerator),
      accelType: (entry.accelType || '').trim(),
      gpuCount: Number.parseInt(String(entry.gpuCount || 1), 10) || 1,
      bootDiskGb: Number.parseInt(String(entry.bootDiskGb || 100), 10) || 100,
      bootDiskType: (entry.bootDiskType || 'hyperdisk-balanced').trim(),
      defaultGameId: (entry.defaultGameId || '').trim(),
      defaultGameGcsUri: (entry.defaultGameGcsUri || '').trim(),
      defaultGameResolution: (entry.defaultGameResolution || '1920x1080').trim(),
      defaultGameCodec: (entry.defaultGameCodec || 'H264').trim(),
      defaultGameExtraArgs: (entry.defaultGameExtraArgs || '').trim(),
      internalIp: (entry.internalIp || parsed.host || '').trim(),
      publicIp: (entry.publicIp || '').trim(),
      bridgePort: Number.parseInt(String(entry.bridgePort || parsed.port || 8890), 10) || 8890,
      url: (entry.url || '').trim(),
    };
  })
  .filter(Boolean);

// ---------------------------------------------------------------------------
// 0. Telemetry, Authenticated Users Registry, Active Streams & Audit Log
// ---------------------------------------------------------------------------
const authenticatedUsers = new Map(); // email -> user stats record
const activeWsSessions = new Map();   // sessionId -> live viewer WebSocket session
const recentSessions = [];            // completed viewer streaming sessions (newest first)
const auditEvents = [];               // security & operational events (newest first)
let auditSeq = 0;
// Hourly visitor/player history and a people-activity feed for the admin console: what this
// gateway instance has seen since it started. Earlier instances' history is read from the
// bucket (see "History storage" below) and added to it when the console asks.
const activityLog = createActivityLog({ startedAt: GATEWAY_STARTED_AT.getTime() });
let historyDirty = false; // something worth saving happened since the last save

function getClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').trim();
  if (xff) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function summarizeUserAgent(ua = '') {
  const s = String(ua || '');
  if (!s) return 'Unknown';
  let browser = 'Browser';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/Chrome\//i.test(s) && !/Chromium/i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) browser = 'Safari';
  else if (/curl\//i.test(s)) browser = 'curl';

  let os = '';
  if (/Windows/i.test(s)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(s)) os = 'macOS';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/iPhone|iPad|iOS/i.test(s)) os = 'iOS';
  else if (/Linux/i.test(s)) os = 'Linux';
  else if (/CrOS/i.test(s)) os = 'ChromeOS';

  return os ? `${browser} · ${os}` : browser;
}

function recordAudit(type, { severity = 'info', email = '', ip = '', message = '', meta = {} } = {}) {
  auditSeq += 1;
  auditEvents.unshift({
    id: auditSeq,
    ts: new Date().toISOString(),
    type,
    severity,
    email: email || '',
    ip: ip || '',
    message,
    meta,
  });
  if (auditEvents.length > MAX_AUDIT_EVENTS) {
    auditEvents.length = MAX_AUDIT_EVENTS;
  }
}

function recordUserActivity(user, req, { isPageVisit = false, isPortalVisit = false, isApi = false } = {}) {
  if (!user || !user.email) return null;
  const now = new Date().toISOString();
  const ip = getClientIp(req);
  const ua = String(req.headers['user-agent'] || '');
  const browser = summarizeUserAgent(ua);
  const iapSubject = String(req.headers['x-goog-authenticated-user-id'] || '')
    .replace(/^accounts\.google\.com:/i, '')
    .trim();

  let rec = authenticatedUsers.get(user.email);
  const isNew = !rec;
  if (!rec) {
    rec = {
      email: user.email,
      iapSubject,
      iapAuthenticated: Boolean(user.iapAuthenticated),
      isAdmin: Boolean(user.isAdmin),
      firstSeen: now,
      lastSeen: now,
      lastIp: ip,
      ips: new Set([ip]),
      userAgent: ua,
      browser,
      pageVisits: 0,
      apiRequests: 0,
      dispatchCount: 0,
      totalSessions: 0,
      totalStreamSeconds: 0,
      lastPath: '',
      lastExperienceId: '',
      lastExperienceTitle: '',
      lastNodeKey: '',
      lastLobbyPingMs: 0,
      leftLobbyAtMs: 0,
      displayName: '',
      portalVisited: false,
    };
    authenticatedUsers.set(user.email, rec);
  }

  rec.lastSeen = now;
  const reqPath = (req.url || '/').split('?')[0];
  // Being on the admin console is not being in the visitor lobby.
  const isAdminPath = reqPath === '/admin' || reqPath === '/admin/' || reqPath.startsWith('/api/admin/');
  if (reqPath !== '/api/lobby/leave' && !isAdminPath) {
    rec.lastLobbyPingMs = Date.now();
    rec.leftLobbyAtMs = 0;
  }
  rec.lastIp = ip;
  if (ip) rec.ips.add(ip);
  if (ua) {
    rec.userAgent = ua;
    rec.browser = browser;
  }
  if (iapSubject && !rec.iapSubject) rec.iapSubject = iapSubject;
  rec.iapAuthenticated = Boolean(user.iapAuthenticated);
  rec.isAdmin = Boolean(user.isAdmin);
  if (isPageVisit) rec.pageVisits += 1;
  if (isApi) rec.apiRequests += 1;
  rec.lastPath = (req.url || '/').split('?')[0];

  // A person is "new" on their first visit to the portal itself, not when an admin page or
  // an API call is the first thing seen from them, and not when the saved history already
  // knows them from before this instance started.
  if (isPortalVisit) {
    if (!rec.portalVisited) {
      rec.portalVisited = true;
      if (!visitedBeforeThisInstance(user.email)) activityLog.recordNewPerson(user.email);
    }
    activityLog.recordVisit(user.email);
  }
  historyDirty = true;

  if (isNew) {
    recordAudit('auth_first_seen', {
      severity: 'auth',
      email: user.email,
      ip,
      message: `${user.email} authenticated via ${
        user.adminAuthenticated
          ? 'Admin Token'
          : user.iapAuthenticated
          ? 'Google Cloud IAP'
          : ALLOW_PUBLIC_ACCESS
          ? 'Public Guest'
          : 'local-dev'
      } (${browser})`,
      meta: { isAdmin: user.isAdmin, browser },
    });
  } else if (isPageVisit) {
    recordAudit('portal_visit', {
      severity: 'info',
      email: user.email,
      ip,
      message: `${user.email} opened ${rec.lastPath}`,
      meta: { path: rec.lastPath, browser },
    });
  }

  return rec;
}

function resolveExperienceByStreamerId(streamerId) {
  if (!streamerId) return { game: null, nodeKey: '' };
  const parts = streamerId.split('--');
  const candidateGameId = parts.length > 1 ? parts.slice(0, -1).join('--') : streamerId;
  const candidateNodeKey = parts.length > 1 ? parts[parts.length - 1] : '';
  const game = GAMES_CATALOG.find((g) => g.id === candidateGameId || g.id === streamerId) || null;
  let nodeKey = candidateNodeKey && gpuBridgeState.has(candidateNodeKey) ? candidateNodeKey : '';
  if (!nodeKey) {
    for (const n of gpuBridgeState.values()) {
      if (n.activeStreamerId === streamerId || n.activeGameId === candidateGameId) {
        nodeKey = n.key;
        break;
      }
    }
  }
  return { game, nodeKey };
}

// ---------------------------------------------------------------------------
// 1. Launch Epic Wilbur Signalling Server on loopback ports
// ---------------------------------------------------------------------------
let wilburProc = null;
let wilburReady = false;
let shuttingDown = false;

function buildPeerOptionsFile() {
  const iceServers = [];
  if (TURN_HOST) {
    iceServers.push({
      urls: [
        `stun:${TURN_HOST}:${TURN_PORT}`,
        `turn:${TURN_HOST}:${TURN_PORT}?transport=udp`,
        `turn:${TURN_HOST}:${TURN_PORT}?transport=tcp`,
      ],
    });
  } else {
    iceServers.push({ urls: ['stun:stun.l.google.com:19302'] });
  }
  const filePath = '/tmp/peer_options.json';
  fs.writeFileSync(filePath, JSON.stringify({ iceServers }), { mode: 0o600 });
  return filePath;
}

const TURN_ENDPOINTS_BY_REGION = (() => {
  const map = new Map();
  if (TURN_REGIONS_RAW) {
    try {
      const parsed = JSON.parse(TURN_REGIONS_RAW);
      if (parsed && typeof parsed === 'object') {
        for (const [regionKey, ep] of Object.entries(parsed)) {
          if (!ep || typeof ep !== 'object') continue;
          const region = String(ep.region || regionKey || '').trim();
          const publicIp = String(ep.publicIp || '').trim();
          const internalIp = String(ep.internalIp || '').trim();
          if (!region || (!publicIp && !internalIp)) continue;
          map.set(region, {
            region,
            zone: String(ep.zone || '').trim(),
            vmName: String(ep.vmName || '').trim(),
            machineType: String(ep.machineType || TURN_MACHINE_TYPE || '').trim(),
            publicIp,
            internalIp,
            port: Number.parseInt(String(ep.port || TURN_PORT || 3478), 10) || 3478,
            primary: Boolean(ep.primary),
          });
        }
      }
    } catch (err) {
      console.error(`[gateway] Failed to parse TURN_REGIONS_JSON: ${err.message}`);
    }
  }
  if (map.size === 0 && (TURN_HOST || TURN_INTERNAL_IP)) {
    const primaryRegion = SERVER_REGION || 'primary';
    map.set(primaryRegion, {
      region: primaryRegion,
      zone: TURN_ZONE || '',
      vmName: TURN_VM_NAME || 'pixelstreaming-turn',
      machineType: TURN_MACHINE_TYPE || '',
      publicIp: TURN_HOST,
      internalIp: TURN_INTERNAL_IP,
      port: Number.parseInt(TURN_PORT, 10) || 3478,
      primary: true,
    });
  }
  return map;
})();

const PRIMARY_TURN_ENDPOINT =
  Array.from(TURN_ENDPOINTS_BY_REGION.values()).find((ep) => ep.primary) ||
  Array.from(TURN_ENDPOINTS_BY_REGION.values())[0] ||
  null;

function resolveTurnForRegion(region) {
  const key = String(region || '').trim();
  if (key && TURN_ENDPOINTS_BY_REGION.has(key)) {
    return TURN_ENDPOINTS_BY_REGION.get(key);
  }
  return PRIMARY_TURN_ENDPOINT;
}

function buildRegionStunEndpoints(regions = []) {
  const endpoints = {};
  for (const [region, ep] of TURN_ENDPOINTS_BY_REGION.entries()) {
    if (ep?.publicIp) {
      endpoints[region] = `stun:${ep.publicIp}:${ep.port || 3478}`;
    }
  }
  // Map sibling regions in the same macro-region (e.g. europe-north1 -> europe-west4)
  // to their shared regional Coturn relay so macro-region TURN topologies measure real UDP RTT.
  for (const rawRegion of regions) {
    const region = String(rawRegion || '').trim();
    if (!region || endpoints[region]) continue;
    const macro = region.split('-')[0];
    if (!macro) continue;
    const resolved = resolveTurnForRegion(region);
    if (resolved?.publicIp && String(resolved.region || '').split('-')[0] === macro) {
      endpoints[region] = `stun:${resolved.publicIp}:${resolved.port || 3478}`;
      continue;
    }
    for (const ep of TURN_ENDPOINTS_BY_REGION.values()) {
      if (ep?.publicIp && String(ep.region || '').split('-')[0] === macro) {
        endpoints[region] = `stun:${ep.publicIp}:${ep.port || 3478}`;
        break;
      }
    }
  }
  return endpoints;
}

function rewriteConfigTurnHost(data, isBinary, targetHost) {
  if (isBinary || !TURN_HOST || !targetHost || targetHost === TURN_HOST) return null;
  const raw = typeof data === 'string' ? data : data.toString('utf8');
  if (!raw.includes(TURN_HOST)) return null;
  try {
    const msg = JSON.parse(raw);
    if (msg?.type === 'config' && Array.isArray(msg?.peerConnectionOptions?.iceServers)) {
      for (const srv of msg.peerConnectionOptions.iceServers) {
        if (Array.isArray(srv.urls)) {
          srv.urls = srv.urls.map((u) => String(u).replaceAll(TURN_HOST, targetHost));
        } else if (typeof srv.urls === 'string') {
          srv.urls = srv.urls.replaceAll(TURN_HOST, targetHost);
        }
      }
      return JSON.stringify(msg);
    }
  } catch {
    // Forward unmodified if payload isn't JSON
  }
  return null;
}

function buildTurnSecretFile() {
  if (!TURN_HOST || !TURN_SHARED_SECRET) return null;
  const filePath = '/tmp/turn_secret';
  fs.writeFileSync(filePath, TURN_SHARED_SECRET, { mode: 0o600 });
  return filePath;
}

function startWilbur() {
  const peerOptionsFile = buildPeerOptionsFile();
  const turnSecretFile = buildTurnSecretFile();
  const wilburEntry = path.join(WILBUR_DIR, 'dist', 'index.js');
  const httpRoot = path.join(WILBUR_DIR, 'www');

  const args = [
    wilburEntry,
    '--no_config',
    '--serve',
    '--rest_api',
    '--reverse-proxy',
    '--http_root', httpRoot,
    '--homepage', 'player.html',
    '--player_port', String(WILBUR_PLAYER_PORT),
    '--streamer_port', String(WILBUR_STREAMER_PORT),
    '--sfu_port', String(WILBUR_SFU_PORT),
    '--streamer_host', '127.0.0.1',
    '--sfu_host', '127.0.0.1',
    '--peer_options_file', peerOptionsFile,
    '--log_folder', '/tmp/wilbur-logs',
    '--log_level_console', 'info',
    '--log_level_file', 'warning',
  ];

  if (turnSecretFile) {
    args.push('--turn_secret_file', turnSecretFile, '--turn_ttl', TURN_TTL);
  }

  console.log(`[gateway] Launching Wilbur on 127.0.0.1:${WILBUR_PLAYER_PORT} (streamer :${WILBUR_STREAMER_PORT})`);
  wilburProc = spawn(process.execPath, args, {
    cwd: WILBUR_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  wilburProc.stdout.on('data', (chunk) => process.stdout.write(`[wilbur] ${chunk}`));
  wilburProc.stderr.on('data', (chunk) => process.stderr.write(`[wilbur] ${chunk}`));

  wilburProc.on('exit', (code, signal) => {
    wilburReady = false;
    console.error(`[gateway] Wilbur exited (code=${code}, signal=${signal})`);
    recordAudit('wilbur_exit', {
      severity: 'warn',
      message: `Wilbur process exited (code=${code}, signal=${signal}); restarting`,
    });
    if (!shuttingDown) {
      setTimeout(startWilbur, 2000);
    }
  });
}

async function probeWilburReady() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${WILBUR_PLAYER_PORT}/api/streamers`, { timeout: 1500 }, (res) => {
      res.resume();
      wilburReady = res.statusCode === 200;
      if (!wilburReady) {
        console.warn(`[gateway] Wilbur /api/streamers returned HTTP ${res.statusCode}`);
      }
      resolve(wilburReady);
    });
    req.on('error', () => {
      wilburReady = false;
      resolve(false);
    });
    req.on('timeout', () => {
      req.destroy();
      wilburReady = false;
      resolve(false);
    });
  });
}

async function fetchWilburStreamers() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${WILBUR_PLAYER_PORT}/api/streamers`, { timeout: 2000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          console.warn(`[gateway] /api/streamers returned HTTP ${res.statusCode}: ${body.slice(0, 200)}`);
          return resolve([]);
        }
        try {
          const parsed = JSON.parse(body);
          if (!Array.isArray(parsed)) return resolve([]);
          const normalized = parsed
            .map((item) => {
              if (typeof item === 'string') return { id: item, streaming: true, subscribers: [] };
              if (item && typeof item === 'object') {
                return {
                  id: item.id || item.streamerId || item.name || '',
                  streaming: item.streaming !== false,
                  subscribers: item.subscribers || item.players || [],
                };
              }
              return null;
            })
            .filter(
              (item) =>
                item &&
                item.id &&
                item.streaming &&
                !/^UnknownStreamer\d*$/i.test(item.id)
            );
          resolve(normalized);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
  });
}

// ---------------------------------------------------------------------------
// 2. Private-VPC Streamer Bridges & Heterogeneous GPU Pool State
//    Avoids exposing port 8888 publicly and works cleanly alongside Direct IAP.
// ---------------------------------------------------------------------------
const gpuBridgeState = new Map();

function secureTokenEqual(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function startGpuBridgeLoop(target) {
  const initialBaseUrl = (target.url || '').replace(/\/+$/, '');
  const state = {
    key: target.key,
    name: target.name,
    pool: target.pool,
    poolLabel: target.poolLabel,
    machineType: target.machineType,
    gpuLabel: target.gpuLabel,
    region: target.region || SERVER_REGION,
    zone: target.zone,
    subnetwork: target.subnetwork || '',
    attachAccelerator: Boolean(target.attachAccelerator),
    accelType: target.accelType || '',
    gpuCount: target.gpuCount || 1,
    bootDiskGb: target.bootDiskGb || 100,
    bootDiskType: target.bootDiskType || 'hyperdisk-balanced',
    defaultGameId: target.defaultGameId || '',
    defaultGameGcsUri: target.defaultGameGcsUri || '',
    defaultGameResolution: target.defaultGameResolution || '1920x1080',
    defaultGameCodec: target.defaultGameCodec || 'H264',
    defaultGameExtraArgs: target.defaultGameExtraArgs || '',
    internalIp: target.internalIp,
    publicIp: target.publicIp,
    bridgePort: target.bridgePort || 8890,
    url: initialBaseUrl,
    gceStatus: initialBaseUrl ? 'UNKNOWN' : 'NOT_CREATED',
    provisioningModel: '',
    online: false,
    bridgeConnected: false,
    unrealConnected: false,
    activeGameId: '',
    activeStreamerId: '',
    activeResolution: '',
    switchingTo: '',
    switchingStreamerId: '',
    switchingResolution: '',
    statusMessage: initialBaseUrl ? 'Connecting to GPU VM...' : 'Standby (on-demand)',
    gpuName: target.gpuLabel || '',
    lastSeen: null,
    lastActiveAt: 0,
    lastStatusUpdatedAt: '',
    switchGraceUntil: 0,
    switchPrevUpdatedAt: '',
    switchPrevStatusMsg: '',
    switchInFlight: false,
    coldStartInFlight: false,
    stoppingInFlight: false,
    reservation: null,
  };
  gpuBridgeState.set(target.key, state);

  let activeGpuWs = null;
  let activeBridgeOpenedAt = 0;

  const pollStatus = async () => {
    if (shuttingDown) return;
    const baseUrl = (state.url || '').replace(/\/+$/, '');
    if (!baseUrl) {
      state.online = false;
      state.unrealConnected = false;
      state.statusMessage =
        state.gceStatus === 'NOT_CREATED'
          ? 'Standby (creates on first launch)'
          : 'Standby (VM stopped)';
      if (!shuttingDown) setTimeout(pollStatus, 5000);
      return;
    }
    try {
      const res = await fetch(`${baseUrl}/status`, {
        headers: STREAMER_BRIDGE_TOKEN ? { Authorization: `Bearer ${STREAMER_BRIDGE_TOKEN}` } : {},
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const data = await res.json();
        const now = Date.now();
        const wasOffline = !state.online;
        state.online = true;
        state.stoppingInFlight = false;
        if (wasOffline || !state.lastActiveAt) {
          state.lastActiveAt = now;
        }
        state.unrealConnected = Boolean(data.unrealConnected);
        state.activeGameId = data.activeGameId || '';
        state.activeStreamerId = data.activeStreamerId || '';
        const parsedRes = extractResolutionFromStatus(data);
        if (parsedRes) {
          state.activeResolution = parsedRes;
        } else if (!state.activeGameId) {
          state.activeResolution = '';
        }
        state.gpuName = data.gpuName || target.gpuLabel || '';
        state.lastSeen = new Date().toISOString();
        const remoteUpdatedAt = data.statusUpdatedAt || '';
        const remoteMsg = data.statusMessage || 'Ready';
        const remoteSwitching = data.switchingTo || '';
        const remoteSwitchingRes = data.switchingResolution || '';
        const launcherRunning = Boolean(data.launcherRunning);

        if (remoteSwitching || launcherRunning) {
          // GPU VM has acknowledged the launch/sync and taken over state reporting.
          state.switchGraceUntil = 0;
          state.switchingTo = remoteSwitching || state.switchingTo;
          state.switchingStreamerId = data.switchingStreamerId || state.switchingStreamerId;
          state.switchingResolution = remoteSwitchingRes || state.switchingResolution;
          state.statusMessage = remoteMsg;
        } else if (now < (state.switchGraceUntil || 0)) {
          // Protect the node during the 1-3s handoff before launch-game.ps1 writes launcher-status.json,
          // unless the VM already wrote a fresher completion/error status (e.g. fast unchanged sync).
          const statusAdvanced =
            (remoteUpdatedAt && remoteUpdatedAt !== state.switchPrevUpdatedAt) ||
            (remoteMsg !== state.switchPrevStatusMsg &&
              /up to date|kept running|error launching|running /i.test(remoteMsg));
          if (statusAdvanced) {
            state.switchGraceUntil = 0;
            state.switchingTo = '';
            state.switchingStreamerId = '';
            state.switchingResolution = '';
            state.statusMessage = remoteMsg;
          }
        } else {
          state.switchGraceUntil = 0;
          state.switchingTo = '';
          state.switchingStreamerId = '';
          state.switchingResolution = '';
          state.statusMessage = remoteMsg;
        }
        if (remoteUpdatedAt) state.lastStatusUpdatedAt = remoteUpdatedAt;

        // Detect half-open zombie TCP socket after a GPU VM reset/reboot
        if (
          data.bridgeConnected === false &&
          activeGpuWs &&
          activeGpuWs.readyState === WebSocket.OPEN &&
          Date.now() - activeBridgeOpenedAt > 5000
        ) {
          console.warn(`[bridge:${target.key}] GPU VM reports bridgeConnected=false; terminating stale bridge socket`);
          try { activeGpuWs.terminate(); } catch {}
        }
      } else {
        state.online = false;
        state.unrealConnected = false;
        state.statusMessage = `GPU bridge returned HTTP ${res.status}`;
      }
    } catch {
      state.online = false;
      state.unrealConnected = false;
      state.statusMessage = state.coldStartInFlight ? 'Booting GPU VM...' : 'GPU VM stopped or booting';
      if (activeGpuWs && activeGpuWs.readyState === WebSocket.OPEN) {
        console.warn(`[bridge:${target.key}] GPU VM unreachable; terminating stale bridge socket`);
        try { activeGpuWs.terminate(); } catch {}
      }
    }
    if (!shuttingDown) setTimeout(pollStatus, 4000);
  };
  pollStatus();

  let reconnectMs = 1500;
  const connectBridge = () => {
    if (shuttingDown) return;
    const baseUrl = (state.url || '').replace(/\/+$/, '');
    if (!wilburReady || !baseUrl || !state.online) {
      setTimeout(connectBridge, 2000);
      return;
    }
    const wsUrl = baseUrl.replace(/^http/i, 'ws') + '/bridge';

    const gpuWs = new WebSocket(wsUrl, {
      headers: STREAMER_BRIDGE_TOKEN ? { Authorization: `Bearer ${STREAMER_BRIDGE_TOKEN}` } : {},
      handshakeTimeout: 5000,
    });
    activeGpuWs = gpuWs;

    let wilburWs = null;
    let pingTimer = null;
    let isAlive = true;
    const pendingToWilbur = [];

    const cleanup = (wasConnected = false) => {
      if (wasConnected && state.bridgeConnected) {
        recordAudit('bridge_disconnect', {
          severity: 'warn',
          message: `GPU bridge disconnected: ${target.name} (${target.poolLabel})`,
          meta: { nodeKey: target.key, pool: target.pool },
        });
      }
      state.bridgeConnected = false;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (activeGpuWs === gpuWs) {
        activeGpuWs = null;
      }
      if (wilburWs && wilburWs.readyState <= WebSocket.OPEN) {
        try { wilburWs.close(); } catch {}
      }
      if (gpuWs.readyState <= WebSocket.OPEN) {
        try { gpuWs.close(); } catch {}
      }
    };

    gpuWs.on('pong', () => {
      isAlive = true;
    });

    gpuWs.on('open', () => {
      reconnectMs = 1500;
      isAlive = true;
      activeBridgeOpenedAt = Date.now();
      state.bridgeConnected = true;
      console.log(`[bridge:${target.key}] Connected to GPU VM bridge (${target.name} @ ${wsUrl})`);
      recordAudit('bridge_connect', {
        severity: 'bridge',
        message: `GPU bridge connected: ${target.name} (${target.poolLabel})`,
        meta: { nodeKey: target.key, pool: target.pool, machineType: target.machineType },
      });

      pingTimer = setInterval(() => {
        if (gpuWs.readyState !== WebSocket.OPEN) return;
        if (!isAlive) {
          console.warn(`[bridge:${target.key}] Bridge WebSocket ping timeout; terminating`);
          try { gpuWs.terminate(); } catch {}
          return;
        }
        isAlive = false;
        try { gpuWs.ping(); } catch {}
      }, 15000);

      wilburWs = new WebSocket(`ws://127.0.0.1:${WILBUR_STREAMER_PORT}`);
      wilburWs.on('open', () => {
        while (pendingToWilbur.length > 0) {
          const item = pendingToWilbur.shift();
          wilburWs.send(item.data, { binary: item.isBinary });
        }
      });
      wilburWs.on('message', (data, isBinary) => {
        if (gpuWs.readyState !== WebSocket.OPEN) return;
        // Route each GPU node to its regional Coturn (private VPC internal IP when GPU VMs have no
        // external IP, or regional public IP otherwise) so media stays in-region with zero tromboning.
        const nodeTurn = resolveTurnForRegion(target.region);
        const streamerTurnHost = GPU_NO_EXTERNAL_IP
          ? (nodeTurn?.internalIp || TURN_INTERNAL_IP)
          : (nodeTurn?.publicIp || TURN_HOST);
        const rewritten = rewriteConfigTurnHost(data, isBinary, streamerTurnHost);
        if (rewritten !== null) {
          gpuWs.send(rewritten, { binary: false });
          return;
        }
        gpuWs.send(data, { binary: isBinary });
      });
      wilburWs.on('close', () => cleanup(true));
      wilburWs.on('error', (err) => {
        console.error(`[bridge:${target.key}] Local Wilbur WS error: ${err.message}`);
        cleanup(true);
      });
    });

    gpuWs.on('message', (data, isBinary) => {
      if (wilburWs && wilburWs.readyState === WebSocket.OPEN) {
        wilburWs.send(data, { binary: isBinary });
      } else {
        pendingToWilbur.push({ data, isBinary });
      }
    });

    gpuWs.on('close', () => {
      cleanup(true);
      if (!shuttingDown) {
        setTimeout(connectBridge, reconnectMs);
        reconnectMs = Math.min(reconnectMs * 1.5, 10000);
      }
    });

    gpuWs.on('error', () => {
      // Handled by close event
    });
  };

  setTimeout(connectBridge, 2000);
}

// ---------------------------------------------------------------------------
// 3. Multi-Pool Node Matching, 1:1 Exclusive Occupancy & Dispatcher
// ---------------------------------------------------------------------------
function resolveGameGcsUri(game) {
  return (
    game.gcs_uri ||
    (UNREAL_BUILDS_BUCKET && game.gcs_object
      ? `gs://${UNREAL_BUILDS_BUCKET}/${String(game.gcs_object).replace(/^\/+/, '')}`
      : '')
  );
}

function getPoolLabel(poolId) {
  for (const node of gpuBridgeState.values()) {
    if (node.pool === poolId && node.poolLabel) return node.poolLabel;
  }
  return poolId ? poolId.toUpperCase() : '';
}

function streamerMatchesGame(node, liveStreamer, gameId) {
  if (!liveStreamer || !gameId) return false;
  if (liveStreamer.id === `${gameId}--${node.key}`) return true;
  if (liveStreamer.id === gameId && (!node.activeGameId || node.activeGameId === gameId)) return true;
  if (node.activeGameId === gameId && !node.switchingTo) return true;
  return false;
}

function streamerMatchesGameAndResolution(node, liveStreamer, gameId, targetResolution = '') {
  if (!streamerMatchesGame(node, liveStreamer, gameId)) return false;
  if (!targetResolution) return true;
  return doesNodeMatchResolution(node.activeResolution, targetResolution);
}

function snapshotNodes(liveStreamers, userEmail = '') {
  const now = Date.now();
  const streamerById = new Map(liveStreamers.map((s) => [s.id, s]));
  const claimedStreamerIds = new Set();
  const allNodes = Array.from(gpuBridgeState.values());
  const matchedByNodeKey = new Map();

  // Pass 1: Deterministic per-node streamer IDs (<gameId>--<nodeKey> or activeStreamerId)
  for (const node of allNodes) {
    const candidates = [];
    if (node.activeStreamerId) candidates.push(node.activeStreamerId);
    if (node.activeGameId) candidates.push(`${node.activeGameId}--${node.key}`);

    let matched = null;
    for (const cid of candidates) {
      if (cid && streamerById.has(cid) && !claimedStreamerIds.has(cid)) {
        matched = streamerById.get(cid);
        break;
      }
    }
    if (!matched) {
      const suffix = `--${node.key}`;
      for (const s of liveStreamers) {
        if (!claimedStreamerIds.has(s.id) && s.id.endsWith(suffix)) {
          matched = s;
          break;
        }
      }
    }
    if (matched) {
      matchedByNodeKey.set(node.key, matched);
      claimedStreamerIds.add(matched.id);
    }
  }

  // Pass 2: Legacy fallback for pre-existing VM running `-PixelStreamingID=<gameId>` without `--<nodeKey>`
  for (const node of allNodes) {
    if (matchedByNodeKey.has(node.key)) continue;
    if (node.activeGameId && streamerById.has(node.activeGameId) && !claimedStreamerIds.has(node.activeGameId)) {
      const matched = streamerById.get(node.activeGameId);
      matchedByNodeKey.set(node.key, matched);
      claimedStreamerIds.add(matched.id);
    } else if (
      allNodes.length === 1 &&
      liveStreamers.length === 1 &&
      !claimedStreamerIds.has(liveStreamers[0].id)
    ) {
      matchedByNodeKey.set(node.key, liveStreamers[0]);
      claimedStreamerIds.add(liveStreamers[0].id);
    }
  }

  const snapshots = allNodes.map((node) => {
    const liveStreamer = matchedByNodeKey.get(node.key) || null;
    const playersCount = Array.isArray(liveStreamer?.subscribers) ? liveStreamer.subscribers.length : 0;

    // Reconcile reservation lease lifecycle
    if (node.reservation) {
      const keepColdStart = node.coldStartInFlight && node.reservation.state === 'switching';
      if ((!node.online && !keepColdStart) || now >= node.reservation.expiresAt) {
        node.reservation = null;
      } else if (node.reservation.state === 'connecting') {
        if (playersCount > 0) {
          node.reservation = null;
        }
      } else if (node.reservation.state === 'switching') {
        const switchSettled = !node.switchingTo && now >= (node.switchGraceUntil || 0);
        const readyForGame =
          switchSettled &&
          streamerMatchesGameAndResolution(
            node,
            liveStreamer,
            node.reservation.gameId,
            node.reservation.resolution || ''
          );
        if (readyForGame) {
          if (playersCount > 0) {
            node.reservation = null;
          } else {
            node.reservation.state = 'connecting';
            node.reservation.expectedStreamerId = liveStreamer.id;
            node.reservation.expiresAt = Math.min(node.reservation.expiresAt, now + 45_000);
          }
        }
      }
    }

    const activeReservation = node.reservation && now < node.reservation.expiresAt ? node.reservation : null;
    const reservedByMe = Boolean(activeReservation && userEmail && activeReservation.userEmail === userEmail);
    const isSwitching = Boolean(node.switchingTo) || Boolean(activeReservation && activeReservation.state === 'switching') || Boolean(node.coldStartInFlight);
    const isOccupied = playersCount > 0 || Boolean(activeReservation) || isSwitching;
    const isFree = node.online && !isOccupied;

    if (playersCount > 0 || activeReservation || isSwitching || node.coldStartInFlight) {
      node.lastActiveAt = now;
    }

    let status = 'offline';
    if (!node.online) {
      status = 'offline';
    } else if (isSwitching) {
      status = 'switching';
    } else if (playersCount > 0) {
      status = 'in_use';
    } else if (activeReservation) {
      status = 'reserved';
    } else if (liveStreamer) {
      status = 'ready';
    } else {
      status = 'idle';
    }

    let inferredGameId = node.activeGameId;
    if (!inferredGameId && liveStreamer) {
      const idx = liveStreamer.id.lastIndexOf(`--${node.key}`);
      inferredGameId = idx > 0 ? liveStreamer.id.slice(0, idx) : liveStreamer.id;
    }

    return {
      node,
      key: node.key,
      name: node.name,
      pool: node.pool,
      poolLabel: node.poolLabel,
      machineType: node.machineType,
      gpuName: node.gpuName || node.gpuLabel || '',
      region: node.region || SERVER_REGION,
      zone: node.zone,
      defaultGameId: node.defaultGameId || '',
      internalIp: node.internalIp || '',
      publicIp: node.publicIp || '',
      bridgePort: node.bridgePort || 8890,
      url: node.url,
      online: node.online,
      bridgeConnected: node.bridgeConnected,
      unrealConnected: node.unrealConnected,
      lastSeen: node.lastSeen,
      activeGameId: inferredGameId,
      activeResolution: node.activeResolution || '',
      switchingTo: node.switchingTo || (activeReservation?.state === 'switching' ? activeReservation.gameId : ''),
      switchingResolution: node.switchingResolution || (activeReservation?.state === 'switching' ? activeReservation.resolution || '' : ''),
      statusMessage: node.statusMessage,
      liveStreamer,
      streamerId: liveStreamer?.id || '',
      playersCount,
      reservation: activeReservation,
      reservedByMe,
      isSwitching,
      isFree,
      status,
    };
  });

  return { snapshots, claimedStreamerIds };
}

function getEligibleSnapshotsForGame(game, snapshots, requestedRegion = '') {
  const scoped = requestedRegion
    ? snapshots.filter((s) => (s.region || SERVER_REGION) === requestedRegion)
    : snapshots;
  const preferredPool = (game.preferred_pool || '').trim();
  const allowOverflow = game.allow_pool_overflow !== false;

  if (!preferredPool) {
    return { preferred: scoped, overflow: [], all: scoped };
  }

  const exactPreferred = scoped.filter((s) => s.pool === preferredPool);
  if (exactPreferred.length > 0) {
    const overflow = allowOverflow ? scoped.filter((s) => s.pool !== preferredPool) : [];
    return { preferred: exactPreferred, overflow, all: [...exactPreferred, ...overflow] };
  }

  // Regional fallback: if preferred_pool lives in another region, prefer nodes in this region
  // whose defaultGameId matches this experience, then overflow to other regional nodes if allowed.
  const defaultMatches = scoped.filter((s) => s.defaultGameId === game.id);
  if (defaultMatches.length > 0) {
    const overflow = allowOverflow ? scoped.filter((s) => s.defaultGameId !== game.id) : [];
    return { preferred: defaultMatches, overflow, all: [...defaultMatches, ...overflow] };
  }

  if (allowOverflow) {
    return { preferred: scoped, overflow: [], all: scoped };
  }
  return { preferred: [], overflow: [], all: [] };
}

function pickBestFreeNodeInTier(tierSnapshots, game, targetResolution = '') {
  const freeNodes = tierSnapshots.filter((s) => s.isFree);
  if (freeNodes.length === 0) return null;

  const alreadyLiveExact = freeNodes.find((s) =>
    streamerMatchesGameAndResolution(s.node, s.liveStreamer, game.id, targetResolution)
  );
  if (alreadyLiveExact) return { snap: alreadyLiveExact, needsSwitch: false };

  // Prefer a free node already running this game at a different resolution (build already cached on disk).
  const alreadyLiveSameGame = freeNodes.find((s) => streamerMatchesGame(s.node, s.liveStreamer, game.id));
  if (alreadyLiveSameGame) return { snap: alreadyLiveSameGame, needsSwitch: true };

  const completelyIdle = freeNodes.find((s) => !s.liveStreamer);
  if (completelyIdle) return { snap: completelyIdle, needsSwitch: true };

  const nonPreferredRunning = freeNodes.find((s) => {
    const runningGame = GAMES_CATALOG.find((g) => g.id === s.activeGameId);
    return !runningGame || runningGame.preferred_pool !== s.pool;
  });
  if (nonPreferredRunning) return { snap: nonPreferredRunning, needsSwitch: true };

  return { snap: freeNodes[0], needsSwitch: true };
}

function serializeNodeSummary(snap, includeAdminDetails = false) {
  const base = {
    key: snap.key,
    name: snap.name,
    pool: snap.pool,
    poolLabel: snap.poolLabel,
    machineType: snap.machineType,
    gpuName: snap.gpuName,
    region: snap.region || SERVER_REGION,
    zone: snap.zone,
    defaultGameId: snap.defaultGameId || '',
    status: snap.status,
    activeGameId: snap.activeGameId,
    activeResolution: snap.activeResolution || '',
    switchingTo: snap.switchingTo,
    switchingResolution: snap.switchingResolution || '',
    streamerId: snap.streamerId,
    playersCount: snap.playersCount,
  };
  if (!includeAdminDetails) return base;
  return {
    ...base,
    url: snap.url,
    internalIp: snap.internalIp || '',
    publicIp: snap.publicIp || '',
    bridgePort: snap.bridgePort || 8890,
    online: snap.online,
    bridgeConnected: snap.bridgeConnected,
    unrealConnected: snap.unrealConnected,
    statusMessage: snap.statusMessage,
    lastSeen: snap.lastSeen,
    reservation: snap.reservation
      ? {
          id: snap.reservation.id,
          userEmail: snap.reservation.userEmail,
          gameId: snap.reservation.gameId,
          expectedStreamerId: snap.reservation.expectedStreamerId,
          state: snap.reservation.state,
          overflow: Boolean(snap.reservation.overflow),
          createdAt: new Date(snap.reservation.createdAt).toISOString(),
          expiresInSec: Math.max(0, Math.round((snap.reservation.expiresAt - Date.now()) / 1000)),
        }
      : null,
  };
}

async function triggerSwitchOnNode(
  node,
  game,
  { userEmail = '', isOverflow = false, reservationId = null, skipRestartIfUnchanged = false, resolution = '' } = {}
) {
  const gcsUri = resolveGameGcsUri(game);
  if (!gcsUri) {
    throw new Error(`Experience '${game.id}' has no GCS build URI configured.`);
  }
  if (node.switchInFlight) {
    const err = new Error(`A switch or sync request is already in flight for GPU node '${node.name}'.`);
    err.httpStatus = 409;
    throw err;
  }

  const expectedStreamerId = `${game.id}--${node.key}`;
  const effectiveResolution = resolution || game.resolution || '1920x1080';
  const prevUpdatedAt = node.lastStatusUpdatedAt || '';
  const prevStatusMsg = node.statusMessage || '';

  node.switchInFlight = true;
  try {
    const switchRes = await fetch(`${node.url}/switch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(STREAMER_BRIDGE_TOKEN ? { Authorization: `Bearer ${STREAMER_BRIDGE_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        gameId: game.id,
        streamerId: expectedStreamerId,
        gcsUri,
        resolution: effectiveResolution,
        codec: game.codec || 'AV1',
        extraArgs: game.extra_args || '',
        skipRestartIfUnchanged: Boolean(skipRestartIfUnchanged),
      }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await switchRes.text();
    if (!switchRes.ok) {
      let msg = text;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error) msg = parsed.error;
      } catch {}
      const err = new Error(msg || `GPU VM ${node.name} rejected switch request.`);
      err.httpStatus = switchRes.status;
      throw err;
    }

    const overflowNote = isOverflow && game.preferred_pool
      ? ` (overflow from ${getPoolLabel(game.preferred_pool)})`
      : '';
    node.switchPrevUpdatedAt = prevUpdatedAt;
    node.switchPrevStatusMsg = prevStatusMsg;
    node.switchGraceUntil = Date.now() + 15_000;
    node.switchingTo = game.id;
    node.switchingStreamerId = expectedStreamerId;
    node.switchingResolution = effectiveResolution;
    node.statusMessage = skipRestartIfUnchanged
      ? `Syncing ${game.title || game.id} from GCS on ${node.poolLabel}...`
      : `Launching ${game.title || game.id} (${effectiveResolution}) on ${node.poolLabel}${overflowNote}...`;
    return { expectedStreamerId, overflowNote, reservationId, userEmail, resolution: effectiveResolution };
  } finally {
    node.switchInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// 3b. Compute Engine On-Demand VM Lifecycle (Lazy Create, Spot -> On-Demand,
//     Cold Start, Multi-Region Failover & 15-Min Idle Auto-Stop)
// ---------------------------------------------------------------------------
const dispatchJobs = new Map(); // jobId -> live cold-start / failover job
let cachedBootstrapScripts = null;
let cachedBootstrapScriptsAt = 0;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveWindowsSourceImage(spec = '') {
  const s = String(spec || 'windows-cloud/windows-2025').trim();
  if (s.startsWith('projects/') || s.startsWith('https://')) return s;
  const parts = s.split('/').filter(Boolean);
  if (parts.length === 2) {
    return `projects/${parts[0]}/global/images/family/${parts[1]}`;
  }
  return `projects/windows-cloud/global/images/family/${s}`;
}

async function fetchVmBootstrapScripts() {
  const now = Date.now();
  if (cachedBootstrapScripts && now - cachedBootstrapScriptsAt < 5 * 60 * 1000) {
    return cachedBootstrapScripts;
  }
  if (!UNREAL_BUILDS_BUCKET) {
    throw new Error('UNREAL_BUILDS_BUCKET is not configured; cannot fetch VM bootstrap scripts.');
  }
  const names = ['windows-bootstrap.ps1', 'launch-game.ps1', 'streamer-bridge.ps1'];
  const fetched = {};
  for (const name of names) {
    const res = await fetchGcsAsset(`vm-bootstrap/${name}`);
    if (!res?.entry?.body) {
      throw new Error(`Missing gs://${UNREAL_BUILDS_BUCKET}/vm-bootstrap/${name}`);
    }
    fetched[name] = res.entry.body;
  }
  cachedBootstrapScripts = {
    bootstrapText: fetched['windows-bootstrap.ps1'].toString('utf8'),
    launchGameB64: fetched['launch-game.ps1'].toString('base64'),
    streamerBridgeB64: fetched['streamer-bridge.ps1'].toString('base64'),
  };
  cachedBootstrapScriptsAt = now;
  return cachedBootstrapScripts;
}

async function gceApiFetch(apiPath, { method = 'GET', body = null, timeoutMs = 20_000 } = {}) {
  if (!GCP_PROJECT_ID) {
    return { ok: false, status: 500, reason: 'NO_PROJECT_ID', detail: 'GCP_PROJECT_ID not configured.' };
  }
  const token = await getGcpAccessToken();
  if (!token) {
    return { ok: false, status: 500, reason: 'NO_GCP_TOKEN', detail: 'Could not obtain GCP access token.' };
  }
  const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(GCP_PROJECT_ID)}${apiPath}`;
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== null) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) {
      const errObj = json?.error?.errors?.[0] || {};
      const reason = errObj.reason || json?.error?.status || `HTTP_${res.status}`;
      const detail = json?.error?.message || text || `HTTP ${res.status}`;
      return { ok: false, status: res.status, reason, detail, data: json };
    }
    return { ok: true, status: res.status, data: json };
  } catch (err) {
    return { ok: false, status: 0, reason: 'NETWORK_ERROR', detail: err.message };
  }
}

async function gceGetInstance(zone, vmName) {
  const res = await gceApiFetch(`/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(vmName)}`);
  if (!res.ok) {
    if (res.status === 404) {
      return { exists: false, status: 'NOT_CREATED', internalIp: '', publicIp: '', provisioningModel: '' };
    }
    return { exists: false, status: 'ERROR', error: res.detail, internalIp: '', publicIp: '', provisioningModel: '' };
  }
  const inst = res.data || {};
  const nic = Array.isArray(inst.networkInterfaces) ? inst.networkInterfaces[0] : null;
  const internalIp = nic?.networkIP || '';
  const publicIp = nic?.accessConfigs?.[0]?.natIP || '';
  const provisioningModel = (inst.scheduling?.provisioningModel || 'STANDARD').toUpperCase();
  return {
    exists: true,
    status: (inst.status || 'UNKNOWN').toUpperCase(),
    internalIp,
    publicIp,
    provisioningModel,
  };
}

async function gceWaitZoneOperation(zone, opName, { maxWaitMs = 120_000 } = {}) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const res = await gceApiFetch(`/zones/${encodeURIComponent(zone)}/operations/${encodeURIComponent(opName)}`);
    if (!res.ok) {
      return { ok: false, reason: res.reason || 'OP_POLL_ERROR', detail: res.detail || 'Failed polling operation' };
    }
    const op = res.data || {};
    if (op.status === 'DONE') {
      if (op.error?.errors?.length > 0) {
        const first = op.error.errors[0];
        return {
          ok: false,
          reason: first.code || 'OPERATION_ERROR',
          detail: first.message || first.code || 'Zone operation failed',
        };
      }
      return { ok: true, data: op };
    }
    await sleepMs(2000);
  }
  return { ok: false, reason: 'OPERATION_TIMEOUT', detail: `Timed out waiting for GCE operation ${opName} in ${zone}` };
}

async function gceInsertInstance(node, game, { spot = true, resolution = '' } = {}) {
  let scripts;
  try {
    scripts = await fetchVmBootstrapScripts();
  } catch (err) {
    return { ok: false, reason: 'BOOTSTRAP_SCRIPTS_MISSING', detail: err.message };
  }

  const launchGame = game || GAMES_CATALOG.find((g) => g.id === node.defaultGameId) || GAMES_CATALOG[0];
  const gameId = launchGame?.id || node.defaultGameId || 'unreal-demo';
  const gcsUri = resolveGameGcsUri(launchGame || {}) || node.defaultGameGcsUri || '';
  const effectiveResolution = resolution || launchGame?.resolution || node.defaultGameResolution || '1920x1080';
  const codec = launchGame?.codec || node.defaultGameCodec || 'H264';
  const extraArgs = launchGame?.extra_args || node.defaultGameExtraArgs || '';

  const body = {
    name: node.name,
    machineType: `zones/${node.zone}/machineTypes/${node.machineType}`,
    tags: { items: [GPU_NETWORK_TAG] },
    labels: {
      ps_pool: node.pool,
      ps_mode: spot ? 'spot' : 'ondemand',
    },
    disks: [
      {
        boot: true,
        autoDelete: true,
        type: 'PERSISTENT',
        initializeParams: {
          sourceImage: resolveWindowsSourceImage(GPU_WINDOWS_IMAGE),
          diskSizeGb: String(node.bootDiskGb || 100),
          diskType: `zones/${node.zone}/diskTypes/${node.bootDiskType || 'hyperdisk-balanced'}`,
        },
      },
    ],
    networkInterfaces: [
      {
        subnetwork: node.subnetwork,
        nicType: 'GVNIC',
        ...(GPU_NO_EXTERNAL_IP
          ? {}
          : {
              accessConfigs: [
                {
                  name: 'External NAT',
                  type: 'ONE_TO_ONE_NAT',
                },
              ],
            }),
      },
    ],
    scheduling: spot
      ? {
          provisioningModel: 'SPOT',
          instanceTerminationAction: 'STOP',
          onHostMaintenance: 'TERMINATE',
          automaticRestart: false,
        }
      : {
          provisioningModel: 'STANDARD',
          onHostMaintenance: 'TERMINATE',
          automaticRestart: true,
        },
    shieldedInstanceConfig: {
      enableSecureBoot: GPU_ENABLE_SECURE_BOOT,
      enableVtpm: true,
      enableIntegrityMonitoring: true,
    },
    serviceAccounts: GPU_SERVICE_ACCOUNT
      ? [{ email: GPU_SERVICE_ACCOUNT, scopes: ['https://www.googleapis.com/auth/cloud-platform'] }]
      : [],
    metadata: {
      items: [
        { key: 'windows-startup-script-ps1', value: scripts.bootstrapText },
        { key: 'enable-guest-attributes', value: 'TRUE' },
        { key: 'ps-launch-game-b64', value: scripts.launchGameB64 },
        { key: 'ps-streamer-bridge-b64', value: scripts.streamerBridgeB64 },
        { key: 'ps-node-key', value: node.key },
        { key: 'ps-pool-name', value: node.pool },
        { key: 'ps-default-streamer-id', value: `${gameId}--${node.key}` },
        { key: 'ps-gpu-driver-installer-url', value: GPU_DRIVER_INSTALLER_URL },
        { key: 'ps-admin-username', value: GPU_ADMIN_USERNAME },
        { key: 'ps-admin-password-secret-resource', value: GPU_ADMIN_PASSWORD_SECRET },
        { key: 'ps-bridge-secret-resource', value: GPU_BRIDGE_SECRET },
        { key: 'ps-vpc-cidr', value: GPU_VPC_CIDRS },
        { key: 'ps-builds-bucket', value: UNREAL_BUILDS_BUCKET },
        { key: 'ps-default-game-id', value: gameId },
        { key: 'ps-unreal-gcs-uri', value: gcsUri },
        { key: 'ps-unreal-resolution', value: effectiveResolution },
        { key: 'ps-unreal-codec', value: codec },
        { key: 'ps-unreal-extra-args', value: extraArgs },
      ],
    },
  };

  if (node.attachAccelerator && node.accelType) {
    body.guestAccelerators = [
      {
        acceleratorType: `zones/${node.zone}/acceleratorTypes/${node.accelType}`,
        acceleratorCount: node.gpuCount || 1,
      },
    ];
  }

  const res = await gceApiFetch(`/zones/${encodeURIComponent(node.zone)}/instances`, {
    method: 'POST',
    body,
    timeoutMs: 30_000,
  });
  if (!res.ok) {
    return { ok: false, reason: res.reason, detail: res.detail };
  }
  const opName = res.data?.name;
  if (!opName) return { ok: true };
  return gceWaitZoneOperation(node.zone, opName, { maxWaitMs: 120_000 });
}

async function gceStartInstance(zone, vmName) {
  const res = await gceApiFetch(`/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(vmName)}/start`, {
    method: 'POST',
    timeoutMs: 25_000,
  });
  if (!res.ok) {
    return { ok: false, reason: res.reason, detail: res.detail };
  }
  const opName = res.data?.name;
  if (!opName) return { ok: true };
  return gceWaitZoneOperation(zone, opName, { maxWaitMs: 120_000 });
}

async function gceStopInstance(zone, vmName) {
  const res = await gceApiFetch(`/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(vmName)}/stop`, {
    method: 'POST',
    timeoutMs: 25_000,
  });
  return res.ok ? { ok: true } : { ok: false, reason: res.reason, detail: res.detail };
}

async function syncNodeFromGce(node) {
  if (!GCP_PROJECT_ID || !node?.zone || !node?.name) return null;
  const info = await gceGetInstance(node.zone, node.name);
  if (info.status !== 'ERROR') {
    node.gceStatus = info.status;
    if (info.provisioningModel) node.provisioningModel = info.provisioningModel;
    if (info.internalIp) {
      node.internalIp = info.internalIp;
      node.url = `http://${info.internalIp}:${node.bridgePort || 8890}`;
    } else if (!info.exists) {
      node.internalIp = '';
      node.url = '';
    }
    if (info.publicIp) node.publicIp = info.publicIp;
  }
  return info;
}

async function syncAllNodesFromGce() {
  if (!GCP_PROJECT_ID || shuttingDown) return;
  const nodes = Array.from(gpuBridgeState.values());
  await Promise.all(nodes.map((n) => syncNodeFromGce(n).catch(() => null)));
}

function summarizeGceReason(reason = '', detail = '') {
  const combined = `${reason} ${detail}`.toUpperCase();
  if (combined.includes('ZONE_RESOURCE_POOL_EXHAUSTED')) return 'ZONE_RESOURCE_POOL_EXHAUSTED';
  if (combined.includes('QUOTA_EXCEEDED')) return 'QUOTA_EXCEEDED';
  if (combined.includes('STOCKOUT')) return 'STOCKOUT';
  if (combined.includes('ALREADY_EXISTS')) return 'ALREADY_EXISTS';
  return String(reason || 'FAILED').slice(0, 60);
}

function buildColdStartCandidates(game, requestedRegion = '', regionOrder = []) {
  const allNodes = Array.from(gpuBridgeState.values());
  const allRegions = [...new Set(allNodes.map((n) => n.region || SERVER_REGION))];
  const orderedRegions = [...new Set([requestedRegion, ...(Array.isArray(regionOrder) ? regionOrder : []), ...allRegions].filter(Boolean))];
  const preferredPool = (game.preferred_pool || '').trim();
  const allowOverflow = game.allow_pool_overflow !== false;

  const candidates = [];
  for (const reg of orderedRegions) {
    let inReg = allNodes.filter((n) => (n.region || SERVER_REGION) === reg);
    if (!allowOverflow && preferredPool) {
      const strict = inReg.filter((n) => n.pool === preferredPool);
      if (strict.length === 0) continue;
      inReg = strict;
    }
    inReg.sort((a, b) => {
      const aPref = preferredPool && a.pool === preferredPool ? 0 : 1;
      const bPref = preferredPool && b.pool === preferredPool ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
      const aDef = a.defaultGameId === game.id ? 0 : 1;
      const bDef = b.defaultGameId === game.id ? 0 : 1;
      return aDef - bDef;
    });
    for (const n of inReg) {
      if (!candidates.some((c) => c.key === n.key)) {
        candidates.push(n);
      }
    }
  }
  return candidates;
}

// The launch (cold start or build switch) this visitor already has in flight, shaped for the
// portal so a reloaded page can re-attach to it instead of starting another one.
function getActiveLaunchForUser(email, now = Date.now()) {
  return findActiveLaunch({
    email,
    jobs: dispatchJobs.values(),
    nodes: gpuBridgeState.values(),
    now,
  });
}

function serializeActiveLaunch(active) {
  if (!active) return null;
  const game = GAMES_CATALOG.find((g) => g.id === active.gameId);
  const out = {
    kind: active.kind,
    gameId: active.gameId,
    gameTitle: game?.title || active.gameTitle || active.gameId,
    region: active.region || SERVER_REGION,
    resolution: active.resolution || '',
    reservationId: active.reservationId || '',
    nodeKey: active.nodeKey || '',
    startedAt: new Date(active.startedAt || Date.now()).toISOString(),
  };
  if (active.kind === 'cold_start') {
    const job = dispatchJobs.get(active.jobId);
    out.jobId = active.jobId;
    out.job = job ? serializeDispatchJob(job) : null;
  } else {
    const node = gpuBridgeState.get(active.nodeKey);
    out.expectedStreamerId = active.expectedStreamerId || '';
    out.poolLabel = node?.poolLabel || '';
  }
  return out;
}

// Any poll from the owner's page keeps their cold-start job alive.
function touchLaunchHeartbeat(email, now = Date.now()) {
  if (!email) return;
  for (const job of dispatchJobs.values()) {
    if (job.state === 'running' && job.userEmail === email) {
      job.lastPolledAt = now;
    }
  }
}

// Mark a job cancelled and drop its node reservation straight away, so the visitor is not
// held to "one launch at a time" by a launch they have just cancelled. The runner loop notices
// job.cancelled at its next check and stops working on the node.
function markDispatchJobCancelled(job, message) {
  job.cancelled = true;
  job.state = 'cancelled';
  job.phase = 'cancelled';
  job.message = message;
  job.updatedAt = Date.now();
  for (const node of gpuBridgeState.values()) {
    if (node.reservation && node.reservation.id === job.reservationId) {
      node.reservation = null;
    }
  }
}

// Cancel cold starts whose owner closed the page, so a GPU VM is not booted for nobody.
function cancelAbandonedDispatchJobs() {
  const now = Date.now();
  for (const job of dispatchJobs.values()) {
    if (!isJobAbandoned(job, now)) continue;
    markDispatchJobCancelled(job, 'Launch cancelled: the visitor left the page.');
    console.log(`[dispatch] Cancelled abandoned launch ${job.id} (${job.gameId}) for ${job.userEmail}`);
    recordAudit('launch_abandoned', {
      severity: 'info',
      email: job.userEmail,
      message: `Cancelled launch of ${job.gameTitle || job.gameId}: no page activity for ${Math.round(
        ABANDONED_JOB_TIMEOUT_MS / 1000
      )}s`,
      meta: { jobId: job.id, gameId: job.gameId, zone: job.currentZone || '' },
    });
  }
}

setInterval(cancelAbandonedDispatchJobs, 10_000).unref();

function serializeDispatchJob(job) {
  return {
    id: job.id,
    gameId: job.gameId,
    gameTitle: job.gameTitle,
    state: job.state,
    phase: job.phase,
    message: job.message,
    requestedRegion: job.requestedRegion,
    resolution: job.resolution || '',
    currentRegion: job.currentRegion,
    currentZone: job.currentZone,
    currentNodeKey: job.currentNodeKey,
    currentMachineType: job.currentMachineType,
    currentProvisioning: job.currentProvisioning,
    reservationId: job.reservationId,
    streamerId: job.streamerId,
    node: job.node,
    error: job.error,
    attempts: job.attempts,
    createdAt: new Date(job.createdAt).toISOString(),
    updatedAt: new Date(job.updatedAt).toISOString(),
  };
}

async function runColdStartDispatchJob(job, game, candidates, user, ip) {
  const touch = (patch = {}) => {
    Object.assign(job, patch, { updatedAt: Date.now() });
  };

  try {
    for (const node of candidates) {
      if (job.cancelled) {
        touch({ state: 'cancelled', phase: 'cancelled', message: 'Launch cancelled by user.' });
        return;
      }
      if (node.coldStartInFlight || node.reservation || node.online) {
        continue;
      }

      node.coldStartInFlight = true;
      let reservedHere = false;
      try {
        touch({
          phase: 'checking_vm',
          currentRegion: node.region,
          currentZone: node.zone,
          currentNodeKey: node.key,
          currentMachineType: node.machineType,
          message: `Checking ${node.machineType} in ${node.zone}...`,
        });

        const info = await syncNodeFromGce(node);
        if (!info || info.status === 'ERROR') {
          job.attempts.push({
            nodeKey: node.key,
            region: node.region,
            zone: node.zone,
            machineType: node.machineType,
            action: 'inspect',
            mode: 'gce',
            status: 'failed',
            reason: 'INSPECT_ERROR',
            detail: info?.error || 'Could not inspect VM state',
            at: new Date().toISOString(),
          });
          continue;
        }

        let startedOk = false;
        let isFirstCreate = false;
        let activeMode = info.provisioningModel === 'SPOT' ? 'spot' : 'on-demand';
        let activeAttempt = null;

        if (!info.exists) {
          isFirstCreate = true;
          const modesToTry = PREFER_SPOT_GPUS ? ['spot', 'on-demand'] : ['on-demand'];
          for (const mode of modesToTry) {
            if (job.cancelled) break;
            activeMode = mode;
            const modeLabel = mode === 'spot' ? 'Spot' : 'On-Demand';
            activeAttempt = {
              nodeKey: node.key,
              region: node.region,
              zone: node.zone,
              machineType: node.machineType,
              action: 'create',
              mode,
              status: 'trying',
              reason: '',
              detail: '',
              at: new Date().toISOString(),
            };
            job.attempts.push(activeAttempt);
            touch({
              phase: 'creating_vm',
              currentProvisioning: mode,
              message: `Trying ${modeLabel} ${node.machineType} in ${node.zone} (first-time 100GB VM creation)...`,
            });

            const ins = await gceInsertInstance(node, game, { spot: mode === 'spot', resolution: job.resolution });
            if (ins.ok) {
              startedOk = true;
              activeAttempt.status = 'booting';
              activeAttempt.detail = `Created ${modeLabel} VM`;
              recordAudit('cold_start_create', {
                severity: 'dispatch',
                email: user.email,
                ip,
                message: `Created ${modeLabel} ${node.machineType} (${node.name}) in ${node.zone}`,
                meta: { nodeKey: node.key, zone: node.zone, mode, machineType: node.machineType },
              });
              break;
            }

            const shortReason = summarizeGceReason(ins.reason, ins.detail);
            activeAttempt.status = 'failed';
            activeAttempt.reason = shortReason;
            activeAttempt.detail = ins.detail || shortReason;
            recordAudit('cold_start_failed', {
              severity: 'warn',
              email: user.email,
              ip,
              message: `${modeLabel} create failed in ${node.zone} (${node.machineType}): ${shortReason}`,
              meta: { nodeKey: node.key, zone: node.zone, mode, reason: shortReason },
            });
            touch({
              message: `${modeLabel} unavailable in ${node.zone} (${shortReason})${
                mode === 'spot' ? ' — falling back to On-Demand...' : ' — failing over to next zone...'
              }`,
            });
          }
        } else if (info.status === 'TERMINATED' || info.status === 'STOPPED') {
          const modeLabel = activeMode === 'spot' ? 'Spot' : 'On-Demand';
          activeAttempt = {
            nodeKey: node.key,
            region: node.region,
            zone: node.zone,
            machineType: node.machineType,
            action: 'start',
            mode: activeMode,
            status: 'trying',
            reason: '',
            detail: '',
            at: new Date().toISOString(),
          };
          job.attempts.push(activeAttempt);
          touch({
            phase: 'starting_vm',
            currentProvisioning: activeMode,
            message: `Cold-starting existing ${modeLabel} ${node.machineType} in ${node.zone}...`,
          });

          const st = await gceStartInstance(node.zone, node.name);
          if (st.ok) {
            startedOk = true;
            activeAttempt.status = 'booting';
            activeAttempt.detail = `Started ${modeLabel} VM`;
            recordAudit('cold_start_vm', {
              severity: 'dispatch',
              email: user.email,
              ip,
              message: `Cold-started ${modeLabel} ${node.machineType} (${node.name}) in ${node.zone}`,
              meta: { nodeKey: node.key, zone: node.zone, mode: activeMode, machineType: node.machineType },
            });
          } else {
            const shortReason = summarizeGceReason(st.reason, st.detail);
            activeAttempt.status = 'failed';
            activeAttempt.reason = shortReason;
            activeAttempt.detail = st.detail || shortReason;
            recordAudit('cold_start_failed', {
              severity: 'warn',
              email: user.email,
              ip,
              message: `Cold-start failed in ${node.zone} (${node.machineType}): ${shortReason}`,
              meta: { nodeKey: node.key, zone: node.zone, mode: activeMode, reason: shortReason },
            });
            touch({ message: `${node.zone} start failed (${shortReason}) — failing over to next zone...` });
          }
        } else if (info.status === 'RUNNING') {
          startedOk = true;
          activeAttempt = {
            nodeKey: node.key,
            region: node.region,
            zone: node.zone,
            machineType: node.machineType,
            action: 'connect',
            mode: activeMode,
            status: 'booting',
            reason: '',
            detail: 'VM already running, waiting for bridge',
            at: new Date().toISOString(),
          };
          job.attempts.push(activeAttempt);
        } else {
          job.attempts.push({
            nodeKey: node.key,
            region: node.region,
            zone: node.zone,
            machineType: node.machineType,
            action: 'skip',
            mode: activeMode,
            status: 'failed',
            reason: info.status,
            detail: `VM currently in state ${info.status}`,
            at: new Date().toISOString(),
          });
          continue;
        }

        if (!startedOk || job.cancelled) {
          continue;
        }

        // VM is now RUNNING in GCE: fetch its internal IP and reserve it while Windows & Unreal boot.
        await syncNodeFromGce(node);
        if (job.cancelled) {
          continue;
        }
        node.lastActiveAt = Date.now();
        const expectedStreamerId = `${game.id}--${node.key}`;
        node.reservation = {
          id: job.reservationId,
          userEmail: user.email,
          gameId: game.id,
          expectedStreamerId,
          resolution: job.resolution || '',
          state: 'switching',
          overflow: node.region !== job.requestedRegion,
          createdAt: Date.now(),
          expiresAt: Date.now() + COLD_START_RESERVATION_TTL_MS,
        };
        reservedHere = true;

        const bootHint = isFirstCreate
          ? 'First-time setup: installing NVIDIA drivers & syncing Unreal build from GCS (~5-7 min)...'
          : 'Waiting for Windows & Streamer Bridge to come online (~60-90s)...';
        touch({
          phase: 'booting_vm',
          message: `VM started in ${node.zone} (${node.machineType}, ${activeMode}). ${bootHint}`,
        });

        const bootDeadline = Date.now() + (isFirstCreate ? 540_000 : 210_000);
        while (!node.online && Date.now() < bootDeadline && !job.cancelled) {
          if (!node.url) await syncNodeFromGce(node);
          await sleepMs(3000);
        }

        if (job.cancelled) {
          node.reservation = null;
          touch({ state: 'cancelled', phase: 'cancelled', message: 'Launch cancelled by user.' });
          return;
        }

        if (!node.online) {
          node.reservation = null;
          if (activeAttempt) {
            activeAttempt.status = 'failed';
            activeAttempt.reason = 'BOOT_TIMEOUT';
            activeAttempt.detail = 'Streamer bridge did not respond in time';
          }
          touch({ message: `${node.zone} boot timed out — trying next zone...` });
          continue;
        }

        // Bridge is online! Trigger /switch if needed and wait for Wilbur streamer registration.
        if (activeAttempt) activeAttempt.status = 'launching';
        touch({
          phase: 'launching_game',
          message: `Bridge online in ${node.zone}! Starting ${game.title || game.id}...`,
        });

        let switchSent = false;
        const streamDeadline = Date.now() + 240_000;
        while (Date.now() < streamDeadline && !job.cancelled) {
          const liveStreamers = await fetchWilburStreamers();
          if (job.cancelled) break;
          const { snapshots } = snapshotNodes(liveStreamers, user.email);
          const snap = snapshots.find((s) => s.key === node.key);
          const switchSettled = !node.switchingTo && Date.now() >= (node.switchGraceUntil || 0);
          if (
            snap &&
            switchSettled &&
            streamerMatchesGameAndResolution(snap.node, snap.liveStreamer, game.id, job.resolution || '') &&
            snap.playersCount === 0
          ) {
            snap.node.reservation = {
              id: job.reservationId,
              userEmail: user.email,
              gameId: game.id,
              expectedStreamerId: snap.streamerId,
              resolution: job.resolution || snap.activeResolution || '',
              state: 'connecting',
              overflow: node.region !== job.requestedRegion,
              createdAt: Date.now(),
              expiresAt: Date.now() + CONNECT_RESERVATION_TTL_MS,
            };
            if (activeAttempt) {
              activeAttempt.status = 'ready';
              activeAttempt.detail = `Streaming ${game.title || game.id}${job.resolution ? ` (${job.resolution})` : ''}`;
            }
            touch({
              state: 'ready',
              phase: 'ready',
              streamerId: snap.streamerId,
              node: serializeNodeSummary(snap),
              message: `${game.title || game.id} is live on ${node.machineType} (${node.zone})!`,
            });
            return;
          }

          const needsGameSwitch = Boolean(node.activeGameId && node.activeGameId !== game.id);
          const needsResSwitch = Boolean(
            node.activeGameId === game.id &&
              job.resolution &&
              node.activeResolution &&
              !doesNodeMatchResolution(node.activeResolution, job.resolution)
          );
          if (!switchSent && !node.switchingTo && (needsGameSwitch || needsResSwitch)) {
            switchSent = true;
            try {
              await triggerSwitchOnNode(node, game, {
                userEmail: user.email,
                isOverflow: node.region !== job.requestedRegion,
                reservationId: job.reservationId,
                resolution: job.resolution,
              });
            } catch (err) {
              console.warn(`[cold-start:${node.key}] /switch error: ${err.message}`);
            }
          } else if (node.statusMessage) {
            touch({ message: `${node.zone}: ${node.statusMessage}` });
          }

          await sleepMs(2500);
        }

        if (job.cancelled) {
          node.reservation = null;
          touch({ state: 'cancelled', phase: 'cancelled', message: 'Launch cancelled by user.' });
          return;
        }

        node.reservation = null;
        if (activeAttempt) {
          activeAttempt.status = 'failed';
          activeAttempt.reason = 'STREAM_TIMEOUT';
          activeAttempt.detail = 'Unreal streamer did not register in time';
        }
      } finally {
        node.coldStartInFlight = false;
        if (reservedHere && job.state !== 'ready') {
          node.reservation = null;
        }
      }
    }

    touch({
      state: 'failed',
      phase: 'failed',
      error: 'No GPU capacity available across any configured zone or region.',
      message: 'All attempted zones reported unavailable capacity. Please retry shortly.',
    });
  } catch (err) {
    touch({
      state: 'failed',
      phase: 'failed',
      error: err.message,
      message: `Cold-start orchestrator error: ${err.message}`,
    });
  }
}

async function checkIdleAutoStop() {
  if (!GCP_PROJECT_ID || GPU_IDLE_STOP_MS <= 0 || shuttingDown) return;
  try {
    const liveStreamers = await fetchWilburStreamers();
    const { snapshots } = snapshotNodes(liveStreamers, '');
    const now = Date.now();
    for (const snap of snapshots) {
      const node = snap.node;
      if (!snap.online || node.coldStartInFlight || node.stoppingInFlight) continue;
      if (snap.playersCount > 0 || snap.reservation || snap.isSwitching) {
        node.lastActiveAt = now;
        continue;
      }
      if (!node.lastActiveAt) {
        node.lastActiveAt = now;
        continue;
      }
      const idleMs = now - node.lastActiveAt;
      if (idleMs >= GPU_IDLE_STOP_MS) {
        node.stoppingInFlight = true;
        console.log(
          `[idle-reaper] Auto-stopping idle GPU VM ${node.name} (${node.zone}) after ${Math.round(idleMs / 60000)}m inactivity`
        );
        recordAudit('auto_stop_idle', {
          severity: 'info',
          message: `Auto-stopped ${node.name} (${node.zone}) after ${GPU_IDLE_STOP_MINUTES}m of stream inactivity`,
          meta: { nodeKey: node.key, zone: node.zone, idleMinutes: Math.round(idleMs / 60000) },
        });
        const stopRes = await gceStopInstance(node.zone, node.name);
        if (!stopRes.ok) {
          console.error(`[idle-reaper] Failed stopping ${node.name}: ${stopRes.detail}`);
          node.stoppingInFlight = false;
        } else {
          node.gceStatus = 'STOPPING';
        }
      }
    }
  } catch (err) {
    console.warn(`[idle-reaper] Check failed: ${err.message}`);
  }
}

if (GCP_PROJECT_ID) {
  setTimeout(syncAllNodesFromGce, 3000);
  setInterval(syncAllNodesFromGce, 60_000);
  if (GPU_IDLE_STOP_MS > 0) {
    setInterval(checkIdleAutoStop, 30_000);
  }
}

async function dispatchExperience(
  game,
  user,
  req,
  requestedRegion = '',
  regionOrder = [],
  regionPings = {},
  requestedResolution = ''
) {
  const gcsUri = resolveGameGcsUri(game);
  const targetResolution = requestedResolution || game.resolution || '1920x1080';
  const ip = getClientIp(req);
  const liveStreamers = await fetchWilburStreamers();
  const { snapshots } = snapshotNodes(liveStreamers, user.email);
  const regionFilter = String(requestedRegion || '').trim();
  const eligible = getEligibleSnapshotsForGame(game, snapshots, regionFilter);
  const now = Date.now();
  const userRec = authenticatedUsers.get(user.email);

  // 0. One launch per visitor: while something is starting for this visitor, refuse a different
  //    experience and re-attach to the same one (whatever region was asked for this time).
  const activeLaunch = getActiveLaunchForUser(user.email, now);
  if (blocksNewLaunch(activeLaunch, game.id)) {
    const serialized = serializeActiveLaunch(activeLaunch);
    recordAudit('dispatch_blocked', {
      severity: 'info',
      email: user.email,
      ip,
      message: `${user.email} tried to launch ${game.title || game.id} while ${serialized.gameTitle} is still starting`,
      meta: { gameId: game.id, activeGameId: activeLaunch.gameId, activeKind: activeLaunch.kind },
    });
    return {
      httpStatus: 409,
      body: {
        ok: false,
        launchInProgress: true,
        activeLaunch: serialized,
        error: `${serialized.gameTitle} is already starting. Cancel it before launching something else.`,
      },
    };
  }
  if (activeLaunch && activeLaunch.kind === 'cold_start') {
    const existingJob = dispatchJobs.get(activeLaunch.jobId);
    if (existingJob) {
      existingJob.lastPolledAt = now;
      return {
        httpStatus: 202,
        body: {
          ok: true,
          status: 'cold_starting',
          jobId: existingJob.id,
          reservationId: existingJob.reservationId,
          job: serializeDispatchJob(existingJob),
        },
      };
    }
  }

  // 1. Idempotency: if this user already holds a reservation for this experience (in any
  //    region), reuse it unless they are now asking for a different resolution on a ready node.
  const existingMine = snapshots.find(
    (s) => s.online && s.reservedByMe && s.reservation?.gameId === game.id
  );
  if (existingMine) {
    if (
      existingMine.playersCount === 0 &&
      existingMine.node.reservation.state !== 'switching' &&
      streamerMatchesGameAndResolution(existingMine.node, existingMine.liveStreamer, game.id, targetResolution)
    ) {
      existingMine.node.reservation.state = 'connecting';
      existingMine.node.reservation.expectedStreamerId = existingMine.streamerId;
      existingMine.node.reservation.resolution = targetResolution;
      existingMine.node.reservation.expiresAt = now + CONNECT_RESERVATION_TTL_MS;
      return {
        httpStatus: 200,
        body: {
          ok: true,
          status: 'ready',
          gameId: game.id,
          streamerId: existingMine.streamerId,
          resolution: targetResolution,
          reservationId: existingMine.node.reservation.id,
          node: serializeNodeSummary(existingMine),
          overflow: Boolean(existingMine.node.reservation.overflow),
        },
      };
    }
    if (existingMine.node.reservation.state === 'switching') {
      return {
        httpStatus: 202,
        body: {
          ok: true,
          status: 'switching',
          gameId: game.id,
          expectedStreamerId: existingMine.node.reservation.expectedStreamerId,
          resolution: existingMine.node.reservation.resolution || targetResolution,
          reservationId: existingMine.node.reservation.id,
          node: serializeNodeSummary(existingMine),
          overflow: Boolean(existingMine.node.reservation.overflow),
          message: existingMine.statusMessage || `Launching ${game.title || game.id} on ${existingMine.poolLabel}...`,
        },
      };
    }
    // Existing 'connecting' reservation has a different resolution than requested: release it so
    // the node can be switched cleanly to the newly requested resolution.
    existingMine.node.reservation = null;
    existingMine.reservation = null;
    existingMine.reservedByMe = false;
    existingMine.isFree = existingMine.online && existingMine.playersCount === 0 && !existingMine.isSwitching;
  }

  // 2. Select best free node: preferred pool first, then overflow pool if enabled.
  let chosen = pickBestFreeNodeInTier(eligible.preferred, game, targetResolution);
  let isOverflow = false;
  if (!chosen && eligible.overflow.length > 0) {
    chosen = pickBestFreeNodeInTier(eligible.overflow, game, targetResolution);
    isOverflow = Boolean(chosen);
  }

  if (!chosen) {
    const onlineEligible = eligible.all.filter((s) => s.online);
    const totalEligible = eligible.all.length;

    // On-demand cold start / lazy VM creation with automatic zone & geo-latency failover
    if (ON_DEMAND_GPU_MODE && GCP_PROJECT_ID) {
      // Reuse an existing running dispatch job for the same user & game if already in progress
      for (const existing of dispatchJobs.values()) {
        if (existing.state === 'running' && existing.userEmail === user.email && existing.gameId === game.id) {
          return {
            httpStatus: 202,
            body: { ok: true, status: 'cold_starting', jobId: existing.id, job: serializeDispatchJob(existing) },
          };
        }
      }

      const candidates = buildColdStartCandidates(game, regionFilter, regionOrder);
      if (candidates.length > 0) {
        const jobId = crypto.randomUUID();
        const reservationId = crypto.randomUUID();
        const job = {
          id: jobId,
          gameId: game.id,
          gameTitle: game.title || game.id,
          userEmail: user.email,
          state: 'running',
          phase: 'selecting',
          message: `Allocating GPU starting in ${regionFilter || candidates[0].region}...`,
          requestedRegion: regionFilter || candidates[0].region,
          resolution: targetResolution,
          regionPings,
          currentRegion: '',
          currentZone: '',
          currentNodeKey: '',
          currentMachineType: '',
          currentProvisioning: '',
          attempts: [],
          reservationId,
          streamerId: '',
          node: null,
          error: '',
          cancelled: false,
          createdAt: now,
          updatedAt: now,
          lastPolledAt: now,
        };
        dispatchJobs.set(jobId, job);
        // Prune old completed jobs (> 30 min)
        for (const [k, v] of dispatchJobs.entries()) {
          if (v.state !== 'running' && now - v.updatedAt > 30 * 60 * 1000) dispatchJobs.delete(k);
        }
        runColdStartDispatchJob(job, game, candidates, user, ip);
        return {
          httpStatus: 202,
          body: {
            ok: true,
            status: 'cold_starting',
            jobId,
            reservationId,
            job: serializeDispatchJob(job),
          },
        };
      }
    }

    recordAudit(onlineEligible.length === 0 ? 'dispatch_offline' : 'dispatch_busy', {
      severity: 'warn',
      email: user.email,
      ip,
      message: `${user.email} could not launch ${game.title || game.id}: ${
        onlineEligible.length === 0 ? 'no online GPUs' : `all ${onlineEligible.length}/${totalEligible} GPUs busy`
      }`,
      meta: { gameId: game.id, onlineEligible: onlineEligible.length, totalEligible },
    });
    if (onlineEligible.length === 0) {
      return {
        httpStatus: 503,
        body: {
          ok: false,
          offline: true,
          error: 'No online GPU VM available for this experience. Start a GPU VM first.',
        },
      };
    }
    return {
      httpStatus: 409,
      body: {
        ok: false,
        busy: true,
        error: `All eligible GPUs are currently in use (${onlineEligible.length}/${totalEligible} online, 0 free). Please wait for a GPU to become free.`,
      },
    };
  }

  const { snap, needsSwitch } = chosen;
  const reservationId = crypto.randomUUID();

  // 3. Instant Play (free GPU is already live with this exact experience)
  if (!needsSwitch) {
    snap.node.reservation = {
      id: reservationId,
      userEmail: user.email,
      gameId: game.id,
      expectedStreamerId: snap.streamerId,
      resolution: targetResolution,
      state: 'connecting',
      overflow: isOverflow,
      createdAt: now,
      expiresAt: now + CONNECT_RESERVATION_TTL_MS,
    };
    if (userRec) {
      userRec.dispatchCount += 1;
      userRec.lastExperienceId = game.id;
      userRec.lastExperienceTitle = game.title || game.id;
      userRec.lastNodeKey = snap.key;
    }
    console.log(
      `[dispatch] Assigned ${snap.key} (${snap.poolLabel}${isOverflow ? ', overflow' : ''}) -> ${user.email} for ${game.id} at ${targetResolution} (instant: ${snap.streamerId})`
    );
    recordAudit('dispatch_ready', {
      severity: 'dispatch',
      email: user.email,
      ip,
      message: `Dispatched ${game.title || game.id} (${targetResolution}) -> ${snap.name} (${snap.poolLabel}${isOverflow ? ', overflow' : ''})`,
      meta: { gameId: game.id, nodeKey: snap.key, streamerId: snap.streamerId, resolution: targetResolution, overflow: isOverflow },
    });
    return {
      httpStatus: 200,
      body: {
        ok: true,
        status: 'ready',
        gameId: game.id,
        streamerId: snap.streamerId,
        resolution: targetResolution,
        reservationId,
        node: serializeNodeSummary(snap),
        overflow: isOverflow,
      },
    };
  }

  // 4. Switch build on the selected free GPU VM
  if (!gcsUri) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        error: `Experience '${game.id}' has no GCS build URI configured.`,
      },
    };
  }

  const expectedStreamerId = `${game.id}--${snap.key}`;

  // Reserve synchronously BEFORE awaiting network I/O so concurrent requests cannot race onto this GPU.
  snap.node.reservation = {
    id: reservationId,
    userEmail: user.email,
    gameId: game.id,
    expectedStreamerId,
    resolution: targetResolution,
    state: 'switching',
    overflow: isOverflow,
    createdAt: now,
    expiresAt: now + SWITCH_RESERVATION_TTL_MS,
  };

  try {
    const { overflowNote } = await triggerSwitchOnNode(snap.node, game, {
      userEmail: user.email,
      isOverflow,
      reservationId,
      resolution: targetResolution,
    });
    if (userRec) {
      userRec.dispatchCount += 1;
      userRec.lastExperienceId = game.id;
      userRec.lastExperienceTitle = game.title || game.id;
      userRec.lastNodeKey = snap.key;
    }
    console.log(
      `[dispatch] Switching ${snap.key} (${snap.poolLabel}${overflowNote}) -> ${game.id} at ${targetResolution} (${expectedStreamerId}) for ${user.email}`
    );
    recordAudit('dispatch_switch', {
      severity: 'dispatch',
      email: user.email,
      ip,
      message: `Switching ${snap.name} (${snap.poolLabel}${overflowNote}) to ${game.title || game.id} (${targetResolution})`,
      meta: { gameId: game.id, nodeKey: snap.key, expectedStreamerId, resolution: targetResolution, overflow: isOverflow },
    });

    return {
      httpStatus: 202,
      body: {
        ok: true,
        status: 'switching',
        gameId: game.id,
        expectedStreamerId,
        resolution: targetResolution,
        reservationId,
        node: serializeNodeSummary(snap),
        overflow: isOverflow,
        message: snap.node.statusMessage,
      },
    };
  } catch (err) {
    snap.node.reservation = null;
    recordAudit('dispatch_error', {
      severity: 'error',
      email: user.email,
      ip,
      message: `Failed switching ${snap.name} to ${game.title || game.id}: ${err.message}`,
      meta: { gameId: game.id, nodeKey: snap.key },
    });
    return {
      httpStatus: err.httpStatus || 502,
      body: { ok: false, error: `Failed to reach GPU VM bridge (${snap.name}): ${err.message}` },
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Defense-in-Depth Identity Validation & Strict Admin Enforcement
// ---------------------------------------------------------------------------
function parseCookies(req) {
  const header = String(req.headers.cookie || '');
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function signAdminSession(payloadB64) {
  return crypto.createHmac('sha256', ADMIN_ACCESS_TOKEN).update(payloadB64).digest('base64url');
}

function createAdminSessionValue(email) {
  const payload = {
    email: email.toLowerCase(),
    exp: Date.now() + ADMIN_SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signAdminSession(payloadB64);
  return `${payloadB64}.${sig}`;
}

function verifyAdminSessionCookie(req) {
  if (!ADMIN_ACCESS_TOKEN) return '';
  const cookies = parseCookies(req);
  const raw = cookies[ADMIN_SESSION_COOKIE];
  if (!raw || typeof raw !== 'string') return '';
  const dot = raw.indexOf('.');
  if (dot <= 0) return '';
  const payloadB64 = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = signAdminSession(payloadB64);
  if (!secureTokenEqual(sig, expectedSig)) return '';
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.email !== 'string' || typeof parsed.exp !== 'number') return '';
    if (Date.now() > parsed.exp) return '';
    const email = parsed.email.trim().toLowerCase();
    return ADMIN_EMAILS.includes(email) ? email : '';
  } catch {
    return '';
  }
}

function guestIdentityForIp(ip) {
  const hash = crypto.createHash('sha256').update(String(ip || 'unknown')).digest('hex').slice(0, 8);
  return `guest-${hash}@public`;
}

function isAdminUser(user) {
  if (!user || !user.email) return false;
  if (ADMIN_EMAILS.length === 0) return false;
  if (ALLOW_PUBLIC_ACCESS) {
    return Boolean(user.adminAuthenticated) && ADMIN_EMAILS.includes(user.email.toLowerCase());
  }
  if (ENFORCE_IAP_HEADER && !user.iapAuthenticated) return false;
  return ADMIN_EMAILS.includes(user.email.toLowerCase());
}

function extractUser(req) {
  if (ALLOW_PUBLIC_ACCESS) {
    // Never trust X-Goog-Authenticated-User-Email when Cloud IAP is disabled.
    const adminEmail = verifyAdminSessionCookie(req);
    if (adminEmail) {
      return {
        email: adminEmail,
        iapAuthenticated: false,
        adminAuthenticated: true,
        isAdmin: true,
      };
    }
    return {
      email: guestIdentityForIp(getClientIp(req)),
      iapAuthenticated: false,
      adminAuthenticated: false,
      isAdmin: false,
    };
  }

  const raw = String(req.headers['x-goog-authenticated-user-email'] || '').trim();
  const email = raw.replace(/^accounts\.google\.com:/i, '').toLowerCase();
  const resolvedEmail = email || (ENFORCE_IAP_HEADER ? '' : (ADMIN_EMAILS[0] || 'local-dev@localhost'));
  const user = {
    email: resolvedEmail,
    iapAuthenticated: Boolean(email),
    adminAuthenticated: false,
    isAdmin: false,
  };
  user.isAdmin = isAdminUser(user);
  return user;
}

function isEmailAllowed(email) {
  if (!email) return false;
  if (ADMIN_EMAILS.includes(email)) return true;
  if (ALLOWED_EMAILS.length === 0 && ALLOWED_DOMAINS.length === 0) return true;
  if (ALLOWED_EMAILS.includes(email)) return true;
  const at = email.lastIndexOf('@');
  if (at > 0) {
    const domain = email.slice(at + 1);
    if (ALLOWED_DOMAINS.includes(domain)) return true;
  }
  return false;
}

function authorizeRequest(req, res) {
  const user = extractUser(req);
  if (ENFORCE_IAP_HEADER && !ALLOW_PUBLIC_ACCESS) {
    if (!user.iapAuthenticated || !isEmailAllowed(user.email)) {
      recordAudit('access_denied', {
        severity: 'error',
        email: user.email || 'anonymous',
        ip: getClientIp(req),
        message: `Blocked unauthorized IAP access to ${(req.url || '/').split('?')[0]}`,
      });
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'Forbidden',
          message: 'Access restricted to authorized email addresses and domains via Cloud IAP.',
        })
      );
      return null;
    }
  }
  return user;
}

function requireAdmin(req, res, user, { html = false } = {}) {
  if (isAdminUser(user)) return true;
  const targetPath = (req.url || '/').split('?')[0];
  recordAudit('admin_denied', {
    severity: 'error',
    email: user?.email || 'anonymous',
    ip: getClientIp(req),
    message: `Denied non-admin access to ${targetPath}`,
    meta: { path: targetPath },
  });
  if (html && ALLOW_PUBLIC_ACCESS) {
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin Sign In · ${PORTAL_TITLE}</title>` +
      `<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;box-sizing:border-box;background:#05080d;color:#f2f5f7;font-family:"DM Sans",system-ui,-apple-system,"Segoe UI",sans-serif;font-size:16px}` +
      `.box{width:100%;max-width:420px;padding:28px;border-radius:26px;border:1px solid rgba(255,255,255,.1);background:#0d131b;box-sizing:border-box}` +
      `h1{margin:0 0 8px;font-size:1.5rem;font-weight:600;letter-spacing:-.02em;color:#f2f5f7}p{margin:0 0 20px;color:#9aa8b4;font-size:.95rem;line-height:1.5}` +
      `label{display:block;margin-bottom:6px;font-size:.85rem;color:#9aa8b4}input{width:100%;box-sizing:border-box;height:44px;padding:0 14px;margin-bottom:16px;border-radius:10px;border:1px solid rgba(255,255,255,.22);background:rgba(0,0,0,.3);color:#f2f5f7;font:inherit}` +
      `input:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid #2dd4bf;outline-offset:2px}` +
      `button{width:100%;height:46px;border:0;border-radius:9999px;background:#2dd4bf;color:#03211d;font:inherit;font-weight:700;cursor:pointer}` +
      `.err{display:none;margin-bottom:14px;padding:10px 12px;border-radius:10px;background:rgba(248,113,113,.14);color:#fecaca;font-size:.9rem}` +
      `.back{display:block;margin-top:16px;text-align:center;color:#9aa8b4;font-size:.9rem}</style>` +
      `</head><body><div class="box"><h1>Admin sign in</h1>` +
      `<p>Sign in with an administrator email and the admin access token.</p>` +
      `<div id="err" class="err" role="alert"></div>` +
      `<form id="f"><label for="email">Admin email</label><input id="email" type="email" required autocomplete="username" placeholder="admin@example.com">` +
      `<label for="token">Admin access token</label><input id="token" type="password" required autocomplete="current-password">` +
      `<button type="submit">Sign in</button></form>` +
      `<a class="back" href="/">Back to ${PORTAL_TITLE}</a></div>` +
      `<script>document.getElementById('f').addEventListener('submit',async(e)=>{e.preventDefault();const err=document.getElementById('err');err.style.display='none';` +
      `const r=await fetch('/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:document.getElementById('email').value,token:document.getElementById('token').value})});` +
      `if(r.ok){location.reload();}else{const d=await r.json().catch(()=>({}));err.textContent=d.message||'That email or token is not valid.';err.style.display='block';}});</script></body></html>`
    );
  } else if (html) {
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>403 Forbidden</title>` +
      `<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;box-sizing:border-box;background:#05080d;color:#f2f5f7;font-family:"DM Sans",system-ui,-apple-system,"Segoe UI",sans-serif;font-size:16px}` +
      `.box{max-width:440px;padding:28px;border-radius:26px;border:1px solid rgba(255,255,255,.1);background:#0d131b;text-align:center}` +
      `h1{margin:0 0 8px;font-size:1.5rem;font-weight:600;letter-spacing:-.02em;color:#f2f5f7}p{margin:0 0 22px;color:#9aa8b4;font-size:.95rem;line-height:1.5}` +
      `a{display:inline-flex;align-items:center;height:46px;padding:0 24px;border-radius:9999px;background:#2dd4bf;color:#03211d;text-decoration:none;font-weight:700}` +
      `a:focus-visible{outline:2px solid #2dd4bf;outline-offset:2px}</style>` +
      `</head><body><div class="box"><h1>Admins only</h1>` +
      `<p>This page is only available to administrators of this portal.</p>` +
      `<a href="/">Back to ${PORTAL_TITLE}</a></div></body></html>`
    );
  } else {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Forbidden', message: 'Admin privileges required.' }));
  }
  return false;
}

async function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// 5. Static Portal File Serving & Wilbur HTTP Reverse Proxy
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
};

// Bounded in-memory cache + Cloud Run metadata OAuth token for serving /portal/assets/* from private GCS.
let gcpTokenCache = { token: '', expiresAt: 0, retryAfter: 0 };
const gcsAssetCache = new Map(); // objectPath -> { body: Buffer, contentType, etag, checkedAt, size }
let gcsAssetCacheBytes = 0;

async function getGcpAccessToken() {
  const now = Date.now();
  if (gcpTokenCache.token && now < gcpTokenCache.expiresAt) {
    return gcpTokenCache.token;
  }
  if (now < gcpTokenCache.retryAfter) {
    return null;
  }
  try {
    const res = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(2000),
      }
    );
    if (!res.ok) throw new Error(`metadata HTTP ${res.status}`);
    const data = await res.json();
    if (!data?.access_token) throw new Error('missing access_token');
    const ttlMs = Math.max(60_000, ((Number(data.expires_in) || 300) - 60) * 1000);
    gcpTokenCache = { token: data.access_token, expiresAt: now + ttlMs, retryAfter: 0 };
    return gcpTokenCache.token;
  } catch {
    // Local dev or non-GCE environment: fall back to bundled local assets for 30s before retrying.
    gcpTokenCache = { token: '', expiresAt: 0, retryAfter: now + 30_000 };
    return null;
  }
}

// ---------------------------------------------------------------------------
// History storage: the admin console's people, sessions and hourly activity are saved to one
// JSON object in the builds bucket so they survive restarts. See portal-state.mjs for how
// overlapping instances are kept from overwriting or double-counting each other.
// ---------------------------------------------------------------------------
const HISTORY_STORAGE_ENABLED = Boolean(UNREAL_BUILDS_BUCKET && PORTAL_STATE_OBJECT);
const HISTORY_STORAGE_URI = HISTORY_STORAGE_ENABLED ? `gs://${UNREAL_BUILDS_BUCKET}/${PORTAL_STATE_OBJECT}` : '';
const GATEWAY_INSTANCE_ID = `${SERVICE_REVISION}-${crypto.randomUUID().slice(0, 8)}`;
const HISTORY_SAVE_INTERVAL_MS = 60_000;
const HISTORY_REFRESH_MS = 5 * 60_000;

async function historyRequest(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (!STORAGE_EMULATOR_HOST) {
    const token = await getGcpAccessToken();
    if (!token) throw new Error('no Google Cloud credentials are available to this gateway');
    headers.Authorization = `Bearer ${token}`;
  }
  return fetch(url, { ...options, headers, signal: AbortSignal.timeout(15_000) });
}

function describeStorageFailure(action, status) {
  if (status === 401 || status === 403) {
    return `the gateway is not allowed to ${action} ${HISTORY_STORAGE_URI} (HTTP ${status})`;
  }
  return `could not ${action} ${HISTORY_STORAGE_URI} (HTTP ${status})`;
}

const historyStore = {
  async read() {
    const url = `${STORAGE_API_BASE}/storage/v1/b/${encodeURIComponent(UNREAL_BUILDS_BUCKET)}/o/${encodeURIComponent(
      PORTAL_STATE_OBJECT
    )}?alt=media`;
    const res = await historyRequest(url);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(describeStorageFailure('read', res.status));
    const generation = res.headers.get('x-goog-generation') || '';
    const text = await res.text();
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new Error(`${HISTORY_STORAGE_URI} is not valid JSON; it was left untouched`);
    }
    if (!generation) throw new Error(`${HISTORY_STORAGE_URI} was returned without a generation number`);
    return { doc, generation };
  },
  // generation 0 = create only if the object does not exist yet.
  async write(doc, generation) {
    const url =
      `${STORAGE_API_BASE}/upload/storage/v1/b/${encodeURIComponent(UNREAL_BUILDS_BUCKET)}/o` +
      `?uploadType=media&name=${encodeURIComponent(PORTAL_STATE_OBJECT)}&ifGenerationMatch=${encodeURIComponent(generation)}`;
    const res = await historyRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(doc),
    });
    if (res.status === 412) return { conflict: true };
    if (!res.ok) throw new Error(describeStorageFailure('write', res.status));
    return { conflict: false };
  },
};

// This instance's own people records, as plain data.
function exportLocalUsers() {
  return Array.from(authenticatedUsers.values()).map((u) => ({
    email: u.email,
    displayName: u.displayName || '',
    iapSubject: u.iapSubject,
    iapAuthenticated: u.iapAuthenticated,
    isAdmin: u.isAdmin,
    firstSeen: u.firstSeen,
    lastSeen: u.lastSeen,
    lastIp: u.lastIp,
    ips: Array.from(u.ips),
    userAgent: u.userAgent,
    browser: u.browser,
    pageVisits: u.pageVisits,
    apiRequests: u.apiRequests,
    dispatchCount: u.dispatchCount,
    totalSessions: u.totalSessions,
    totalStreamSeconds: u.totalStreamSeconds,
    lastPath: u.lastPath,
    lastExperienceId: u.lastExperienceId,
    lastExperienceTitle: u.lastExperienceTitle,
    lastNodeKey: u.lastNodeKey,
    portalVisited: Boolean(u.portalVisited),
  }));
}

let lastHistoryWarning = '';
const historySync = HISTORY_STORAGE_ENABLED
  ? createStateSync({
      store: historyStore,
      instanceId: GATEWAY_INSTANCE_ID,
      getLocalSnapshot: () => ({
        startedAt: GATEWAY_STARTED_AT.toISOString(),
        activity: activityLog.exportState(),
        users: exportLocalUsers(),
        sessions: recentSessions,
      }),
      // The same problem repeats every minute until it is fixed: log it once.
      log: (message) => {
        if (message === lastHistoryWarning) return;
        lastHistoryWarning = message;
        console.warn(`[history] ${message}`);
      },
    })
  : null;

// Did this person visit the portal before this instance started, according to the saved history?
let knownVisitorsFrom = null;
let knownVisitors = new Set();
function visitedBeforeThisInstance(email) {
  if (!historySync) return false;
  const others = historySync.others();
  if (others !== knownVisitorsFrom) {
    knownVisitorsFrom = others;
    knownVisitors = new Set(others.users.filter((u) => u.portalVisited).map((u) => u.email));
  }
  return knownVisitors.has(email);
}

function historyStorageStatus() {
  if (!historySync) {
    return { enabled: false, uri: '', lastSavedAt: null, lastError: '' };
  }
  const s = historySync.status();
  return {
    enabled: true,
    uri: HISTORY_STORAGE_URI,
    loaded: s.loaded,
    lastSavedAt: s.lastSavedAt ? new Date(s.lastSavedAt).toISOString() : null,
    lastError: s.lastError,
  };
}

// Save when something changed (or to keep this instance's entry fresh); otherwise just pick up
// what another instance may have saved.
let historyLastWriteAttempt = 0;
async function historyTick() {
  if (!historySync || shuttingDown) return;
  const now = Date.now();
  const s = historySync.status();
  if (historyDirty || now - historyLastWriteAttempt >= HEARTBEAT_MS) {
    historyDirty = false;
    historyLastWriteAttempt = now;
    const saved = await historySync.save();
    // Try again on the next tick if it did not go through (unless this instance was retired).
    if (!saved && !historySync.status().retired) historyDirty = true;
  } else if (!s.lastReadAt || now - s.lastReadAt >= HISTORY_REFRESH_MS) {
    await historySync.load();
  }
}

function putGcsAssetCache(key, entry) {
  if (entry.size > GCS_ASSET_MAX_CACHE_BYTES) return;
  const existing = gcsAssetCache.get(key);
  if (existing) {
    gcsAssetCacheBytes -= existing.size;
    gcsAssetCache.delete(key);
  }
  while (gcsAssetCacheBytes + entry.size > GCS_ASSET_MAX_CACHE_BYTES && gcsAssetCache.size > 0) {
    const oldestKey = gcsAssetCache.keys().next().value;
    const oldest = gcsAssetCache.get(oldestKey);
    gcsAssetCache.delete(oldestKey);
    if (oldest) gcsAssetCacheBytes -= oldest.size;
  }
  gcsAssetCache.set(key, entry);
  gcsAssetCacheBytes += entry.size;
}

function resolveThumbnailUrl(rawUrl) {
  const val = String(rawUrl || '').trim();
  if (!val) return '';
  if (UNREAL_BUILDS_BUCKET) {
    const gcsPrefix = `gs://${UNREAL_BUILDS_BUCKET}/${PORTAL_ASSETS_PREFIX}`;
    if (val.startsWith(gcsPrefix)) {
      return `/portal/assets/${val.slice(gcsPrefix.length)}`;
    }
  }
  if (val.startsWith(PORTAL_ASSETS_PREFIX)) {
    return `/portal/assets/${val.slice(PORTAL_ASSETS_PREFIX.length)}`;
  }
  return val;
}

async function fetchGcsAsset(objectPath) {
  const now = Date.now();
  const cached = gcsAssetCache.get(objectPath);
  if (cached && now - cached.checkedAt < GCS_ASSET_TTL_MS) {
    return { entry: cached, source: 'gcs-cache' };
  }

  const token = await getGcpAccessToken();
  if (!token) {
    return cached ? { entry: cached, source: 'gcs-stale' } : null;
  }

  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(
    UNREAL_BUILDS_BUCKET
  )}/o/${encodeURIComponent(objectPath)}?alt=media`;
  const headers = { Authorization: `Bearer ${token}` };
  if (cached?.etag) headers['If-None-Match'] = cached.etag;

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.status === 304 && cached) {
      cached.checkedAt = now;
      return { entry: cached, source: 'gcs-cache' };
    }
    if (res.status === 404) {
      if (cached) {
        gcsAssetCacheBytes -= cached.size;
        gcsAssetCache.delete(objectPath);
      }
      return null;
    }
    if (!res.ok) {
      console.warn(`[assets] GCS fetch HTTP ${res.status} for gs://${UNREAL_BUILDS_BUCKET}/${objectPath}`);
      return cached ? { entry: cached, source: 'gcs-stale' } : null;
    }

    const body = Buffer.from(await res.arrayBuffer());
    const ext = path.extname(objectPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || res.headers.get('content-type') || 'application/octet-stream';
    const etag = res.headers.get('etag') || `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
    const entry = { body, contentType, etag, checkedAt: now, size: body.length };
    putGcsAssetCache(objectPath, entry);
    return { entry, source: 'gcs' };
  } catch (err) {
    console.warn(`[assets] GCS fetch error for gs://${UNREAL_BUILDS_BUCKET}/${objectPath}: ${err.message}`);
    return cached ? { entry: cached, source: 'gcs-stale' } : null;
  }
}

async function servePortalAsset(req, res, rawRel) {
  if (!rawRel || rawRel.includes('\0') || rawRel.includes('\\')) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const cleanRel = path.posix.normalize('/' + rawRel).replace(/^\/+/, '');
  if (!cleanRel || cleanRel.startsWith('..') || cleanRel.includes('/../')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (UNREAL_BUILDS_BUCKET) {
    const objectPath = `${PORTAL_ASSETS_PREFIX}${cleanRel}`;
    const result = await fetchGcsAsset(objectPath);
    if (result?.entry) {
      const { entry, source } = result;
      const clientEtag = req.headers['if-none-match'];
      const commonHeaders = {
        'Content-Type': entry.contentType,
        ETag: entry.etag,
        'Cache-Control': 'public, max-age=15, must-revalidate',
        'X-Asset-Source': source,
      };
      if (clientEtag && clientEtag === entry.etag) {
        res.writeHead(304, commonHeaders);
        res.end();
        return;
      }
      res.writeHead(200, { ...commonHeaders, 'Content-Length': entry.body.length });
      res.end(req.method === 'HEAD' ? undefined : entry.body);
      return;
    }
  }

  return serveStaticFile(res, path.join(PORTAL_DIR, 'assets', cleanRel));
}

function serveStaticFile(res, filePath) {
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(PORTAL_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const headers = { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' };
    if (ext === '.html') headers['Cache-Control'] = 'no-store';
    res.writeHead(200, headers);
    res.end(content);
  });
}

function proxyHttpToWilbur(req, res) {
  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: WILBUR_PLAYER_PORT,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        host: `127.0.0.1:${WILBUR_PLAYER_PORT}`,
      },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    }
  );
  proxyReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Signalling backend unavailable: ${err.message}`);
    }
  });
  req.pipe(proxyReq, { end: true });
}

function sanitizeDisplayName(raw = '') {
  return String(raw || '')
    .replace(/[\r\n\t<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

function formatLobbyDisplayName(email = '', customName = '') {
  const clean = sanitizeDisplayName(customName);
  if (clean) return clean;
  const e = String(email || '').trim().toLowerCase();
  if (e.startsWith('guest-') && e.endsWith('@public')) {
    return `Guest-${e.slice(6, 10).toUpperCase()}`;
  }
  const at = e.indexOf('@');
  return at > 0 ? e.slice(0, at) : e || 'Viewer';
}

function buildLobbyPayload(currentUser) {
  const now = Date.now();
  const byEmail = new Map();
  const selfEmail = String(currentUser?.email || '').toLowerCase();

  const ensureEntry = (email) => {
    const key = String(email || '').trim().toLowerCase();
    if (!key) return null;
    if (!byEmail.has(key)) {
      const rec = authenticatedUsers.get(key);
      const isGuest = key.startsWith('guest-') && key.endsWith('@public');
      const name = formatLobbyDisplayName(key, rec?.displayName || '');
      byEmail.set(key, {
        id: crypto.createHash('sha256').update(key).digest('hex').slice(0, 10),
        name,
        initial: (name[0] || 'V').toUpperCase(),
        isSelf: key === selfEmail,
        isGuest,
        status: 'lobby',
        experienceId: '',
        experienceTitle: '',
        region: '',
        zone: '',
        phase: '',
        startedAt: null,
      });
    }
    return byEmail.get(key);
  };

  for (const s of activeWsSessions.values()) {
    const entry = ensureEntry(s.email);
    if (!entry) continue;
    entry.status = 'playing';
    entry.experienceId = s.experienceId || '';
    entry.experienceTitle = s.experienceTitle || s.experienceId || 'Unreal Experience';
    const node = s.nodeKey ? gpuBridgeState.get(s.nodeKey) : null;
    entry.region = node?.region || SERVER_REGION;
    entry.zone = node?.zone || '';
    entry.startedAt = s.startedAt || null;
  }

  for (const job of dispatchJobs.values()) {
    if (job.state !== 'running') continue;
    const entry = ensureEntry(job.userEmail);
    if (!entry || entry.status === 'playing') continue;
    entry.status = 'launching';
    entry.experienceId = job.gameId || '';
    entry.experienceTitle = job.gameTitle || job.gameId || '';
    entry.region = job.currentRegion || job.requestedRegion || SERVER_REGION;
    entry.zone = job.currentZone || '';
    entry.phase = job.phase || 'starting_vm';
    entry.startedAt = new Date(job.createdAt).toISOString();
  }

  for (const node of gpuBridgeState.values()) {
    const r = node.reservation;
    if (!r || now >= r.expiresAt || !r.userEmail) continue;
    const entry = ensureEntry(r.userEmail);
    if (!entry || entry.status === 'playing') continue;
    entry.status = 'launching';
    entry.experienceId = r.gameId || '';
    const game = GAMES_CATALOG.find((g) => g.id === r.gameId);
    entry.experienceTitle = game?.title || r.gameId || '';
    entry.region = node.region || SERVER_REGION;
    entry.zone = node.zone || '';
    entry.phase = r.state || 'switching';
    entry.startedAt = new Date(r.createdAt).toISOString();
  }

  for (const rec of authenticatedUsers.values()) {
    const lastPing = rec.lastLobbyPingMs || 0;
    const leftAt = rec.leftLobbyAtMs || 0;
    if (lastPing > 0 && now - lastPing <= LOBBY_PRESENCE_TTL_MS && leftAt < lastPing) {
      ensureEntry(rec.email);
    }
  }

  if (selfEmail) ensureEntry(selfEmail);

  const rank = { playing: 0, launching: 1, lobby: 2 };
  const members = Array.from(byEmail.values()).sort((a, b) => {
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const selfRec = authenticatedUsers.get(selfEmail);
  return {
    onlineCount: members.length,
    playingCount: members.filter((m) => m.status === 'playing').length,
    launchingCount: members.filter((m) => m.status === 'launching').length,
    publicMode: ALLOW_PUBLIC_ACCESS,
    selfDisplayName: formatLobbyDisplayName(selfEmail, selfRec?.displayName || ''),
    members,
  };
}

function buildPoolsPayload(snapshots, includeAdminDetails = false) {
  const poolMap = new Map();
  for (const snap of snapshots) {
    if (!poolMap.has(snap.pool)) {
      poolMap.set(snap.pool, {
        id: snap.pool,
        label: snap.poolLabel,
        region: snap.region || SERVER_REGION,
        machineType: snap.machineType,
        gpuName: snap.gpuName,
        totalNodes: 0,
        onlineNodes: 0,
        freeNodes: 0,
        busyNodes: 0,
        switchingNodes: 0,
        activeViewers: 0,
        nodes: [],
      });
    }
    const pool = poolMap.get(snap.pool);
    pool.totalNodes += 1;
    if (snap.online) pool.onlineNodes += 1;
    if (snap.isFree) pool.freeNodes += 1;
    if (snap.status === 'in_use' || snap.status === 'reserved') pool.busyNodes += 1;
    if (snap.status === 'switching') pool.switchingNodes += 1;
    pool.activeViewers += snap.playersCount;
    if (!pool.gpuName && snap.gpuName) pool.gpuName = snap.gpuName;
    pool.nodes.push(serializeNodeSummary(snap, includeAdminDetails));
  }
  return Array.from(poolMap.values());
}

function buildGamesPayload(liveStreamers, user) {
  const { snapshots, claimedStreamerIds } = snapshotNodes(liveStreamers, user.email);
  const pools = buildPoolsPayload(snapshots, false);

  const totalNodes = snapshots.length;
  const onlineNodes = snapshots.filter((s) => s.online).length;
  const freeNodes = snapshots.filter((s) => s.isFree).length;
  const busyNodes = snapshots.filter((s) => s.status === 'in_use' || s.status === 'reserved').length;
  const switchingSnapshots = snapshots.filter((s) => s.status === 'switching');
  const activeViewers = snapshots.reduce((sum, s) => sum + s.playersCount, 0);

  const activeRegions = [...new Set(snapshots.map((s) => s.region || SERVER_REGION))];
  if (activeRegions.length === 0) activeRegions.push(SERVER_REGION);

  const cards = [];
  for (const region of activeRegions) {
    const regionSnapshots = snapshots.filter((s) => (s.region || SERVER_REGION) === region);
    const regionPools = new Set(regionSnapshots.map((s) => s.pool));

    for (const game of GAMES_CATALOG) {
      const configuredRegion = (game.region || '').trim();
      const belongsToRegion =
        configuredRegion === region ||
        (!configuredRegion && regionPools.has((game.preferred_pool || '').trim())) ||
        regionSnapshots.some((s) => s.defaultGameId === game.id) ||
        regionSnapshots.some((s) => s.activeGameId === game.id || s.switchingTo === game.id) ||
        (!configuredRegion && region === SERVER_REGION && !(game.preferred_pool || '').trim());

      if (!belongsToRegion) continue;

      const gcsUri = resolveGameGcsUri(game);
      const eligible = getEligibleSnapshotsForGame(game, snapshots, region);
      const allowOverflow = game.allow_pool_overflow !== false;

      const regionalPreferredPool =
        eligible.preferred[0]?.pool || (game.preferred_pool || '').trim();
      const preferredPoolLabel =
        eligible.preferred[0]?.poolLabel || (regionalPreferredPool ? getPoolLabel(regionalPreferredPool) : '');

      const liveOnEligible = eligible.all.filter((s) => streamerMatchesGame(s.node, s.liveStreamer, game.id));
      const freeLivePreferred = eligible.preferred.find(
        (s) => s.isFree && streamerMatchesGame(s.node, s.liveStreamer, game.id)
      );
      const freeLiveOverflow = eligible.overflow.find(
        (s) => s.isFree && streamerMatchesGame(s.node, s.liveStreamer, game.id)
      );
      const bestFreeLive = freeLivePreferred || freeLiveOverflow || null;

      const freePreferredCount = eligible.preferred.filter((s) => s.isFree).length;
      const freeOverflowCount = eligible.overflow.filter((s) => s.isFree).length;
      const totalFreeEligible = freePreferredCount + freeOverflowCount;
      const totalOnlineEligible = eligible.all.filter((s) => s.online).length;

      const switchingSnap =
        eligible.all.find((s) => s.reservedByMe && s.reservation?.gameId === game.id && s.status === 'switching') ||
        eligible.all.find((s) => s.switchingTo === game.id) ||
        null;

      const myReadySnap = eligible.all.find(
        (s) =>
          s.reservedByMe &&
          s.reservation?.gameId === game.id &&
          s.playersCount === 0 &&
          streamerMatchesGame(s.node, s.liveStreamer, game.id)
      );

      const readySnap = myReadySnap || bestFreeLive;

      let status = 'offline';
      if (readySnap) {
        status = 'live';
      } else if (switchingSnap) {
        status = 'switching';
      } else if (totalFreeEligible > 0 && gcsUri) {
        status = 'available';
      } else if (totalOnlineEligible > 0) {
        status = 'busy';
      } else if (ON_DEMAND_GPU_MODE && eligible.all.length > 0 && gcsUri) {
        status = 'standby';
      }

      const willOverflowOnLaunch =
        !readySnap &&
        Boolean(regionalPreferredPool) &&
        allowOverflow &&
        freePreferredCount === 0 &&
        freeOverflowCount > 0;

      const overflowPoolLabel = willOverflowOnLaunch
        ? eligible.overflow.find((s) => s.isFree)?.poolLabel || ''
        : '';

      const playersCount = liveOnEligible.reduce((sum, s) => sum + s.playersCount, 0);

      cards.push({
        id: game.id,
        cardKey: `${game.id}@${region}`,
        title: game.title || game.id,
        subtitle: game.subtitle || '',
        description: game.description || 'Unreal Engine Pixel Streaming application hosted on Google Cloud.',
        genre: game.genre || 'Interactive 3D',
        tags: Array.isArray(game.tags) ? game.tags : [],
        theme: game.theme || 'cyber',
        thumbnailUrl: resolveThumbnailUrl(game.thumbnail_url),
        region,
        resolution: game.resolution || '1920x1080',
        codec: game.codec || 'AV1',
        gcsUri,
        preferredPool: regionalPreferredPool,
        preferredPoolLabel,
        allowPoolOverflow: allowOverflow,
        status,
        streamerId: readySnap ? readySnap.streamerId : null,
        liveNode: readySnap ? serializeNodeSummary(readySnap) : null,
        switchingNode: switchingSnap ? serializeNodeSummary(switchingSnap) : null,
        willOverflowOnLaunch,
        overflowPoolLabel,
        playersCount,
        activeNodeCount: liveOnEligible.length,
        eligibleCapacity: {
          total: eligible.all.length,
          online: totalOnlineEligible,
          free: totalFreeEligible,
          preferredTotal: eligible.preferred.length,
          preferredFree: freePreferredCount,
        },
        canLaunch: Boolean(
          (readySnap || totalFreeEligible > 0 || (ON_DEMAND_GPU_MODE && eligible.all.length > 0)) &&
            (readySnap || gcsUri)
        ),
      });
    }
  }

  for (const streamer of liveStreamers) {
    if (claimedStreamerIds.has(streamer.id)) continue;
    const playersCount = Array.isArray(streamer.subscribers) ? streamer.subscribers.length : 0;
    cards.push({
      id: streamer.id,
      title: streamer.id,
      subtitle: 'Live Unreal Streamer',
      description: 'Connected dynamically to the Wilbur signalling server.',
      genre: 'Live Stream',
      tags: ['Live', 'Unreal Engine'],
      theme: 'emerald',
      thumbnailUrl: '',
      region: SERVER_REGION,
      resolution: '1920x1080',
      codec: 'Auto',
      gcsUri: '',
      preferredPool: '',
      preferredPoolLabel: '',
      allowPoolOverflow: true,
      status: playersCount > 0 ? 'busy' : 'live',
      streamerId: streamer.id,
      liveNode: null,
      switchingNode: null,
      willOverflowOnLaunch: false,
      overflowPoolLabel: '',
      playersCount,
      activeNodeCount: 1,
      eligibleCapacity: {
        total: 1,
        online: 1,
        free: playersCount > 0 ? 0 : 1,
        preferredTotal: 1,
        preferredFree: playersCount > 0 ? 0 : 1,
      },
      canLaunch: playersCount === 0,
    });
  }

  const primarySwitching =
    switchingSnapshots.find((s) => s.reservedByMe) || switchingSnapshots[0] || null;
  const primarySnap = snapshots.find((s) => s.online) || snapshots[0] || null;

  return {
    portalTitle: PORTAL_TITLE,
    feedbackUrl: FEEDBACK_URL,
    serverRegion: SERVER_REGION,
    activeRegions,
    regionStunEndpoints: buildRegionStunEndpoints(activeRegions),
    dispatchMode: 'exclusive-1to1',
    onDemandMode: ON_DEMAND_GPU_MODE,
    user,
    activeLaunch: serializeActiveLaunch(getActiveLaunchForUser(user.email)),
    lobby: buildLobbyPayload(user),
    pools,
    nodes: snapshots.map((s) => serializeNodeSummary(s, false)),
    summary: {
      totalExperiences: cards.length,
      liveExperiences: cards.filter((c) => c.status === 'live').length,
      totalGames: cards.length,
      liveGames: cards.filter((c) => c.status === 'live').length,
      totalNodes,
      onlineNodes,
      freeNodes,
      busyNodes,
      switchingNodes: switchingSnapshots.length,
      activeViewers,
      gpuBridgeOnline: onlineNodes > 0,
      gpuName: primarySnap?.gpuName || '',
      activeGameId: primarySnap?.activeGameId || '',
      switchingTo: primarySwitching?.switchingTo || '',
      switchingNodeKey: primarySwitching?.key || '',
      switchingPoolLabel: primarySwitching?.poolLabel || '',
      statusMessage:
        primarySwitching?.statusMessage ||
        primarySnap?.statusMessage ||
        (liveStreamers.length > 0 ? 'Streamer connected' : 'Waiting for GPU VMs'),
      turnConfigured: Boolean(TURN_HOST),
    },
    experiences: cards,
    games: cards,
  };
}

function buildAdminOverview(liveStreamers, user) {
  const { snapshots } = snapshotNodes(liveStreamers, user.email);
  const pools = buildPoolsPayload(snapshots, true);
  const nowMs = Date.now();
  const mem = process.memoryUsage();

  const activeSessionsList = Array.from(activeWsSessions.values()).map((s) => ({
    id: s.id,
    email: s.email,
    ip: s.ip,
    browser: s.browser,
    userAgent: s.userAgent,
    connectedAt: new Date(s.connectedAt).toISOString(),
    durationSec: Math.max(0, Math.round((nowMs - s.connectedAt) / 1000)),
    streamerId: s.streamerId,
    nodeKey: s.nodeKey,
    region: (s.nodeKey && gpuBridgeState.get(s.nodeKey)?.region) || '',
    experienceId: s.experienceId,
    experienceTitle: s.experienceTitle,
  }));

  const activeCountByEmail = new Map();
  const playingNow = new Map(); // email -> their longest-running live session
  for (const s of activeSessionsList) {
    activeCountByEmail.set(s.email, (activeCountByEmail.get(s.email) || 0) + 1);
    const current = playingNow.get(s.email);
    if (!current || s.connectedAt < current.connectedAt) playingNow.set(s.email, s);
  }

  // People whose experience is still starting (cold start, build switch, or waiting to connect).
  const startingNow = new Map(); // email -> { title, region, since }
  for (const job of dispatchJobs.values()) {
    if (job.state !== 'running' || !job.userEmail) continue;
    startingNow.set(job.userEmail, {
      title: job.gameTitle || job.gameId || '',
      region: job.currentRegion || job.requestedRegion || '',
      since: new Date(job.createdAt).toISOString(),
    });
  }
  for (const s of snapshots) {
    const r = s.reservation;
    if (!r || !r.userEmail || startingNow.has(r.userEmail)) continue;
    const game = GAMES_CATALOG.find((g) => g.id === r.gameId);
    startingNow.set(r.userEmail, {
      title: game?.title || r.gameId || '',
      region: s.region || '',
      since: new Date(r.createdAt).toISOString(),
    });
  }

  // Everyone the saved history knows plus everyone this instance has seen. Whether someone is
  // online right now only ever comes from this instance.
  const usersList = mergeUserLists([historySync ? historySync.others().users : [], exportLocalUsers()], { now: nowMs })
    .map((u) => {
      const playing = playingNow.get(u.email);
      const starting = startingNow.get(u.email);
      const live = authenticatedUsers.get(u.email);
      const lastPing = live?.lastLobbyPingMs || 0;
      const inLobby =
        lastPing > 0 && nowMs - lastPing <= LOBBY_PRESENCE_TTL_MS && (live?.leftLobbyAtMs || 0) < lastPing;
      const presence = playing ? 'playing' : starting ? 'starting' : inLobby ? 'online' : 'offline';
      return {
        email: u.email,
        displayName: formatLobbyDisplayName(u.email, u.displayName || ''),
        isGuest: u.email.startsWith('guest-') && u.email.endsWith('@public'),
        presence,
        nowTitle: playing ? playing.experienceTitle || '' : starting ? starting.title : '',
        nowRegion: playing ? playing.region : starting ? starting.region : '',
        nowSince: playing ? playing.connectedAt : starting ? starting.since : null,
        iapSubject: u.iapSubject,
        iapAuthenticated: u.iapAuthenticated,
        isAdmin: u.isAdmin,
        firstSeen: u.firstSeen,
        lastSeen: u.lastSeen,
        lastIp: u.lastIp,
        uniqueIps: u.ips || [],
        browser: u.browser,
        userAgent: u.userAgent,
        pageVisits: u.pageVisits,
        apiRequests: u.apiRequests,
        dispatchCount: u.dispatchCount,
        totalSessions: u.totalSessions,
        totalStreamSeconds: u.totalStreamSeconds,
        activeStreams: activeCountByEmail.get(u.email) || 0,
        lastPath: u.lastPath,
        lastExperienceId: u.lastExperienceId,
        lastExperienceTitle: u.lastExperienceTitle,
        lastNodeKey: u.lastNodeKey,
      };
    })
    .sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));

  const reservations = snapshots
    .filter((s) => s.reservation)
    .map((s) => ({
      id: s.reservation.id,
      nodeKey: s.key,
      nodeName: s.name,
      poolLabel: s.poolLabel,
      userEmail: s.reservation.userEmail,
      gameId: s.reservation.gameId,
      expectedStreamerId: s.reservation.expectedStreamerId,
      state: s.reservation.state,
      overflow: Boolean(s.reservation.overflow),
      createdAt: new Date(s.reservation.createdAt).toISOString(),
      expiresInSec: Math.max(0, Math.round((s.reservation.expiresAt - nowMs) / 1000)),
    }));

  const catalog = GAMES_CATALOG.map((g) => {
    const gcsUri = resolveGameGcsUri(g);
    const syncMode = /\.zip$/i.test(gcsUri) ? 'zip' : 'folder-rsync';
    return {
      id: g.id,
      title: g.title || g.id,
      genre: g.genre || 'Interactive 3D',
      resolution: g.resolution || '1920x1080',
      codec: g.codec || 'AV1',
      gcsObject: g.gcs_object || '',
      gcsUri,
      syncMode,
      preferredPool: g.preferred_pool || '',
      preferredPoolLabel: g.preferred_pool ? getPoolLabel(g.preferred_pool) : 'Any Pool',
      allowPoolOverflow: g.allow_pool_overflow !== false,
      default: Boolean(g.default),
    };
  });

  const turnPortNum = Number.parseInt(TURN_PORT, 10) || 3478;
  const wilburSubscribersCount = liveStreamers.reduce(
    (sum, s) => sum + (Array.isArray(s.subscribers) ? s.subscribers.length : 0),
    0
  );

  return {
    generatedAt: new Date().toISOString(),
    portalTitle: PORTAL_TITLE,
    user,
    server: {
      region: SERVER_REGION,
      publicMode: ALLOW_PUBLIC_ACCESS,
      historyStorage: historyStorageStatus(),
      startedAt: GATEWAY_STARTED_AT.toISOString(),
      uptimeSec: Math.round(process.uptime()),
      nodeVersion: process.version,
      memoryMb: {
        rss: Math.round(mem.rss / 1048576),
        heapUsed: Math.round(mem.heapUsed / 1048576),
        heapTotal: Math.round(mem.heapTotal / 1048576),
      },
      wilburReady,
      wilburStreamersCount: liveStreamers.length,
      turnConfigured: Boolean(TURN_HOST),
      turnEndpoint: TURN_HOST ? `${TURN_HOST}:${TURN_PORT}` : 'STUN fallback (stun.l.google.com:19302)',
      buildsBucket: UNREAL_BUILDS_BUCKET,
      portalAssetsUri: UNREAL_BUILDS_BUCKET ? `gs://${UNREAL_BUILDS_BUCKET}/${PORTAL_ASSETS_PREFIX}` : '',
      dispatchMode: 'exclusive-1to1',
    },
    topology: {
      vpc: {
        name: VPC_NETWORK || 'pixelstreaming-vpc',
        subnet: VPC_SUBNET || `pixelstreaming-${SERVER_REGION}`,
        cidr: VPC_SUBNET_CIDR || '',
        region: SERVER_REGION,
      },
      iap: {
        enforced: ENFORCE_IAP_HEADER,
        port: 443,
        allowedDomainsCount: ALLOWED_DOMAINS.length,
        allowedEmailsCount: ALLOWED_EMAILS.length,
        adminEmailsCount: ADMIN_EMAILS.length,
        authenticatedUsersCount: usersList.length,
        activeStreamsCount: activeSessionsList.length,
      },
      gateway: {
        serviceName: SERVICE_NAME,
        revision: SERVICE_REVISION,
        port: PORT,
        wilburPlayerPort: WILBUR_PLAYER_PORT,
        wilburStreamerPort: WILBUR_STREAMER_PORT,
        wilburSfuPort: WILBUR_SFU_PORT,
        iapEnforced: ENFORCE_IAP_HEADER,
        wilburReady,
        streamersCount: liveStreamers.length,
        subscribersCount: wilburSubscribersCount,
      },
      turn: {
        configured: Boolean(TURN_HOST),
        vmName: TURN_VM_NAME || (TURN_HOST ? 'pixelstreaming-turn' : ''),
        zone: TURN_ZONE || '',
        machineType: TURN_MACHINE_TYPE || '',
        publicIp: TURN_HOST,
        internalIp: TURN_INTERNAL_IP,
        port: turnPortNum,
        relayRange: TURN_RELAY_RANGE,
        online: Boolean(TURN_HOST) ? turnHealth.online : false,
        latencyMs: turnHealth.latencyMs,
        lastChecked: turnHealth.lastChecked,
        nodes: Array.from(TURN_ENDPOINTS_BY_REGION.values()).map((ep) => {
          const h = turnHealthByRegion.get(ep.region) || { online: false, latencyMs: null, lastChecked: null };
          return {
            region: ep.region,
            zone: ep.zone,
            vmName: ep.vmName,
            machineType: ep.machineType,
            publicIp: ep.publicIp,
            internalIp: ep.internalIp,
            port: ep.port,
            primary: ep.primary,
            online: h.online,
            latencyMs: h.latencyMs,
            lastChecked: h.lastChecked,
          };
        }),
      },
      storage: {
        bucket: UNREAL_BUILDS_BUCKET,
        portalAssetsPrefix: PORTAL_ASSETS_PREFIX,
        portalAssetsUri: UNREAL_BUILDS_BUCKET ? `gs://${UNREAL_BUILDS_BUCKET}/${PORTAL_ASSETS_PREFIX}` : '',
        catalogCount: catalog.length,
        syncingNodes: snapshots.filter((s) => s.status === 'switching').map((s) => s.key),
      },
    },
    auth: {
      enforceIapHeader: ENFORCE_IAP_HEADER,
      allowedDomains: ALLOWED_DOMAINS,
      allowedEmails: ALLOWED_EMAILS,
      adminEmails: ADMIN_EMAILS,
    },
    summary: {
      authenticatedUsersCount: usersList.length,
      onlineNowCount: usersList.filter((u) => u.presence !== 'offline').length,
      playingNowCount: usersList.filter((u) => u.presence === 'playing').length,
      startingNowCount: usersList.filter((u) => u.presence === 'starting').length,
      activeStreamsCount: activeSessionsList.length,
      activeReservationsCount: reservations.length,
      totalNodes: snapshots.length,
      onlineNodes: snapshots.filter((s) => s.online).length,
      freeNodes: snapshots.filter((s) => s.isFree).length,
      busyNodes: snapshots.filter((s) => s.status === 'in_use' || s.status === 'reserved').length,
      switchingNodes: snapshots.filter((s) => s.status === 'switching').length,
      wilburActiveSubscribers: wilburSubscribersCount,
      auditEventsCount: auditEvents.length,
    },
    users: usersList,
    activeSessions: activeSessionsList,
    recentSessions: mergeSessions(
      [recentSessions, historySync ? historySync.others().sessions : []],
      MAX_RECENT_SESSIONS
    ),
    reservations,
    pools,
    nodes: snapshots.map((s) => serializeNodeSummary(s, true)),
    wilburStreamers: liveStreamers,
    catalog,
    auditLog: auditEvents,
  };
}

// ---------------------------------------------------------------------------
// 6. HTTP Server & Single-Port WebSocket Multiplexer
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, wilburReady }));
    return;
  }

  const user = authorizeRequest(req, res);
  if (!user) return;

  // Record authenticated user visits & API calls (skip static asset noise)
  if (pathname === '/' || pathname === '/index.html' || pathname === '/admin' || pathname === '/admin/') {
    recordUserActivity(user, req, {
      isPageVisit: true,
      isPortalVisit: pathname === '/' || pathname === '/index.html',
    });
  } else if (pathname.startsWith('/api/')) {
    recordUserActivity(user, req, { isApi: true });
  }

  // Strictly restricted Admin Subpage & Admin Assets
  if (pathname === '/admin' || pathname === '/admin/') {
    if (!requireAdmin(req, res, user, { html: true })) return;
    return serveStaticFile(res, path.join(PORTAL_DIR, 'admin.html'));
  }

  if (pathname === '/' || pathname === '/index.html') {
    return serveStaticFile(res, path.join(PORTAL_DIR, 'index.html'));
  }

  // Browsers ask for /favicon.ico on their own for pages without an icon link, such as the
  // popped-out Wilbur player.
  if (pathname === '/favicon.ico') {
    return serveStaticFile(res, path.join(PORTAL_DIR, 'favicon.ico'));
  }

  if (pathname.startsWith('/portal/assets/')) {
    let assetRel;
    try {
      assetRel = decodeURIComponent(pathname.slice('/portal/assets/'.length));
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    return servePortalAsset(req, res, assetRel);
  }

  if (pathname.startsWith('/portal/')) {
    const rel = pathname.slice('/portal/'.length);
    const normalizedRel = path.posix.normalize('/' + rel).toLowerCase();
    if (normalizedRel.includes('/admin') && !requireAdmin(req, res, user, { html: false })) {
      return;
    }
    return serveStaticFile(res, path.join(PORTAL_DIR, rel));
  }

  if (pathname === '/api/ping' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (pathname === '/api/me' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ portalTitle: PORTAL_TITLE, ...user }));
    return;
  }

  if (pathname === '/api/pools' && req.method === 'GET') {
    const streamers = await fetchWilburStreamers();
    const { snapshots } = snapshotNodes(streamers, user.email);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        serverRegion: SERVER_REGION,
        dispatchMode: 'exclusive-1to1',
        pools: buildPoolsPayload(snapshots, false),
        nodes: snapshots.map((s) => serializeNodeSummary(s, false)),
      })
    );
    return;
  }

  if ((pathname === '/api/experiences' || pathname === '/api/games') && req.method === 'GET') {
    touchLaunchHeartbeat(user.email);
    const streamers = await fetchWilburStreamers();
    const payload = buildGamesPayload(streamers, user);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
    return;
  }

  if (pathname === '/api/lobby/leave' && req.method === 'POST') {
    const rec = authenticatedUsers.get(user.email);
    if (rec) {
      rec.leftLobbyAtMs = Date.now();
    }
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (pathname === '/api/lobby/name' && req.method === 'POST') {
    let body = {};
    try {
      body = await readJsonBody(req, 1024);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid request body.' }));
      return;
    }
    const clean = sanitizeDisplayName(body?.name || '');
    const rec = recordUserActivity(user, req, { isApi: true });
    if (rec) {
      rec.displayName = clean;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        ok: true,
        displayName: formatLobbyDisplayName(user.email, clean),
      })
    );
    return;
  }

  const dispatchMatch = pathname.match(/^\/api\/(?:experiences|games)\/([^/]+)\/(?:dispatch|launch)$/);
  if (dispatchMatch && req.method === 'POST') {
    const gameId = decodeURIComponent(dispatchMatch[1]);
    const game = GAMES_CATALOG.find((g) => g.id === gameId);
    if (!game) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `Experience '${gameId}' not found in catalog.` }));
      return;
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch {
      body = {};
    }
    const requestedRegion = String(body?.region || parsedUrl.searchParams.get('region') || '').trim();
    const regionOrder = Array.isArray(body?.regionOrder) ? body.regionOrder.map((r) => String(r).trim()).filter(Boolean) : [];
    const regionPings = body?.regionPings && typeof body.regionPings === 'object' ? body.regionPings : {};
    const rawResolution = body?.resolution ?? parsedUrl.searchParams.get('resolution') ?? '';
    const resCheck = normalizeRequestedResolution(rawResolution, game.resolution || '1920x1080');
    if (!resCheck.ok) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: resCheck.error }));
      return;
    }

    const result = await dispatchExperience(
      game,
      user,
      req,
      requestedRegion,
      regionOrder,
      regionPings,
      resCheck.resolution
    );
    res.writeHead(result.httpStatus, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result.body));
    return;
  }

  const jobMatch = pathname.match(/^\/api\/dispatch\/([^/]+)$/);
  if (jobMatch && req.method === 'GET') {
    const jobId = decodeURIComponent(jobMatch[1]);
    const job = dispatchJobs.get(jobId);
    if (!job || (job.userEmail !== user.email && !isAdminUser(user))) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'Dispatch job not found.' }));
      return;
    }
    if (job.userEmail === user.email) {
      job.lastPolledAt = Date.now();
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, job: serializeDispatchJob(job) }));
    return;
  }

  const jobCancelMatch = pathname.match(/^\/api\/dispatch\/([^/]+)\/cancel$/);
  if (jobCancelMatch && req.method === 'POST') {
    const jobId = decodeURIComponent(jobCancelMatch[1]);
    const job = dispatchJobs.get(jobId);
    if (job && (job.userEmail === user.email || isAdminUser(user))) {
      if (job.state === 'running') {
        markDispatchJobCancelled(job, 'Launch cancelled.');
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  const releaseMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/release$/);
  if (releaseMatch && req.method === 'POST') {
    const reservationId = decodeURIComponent(releaseMatch[1]);
    let released = false;
    for (const node of gpuBridgeState.values()) {
      if (node.reservation && node.reservation.id === reservationId) {
        if (!node.reservation.userEmail || node.reservation.userEmail === user.email || isAdminUser(user)) {
          node.reservation = null;
          released = true;
          console.log(`[dispatch] Released reservation ${reservationId} on ${node.key} (${user.email})`);
          recordAudit('lease_release', {
            severity: 'info',
            email: user.email,
            ip: getClientIp(req),
            message: `Released reservation on ${node.name}`,
            meta: { nodeKey: node.key, reservationId },
          });
        }
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, released }));
    return;
  }

  // -------------------------------------------------------------------------
  // Public-mode Admin Token Login / Logout
  // -------------------------------------------------------------------------
  if (pathname === '/api/admin/login' && req.method === 'POST') {
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, message: 'Invalid request body.' }));
      return;
    }
    const email = String(body?.email || '').trim().toLowerCase();
    const token = String(body?.token || '').trim();
    if (!ADMIN_ACCESS_TOKEN || !email || !ADMIN_EMAILS.includes(email) || !secureTokenEqual(token, ADMIN_ACCESS_TOKEN)) {
      recordAudit('admin_login_failed', {
        severity: 'error',
        email: email || 'anonymous',
        ip: getClientIp(req),
        message: `Failed admin login attempt for ${email || 'unknown'}`,
      });
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, message: 'Invalid admin email or access token.' }));
      return;
    }
    const isHttps = IS_CLOUD_RUN || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
    const cookieVal = createAdminSessionValue(email);
    const cookieParts = [
      `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(cookieVal)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}`,
    ];
    if (isHttps) cookieParts.push('Secure');
    recordAudit('admin_login', {
      severity: 'auth',
      email,
      ip: getClientIp(req),
      message: `${email} signed in to /admin via access token`,
    });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Set-Cookie': cookieParts.join('; '),
    });
    res.end(JSON.stringify({ ok: true, email }));
    return;
  }

  if (pathname === '/api/admin/logout' && req.method === 'POST') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Set-Cookie': `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // -------------------------------------------------------------------------
  // Strictly Admin-Only APIs (/api/admin/*)
  // -------------------------------------------------------------------------
  if (pathname.startsWith('/api/admin/')) {
    if (!requireAdmin(req, res, user, { html: false })) return;

    if (pathname === '/api/admin/overview' && req.method === 'GET') {
      const streamers = await fetchWilburStreamers();
      const overview = buildAdminOverview(streamers, user);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(overview));
      return;
    }

    // Hourly visitor/player history and the people-activity feed (changes slowly, so the
    // console polls it less often than the overview).
    if (pathname === '/api/admin/activity' && req.method === 'GET') {
      const others = historySync ? historySync.others() : null;
      const activity = mergeActivity([others?.activity, activityLog.exportState()].filter(Boolean));
      const ownStart = GATEWAY_STARTED_AT.toISOString();
      const startedAt = others?.startedAt && others.startedAt < ownStart ? others.startedAt : ownStart;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ...toClientActivity(activity, { startedAt }), storage: historyStorageStatus() }));
      return;
    }

    const nodeLogsMatch = pathname.match(/^\/api\/admin\/nodes\/([^/]+)\/logs$/);
    if (nodeLogsMatch && req.method === 'GET') {
      const nodeKey = decodeURIComponent(nodeLogsMatch[1]);
      const node = gpuBridgeState.get(nodeKey);
      if (!node) {
        res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: `GPU node '${nodeKey}' not found.` }));
        return;
      }
      if (!node.online || !node.url) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: `GPU node '${node.name}' is offline.` }));
        return;
      }
      const rawSource = (parsedUrl.searchParams.get('source') || 'runner').trim().toLowerCase();
      if (!/^[a-z0-9_-]{1,24}$/.test(rawSource)) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid log source.' }));
        return;
      }
      const parsedLines = parseInt(parsedUrl.searchParams.get('lines') || '200', 10);
      const lines = Number.isFinite(parsedLines) ? Math.min(Math.max(parsedLines, 1), 1000) : 200;
      const baseUrl = String(node.url).replace(/\/+$/, '');
      const logsUrl = `${baseUrl}/logs?source=${encodeURIComponent(rawSource)}&lines=${lines}`;
      try {
        const upstream = await fetch(logsUrl, {
          method: 'GET',
          headers: STREAMER_BRIDGE_TOKEN ? { Authorization: `Bearer ${STREAMER_BRIDGE_TOKEN}` } : {},
          signal: AbortSignal.timeout(10000),
        });
        if (upstream.status === 404) {
          res.writeHead(501, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(
            JSON.stringify({
              ok: false,
              error: `GPU VM '${node.name}' is running an older streamer-bridge.ps1 without /logs support. Restart the VM after terraform apply to update it.`,
            })
          );
          return;
        }
        const text = await upstream.text();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(text);
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: `Failed to fetch logs from ${node.name}: ${err.message}` }));
      }
      return;
    }

    const nodeReleaseMatch = pathname.match(/^\/api\/admin\/nodes\/([^/]+)\/release$/);
    if (nodeReleaseMatch && req.method === 'POST') {
      const nodeKey = decodeURIComponent(nodeReleaseMatch[1]);
      const node = gpuBridgeState.get(nodeKey);
      if (!node) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `GPU node '${nodeKey}' not found.` }));
        return;
      }
      const hadLease = Boolean(node.reservation);
      node.reservation = null;
      recordAudit('admin_release_lease', {
        severity: 'admin',
        email: user.email,
        ip: getClientIp(req),
        message: `Admin cleared reservation lease on ${node.name} (${nodeKey})`,
        meta: { nodeKey, hadLease },
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, nodeKey, cleared: hadLease }));
      return;
    }

    const nodeSwitchMatch = pathname.match(/^\/api\/admin\/nodes\/([^/]+)\/switch$/);
    if (nodeSwitchMatch && req.method === 'POST') {
      const nodeKey = decodeURIComponent(nodeSwitchMatch[1]);
      const node = gpuBridgeState.get(nodeKey);
      if (!node) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `GPU node '${nodeKey}' not found.` }));
        return;
      }
      if (!node.online) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `GPU node '${node.name}' is offline.` }));
        return;
      }
      try {
        const body = await readJsonBody(req);
        const game = GAMES_CATALOG.find((g) => g.id === body.gameId);
        if (!game) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `Experience '${body.gameId}' not found.` }));
          return;
        }
        node.reservation = null;
        const { expectedStreamerId } = await triggerSwitchOnNode(node, game, {
          userEmail: user.email,
          isOverflow: false,
        });
        recordAudit('admin_switch_node', {
          severity: 'admin',
          email: user.email,
          ip: getClientIp(req),
          message: `Admin switched ${node.name} (${nodeKey}) to ${game.title || game.id}`,
          meta: { nodeKey, gameId: game.id, expectedStreamerId },
        });
        res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, nodeKey, gameId: game.id, expectedStreamerId, message: node.statusMessage }));
      } catch (err) {
        res.writeHead(err.httpStatus || 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    const nodeSyncMatch = pathname.match(/^\/api\/admin\/nodes\/([^/]+)\/sync$/);
    if (nodeSyncMatch && req.method === 'POST') {
      const nodeKey = decodeURIComponent(nodeSyncMatch[1]);
      const node = gpuBridgeState.get(nodeKey);
      if (!node) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `GPU node '${nodeKey}' not found.` }));
        return;
      }
      if (!node.online) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `GPU node '${node.name}' is offline.` }));
        return;
      }
      try {
        const body = await readJsonBody(req);
        const force = Boolean(body.force);
        const liveStreamers = await fetchWilburStreamers();
        const { snapshots } = snapshotNodes(liveStreamers, user.email);
        const snap = snapshots.find((s) => s.key === nodeKey);

        if (!force && snap && (snap.playersCount > 0 || snap.reservation || snap.isSwitching)) {
          const reason = snap.isSwitching
            ? 'switching'
            : snap.playersCount > 0
            ? 'in_use'
            : 'reserved';
          res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(
            JSON.stringify({
              ok: false,
              busy: true,
              reason,
              status: snap.status,
              playersCount: snap.playersCount,
              reservedBy: snap.reservation?.userEmail || '',
              error:
                reason === 'switching'
                  ? `GPU node '${node.name}' is already syncing or switching.`
                  : reason === 'reserved'
                  ? `GPU node '${node.name}' is reserved by ${snap.reservation?.userEmail || 'a viewer'}. Confirm force sync to clear the lease.`
                  : `GPU node '${node.name}' currently has ${snap.playersCount} active viewer(s). Confirm force sync or wait until idle.`,
            })
          );
          return;
        }

        const targetGameId = body.gameId || snap?.activeGameId || node.activeGameId;
        if (!targetGameId) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(
            JSON.stringify({
              ok: false,
              error: `GPU node '${node.name}' has no active experience to sync. Use Switch to launch one first.`,
            })
          );
          return;
        }

        const game = GAMES_CATALOG.find((g) => g.id === targetGameId);
        if (!game) {
          res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(
            JSON.stringify({
              ok: false,
              error: `Experience '${targetGameId}' is not configured in the GCS catalog.`,
            })
          );
          return;
        }

        node.reservation = null;
        const { expectedStreamerId } = await triggerSwitchOnNode(node, game, {
          userEmail: user.email,
          isOverflow: false,
          skipRestartIfUnchanged: true,
        });
        recordAudit('admin_sync_node', {
          severity: 'admin',
          email: user.email,
          ip: getClientIp(req),
          message: `Admin triggered GCS sync on ${node.name} (${nodeKey}) for ${game.title || game.id}${force ? ' (forced)' : ''}`,
          meta: { nodeKey, gameId: game.id, expectedStreamerId, force },
        });
        res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, nodeKey, gameId: game.id, expectedStreamerId, message: node.statusMessage }));
      } catch (err) {
        res.writeHead(err.httpStatus || 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (pathname === '/api/admin/sync' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const filterGameId = String(body.gameId || '').trim();
        const liveStreamers = await fetchWilburStreamers();
        const { snapshots } = snapshotNodes(liveStreamers, user.email);

        const synced = [];
        const skipped = [];
        const failed = [];

        for (const snap of snapshots) {
          if (filterGameId && snap.activeGameId !== filterGameId) {
            continue;
          }

          if (!snap.online) {
            skipped.push({ nodeKey: snap.key, name: snap.name, reason: 'offline' });
            continue;
          }
          if (!snap.isFree) {
            skipped.push({
              nodeKey: snap.key,
              name: snap.name,
              reason: snap.playersCount > 0 ? `${snap.playersCount} active viewer(s)` : snap.status,
            });
            continue;
          }
          if (!snap.activeGameId) {
            skipped.push({ nodeKey: snap.key, name: snap.name, reason: 'no active experience' });
            continue;
          }

          const game = GAMES_CATALOG.find((g) => g.id === snap.activeGameId);
          if (!game) {
            skipped.push({ nodeKey: snap.key, name: snap.name, reason: 'not in GCS catalog' });
            continue;
          }

          try {
            const { expectedStreamerId } = await triggerSwitchOnNode(snap.node, game, {
              userEmail: user.email,
              isOverflow: false,
              skipRestartIfUnchanged: true,
            });
            synced.push({ nodeKey: snap.key, name: snap.name, gameId: game.id, expectedStreamerId });
          } catch (err) {
            failed.push({ nodeKey: snap.key, name: snap.name, error: err.message });
          }
        }

        const label = filterGameId ? ` for ${filterGameId}` : '';
        const failedPart =
          failed.length > 0
            ? `${failed.length} failed (${failed.map((f) => `${f.nodeKey}: ${f.error}`).join(', ')})`
            : '';
        const skippedPart =
          skipped.length > 0
            ? `${skipped.length} skipped (${skipped.map((s) => `${s.nodeKey}: ${s.reason}`).join(', ')})`
            : '';

        let summaryMsg;
        if (synced.length > 0) {
          const extras = [failedPart, skippedPart].filter(Boolean);
          summaryMsg = `Sync started on ${synced.length} idle GPU(s) (${synced.map((s) => s.nodeKey).join(', ')})${
            extras.length > 0 ? `; ${extras.join('; ')}` : ''
          }.`;
        } else if (failed.length > 0) {
          summaryMsg = `Sync failed on ${failed.length} GPU(s)${label} (${failed.map((f) => `${f.nodeKey}: ${f.error}`).join(', ')})${
            skippedPart ? `; ${skippedPart}` : ''
          }.`;
        } else if (skipped.length > 0) {
          summaryMsg = `No idle GPUs to sync${label} (${skipped.map((s) => `${s.nodeKey}: ${s.reason}`).join(', ')}).`;
        } else {
          summaryMsg = `No matching GPUs currently running${label}.`;
        }

        const allFailed = synced.length === 0 && failed.length > 0;
        const partialFailure = synced.length > 0 && failed.length > 0;

        recordAudit('admin_sync_fleet', {
          severity: allFailed ? 'error' : partialFailure ? 'warn' : 'admin',
          email: user.email,
          ip: getClientIp(req),
          message: summaryMsg,
          meta: { filterGameId, synced, skipped, failed },
        });

        const statusCode = allFailed ? 502 : synced.length > 0 ? 202 : 200;
        res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(
          JSON.stringify({
            ok: !allFailed,
            partialFailure,
            error: allFailed ? summaryMsg : undefined,
            synced,
            skipped,
            failed,
            message: summaryMsg,
          })
        );
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (pathname === '/api/admin/audit/clear' && req.method === 'POST') {
      auditEvents.length = 0;
      recordAudit('admin_audit_cleared', {
        severity: 'admin',
        email: user.email,
        ip: getClientIp(req),
        message: 'Admin cleared in-memory audit log',
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
    return;
  }

  proxyHttpToWilbur(req, res);
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const isStreamerPath = parsedUrl.pathname === '/streamer';
  const user = isStreamerPath ? null : extractUser(req);

  if (isStreamerPath) {
    const authHeader = String(req.headers.authorization || '');
    const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const queryToken = parsedUrl.searchParams.get('token') || '';
    if (STREAMER_BRIDGE_TOKEN && !secureTokenEqual(headerToken || queryToken, STREAMER_BRIDGE_TOKEN)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
  } else if (ENFORCE_IAP_HEADER && !ALLOW_PUBLIC_ACCESS) {
    if (!user.iapAuthenticated || !isEmailAllowed(user.email)) {
      recordAudit('ws_denied', {
        severity: 'error',
        email: user?.email || 'anonymous',
        ip: getClientIp(req),
        message: 'Blocked unauthorized player WebSocket upgrade',
      });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
  }

  const targetPort = isStreamerPath ? WILBUR_STREAMER_PORT : WILBUR_PLAYER_PORT;
  const upstreamPath = isStreamerPath ? '/' : req.url || '/';
  const upstreamUrl = `ws://127.0.0.1:${targetPort}${upstreamPath}`;

  wss.handleUpgrade(req, socket, head, (clientWs) => {
    const upstreamWs = new WebSocket(upstreamUrl);
    const queued = [];

    let wsSession = null;
    if (!isStreamerPath && user) {
      const userRec = recordUserActivity(user, req, { isApi: true });
      const sid = crypto.randomUUID();
      const ip = getClientIp(req);
      const ua = String(req.headers['user-agent'] || '');
      const initialStreamerId = parsedUrl.searchParams.get('StreamerId') || '';
      const resolved = resolveExperienceByStreamerId(initialStreamerId);

      wsSession = {
        id: sid,
        email: user.email,
        ip,
        userAgent: ua,
        browser: summarizeUserAgent(ua),
        connectedAt: Date.now(),
        streamerId: initialStreamerId,
        nodeKey: resolved.nodeKey,
        experienceId: resolved.game?.id || '',
        experienceTitle: resolved.game?.title || '',
      };
      activeWsSessions.set(sid, wsSession);
      if (userRec) userRec.totalSessions += 1;
      activityLog.recordPlayStart(user.email, wsSession.connectedAt);
      historyDirty = true;

      recordAudit('stream_connect', {
        severity: 'stream',
        email: user.email,
        ip,
        message: `${user.email} opened player WebSocket${initialStreamerId ? ` (${initialStreamerId})` : ''}`,
        meta: { sessionId: sid, streamerId: initialStreamerId, browser: wsSession.browser },
      });
    }

    upstreamWs.on('open', () => {
      while (queued.length > 0) {
        const msg = queued.shift();
        upstreamWs.send(msg.data, { binary: msg.isBinary });
      }
    });

    clientWs.on('message', (data, isBinary) => {
      // Lightweight non-blocking inspection of Wilbur subscribe messages for admin telemetry
      if (wsSession && !isBinary && data.length < 4096) {
        try {
          const parsed = JSON.parse(data.toString('utf8'));
          if (parsed && parsed.type === 'subscribe' && typeof parsed.streamerId === 'string' && parsed.streamerId) {
            wsSession.streamerId = parsed.streamerId;
            const resolved = resolveExperienceByStreamerId(parsed.streamerId);
            wsSession.nodeKey = resolved.nodeKey;
            wsSession.experienceId = resolved.game?.id || parsed.streamerId;
            wsSession.experienceTitle = resolved.game?.title || parsed.streamerId;
            const userRec = authenticatedUsers.get(wsSession.email);
            if (userRec) {
              userRec.lastExperienceId = wsSession.experienceId;
              userRec.lastExperienceTitle = wsSession.experienceTitle;
              if (wsSession.nodeKey) userRec.lastNodeKey = wsSession.nodeKey;
            }
            recordAudit('stream_subscribe', {
              severity: 'stream',
              email: wsSession.email,
              ip: wsSession.ip,
              message: `${wsSession.email} subscribed to ${wsSession.experienceTitle} (${parsed.streamerId})`,
              meta: { sessionId: wsSession.id, streamerId: parsed.streamerId, nodeKey: wsSession.nodeKey },
            });
          }
        } catch {
          // Ignore non-JSON frames
        }
      }

      if (upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(data, { binary: isBinary });
      } else {
        queued.push({ data, isBinary });
      }
    });

    upstreamWs.on('message', (data, isBinary) => {
      if (clientWs.readyState !== WebSocket.OPEN) return;
      if (!isStreamerPath && wsSession && TURN_ENDPOINTS_BY_REGION.size > 1) {
        const targetNode = wsSession.nodeKey ? gpuBridgeState.get(wsSession.nodeKey) : null;
        const playerTurn = resolveTurnForRegion(targetNode?.region || SERVER_REGION);
        const rewritten = rewriteConfigTurnHost(data, isBinary, playerTurn?.publicIp || TURN_HOST);
        if (rewritten !== null) {
          clientWs.send(rewritten, { binary: false });
          return;
        }
      }
      clientWs.send(data, { binary: isBinary });
    });

    let finalized = false;
    const closeBoth = () => {
      if (!finalized && wsSession) {
        finalized = true;
        activeWsSessions.delete(wsSession.id);
        const endedAt = Date.now();
        const durationSec = Math.max(0, Math.round((endedAt - wsSession.connectedAt) / 1000));
        const userRec = authenticatedUsers.get(wsSession.email);
        if (userRec) {
          userRec.totalStreamSeconds += durationSec;
          userRec.lastSeen = new Date(endedAt).toISOString();
        }
        const sessionRegion = (wsSession.nodeKey && gpuBridgeState.get(wsSession.nodeKey)?.region) || '';
        activityLog.recordPlayEnd(wsSession.email, wsSession.connectedAt, endedAt, {
          title: wsSession.experienceTitle || '',
          region: sessionRegion,
        });
        recentSessions.unshift({
          id: wsSession.id,
          email: wsSession.email,
          ip: wsSession.ip,
          browser: wsSession.browser,
          streamerId: wsSession.streamerId,
          nodeKey: wsSession.nodeKey,
          region: sessionRegion,
          experienceId: wsSession.experienceId,
          experienceTitle: wsSession.experienceTitle,
          connectedAt: new Date(wsSession.connectedAt).toISOString(),
          endedAt: new Date(endedAt).toISOString(),
          durationSec,
        });
        if (recentSessions.length > MAX_RECENT_SESSIONS) {
          recentSessions.length = MAX_RECENT_SESSIONS;
        }
        historyDirty = true;
        recordAudit('stream_disconnect', {
          severity: 'stream',
          email: wsSession.email,
          ip: wsSession.ip,
          message: `${wsSession.email} disconnected from ${wsSession.experienceTitle || wsSession.streamerId || 'player'} (${durationSec}s)`,
          meta: { sessionId: wsSession.id, streamerId: wsSession.streamerId, durationSec },
        });
      }
      if (clientWs.readyState <= WebSocket.OPEN) clientWs.close();
      if (upstreamWs.readyState <= WebSocket.OPEN) upstreamWs.close();
    };

    clientWs.on('close', closeBoth);
    upstreamWs.on('close', closeBoth);
    clientWs.on('error', closeBoth);
    upstreamWs.on('error', closeBoth);
  });
});

// ---------------------------------------------------------------------------
// 7. Boot sequence & graceful shutdown
// ---------------------------------------------------------------------------
const turnHealth = {
  online: false,
  latencyMs: null,
  lastChecked: null,
};
const turnHealthByRegion = new Map();

function probeTurnEndpoint(ep) {
  const probeHost = ep.internalIp || ep.publicIp;
  const probePort = Number.parseInt(String(ep.port || TURN_PORT || 3478), 10) || 3478;
  if (!probeHost) return;

  const probeOnce = () => {
    if (shuttingDown) return;
    const started = Date.now();
    let settled = false;
    const socket = net.createConnection({ host: probeHost, port: probePort });
    socket.setTimeout(2500);

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      const sample = {
        online: ok,
        latencyMs: ok ? Math.max(1, Date.now() - started) : null,
        lastChecked: new Date().toISOString(),
      };
      turnHealthByRegion.set(ep.region, sample);
      if (ep.primary || ep === PRIMARY_TURN_ENDPOINT) {
        turnHealth.online = sample.online;
        turnHealth.latencyMs = sample.latencyMs;
        turnHealth.lastChecked = sample.lastChecked;
      }
      try { socket.destroy(); } catch {}
      if (!shuttingDown) {
        setTimeout(probeOnce, 15000).unref();
      }
    };

    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  };

  setTimeout(probeOnce, 2000).unref();
}

function startTurnHealthLoop() {
  for (const ep of TURN_ENDPOINTS_BY_REGION.values()) {
    turnHealthByRegion.set(ep.region, { online: false, latencyMs: null, lastChecked: null });
    probeTurnEndpoint(ep);
  }
}

startWilbur();
startTurnHealthLoop();

setInterval(() => {
  if (!shuttingDown) probeWilburReady();
}, 3000);
setTimeout(probeWilburReady, 1500);

for (const target of GPU_BRIDGE_TARGETS) {
  startGpuBridgeLoop(target);
}

// Read the saved history before taking traffic, so returning visitors are recognised from the
// first request. Never hold startup for more than a few seconds over it.
if (historySync) {
  const loaded = await Promise.race([historySync.load(), sleepMs(4000).then(() => null)]);
  const knownPeople = historySync.others().users.length;
  console.log(
    !loaded
      ? `[history] Starting without saved history from ${HISTORY_STORAGE_URI}: ${
          loaded === null ? 'still loading' : historySync.status().lastError
        }`
      : knownPeople > 0
      ? `[history] Loaded saved history from ${HISTORY_STORAGE_URI} (${knownPeople} people)`
      : `[history] No earlier history at ${HISTORY_STORAGE_URI}; it will be created on the first save`
  );
  setInterval(historyTick, HISTORY_SAVE_INTERVAL_MS).unref();
} else {
  console.log('[history] No storage configured: admin history is kept in memory only.');
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `[gateway] Listening on http://0.0.0.0:${PORT} (catalog=${GAMES_CATALOG.length}, gpuTargets=${GPU_BRIDGE_TARGETS.length}, admins=${ADMIN_EMAILS.length})`
  );
  recordAudit('gateway_start', {
    severity: 'info',
    message: `Gateway started in ${SERVER_REGION} (${GAMES_CATALOG.length} experiences, ${GPU_BRIDGE_TARGETS.length} GPU nodes)`,
  });
});

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[gateway] Received ${signal}, shutting down...`);
  server.close();
  if (wilburProc) {
    try { wilburProc.kill('SIGTERM'); } catch {}
  }
  // Save the history one last time, but never hold shutdown for more than a few seconds.
  const lastSave = historySync ? Promise.race([historySync.save(), sleepMs(4000)]) : Promise.resolve();
  Promise.all([lastSave, sleepMs(2000)]).finally(() => process.exit(0));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
