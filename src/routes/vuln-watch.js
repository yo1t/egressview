// Routes: what the vulnerability-surge detections know (P3-201..P3-203)
//
// One read-only view for the settings screen: the KEV catalogue's state, each
// router's firmware and what the advisory table says about it, and when the
// quiet-device check last ran. Nothing here changes state.
'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');

const emptyQuerySchema = z.object({}).strict();

module.exports = function vulnWatchRoutes(ctx) {
  const { requireAdmin, vulnWatch } = ctx;
  const router = Router();

  router.get('/vuln-watch', requireAdmin, (req, res) => {
    const parsed = parseRequest(emptyQuerySchema, req.query, res);
    if (!parsed.ok) return;
    res.json(vulnWatch.status());
  });

  return router;
};
