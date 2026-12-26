// Routes: the apps that carried most traffic in the last half hour (P3-216)
//
// Admin only, like GET /api/agents/app-bytes: it names the apps on Agents'
// computers.
'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');
const logger = require('../logger');

// The window is always the last half hour; nothing can be asked for.
const querySchema = z.object({}).strict();

/**
 * @param {{ requireAdmin, agentIdentities, dbReadWorker }} ctx
 */
module.exports = function recentAppTrafficRoutes(ctx) {
  const { requireAdmin, agentIdentities, dbReadWorker, clock = Date.now } = ctx;
  const router = Router();

  router.get('/agents/recent-traffic', requireAdmin, async (req, res) => {
    if (!parseRequest(querySchema, req.query, res).ok) return;
    try {
      const hosts = new Map((agentIdentities?.listAgents?.() || [])
        .filter(agent => !agent.revokedAt).map(agent => [agent.agentId, agent.hostName || null]));
      const result = await dbReadWorker.run('recentAppTraffic.find', { agentIds: [...hosts.keys()], now: clock() });
      return res.json({ ...result, apps: result.apps.map(app => ({ ...app, hostName: hosts.get(app.agentId) ?? null })) });
    } catch (error) {
      logger.error('[agents] Reading recent app traffic failed:', error.message);
      return res.status(500).json({ error: 'Reading recent app traffic failed' });
    }
  });

  return router;
};
