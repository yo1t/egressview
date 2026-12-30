'use strict';

const express = require('express');
const compression = require('compression');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const authRoutes = require('./routes/auth');
const apiIdentityRoutes = require('./routes/api-identities');
const agentRoutes = require('./routes/agents');
const { AGENT_INGEST_MAX_BODY_BYTES } = require('./agent-ingest-schema');
const { createResponseContractMiddleware } = require('./response-contract-middleware');
const notesRoutes = require('./routes/notes');
const connectionsRoutes = require('./routes/connections');
const devicesRoutes = require('./routes/devices');
const backupRoutes = require('./routes/backup');
const configRoutes = require('./routes/config');
const slackRoutes = require('./routes/slack');
const notificationLogRoutes = require('./routes/notification-log');
const detectionNotificationRoutes = require('./routes/detection-notifications');
const vulnWatchRoutes = require('./routes/vuln-watch');
const dailyChangesRoutes = require('./routes/daily-changes');
const volumeChangesRoutes = require('./routes/volume-changes');
const notificationMuteRoutes = require('./routes/notification-mutes');
const recentAppTrafficRoutes = require('./routes/recent-app-traffic');
const appDestinationsRoutes = require('./routes/app-destinations');
const hubAccessRoutes = require('./routes/hub-access');
const beaconsRoutes = require('./routes/beacons');
const routerRoutes = require('./routes/routers');
const manualThreatRoutes = require('./routes/manual-threat');
const aiRoutes = require('./routes/ai');
const aiNotificationRoutes = require('./routes/ai-notifications');
const { createSlowRequestLogger } = require('./slow-request-log');
const { createRequestContextMiddleware } = require('./request-context');
const { createTrustProxy } = require('./proxy-trust');
const { createGlobalRateLimit } = require('./global-rate-limit');
const { createDemoReadOnly } = require('./demo-read-only');
const i18nCatalog = require('./data/i18n.json');

function serializeI18nModule(catalog) {
  const json = JSON.stringify(catalog)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `export default ${json};\n`;
}

function createIndexHtmlBase(indexHtml, subpath, assetVersion, htmlEscape) {
  return indexHtml
    .replace(/__BASE__/g, htmlEscape(subpath))
    .replace(/__ASSET_VERSION__/g, htmlEscape(assetVersion));
}

function resolveIndexBasePath(requestPath, subpath, forwardedPrefix) {
  if (!subpath) return '';
  if (requestPath.startsWith(`${subpath}/`)) return subpath;
  return forwardedPrefix === subpath ? subpath : '';
}

function injectIndexBootstrap(indexHtmlBase, subpath, demoMode, nonce, htmlEscape) {
  const baseScript = `<script nonce="${nonce}">window.BASE_URL = '${htmlEscape(subpath)}'; window._DEMO_MODE = ${demoMode};</script>`;
  return indexHtmlBase.replace('</head>', baseScript + '\n</head>');
}

function buildCspHeader(cspNonce, tlsEnabled) {
  const parts = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${cspNonce}'`,
    "style-src 'self'",
    "style-src-elem 'self'",
    "img-src 'self' data:",
    "connect-src 'self' wss:",
    "object-src 'none'",
    "base-uri 'self'",
  ];
  return { value: parts.join('; ') + ';', hsts: tlsEnabled ? 'max-age=31536000; includeSubDomains' : null };
}

function setSecurityHeaders(req, res, tlsEnabled) {
  res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  const csp = buildCspHeader(res.locals.cspNonce, tlsEnabled || req.secure);
  if (csp.hsts) res.setHeader('Strict-Transport-Security', csp.hsts);
  res.setHeader('Content-Security-Policy', csp.value);
}

function registerHealthRoutes(app, healthState) {
  app.get('/healthz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(healthState.liveness());
  });
  app.get('/readyz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ready = healthState.isReady();
    res.status(ready ? 200 : 503).json(healthState.readiness());
  });
}

const agentJsonParser = express.json({ limit: AGENT_INGEST_MAX_BODY_BYTES, inflate: false });

function agentJsonBoundary(req, res, next) {
  return agentJsonParser(req, res, (error) => {
    if (!error) return next();
    if (error.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Agent body exceeds 512 KiB' });
    }
    if (error.type === 'encoding.unsupported') {
      return res.status(415).json({ error: 'Compressed Agent ingest bodies are not supported' });
    }
    if (error.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(error);
  });
}

function configureHttpApp(app, {
  subpath,
  assetVersion,
  demoMode,
  demoReadOnly,
  appRoot,
  htmlEscape,
  tlsEnabled,
  routeCtx,
  requireAdmin,
  enforceApiPermissions,
  beacons,
  appState,
  saveConfig,
  beaconScanRunner,
  logger,
  healthState,
}) {
  app.set('trust proxy', createTrustProxy());
  app.use(createRequestContextMiddleware({ logger }));
  app.use(createSlowRequestLogger());
  // Before the rate limit, so that the requests it refuses are counted too.
  if (routeCtx.hubAccess) app.use(routeCtx.hubAccess.middleware);
  app.use(createGlobalRateLimit());

  app.use((req, res, next) => {
    setSecurityHeaders(req, res, tlsEnabled);
    next();
  });

  registerHealthRoutes(app, healthState);

  app.use(compression());
  const apiJson = express.json({ limit: '64kb' });
  app.use('/api', (req, res, next) => {
    // Ingest bodies are read after authentication, below. A batch is 512 KiB,
    // and reading that much from a caller who turns out to have no credential
    // is the expensive half of a flood.
    // The outbound candidates list goes the same way: up to 150 entries
    // (agent-outbound-candidates.js) need more than 64 KB. So do 100 changes
    // to notification mutes with the longest names (agent-notification-mutes.js).
    if (req.path === '/agent/ingest' || req.path === '/agent/outbound-candidates'
      || req.path === '/agent/notification-mutes') return next();
    return req.body === undefined ? apiJson(req, res, next) : next();
  });
  // Watches responses against their contracts. Off unless
  // EGRESSVIEW_RESPONSE_CONTRACTS says otherwise, and even then it only
  // counts: production enforcement is decided route by route, after this has
  // run long enough to say what it would have refused. (P2-95 step 4)
  const responseContracts = createResponseContractMiddleware();
  if (responseContracts.mode !== 'off') {
    app.use('/api', responseContracts);
    // Every fifteen minutes, into the journal the operator already reads.
    // A counter nobody looks at answers nothing.
    const summary = setInterval(() => {
      const snapshot = responseContracts.snapshot();
      logger.info(
        `[response-contract] mode=${snapshot.mode} matched=${snapshot.matched} `
        + `violations=${snapshot.violations} unmatched=${snapshot.unmatched} `
        + `neverEnforced=${snapshot.neverEnforced} checkedMs=${snapshot.checkedMilliseconds}`
      );
      // Which routes, not just how many. The first run on the Hub reported
      // 137 unmatched and named none of them, which says a number and asks
      // the reader to go and find the work themselves.
      const busiest = Object.entries(snapshot.unmatchedRoutes)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 8);
      if (busiest.length) {
        logger.info(
          `[response-contract] undeclared: ${busiest.map(([route, count]) => `${route} x${count}`).join(', ')}`
        );
      }
      // The same reasoning applies to violations, and applied to them first:
      // an undeclared route is work not yet done, but a violation is a
      // response that does not match what the API promises. Production ran
      // with violations=6 for hours naming none of them, which is the state
      // the comment above exists to prevent.
      const violating = Object.entries(snapshot.violatingRoutes)
        .sort(([, a], [, b]) => b - a)
        .slice(0, 8);
      if (violating.length) {
        logger.warn(
          `[response-contract] violating: ${violating.map(([route, count]) => `${route} x${count}`).join(', ')}`
        );
      }
    }, 15 * 60 * 1000);
    summary.unref();
  }

  // The summary cache, on the same fifteen-minute beat and into the same
  // journal. It answered nothing at all until 2026-09-07 -- the browser sends
  // `from = Date.now() - N`, so every poll of a rolling range minted a new key
  // -- and nothing said so, because the query was correct, the response was
  // correct, and only the cost was wrong. A hit rate is what that looks like
  // from outside (P3-67).
  const cacheSummary = setInterval(() => {
    const snapshot = connectionsRoutes.summaryCacheSnapshot();
    if (snapshot.hitRate === null) return;
    logger.info(
      `[summary-cache] hits=${snapshot.hits} misses=${snapshot.misses} `
      + `hitRate=${(snapshot.hitRate * 100).toFixed(0)}%`
    );
    // A hit rate says the cache is not working. It does not say which of the
    // two reasons it is, and the difference decides the fix: an expired entry
    // wants a longer TTL, a key that never repeats wants a steadier key.
    // Guessing between them cost a wrong fix and a production deploy (P3-139).
    if (snapshot.misses) {
      const ranges = Object.entries(snapshot.ranges)
        .sort(([, a], [, b]) => b - a)
        .map(([label, count]) => `${label} x${count}`)
        .join(', ');
      logger.info(
        `[summary-cache] missed because: expired=${snapshot.expired} `
        + `keyNeverSeen=${snapshot.movingKey}; asked for: ${ranges}; `
        + `slowest=${snapshot.slowestMs}ms (${snapshot.slowestRange}) `
        + `ttlGranted=${snapshot.ttlGrantedMs}ms`
      );
    }
  }, 15 * 60 * 1000);
  cacheSummary.unref();
  app.use('/api', enforceApiPermissions);
  app.use('/api/agent/ingest', agentJsonBoundary);
  app.use(['/api/agent/outbound-candidates', '/api/agent/notification-mutes'], (req, res, next) => (
    req.path === '/' ? agentJsonBoundary(req, res, next) : next()));
  if (demoReadOnly) app.use('/api', createDemoReadOnly());

  const indexRoutes = ['/', '/index.html'];
  if (subpath) indexRoutes.push(`${subpath}/`, `${subpath}/index.html`);

  const indexHtml = fs.readFileSync(path.join(appRoot, 'public', 'index.html'), 'utf8');
  const indexHtmlBases = new Map([
    ['', createIndexHtmlBase(indexHtml, '', assetVersion, htmlEscape)],
  ]);
  if (subpath) {
    indexHtmlBases.set(subpath, createIndexHtmlBase(indexHtml, subpath, assetVersion, htmlEscape));
  }
  const i18nModule = serializeI18nModule(i18nCatalog);

  app.get(indexRoutes, (req, res) => {
    const basePath = resolveIndexBasePath(req.path, subpath, req.get('x-forwarded-prefix'));
    res.type('html').send(injectIndexBootstrap(
      indexHtmlBases.get(basePath),
      basePath,
      demoMode,
      res.locals.cspNonce,
      htmlEscape
    ));
  });

  const i18nModuleRoutes = ['/js/i18n-data.js'];
  if (subpath) i18nModuleRoutes.push(`${subpath}/js/i18n-data.js`);
  app.get(i18nModuleRoutes, (req, res) => {
    const etag = `"${assetVersion}-i18n-data.js"`;
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.type('application/javascript').send(i18nModule);
  });

  const jsModuleRoutes = ['/js/:file'];
  if (subpath) jsModuleRoutes.push(`${subpath}/js/:file`);
  app.get(jsModuleRoutes, (req, res, next) => {
    const file = req.params.file || '';
    if (!/^[A-Za-z0-9._-]+\.js$/.test(file)) return next();
    const jsDir = path.join(appRoot, 'public', 'js');
    const filePath = path.join(jsDir, file);
    if (path.resolve(filePath) !== path.join(jsDir, path.basename(file))) return next();
    fs.readFile(filePath, 'utf8', (err, js) => {
      if (err) return next();
      const replaced = js.replace(/__ASSET_VERSION__/g, htmlEscape(assetVersion));
      const etag = `"${assetVersion}-${file}"`;
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) return res.status(304).end();
      res.type('application/javascript').send(replaced);
    });
  });

  const staticOptions = {
    setHeaders(res, filePath) {
      if (filePath.endsWith('.js')) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    },
  };
  if (subpath) app.use(subpath, express.static(path.join(appRoot, 'public'), staticOptions));
  app.use(express.static(path.join(appRoot, 'public'), staticOptions));

  app.use('/api', authRoutes(routeCtx));
  if (routeCtx.apiIdentities) app.use('/api', apiIdentityRoutes(routeCtx));
  if (routeCtx.agentIdentities) app.use('/api', agentRoutes(routeCtx));
  if (routeCtx.routerManager) app.use('/api', routerRoutes(routeCtx));
  app.use('/api', notesRoutes(routeCtx));
  app.use('/api', connectionsRoutes(routeCtx));
  app.use('/api', devicesRoutes(routeCtx));
  app.use('/api', backupRoutes(routeCtx));
  app.use('/api', configRoutes(routeCtx));
  app.use('/api', slackRoutes(routeCtx));
  app.use('/api', notificationLogRoutes(routeCtx));
  app.use('/api', detectionNotificationRoutes(routeCtx));
  if (routeCtx.notificationMutes) app.use('/api', notificationMuteRoutes(routeCtx));
  if (routeCtx.vulnWatch) app.use('/api', vulnWatchRoutes(routeCtx));
  if (routeCtx.dbReadWorker) app.use('/api', dailyChangesRoutes(routeCtx));
  if (routeCtx.dbReadWorker) app.use('/api', volumeChangesRoutes(routeCtx));
  if (routeCtx.dbReadWorker) app.use('/api', recentAppTrafficRoutes(routeCtx));
  if (routeCtx.dbReadWorker) app.use('/api', appDestinationsRoutes(routeCtx));
  if (routeCtx.hubAccess) app.use('/api', hubAccessRoutes(routeCtx));
  app.use('/api', beaconsRoutes({
    requireAdmin,
    beacons,
    appState,
    saveConfig,
    onConfigChange: () => {
      beaconScanRunner.scheduleBeaconScan();
      beaconScanRunner.runBeaconScan();
    },
  }));
  if (routeCtx.manualThreat) app.use('/api', manualThreatRoutes(routeCtx));
  if (routeCtx.aiProvider) app.use('/api', aiRoutes(routeCtx));
  if (routeCtx.aiNotificationService) app.use('/api', aiNotificationRoutes(routeCtx));

  app.use((err, req, res, next) => {
    logger.error('[express] unhandled error:', err.message);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'Internal server error' });
  });
}

module.exports = {
  agentJsonBoundary,
  buildCspHeader,
  configureHttpApp,
  createIndexHtmlBase,
  injectIndexBootstrap,
  registerHealthRoutes,
  resolveIndexBasePath,
  setSecurityHeaders,
  serializeI18nModule,
};
