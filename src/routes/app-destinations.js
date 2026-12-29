// Routes: where one application's traffic went, or one device's (P3-216 A2)
//
// Admin only, like the other lists that name the apps on Agents' computers.
// The threat lists live on this thread, so the rows read elsewhere are judged
// and grouped here.
'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');
const logger = require('../logger');
const { namesOf } = require('../device-names');
const { networkName } = require('../special-use-address');
const { memoThreatIntel, forEachInSlices } = require('../threat-verdicts');
const {
  MIN_RANGE_MS, MAX_RANGE_MS, findAppDestinations, summarizeAppDestinations, summarizeDeviceDestinations,
} = require('../app-destinations');

const timestamp = z.string().regex(/^\d{1,16}$/).transform(Number);
const period = { from: timestamp, to: timestamp };
const oneToSevenDays = [({ from, to }) => to - from >= MIN_RANGE_MS && to - from <= MAX_RANGE_MS,
  { message: 'the range must be between a minute and seven days' }];
const appQuery = z.object({
  agentId: z.string().uuid(), app: z.string().min(1).max(1024), ...period,
}).strict().refine(...oneToSevenDays);
const deviceQuery = z.object({
  mac: z.string().regex(/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i).transform(value => value.toLowerCase()), ...period,
}).strict().refine(...oneToSevenDays);

/**
 * @param {{ requireAdmin, devices, agentIdentities, threatIntel, dbReadWorker }} ctx
 */
module.exports = function appDestinationsRoutes(ctx) {
  const { requireAdmin, devices, agentIdentities, threatIntel, dbReadWorker, clock = Date.now } = ctx;
  const router = Router();

  // The rows are matched a slice at a time first; the summary then finds every
  // verdict already made.
  async function matcherFor(rows) {
    const memo = memoThreatIntel(threatIntel);
    const match = (address, host) => memo?.matchThreatIntel?.(address, host || address) || null;
    await forEachInSlices(rows, row => { if (!networkName(row.address)) match(row.address, row.host); });
    return (address, host) => (networkName(address) ? null : match(address, host));
  }

  router.get('/agents/app-destinations', requireAdmin, async (req, res) => {
    const parsed = parseRequest(appQuery, req.query, res);
    if (!parsed.ok) return;
    const { agentId, app, from, to } = parsed.data;
    const agent = (agentIdentities?.listAgents?.() || []).find(entry => entry.agentId === agentId && !entry.revokedAt);
    if (!agent) return res.status(404).json({ error: 'Agent not found' });
    try {
      const found = await findAppDestinations((op, args) => dbReadWorker.run(op, args), {
        agentId, app, from, to, lastSeenAt: agent.lastSeenAt ?? null,
      });
      const result = summarizeAppDestinations(found, await matcherFor(found.rows));
      return res.json({
        agentId, app, hostName: agent.hostName || null, ...result,
        entries: result.entries.map(entry => ({
          ...entry, network: entry.kind === 'private' ? networkName(entry.address) : null,
          deviceName: entry.kind === 'private' ? nameAt(entry.address) : null,
        })),
      });
    } catch (error) {
      logger.error('[app-destinations] read failed:', error.message);
      return res.status(500).json({ error: 'Reading the destinations failed' });
    }
  });

  function nameAt(ip) {
    const device = devices?.getByIp?.(ip);
    return device ? namesOf(devices, { mac: device.mac, ip, name: null }).name : null;
  }

  router.get('/device-destinations', requireAdmin, async (req, res) => {
    const parsed = parseRequest(deviceQuery, req.query, res);
    if (!parsed.ok) return;
    const { mac, from, to } = parsed.data;
    try {
      const found = await dbReadWorker.run('deviceDestinations.find', { mac, from, to, now: clock() });
      if (!found) return res.json({ mac, recorded: null });
      const result = summarizeDeviceDestinations(found, await matcherFor(found.connections));
      return res.json({ mac, recorded: { ...result, ...namesOf(devices, { mac, ip: found.ip, name: found.name }) } });
    } catch (error) {
      logger.error('[device-destinations] read failed:', error.message);
      return res.status(500).json({ error: 'Reading the destinations failed' });
    }
  });

  return router;
};
