'use strict';

// quiet suppresses the banner dotenv v17 prints on load, which ends in a
// randomly chosen advertisement for a third-party product. In the log of a
// security tool that reads as an injected line -- it was reported as one -- and
// anything that costs an operator time during an incident does not belong at
// the top of the startup output.
require('dotenv').config({ quiet: true });
// Prefer IPv4 (prevents external HTTPS from stalling on IPv6, e.g. on EC2)
try { require('dns').setDefaultResultOrder('ipv4first'); } catch {}

const express     = require('express');
const http        = require('http');
const https   = require('https');
const { Server } = require('socket.io');
const crypto  = require('crypto');
const path    = require('path');
const fs      = require('fs');

const utils           = require('./src/utils');
const { htmlEscape }  = utils;
const logger          = require('./src/logger');
const runtimeProfiler = require('./src/runtime-profiler');
const { computeAssetVersion } = require('./src/asset-version');
const { resolvePollInterval } = require('./src/runtime-settings');
const enrichment      = require('./src/enrichment');
const history         = require('./src/history');
const deviceId        = require('./src/device-identify');
const threatIntel     = require('./src/threat-intel');
const { createThreatFeedRefresh } = require('./src/threat-feed-refresh');
const kevCatalog      = require('./src/kev-catalog');
const { createFirmwareWatch } = require('./src/router-firmware');
const { createExposureWatch } = require('./src/router-exposure');
const { createVulnWatch } = require('./src/vuln-watch');
const { createRelayServiceWatch } = require('./src/relay-service-watch');
const { createAsusLoginWatch } = require('./src/asus-login-watch');
const { createDecoyWatch } = require('./src/decoy-ports');
const { createNotificationMutes, subjectOfEntry } = require('./src/notification-mutes');
const { createAgentNotificationMutes } = require('./src/agent-notification-mutes');
const { createMetadataWatch } = require('./src/cloud-metadata');
const manualThreatModule = require('./src/manual-threat-lookup');
const { manualThreatLookup } = manualThreatModule;
const aiProviderModule = require('./src/ai-provider');
const { createBackgroundChecker, runDatabaseCheck, msUntilNextHour } = require('./src/db-background-check');
const { fullReadTurns } = require('./src/full-read-turns');
const {
  windowsToCheck, createLanScanCooldown, inboundProbeCooldownKey, cooldownSeedsFromLog, LAN_SCAN_COOLDOWN_MS,
} = require('./src/lan-scan-detector');
const { PROBE_NOTIFY_MIN_PORTS } = require('./src/agent-inbound-probes');
const {
  silenceKey, silenceKeysFromLog, LOOKBACK_MS: AGENT_SILENCE_LOOKBACK_MS,
  STARTUP_GRACE_MS: AGENT_SILENCE_GRACE_MS, CHECK_INTERVAL_MS: AGENT_SILENCE_CHECK_MS,
} = require('./src/agent-silence-detector');
const { aiProvider }  = aiProviderModule;
const { createAiNotificationService } = require('./src/ai-notification-service');
const { createAiBudget } = require('./src/ai-budget');
const notifier        = require('./src/notifier');
const i18n            = require('./src/i18n-server');
const backup          = require('./src/backup');
const yamaha          = require('./src/pollers/yamaha-adapter');
const cisco           = require('./src/pollers/cisco-adapter');
const asus            = require('./src/pollers/asus');
const dnsmasqLog      = require('./src/pollers/dnsmasq-log');
const inspectSyslog   = require('./src/pollers/inspect-syslog');
const dhcpdSyslog     = require('./src/pollers/dhcpd-syslog');
const devices         = require('./src/devices');

// ─── Extracted modules ────────────────────────────────────────────────────────
const notes          = require('./src/notes');
const configIo       = require('./src/config');       // file I/O only
const runtime        = require('./src/runtime');
const pollScheduler  = require('./src/poll-scheduler');
const investigation  = require('./src/investigation');
const beacons        = require('./src/beacons');
const beaconDetector = require('./src/beacon-detector');
const sessions       = require('./src/sessions');
const authPassword   = require('./src/auth-password');
const authAudit      = require('./src/auth-audit');
const { createHubAccess } = require('./src/hub-access');
const { createSignInWatch } = require('./src/sign-in-watch');
const { createIngestAuditSummary } = require('./src/ingest-audit-summary');
const apiIdentities  = require('./src/api-identities');
const agentIdentities = require('./src/agent-identities');
const agentIngest    = require('./src/agent-ingest-store');
const agentCorrelationRunner = require('./src/agent-correlation-runner');
const { AGENT_INGEST_DEFAULT_RETENTION_MS } = require('./src/agent-ingest-schema');
const { DbWorkerHost } = require('./src/db-worker-host');
const { prepareDailyChanges } = require('./src/daily-changes');
const { createHistoryReader } = require('./src/history-reader');
const { createCheckpointOwner } = require('./src/checkpoint-owner');
const { setAutoCheckpoint } = require('./src/sqlite-wal');
// Heavy database jobs run here, on their own thread and connection, so they
// never hold the thread that answers requests (db-worker-host.js).
const dbWorker = new DbWorkerHost({ logger });
// The connection log's heavy reads, on a second thread with a read-only
// connection. Separate from dbWorker so a long delete never queues a page
// behind it (P3-184).
const dbReadWorker = new DbWorkerHost({ logger, requestTimeoutMs: 2 * 60 * 1000 });
const historyReader = createHistoryReader({ history, host: dbReadWorker, logger, profiler: runtimeProfiler });
// The log's write-back, done a little at a time on the maintenance thread
// instead of inside whichever commit crosses the threshold (P3-184).
const checkpointOwner = createCheckpointOwner({
  host: dbWorker, setAutoCheckpoint, logger, profiler: runtimeProfiler,
});
const authCookies    = require('./src/auth-cookies');
const oidcModule = require('./src/oidc-google');
const { createGoogleOidc } = oidcModule;
const { createOfflinePolicy } = require('./src/offline-mode');
const { startEventLoopWatchdog } = require('./src/event-loop-watchdog');
const { startStartupListener } = require('./src/startup-listener');
const { runDbBootstrap }    = require('./src/db-bootstrap');
const { sourceRouterIdMap } = require('./src/router-id');
const { createDefaultAppState, applyConfigToAppState } = require('./src/app-state');
const enrichmentQueue = require('./src/enrichment-queue');
const beaconScanRunner = require('./src/beacon-scan-runner');
const { configureHttpApp } = require('./src/http-app');
const { createHealthState } = require('./src/health-state');
const { registerSocketHandlers } = require('./src/socket-handlers');
const { migrateRouterConfigFile, loadRouterConfig, publicRouter } = require('./src/router-config');
const { createRouterManager } = require('./src/router-manager');
const { createAuthMiddleware } = require('./src/auth-middleware');
const { demoVisitorFor } = require('./src/demo-visitor');
const oidc = createGoogleOidc();

// ─── Environment ──────────────────────────────────────────────────────────────
const SUBPATH           = (process.env.SUBPATH || '').replace(/\/$/, '');
const DEFAULT_ROUTER_IP = process.env.ROUTER_IP   || '192.168.1.1';
const POLL_INTERVAL     = resolvePollInterval(process.env.POLL_INTERVAL_MS, logger);
// PORT is resolved after the early config read below (env > config file > 3000)
let PORT = parseInt(process.env.PORT || '3000');
const CONFIG_FILE       = process.env.EGRESSVIEW_CONFIG_PATH
  ? path.resolve(process.env.EGRESSVIEW_CONFIG_PATH)
  : require('./src/config').DEFAULT_CONFIG_FILE;

// Demo mode: pre-seeds sample data and uses a fixed token so the app can be
// explored without real router hardware (used in CI for Playwright smoke tests).
const DEMO_MODE       = process.env.DEMO_MODE === 'true';
const DEMO_READ_ONLY  = process.env.DEMO_READ_ONLY === 'true';
const DEMO_ADMIN_TOKEN = process.env.DEMO_ADMIN_TOKEN || 'demo-token-ci';
const DEMO_DB_PATH         = path.join(__dirname, '.egressview.demo.db');
const DEMO_RUNTIME_DIR     = path.join(__dirname, '.egressview-demo-runtime');
const DEMO_RUNTIME_DB_PATH = path.join(DEMO_RUNTIME_DIR, 'runtime.db');
const DEMO_BACKUP_DIR      = path.join(DEMO_RUNTIME_DIR, 'backups');
const _rawAssetVersion = process.env.EGRESSVIEW_ASSET_VERSION || '';
const ASSET_VERSION    = /^[A-Za-z0-9._-]+$/.test(_rawAssetVersion) ? _rawAssetVersion : (() => {
  if (_rawAssetVersion) console.warn(`[server] EGRESSVIEW_ASSET_VERSION contains invalid characters ('${_rawAssetVersion}'); falling back to the assets' content.`);
  try {
    return computeAssetVersion(__dirname);
  } catch (error) {
    console.warn(`[server] Could not hash the browser assets (${error.message}); falling back to timestamp.`);
    return String(Date.now());
  }
})();


// ─── Shared mutable state ─────────────────────────────────────────────────────
// Passed by reference to route modules so they can read and mutate it.
const appState = createDefaultAppState();
const healthState = createHealthState();
let routerConfigState = { routers: [], tombstones: [], migrated: false };
let routerManager = null;
// Router firmware, KEV and quiet-device detections (P3-201..P3-203).
const firmwareWatch = createFirmwareWatch();
// Entrances the routers' settings leave open (P3-207).
const exposureWatch = createExposureWatch();
// Who tried this Hub without being signed in, for the detection log.
const hubAccess = createHubAccess({ fingerprint: authAudit.fingerprint });
const signInWatch = createSignInWatch({ hubAccess, authAudit, notifier, enrichment });
const vulnWatch = createVulnWatch({
  kevCatalog, devices, notifier, history, logger, firmwareWatch, exposureWatch,
  dbReadWorker: { run: (op, args) => dbReadWorker.run(op, args) },
  getRouters: () => routerManagerApi.list(),
  measureAsync: (name, fn) => runtimeProfiler.measureAsync(name, fn),
});
// Connections to tunnel and callback services (P3-206).
const relayServiceWatch = createRelayServiceWatch({
  notifier, history, logger,
  dbReadWorker: { run: (op, args) => dbReadWorker.run(op, args) },
  measureAsync: (name, fn) => runtimeProfiler.measureAsync(name, fn),
});
const asusLoginWatch = createAsusLoginWatch({ asus, notifier, history, logger });
const routerManagerApi = {
  list: () => routerManager?.list() || routerConfigState.routers.map(router => publicRouter(router)),
  detect: input => {
    if (!routerManager) throw new Error('router manager is not ready');
    return routerManager.detect(input);
  },
  upsert: input => {
    if (!routerManager) throw new Error('router manager is not ready');
    return routerManager.upsert(input);
  },
  remove: id => routerManager?.remove(id) || false,
};

// ─── Express + Socket.IO setup ────────────────────────────────────────────────
const app = express();

// HTTPS opt-in (P2-22): the protocol must be decided before the server is
// created, so read just the https section of the config file early.
// Default is HTTP — self-signed certs trigger browser warnings, so HTTPS
// stays opt-in (same trade-off as comparable home-lab tools).
const tls = require('./src/tls');
let tlsOptions = null;
{
  const early = configIo.loadFileOrThrow(CONFIG_FILE);
  if (early.https?.enabled) {
    tlsOptions = tls.loadOrCreate(early.https, __dirname);
    if (!tlsOptions) logger.warn('[tls] HTTPS requested but unavailable — falling back to HTTP');
  }
  // Allow port to be set in config file; env var takes precedence
  if (!process.env.PORT && Number.isFinite(parseInt(early.port))) {
    PORT = parseInt(early.port);
  }
}
const server = tlsOptions ? https.createServer(tlsOptions, app) : http.createServer(app);
const io     = new Server(server, {
  cors: { origin: false },
  allowRequest: (req, cb) => {
    const origin = req.headers.origin;
    const host   = req.headers.host;
    if (!origin) return cb(null, true);
    try { const o = new URL(origin); cb(null, o.host === host); }
    catch { cb(null, false); }
  },
});
const aiBudget = createAiBudget({ history });
const aiNotificationService = createAiNotificationService({
  aiProvider,
  history,
  threatIntel,
  devices,
  asus,
  notifier,
  getRouters: () => routerManagerApi.list(),
  getLanguage: () => appState.uiLanguage,
  emit: (event, payload) => io.emit(event, payload),
  aiBudget,
  historyReader,
});

// ─── Config: load from / save to config file ─────────────────────────────────

// Slack messages asked not to come for a while. Kept in the config file.
const notificationMutes = createNotificationMutes({ onChange: () => saveConfig() });
notifier.setMutes(notificationMutes);
// The same mutes on the computers of Agents that share theirs (P3-216).
const agentNotificationMutes = createAgentNotificationMutes({
  getDb: () => agentIngest.currentDb(),
  hubMutes: notificationMutes,
  agents: () => agentIdentities.listAgents().filter(agent => !agent.revokedAt),
  logger,
});
notificationMutes.connect(agentNotificationMutes);

function loadConfig() {
  routerConfigState = migrateRouterConfigFile(CONFIG_FILE);
  const data = configIo.loadFileOrThrow(CONFIG_FILE);
  if (data.yamaha) {
    yamaha.configure({
      ip:            data.yamaha.ip      || '',
      user:          data.yamaha.user    || '',
      pass:          data.yamaha.pass    || '',
      enabled:       data.yamaha.enabled !== false,
      hostFp:        data.yamaha.hostFp  || '',
      natDescriptor: data.yamaha.nat     || '100',
    });
  }
  if (data.cisco) {
    cisco.configure({
      ip:         data.cisco.ip         || '',
      user:       data.cisco.user       || '',
      pass:       data.cisco.pass       || '',
      enablePass: data.cisco.enablePass || '',
      enabled:    data.cisco.enabled === true,
      hostFp:     data.cisco.hostFp    || '',
    });
  }
  if (data.asus) {
    asus.configure({
      routerIp: data.asus.ip   || DEFAULT_ROUTER_IP,
      user:     data.asus.user || '',
      pass:     data.asus.pass || '',
      enabled:  data.asus.enabled ?? false,
    });
  }
  if (data.backup) {
    if (data.backup.intervalHours)  backup.configure({ intervalHours:  data.backup.intervalHours  });
    if (data.backup.maxGenerations) backup.configure({ maxGenerations: data.backup.maxGenerations });
    if (Number.isInteger(data.backup.maxBackupBytes) && data.backup.maxBackupBytes >= 0) {
      backup.configure({ maxBackupBytes: data.backup.maxBackupBytes });
    }
    if (typeof data.backup.autoPrune === 'boolean') {
      backup.configure({ autoPrune: data.backup.autoPrune });
    }
  }
  applyConfigToAppState(appState, data, { isAllowedLogPath: utils.isAllowedLogPath, logger });
  if (data.slack) notifier.configure({ ...data.slack, language: appState.uiLanguage });
  if (data.detectionNotifications) notifier.configureDetection(data.detectionNotifications);
  notificationMutes.load(data.notificationMutes);
  if (data.manualThreat) manualThreatLookup.configure(data.manualThreat);
  if (data.ai) aiProvider.configure(data.ai);
  if (data.aiNotifications) aiNotificationService.configure(data.aiNotifications);
  i18n.setLanguage(appState.uiLanguage);

  dhcpdSyslog.configure({ logFile: appState.dhcpdLogFile, enabled: appState.dhcpdEnabled });
  inspectSyslog.configure({
    logFile:   appState.inspectLogFile,
    enabled:   appState.inspectEnabled,
    onSession: runtime.handleInspectSession,
  });
  dnsmasqLog.configure({
    logFile: appState.dnsmasqLogFile,
    enabled: appState.dnsmasqEnabled,
    onDnsQuery: ({ domain, resolvedIp }) => {
      if (resolvedIp) {
        enrichment.getDnsCache().set(resolvedIp, {
          host: domain, expires: Date.now() + 5 * 60 * 1000, source: 'dnsmasq',
        });
      }
    },
  });
  logger.info('[config] Loaded:', CONFIG_FILE);
}

function saveConfig(sectionOverrides = {}) {
  const existing = configIo.loadFileOrThrow(CONFIG_FILE);
  const data = {
    ...existing,
    yamaha:  { ip: yamaha.getIp(), user: yamaha.getUser(), pass: '', enabled: yamaha.isEnabled(), hostFp: yamaha.getHostFp(), nat: yamaha.getNat() },
    cisco:   { ip: cisco.getIp(), user: cisco.getUser(), pass: '', enablePass: '', enabled: cisco.isEnabled(), hostFp: cisco.getHostFp() },
    asus:    { ip: asus.getRouterIp(), user: asus.getUser(), pass: '', enabled: asus.isEnabled() },
    general: { homeCountry: appState.homeCountry, language: appState.uiLanguage, autoInvestigate: appState.autoInvestigate, retentionDays: appState.retentionDays, timelineSource: appState.timelineSource },
    backup:  backup.getConfig(),
    slack:   { ...notifier.getConfig(), tokenSet: undefined },
    detectionNotifications: notifier.getDetectionConfig(),
    notificationMutes: notificationMutes.exportConfig(),
    adminToken: appState.adminToken,
    dnsmasq: { enabled: appState.dnsmasqEnabled, logFile: appState.dnsmasqLogFile },
    inspect: { enabled: appState.inspectEnabled, logFile: appState.inspectLogFile },
    dhcpd:   { enabled: appState.dhcpdEnabled,   logFile: appState.dhcpdLogFile   },
    beacons: appState.beaconConfig,
    https:   { enabled: appState.httpsEnabled, certPath: appState.httpsCertPath, keyPath: appState.httpsKeyPath },
    auth:    {
      passwordHash: appState.authPasswordHash,
      salt: appState.authPasswordSalt,
      password: appState.authPasswordRecord,
      twoStep: appState.twoStep,
      agentTokenPepper: appState.agentTokenPepper,
      agentAllowPlaintext: appState.agentAllowPlaintext === true,
    },
    oidc:    appState.oidcConfig,
    manualThreat: manualThreatLookup.exportConfig(),
    ai:       aiProvider.exportConfig(),
    aiNotifications: aiNotificationService.exportConfig(),
  };
  // Preserve passwords from the strict read above (not held in module getters).
  try {
    if (existing.yamaha?.pass) data.yamaha.pass = existing.yamaha.pass;
    if (existing.cisco?.pass)  { data.cisco.pass = existing.cisco.pass; data.cisco.enablePass = existing.cisco.enablePass || ''; }
    if (existing.asus?.pass)   data.asus.pass   = existing.asus.pass;
    if (existing.slack?.token) data.slack.token = existing.slack.token;
  } catch {}
  for (const section of ['yamaha', 'cisco', 'asus', 'slack']) {
    if (sectionOverrides[section]) {
      data[section] = { ...data[section], ...sectionOverrides[section] };
    }
  }
  configIo.saveFile(data, CONFIG_FILE);
  logger.info('[config] Saved:', CONFIG_FILE);
}

function persistRouterConfigs(routers, tombstones) {
  const data = configIo.loadFileOrThrow(CONFIG_FILE);
  configIo.saveFile({ ...data, routers, routerTombstones: tombstones }, CONFIG_FILE);
  routerConfigState = loadRouterConfig({ ...data, routers, routerTombstones: tombstones });
}

function ensureAdminToken() {
  if (!appState.adminToken) {
    appState.adminToken = crypto.randomBytes(24).toString('hex');
    saveConfig();
    exposeInitialCredential('admin API token', appState.adminToken, '.initial-admin-token');
  }
}

function ensureLoginPassword() {
  if (!appState.authPasswordHash) {
    const initial = authPassword.generateInitialPassword();
    const { salt, hash, record } = authPassword.hashPassword(initial);
    appState.authPasswordSalt = salt;
    appState.authPasswordHash = hash;
    appState.authPasswordRecord = record;
    saveConfig();
    exposeInitialCredential('login password', initial, '.initial-login-password');
  }
}

function ensureAgentTokenPepper() {
  if (appState.agentTokenPepper) return;
  appState.agentTokenPepper = crypto.randomBytes(32).toString('hex');
  saveConfig();
}

function exposeInitialCredential(label, value, suffix) {
  if (process.stderr.isTTY) {
    process.stderr.write(`\nEgressView ${label} (shown once):\n${value}\n\n`);
    return;
  }
  const recoveryPath = CONFIG_FILE + suffix;
  const tempPath = `${recoveryPath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tempPath, `${value}\n`, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, recoveryPath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
  logger.warn(`[auth] Initial ${label} written once to ${recoveryPath} (mode 0600); remove after use`);
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

// Anonymous viewer for the public read-only demo; null in every other
// deployment. Requires both demo flags -- see src/demo-visitor.js.
const demoVisitor = demoVisitorFor({ demoMode: DEMO_MODE, demoReadOnly: DEMO_READ_ONLY });

const authBoundary = createAuthMiddleware({
  appState,
  sessions,
  authCookies,
  authAudit,
  apiIdentities,
  agentIdentities,
  demoVisitor,
});
const {
  authenticateRequest,
  authorizeCredential,
  enforceApiPermissions,
  requireAdmin,
  requireAgent,
} = authBoundary;

// ─── Connection enrichment queue ──────────────────────────────────────────────
// The poll loops themselves live in src/poll-scheduler.js (extracted in P2-23).
// The queue itself now lives in src/enrichment-queue.js as the second step of
// P2-26, keeping server.js focused on bootstrap and dependency wiring.

// ─── Threat intel re-match + client notification ──────────────────────────────
// Called after the threat feeds are fetched (startup, hourly, and a retry
// that brought something new).
// Re-evaluates threat field for all in-memory connections, then pushes a
// partial connections-update so connected clients see updated threat badges
// without needing to manually trigger an API fetch.

// How much of the re-match result goes into one transaction, and one
// broadcast, before the loop gets a turn. See the comment at the call site.
const THREAT_PERSIST_BATCH = 500;
const THREAT_EMIT_BATCH = 2000;

async function reMatchAndNotify() {
  const startedAt = Date.now();
  const updated = await threatIntel.reMatchConnections(history.getConnectionHistory().values());
  if (updated.length) {
    // These entries were changed in place without their lastSeen moving, so the
    // periodic snapshot no longer covers them. Whoever changes an entry
    // persists it -- the same rule the enrichment queue follows.
    //
    // In batches, because the loop above already yields every 5,000 entries and
    // then handed the whole result to one transaction and one broadcast.
    // Measured on the production Hub at startup (P3-139): 2,575 ms inside
    // writeEntry and 576 ms encoding the broadcast, in a single 4.6 second
    // stall -- arriving exactly when clients are reconnecting after a restart.
    //
    // Each batch is still atomic. This is not the poll's persist path, whose
    // all-or-nothing contract P3-112 broke by splitting it: these entries are
    // re-derived by the next re-match, so a batch that does not land is
    // recovered rather than lost.
    for (let i = 0; i < updated.length; i += THREAT_PERSIST_BATCH) {
      const batch = updated.slice(i, i + THREAT_PERSIST_BATCH);
      runtimeProfiler.measureSync('threatIntel.persist', () => history.appendHistoryLogs(batch));
      await new Promise(r => setImmediate(r));
    }
    logger.info(`[threat-intel] Re-matched ${updated.length} connections, notifying clients`);
    for (let i = 0; i < updated.length; i += THREAT_EMIT_BATCH) {
      const batch = updated.slice(i, i + THREAT_EMIT_BATCH);
      runtimeProfiler.measureSync('threatIntel.emit', () => {
        io.emit('connections-update', {
          connections: batch, serverTime: Date.now(), partial: true, delta: true,
        });
      });
      await new Promise(r => setImmediate(r));
    }
  } else {
    logger.debug('[threat-intel] Re-match complete, no threat changes');
  }
  runtimeProfiler.recordWall('threatIntel.reMatch', Date.now() - startedAt);
}

const threatFeedRefresh = createThreatFeedRefresh({
  fetchFeeds: options => threatIntel.fetchThreatIntel(options),
  onUpdated: reMatchAndNotify,
  logger,
});

// ─── Beacon detection scan ────────────────────────────────────────────────────

// Successful agent uploads, one audit row per agent per hour (P3-175).
const ingestAuditSummary = createIngestAuditSummary({ append: event => authAudit.append(event) });

// A device on the LAN probing a computer with an Agent (P3-191): summaries at
// or above PROBE_NOTIFY_MIN_PORTS are reported, once an hour per computer,
// sender and protocol.
const inboundProbeCooldown = new Map();
// One attempt on a port nobody should need (P3-208).
const decoyWatch = createDecoyWatch({ notifier, history, logger, mutes: notificationMutes });
// A program on an Agent's computer looking around the LAN: one notification
// per program and kind an hour (the check itself runs after startup below).
const lanScanCooldown = createLanScanCooldown();
// Both hourly limits live in memory; the detection log carries them across a
// restart, so a deploy does not send the same notification again. Read once,
// on first use, when the history database is open.
let lanScanCooldownsRestored = false;
function restoreLanScanCooldowns() {
  if (lanScanCooldownsRestored) return;
  try {
    const rows = history.getRecentNotifications('lan_scan', Date.now() - LAN_SCAN_COOLDOWN_MS);
    if (rows == null) return;
    lanScanCooldownsRestored = true;
    const { programs, probed } = cooldownSeedsFromLog(rows);
    for (const { key, at } of programs) lanScanCooldown.seed(key, at);
    for (const { key, at } of probed) {
      if (!(inboundProbeCooldown.get(key) >= at)) inboundProbeCooldown.set(key, at);
    }
    if (programs.length || probed.length) {
      logger.info(`[lan-scan] restored ${programs.length + probed.length} hourly limit(s) from the detection log`);
    }
  } catch (error) {
    lanScanCooldownsRestored = true;
    logger.warn('[lan-scan] could not restore hourly limits:', error.message);
  }
}
function reportInboundProbes({ agentId, hostName, probes }) {
  decoyWatch.report({ agentId, hostName, probes })
    .catch(error => logger.error('[decoy-port] notify failed:', error.message));
  restoreLanScanCooldowns();
  const now = Date.now();
  for (const [key, at] of inboundProbeCooldown) if (now - at >= LAN_SCAN_COOLDOWN_MS) inboundProbeCooldown.delete(key);
  for (const probe of probes) {
    if (probe.distinctPorts < PROBE_NOTIFY_MIN_PORTS) continue;
    const key = inboundProbeCooldownKey({ agentId, ...probe });
    if (inboundProbeCooldown.has(key)) continue;
    inboundProbeCooldown.set(key, now);
    logger.warn(`[lan-scan] ${probe.sourceAddress} probed ${hostName} (${probe.localAddress}): `
      + `${probe.distinctPorts} ${probe.networkProtocol} ports`);
    notifier.notifyLanScan({
      kind: 'probed',
      agentId,
      hostName,
      processName: null,
      localAddress: probe.localAddress,
      sourceAddress: probe.sourceAddress,
      networkProtocol: probe.networkProtocol,
      windowStart: probe.windowStartMs,
      windowMs: probe.windowSeconds * 1000,
      addresses: 1,
      ports: probe.distinctPorts,
      target: probe.localAddress,
      sample: probe.samplePorts || [],
    }).catch(error => logger.error('[lan-scan] notify failed:', error.message));
  }
}

const routeCtx = {
  requireAdmin,
  ingestAuditSummary,
  getAdminToken:       () => appState.adminToken,
  asus, yamaha, cisco, enrichment, threatIntel, notifier, history, devices, deviceId, backup,
  dnsmasqLog, inspectSyslog, dhcpdSyslog,
  runtime, notes, io, beacons, notificationMutes, agentNotificationMutes, sessions, authPassword,
  authAudit, authCookies, oidc, apiIdentities,
  agentIdentities, agentIngest, hubAccess, signInWatch, kevCatalog, requireAgent, dbWorker, dbReadWorker, historyReader,
  geoChanges: enrichment.getGeoChangeLog(),
  onInboundProbes: reportInboundProbes,
  // Agent flows go through the same recording path as a router poll, so they
  // are enriched, threat-matched, and counted as device activity rather than
  // sitting in a table nothing checks.
  recordConnections: (sessions, now, source) => runtime.recordConnections(sessions, now, source),
  relocateAgentConnection: move => history.relocateAgentPlaceholder(move),
  queueConnectionEnrichment: enrichmentQueue.queueConnectionEnrichment,
  // Evaluated per request so consent can be withdrawn without a restart.
  isPlaintextAllowed: () => appState.agentAllowPlaintext === true,
  setPlaintextAllowed: value => { appState.agentAllowPlaintext = value === true; saveConfig(); },
  authenticateRequest: req => authenticateRequest(req)?.auth || null,
  subpath: SUBPATH,
  saveConfig,
  loadConfig:          () => configIo.loadFileSafe(CONFIG_FILE),
  configFile:          CONFIG_FILE,
  fs,
  DEFAULT_ROUTER_IP, POLL_INTERVAL,
  appState,
  appRoot:             __dirname,
  setLatestConnections: () => {},  // Yamaha disabled clears in-memory session list
  startYamahaPolling: pollScheduler.startYamahaPolling,
  startCiscoPolling:  pollScheduler.startCiscoPolling,
  routerManager:      routerManagerApi,
  vulnWatch,
  manualThreat:       manualThreatLookup,
  aiProvider,
  aiNotificationService,
  aiBudget,
  demoVisitor,
};

configureHttpApp(app, {
  subpath: SUBPATH,
  assetVersion: ASSET_VERSION,
  demoMode: DEMO_MODE,
  demoReadOnly: DEMO_READ_ONLY,
  appRoot: __dirname,
  htmlEscape,
  tlsEnabled: Boolean(tlsOptions),
  routeCtx,
  requireAdmin,
  enforceApiPermissions,
  beacons,
  appState,
  saveConfig,
  beaconScanRunner,
  logger,
  healthState,
});

// ─── Socket.IO ────────────────────────────────────────────────────────────────

registerSocketHandlers({
  io,
  appState,
  authorizeCredential,
  asus,
  yamaha,
  cisco,
  notes,
  history,
  threatIntel,
  authAudit,
  defaultRouterIp: DEFAULT_ROUTER_IP,
  assetVersion: ASSET_VERSION,
  logger,
  getRouters: () => routerManagerApi.list(),
});

// ─── Wire notifier log callback ───────────────────────────────────────────────

notifier.setLogCallback((entry, type, slackSent, options = {}) => {
  // `record: false` silences the history row only. Threat observation still
  // runs so the AI event rules keep their input; silencing the log must not
  // disable a separate feature the operator did not touch.
  if (options.record !== false) history.logNotification(entry, type, options.held ? 'held' : slackSent);
  // A muted match does not start an AI analysis either: that would send the
  // same thing to Slack in other words.
  if (type === 'threat' && !options.muted) aiNotificationService.observeThreat(entry);
});
// The once-a-day limit for low-confidence threat matches survives a restart.
notifier.setThreatHistoryLoader(since => history.getRecentNotifications('threat', since));

// ─── Wire up poller callbacks ─────────────────────────────────────────────────

runtime.init({
  io, history, enrichment, threatIntel, notifier, deviceId, devices,
  asus, yamaha, cisco, dhcpdSyslog, beacons,
  metadataWatch: createMetadataWatch({
    notifier, history, logger,
    isNewsBesideMute: entry => notificationMutes.isNewsBesideMute(subjectOfEntry('cloud_metadata', entry)),
    deviceOfAgentHost: hostName => {
      try { return devices.getByAgentHost(hostName); }
      catch (error) { logger.warn('[cloud-metadata] could not look up an Agent computer:', error.message); return null; }
    },
  }),
});

pollScheduler.init({
  io, yamaha, cisco, runtime, history, devices, beacons, investigation,
  appState, queueConnectionEnrichment: enrichmentQueue.queueConnectionEnrichment,
  pollIntervalMs: POLL_INTERVAL,
});

investigation.init({
  notes, io, yamaha, asus, deviceId,
  getAutoInvestigate: () => appState.autoInvestigate,
});

yamaha.configure({
  ip:            DEMO_MODE ? '' : (process.env.YAMAHA_IP   || ''),
  user:          DEMO_MODE ? '' : (process.env.YAMAHA_USER || ''),
  pass:          DEMO_MODE ? '' : (process.env.YAMAHA_PASS || ''),
  natDescriptor: process.env.YAMAHA_NAT  || '100',
  onStatus:      (status) => io.emit('yamaha-status', status),
  onSaveConfig:  saveConfig,
});

cisco.configure({
  ip:         DEMO_MODE ? '' : (process.env.CISCO_IP          || ''),
  user:       DEMO_MODE ? '' : (process.env.CISCO_USER        || ''),
  pass:       DEMO_MODE ? '' : (process.env.CISCO_PASS        || ''),
  enablePass: DEMO_MODE ? '' : (process.env.CISCO_ENABLE_PASS || ''),
  onStatus:   (status) => io.emit('cisco-status', status),
  onSaveConfig: saveConfig,
});

asus.configure({
  routerIp:       DEFAULT_ROUTER_IP,
  onAuthRequired: (msg, { retrying } = {}) => io.emit('auth-required', { message: msg, retrying: !!retrying }),
  onPollError:    (msg)  => io.emit('poll-error',    { message: msg }),
  onNetworkUpdate: (data) => {
    // Deduplicate by IP: ASUS sometimes returns multiple entries for the same IP
    // (e.g. AiMesh node + main router, or 2.4GHz + 5GHz transient overlap).
    // Keep whichever entry carries the MAC this IP is already recorded with;
    // RSSI only breaks a tie stickiness cannot. Choosing on RSSI alone made the
    // winner flip on every poll, which is what this deduplication was added to
    // prevent -- see devices.chooseForIp.
    const byIp = new Map();
    for (const c of data.clients) {
      if (!c.ip) continue;
      if (!byIp.has(c.ip)) byIp.set(c.ip, []);
      byIp.get(c.ip).push(c);
    }
    for (const [ip, candidates] of byIp) {
      const c = devices.chooseForIp(ip, candidates, entry => entry.mac,
        (a, b) => ((b.rssi || 0) > (a.rssi || 0) ? b : a));
      const ipv6 = yamaha.getNdpByMac(c.mac);
      c.ipv6Addrs = ipv6 || null;
      devices.observeDevice({
        ip: c.ip, mac: c.mac || null, vendor: c.vendor || null,
        mdnsName: c.mdnsName || null, dnsName: c.dnsName || null,
        ipv6Addr: (ipv6 && ipv6[0]) || null,
        asusName: c.name || null,
        lastSeen: Date.now(), source: 'asus',
      });
    }
    io.emit('network-update', data);
    if (appState.autoInvestigate) {
      for (const c of data.clients) {
        if (c.ip && c.mac) investigation.enqueue(c.ip, c.mac);
      }
    }
  },
  onSaveConfig:  saveConfig,
  lookupVendor:  deviceId.lookupVendor,
  getNodeMeta:   deviceId.getNodeMeta,
});

dhcpdSyslog.configure({
  onLease: ({ ip, mac }) => {
    devices.observeDevice({ ip, mac, lastSeen: Date.now(), source: 'dhcp' });
  },
});

// ─── Startup ──────────────────────────────────────────────────────────────────

// Binds to all interfaces if HOST is unset (normal usage: reachable from other
// LAN devices). Tests and sandboxed environments can restrict it to loopback
// via HOST=127.0.0.1.
const HOST = process.env.HOST || undefined;

startStartupListener({ port: PORT, host: HOST, tlsOptions, subpath: SUBPATH }).then(async startup => {
  runtimeProfiler.start({ logger });
  logger.info(`[startup] Progress page listening on ${tlsOptions ? 'https' : 'http'}://${HOST || 'localhost'}:${PORT}`);
  try {
    loadConfig();
    const configuredAi = aiProvider.getPublicConfig();
    if (process.env.EGRESSVIEW_OLLAMA_URL) {
      aiProvider.configure({ ollamaEndpoint: process.env.EGRESSVIEW_OLLAMA_URL });
    }
    // Config loading is local-only. Decide outbound capability after it so a
    // saved Ollama endpoint is validated before any collector or feed starts.
    const offlinePolicy = createOfflinePolicy({
      internalEndpoints: {
        'dns-ptr': process.env.EGRESSVIEW_INTERNAL_DNS || '',
        'ai-ollama': process.env.EGRESSVIEW_OLLAMA_URL
          || (configuredAi.provider === 'ollama' ? configuredAi.ollamaEndpoint : ''),
      },
    });
    appState.offlinePolicy = offlinePolicy;
    enrichment.setOfflinePolicy(offlinePolicy);
    threatIntel.setOfflinePolicy(offlinePolicy);
    kevCatalog.setOfflinePolicy(offlinePolicy);
    threatIntel.setProfiler(runtimeProfiler);
    deviceId.setOfflinePolicy(offlinePolicy);
    manualThreatModule.setOfflinePolicy(offlinePolicy);
    aiProviderModule.setOfflinePolicy(offlinePolicy);
    oidcModule.setOfflinePolicy(offlinePolicy);
    if (offlinePolicy.offline) {
      const disabled = Object.entries(offlinePolicy.features)
        .filter(([, status]) => !status.enabled).map(([name]) => name);
      logger.info(`[offline] Offline mode is on. Disabled before startup: ${disabled.join(', ')}`);
    }
  } catch (err) {
    logger.error('[startup] Failed to load config; refusing to continue:', err.message);
    throw err;
  }
  const configuredDbPath = process.env.EGRESSVIEW_DB_PATH || process.env.EGRESSVIEW_DB || '';
  const productionDbPath = configuredDbPath
    ? path.resolve(configuredDbPath)
    : path.join(__dirname, '.egressview.db');
  if (DEMO_MODE && !configuredDbPath && fs.existsSync(DEMO_DB_PATH)) {
    // Copy the committed snapshot to a separate runtime file so the tracked
    // snapshot is never modified at runtime. Remove sidecars from a previous
    // run first; pairing stale WAL data with a fresh snapshot corrupts it.
    fs.mkdirSync(DEMO_RUNTIME_DIR, { recursive: true, mode: 0o700 });
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(DEMO_RUNTIME_DB_PATH + suffix); } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    fs.copyFileSync(DEMO_DB_PATH, DEMO_RUNTIME_DB_PATH);
  }
  const runtimeDbPath = DEMO_MODE
    ? (configuredDbPath ? productionDbPath : DEMO_RUNTIME_DB_PATH)
    : productionDbPath;
  process.env.EGRESSVIEW_DB_PATH = runtimeDbPath;
  const configuredBackupDir = process.env.EGRESSVIEW_BACKUP_DIR
    ? path.resolve(process.env.EGRESSVIEW_BACKUP_DIR)
    : '';
  backup.configure({
    dbPath: runtimeDbPath,
    ...(configuredBackupDir ? { backupDir: configuredBackupDir } : {}),
  });

  if (DEMO_MODE) {
    if (process.env.NODE_ENV === 'production') {
      logger.error('[demo] DEMO_MODE=true is not allowed when NODE_ENV=production. Refusing to start.');
      process.exit(1);
    }
    // Use a separate DB file for demo mode so production data is never touched.
    // If .egressview.demo.db exists (committed to git), start from that snapshot.
    // Otherwise fall back to a fresh in-memory-style DB at the demo path.
    if (!configuredBackupDir) backup.configure({ backupDir: DEMO_BACKUP_DIR });
    if (DEMO_READ_ONLY) {
      // The public demo authenticates every visitor as an anonymous viewer, so
      // nobody needs the token -- and publishing one would hand out an `admin`
      // credential. Write protection would still hold, but admin *reads* would
      // not: the audit trail, security configuration and API identities are all
      // readable at that role. An unguessable value keeps the "auth
      // initialised" invariant without granting anything.
      appState.adminToken = crypto.randomBytes(32).toString('hex');
      logger.info('[demo] DEMO_READ_ONLY active — visitors authenticate as an anonymous viewer; no admin token is published');
    } else {
      // Override token with a known value so CI / contributors can authenticate
      appState.adminToken = DEMO_ADMIN_TOKEN;
      logger.info(`[demo] DEMO_MODE active — admin token: ${DEMO_ADMIN_TOKEN}`);
    }
  } else {
    ensureAdminToken();
  }
  ensureLoginPassword();
  ensureAgentTokenPepper();

  notes.load();
  history.setRetentionDays(appState.retentionDays);

  // DB bootstrap: history (owning schema migrations) must attach first; a
  // migration failure throws here before any other module opens the file.
  // The source→routerId map keeps the v4 expansion deterministic: a legacy
  // source maps to yamaha1/cisco1 while its config section exists.
  const rawCfg = configIo.loadFileSafe(CONFIG_FILE);
  const sourceRouterMap = sourceRouterIdMap({
    hasYamahaConfig: !!(rawCfg.yamaha && (rawCfg.yamaha.ip || rawCfg.yamaha.user)),
    hasCiscoConfig:  !!(rawCfg.cisco  && (rawCfg.cisco.ip  || rawCfg.cisco.user)),
  });
  authAudit.setHashKey(appState.adminToken);
  agentIdentities.setPepper(appState.agentTokenPepper);
  startup.setPhase('database');
  const { staleEnrichmentIps } = runDbBootstrap({
    dbPath: runtimeDbPath,
    sourceRouterMap,
    onProgress: (phase, detail) => startup.setPhase(phase, detail),
    history,
    sessions,
    devices,
    enrichment,
    beacons,
    authAudit,
    apiIdentities,
    agentIdentities,
    agentIngest,
    threatIntel,
    kevCatalog,
    exposureWatch,
    hubAccess,
  });
  authAudit.setWriteStatusHandler((status) => {
    if (status.ok) healthState.clearDegraded('authentication_audit');
    else healthState.markDegraded('authentication_audit', 'write_failed');
  });
  authAudit.assertWritable();
  signInWatch.start();
  setInterval(() => sessions.pruneExpired(), 6 * 60 * 60 * 1000);
  apiIdentities.pruneExpired();
  setInterval(() => apiIdentities.pruneExpired(), 24 * 60 * 60 * 1000).unref();
  agentIdentities.pruneEnrollmentTokens();
  setInterval(() => agentIdentities.pruneEnrollmentTokens(), 24 * 60 * 60 * 1000).unref();
  try {
    const startupCorrelation = agentIngest.reconcileCorrelations();
    logger.info(`[agent-correlation] startup ${JSON.stringify(startupCorrelation)}`);
  } catch (error) {
    logger.error('[agent-correlation] startup reconcile failed:', error.message);
  }
  dbWorker.open(runtimeDbPath, { role: 'maintenance' });
  dbReadWorker.open(runtimeDbPath, { role: 'read', sourceRouterMap });
  checkpointOwner.start();
  // Expired agent observations are deleted on the database thread, a little at
  // a time: see pruneObservations for what a whole day in one transaction did
  // to the Hub every night, and P3-182 for the one-to-two-second stalls that
  // even small deletes still caused while they ran on this thread.
  const AGENT_PRUNE_IDLE_MS = 30 * 60 * 1000;
  const AGENT_PRUNE_FIRST_MS = 5 * 1000;
  // A run whose slowest transaction or write-back is above this is logged as
  // a warning with its breakdown: an upload on this thread may have waited
  // that long for the write lock.
  const AGENT_PRUNE_SLOW_MS = 500;
  const agentPrunePass = async () => {
    let more = false;
    try {
      const run = await runtimeProfiler.measureAsync('dbWorker.agentIngest.prune',
        () => dbWorker.run('agentIngest.prune', { before: Date.now() - AGENT_INGEST_DEFAULT_RETENTION_MS }));
      more = run.more;
      const slow = run.slowestTransactionMs > AGENT_PRUNE_SLOW_MS || run.slowestCheckpointMs > AGENT_PRUNE_SLOW_MS;
      if (run.observations || run.hourly || run.batches || slow) {
        const line = `[agent-ingest] Pruned ${run.observations} expired observations, `
          + `${run.correlations} correlation links, ${run.hourly} hourly rows, `
          + `${run.batches} batch receipts in ${run.passes} passes `
          + `(observations ${Math.round(run.observationsMs)} ms, hourly ${Math.round(run.hourlyMs)} ms, `
          + `receipts ${Math.round(run.receiptsMs)} ms, slowest transaction ${Math.round(run.slowestTransactionMs)} ms, `
          + `write-back ${Math.round(run.checkpointMs)} ms, slowest write-back ${Math.round(run.slowestCheckpointMs)} ms, `
          + `log frames left ${run.logFramesAtEnd ?? 'unknown'})`;
        if (slow) logger.warn(line); else logger.info(line);
      }
    } catch (error) {
      if (error.code === 'DB_WORKER_CLOSED') return;
      logger.error('[agent-ingest] prune failed:', error.message);
    }
    setTimeout(agentPrunePass, more ? AGENT_PRUNE_FIRST_MS : AGENT_PRUNE_IDLE_MS).unref?.();
  };
  setTimeout(agentPrunePass, AGENT_PRUNE_FIRST_MS).unref?.();
  // A program on an Agent's computer looking around the LAN (P3-191): each
  // finished two-minute window is read once, on the read thread, a minute
  // after it ends so the Agents' uploads have landed. One notification per
  // program and kind an hour (lanScanCooldown above).
  restoreLanScanCooldowns();
  let lanScanChecked = null;
  let lanScanRunning = false;
  setInterval(() => {
    if (lanScanRunning) return;
    const windows = windowsToCheck({ now: Date.now(), lastChecked: lanScanChecked });
    if (!windows.length) return;
    lanScanRunning = true;
    (async () => {
      for (const from of windows) {
        const findings = await runtimeProfiler.measureAsync('dbRead.lanScan', () => dbReadWorker.run('lanScan.find', { from }));
        lanScanChecked = from;
        for (const finding of findings || []) {
          if (!lanScanCooldown.admit(finding)) continue;
          logger.warn(`[lan-scan] ${finding.hostName} ${finding.processName}: ${finding.kind} `
            + `${finding.kind !== 'port-probe' ? `${finding.addresses} addresses` : `${finding.ports} ports on ${finding.target}`}`);
          await notifier.notifyLanScan(finding);
        }
      }
    })()
      .catch(error => {
        if (error.code !== 'DB_WORKER_CLOSED') logger.warn('[lan-scan] check failed:', error.message);
      })
      .finally(() => { lanScanRunning = false; });
  }, 60 * 1000).unref();

  // An Agent quiet while a router still sees its computer (P3-103): checked
  // every five minutes on the read thread, from twenty minutes after start,
  // and announced once per silence. The detection log carries what was
  // announced across a restart.
  const agentSilenceStartedAt = Date.now();
  let agentSilenceAnnounced = null;
  let agentSilenceRunning = false;
  setInterval(() => {
    if (agentSilenceRunning || Date.now() - agentSilenceStartedAt < AGENT_SILENCE_GRACE_MS) return;
    agentSilenceRunning = true;
    (async () => {
      if (!agentSilenceAnnounced) {
        const rows = history.getRecentNotifications('agent_silent', Date.now() - 2 * AGENT_SILENCE_LOOKBACK_MS);
        if (rows == null) return;
        agentSilenceAnnounced = new Set(silenceKeysFromLog(rows));
      }
      const now = Date.now();
      const findings = await runtimeProfiler.measureAsync('dbRead.agentSilence', () => dbReadWorker.run('agentSilence.find', { now }));
      for (const finding of findings || []) {
        const key = silenceKey(finding);
        if (agentSilenceAnnounced.has(key)) continue;
        agentSilenceAnnounced.add(key);
        logger.warn(`[agent-silence] ${finding.hostName} (${finding.address}): nothing since `
          + `${new Date(finding.lastDeliveredAt).toISOString()}, ${finding.routerConnections} new router connections`);
        await notifier.notifyAgentSilent(finding, now);
      }
    })()
      .catch(error => {
        if (error.code !== 'DB_WORKER_CLOSED') logger.warn('[agent-silence] check failed:', error.message);
      })
      .finally(() => { agentSilenceRunning = false; });
  }, AGENT_SILENCE_CHECK_MS).unref();

  // Indexes that only speed up a read (history-indexes.js), built on the
  // database thread once startup is over. A missing one costs only speed.
  setTimeout(() => {
    runtimeProfiler.measureAsync('dbWorker.history.ensureIndexes', () => dbWorker.run('history.ensureIndexes'))
      .then(result => {
        if (result?.built?.length) {
          logger.info(`[history] built ${result.built.map(index => `${index.name} in ${index.ms} ms`).join(', ')}`);
        }
      })
      .catch(error => {
        if (error.code !== 'DB_WORKER_CLOSED') logger.warn('[history] index build failed:', error.message);
      });
  }, 2 * 60 * 1000).unref?.();
  agentCorrelationRunner.init({ agentIngest, logger });
  agentCorrelationRunner.start();
  authAudit.prune();
  setInterval(() => { authAudit.prune(); hubAccess.prune(); }, 24 * 60 * 60 * 1000).unref();

  // Fold the five-minute windows the timeline chart reads. Deliberately not in
  // the poll loop: that loop is where P3-112 and P3-139 both went wrong, and
  // folding is its own small job on its own timer.
  //
  // That timer has to sit on the window boundary, though, not merely tick at
  // the window's length. A flow keeps its lastSeen inside the window it was
  // seen in only until it is seen again, and polling is a minute: fold four
  // minutes late and every flow still running has already moved on, leaving
  // just the ones that stopped -- which is the histogram this whole table
  // exists to get away from. Measured when the fold ran on its own schedule,
  // one window held 30 flows where the minute-by-minute count says 1,000 to
  // 2,000 passed through it.
  //
  // Nothing router-observed is folded for the past: those flows carry no
  // record of when they were seen beyond a lastSeen that keeps moving. The
  // agent half is different -- the Agents keep their own observation times --
  // so it is filled in for the past and counted again as late uploads land.
  const foldConnectionBuckets = () => {
    try {
      const router = history.connectionBuckets.foldRouter();
      if (router.folded) {
        logger.debug(`[connection-buckets] folded ${router.folded} window(s), ${router.rows} row(s)`);
      }
      if (router.skipped) {
        logger.info(
          `[connection-buckets] ${router.skipped} window(s) closed while this was not running; `
          + 'the chart has no record of router traffic for them'
        );
      }
      history.connectionBuckets.queueRecentAgentWindows();
    } catch (error) {
      logger.warn('[connection-buckets] fold failed:', error.message);
    }
  };
  // A few seconds past the boundary: long enough that the window is certainly
  // closed, short enough that almost nothing has been seen again since.
  const FOLD_BUCKET_MS = history.connectionBuckets.BUCKET_MS;
  const FOLD_AFTER_BOUNDARY_MS = 5_000;
  foldConnectionBuckets();
  const scheduleFold = () => {
    const sinceBoundary = Date.now() % FOLD_BUCKET_MS;
    let wait = FOLD_AFTER_BOUNDARY_MS - sinceBoundary;
    while (wait <= 0) wait += FOLD_BUCKET_MS;
    setTimeout(() => {
      foldConnectionBuckets();
      setInterval(foldConnectionBuckets, FOLD_BUCKET_MS).unref();
    }, wait).unref();
  };
  scheduleFold();

  // Counting the agent half of one window reads about 28 ms of raw
  // observations on a Hub with a million and a half of them, and writing the
  // result costs more again -- so exactly one window is counted per tick.
  // Counting twenty-four of them in one pass held the event loop for 1.3
  // seconds and put back the stalls P3-139 removed. Nothing waits on this
  // work, so it takes the slow way round: half a second between windows keeps
  // this under a tenth of the loop's time, and a week of history is still
  // walked within the hour.
  const AGENT_FOLD_TICK_MS = 500;
  // Said once, when the walk backwards reaches the end. The recent past is
  // counted again every five minutes, which empties the queue again each time
  // -- reporting "filled in" on every one of those would be a line every five
  // minutes for the life of the process, saying nothing new.
  let backfillReported = false;
  setInterval(() => {
    try {
      if (history.connectionBuckets.drainAgentQueue().folded) return;
      if (history.connectionBuckets.queueNextPastAgentWindow() != null) return;
      if (!backfillReported) {
        backfillReported = true;
        logger.info('[connection-buckets] the agent half of the chart is filled in as far back as it goes');
      }
    } catch (error) {
      logger.warn('[connection-buckets] agent fold failed:', error.message);
    }
  }, AGENT_FOLD_TICK_MS).unref();

  // The app attribution, rolled up by day so a long view does not have to grind
  // through every hourly row. One day per tick, off the poll loop, for the same
  // reason the window fold is: a day is about 85,000 rows and folding it takes a
  // quarter of a second (P3-150).
  const APP_DAILY_TICK_MS = 60 * 1000;
  setInterval(() => {
    try {
      const result = history.agentAppDaily.fold();
      if (result.rows) {
        logger.debug(`[agent-app-daily] folded ${result.folded} day(s), ${result.rows} row(s), `
          + `${result.pending} left`);
      }
    } catch (error) {
      logger.warn('[agent-app-daily] fold failed:', error.message);
    }
  }, APP_DAILY_TICK_MS).unref();

  setInterval(() => {
    try {
      const dropped = history.connectionBuckets.prune();
      if (dropped) logger.info(`[connection-buckets] pruned ${dropped} row(s) past retention`);
      const days = history.agentAppDaily.prune({ retentionMs: AGENT_INGEST_DEFAULT_RETENTION_MS });
      if (days) logger.info(`[agent-app-daily] pruned ${days} row(s) past retention`);
      const windows = history.prunePollWindows();
      if (windows) logger.info(`[router-poll-windows] pruned ${windows} row(s) past retention`);
      const deviceRows = history.pruneDeviceVolume();
      if (deviceRows) logger.info(`[router-device-volume] pruned ${deviceRows} row(s) past retention`);
    } catch (error) {
      logger.warn('[connection-buckets] prune failed:', error.message);
    }
  }, 6 * 60 * 60 * 1000).unref();

  // An IP that keeps being reported as two different machines, and a merge that
  // keeps having its observations dropped, are both facts about the network the
  // operator should be able to see. Both were already counted and neither was
  // read by anything, which is the same as not counting them (P3-138).
  setInterval(() => {
    const held = devices.getHeldMacSwitches();
    if (held.length) {
      logger.warn(
        `[device-identity] held MAC switches: ${held.slice(0, 5)
          .map(entry => `${entry.ip} ${entry.recorded}->${entry.proposed} x${entry.count}`)
          .join(', ')}`
      );
    }
    const discarded = devices.getDiscardedRedirects();
    if (discarded.length) {
      logger.warn(
        `[device-identity] observations dropped by a wrong merge: ${discarded.slice(0, 5)
          .map(entry => `${entry.dropId}>${entry.keepId} x${entry.discarded}`)
          .join(', ')}`
      );
    }
  }, 15 * 60 * 1000).unref();

  if (DEMO_MODE) {
    const { seedDemoConnections } = require('./scripts/demo-seed');
    const seeded = seedDemoConnections(history);
    logger.info(`[demo] seeded ${seeded} sample connections`);
  }

  runtime.setKnownMacs(history.getKnownMacs());
  devices.seedFromConnectionHistory(history.getConnectionHistory());
  // Rows that were never devices, left by earlier versions (P3-199, P3-200).
  const nonDevices = devices.archiveNonDevices();
  if (nonDevices > 0) logger.info(`[devices] archived ${nonDevices} row(s) that are not devices (IPv6, loopback, an Agent's virtual adapters, broadcast)`);
  const inherited = devices.clearInheritedIdentity();
  if (inherited > 0) logger.info(`[devices] cleared a name or maker left by an address's earlier holder from ${inherited} row(s)`);
  const staleChecked = devices.checkStaleMergeCandidates();
  if (staleChecked > 0) {
    logger.info(`[devices] stale merge check: ${staleChecked} device(s) scanned for duplicates`);
  }
  enrichmentQueue.init({ history, enrichment, io, logger });
  if (staleEnrichmentIps.length) {
    logger.info(`[enrichment] Queuing ${staleEnrichmentIps.length} stale IPs for background refresh`);
    enrichmentQueue.queueStaleConnectionEnrichment(staleEnrichmentIps);
  }
  beaconScanRunner.init({ appState, beacons, beaconDetector, threatIntel, enrichment, logger });

  routerManager = createRouterManager({
    records: routerConfigState.routers,
    tombstones: routerConfigState.tombstones,
    persist: persistRouterConfigs,
    pollIntervalMs: POLL_INTERVAL,
    runtime, history, devices, beacons, enrichmentQueue, investigation, appState, io,
    firmwareWatch,
    onFirmware: event => vulnWatch.onFirmware(event),
    exposureWatch,
    onExposure: event => vulnWatch.onExposure(event),
  });
  runtime.setRouterRegistry(routerManager.registry);
  aiNotificationService.start();

  if (!DEMO_MODE) {
    logger.info(`Router IP: ${asus.getRouterIp()}`);
    if (asus.isEnabled() && asus.getUser() && asus.hasPass()) {
      logger.info('[asus] Restoring polling from saved configuration');
      asus.startPolling(POLL_INTERVAL);
    }
    deviceId.loadOuiDb();
    dnsmasqLog.start();
    inspectSyslog.start();
    dhcpdSyslog.start();
  } else {
    deviceId.loadOuiDb();
  }

  // In slices, each its own transaction, with the loop let go in between
  // (P3-190). One pass at a time: a pass still writing when the next is due
  // would choose rows from the same window again.
  let snapshotRunning = false;
  setInterval(() => {
    if (snapshotRunning) return;
    snapshotRunning = true;
    runtimeProfiler.measureAsync('history.snapshot', () => history.snapshotHistoryInSlices({
      measure: fn => runtimeProfiler.measureSync('history.snapshotSlice', fn),
    }))
      .catch(error => logger.warn('[history] snapshot failed:', error.message))
      .finally(() => { snapshotRunning = false; });
  }, 10 * 60 * 1000);
  setInterval(() => runtimeProfiler.measureSync('history.compact', () => history.compactHistoryLog()),
    30 * 60 * 1000);
  // Each pass deletes what it can inside a time budget and says whether more is
  // waiting. A Hub with a backlog -- 3.6 million rows on the one this was
  // measured against -- comes back every minute until it is clear, then settles
  // into the half-hourly pace the other maintenance uses.
  const PRUNE_IDLE_MS = 30 * 60 * 1000;
  const PRUNE_CATCHUP_MS = 60 * 1000;
  const prunePass = () => {
    const pruned = runtimeProfiler.measureSync('devices.pruneObservations',
      () => devices.pruneObservations());
    if (pruned.byCount || pruned.byAge) {
      logger.info(`[devices] Pruned ${pruned.byCount} observations over the per-source cap, `
        + `${pruned.byAge} past retention${pruned.more ? ' (more to come)' : ''}`);
    }
    setTimeout(prunePass, pruned.more ? PRUNE_CATCHUP_MS : PRUNE_IDLE_MS).unref?.();
  };
  setTimeout(prunePass, PRUNE_CATCHUP_MS).unref?.();

  threatFeedRefresh.start();

  if (!DEMO_MODE) beaconScanRunner.scheduleBeaconScan();
  if (!DEMO_MODE) vulnWatch.start();
  if (!DEMO_MODE) relayServiceWatch.start();
  if (!DEMO_MODE) asusLoginWatch.start();

  backup.startPeriodicBackup();

  // Hand over the same port only after synchronous bootstrap has finished.
  // The temporary worker can answer while the main thread is in SQLite.
  await startup.stop();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  healthState.markReady();
  logger.info(`EgressView: ${tlsOptions ? 'https' : 'http'}://${HOST || 'localhost'}:${PORT}`);

  // Defense-in-depth: force a restart if a synchronous operation ever wedges
  // the event loop, so a single slow query can no longer freeze the server
  // indefinitely (P2-87). Started after readiness so slow startup/migration
  // work never trips it.
  startEventLoopWatchdog();

  // Database checks while the Hub keeps working (db-background-check.js), in a
  // child process at the lowest CPU and disk priority. The deferred startup
  // check runs a minute after the Hub is up; the full check runs every day at
  // 04:00, so a start never has to wait minutes for it. Anything but "ok" is
  // reported and makes the next start run the full integrity_check first.
  // They take turns with the scheduled backup, which reads as much.
  const runBackgroundDatabaseCheck = createBackgroundChecker({
    dbPath: runtimeDbPath,
    turns: fullReadTurns,
    record: outcome => history.recordBackgroundCheck(outcome),
    logger,
    measure: (name, fn) => runtimeProfiler.measureAsync(name, fn),
  });
  // Whether every stored connection still says who observed it. Only a
  // diagnostic, so it says nothing to the next start.
  setTimeout(() => {
    fullReadTurns.run('Connection record check', () => runtimeProfiler.measureAsync(
      'history.backgroundCheck.observations', () => runDatabaseCheck(runtimeDbPath, 'observations')))
      .then(outcome => {
        if (outcome.result === 'ok') history.reportObservationConsistency(outcome.consistency);
        else logger.warn(`[history] observation consistency could not be checked: ${outcome.error}`);
      })
      .catch(error => logger.warn('[history] observation consistency could not be checked:', error.message));
  }, 60 * 1000).unref();
  const startupMode = history.getStartupCheck()?.mode;
  if (startupMode === 'deferred' || startupMode === 'deferred-full') {
    setTimeout(() => {
      runBackgroundDatabaseCheck(startupMode === 'deferred-full' ? 'full' : 'quick', 'Deferred startup check');
    }, 60 * 1000).unref();
  }
  const DAILY_FULL_CHECK_HOUR = 4;
  const scheduleDailyFullCheck = () => {
    setTimeout(() => {
      runBackgroundDatabaseCheck('full', 'Daily database check').finally(scheduleDailyFullCheck);
    }, msUntilNextHour(DAILY_FULL_CHECK_HOUR)).unref();
  };
  scheduleDailyFullCheck();

  // "Different from usual" reads the whole connections table before its first
  // answer. Done here, and kept up to date, so that nobody opening the page
  // waits for it.
  const prepareChanges = () => runtimeProfiler.measureAsync('dailyChanges.prepare', () => (
    prepareDailyChanges((op, args) => dbReadWorker.run(op, args))))
    .catch(error => { if (!shuttingDown) logger.warn('[daily-changes] could not be prepared:', error.message); })
    .finally(() => { setTimeout(prepareChanges, 30 * 60 * 1000).unref(); });
  setTimeout(prepareChanges, 20 * 1000).unref();

  // Load the AI provider's SDK once the startup work is over, instead of inside
  // the first request or the morning notification that needs it (P3-190).
  setTimeout(() => {
    runtimeProfiler.measureAsync('ai.warmUp', () => aiProvider.warmUp())
      .catch(error => logger.warn('[ai] warm-up failed:', error.message));
  }, 60 * 1000).unref();
}).catch(error => {
  logger.error('[startup] Hub could not start:', error.stack || error.message);
  process.exit(1);
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  healthState.markNotReady();
  checkpointOwner.stop('shutting down');
  // The database threads hold handles to the file too; they have to be gone
  // before the clean stop is recorded below. close() gives up waiting after a
  // few seconds and terminates the thread, which closes the handle anyway.
  Promise.all([dbWorker.close(), dbReadWorker.close()])
    .catch(error => logger.warn('[shutdown] Could not stop the database threads cleanly:', error.message))
    .finally(() => finishShutdown(exitCode));
}

function finishShutdown(exitCode) {
  logger.info('[shutdown] Saving history...');
  try { routerManager?.stopAll();   } catch {}
  aiNotificationService.stop();
  // Stop before closeDb, so a pending tick cannot run against a closed handle.
  agentCorrelationRunner.stop();
  try { runtimeProfiler.measureSync('history.shutdownSnapshot', () => history.snapshotHistory()); } catch {}
  runtimeProfiler.stop();
  // Every module that opens its own connection to the database, closed
  // before the clean stop is recorded. Only three were closed here before;
  // markCleanShutdown() now also asks the OS what is still open, so a module
  // missing from this list withholds the marker rather than being ignored.
  for (const [name, closeDb] of [
    ['history', () => { relayServiceWatch.stop(); asusLoginWatch.stop(); history.closeDb(); }],
    ['agentIdentities', () => agentIdentities.closeDb()],
    ['agentIngest', () => agentIngest.closeDb()],
    ['enrichment', () => enrichment.closeDb()],
    ['threatIntel', () => { threatFeedRefresh.stop(); threatIntel.closeDb(); }],
    ['kevCatalog', () => { vulnWatch.stop(); kevCatalog.closeDb(); exposureWatch.closeDb(); }],
    ['devices', () => devices.closeDb()],
    ['beacons', () => beacons.closeDb()],
    ['sessions', () => sessions.closeDb()],
    // The hour of successful uploads counted so far is written before the
    // audit store closes, so an orderly stop loses none of it (P3-175).
    ['authAudit', () => { ingestAuditSummary.stop(); authAudit.closeDb(); }],
    ['apiIdentities', () => apiIdentities.closeDb()],
    ['hubAccess', () => { signInWatch.stop(); hubAccess.closeDb(); }],
  ]) {
    try { closeDb(); } catch (error) {
      logger.warn(`[shutdown] Could not close the ${name} database connection:`, error.message);
    }
  }
  // Only an orderly stop earns the quick check at the next start. exitCode 1
  // is the uncaught-exception path, where state may be damaged; the watchdog
  // and the OOM killer never reach this function at all (db-startup-check.js).
  if (exitCode === 0) {
    try {
      const marked = history.markCleanShutdown();
      if (marked.written) logger.info(`[shutdown] Stopped cleanly (${marked.reason}); the next start can use the quick check`);
      else logger.warn(`[shutdown] Not recording a clean stop: ${marked.reason}. The next start will check in full`);
    } catch (error) {
      logger.warn('[shutdown] Could not record the clean stop; the next start will check in full:', error.message);
    }
  }
  try { dnsmasqLog.stop();         } catch {}
  try { inspectSyslog.stop();      } catch {}
  try { dhcpdSyslog.stop();        } catch {}
  process.exit(exitCode);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT',  () => shutdown(0));

// ─── Process-level error handlers ─────────────────────────────────────────────
// As a long-running monitoring tool, an unhandled promise rejection (mostly
// network-related) should not take the process down. uncaughtException may
// mean state is corrupted, so snapshot history before exiting.
process.on('unhandledRejection', (reason) => {
  logger.error('[process] Unhandled promise rejection:', reason?.stack || reason?.message || String(reason));
});

process.on('uncaughtException', (err) => {
  logger.error('[process] Uncaught exception — saving state and exiting:', err.stack || err.message);
  shutdown(1);
});
