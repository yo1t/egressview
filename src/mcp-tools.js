// MCP tool definitions and the server factory shared by both transports.
//
// Extracted from mcp-server.js (P2-68), which had grown to hold the tools, the
// transport bootstrap, OAuth wiring, rate limiting and the audit trail at once.
// The tool surface is the part that changes most often for product reasons, so
// it benefits most from being readable on its own.
//
// Behaviour is unchanged. In particular registerTool() still refuses to
// register a tool that carries no permission classification, which is what
// keeps the deny-by-default matrix and the tool list from drifting apart.
'use strict';

const { McpServer } = require('@modelcontextprotocol/server');
const { z } = require('zod');
const { canonicalThreatTag } = require('./threat-tag');
const { permissionForMcpTool } = require('./permission-matrix');

// ─── Period helpers ───────────────────────────────────────────────────────────

const PERIOD_MS = {
  '1h':  3_600_000,
  '6h':  21_600_000,
  '24h': 86_400_000,
  '7d':  604_800_000,
  '14d': 1_209_600_000,
};

const PERIOD_ENUM = z.enum(['1h', '6h', '24h', '7d', '14d']);

function periodRange(period) {
  const ms = PERIOD_MS[period] ?? PERIOD_MS['24h'];
  const to = Date.now();
  return { from: to - ms, to };
}

function tsToIso(ts) { return ts ? new Date(ts).toISOString() : null; }
function ok(obj)     { return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] }; }

// ─── Tool registration (shared between stdio and HTTP transports) ─────────────

const TOOL_AUDIT_CALLBACK = Symbol('toolAuditCallback');

function wrapToolHandler(name, handler, audit) {
  if (!audit) return handler;
  return async (...args) => {
    const startedAt = Date.now();
    try {
      const result = await handler(...args);
      const failed = result?.isError === true;
      audit({
        toolName: name,
        outcome: failed ? 'failure' : 'success',
        reason: failed ? 'tool_error' : null,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      audit({
        toolName: name,
        outcome: 'failure',
        reason: 'tool_error',
        durationMs: Date.now() - startedAt,
      });
      throw error;
    }
  };
}

/**
 * One detection-log row as get_alerts returns it. The log names the threat
 * columns threatSource / threatConfidence / threatTag; until 2026-10-24 this
 * read feed / confidence / detail, which do not exist, so every threat came
 * back without them.
 */
function alertFromLogRow(r) {
  return {
    type:       r.type,
    detectedAt: tsToIso(r.detectedAt),
    src:        r.src || null,
    srcName:    r.srcMdnsName || r.srcDnsName || null,
    dst:        r.dst || null,
    host:       r.dstHost || null,
    dport:      r.dport ?? null,
    proto:      r.proto || null,
    feed:       r.threatSource || null,
    confidence: r.threatConfidence || null,
    detail:     canonicalThreatTag(r.threatTag) || null,
    slackSent:  r.slackSent === 1,
  };
}

// P3-199. The device list in the browser names a computer by what its Agent
// reports, because the router often knows only a generic "Mac" and a random
// Wi-Fi address has no vendor. This tool dropped those fields, so an assistant
// reading the list still saw an unnamed row with no vendor.
function deviceFromRow(d) {
  const agent = d.agent || null;
  return {
    deviceId:  d.deviceId,
    ip:        d.ip,
    mac:       d.mac      || null,
    vendor:    d.vendor   || null,
    dnsName:   d.dnsName  || null,
    mdnsName:  d.mdnsName || null,
    agentHostName:     agent?.hostName     || null,
    agentPlatform:     agent?.platform     || null,
    agentManufacturer: agent?.manufacturer || null,
    agentModel:        agent?.model        || null,
    status:    d.status,
    firstSeen: tsToIso(d.firstSeen),
    lastSeen:  tsToIso(d.lastSeen),
  };
}

function registerTool(server, name, description, inputShape, handler) {
  if (!permissionForMcpTool(name)) {
    throw new Error(`MCP tool is missing a permission classification: ${name}`);
  }
  server.registerTool(name, {
    description,
    inputSchema: z.object(inputShape),
  }, wrapToolHandler(name, handler, server[TOOL_AUDIT_CALLBACK]));
}

function buildMcpServer({
  includeWriteTools = true,
  apiClient,
  onToolCall = null,
} = {}) {
  const server = new McpServer({
    name: 'egressview',
    version: require('../package.json').version,
  });
  server[TOOL_AUDIT_CALLBACK] = onToolCall;

  // ① Threat summary
  registerTool(server,
    'get_threat_summary',
    'Counts sessions classified as safe / warn / danger for the given time period.',
    { period: PERIOD_ENUM.default('24h').describe('Time window') },
    async ({ period }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/connections/threat-counts', { from, to });
      return ok({ period, safe: data.safe, warn: data.warn, danger: data.danger, total: data.safe + data.warn + data.danger });
    }
  );

  // ② Traffic summary
  registerTool(server,
    'get_traffic_summary',
    'Returns total session count, unique destination count, and unique device count for the period.',
    { period: PERIOD_ENUM.default('24h').describe('Time window') },
    async ({ period }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/connections/summary', { from, to, buckets: 1 });
      return ok({
        period,
        totalSessions:      data.total        ?? 0,
        uniqueDestinations: data.byDst?.length    ?? 0,
        uniqueDevices:      data.byDevice?.length ?? 0,
      });
    }
  );

  // ③ Top destinations
  registerTool(server,
    'get_top_destinations',
    'Returns the most frequently contacted destinations, ranked by session count, with country, org, and threat level.',
    {
      period: PERIOD_ENUM.default('24h'),
      limit:  z.number().int().min(1).max(100).default(20).describe('Max rows'),
    },
    async ({ period, limit }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/connections/summary', { from, to, buckets: 1 });
      const rows = (data.byDst ?? []).slice(0, limit).map(d => ({
        dst:       d.dst,
        host:      d.dstHost  || null,
        country:   d.country  || null,
        org:       d.org      || null,
        sessions:  d.count,
        threat:    d.threat   || null,
        firstSeen: tsToIso(d.firstSeen),
        lastSeen:  tsToIso(d.lastSeen),
      }));
      return ok({ period, count: rows.length, destinations: rows });
    }
  );

  // ④ Device traffic
  registerTool(server,
    'get_device_traffic',
    'Per-device traffic. Omit src to list all devices. Pass src IP to get that device\'s top destinations.',
    {
      period: PERIOD_ENUM.default('24h'),
      src:    z.string().optional().describe('Source IP (omit for all devices)'),
      limit:  z.number().int().min(1).max(50).default(10),
    },
    async ({ period, src, limit }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/connections/summary', { from, to, buckets: 1, src: src || undefined });
      if (src) {
        const topDst = (data.byDst ?? []).slice(0, limit).map(d => ({
          dst:      d.dst,
          host:     d.dstHost || null,
          country:  d.country || null,
          org:      d.org     || null,
          sessions: d.count,
          threat:   d.threat  || null,
        }));
        return ok({ period, src, topDestinations: topDst });
      }
      const devRows = (data.byDevice ?? []).slice(0, limit).map(d => ({
        src:       d.src,
        mac:       d.srcMac    || null,
        vendor:    d.srcVendor || null,
        sessions:  d.count,
        firstSeen: tsToIso(d.firstSeen),
        lastSeen:  tsToIso(d.lastSeen),
      }));
      return ok({ period, count: devRows.length, devices: devRows });
    }
  );

  // ⑤ New nodes
  registerTool(server,
    'get_new_nodes',
    'Lists devices and destinations that were seen for the very first time during the period.',
    { period: PERIOD_ENUM.default('24h') },
    async ({ period }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/connections/new-nodes', { from, to });
      return ok({
        period,
        deviceCount:      data.deviceCount,
        destinationCount: data.destinationCount,
        newDevices: (data.newDevices ?? []).map(d => ({
          src:       d.src,
          mac:       d.srcMac     || null,
          vendor:    d.srcVendor  || null,
          dnsName:   d.srcDnsName || d.srcMdnsName || null,
          firstSeen: tsToIso(d.firstSeen),
        })),
        newDestinations: (data.newDestinations ?? []).map(d => ({
          dst:       d.dst,
          host:      d.dstHost || null,
          country:   d.country || null,
          org:       d.org     || null,
          firstSeen: tsToIso(d.firstSeen),
        })),
      });
    }
  );

  // ⑥ Threat connections
  registerTool(server,
    'get_threat_connections',
    'Lists destinations flagged as threats. confidence: "low"=warn, "high"=danger, "all"=both.',
    {
      period:     PERIOD_ENUM.default('24h'),
      confidence: z.enum(['low', 'high', 'all']).default('all'),
      limit:      z.number().int().min(1).max(200).default(50),
    },
    async ({ period, confidence, limit }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/connections/threat-connections', { from, to, confidence, limit });
      return ok({ period, confidence, count: data.count, threats: data.threats ?? [] });
    }
  );

  // ⑦ Alerts
  registerTool(server,
    'get_alerts',
    'Returns recent detection alerts from the notification log (threats, new devices, beacons).',
    {
      period: PERIOD_ENUM.default('24h'),
      limit:  z.number().int().min(1).max(200).default(50),
    },
    async ({ period, limit }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/notification-log', { from, to });
      const alerts = (data.logs ?? []).slice(0, limit).map(alertFromLogRow);
      return ok({ period, count: alerts.length, alerts });
    }
  );

  // ⑧ Devices
  registerTool(server,
    'get_devices',
    'Lists all known devices with MAC address, vendor, names, status, and last-seen time. Where an EgressView Agent runs on the device, also its computer name, OS, manufacturer and model.',
    {
      include_archived: z.boolean().default(false).describe('Include archived/merged devices'),
    },
    async ({ include_archived }) => {
      const data = await apiClient.get('/devices', { includeArchived: include_archived ? '1' : undefined });
      const devs = (data.devices ?? data ?? []).map(deviceFromRow);
      return ok({ count: devs.length, devices: devs });
    }
  );

  // ⑨ Query connections
  registerTool(server,
    'query_connections',
    'Searches the connection log with optional src/dst filters. Returns matching rows with threat assessment.',
    {
      period: PERIOD_ENUM.default('24h'),
      src:    z.string().optional().describe('Filter by source IP or hostname (contains match)'),
      dst:    z.string().optional().describe('Filter by destination IP or hostname (contains match)'),
      limit:  z.number().int().min(1).max(500).default(100),
    },
    async ({ period, src, dst, limit }) => {
      const { from, to } = periodRange(period);
      const data = await apiClient.get('/connections', {
        from, to, limit, offset: 0,
        fSrc: src || undefined,
        fDst: dst || undefined,
      });
      const out = (data.connections ?? []).map(r => ({
        src:       r.src,
        dst:       r.dst,
        host:      r.dstHost  || null,
        dport:     r.dport,
        proto:     r.proto,
        country:   r.country  || null,
        org:       r.org      || null,
        threat:    r.threat   || null,
        firstSeen: tsToIso(r.firstSeen),
        lastSeen:  tsToIso(r.lastSeen),
      }));
      return ok({ period, src: src || null, dst: dst || null, count: out.length, connections: out });
    }
  );

  // ⑩ Get device notes
  registerTool(server,
    'get_device_notes',
    'Returns memo notes attached to devices. Omit src to list all devices that have a note. Pass a source IP to get that device\'s note.',
    {
      src: z.string().optional().describe('Source IP address (omit for all devices with notes)'),
    },
    async ({ src }) => {
      const data = await apiClient.get('/devices');
      const devs = data.devices ?? [];
      if (src) {
        const dev = devs.find(d => d.ip === src);
        if (!dev) return ok({ src, found: false, note: null });
        return ok({
          src,
          found:     true,
          deviceId:  dev.deviceId  || null,
          mac:       dev.mac       || null,
          vendor:    dev.vendor    || null,
          dnsName:   dev.dnsName   || dev.mdnsName || null,
          note:      dev.note      || null,
        });
      }
      const withNotes = devs
        .filter(d => d.note)
        .map(d => ({
          src:      d.ip,
          deviceId: d.deviceId || null,
          mac:      d.mac      || null,
          vendor:   d.vendor   || null,
          dnsName:  d.dnsName  || d.mdnsName || null,
          note:     d.note,
        }));
      return ok({ count: withNotes.length, devices: withNotes });
    }
  );

  if (includeWriteTools) {
    // ⑪ Set device note
    registerTool(server,
      'set_device_note',
      'Sets or updates the memo note for a device identified by its source IP address. Pass an empty string to delete the note.',
      {
        src:  z.string().describe('Source IP address of the device'),
        note: z.string().max(500).describe('Memo text to save (empty string deletes the note)'),
      },
      async ({ src, note }) => {
        await apiClient.post('/notes', { ip: src, note });
        const trimmed = note.trim();
        return ok({ src, note: trimmed || null, deleted: !trimmed });
      }
    );
  }

  return server;
}

module.exports = {
  deviceFromRow,
  PERIOD_MS,
  PERIOD_ENUM,
  TOOL_AUDIT_CALLBACK,
  periodRange,
  tsToIso,
  alertFromLogRow,
  ok,
  wrapToolHandler,
  registerTool,
  buildMcpServer,
};
