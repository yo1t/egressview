// Routes: Slack messages asked not to come for a while (P3-216 C2-H)
//
// A mute is made from a row of the detection log, never from what the page
// sends about it: the row says which device, destination and program it was.
'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');
const logger = require('../logger');
const { DAY_CHOICES, NOTE_MAX, subjectOfRow } = require('../notification-mutes');

const emptyQuerySchema = z.object({}).strict();
const candidateQuerySchema = z.object({ notificationId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
const muteIdSchema = z.object({ id: z.uuid() }).strict();
const createSchema = z.object({
  notificationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  days: z.union(DAY_CHOICES.map(days => z.literal(days))),
  note: z.string().trim().max(NOTE_MAX).optional(),
}).strict();

/**
 * @param {{ requireAdmin, history, notificationMutes }} ctx
 */
module.exports = function notificationMuteRoutes(ctx) {
  const { requireAdmin, history, notificationMutes } = ctx;
  const router = Router();

  function subjectOfNotification(id, res) {
    const row = history.getNotification(id);
    const subject = row && subjectOfRow(row, { program: row.program });
    if (!row) res.status(404).json({ error: 'notification not found' });
    else if (!subject) res.status(422).json({ error: 'this kind of notification cannot be muted' });
    return subject || null;
  }

  router.get('/notification-mutes', requireAdmin, (req, res) => {
    if (!parseRequest(emptyQuerySchema, req.query, res).ok) return;
    res.json({ ...notificationMutes.list(), dayChoices: DAY_CHOICES });
  });

  // What muting a row would cover, shown before the person decides.
  router.get('/notification-mutes/candidate', requireAdmin, (req, res) => {
    const parsed = parseRequest(candidateQuerySchema, req.query, res);
    if (!parsed.ok) return;
    const subject = subjectOfNotification(parsed.data.notificationId, res);
    if (subject) res.json({ subject, mutedUntil: notificationMutes.mutedUntil(subject) });
  });

  router.post('/notification-mutes', requireAdmin, (req, res) => {
    const parsed = parseRequest(createSchema, req.body, res);
    if (!parsed.ok) return;
    const subject = subjectOfNotification(parsed.data.notificationId, res);
    if (!subject) return;
    try {
      const result = notificationMutes.add(subject, { days: parsed.data.days, note: parsed.data.note });
      if (result.error) return res.status(409).json({ error: 'too many active mutes' });
      logger.info(`[notification-mutes] ${subject.kind} muted for ${parsed.data.days} day(s)`);
    } catch (error) {
      logger.error('[notification-mutes] Save failed:', error.message);
      return res.status(500).json({ error: 'The mute was not saved. Check server logs.' });
    }
    res.json({ success: true, ...notificationMutes.list() });
  });

  router.delete('/notification-mutes/:id', requireAdmin, (req, res) => {
    const parsed = parseRequest(muteIdSchema, req.params, res);
    if (!parsed.ok) return;
    try {
      if (!notificationMutes.remove(parsed.data.id)) return res.status(404).json({ error: 'mute not found' });
    } catch (error) {
      logger.error('[notification-mutes] Save failed:', error.message);
      return res.status(500).json({ error: 'The change was not saved. Check server logs.' });
    }
    res.json({ success: true, ...notificationMutes.list() });
  });

  return router;
};
