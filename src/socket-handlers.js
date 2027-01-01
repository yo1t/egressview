'use strict';

const { parseCookies, SESSION_COOKIE } = require('./auth-cookies');
const { PERMISSIONS } = require('./permissions');

function buildClientConfig({
  appState,
  asus,
  yamaha,
  cisco,
  notes,
  defaultRouterIp,
  routers = [],
  assetVersion = '',
}) {
  return {
    // The page compares this with the version it was loaded with, and offers
    // a reload when the Hub has been updated underneath it.
    assetVersion,
    routerIp:        asus.getRouterIp() || defaultRouterIp,
    asusUser:        asus.getUser(),
    asusPassSet:     asus.hasPass(),
    authenticated:   asus.isAuthenticated(),
    asusEnabled:     asus.isEnabled(),
    yamahaEnabled:   yamaha.isEnabled(),
    yamahaIp:        yamaha.getIp(),
    yamahaUser:      yamaha.getUser(),
    yamahaNat:       yamaha.getNat(),
    yamahaPassSet:   yamaha.hasPass(),
    yamahaReady:     yamaha.isReady(),
    ciscoEnabled:    cisco.isEnabled(),
    ciscoIp:         cisco.getIp(),
    ciscoUser:       cisco.getUser(),
    ciscoPassSet:    cisco.hasPass(),
    ciscoReady:      cisco.isReady(),
    homeCountry:     appState.homeCountry,
    language:        appState.uiLanguage,
    autoInvestigate: appState.autoInvestigate,
    retentionDays:   appState.retentionDays,
    timelineSource:  appState.timelineSource,
    notes:           notes.getAll(),
    dnsmasqEnabled:  appState.dnsmasqEnabled,
    dnsmasqLogFile:  appState.dnsmasqLogFile,
    inspectEnabled:  appState.inspectEnabled,
    inspectLogFile:  appState.inspectLogFile,
    dhcpdEnabled:    appState.dhcpdEnabled,
    dhcpdLogFile:    appState.dhcpdLogFile,
    routers,
  };
}

function registerSocketHandlers({
  io,
  appState,
  authorizeCredential,
  asus,
  yamaha,
  cisco,
  notes,
  history,
  threatIntel,
  defaultRouterIp,
  assetVersion = '',
  logger = console,
  now = () => Date.now(),
  getRouters = () => [],
  authAudit = null,
}) {
  io.use((socket, next) => {
    const cookies = parseCookies(socket.handshake.headers?.cookie);
    const handshakeToken = String(socket.handshake.auth?.token || '');
    const provided = handshakeToken || String(cookies[SESSION_COOKIE] || '');
    const audit = (outcome, reason, decision = null) => authAudit?.append({
      eventType: 'realtime_authentication',
      outcome,
      authMethod: decision?.authMethod,
      actor: decision?.actor,
      principal: decision?.principal,
      clientIp: socket.handshake.address || socket.conn?.remoteAddress,
      path: '/socket.io',
      metadata: reason ? { reason } : undefined,
    });
    if (!appState.adminToken) {
      audit('failure', 'authentication_not_initialized');
      return next(new Error('認証未初期化'));
    }
    const decision = authorizeCredential(provided, [PERMISSIONS.NETWORK_READ], {
      // A cookie is only a browser session. API identities and the break-glass
      // admin token must never become browser credentials through a forged
      // Cookie header.
      browserSessionOnly: !handshakeToken,
    });
    if (!decision?.auth) {
      audit('failure', 'invalid_credential');
      return next(new Error('Unauthorized'));
    }
    if (!decision.allowed) {
      audit('failure', 'permission_denied', decision);
      return next(new Error('Forbidden'));
    }
    socket.data = socket.data || {};
    socket.data.auth = decision.auth;
    socket.data.permissions = decision.permissions;
    audit('success', null, decision);
    next();
  });

  io.on('connection', socket => {
    logger.debug('[ws] Client connected:', socket.id);
    socket.emit('config', buildClientConfig({
      appState,
      asus,
      yamaha,
      cisco,
      notes,
      defaultRouterIp,
      routers: getRouters(),
      assetVersion,
    }));

    if (asus.isEnabled() && !asus.isAuthenticated()) {
      socket.emit('auth-required', { message: 'セッションが切れています', retrying: asus.getConnection?.().gaveUp === false });
    }

    const connectionHistory = history.getConnectionHistory();
    if ((getRouters().some(router => router.enabled) || yamaha.isEnabled() || cisco.isEnabled()) && connectionHistory.size) {
      const serverTime = now();
      const cutoff = serverTime - 3_600_000;
      let recentConnections = typeof history.queryByTimeRange === 'function'
        ? history.queryByTimeRange(cutoff, serverTime)
        : [...connectionHistory.values()].filter(c => c.lastSeen >= cutoff);
      if (threatIntel?.matchThreatIntel) {
        recentConnections = recentConnections.map(entry => ({
          ...entry,
          threat: threatIntel.matchThreatIntel(entry.dst, entry.dstHost || entry.dst) || null,
        }));
      }
      socket.emit('connections-update', {
        connections: recentConnections,
        serverTime,
        partial: true,
        initialLoad: true,
      });
    }
  });
}

module.exports = {
  buildClientConfig,
  registerSocketHandlers,
};
