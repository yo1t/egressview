// Routes: Slack messages asked not to come for a while (P3-216 C2-H)
//
// A mute is made from a row of the detection log, never from what the page
// sends about it: the row says which device, destination and program it was.
'use strict';

const { isIP } = require('node:net');
const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');
const logger = require('../logger');
const { DAY_CHOICES, NOTE_MAX, subjectOfRow } = require('../notification-mutes');
const { withoutEndDots } = require('../agent-notification-mutes');

const emptyQuerySchema = z.object({}).strict();
const candidateQuerySchema = z.object({ notificationId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
const muteIdSchema = z.object({ id: z.uuid() }).strict();
const createSchema = z.object({
  notificationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  days: z.union(DAY_CHOICES.map(days => z.literal(days))),
  note: z.string().trim().max(NOTE_MAX).optional(),
}).strict();

/**
 * @param {{ requireAdmin, history, notificationMutes, agentNotificationMutes }} ctx
 */
module.exports = function notificationMuteRoutes(ctx) {
  const { requireAdmin, history, notificationMutes, agentNotificationMutes = null } = ctx;
  const router = Router();

  function targetOfNotification(id, res) {
    const row = history.getNotification(id);
    const subject = row && subjectOfRow(row, { program: row.program });
    if (!row) res.status(404).json({ error: 'notification not found' });
    else if (!subject) res.status(422).json({ error: 'this kind of notification cannot be muted' });
    return subject ? { row, subject, agent: agentNotificationMutes?.counterpart(subject, row) || null } : null;
  }

  /**
   * What happens to the notices of the computer a mute is about, when that
   * computer shares its mutes; null when it does not, or has no Agent.
   */
  function computerOf(subject, agent) {
    if (!agentNotificationMutes) return null;
    const agentId = agent && agentNotificationMutes.isSharing(agent.agentId)
      ? agent.agentId : agentNotificationMutes.sharingAgentOf(subject);
    if (!agentId) return null;
    return { name: agentNotificationMutes.nameOf(agentId), stops: agent?.agentId === agentId };
  }

  /**
   * The name the computer's own records give the destination, when this Hub
   * knows it by another one or only by its address. Shown beside it, so that
   * the same mute can be recognized on both screens; it changes nothing about
   * what is muted.
   */
  function nameSeenThere(subject, agent) {
    const name = agent?.subject.kind === 'threat' ? withoutEndDots(agent.subject.destination.trim()) : '';
    return name && !isIP(name) && name.toLowerCase() !== subject.destination?.toLowerCase() ? name : null;
  }

  /** A mute made on an Agent's computer, in the shape of those made here. */
  function madeThere(entry) {
    const name = agentNotificationMutes.nameOf(entry.agentId);
    const shape = { mac: null, address: null, label: null, program: null, destination: null, destinationLabel: null, agentId: entry.agentId, ports: [], scan: null };
    return {
      id: entry.entryId,
      subject: entry.subject.kind === 'threat'
        ? { ...shape, kind: 'threat', label: name, program: entry.subject.application, destination: entry.subject.destination }
        : { ...shape, kind: 'decoy_port', address: entry.subject.device, destinationLabel: name, ports: entry.subject.ports },
      note: '', mutedAt: entry.changedAt, expiresAt: entry.expiresAt, removedAt: null,
      held: entry.held, lastHeldAt: null, active: true, endedAt: null,
      madeOn: 'agent', computer: { name, stops: true }, destinationSeenAs: null,
    };
  }

  function listAll() {
    const { active, ended } = notificationMutes.list();
    const madeHere = ({ agent, changeId: _changeId, ...mute }) => ({
      ...mute, madeOn: 'hub', computer: mute.active ? computerOf(mute.subject, agent) : null,
      destinationSeenAs: nameSeenThere(mute.subject, agent),
    });
    return {
      active: [...active.map(madeHere), ...(agentNotificationMutes?.listMadeByAgents() || []).map(madeThere)]
        .sort((a, b) => a.expiresAt - b.expiresAt),
      ended: ended.map(madeHere),
    };
  }

  router.get('/notification-mutes', requireAdmin, (req, res) => {
    if (!parseRequest(emptyQuerySchema, req.query, res).ok) return;
    res.json({ ...listAll(), dayChoices: DAY_CHOICES });
  });

  // What muting a row would cover, shown before the person decides.
  router.get('/notification-mutes/candidate', requireAdmin, (req, res) => {
    const parsed = parseRequest(candidateQuerySchema, req.query, res);
    if (!parsed.ok) return;
    const target = targetOfNotification(parsed.data.notificationId, res);
    if (!target) return;
    const { row, subject, agent } = target;
    res.json({
      subject, mutedUntil: notificationMutes.mutedUntil(subject, row),
      computer: computerOf(subject, agent), destinationSeenAs: nameSeenThere(subject, agent),
    });
  });

  router.post('/notification-mutes', requireAdmin, (req, res) => {
    const parsed = parseRequest(createSchema, req.body, res);
    if (!parsed.ok) return;
    const target = targetOfNotification(parsed.data.notificationId, res);
    if (!target) return;
    const { subject, agent } = target;
    try {
      const result = notificationMutes.add(subject, { days: parsed.data.days, note: parsed.data.note, agent });
      if (result.error) return res.status(409).json({ error: 'too many active mutes' });
      if (result.mute.agent) agentNotificationMutes?.changedHere(result.mute.agent.agentId, result.mute.id);
      logger.info(`[notification-mutes] ${subject.kind} muted for ${parsed.data.days} day(s)`);
    } catch (error) {
      logger.error('[notification-mutes] Save failed:', error.message);
      return res.status(500).json({ error: 'The mute was not saved. Check server logs.' });
    }
    res.json({ success: true, ...listAll() });
  });

  router.delete('/notification-mutes/:id', requireAdmin, (req, res) => {
    const parsed = parseRequest(muteIdSchema, req.params, res);
    if (!parsed.ok) return;
    try {
      const agentId = notificationMutes.linked().find(mute => mute.id === parsed.data.id)?.agent.agentId;
      if (notificationMutes.remove(parsed.data.id)) {
        if (agentId) agentNotificationMutes?.changedHere(agentId);
      } else if (!agentNotificationMutes?.remove(parsed.data.id)) {
        return res.status(404).json({ error: 'mute not found' });
      }
    } catch (error) {
      logger.error('[notification-mutes] Save failed:', error.message);
      return res.status(500).json({ error: 'The change was not saved. Check server logs.' });
    }
    res.json({ success: true, ...listAll() });
  });

  return router;
};
