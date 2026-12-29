// Routes: how much one day's traffic differs from another day's (P3-216)
//
// Both days are given as times, for the reason daily-changes.js gives. Admin
// only, as that list is.
'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');
const logger = require('../logger');
const { namesOf } = require('../device-names');
const { LOOKBACK_MS } = require('../daily-changes');

const HOUR_MS = 60 * 60 * 1000;
const MAX_APART_MS = 28 * 24 * HOUR_MS + HOUR_MS;
const timestamp = z.string().regex(/^\d{1,16}$/).transform(Number);
const querySchema = z.object({ from: timestamp, to: timestamp, against: timestamp }).strict()
  // 25 hours is a day on which clocks go back.
  .refine(({ from, to }) => to > from && to - from <= 25 * HOUR_MS, { message: 'the range must be one day' })
  .refine(({ from, against }) => against < from && from - against <= MAX_APART_MS,
    { message: 'the day to compare with must be 1 to 28 days earlier' });

/**
 * @param {{ requireAdmin, devices, agentIdentities, dbReadWorker }} ctx
 */
module.exports = function volumeChangesRoutes(ctx) {
  const { requireAdmin, devices, agentIdentities, dbReadWorker, clock = Date.now } = ctx;
  const router = Router();

  router.get('/volume-changes', requireAdmin, async (req, res) => {
    const parsed = parseRequest(querySchema, req.query, res);
    if (!parsed.ok) return;
    const { from, to, against } = parsed.data;
    if (from < clock() - LOOKBACK_MS + HOUR_MS || from > clock()) {
      return res.status(400).json({ error: 'the day must be within the last 14 days' });
    }
    try {
      const result = await dbReadWorker.run('volumeChanges.find', { from, to, against });
      const enrolled = new Map((agentIdentities?.listAgents?.() || [])
        .filter(agent => !agent.revokedAt).map(agent => [agent.agentId, agent.hostName || null]));
      const named = device => ({ ...device, ...namesOf(devices, device) });
      return res.json({
        ...result,
        devices: result.devices && {
          ...result.devices, grown: result.devices.grown.map(named), shrunk: result.devices.shrunk.map(named),
        },
        agents: result.agents.filter(agent => enrolled.has(agent.agentId))
          .map(agent => ({ ...agent, hostName: enrolled.get(agent.agentId) })),
        apps: result.apps.filter(app => enrolled.has(app.agentId))
          .map(app => ({ ...app, hostName: enrolled.get(app.agentId) })),
      });
    } catch (error) {
      logger.error('[volume-changes] read failed:', error.message);
      return res.status(500).json({ error: 'Reading the volume changes failed' });
    }
  });

  return router;
};
