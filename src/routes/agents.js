'use strict';

const { Router } = require('express');
const runtimeProfiler = require('../runtime-profiler');

// Bumped only when the shape changes in a way an older agent cannot ignore.
const { AGENT_GEO_CACHE_SCHEMA_VERSION, buildGeoCacheResponse } = require('../agent-geo-cache');
const { CURSOR_PATTERN: GEO_CURSOR_PATTERN } = require('../geo-change-log');
// Where an agent continues from after taking the whole list. A header, so the
// list itself and its ETag stay as older agents know them.
const GEO_CURSOR_HEADER = 'X-EgressView-Geo-Cursor';
// How long a built location cache is served before it is built again.
const GEO_CACHE_TTL_MS = 5 * 60 * 1000;
const AGENT_THREAT_INTEL_SCHEMA_VERSION = 1;
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const net = require('node:net');
const { z } = require('zod');
const agentIngestStore = require('../agent-ingest-store');

// One histogram for the process. It costs nothing while idle and is the only
// way to tell "the Hub is busy" apart from "the Hub is stuck".
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();
eventLoopDelay.unref?.();
const {
  agentMetadataSchema,
  agentIngestEnvelopeSchema,
  screenAgentObservationWindow,
  AGENT_INGEST_SUPPORTED_SCHEMA_VERSIONS,
  AGENT_INGEST_MAX_OBSERVATIONS,
  AGENT_INGEST_OPTIONAL_OBSERVATION_FIELDS,
  AGENT_INGEST_MAX_BODY_BYTES,
} = require('../agent-ingest-schema');
const { parseRequest } = require('../http-validation');
const { HARDWARE_FIELDS } = require('../agent-hardware');
const {
  outboundCandidatesSchema, hubAnswerBodySchema, MAX_ENTRIES: OUTBOUND_CANDIDATES_MAX_ENTRIES,
} = require('../agent-outbound-candidates');
const { notificationMutesSchema, MAX_CHANGES: MUTE_MAX_CHANGES } = require('../agent-notification-mutes');
const { PROBE_NOTIFY_MIN_PORTS } = require('../agent-inbound-probes');

// The same window the Agent tab uses for worth-a-look candidates.
const INBOUND_PROBE_LIST_DAYS = 14;
const { isLoopbackAddress } = require('../deployment-profile');
const { isPrivateIpLiteral } = require('../offline-mode');
const { isBlockedOutboundIpLiteral } = require('../ssrf-guard');
const { describeAgentTransport, shouldRefusePlaintext } = require('../agent-transport-warning');
const logger = require('../logger');

const enrollmentRequestSchema = z.object({
  // Case-insensitive: the operator retypes this once and must not be punished
  // for using lower case.
  code: z.string().trim().length(6).regex(/^[0-9A-Za-z]{6}$/),
  agent: agentMetadataSchema,
}).strict();
const claimSchema = z.object({
  requestId: z.string().uuid(),
  claimSecret: z.string().regex(/^egvc_[0-9a-f]{64}$/),
}).strict();
const approveSchema = z.object({ replaceExisting: z.boolean().optional() }).strict();
const transportConsentSchema = z.object({ allowPlaintext: z.boolean() }).strict();
const requestIdSchema = z.object({ requestId: z.string().uuid() }).strict();
const agentIdSchema = z.object({ agentId: z.string().uuid() }).strict();
// Candidate ids arrive from the Agent as a SHA-256 of its own id (P3-194).
const candidateAnswerParamsSchema = z.object({
  agentId: z.string().uuid(),
  candidateId: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
// The Agent tab offers the last day or the last week of sent bytes.
const appBytesQuerySchema = z.object({ days: z.enum(['1', '7']).default('1') }).strict();
// The same two periods for how much of the time an Agent's reports arrived.
const uptimeQuerySchema = z.object({ days: z.enum(['1', '7']).default('7') }).strict();
const geoChangesQuerySchema = z.object({ since: z.string().regex(GEO_CURSOR_PATTERN) }).strict();
const MAX_FAILURE_BUCKETS = 2048;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const INGEST_WINDOW_MS = 60 * 1000;

// Both were fixed values until 2026-08-12, which meant an operator whose agents
// send more often than expected had no way to accommodate them short of editing
// the source. The defaults are unchanged; only the ability to move them is new.
function boundedEnvInt(name, fallback, min, max) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const INGEST_REQUESTS_PER_WINDOW =
  boundedEnvInt('EGRESSVIEW_AGENT_INGEST_REQUESTS_PER_MINUTE', 30, 1, 10_000);
const INGEST_MAX_CONCURRENCY =
  boundedEnvInt('EGRESSVIEW_AGENT_INGEST_CONCURRENCY', 4, 1, 64);
const MAX_INGEST_BUCKETS = 4096;

/**
 * Plaintext is refused unless the operator has accepted it, or the traffic
 * never leaves the machine.
 *
 * Loopback is exempt because nothing reaches a network interface. Everything
 * else needs the opt-in, which exists so a home operator can run an agent over
 * a LAN without setting up TLS -- having been shown, in the settings UI, what
 * that exposes.
 */
function agentTransportRefused(req, allowPlaintext) {
  return shouldRefusePlaintext({
    httpsEnabled: req.secure === true,
    allowPlaintext: allowPlaintext === true,
    isLoopback: isLoopbackAddress(req.socket?.localAddress || ''),
  });
}

module.exports = function agentRoutes({
  requireAdmin,
  requireAgent,
  agentIdentities,
  agentIngest = null,
  authAudit,
  // Read at request time rather than captured: the operator can change consent
  // without restarting, and a stale copy would keep refusing (or keep allowing)
  // after the setting moved.
  isPlaintextAllowed = () => false,
  setPlaintextAllowed = () => {},
  // Injected so the route does not reach into the runtime directly; absent in
  // the unit tests, which exercise storage rather than the collection pipeline.
  recordConnections = null,
  relocateAgentConnection = null,
  queueConnectionEnrichment = null,
  // Injected so the route does not reach into the runtime directly. Absent when
  // the Hub runs without threat feeds, in which case the endpoint says so
  // rather than pretending there is nothing to match.
  threatIntel = null,
  // One audit row per agent per hour for successful uploads (P3-175). Absent,
  // every upload is its own row, as before.
  ingestAuditSummary = null,
  // The read thread, where the location cache is built. Absent in the unit
  // tests and before the server opens it; the cache is then built here.
  dbReadWorker = null,
  // Which locations moved since an Agent last asked (geo-change-log.js).
  // Absent, no cursor is handed out and Agents keep to the whole list.
  geoChanges = null,
  // Told about inbound-probe summaries this Hub had not seen before (P3-191),
  // to decide whether to notify. Absent in the unit tests.
  onInboundProbes = null,
  // The routers' device list, to tell which of an Agent's addresses is the
  // one on the LAN and what the router knows of it. Absent, the addresses are
  // listed without that.
  devices = null,
  // Mutes of notifications shared with Agents (agent-notification-mutes.js).
  agentNotificationMutes = null,
}) {
  const router = Router();
  const failedEnrollments = new Map();
  const ingestWindows = new Map();
  let activeIngests = 0;
  const ingestMetrics = {
    requests: 0,
    accepted: 0,
    duplicate: 0,
    rejected: 0,
    expired: 0,
    failures: 0,
    rateLimited: 0,
    maxInFlight: 0,
    lastDurationMs: 0,
  };

  router.use(['/agents', '/agent'], (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  function audit(req, eventType, outcome, metadata) {
    authAudit.append({
      eventType,
      outcome,
      authMethod: req.authMethod || 'enrollment-code',
      actor: req.actor,
      principal: req.principal,
      requestId: req.id,
      clientIp: req.ip,
      httpMethod: req.method,
      path: req.originalUrl,
      metadata,
    });
  }

  // Never lets a failure here cost the upload its reply: the Agent would
  // send the batch again for an answer it can ask for on its next one.
  function answersVersionFor(req) {
    try {
      return agentIngest.outboundCandidateAnswersVersion(req.agentIdentity.agentId);
    } catch (error) {
      logger.error('[agents] Reading the answers version failed:', error.message);
      return undefined;
    }
  }

  // The same for the mutes this Hub holds for the Agent (P3-216).
  function mutesVersionFor(req) {
    try {
      return agentNotificationMutes?.version(req.agentIdentity.agentId);
    } catch (error) {
      logger.error('[agents] Reading the mutes version failed:', error.message);
      return undefined;
    }
  }

  function rateKey(req) {
    return req.ip || req.socket?.remoteAddress || 'unknown';
  }

  /**
   * Feeds an accepted batch into the same collection pipeline a router poll
   * uses, so the flows are enriched, matched against the threat feeds, and
   * counted as device activity. The process name travels with them: it is the
   * one thing a router can never supply.
   */
  function recordAgentFlows(envelope) {
    const hostName = envelope.agent?.hostName || null;
    const sessions = envelope.observations.map(observation => ({
      src: observation.localAddress,
      // Zero is the ingest contract's sentinel for an ephemeral local port
      // that macOS had not assigned yet. Do not overwrite a known router sport.
      sport: observation.localPort || null,
      dst: observation.remoteAddress,
      dport: observation.remotePort,
      proto: observation.networkProtocol,
      // The agent saw the flow start, so it knows a first-seen time that is
      // earlier and more accurate than the moment this request arrived.
      firstSeenHint: Date.parse(observation.firstObservedAt),
      agentHost: hostName,
      process: observation.processName || null,
      pid: Number.isInteger(observation.processID) ? observation.processID : null,
    }));
    if (typeof recordConnections === 'function') {
      try {
        recordConnections(sessions, Date.now(), 'agent');
      } catch (error) {
        // A batch that was stored must still be acknowledged. The durable
        // observations can be reconciled later, so this side effect is logged.
        logger.error('[agents] Recording agent flows failed:', error.message);
      }
    }

    if (typeof queueConnectionEnrichment === 'function') {
      const destinations = [...new Set(sessions.map(session => (
        String(session.dst || '').trim().replace(/^\[|\]$/g, '').toLowerCase()
      )).filter(normalized => {
        return net.isIP(normalized) !== 0
          && !isPrivateIpLiteral(normalized)
          && !isBlockedOutboundIpLiteral(normalized);
      }))];
      if (destinations.length > 0) {
        try {
          queueConnectionEnrichment(destinations);
        } catch (error) {
          logger.error('[agents] Queuing destination enrichment failed:', error.message);
        }
      }
    }
  }

  function currentFailure(key, now) {
    const failure = failedEnrollments.get(key);
    if (!failure || failure.expiresAt <= now) {
      failedEnrollments.delete(key);
      return null;
    }
    return failure;
  }

  function recordFailure(key, now) {
    if (failedEnrollments.size >= MAX_FAILURE_BUCKETS && !failedEnrollments.has(key)) {
      for (const [candidate, failure] of failedEnrollments) {
        if (failure.expiresAt <= now) failedEnrollments.delete(candidate);
      }
      if (failedEnrollments.size >= MAX_FAILURE_BUCKETS) {
        failedEnrollments.delete(failedEnrollments.keys().next().value);
      }
    }
    const count = (currentFailure(key, now)?.count || 0) + 1;
    const failure = { count, expiresAt: now + FAILURE_WINDOW_MS };
    failedEnrollments.set(key, failure);
    return failure;
  }

  function acquireAgentWindow(agentId, now) {
    let window = ingestWindows.get(agentId);
    if (!window || window.resetAt <= now) {
      if (ingestWindows.size >= MAX_INGEST_BUCKETS && !ingestWindows.has(agentId)) {
        for (const [candidate, value] of ingestWindows) {
          if (value.resetAt <= now) ingestWindows.delete(candidate);
        }
        if (ingestWindows.size >= MAX_INGEST_BUCKETS) {
          ingestWindows.delete(ingestWindows.keys().next().value);
        }
      }
      window = { count: 0, resetAt: now + INGEST_WINDOW_MS };
      ingestWindows.set(agentId, window);
    }
    if (window.count >= INGEST_REQUESTS_PER_WINDOW) return window;
    window.count += 1;
    return null;
  }

  router.use('/agent', (req, res, next) => {
    if (!agentTransportRefused(req, isPlaintextAllowed())) return next();
    audit(req, 'agent_transport_rejected', 'failure', { reason: 'plaintext_not_accepted' });
    return res.status(400).json({
      error: 'Unencrypted agent traffic is not accepted. Enable HTTPS, or accept the risk in settings.',
    });
  });

  router.post('/agents/enrollment-tokens', requireAdmin, (req, res) => {
    try {
      const created = agentIdentities.createEnrollment({ createdBy: req.principal });
      audit(req, 'agent_enrollment_created', 'success', {
        enrollmentRef: agentIdentities.auditRef(created.tokenId),
        expiresAt: created.expiresAt,
      });
      res.status(201).json({ code: created.code, expiresAt: created.expiresAt });
    } catch (error) {
      audit(req, 'agent_enrollment_created', 'failure');
      if (/^At most \d+ active enrollment codes/.test(error.message)) {
        return res.status(409).json({ error: error.message });
      }
      logger.error('[agents] Enrollment creation failed:', error.message);
      return res.status(500).json({ error: 'Enrollment code creation failed' });
    }
  });

  // Step 2 of three: a valid code produces a *request*, never an agent. The
  // metadata here is only what the client claims about itself, which is why an
  // administrator has to look at it before it becomes a credential.
  router.post('/agent/enrollment-requests', (req, res) => {
    const key = rateKey(req);
    const now = Date.now();
    const failure = currentFailure(key, now);
    if (failure?.count >= MAX_FAILURES) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((failure.expiresAt - now) / 1000)));
      audit(req, 'agent_enrollment_requested', 'failure', { reason: 'rate_limited' });
      return res.status(429).json({ error: 'Too many enrollment attempts' });
    }
    const parsed = parseRequest(enrollmentRequestSchema, req.body, res);
    if (!parsed.ok) {
      audit(req, 'agent_enrollment_requested', 'failure', { reason: 'invalid_request' });
      return;
    }

    let result;
    try {
      result = agentIdentities.requestEnrollment({
        code: parsed.data.code,
        metadata: parsed.data.agent,
        clientIpHash: req.clientIpHash || null,
      });
    } catch (error) {
      logger.error('[agents] Enrollment request failed:', error.message);
      audit(req, 'agent_enrollment_requested', 'failure', { reason: 'storage_error' });
      return res.status(500).json({ error: 'Enrollment request failed' });
    }

    if (!result.ok) {
      recordFailure(key, now);
      // Counted against the code itself so five wrong guesses burn it. The
      // rate limit alone cannot do this: it is per client, and a six character
      // code is short enough that a distributed guess would otherwise stay
      // within every individual limit.
      const attempt = agentIdentities.recordCodeAttempt(parsed.data.code);
      audit(req, 'agent_enrollment_requested', 'failure', {
        reason: result.reason,
        codeLocked: attempt.locked || undefined,
      });
      const status = result.reason === 'too_many_pending' ? 429 : 401;
      return res.status(status).json({ error: 'Invalid or expired enrollment code' });
    }

    failedEnrollments.delete(key);
    audit(req, 'agent_enrollment_requested', 'success', {
      requestRef: agentIdentities.auditRef(result.requestId),
      platform: parsed.data.agent.platform,
    });
    return res.status(202).json({
      requestId: result.requestId,
      claimSecret: result.claimSecret,
      expiresAt: result.expiresAt,
      status: 'pending',
    });
  });

  // Step 3: the agent polls until an administrator decides. The token is
  // handed over exactly once and only to the holder of the claim secret.
  router.post('/agent/enrollment-requests/claim', (req, res) => {
    const parsed = parseRequest(claimSchema, req.body, res);
    if (!parsed.ok) return;
    const outcome = agentIdentities.claimApproved(parsed.data);
    if (outcome.status !== 'approved') {
      // Deliberately not distinguishing "unknown request" from "wrong secret":
      // both mean the caller cannot have this token.
      return res.status(outcome.status === 'unknown' ? 404 : 200).json({ status: outcome.status });
    }
    audit(req, 'agent_enrolled', 'success', { agentRef: agentIdentities.auditRef(outcome.agentId) });
    return res.status(201).json({ status: 'approved', token: outcome.token, agentId: outcome.agentId });
  });

  // Reports how agents reach this Hub and, when that is unencrypted, what the
  // operator is being asked to accept. Returned as keys rather than sentences
  // so both languages stay in the shared catalogue.
  router.get('/agents/transport', requireAdmin, (req, res) => {
    res.json(describeAgentTransport({
      httpsEnabled: req.secure === true,
      allowPlaintext: isPlaintextAllowed() === true,
    }));
  });

  router.post('/agents/transport', requireAdmin, (req, res) => {
    const parsed = parseRequest(transportConsentSchema, req.body, res);
    if (!parsed.ok) return;
    try {
      setPlaintextAllowed(parsed.data.allowPlaintext);
    } catch (error) {
      logger.error('[agents] Transport consent save failed:', error.message);
      audit(req, 'agent_transport_consent', 'failure');
      return res.status(500).json({ error: 'Could not save the setting' });
    }
    // Worth an audit line either way: turning it on widens what the Hub
    // accepts, and turning it off is a security action someone may need to
    // prove later.
    audit(req, 'agent_transport_consent', 'success', { allowPlaintext: parsed.data.allowPlaintext });
    return res.json(describeAgentTransport({
      httpsEnabled: req.secure === true,
      allowPlaintext: parsed.data.allowPlaintext,
    }));
  });

  router.get('/agents/enrollment-requests', requireAdmin, (_req, res) => {
    try {
      agentIdentities.expireStaleRequests();
      res.json({ requests: agentIdentities.listPendingRequests() });
    } catch (error) {
      logger.error('[agents] Pending request listing failed:', error.message);
      res.status(500).json({ error: 'Pending enrollment listing failed' });
    }
  });

  router.post('/agents/enrollment-requests/:requestId/approve', requireAdmin, (req, res) => {
    const params = parseRequest(requestIdSchema, req.params, res);
    if (!params.ok) return;
    const body = parseRequest(approveSchema, req.body ?? {}, res);
    if (!body.ok) return;
    let approved;
    try {
      approved = agentIdentities.approveRequest(params.data.requestId, {
        decidedBy: req.principal,
        replaceExisting: body.data.replaceExisting === true,
      });
    } catch (error) {
      logger.error('[agents] Approval failed:', error.message);
      audit(req, 'agent_enrollment_approved', 'failure', { reason: 'storage_error' });
      return res.status(500).json({ error: 'Approval failed' });
    }
    if (!approved) {
      audit(req, 'agent_enrollment_approved', 'failure', { reason: 'not_pending' });
      return res.status(404).json({ error: 'No pending request with that id' });
    }
    audit(req, 'agent_enrollment_approved', 'success', {
      agentRef: agentIdentities.auditRef(approved.agentId),
      replacedExisting: body.data.replaceExisting === true || undefined,
    });
    if (body.data.replaceExisting === true) agentNotificationMutes?.forgetRemoved();
    // The token is not returned here. It goes to the agent, which proves it is
    // the same client that applied; putting it in this response would put a
    // live credential on the approver's screen for no reason.
    return res.status(200).json({ agent: approved.agent });
  });

  router.post('/agents/enrollment-requests/:requestId/reject', requireAdmin, (req, res) => {
    const params = parseRequest(requestIdSchema, req.params, res);
    if (!params.ok) return;
    const rejected = agentIdentities.rejectRequest(params.data.requestId, { decidedBy: req.principal });
    audit(req, 'agent_enrollment_rejected', rejected ? 'success' : 'failure');
    return res.status(rejected ? 200 : 404).json({ rejected });
  });

  router.get('/agents', requireAdmin, (_req, res) => {
    try {
      res.json({ agents: agentIdentities.listAgents() });
    } catch (error) {
      logger.error('[agents] Listing failed:', error.message);
      res.status(500).json({ error: 'Agent listing failed' });
    }
  });

  // What each Agent chose to share of its outbound candidates (P3-194). Only
  // Agents still enrolled are listed, under the name they enrolled with.
  router.get('/agents/outbound-candidates', requireAdmin, (_req, res) => {
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      const enrolled = new Map(agentIdentities.listAgents()
        .filter(agent => !agent.revokedAt)
        .map(agent => [agent.agentId, agent]));
      const agents = agentIngest.listOutboundCandidates()
        .filter(report => enrolled.has(report.agentId))
        .map(report => ({ ...report, hostName: enrolled.get(report.agentId).hostName ?? null }));
      res.json({ agents });
    } catch (error) {
      logger.error('[agents] Listing outbound candidates failed:', error.message);
      res.status(500).json({ error: 'Outbound candidate listing failed' });
    }
  });

  // An administrator answers one of an Agent's candidates on the Hub
  // (P3-194 stage 2). The Agent takes the answer in on its next delivery.
  router.put('/agents/outbound-candidates/:agentId/:candidateId/answer', requireAdmin, (req, res) => {
    const params = parseRequest(candidateAnswerParamsSchema, req.params, res);
    if (!params.ok) return;
    const body = parseRequest(hubAnswerBodySchema, req.body ?? {}, res);
    if (!body.ok) return;
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    const agent = agentIdentities.listAgents().find(item => item.agentId === params.data.agentId);
    if (!agent || agent.revokedAt) return res.status(404).json({ error: 'No enrolled Agent with that id' });
    try {
      const result = agentIngest.setOutboundCandidateHubAnswer({
        agentId: params.data.agentId,
        candidateId: params.data.candidateId,
        answer: body.data.answer,
        note: body.data.note ?? null,
        answeredBy: req.principal ?? null,
      });
      if (!result.ok) {
        audit(req, 'agent_outbound_candidate_answered', 'failure', { reason: result.reason });
        return result.reason === 'not_found'
          ? res.status(404).json({ error: 'That Agent does not list this candidate' })
          : res.status(409).json({ error: 'This Agent does not share notes', code: result.reason });
      }
      audit(req, 'agent_outbound_candidate_answered', 'success', {
        agentRef: agentIdentities.auditRef(params.data.agentId),
        answer: body.data.answer ?? 'none',
        withNote: Boolean(body.data.note && body.data.note.trim()),
      });
      return res.json({ version: result.version, answeredAt: result.answeredAt });
    } catch (error) {
      logger.error('[agents] Storing a Hub answer failed:', error.message);
      return res.status(500).json({ error: 'Storing the answer failed' });
    }
  });

  // Devices on the LAN that probed each enrolled Agent's computer in the last
  // 14 days (P3-191), at the threshold the detection log reports at. Answered
  // per Agent so the Agent tab can say which computer was the target.
  router.get('/agents/inbound-probes', requireAdmin, (_req, res) => {
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      const enrolled = new Set(agentIdentities.listAgents()
        .filter(agent => !agent.revokedAt)
        .map(agent => agent.agentId));
      const since = Date.now() - INBOUND_PROBE_LIST_DAYS * 24 * 60 * 60 * 1000;
      const agents = agentIngest.listInboundProbes({ since })
        .filter(report => enrolled.has(report.agentId));
      res.json({ days: INBOUND_PROBE_LIST_DAYS, minPorts: PROBE_NOTIFY_MIN_PORTS, agents });
    } catch (error) {
      logger.error('[agents] Listing inbound probes failed:', error.message);
      res.status(500).json({ error: 'Inbound probe listing failed' });
    }
  });

  // What each enrolled Agent's applications sent, beyond private addresses
  // and to them, over the last day or week (P3-194).
  router.get('/agents/app-bytes', requireAdmin, (req, res) => {
    const parsed = parseRequest(appBytesQuerySchema, req.query, res);
    if (!parsed.ok) return;
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      const days = Number(parsed.data.days);
      const enrolled = new Set(agentIdentities.listAgents()
        .filter(agent => !agent.revokedAt)
        .map(agent => agent.agentId));
      // The current hour is partly over, so the window reaches back one hour
      // further rather than one short.
      const report = agentIngest.listAppBytes({ since: Date.now() - days * 24 * 60 * 60 * 1000 });
      res.json({
        days,
        startedAt: report.startedAt,
        agents: report.agents.filter(agent => enrolled.has(agent.agentId)),
      });
    } catch (error) {
      logger.error('[agents] Listing app bytes failed:', error.message);
      res.status(500).json({ error: 'App byte listing failed' });
    }
  });

  // What the Hub knows of each enrolled Agent's computer beyond what it
  // enrolled with: the addresses its flows left from in its last reported
  // hour, and for an address a router also knows, the MAC address, maker and
  // names the router side recorded.
  router.get('/agents/details', requireAdmin, (_req, res) => {
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      const agents = agentIdentities.listAgents()
        .filter(agent => !agent.revokedAt)
        .map(agent => {
          const found = agent.lastSeenAt == null
            ? { addresses: [], collectors: [] }
            : agentIngest.listAgentAddresses({ agentId: agent.agentId, until: agent.lastSeenAt });
          const addresses = found.addresses.map(entry => {
            const device = devices?.getByIp?.(entry.address) || null;
            return {
              ...entry,
              device: device ? {
                mac: device.mac || null,
                vendor: device.vendor || null,
                dnsName: device.dnsName || null,
                mdnsName: device.mdnsName || null,
                netbiosName: device.netbiosName || null,
                firstSeen: device.firstSeen ?? null,
                lastSeen: device.lastSeen ?? null,
              } : null,
            };
          });
          return { agentId: agent.agentId, collectors: found.collectors, addresses };
        });
      res.json({ agents });
    } catch (error) {
      logger.error('[agents] Listing Agent details failed:', error.message);
      res.status(500).json({ error: 'Agent detail listing failed' });
    }
  });

  // How much of the last day or week each enrolled Agent's reports reached
  // the Hub, in five-minute slots, and the longest gaps.
  router.get('/agents/uptime', requireAdmin, (req, res) => {
    const parsed = parseRequest(uptimeQuerySchema, req.query, res);
    if (!parsed.ok) return;
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      const days = Number(parsed.data.days);
      const now = Date.now();
      const agents = agentIdentities.listAgents().filter(agent => !agent.revokedAt);
      const since = now - days * 24 * 60 * 60 * 1000;
      // What each Agent sent to the Hub in the same period, beside when it arrived.
      const volume = typeof agentIngest.listDeliveryVolume === 'function'
        ? agentIngest.listDeliveryVolume({ since }) : { startedAt: null, agents: [] };
      const volumeByAgent = new Map(volume.agents.map(row => [row.agentId, row]));
      res.json({
        days,
        agents: agentIngest.listUptime({ agents, since, now }).map(report => {
          const row = volumeByAgent.get(report.agentId);
          return {
            ...report,
            delivery: {
              requests: row?.requests ?? 0,
              requestsWithoutSize: row?.requestsWithoutSize ?? 0,
              bytes: row?.bytes ?? 0,
              expired: row?.expired ?? 0,
              countedFrom: volume.startedAt,
            },
          };
        }),
      });
    } catch (error) {
      logger.error('[agents] Listing uptime failed:', error.message);
      res.status(500).json({ error: 'Uptime listing failed' });
    }
  });

  router.get('/agents/ingest-metrics', requireAdmin, (req, res) => {
    // Ingest writes to SQLite synchronously, on the loop that also answers the
    // web UI. Throughput therefore says nothing about whether the Hub is still
    // usable -- P2-87 was fast at storing and completely unusable at the same
    // time. This delay is the number that tells an operator how close ingest is
    // to taking the site down with it.
    const delay = {
      p50: Math.round(eventLoopDelay.percentile(50) / 1e6),
      p95: Math.round(eventLoopDelay.percentile(95) / 1e6),
      max: Math.round(eventLoopDelay.max / 1e6),
    };
    if (req.query.resetDelay === '1') eventLoopDelay.reset();
    res.json({
      ...ingestMetrics,
      inFlight: activeIngests,
      eventLoopDelayMs: delay,
      limits: {
        requestsPerMinutePerAgent: INGEST_REQUESTS_PER_WINDOW,
        maxConcurrent: INGEST_MAX_CONCURRENCY,
      },
    });
  });

  router.post('/agents/:agentId/revoke', requireAdmin, (req, res) => {
    const parsed = parseRequest(agentIdSchema, req.params, res);
    if (!parsed.ok) return;
    let revoked;
    try {
      revoked = agentIdentities.revokeAgent(parsed.data.agentId);
    } catch (error) {
      logger.error('[agents] Revocation failed:', error.message);
      audit(req, 'agent_revoked', 'failure', { reason: 'storage_error' });
      return res.status(500).json({ error: 'Agent revocation failed' });
    }
    audit(req, 'agent_revoked', revoked ? 'success' : 'failure', {
      agentRef: agentIdentities.auditRef(parsed.data.agentId),
    });
    if (!revoked) return res.status(404).json({ error: 'Agent not found or already revoked' });
    agentNotificationMutes?.forgetRemoved();
    return res.json({ success: true });
  });

  router.post('/agent/token/rotate', requireAgent, (req, res) => {
    const currentToken = String(req.get('Authorization') || '').replace(/^Bearer /, '');
    let rotated;
    try {
      rotated = agentIdentities.rotateAgentToken(req.agentIdentity.agentId, currentToken);
    } catch (error) {
      logger.error('[agents] Token rotation failed:', error.message);
      audit(req, 'agent_token_rotated', 'failure', { reason: 'storage_error' });
      return res.status(500).json({ error: 'Agent credential rotation failed' });
    }
    audit(req, 'agent_token_rotated', rotated ? 'success' : 'failure', {
      agentRef: agentIdentities.auditRef(req.agentIdentity.agentId),
    });
    if (!rotated) return res.status(401).json({ error: 'Agent credential is not active' });
    return res.json(rotated);
  });

  router.post('/agent/registration/revoke', requireAgent, (req, res) => {
    const agentId = req.agentIdentity.agentId;
    let revoked;
    try {
      // The bearer may revoke only the identity it authenticated as. Keeping
      // the agent id out of the URL prevents one agent from targeting another.
      revoked = agentIdentities.revokeAgent(agentId);
    } catch (error) {
      logger.error('[agents] Self-revocation failed:', error.message);
      audit(req, 'agent_self_revoked', 'failure', { reason: 'storage_error' });
      return res.status(500).json({ error: 'Agent revocation failed' });
    }
    audit(req, 'agent_self_revoked', revoked ? 'success' : 'failure', {
      agentRef: agentIdentities.auditRef(agentId),
    });
    if (!revoked) return res.status(409).json({ error: 'Agent is already revoked' });
    agentNotificationMutes?.forgetRemoved();
    return res.json({ success: true });
  });

  // What this Hub can accept, so an agent can pick a version they share instead
  // of discovering the mismatch by having a batch refused.
  //
  // A Hub that predates this endpoint answers 404, which is itself the signal
  // that it is too old — and 401 from a Hub that has it means "new enough, not
  // enrolled yet". Agents already in the field never call this; they send
  // version 1 unconditionally and keep working.
  router.get('/agent/capabilities', requireAgent, (_req, res) => {
    res.json({
      schemaVersions: [...AGENT_INGEST_SUPPORTED_SCHEMA_VERSIONS],
      maxObservationsPerBatch: AGENT_INGEST_MAX_OBSERVATIONS,
      maxBodyBytes: AGENT_INGEST_MAX_BODY_BYTES,
      requestsPerMinute: INGEST_REQUESTS_PER_WINDOW,
      // Declared empty rather than omitted: an agent must not infer that it may
      // compress because the field is missing.
      compression: [],
      // The optional observation fields this Hub reads. An agent sends one only
      // if it is named here -- the same reasoning as `compression`: absence
      // must never be read as permission. A Hub too old to have this list
      // answers 404 to the whole endpoint, and the agent sends nothing extra
      // (P3-14 stage 2).
      observationFields: [...AGENT_INGEST_OPTIONAL_OBSERVATION_FIELDS],
      // A flow's closing report may be sent under the observation id of its
      // opening report, and the stored row gains its byte counts (P3-170). An
      // agent reuses an id only when this says true: a Hub without it counts
      // the second report as a duplicate and the counts would be lost.
      observationUpdates: true,
      // A closing report without byte counts -- macOS reported none, and the
      // agent records "not measured" rather than zero -- may also come back
      // under its opening's id, and completes the row's end time and local
      // address with the counts left empty (P3-177). Without this, such a
      // report was sent under a new id and the Hub stored one flow as two
      // rows: 1.1-2.1% of a Mac's rows from 2026-10-04 on.
      unmeasuredClosings: true,
      // Summaries of one sender reaching many of this computer's ports,
      // counted by the Agent from packet headers (P3-191). Stored and
      // reported; an Agent sends them only when this says true.
      inboundProbes: true,
      // Also a sender that reached only a decoy port, however few ports it
      // tried (P3-208).
      decoyProbes: true,
      // What the Agent found worth a look against its own usual traffic, and
      // the person's answers, when they chose to share them (P3-194). Sent to
      // PUT /api/agent/outbound-candidates only when this says true.
      outboundCandidates: true,
      // Answers given on the Hub, fetched from
      // GET /api/agent/outbound-candidates/answers when an ingest reply's
      // `outboundAnswersVersion` changes (P3-194 stage 2).
      outboundCandidateAnswers: true,
      // How many outbound candidates one PUT may list. A Hub without this
      // takes 20, the most an Agent sent before it.
      maxOutboundCandidates: OUTBOUND_CANDIDATES_MAX_ENTRIES,
      // Mutes of notifications kept the same on both sides, when the person
      // at the Agent chose to (P3-216): PUT and GET
      // /api/agent/notification-mutes, asked again when an ingest reply's
      // `notificationMutesVersion` changes.
      notificationMutes: !!agentNotificationMutes,
      maxNotificationMuteChanges: MUTE_MAX_CHANGES,
      // The optional `agent` fields this Hub reads (P3-199). Like
      // `observationFields`, an Agent sends one only if it is named here.
      agentFields: [...HARDWARE_FIELDS],
    });
  });

  // The person at an Agent turned on "share with the Hub" (P3-194). The whole
  // list replaces what was held for this Agent; `sharing: false` deletes it.
  // Small and rare -- at most once an hour, and only on a change -- so it
  // shares the ingest rate window rather than having one of its own.
  router.put('/agent/outbound-candidates', requireAgent, (req, res) => {
    const agentId = req.agentIdentity.agentId;
    const limited = acquireAgentWindow(agentId, Date.now());
    if (limited) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000)));
      return res.status(429).json({ error: 'Agent rate limit exceeded' });
    }
    const parsed = parseRequest(outboundCandidatesSchema, req.body, res);
    if (!parsed.ok) {
      audit(req, 'agent_outbound_candidates', 'failure', { reason: 'invalid_request' });
      return;
    }
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      const result = agentIngest.storeOutboundCandidates(agentId, parsed.data);
      audit(req, 'agent_outbound_candidates', 'success', {
        sharing: result.sharing, entries: result.stored,
      });
      res.json({ stored: result.stored, sharing: result.sharing });
    } catch (error) {
      logger.error('[agents] Storing outbound candidates failed:', error.message);
      res.status(500).json({ error: 'Storing outbound candidates failed' });
    }
  });

  // The answers given on the Hub to this Agent's candidates (P3-194 stage 2).
  // Asked for when an ingest reply's `outboundAnswersVersion` differs from
  // the one the Agent last took in.
  router.get('/agent/outbound-candidates/answers', requireAgent, (req, res) => {
    const agentId = req.agentIdentity.agentId;
    const limited = acquireAgentWindow(agentId, Date.now());
    if (limited) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000)));
      return res.status(429).json({ error: 'Agent rate limit exceeded' });
    }
    if (!agentIngest) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      return res.json(agentIngest.listOutboundCandidateHubAnswers(agentId));
    } catch (error) {
      logger.error('[agents] Listing Hub answers failed:', error.message);
      return res.status(500).json({ error: 'Listing answers failed' });
    }
  });

  // What the person at an Agent muted or took back since it last told this
  // Hub (P3-216). The rules are in protocol/agent-notification-mutes/v1.
  router.put('/agent/notification-mutes', requireAgent, (req, res) => {
    const agentId = req.agentIdentity.agentId;
    const limited = acquireAgentWindow(agentId, Date.now());
    if (limited) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000)));
      return res.status(429).json({ error: 'Agent rate limit exceeded' });
    }
    const parsed = parseRequest(notificationMutesSchema, req.body, res);
    if (!parsed.ok) {
      audit(req, 'agent_notification_mutes', 'failure', { reason: 'invalid_request' });
      return;
    }
    if (!agentIngest || !agentNotificationMutes) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      const answer = agentNotificationMutes.take(agentId, parsed.data);
      if (answer.stale) {
        audit(req, 'agent_notification_mutes', 'failure', { reason: 'stale_request' });
        return res.status(409).json({ error: 'A later request was already taken', ...answer });
      }
      const count = result => answer.results.filter(item => item.result === result).length;
      audit(req, 'agent_notification_mutes', 'success', {
        sharing: answer.sharing, taken: count('taken'), superseded: count('superseded'), rejected: count('rejected'),
      });
      return res.json(answer);
    } catch (error) {
      logger.error('[agents] Storing notification mutes failed:', error.message);
      return res.status(500).json({ error: 'Storing notification mutes failed' });
    }
  });

  router.get('/agent/notification-mutes', requireAgent, (req, res) => {
    const agentId = req.agentIdentity.agentId;
    const limited = acquireAgentWindow(agentId, Date.now());
    if (limited) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((limited.resetAt - Date.now()) / 1000)));
      return res.status(429).json({ error: 'Agent rate limit exceeded' });
    }
    if (!agentIngest || !agentNotificationMutes) return res.status(503).json({ error: 'Agent storage is unavailable' });
    try {
      return res.json(agentNotificationMutes.read(agentId));
    } catch (error) {
      logger.error('[agents] Listing notification mutes failed:', error.message);
      return res.status(500).json({ error: 'Listing notification mutes failed' });
    }
  });

  // Locations for the destinations an agent observes, so its map can be drawn
  // without asking anyone else where an address is.
  //
  // The whole cache is served rather than a lookup by address. A query would
  // tell the Hub which destinations the agent is interested in, and for a user
  // who has turned delivery off that is precisely the information they chose
  // not to send. Roughly sixty times more rows are transferred than any one
  // agent needs; that cost is accepted to keep the request free of content.
  // Every indicator, handed over whole, so the agent can match locally.
  //
  // The agent never sends a destination anywhere. Asking "is this address on a
  // list?" by transmitting the address tells the other end exactly what the
  // user was worried about -- which is the thing this endpoint exists to
  // avoid. The set is around ten thousand entries, six times smaller than the
  // location cache already distributed this way.
  router.get('/agent/threat-intel', requireAgent, (req, res) => {
    if (!threatIntel) {
      // Not an error. A Hub can legitimately run with no feeds, and the agent
      // needs to tell "no threats found" apart from "nobody looked".
      return res.json({
        schemaVersion: AGENT_THREAT_INTEL_SCHEMA_VERSION,
        generatedAt: new Date().toISOString(),
        available: false,
        ips: [],
        domains: [],
        cidrs: [],
      });
    }

    const indicators = threatIntel.listIndicators();
    const body = {
      schemaVersion: AGENT_THREAT_INTEL_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      available: true,
      fetchedAt: indicators.lastFetch ? new Date(indicators.lastFetch).toISOString() : null,
      ips: indicators.ips,
      domains: indicators.domains,
      cidrs: indicators.cidrs,
    };

    // The feeds refresh a few times a day, so most fetches should cost a 304
    // rather than half a megabyte.
    const etag = `W/"threat-${indicators.ips.length}-${indicators.domains.length}-${indicators.cidrs.length}-${createHash('sha256')
      .update(String(indicators.lastFetch || 0))
      .digest('hex')
      .slice(0, 16)}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }
    return res.json(body);
  });

  // Built off this thread and kept for a few minutes (P3-190). Each fetch
  // used to read, hash and serialise every row here -- 300-400 ms, about 25
  // times an hour on production -- even when the answer was a 304. What moved
  // in the meantime is answered by /agent/geo-changes, so the age of this list
  // is not what an agent waits for.
  let geoCache = null;
  let geoCacheBuilding = null;
  function buildGeoCacheHere() {
    return buildGeoCacheResponse(agentIngestStore.listGeoLocations());
  }
  function isGeoCacheFresh(cache) {
    if (!cache || Date.now() - cache.builtAt >= GEO_CACHE_TTL_MS) return false;
    // A list from before a restore would hand out a cursor that no longer
    // means anything, and the agent would be told to fetch it again.
    return !geoChanges || geoChanges.isCurrent(cache.cursor);
  }
  async function currentGeoCache() {
    if (isGeoCacheFresh(geoCache)) return geoCache;
    if (!geoCacheBuilding) {
      geoCacheBuilding = (async () => {
        // Taken before the rows are read: a change that lands in between is
        // then told twice, which does no harm, instead of never.
        const cursor = geoChanges ? geoChanges.cursor() : null;
        let built;
        if (dbReadWorker) {
          try {
            built = await dbReadWorker.run('agentGeoCache.build');
          } catch (error) {
            if (!['DB_WORKER_CLOSED', 'DB_WORKER_GONE'].includes(error?.code)) throw error;
            built = buildGeoCacheHere();
          }
        } else {
          built = buildGeoCacheHere();
        }
        geoCache = { ...built, cursor, builtAt: Date.now() };
        return geoCache;
      })().finally(() => { geoCacheBuilding = null; });
    }
    return geoCacheBuilding;
  }

  router.get('/agent/geo-cache', requireAgent, async (req, res) => {
    let cache;
    try {
      cache = await currentGeoCache();
    } catch (error) {
      logger.warn('[agents] geo-cache could not be built:', error.message);
      return res.status(500).json({ error: 'Location cache unavailable' });
    }
    res.setHeader('ETag', cache.etag);
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    // On a 304 too: the agent holds these same rows, so the cursor fits them.
    if (cache.cursor) res.setHeader(GEO_CURSOR_HEADER, cache.cursor);
    if (req.headers['if-none-match'] === cache.etag) {
      return res.status(304).end();
    }
    return res.type('application/json').send(cache.json);
  });

  // Only what moved since the cursor. The agent does not say which address it
  // is waiting for: every agent asking with the same cursor gets the same rows.
  router.get('/agent/geo-changes', requireAgent, (req, res) => {
    const parsed = parseRequest(geoChangesQuerySchema, req.query, res);
    if (!parsed.ok) return undefined;
    const changes = geoChanges ? geoChanges.since(parsed.data.since) : null;
    res.setHeader('Cache-Control', 'private, no-store');
    return res.json({
      schemaVersion: AGENT_GEO_CACHE_SCHEMA_VERSION,
      // true: this cursor cannot be continued from; fetch /agent/geo-cache.
      reset: changes === null,
      cursor: changes ? changes.cursor : null,
      entries: changes ? changes.entries : [],
      removed: changes ? changes.removed : [],
    });
  });

  router.post('/agent/ingest', requireAgent, async (req, res) => {
    const startedAt = Date.now();
    ingestMetrics.requests += 1;
    // Counted once the answer is sent, whatever it was: an upload the Hub
    // refused or asked for again still crossed the network (Agent tab).
    let expiredStored = 0;
    res.once('finish', () => {
      if (typeof agentIngest?.recordDelivery !== 'function') return;
      try {
        agentIngest.recordDelivery({
          agentId: req.agentIdentity.agentId,
          at: startedAt,
          contentLength: req.headers['content-length'],
          expired: expiredStored,
        });
      } catch (error) {
        logger.error('[agents] Recording delivery volume failed:', error.message);
      }
    });
    const limited = acquireAgentWindow(req.agentIdentity.agentId, startedAt);
    if (limited) {
      ingestMetrics.rateLimited += 1;
      res.setHeader('Retry-After', Math.max(1, Math.ceil((limited.resetAt - startedAt) / 1000)));
      audit(req, 'agent_ingest', 'failure', { reason: 'rate_limited' });
      return res.status(429).json({ error: 'Agent ingest rate limit exceeded' });
    }
    if (activeIngests >= INGEST_MAX_CONCURRENCY) {
      ingestMetrics.rateLimited += 1;
      res.setHeader('Retry-After', '1');
      audit(req, 'agent_ingest', 'failure', { reason: 'concurrency_limited' });
      return res.status(429).json({ error: 'Agent ingest is busy' });
    }

    // Checked before the schema so the answer names the problem. A generic
    // validation failure tells an agent that something in its payload was
    // wrong; it does not tell it that the Hub is older than the payload it
    // speaks, which is the one case where retrying is pointless and the user
    // has something to do about it.
    const requestedVersion = req.body?.schemaVersion;
    if (!AGENT_INGEST_SUPPORTED_SCHEMA_VERSIONS.includes(requestedVersion)) {
      ingestMetrics.failures += 1;
      audit(req, 'agent_ingest', 'failure', { reason: 'unsupported_schema_version' });
      return res.status(400).json({
        error: 'unsupported_schema_version',
        requested: typeof requestedVersion === 'number' ? requestedVersion : null,
        supported: [...AGENT_INGEST_SUPPORTED_SCHEMA_VERSIONS],
        hint: 'Update the EgressView Hub, or use an agent that speaks one of the supported versions.',
        requestId: req.id,
      });
    }

    const parsed = parseRequest(agentIngestEnvelopeSchema, req.body, res);
    if (!parsed.ok) {
      ingestMetrics.failures += 1;
      audit(req, 'agent_ingest', 'failure', { reason: 'invalid_request' });
      return;
    }
    const { rejected, expired } = screenAgentObservationWindow(parsed.data, { now: startedAt });
    if (rejected.length > 0) {
      ingestMetrics.rejected += rejected.length;
      audit(req, 'agent_ingest', 'failure', {
        reason: 'invalid_observation_window',
        rejectedCount: rejected.length,
      });
      return res.status(422).json({
        error: 'Observation window validation failed',
        rejected,
        requestId: req.id,
      });
    }
    // What is stored: the batch without the observations too old to keep.
    const left = new Set(expired);
    const envelope = left.size === 0 ? parsed.data : {
      ...parsed.data,
      observations: parsed.data.observations.filter((_observation, index) => !left.has(index)),
    };
    if (!agentIngest) {
      ingestMetrics.failures += 1;
      audit(req, 'agent_ingest', 'failure', { reason: 'storage_unavailable' });
      return res.status(503).json({ error: 'Agent ingest is unavailable' });
    }

    activeIngests += 1;
    ingestMetrics.maxInFlight = Math.max(ingestMetrics.maxInFlight, activeIngests);
    try {
      // Measured because this is the largest thing the Hub does on its own
      // event loop and, until now, the only large thing it did not report.
      // Stack samples during the stalls of P3-156 put 700 to 1,011 ms inside
      // this call, while the per-minute profile listed nothing at all for
      // ingest -- so the biggest cost was the one an operator could not see.
      // Wall time, not a synchronous measure: storing now gives the loop a
      // turn between chunks, so the time this takes and the time it holds the
      // loop are different numbers. `agentIngest.chunk` is the second one.
      const storeStartedAt = Date.now();
      const ack = await agentIngest.storeBatch(
        req.agentIdentity.agentId,
        envelope,
        { receivedAt: startedAt, expiredCount: expired.length }
      );
      runtimeProfiler.recordWall('agentIngest.store', Date.now() - storeStartedAt);
      if (!ack.replayed) expiredStored = ack.expired || 0;
      if (ack.replayed) {
        ingestMetrics.duplicate += parsed.data.observations.length;
      } else {
        ingestMetrics.accepted += ack.accepted;
        ingestMetrics.duplicate += ack.duplicate - (ack.expired || 0);
        ingestMetrics.expired += ack.expired || 0;
        ingestMetrics.rejected += ack.rejected;
        if (ack.rejected > 0) ingestMetrics.failures += 1;
        // Storing the observation is not enough. Threat matching, destination
        // enrichment, device tracking and notifications all run over
        // connections, so an agent flow that never became one was listed
        // without ever being checked against anything -- indistinguishable, on
        // screen, from a flow that was checked and found safe.
        const acceptedIds = new Set(ack.acceptedObservationIds || (
          ack.rejected === 0 && ack.duplicate === 0
            && ack.accepted === envelope.observations.length
            ? envelope.observations.map(item => item.observationId)
            : []
        ));
        if (acceptedIds.size > 0) {
          runtimeProfiler.measureSync('agentIngest.recordFlows', () => recordAgentFlows({
            ...envelope,
            observations: envelope.observations.filter(observation => (
              acceptedIds.has(observation.observationId)
            )),
          }));
        }
        if (ack.freshInboundProbes?.length && typeof onInboundProbes === 'function') {
          try {
            onInboundProbes({
              agentId: req.agentIdentity.agentId,
              hostName: parsed.data.agent?.hostName || null,
              probes: ack.freshInboundProbes,
            });
          } catch (error) {
            logger.error('[agents] Reporting inbound probes failed:', error.message);
          }
        }
        // A closing report that named the local address the opening one did
        // not: the connection row is still keyed on the wildcard (P3-185).
        if (ack.relocated?.length && typeof relocateAgentConnection === 'function') {
          const agentHost = parsed.data.agent?.hostName || null;
          for (const move of ack.relocated) {
            try {
              relocateAgentConnection({ ...move, agentHost });
            } catch (error) {
              logger.error('[agents] Moving a flow off a wildcard source failed:', error.message);
            }
          }
        }
      }
      // Observations left out for age are written on their own, unlike a
      // routine upload: they are what an operator looks for when a computer
      // that was away for a week seems to have sent nothing.
      if (ack.rejected === 0 && !ack.expired && ingestAuditSummary) {
        // A routine upload that went through. Counted into the agent's hour
        // rather than written on its own: at 24,000-34,000 a day these were
        // over 90% of the audit trail and said nothing a count does not.
        ingestAuditSummary.record({
          authMethod: req.authMethod,
          actor: req.actor,
          principal: req.principal,
          clientIp: req.ip,
          path: req.originalUrl,
        }, {
          observationCount: parsed.data.observations.length,
          acceptedCount: ack.accepted,
          duplicateCount: ack.duplicate,
          replayed: ack.replayed,
          durationMs: Date.now() - startedAt,
        });
        return res.json({
          ...ack, outboundAnswersVersion: answersVersionFor(req),
          notificationMutesVersion: mutesVersionFor(req), requestId: req.id,
        });
      }
      audit(req, 'agent_ingest', ack.rejected > 0 ? 'failure' : 'success', {
        reason: ack.rejected > 0 ? 'observation_rejected' : (ack.expired ? 'observation_expired' : undefined),
        batchRef: agentIdentities.auditRef(parsed.data.batchId),
        observationCount: parsed.data.observations.length,
        acceptedCount: ack.accepted,
        duplicateCount: ack.duplicate,
        expiredCount: ack.expired || 0,
        rejectedCount: ack.rejected,
        replayed: ack.replayed,
        durationMs: Date.now() - startedAt,
      });
      return res.json({
        ...ack, outboundAnswersVersion: answersVersionFor(req),
        notificationMutesVersion: mutesVersionFor(req), requestId: req.id,
      });
    } catch (error) {
      ingestMetrics.failures += 1;
      logger.error('[agents] Ingest storage failed:', error.message);
      audit(req, 'agent_ingest', 'failure', { reason: 'storage_error' });
      return res.status(500).json({ error: 'Agent ingest failed', requestId: req.id });
    } finally {
      activeIngests -= 1;
      ingestMetrics.lastDurationMs = Date.now() - startedAt;
    }
  });

  return router;
};
