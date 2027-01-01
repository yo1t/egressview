'use strict';

/**
 * What the Hub declares its responses to be (P2-95, step 2).
 *
 * These are written from the handlers, not from what the test suite was seen
 * to produce. That difference is the whole point of this step: the 170 schemas
 * in the OpenAPI document today are observations, and an observation is only
 * as complete as the paths the tests happened to walk. `GET /api/status` is
 * the example that makes it concrete -- it spreads
 * `offlinePolicy.describe()` into its body, and because no test runs in
 * offline mode, the observed schema has never contained a single one of those
 * fields.
 *
 * **Extra fields are allowed by default.** A response that grows a field must
 * not start failing; that is an additive change and breaking on it would make
 * the contract an obstacle rather than a check. The exception is deliberate
 * and narrow: a response carrying settings, credentials or provider
 * configuration gets a strict projection, because "nothing extra leaked" is
 * exactly the property worth checking there. A tool that shows people what
 * leaves their machine cannot be indifferent to what leaks out of its own API.
 *
 * Declared centrally for now so the generator has one import rather than
 * depending on every route module having been loaded first -- an import-order
 * dependency would decide the contents of a document by accident.
 */

const { z } = require('zod');
const { AIMS } = require('./probe-aims');
const {
  BOUNDED_ARRAY_LIMIT,
  createResponseContractRegistry,
} = require('./response-contract');

/**
 * The body every refusal shares.
 *
 * **Not declared against any route, and that is a finding rather than an
 * omission.** It was, until the step-3 gate reported all four such contracts
 * as never exercised: a 401 or 403 is produced by the authentication
 * middleware *before* a route matches, so `req.route` does not exist and the
 * response cannot be attributed to the route it was heading for. Declaring it
 * per route said something untrue about where it comes from.
 *
 * It belongs to the middleware and will be declared there, once keyed by
 * something that exists at the moment it is sent. Exported meanwhile so the
 * shape is written down once.
 */
const errorEnvelope = z.object({ error: z.string() });

/**
 * One audit row as `auth-audit.list` selects it.
 *
 * `metadata` is stored as text and may be absent; the hashes are hashes and
 * never the values they stand for.
 */
const auditEvent = z.object({
  eventId: z.string(),
  createdAt: z.number(),
  eventType: z.string(),
  outcome: z.string(),
  authMethod: z.string().nullable().optional(),
  actorHash: z.string().nullable().optional(),
  principalHash: z.string().nullable().optional(),
  requestId: z.string().nullable().optional(),
  clientIpHash: z.string().nullable().optional(),
  httpMethod: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
  metadata: z.string().nullable().optional(),
});

/**
 * What the agent is allowed to send, told to the agent.
 *
 * Constants, not a query: this response is the same on every call, so a
 * declaration can be exact rather than permissive.
 */
const agentCapabilities = z.object({
  schemaVersions: z.array(z.number()).max(BOUNDED_ARRAY_LIMIT),
  maxObservationsPerBatch: z.number(),
  maxBodyBytes: z.number(),
  requestsPerMinute: z.number(),
  compression: z.array(z.string()).max(BOUNDED_ARRAY_LIMIT),
}).loose();

function createRegistry() {
  const registry = createResponseContractRegistry();

  // Refusals, wherever they come from. Measured across the whole document on
  // 2026-08-25: every error body carries `error` as a string, and the variants
  // only *add* fields (`ok`, `success`, `hint`, `requestId`, `job`, `code`).
  // The single exception is `GET /readyz` 503, which is on the never-enforced
  // list because a readiness check must answer when everything else is broken.
  for (const status of [400, 401, 403, 409, 413, 415, 429, 500]) {
    registry.declareEnvelope(status, errorEnvelope);
  }

  // GET /api/status -- the offline fields are why this is not `.strict()`.
  registry.declare('GET /api/status', 200, z.object({
    authenticated: z.boolean(),
    routerIp: z.string().nullable(),
    enrichment: z.object({}).loose(),
  }).loose());

  // GET /api/auth/audit-events -- `list` clamps its limit to 500, which is
  // what makes this bounded rather than a promise nobody keeps.
  registry.declare('GET /api/auth/audit-events', 200, z.object({
    events: z.array(auditEvent).max(BOUNDED_ARRAY_LIMIT),
  }).loose());

  // GET /api/hub-access -- who tried this Hub without being signed in.
  registry.declare('GET /api/hub-access', 200, z.object({
    total: z.number(), known: z.number(), requests: z.number(),
    summary: z.record(z.string(), z.number()), cut: z.boolean(), notRecorded: z.number(),
    behindUnknownProxy: z.boolean(), retentionDays: z.number(), lookingUp: z.boolean(),
    visitors: z.array(z.object({
      address: z.string(), visits: z.number(), firstAt: z.number(), lastAt: z.number(), requests: z.number(),
      kind: z.enum(['passwordOk', 'signIn', 'credential', 'missing', 'read', 'limited', 'other']),
      counts: z.record(z.string(), z.number()), clients: z.array(z.string()).max(3),
      knownBefore: z.boolean(), signedInAt: z.number().nullable(), otherRequests: z.number(),
      paths: z.array(z.object({
        method: z.string(), path: z.string(), status: z.number(), count: z.number(), aim: z.enum(AIMS).nullable(), product: z.string().nullable(),
      }).strict()).max(30),
      aimsPartial: z.boolean(),
      vulnerabilities: z.array(z.object({
        product: z.string(), entrance: z.boolean(), count: z.number(), kev: z.boolean(),
        cves: z.array(z.string()).max(3), cveCount: z.number(),
      }).strict()).max(10),
      aims: z.array(z.object({ id: z.enum(AIMS), count: z.number() }).strict()).max(AIMS.length),
      network: z.string().nullable(), country: z.string().nullable(), city: z.string().nullable(),
      org: z.string().nullable(), host: z.string().nullable(),
      threat: z.object({ source: z.string(), tag: z.string().nullable() }).strict().nullable(),
    }).strict()).max(100),
  }).strict());

  // GET /api/auth/sessions -- browser sessions for one Hub. `listSessions`
  // returns what is held in memory; a Hub with more than 500 live sessions has
  // a different problem than this contract.
  registry.declare('GET /api/auth/sessions', 200, z.object({
    sessions: z.array(z.object({ id: z.number() }).loose()).max(BOUNDED_ARRAY_LIMIT),
  }).loose());

  // GET /api/agent/capabilities -- constants, so this can be exact.
  registry.declare('GET /api/agent/capabilities', 200, agentCapabilities);

  // PUT /api/agent/outbound-candidates -- how many rows the send left (P3-194).
  registry.declare('PUT /api/agent/outbound-candidates', 200, z.object({
    stored: z.number(),
    sharing: z.boolean(),
  }).strict());

  // /api/agent/notification-mutes -- this Agent's own, at most 400 entries and
  // 100 results (agent-notification-mutes.js).
  const agentMutes = {
    sharing: z.boolean(),
    version: z.number(),
    hubTime: z.string(),
    entries: z.array(z.strictObject({
      changeId: z.string(),
      subject: z.union([
        z.strictObject({ kind: z.literal('threat'), application: z.string(), destination: z.string() }),
        z.strictObject({ kind: z.literal('decoyPort'), device: z.string(), ports: z.array(z.number()).max(64) }),
      ]),
      state: z.enum(['muted', 'removed']),
      changedAt: z.string(),
      expiresAt: z.string().nullable(),
      origin: z.enum(['agent', 'hub']),
      revision: z.number(),
    })).max(BOUNDED_ARRAY_LIMIT),
  };
  registry.declare('GET /api/agent/notification-mutes', 200, z.strictObject(agentMutes));
  registry.declare('PUT /api/agent/notification-mutes', 200, z.strictObject({
    ...agentMutes,
    results: z.array(z.strictObject({
      changeId: z.string(),
      result: z.enum(['taken', 'alreadyTaken', 'superseded', 'rejected']),
      reason: z.enum(['invalidSubject', 'expired', 'tooLong', 'full']).optional(),
    })).max(BOUNDED_ARRAY_LIMIT),
  }));

  // GET /api/agents/uptime -- per enrolled Agent, five-minute slots with a
  // delivery and the longest gaps (`GAP_LIST_MAX`).
  registry.declare('GET /api/agents/uptime', 200, z.object({
    days: z.number(),
    agents: z.array(z.object({
      agentId: z.string(),
      from: z.number(),
      totalSlots: z.number(),
      deliveredSlots: z.number(),
      gapCount: z.number(),
      gapMinutes: z.number(),
      gaps: z.array(z.object({
        startAt: z.number(),
        endAt: z.number(),
        minutes: z.number(),
        ongoing: z.boolean(),
        agentStopped: z.boolean(),
      }).strict()),
      // What the Agent sent to the Hub in the same period, and the observations
      // the Hub left out as older than it keeps (agent-delivery-volume.js).
      delivery: z.object({
        requests: z.number(),
        requestsWithoutSize: z.number(),
        bytes: z.number(),
        expired: z.number(),
        countedFrom: z.number().nullable(),
      }).strict(),
    }).strict()),
  }).strict());

  // GET /api/agents/details -- per enrolled Agent, the addresses its flows left
  // from in its last reported hour, with what the routers know of each.
  registry.declare('GET /api/agents/details', 200, z.object({
    agents: z.array(z.object({
      agentId: z.string(),
      collectors: z.array(z.string()),
      addresses: z.array(z.object({
        address: z.string(),
        lastUsedAt: z.number(),
        flows: z.number(),
        device: z.object({
          mac: z.string().nullable(),
          vendor: z.string().nullable(),
          dnsName: z.string().nullable(),
          mdnsName: z.string().nullable(),
          netbiosName: z.string().nullable(),
          firstSeen: z.number().nullable(),
          lastSeen: z.number().nullable(),
        }).strict().nullable(),
      }).strict()),
    }).strict()),
  }).strict());

  // GET /api/daily-changes -- one day against each device's own records.
  // Values are listed up to 5 (`MAX_VALUES`) beside their count. `devices` is
  // the devices on the network that changed, which nothing caps.
  const freshValue = value => z.object({ value, target: z.string() }).strict();
  const dayApp = { appIdentity: z.string(), processName: z.string(), bytesOut: z.number() };
  const sharedDevice = { mac: z.string().nullable(), ip: z.string(), name: z.string().nullable() };
  registry.declare('GET /api/daily-changes', 200, z.object({
    from: z.number(),
    to: z.number(),
    readAt: z.number(),
    compared: z.number(),
    notCompared: z.object({ shortHistory: z.number(), noMac: z.number(), sharedMac: z.number() }).strict(),
    devices: z.array(z.object({
      mac: z.string(),
      ip: z.string(),
      name: z.string().nullable(),
      vendor: z.string().nullable(),
      notable: z.boolean(),
      newCountries: z.array(freshValue(z.string())),
      newCountryCount: z.number(),
      knownCountries: z.array(z.string()),
      knownCountryCount: z.number(),
      newPorts: z.array(freshValue(z.number())),
      newPortCount: z.number(),
      knownPorts: z.array(z.number()),
      knownPortCount: z.number(),
      newSites: z.array(z.string()),
      newSiteCount: z.number(),
    }).strict()),
    // What two or more devices started using that day, new to all of them.
    shared: z.object({
      entries: z.array(z.object({
        kind: z.enum(['destination', 'port']),
        org: z.string().nullable(),
        ownerUsers: z.number(),
        targets: z.array(z.object({ address: z.string(), host: z.string().nullable() }).strict()).max(5),
        targetCount: z.number(),
        ports: z.array(z.number()).max(5),
        portCount: z.number(),
        firstAt: z.number(),
        lastAt: z.number(),
        devices: z.array(z.object({
          ...sharedDevice, at: z.number(), target: z.string(),
          source: z.enum(['agent', 'router']), process: z.string().nullable(),
        }).strict()).max(12),
        deviceCount: z.number(),
      }).strict()).max(12),
      count: z.number(),
      joined: z.array(z.array(z.object(sharedDevice).strict()).length(2)).max(5),
      agentsBehind: z.array(z.object({
        agentId: z.string(), hostName: z.string().nullable(), deliveredAt: z.number(),
      }).strict()),
    }).strict(),
    agents: z.array(z.object({
      agentId: z.string(),
      hostName: z.string().nullable(),
      comparable: z.boolean(),
      historyDays: z.number(),
      newApps: z.array(z.object(dayApp).strict()),
      newAppCount: z.number(),
      smallNewApps: z.array(z.object(dayApp).strict()),
      smallNewAppCount: z.number(),
      aboveUsual: z.array(z.object({ ...dayApp, usualBytesOut: z.number() }).strict()),
      aboveUsualCount: z.number(),
    }).strict()),
  }).strict(), { bounded: false });

  // GET /api/volume-changes -- one day's amounts beside another day's. Grown
  // and shrunk are listed up to 12 each (`MAX_LISTED`) beside their count.
  const moved = { flows: z.number(), before: z.number() };
  const changedList = entry => ({
    grown: z.array(entry).max(12), grownCount: z.number(),
    shrunk: z.array(entry).max(12), shrunkCount: z.number(),
  });
  const orgMove = z.object({ org: z.string(), ...moved }).strict();
  const dayTotal = z.object({ flows: z.number(), destinations: z.number(), unknownFlows: z.number() }).strict();
  registry.declare('GET /api/volume-changes', 200, z.object({
    from: z.number(),
    to: z.number(),
    beforeFrom: z.number(),
    beforeTo: z.number(),
    router: z.object({
      comparable: z.boolean(),
      coverage: z.number(),
      beforeCoverage: z.number(),
      now: dayTotal,
      before: dayTotal,
      orgs: z.object(changedList(orgMove)).strict(),
    }).strict().nullable(),
    devices: z.object({
      startedAt: z.number().nullable(),
      comparable: z.boolean(),
      compared: z.number(),
      sharedMac: z.number(),
      ...changedList(z.object({
        mac: z.string(), ip: z.string(), name: z.string().nullable(), vendor: z.string().nullable(),
        ...moved, mover: orgMove.nullable(),
      }).strict()),
    }).strict().nullable(),
    agents: z.array(z.object({
      agentId: z.string(), hostName: z.string().nullable(), comparable: z.boolean(),
      bytesOut: z.number(), beforeBytesOut: z.number(),
    }).strict()),
    apps: z.array(z.object({
      agentId: z.string(), hostName: z.string().nullable(), processName: z.string(),
      bytesOut: z.number(), beforeBytesOut: z.number(),
    }).strict()).max(12),
  }).strict(), { bounded: false });

  // GET /api/agents/app-bytes -- per enrolled Agent, at most 10 applications
  // (`LIST_MAX_APPS`) beyond private addresses, and the private-address total.
  registry.declare('GET /api/agents/app-bytes', 200, z.object({
    days: z.number(),
    startedAt: z.number().nullable(),
    agents: z.array(z.object({
      agentId: z.string(),
      flows: z.number(),
      flowsWithBytes: z.number(),
      beyond: z.object({
        bytesOut: z.number(),
        totalApps: z.number(),
        apps: z.array(z.object({
          appIdentity: z.string(),
          processName: z.string(),
          bytesOut: z.number(),
          flows: z.number(),
        }).strict()),
      }).strict(),
      private: z.object({
        bytesOut: z.number(),
        unnamedBytesOut: z.number(),
      }).strict(),
    }).strict()),
  }).strict());

  // GET /api/agents/recent-traffic -- at most 10 applications over all Agents.
  registry.declare('GET /api/agents/recent-traffic', 200, z.object({
    from: z.number(),
    to: z.number(),
    totalApps: z.number(),
    apps: z.array(z.object({
      agentId: z.string(),
      hostName: z.string().nullable(),
      processName: z.string(),
      flows: z.number(),
      flowsWithBytes: z.number(),
      bytesIn: z.number(),
      bytesOut: z.number(),
      privateBytes: z.number(),
    }).strict()),
  }).strict());

  // GET /api/agents/app-destinations and /api/device-destinations -- whom one
  // application, or one device only a router sees, communicated with. Listed:
  // up to 20 on a threat list, one entry for all weak matches (`review`, where
  // each target carries its own evidence), and the first 40 of each order (`LIST_MAX`),
  // with up to 10 names each; `rest` adds up what is left.
  const threatMatch = z.object({
    source: z.string(), tag: z.string().nullish(), matchType: z.string(), matchValue: z.string(),
  }).passthrough().nullable();
  const evidence = z.object({
    threat: threatMatch, source: z.string().nullable(), org: z.string().nullable(), country: z.string().nullable(),
    firstAt: z.number().nullable(), lastAt: z.number(),
  }).strict().optional();
  const target = {
    evidence, host: z.string().nullable(), address: z.string(), addresses: z.number(), ports: z.array(z.number()).max(3), portCount: z.number() };
  const destination = {
    kind: z.enum(['threat', 'review', 'owner', 'private', 'special', 'unknown']),
    name: z.string().nullable(), address: z.string().nullable(), threat: threatMatch, source: z.string().nullable(),
    countries: z.array(z.string()).max(3), countryCount: z.number(), orgs: z.array(z.string()).max(12), targetCount: z.number(),
  };
  const amounts = { bytesOut: z.number(), bytesIn: z.number(), flows: z.number() };
  registry.declare('GET /api/agents/app-destinations', 200, z.object({
    agentId: z.string(), app: z.string(), hostName: z.string().nullable(),
    from: z.number(), to: z.number(), bucketMs: z.number(), recordedFrom: z.number().nullable(), silentSince: z.number().nullable(),
    total: z.object({
      ...amounts, unsized: z.number(), privateBytesOut: z.number(), privateBytesIn: z.number(),
      owners: z.number(), addresses: z.number(), newOwners: z.number().nullable(),
    }).strict(),
    previous: z.object({
      state: z.enum(['full', 'sent', 'short', 'notKept', 'silent']),
      bytesOut: z.number().nullable(), bytesIn: z.number().nullable(), flows: z.number().nullable(),
    }).strict(),
    sent: z.array(z.number()).max(40), received: z.array(z.number()).max(40),
    entries: z.array(z.object({
      ...destination, ...amounts, unsized: z.number(), firstAt: z.number(), lastAt: z.number(),
      busy: z.object({ from: z.number(), to: z.number() }).strict().nullable(), mostOfPeriod: z.boolean(),
      before: z.object(amounts).strict().nullable(), network: z.string().nullable(), deviceName: z.string().nullable(),
      targets: z.array(z.object({ ...target, ...amounts, unsized: z.number() }).strict()).max(10),
    }).strict()).max(100),
    rest: z.object({ count: z.number(), ...amounts }).strict(),
  }).strict());
  registry.declare('GET /api/device-destinations', 200, z.object({
    mac: z.string(),
    recorded: z.object({
      from: z.number(), to: z.number(), ip: z.string(), name: z.string().nullable(), vendor: z.string().nullable(),
      recordedFrom: z.number().nullable(), hasAgent: z.boolean(), sharedMac: z.boolean(),
      total: z.object({ flows: z.number(), before: z.number().nullable(), owners: z.number() }).strict(),
      previous: z.enum(['full', 'short', 'notKept']),
      entries: z.array(z.object({
        ...destination, flows: z.number().nullable(), before: z.number().nullable(), lastAt: z.number().nullable(),
        targets: z.array(z.object({ ...target, lastAt: z.number() }).strict()).max(10),
      }).strict()).max(60),
      rest: z.object({ count: z.number(), flows: z.number() }).strict(),
    }).strict().nullable(),
  }).strict());

  // GET /api/agents/inbound-probes -- per enrolled Agent, at most 20 senders
  // (`LIST_MAX_SENDERS`), with the total before that cut.
  registry.declare('GET /api/agents/inbound-probes', 200, z.object({
    days: z.number(),
    minPorts: z.number(),
    agents: z.array(z.object({
      agentId: z.string(),
      total: z.number(),
      senders: z.array(z.object({
        sourceAddress: z.string(),
        networkProtocol: z.string(),
        windows: z.number(),
        maxPorts: z.number(),
        packets: z.number(),
        firstAt: z.number(),
        lastAt: z.number(),
        localAddress: z.string().nullable(),
        samplePorts: z.array(z.number()),
      }).strict()),
    }).strict()),
  }).strict());

  // GET /api/agents/outbound-candidates -- one report per enrolled Agent that
  // shares, each at most 150 entries (`MAX_ENTRIES`).
  registry.declare('GET /api/agents/outbound-candidates', 200, z.object({
    agents: z.array(z.object({
      agentId: z.string(),
      hostName: z.string().nullable(),
      state: z.string().nullable(),
      total: z.number(),
      generatedAt: z.number(),
      receivedAt: z.number(),
      // null: an Agent from before P3-194 stage 2, which does not say.
      notesShared: z.boolean().nullable(),
      entries: z.array(z.object({
        candidateId: z.string(),
        kind: z.string(),
        day: z.number(),
        application: z.string().nullable(),
        destination: z.string().nullable(),
        bytesOut: z.number(),
        usualBytesOut: z.number().nullable(),
        answer: z.string().nullable(),
        answeredAt: z.number().nullable(),
        note: z.string().nullable(),
        // Where the answer shown was given: on the Agent or on the Hub.
        answeredOn: z.enum(['agent', 'hub']).nullable(),
      }).strict()).max(BOUNDED_ARRAY_LIMIT),
    }).strict()).max(BOUNDED_ARRAY_LIMIT),
  }).strict());

  // PUT /api/agents/outbound-candidates/:agentId/:candidateId/answer -- the
  // Agent's new answer version and when the Hub took the answer.
  registry.declare('PUT /api/agents/outbound-candidates/:agentId/:candidateId/answer', 200, z.object({
    version: z.number(),
    answeredAt: z.number(),
  }).strict());

  // GET /api/agent/outbound-candidates/answers -- the Hub's answers for this
  // Agent's listed candidates, so at most 150 (`MAX_ENTRIES`).
  registry.declare('GET /api/agent/outbound-candidates/answers', 200, z.object({
    version: z.number(),
    answers: z.array(z.object({
      candidateId: z.string(),
      answer: z.enum(['expected', 'investigate']).nullable(),
      note: z.string().nullable(),
      answeredAt: z.string(),
    }).strict()).max(BOUNDED_ARRAY_LIMIT),
  }).strict());

  // GET /api/notes -- one note per device on this network.
  registry.declare('GET /api/notes', 200, z.object({
    notes: z.union([
      z.array(z.unknown()).max(BOUNDED_ARRAY_LIMIT),
      z.record(z.string(), z.unknown()),
    ]),
  }).loose());

  // The routes this Hub actually serves, in the order the step-4 observer
  // reported them: agent ingest carries 71% of API traffic, and none of the
  // contracts declared before it were ever exercised in production.

  // POST /api/agent/ingest -- `batchAck`, a frozen object of counts.
  registry.declare('POST /api/agent/ingest', 200, z.object({
    batchId: z.string(),
    accepted: z.number(),
    duplicate: z.number(),
    rejected: z.number(),
    // Left out for being older than the Hub keeps; also counted in duplicate.
    expired: z.number().optional(),
    receivedAt: z.number(),
    replayed: z.boolean(),
    // Bumped when an answer is given on the Hub (P3-194 stage 2).
    outboundAnswersVersion: z.number().optional(),
    // Changed when a shared mute changes on the Hub (P3-216).
    notificationMutesVersion: z.number().optional(),
    requestId: z.string().optional(),
  }).loose());

  // GET /api/ai/usage/monthly -- four objects, no arrays.
  registry.declare('GET /api/ai/usage/monthly', 200, z.object({
    pricing: z.object({ approximate: z.boolean() }).loose(),
    current: z.unknown(),
    previous: z.unknown(),
  }).loose());

  // GET /api/ai/facts -- counts for two periods, plus who was collecting.
  //
  // Declared from the shape `buildAiFacts` actually returns, read by calling
  // it, not from the route's reading of it. The correction in the P2-95 spec
  // exists because #315's description claimed this was declared when it was
  // not; the gate's `undeclared: GET /api/ai/facts x15` was the evidence.
  //
  // `bounded: false`: `collection.routers` has one entry per configured
  // collection source and nothing caps it. A real Hub has a handful, but "few
  // in practice" is not a bound, and a contract that says enforced when it
  // means sampled is the thing this design refuses.
  const periodCounts = z.object({
    connections: z.number(),
    devices: z.number(),
    destinations: z.number(),
    safe: z.number(),
    warn: z.number(),
    danger: z.number(),
  }).loose();
  const factsRange = z.object({
    from: z.number(),
    to: z.number(),
    durationMs: z.number(),
  }).loose();
  registry.declare('GET /api/ai/facts', 200, z.object({
    serverTime: z.number(),
    range: factsRange,
    previousRange: factsRange,
    collection: z.object({
      health: z.string(),
      enabledCount: z.number(),
      readyCount: z.number(),
      reportedSessions: z.number(),
      // Null until a collection source has succeeded once.
      lastUpdatedAt: z.number().nullable(),
      routers: z.array(z.unknown()),
    }).loose(),
    // Null when the caller did not scope the question to one source.
    sourceScope: z.unknown().nullable(),
    current: periodCounts,
    // Null when the records do not reach back to the previous period.
    previous: periodCounts.nullable(),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // GET /api/devices -- every device this Hub knows about.
  //
  // `bounded: false`: nothing caps the list. Measured on the production Hub
  // 2026-08-29: 203 devices, comfortably under the 500-element limit -- which
  // is a count, not a bound. The route has no pagination, so a larger network
  // exceeds it and the declaration must not claim otherwise.
  //
  // The elements are `z.unknown()`. A device row carries names, notes and
  // vendor strings that several subsystems extend; pinning them here would
  // make the contract an obstacle to ordinary additions rather than a check.
  registry.declare('GET /api/devices', 200, z.object({
    devices: z.array(z.unknown()),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // GET /api/connections/summary. The busiest undeclared route on the Hub
  // (x660 in one 15-minute window, 2026-09-06). It stayed undeclared because
  // its tests called the handler directly with a stand-in `res`, never
  // through Express, so nothing reached it to check the contract -- a
  // declaration nobody exercises is what this design refuses to ship.
  // `test/unit/connections-summary-http.test.js` now mounts the router and
  // requests it over HTTP, so the shape below is checked rather than asserted.
  //
  // The keys were read off the production Hub, not off the test stub: the
  // stub answers three keys, production answers fourteen. Declaring what the
  // stub returns would have pinned a contract the real response violates.
  //
  // `bounded: false` and `unknown()` elements: every array here is a
  // projection of live traffic -- 500 destinations, 245 edges, 315 timeline
  // points in one measured response -- and their rows gain fields as
  // enrichment grows. Pinning row shapes would make the contract an obstacle
  // to ordinary additions rather than a check that the envelope holds.
  registry.declare('GET /api/connections/summary', 200, z.object({
    byDst: z.array(z.unknown()),
    byDevice: z.array(z.unknown()),
    total: z.number(),
    timelineBasis: z.enum(['observed', 'lastSeen']),
    timelineBucketMs: z.number().positive().nullable(),
    timelineScopeFallback: z.boolean(),
    serverTime: z.number(),
    cached: z.boolean(),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // GET /api/agents -- one row per enrolled agent, through `publicAgent`.
  //
  // The element is `.strict()` and that is the point: `listAgents` runs
  // `SELECT * FROM agents` and hands each row to a projection that drops
  // `tokenHash`. A column added to that table reaches the projection
  // automatically the day someone widens it, so "nothing extra came out" is
  // the property worth checking rather than a mismatch to tolerate.
  //
  // `bounded: false`: agents are enrolled one at a time by an administrator
  // and nothing caps how many. Two on this network today, which is a count.
  registry.declare('GET /api/agents', 200, z.object({
    agents: z.array(z.strictObject({
      agentId: z.string(),
      platform: z.string(),
      hostName: z.string(),
      osVersion: z.string(),
      agentVersion: z.string(),
      createdAt: z.number(),
      updatedAt: z.number(),
      lastSeenAt: z.number().nullable(),
      revokedAt: z.number().nullable(),
    })),
  }).loose(), { bounded: false });

  // GET /api/routers -- the collection sources, through `publicRouter`.
  //
  // Bounded for a reason that exists in the code rather than in practice:
  // `upsert` refuses an eleventh router, and the response says so in
  // `maxRouters`. The element is `.strict()` for the same reason as agents --
  // the record it is projected from holds `pass` and `enablePass`, and both
  // are meant to leave here as booleans or not at all.
  registry.declare('GET /api/routers', 200, z.object({
    routers: z.array(z.strictObject({
      id: z.string(),
      kind: z.string(),
      displayName: z.string(),
      hostName: z.string(),
      ip: z.string(),
      user: z.string(),
      // Yamaha only; `undefined` is dropped by JSON for every other kind.
      nat: z.union([z.string(), z.number()]).optional(),
      enabled: z.boolean(),
      passSet: z.boolean(),
      enablePassSet: z.boolean(),
      ready: z.boolean(),
      state: z.string(),
      message: z.string(),
      lastSuccessAt: z.number().nullable(),
      lastError: z.string().nullable(),
      sessionCount: z.number(),
    })).max(BOUNDED_ARRAY_LIMIT),
    maxRouters: z.number(),
    serverTime: z.number(),
    processStartedAt: z.number(),
  }).loose());

  // GET /api/agent/threat-intel -- the indicator set an agent matches against
  // locally, so that asking "is this dangerous?" never sends the address.
  //
  // One shape covers both answers. `available: false` is a Hub with no feeds
  // and is not an error: the agent has to tell "nothing found" apart from
  // "nobody looked", and the empty arrays below are what it reads.
  //
  // `bounded: false` and `unknown()` rows: about ten thousand indicators, sent
  // positionally as `[value, source, tag, confidence]`. The fourth element is
  // absent from a Hub older than P3-19.
  registry.declare('GET /api/agent/threat-intel', 200, z.object({
    schemaVersion: z.number(),
    generatedAt: z.string(),
    available: z.boolean(),
    fetchedAt: z.string().nullable().optional(),
    ips: z.array(z.unknown()),
    domains: z.array(z.unknown()),
    cidrs: z.array(z.unknown()),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // GET /api/ai/notification-config -- when the Hub is allowed to speak first.
  //
  // `automationProvider` is removed by the handler, and `z.undefined()` says
  // so rather than leaving it to a reader to notice: the field records which
  // provider the consent was given for, and answering it back would let a
  // screen show consent for a provider the user never agreed to.
  registry.declare('GET /api/ai/notification-config', 200, z.object({
    config: z.object({
      frequency: z.string(),
      destinations: z.object({}).loose(),
      rules: z.object({}).loose(),
      threat: z.object({}).loose(),
      automationConsent: z.boolean(),
      // Absent, not merely falsy: `z.never().optional()` passes when the key
      // is missing and fails the moment it is answered back.
      automationProvider: z.never().optional(),
    }).loose(),
    status: z.strictObject({
      running: z.boolean(),
      provider: z.string(),
      automationReady: z.boolean(),
      slackReady: z.boolean(),
    }),
  }).loose());

  // GET /api/config/detection-notifications -- the per-detection delivery
  // switches. Two channels each, no arrays, so this can be exact.
  const detectionChannels = z.strictObject({
    slack: z.boolean().optional(),
    history: z.boolean().optional(),
  });
  registry.declare('GET /api/config/detection-notifications', 200, z.object({
    config: z.strictObject({
      threat: detectionChannels,
      newDevice: detectionChannels,
      lanScan: detectionChannels,
      agentSilent: detectionChannels,
      kevMatch: detectionChannels,
      routerFirmware: detectionChannels,
      outboundChange: detectionChannels,
      relayService: detectionChannels.extend({ ignored: z.array(z.string()) }),
      routerExposure: detectionChannels,
      decoyPort: detectionChannels,
      cloudMetadata: detectionChannels,
      hubSignIn: detectionChannels.extend({ newPlace: z.boolean() }),
      routerLogin: detectionChannels,
    }),
    relayServices: z.array(z.string()),
  }).loose());

  // GET /api/notification-mutes -- at most 50 active and 50 ended made here,
  // and 50 from each Agent that shares its own.
  const muteSubject = z.strictObject({
    kind: z.enum(['threat', 'cloud_metadata', 'decoy_port', 'lan_scan']),
    mac: z.string().nullable(),
    address: z.string().nullable(),
    label: z.string().nullable(),
    program: z.string().nullable(),
    destination: z.string().nullable(),
    destinationLabel: z.string().nullable(),
    agentId: z.string().nullable(),
    ports: z.array(z.number()),
    scan: z.string().nullable(),
  });
  // Whether the notices of the Agent's computer stop too; null when that
  // computer does not share its mutes.
  const muteComputer = z.strictObject({ name: z.string().nullable(), stops: z.boolean() }).nullable();
  // The destination's name in that computer's records, when it is another one.
  const muteSeenAs = z.string().nullable();
  const mute = z.strictObject({
    id: z.string(),
    subject: muteSubject,
    note: z.string(),
    mutedAt: z.number(),
    expiresAt: z.number(),
    removedAt: z.number().nullable(),
    held: z.number(),
    lastHeldAt: z.number().nullable(),
    active: z.boolean(),
    endedAt: z.number().nullable(),
    madeOn: z.enum(['hub', 'agent']),
    computer: muteComputer,
    destinationSeenAs: muteSeenAs,
  });
  registry.declare('GET /api/notification-mutes', 200, z.strictObject({
    active: z.array(mute), ended: z.array(mute), dayChoices: z.array(z.number()),
  }));
  registry.declare('GET /api/notification-mutes/candidate', 200, z.strictObject({
    subject: muteSubject, mutedUntil: z.number().nullable(), computer: muteComputer, destinationSeenAs: muteSeenAs,
  }));

  // GET /api/vuln-watch -- KEV catalogue state, router firmware and the
  // quiet-device check (P3-201..P3-203). Read-only; the router list is as
  // long as the configured routers (capped by MAX_ROUTERS).
  registry.declare('GET /api/vuln-watch', 200, z.object({
    kev: z.object({
      catalogVersion: z.string().nullable(),
      dateReleased: z.string().nullable(),
      count: z.number(),
      lastSuccessAt: z.number().nullable(),
      lastAttemptAt: z.number().nullable(),
      lastError: z.string().nullable(),
      url: z.string(),
    }).loose(),
    routers: z.array(z.object({
      id: z.string(),
      name: z.string(),
      kind: z.string(),
      supported: z.boolean(),
      firmware: z.object({ model: z.string().nullable(), version: z.string() }).loose().nullable(),
      readAt: z.number().nullable(),
      error: z.string().nullable(),
      evaluation: z.object({
        kind: z.string(),
        verdict: z.enum(['affected', 'none-in-table', 'check-with-vendor']),
      }).loose().nullable(),
      // What the settings leave open to the outside (P3-207); null for a kind
      // of router this is not read from.
      exposure: z.object({
        readAt: z.number().nullable(),
        error: z.string().nullable(),
        reading: z.object({
          entries: z.array(z.object({
            id: z.string(),
            kind: z.enum(['port', 'host', 'default', 'vpn']),
            protocol: z.string().nullable(),
            outsidePort: z.string().nullable(),
            insideAddress: z.string().nullable(),
            insidePort: z.string().nullable(),
            insideName: z.string().nullable(),
            sensitive: z.boolean(),
            filtered: z.boolean().nullable(),
          })).max(BOUNDED_ARRAY_LIMIT),
          entryCount: z.number(),
          services: z.array(z.object({
            service: z.string(), restricted: z.boolean().nullable(), filtered: z.boolean().nullable(),
          })).max(BOUNDED_ARRAY_LIMIT),
          upnp: z.boolean(),
          behindNat: z.boolean().nullable(),
        }).nullable(),
      }).nullable(),
    }).loose()).max(BOUNDED_ARRAY_LIMIT),
    advisoryTable: z.object({ checkedAt: z.string(), vendorUrl: z.string() }),
    quietDevices: z.object({ lastCheckedWindow: z.number().nullable(), checkedThrough: z.number().nullable() }),
  }).loose());

  // GET /api/beacons -- suspected beaconing, one row per destination.
  //
  // `bounded: false` and `unknown()` rows: `getBeacons` is `SELECT * FROM
  // beacons` with no limit, and the columns grow as the detector learns to
  // record more about why it flagged something.
  //
  // It reached production undeclared while its tests checked six different
  // rejections and never once asked for the list: 400 is answered by the
  // envelope contract, so a route can look thoroughly tested and still have
  // no success response anybody has seen.
  registry.declare('GET /api/beacons', 200, z.object({
    beacons: z.array(z.unknown()),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // The four routes that were still undeclared on 2026-09-06 because no test
  // reached them over HTTP. `test/unit/undeclared-routes-http.test.js` mounts
  // each router and requests them, so these are checked rather than asserted.

  // GET /api/connections -- the paged connection list.
  //
  // `bounded: false`: the handler clamps `limit`, but the clamp is a page size
  // rather than a bound on the collection, and a caller walks it with
  // `offset`. `unknown()` rows for the same reason as `/api/devices`: a
  // connection row gains fields as enrichment grows.
  registry.declare('GET /api/connections', 200, z.object({
    connections: z.array(z.unknown()),
    total: z.number(),
    limit: z.number(),
    offset: z.number(),
    serverTime: z.number(),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // GET /api/connections/threat-counts -- three counts and a clock. No arrays,
  // so this can be exact.
  registry.declare('GET /api/connections/threat-counts', 200, z.object({
    safe: z.number(),
    warn: z.number(),
    danger: z.number(),
    serverTime: z.number(),
  }).loose());

  // GET /api/ai/notification-events -- what the Hub decided to say, and when.
  //
  // `bounded: false`: the route takes a `limit` and passes it to the store; a
  // caller may ask for more than the 500-element limit this file calls bounded.
  registry.declare('GET /api/ai/notification-events', 200, z.object({
    events: z.array(z.unknown()),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // GET /api/ai/conversations -- stored AI conversations and what they cost in
  // storage. `listConversations` takes a default limit of 100 and nothing
  // caps a caller's history, so this stays unbounded.
  registry.declare('GET /api/ai/conversations', 200, z.object({
    conversations: z.array(z.unknown()),
    storage: z.unknown(),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  // Responses that project a secret down to a fact about it. These are the
  // ones worth refusing rather than merely counting: `clientSecretSet` and
  // `keySet` exist so a credential is never sent, and an extra key here is a
  // leak rather than a mismatch. `.strict()` on purpose -- everywhere else
  // additions are allowed, because there they are additions.

  // GET /api/auth/security-config -- OIDC settings with the secret reduced to
  // a boolean by the handler.
  registry.declare('GET /api/auth/security-config', 200, z.object({
    oidc: z.strictObject({
      enabled: z.boolean(),
      provider: z.string(),
      clientId: z.string(),
      clientSecretSet: z.boolean(),
      allowedEmails: z.array(z.string()).max(BOUNDED_ARRAY_LIMIT),
      allowedDomains: z.array(z.string()).max(BOUNDED_ARRAY_LIMIT),
    }),
    sessionTtlDays: z.number(),
    trustedProxyConfigured: z.boolean(),
    warnings: z.array(z.string()).max(BOUNDED_ARRAY_LIMIT),
  }).strict());

  // GET /api/auth/two-step -- whether the second sign-in step is on, and how
  // many backup codes are left. The key and the code hashes stay behind.
  registry.declare('GET /api/auth/two-step', 200, z.object({
    enabled: z.boolean(),
    enabledAt: z.number().nullable(),
    backupCodesLeft: z.number(),
    backupCodesTotal: z.number(),
  }).strict());

  // GET /api/config/ai -- every provider key reduced to `keySet`.
  registry.declare('GET /api/config/ai', 200, z.object({
    provider: z.string(),
    models: z.record(z.string(), z.string()),
    ollamaEndpoint: z.string(),
    region: z.string(),
    guardrail: z.object({}).loose(),
    providers: z.record(z.string(), z.strictObject({
      keySet: z.boolean(),
      consented: z.boolean().optional(),
      appTraffic: z.boolean().optional(),
    })),
    selectedModelPricing: z.unknown().optional(),
  }).strict());

  // GET /api/config/slack -- the bot token reduced to `tokenSet` by
  // `notifier.getConfig`. `.strict()` because the token is the whole reason
  // this projection exists.
  registry.declare('GET /api/config/slack', 200, z.object({
    config: z.strictObject({
      enabled: z.boolean(),
      userId: z.string(),
      displayName: z.string(),
      cooldownMinutes: z.number(),
      tokenSet: z.boolean(),
    }),
  }).strict());

  // GET /api/ai/conversations/:id -- one stored conversation and its messages.
  //
  // `bounded: false` and `unknown()` rows: a conversation grows a message per
  // turn and nothing trims it while it is open, so the count is a measurement
  // rather than a limit. The rows are `SELECT *` from `ai_conversations` and
  // `ai_messages`, and pinning them here would make the contract an obstacle
  // to ordinary schema growth rather than a check that the envelope holds.
  registry.declare('GET /api/ai/conversations/:id', 200, z.object({
    conversation: z.object({ conversationId: z.string() }).loose(),
    messages: z.array(z.unknown()),
  }).loose(), { bounded: false, arrayElementsObserved: true });

  return registry;
}

module.exports = { agentCapabilities, auditEvent, createRegistry, errorEnvelope };
