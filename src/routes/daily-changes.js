// Routes: what each device did on one day that it had not done before (P3-216)
//
// The day is given as its two ends, because "a day" is the reader's: the Hub
// may run in another time zone. Admin only: it names the apps on Agents'
// computers, which GET /api/agents/app-bytes also keeps to administrators.
'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');
const logger = require('../logger');
const { namesOf } = require('../device-names');
const { LOOKBACK_MS, readDailyChanges } = require('../daily-changes');

const HOUR_MS = 60 * 60 * 1000;
const timestamp = z.string().regex(/^\d{1,16}$/).transform(Number);
const querySchema = z.object({ from: timestamp, to: timestamp }).strict()
  // 25 hours is a day on which clocks go back.
  .refine(({ from, to }) => to > from && to - from <= 25 * HOUR_MS, { message: 'the range must be one day' });

/**
 * @param {{ requireAdmin, devices, agentIdentities, dbReadWorker }} ctx
 */
module.exports = function dailyChangesRoutes(ctx) {
  const { requireAdmin, devices, agentIdentities, dbReadWorker, clock = Date.now } = ctx;
  const router = Router();
  const named = device => ({ ...device, name: device.name || (device.mac ? namesOf(devices, device).name : null) });

  router.get('/daily-changes', requireAdmin, async (req, res) => {
    const parsed = parseRequest(querySchema, req.query, res);
    if (!parsed.ok) return;
    const { from, to } = parsed.data;
    if (from < clock() - LOOKBACK_MS + HOUR_MS || from > clock()) {
      return res.status(400).json({ error: 'the day must be within the last 14 days' });
    }
    try {
      const result = await readDailyChanges((op, args) => dbReadWorker.run(op, args), { from, to });
      const enrolled = new Map((agentIdentities?.listAgents?.() || [])
        .filter(agent => !agent.revokedAt).map(agent => [agent.agentId, agent.hostName || null]));
      const { shared } = result;
      return res.json({
        ...result,
        shared: {
          ...shared,
          entries: shared.entries.map(entry => ({ ...entry, devices: entry.devices.map(named) })),
          joined: shared.joined.map(pair => pair.map(named)),
          agentsBehind: shared.agentsBehind.filter(agent => enrolled.has(agent.agentId))
            .map(agent => ({ ...agent, hostName: enrolled.get(agent.agentId) })),
        },
        devices: result.devices.map(device => ({ ...device, ...namesOf(devices, device) })),
        agents: result.agents.filter(agent => enrolled.has(agent.agentId))
          .map(agent => ({ ...agent, hostName: enrolled.get(agent.agentId) })),
      });
    } catch (error) {
      logger.error('[daily-changes] read failed:', error.message);
      return res.status(500).json({ error: 'Reading the daily changes failed' });
    }
  });

  return router;
};
