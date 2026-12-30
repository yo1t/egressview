// Routes: who tried this Hub without being signed in (src/hub-access.js)
//
// Needs the audit permission: the answer holds visitors' IP addresses.
'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { parseRequest } = require('../http-validation');
const logger = require('../logger');
const { networkName } = require('../special-use-address');

const timestamp = z.string().regex(/^\d{1,16}$/).transform(Number);
const MAX_CVES = 3;
const MAX_PRODUCTS = 10;
const query = z.object({ from: timestamp, to: timestamp }).strict()
  .refine(({ from, to }) => from < to, { message: 'from must be before to' });

/**
 * @param {{ requireAdmin, hubAccess, enrichment, threatIntel, kevCatalog }} ctx
 */
module.exports = function hubAccessRoutes({ requireAdmin, hubAccess, enrichment, threatIntel, kevCatalog }) {
  const router = Router();
  let looking = null;

  // Looked up when someone opens the list, not when a visitor comes: a scan
  // from many addresses must not make this Hub send as many questions.
  function lookUp(addresses) {
    if (looking || !addresses.length) return;
    looking = Promise.allSettled([
      enrichment.lookupGeoBatch(addresses),
      enrichment.lookupRdapBatch(addresses),
      ...addresses.map(address => enrichment.reverseDns(address)),
    ]).finally(() => { looking = null; });
  }

  router.get('/hub-access', requireAdmin, (req, res) => {
    const parsed = parseRequest(query, req.query, res);
    if (!parsed.ok) return;
    let found;
    try {
      found = hubAccess.list(parsed.data);
    } catch (error) {
      logger.error('[hub-access] read failed:', error.message);
      res.status(500).json({ error: 'Reading the visitors failed' });
      return;
    }
    const now = Date.now();
    const [geo, rdap, dns] = [enrichment.getGeoCache(), enrichment.getRdapCache(), enrichment.getDnsCache()];
    const fresh = (cache, address) => { const entry = cache.get(address); return entry && now < entry.expires ? entry : null; };
    const missing = [];
    const exploited = kevCatalog?.knownAmong(found.visitors.flatMap(visitor => visitor.vulnerabilities.flatMap(entry => entry.cves))) || new Set();
    // Attacks before looks at the front page, known exploitation first in both.
    const weight = entry => (entry.entrance ? 0 : 2) + (entry.kev ? 1 : 0);
    const named = vulnerabilities => vulnerabilities.map(({ product, cves, entrance, count }) => ({
      product, entrance, count, kev: cves.some(cve => exploited.has(cve)), cveCount: cves.length,
      cves: [...cves].sort((a, b) => exploited.has(b) - exploited.has(a)).slice(0, MAX_CVES),
    })).sort((a, b) => weight(b) - weight(a) || b.count - a.count).slice(0, MAX_PRODUCTS);
    const visitors = found.visitors.map(recorded => {
      const visitor = { ...recorded, vulnerabilities: named(recorded.vulnerabilities) };
      const { address } = visitor;
      const network = networkName(address);
      if (network) return { ...visitor, network, country: null, city: null, org: null, host: null, threat: null };
      const [place, owner, name] = [fresh(geo, address), fresh(rdap, address), fresh(dns, address)];
      if (!place || !owner || !name) missing.push(address);
      const threat = threatIntel?.matchThreatIntel?.(address, address);
      return {
        ...visitor, network: null,
        country: place?.countryCode || owner?.country || null, city: place?.city || null,
        org: owner?.org || null, host: name?.host && name.host !== address ? name.host : null,
        threat: threat ? { source: threat.source, tag: threat.tag || null } : null,
      };
    });
    lookUp(missing);
    res.json({ ...found, visitors, lookingUp: looking !== null });
  });

  return router;
};
