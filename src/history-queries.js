// Read/query side of connection history. The caller retains DB ownership.
'use strict';

const { BUCKET_MS: FOLDED_WINDOW_MS } = require('./connection-buckets');
const { createDestinationLabels } = require('./destination-labels');
const { pollGaps } = require('./router-poll-windows');
const { countryLikeSql } = require('./special-use-address');

const SORT_COL_SQL = {
  lastSeen: 'lastSeen',
  src: 'src',
  dst: 'dstHost, dst',
  dport: 'dport',
  proto: 'proto',
  country: 'country',
  org: 'org',
};

function escapeLikeValue(value) {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function makeLikePat(mode, value) {
  const escaped = escapeLikeValue(value);
  if (mode === 'startsWith') return escaped + '%';
  if (mode === 'endsWith') return '%' + escaped;
  return '%' + escaped + '%';
}

function buildFilterConditions(filters) {
  const conditions = [];
  const params = [];
  if (filters.src?.value) {
    if (filters.src.mode === 'exact') {
      conditions.push('src = ?');
      params.push(filters.src.value);
    } else {
      const pattern = makeLikePat(filters.src.mode, filters.src.value);
      conditions.push("(src LIKE ? ESCAPE '\\' OR srcDnsName LIKE ? ESCAPE '\\' OR srcMdnsName LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern, pattern);
    }
  }
  for (const column of ['dst', 'dport', 'proto', 'country', 'org']) {
    if (!filters[column]?.value) continue;
    const pattern = makeLikePat(filters[column].mode, filters[column].value);
    if (column === 'country') {
      // What the column shows: LAN, loopback or CGNAT for those
      // destinations, otherwise the country (P3-174).
      const country = countryLikeSql('dst', "COALESCE(country, '')", pattern);
      conditions.push(country.sql);
      params.push(...country.params);
      continue;
    }
    if (column === 'dst') conditions.push("(dst LIKE ? ESCAPE '\\' OR dstHost LIKE ? ESCAPE '\\')");
    else if (column === 'dport') conditions.push("CAST(dport AS TEXT) LIKE ? ESCAPE '\\'");
    else conditions.push(`${column} LIKE ? ESCAPE '\\'`);
    params.push(pattern);
    if (column === 'dst') params.push(pattern);
  }
  if (filters.srcMac?.value) {
    conditions.push('srcMac = ?');
    params.push(filters.srcMac.value);
  }
  return { conditions, params };
}

function sourceScopeCondition(scope, alias = 'connections') {
  if (!scope) return { condition: null, params: [] };
  if (scope.sourceKind === 'router') {
    return {
      condition: `EXISTS (
        SELECT 1 FROM connection_observations scoped_o
        WHERE scoped_o.src = ${alias}.src AND scoped_o.dst = ${alias}.dst
          AND scoped_o.dport = ${alias}.dport AND scoped_o.proto = ${alias}.proto
          AND scoped_o.routerId = ?
      )`,
      params: [scope.sourceId],
    };
  }
  if (scope.sourceKind === 'agent') return { condition: null, params: [] };
  throw new TypeError('Unsupported source scope');
}

// `connection_buckets` arrives with schema 25. A Hub that has not migrated yet
// still has to draw something, so its absence is a fact to check rather than
// an error to throw.
//
// Asked every time on purpose. The answer was cached in a module variable
// first, which is wrong the moment the process opens a different database --
// a restore from backup does exactly that, and so does every test after the
// first. One lookup in sqlite_master beside the eight queries this summary
// already runs is not the thing to save.
function hasConnectionBuckets(db) {
  return !!db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connection_buckets'"
  ).get();
}

// Where the record begins, and where it begins covering everything.
//
// Before `routerFrom` only the Agents' own observations exist -- they carry
// their times, so they can be counted for the past, while router-observed
// flows cannot. A line drawn there is the traffic the Agents saw, not
// everything that left the network, and the screen has to say so.
// Where the app attribution switches from hourly rows to the daily rollup.
//
// The daily table cannot answer for part of a day exactly: a flow seen at 09:00
// and again at 23:00 is one row spanning both, so a window inside that day
// matches it where the hourly rows would not. Below two days the hourly query
// costs 23 to 496 ms and is exact, so it keeps it. Above, the hourly query was
// measured at 826 ms for two days and 1,609 ms for fourteen -- on the loop that
// serves the UI -- against 179 and 343 ms from the rollup, for answers that
// were identical at every range tried (P3-150).
const DAILY_APPS_FROM_MS = 2 * 24 * 60 * 60 * 1000;

function hasAgentAppDaily(db) {
  try {
    return !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_app_daily'"
    ).get();
  } catch { return false; }
}

function connectionBucketCoverage(db) {
  try {
    const row = db.prepare(`
      SELECT MIN(bucketStart) AS oldest,
             MIN(CASE WHEN source = 'router' THEN bucketStart END) AS oldestRouter
      FROM connection_buckets
    `).get();
    return { from: row?.oldest ?? null, routerFrom: row?.oldestRouter ?? null };
  } catch {
    return { from: null, routerFrom: null };
  }
}

// The agent-only half of an agent-scoped source: the agent's observations no
// router flow accounts for, grouped per flow. `rangeSql` bounds the
// observations and takes its parameters after the agent id.
// One row per flow of an Agent's observations that no router row was linked to.
// `condition` follows the Agent's own.
function groupedObservationsSql(condition, { from = 'agent_observations o', agent = 'o.agentId = ?' } = {}) {
  return `SELECT
        MAX(o.agentId) AS agentId,
        o.localAddress AS src, o.remoteAddress AS dst, o.remotePort AS dport,
        LOWER(o.networkProtocol) AS proto, MAX(NULLIF(o.localPort, 0)) AS sport,
        MIN(o.firstObservedAt) AS firstSeen, MAX(o.lastObservedAt) AS lastSeen,
        MAX(o.processName) AS process, MAX(o.processId) AS pid
      FROM ${from}
      WHERE ${agent}
        ${condition}
        AND NOT EXISTS (
          SELECT 1 FROM connection_agent_observations link
          WHERE link.agentId = o.agentId AND link.observationId = o.observationId
        )
      GROUP BY o.localAddress, o.remoteAddress, o.remotePort, LOWER(o.networkProtocol)`;
}

// The same flows in the columns of `connections`, with the name, owner and
// place a router row for the same address may have. Looked up once per flow
// and not once per observation: 870,000 of those took 5.2 s on the production
// Hub on 2026-12-29, against 3.9 s this way.
function asConnectionsSql(groupedSql) {
  return `SELECT
        g.src, g.dst, g.dport, g.proto, g.sport,
        NULL AS ttl, NULL AS srcMac, NULL AS srcVendor,
        NULL AS srcDnsName, NULL AS srcMdnsName, ac.dstHost AS dstHost,
        ac.country AS country, ac.org AS org,
        ac.lat AS lat, ac.lon AS lon, ac.city AS city,
        g.firstSeen, g.lastSeen,
        a.hostName AS agentHost, g.process, g.pid
      FROM (${groupedSql}) g
      JOIN agents a ON a.agentId = g.agentId
      LEFT JOIN connections ac
        ON ac.src = g.src AND ac.dst = g.dst AND ac.dport = g.dport AND ac.proto = UPPER(g.proto)`;
}

function agentOnlyFlowsSql(rangeSql) {
  return asConnectionsSql(groupedObservationsSql(rangeSql));
}

function scopedConnectionsCte(agentOnlySql) {
  return `WITH scoped_connections AS (
      SELECT c.*
      FROM connections c
      WHERE EXISTS (
        SELECT 1 FROM connection_agent_observations scoped_a
        WHERE scoped_a.src = c.src AND scoped_a.dst = c.dst
          AND scoped_a.dport = c.dport AND scoped_a.proto = c.proto
          AND scoped_a.agentId = ?
      )
      UNION ALL
      ${agentOnlySql}
    )`;
}

function observationRange(from, to) {
  return {
    sql: `${from == null ? '' : ' AND o.lastObservedAt >= ?'}${to == null ? '' : ' AND o.lastObservedAt <= ?'}`,
    params: [from, to].filter(value => value != null),
  };
}

function connectionSource(scope, alias = 'c', { from = null, to = null } = {}) {
  if (scope?.sourceKind !== 'agent') {
    return { cte: '', from: `connections ${alias}`, params: [] };
  }
  // Bound Agent-only rows before GROUP BY so short views use the time index
  // instead of rebuilding the Agent's complete retained history per query.
  const range = observationRange(from, to);
  return {
    cte: scopedConnectionsCte(agentOnlyFlowsSql(range.sql)),
    from: `scoped_connections ${alias}`,
    params: [scope.sourceId, scope.sourceId, ...range.params],
  };
}

// Opening the connection log with an agent selected sends four requests at
// once (the page, its total, the summary, the threat counts), and each built
// the agent-only half above from scratch. On the production Hub on 2026-10-01
// that was 444,056 of a Mac's 470,874 observations in seven days, grouped into
// 6,937 flows, 2.3 s each time -- on the thread that answers every request, so
// one look at the log stopped the Hub for about ten seconds (P3-184).
//
// The grouped rows are now built once into a temporary table on the history
// connection and shared by the requests that follow within a minute. The
// table starts at `from` rounded down to the minute, so it holds a little more
// than any one request asked for; each query still filters on its own exact
// `from`, so the same flows come back. A flow's firstSeen can come out up to a
// minute earlier than an exact build would give -- the only difference.
//
// A window with an end is shared only between requests for exactly the same
// `from` and `to`: from a wider table, a flow observed on both sides of `to`
// would take its later lastSeen and could be filtered out. The log sends one
// for a chosen period, and with a threat filter reads it 1,000 rows at a time.
// Building the rows again for each read took 9.8 s for one computer's 24 hours
// on the production Hub on 2026-12-29, against 2.5 s without an end (P3-216).
const AGENT_ONLY_FLOWS_QUANTUM_MS = 60_000;
const AGENT_ONLY_FLOWS_TTL_MS = 60_000;
const AGENT_ONLY_FLOWS_MAX_TABLES = 8;

// Without an end, the table above is made from a base that is kept longer and
// only brought up to date. A week of one computer is 0.8 to 1.9 million
// observations and took 4 to 12 s to group, and a screen showing a week asks
// every two minutes, so the minute's table was never there to be used again
// (production Hub, 2026-12-29). Reading the last two minutes takes 2 ms.
//
// Every column is a minimum or a maximum, so adding an observation twice
// changes nothing. What can leave a flow is handled by name in `topUp`.
//
// The base starts where it was built, and is dropped once the asked-for start
// has moved on by a twenty-fourth of the period, or an hour. So a flow's
// firstSeen can come out that much early; which flows are there is exact,
// because each query still filters on its own `from`.
const AGENT_FLOW_BASE_MAX_AGE_MS = 60 * 60_000;
const AGENT_FLOW_BASE_AGE_SHARE = 24;
// A closing report changes the row its opening made, and is found by when the
// flow ended. This is the room for one that arrives late, or from a computer
// whose clock is behind. One later still waits for the next base.
const AGENT_FLOW_LATE_MS = 10 * 60_000;

// Except for a chosen period, the browser sends no upper bound: every rolling
// range is `from = now - N` with `to` left null. That makes the time filter one-sided, and SQLite
// then drops the time index and drives from whichever index serves the GROUP
// BY instead -- scanning the whole table to answer a question about the last
// hour.
//
// Measured on the production Hub 2026-09-20, a one-hour summary:
//
//   SCAN connections USING INDEX idx_dst              746.1 ms
//   SEARCH connections USING INDEX idx_lastSeen        19.0 ms
//
// and the cost did not move with the range -- 750 ms for an hour, 765 ms for a
// day -- which is what "not filtering by time" looks like from outside.
//
// The bound below cannot exclude a row: no lastSeen can exceed the largest
// integer JavaScript can represent, and the row counts are identical with and
// without it. It exists only so the planner sees a range it can search.
const OPEN_ENDED_LAST_SEEN = Number.MAX_SAFE_INTEGER;

// What the summary calls a destination: its organisation, name or address.
const MAP_TARGET_SQL = "COALESCE(NULLIF(org, ''), NULLIF(dstHost, ''), dst)";

/**
 * The time conditions for a query, always two-sided when there is a lower
 * bound. Same rows as before; a plan that can use the time index.
 */
function timeRangeConditions(from, to) {
  const conditions = [];
  const params = [];
  if (from != null) {
    conditions.push('lastSeen >= ?');
    params.push(from);
    conditions.push('lastSeen <= ?');
    params.push(to != null ? to : OPEN_ENDED_LAST_SEEN);
  } else if (to != null) {
    conditions.push('lastSeen <= ?');
    params.push(to);
  }
  return { conditions, params };
}

function buildWhereAndParams(from, to, filterConditions, sourceScope = null, alias = 'connections') {
  const conditions = [];
  const params = [];
  const timeRange = timeRangeConditions(from, to);
  conditions.push(...timeRange.conditions);
  params.push(...timeRange.params);
  conditions.push(...filterConditions.conditions);
  params.push(...filterConditions.params);
  const scoped = sourceScopeCondition(sourceScope, alias);
  if (scoped.condition) conditions.push(scoped.condition);
  params.push(...scoped.params);
  return {
    where: conditions.length ? ' WHERE ' + conditions.join(' AND ') : '',
    params,
  };
}

function createHistoryQueries({
  getDb,
  getDbPath,
  Database,
  connectionReadColumns,
  hydrateConnectionRows,
  normalizeObservedBy,
  compatibilitySource,
  summarizeAppGroups,
  onSummaryTiming = null,
  // Names for the destinations a chart draws, kept between renders. One per
  // set of queries, because it is about one database.
  destinationLabels = createDestinationLabels(),
  now = Date.now,
}) {
  // Per connection: temporary tables vanish when the connection closes (a
  // restore reopens it), so the bookkeeping has to go with it.
  const agentOnlyTables = new WeakMap();
  let agentOnlyTableSeq = 0;

  function sharedAgentOnlyFlows(db, agentId, from, to) {
    let tables = agentOnlyTables.get(db);
    if (!tables) { tables = new Map(); agentOnlyTables.set(db, tables); }
    const at = now();
    for (const [key, entry] of tables) {
      if (at - entry.builtAt >= AGENT_ONLY_FLOWS_TTL_MS) {
        db.exec(`DROP TABLE IF EXISTS temp.${entry.name}`);
        tables.delete(key);
      }
    }
    const start = from == null || to != null
      ? from : Math.floor(from / AGENT_ONLY_FLOWS_QUANTUM_MS) * AGENT_ONLY_FLOWS_QUANTUM_MS;
    const key = `${agentId}|${start}|${to}`;
    const found = tables.get(key);
    if (found) return found.name;
    while (tables.size >= AGENT_ONLY_FLOWS_MAX_TABLES) {
      const [oldestKey, oldest] = tables.entries().next().value;
      db.exec(`DROP TABLE IF EXISTS temp.${oldest.name}`);
      tables.delete(oldestKey);
    }
    const name = `agent_only_flows_${++agentOnlyTableSeq}`;
    if (to != null) {
      const range = observationRange(start, to);
      db.prepare(`CREATE TEMP TABLE ${name} AS ${agentOnlyFlowsSql(range.sql)}`).run(agentId, ...range.params);
    } else {
      const base = flowBase(db, agentId, start);
      db.prepare(`CREATE TEMP TABLE ${name} AS ${asConnectionsSql(`SELECT * FROM temp.${base.name} WHERE lastSeen >= ?`)}`)
        .run(start ?? 0);
    }
    tables.set(key, { name, builtAt: at });
    return name;
  }

  const flowBases = new WeakMap();
  const newestRowids = db => db.prepare(`SELECT
      (SELECT COALESCE(MAX(rowid), 0) FROM agent_observations) AS observation,
      (SELECT COALESCE(MAX(rowid), 0) FROM connection_agent_observations) AS link`).get();

  /** Adds flows to a base; a flow already there keeps its extremes. */
  function mergeFlows(db, base, groupedSql, params) {
    db.prepare(`INSERT INTO temp.${base.name} SELECT * FROM (${groupedSql}) WHERE true
      ON CONFLICT(src, dst, dport, proto) DO UPDATE SET
        sport = COALESCE(MAX(sport, excluded.sport), sport, excluded.sport),
        firstSeen = MIN(firstSeen, excluded.firstSeen), lastSeen = MAX(lastSeen, excluded.lastSeen),
        process = MAX(process, excluded.process), pid = MAX(pid, excluded.pid)`).run(...params);
  }

  function buildBase(db, agentId, start) {
    const base = {
      name: `agent_flow_base_${++agentOnlyTableSeq}`, agentId, start, builtAt: now(), syncedAt: now(), rowids: newestRowids(db),
    };
    const range = observationRange(start, null);
    db.exec(`CREATE TEMP TABLE ${base.name} (
      agentId TEXT, src TEXT, dst TEXT, dport INTEGER, proto TEXT, sport INTEGER,
      firstSeen INTEGER, lastSeen INTEGER, process TEXT, pid INTEGER,
      PRIMARY KEY (src, dst, dport, proto)
    ) WITHOUT ROWID`);
    try {
      db.prepare(`INSERT INTO temp.${base.name} ${groupedObservationsSql(range.sql)}`).run(agentId, ...range.params);
    } catch (error) {
      db.exec(`DROP TABLE IF EXISTS temp.${base.name}`);
      throw error;
    }
    return base;
  }

  /** What was written since the base was last read, and nothing else. */
  function topUp(db, base) {
    const { agentId, start } = base;
    const at = now();
    const rowids = newestRowids(db);
    const since = start ?? 0;
    const changedSince = Math.max(since, base.syncedAt - AGENT_FLOW_LATE_MS);
    // Newly arrived, however old: a computer sends what it kept while away.
    mergeFlows(db, base, groupedObservationsSql('AND o.rowid > ? AND o.lastObservedAt >= ?', {
      from: 'agent_observations o NOT INDEXED',
    }), [agentId, base.rowids.observation, since]);
    // Changed in place by a closing report.
    mergeFlows(db, base, groupedObservationsSql('AND o.lastObservedAt >= ?'),
      [agentId, changedSince]);
    // Two things take an observation out of a flow, and that flow is read again:
    // it was linked to a router row, where it is counted now, or it was opened
    // before it had a local address and its closing report gave it one.
    const left = db.prepare(`SELECT o.localAddress AS src, o.remoteAddress AS dst, o.remotePort AS dport,
        LOWER(o.networkProtocol) AS proto
      FROM connection_agent_observations link NOT INDEXED
      CROSS JOIN agent_observations o ON o.agentId = link.agentId AND o.observationId = link.observationId
      WHERE link.rowid > ? AND link.agentId = ?
      UNION
      SELECT held.src, held.dst, held.dport, held.proto
      FROM (SELECT DISTINCT remoteAddress, remotePort, LOWER(networkProtocol) AS proto
        FROM agent_observations WHERE agentId = ? AND lastObservedAt >= ? AND +rowid <= ?) closed
      CROSS JOIN temp.${base.name} held ON held.src IN ('0.0.0.0', '::', '')
        AND held.dst = closed.remoteAddress AND held.dport = closed.remotePort AND held.proto = closed.proto`)
      .all(base.rowids.link, agentId, agentId, changedSince, base.rowids.observation);
    const drop = db.prepare(`DELETE FROM temp.${base.name} WHERE src = ? AND dst = ? AND dport = ? AND proto = ?`);
    for (const { src, dst, dport, proto } of left) {
      drop.run(src, dst, dport, proto);
      mergeFlows(db, base, groupedObservationsSql(`AND o.localAddress = ? AND o.remoteAddress = ? AND o.remotePort = ?
        AND LOWER(o.networkProtocol) = ? AND +o.lastObservedAt >= ?`), [agentId, src, dst, dport, proto, since]);
    }
    base.rowids = rowids;
    base.syncedAt = at;
  }

  /** A base that reaches back to `start` and is up to date. */
  function flowBase(db, agentId, start) {
    let bases = flowBases.get(db);
    if (!bases) { bases = new Set(); flowBases.set(db, bases); }
    const forget = base => { db.exec(`DROP TABLE IF EXISTS temp.${base.name}`); bases.delete(base); };
    const at = now();
    for (const base of [...bases]) if (at - base.builtAt >= AGENT_FLOW_BASE_MAX_AGE_MS) forget(base);
    const slack = start == null ? 0
      : Math.min(AGENT_FLOW_BASE_MAX_AGE_MS, Math.max(0, at - start) / AGENT_FLOW_BASE_AGE_SHARE);
    let base = [...bases].find(kept => kept.agentId === agentId
      && (start == null ? kept.start == null : kept.start != null && kept.start <= start && start - kept.start <= slack));
    if (base) {
      const newest = newestRowids(db);
      // Rows are only ever added at the end, unless the table was made anew.
      if (newest.observation < base.rowids.observation || newest.link < base.rowids.link) {
        forget(base);
        base = null;
      }
    }
    if (base) {
      try {
        topUp(db, base);
      } catch (error) {
        forget(base);           // half brought up to date is worse than none
        throw error;
      }
      return base;
    }
    while (bases.size >= AGENT_ONLY_FLOWS_MAX_TABLES) forget(bases.values().next().value);
    base = buildBase(db, agentId, start);
    bases.add(base);
    return base;
  }

  function scopedSource(scope, alias = 'c', range = {}) {
    const db = getDb();
    if (scope?.sourceKind !== 'agent' || !db) {
      return connectionSource(scope, alias, range);
    }
    const table = sharedAgentOnlyFlows(db, scope.sourceId, range.from ?? null, range.to ?? null);
    return {
      cte: scopedConnectionsCte(`SELECT * FROM temp.${table}`),
      from: `scoped_connections ${alias}`,
      params: [scope.sourceId],
    };
  }

  function queryByTimeRange(from, to, { sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return [];
    const { where, params } = buildWhereAndParams(from, to, { conditions: [], params: [] }, sourceScope, 'c');
    const source = scopedSource(sourceScope, 'c', { from, to });
    return hydrateConnectionRows(db.prepare(
      `${source.cte} SELECT ${connectionReadColumns('c')} FROM ${source.from}${where} ORDER BY c.lastSeen DESC`
    ).all(...source.params, ...params));
  }

  function queryByTimeRangePaged(from, to, limit, offset, { sort = 'lastSeen', sortDir = 'desc', filters = {}, sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return [];
    const sortSql = SORT_COL_SQL[sort] || 'lastSeen';
    const direction = sortDir === 'asc' ? 'ASC' : 'DESC';
    const { where, params } = buildWhereAndParams(from, to, buildFilterConditions(filters), sourceScope, 'c');
    const orderClause = sortSql.split(',').map(column => `${column.trim()} ${direction}`).join(', ');
    const source = scopedSource(sourceScope, 'c', { from, to });
    const sql = `${source.cte} SELECT ${connectionReadColumns('c')} FROM ${source.from}${where} ORDER BY ${orderClause}`;
    if (limit == null) return hydrateConnectionRows(db.prepare(sql).all(...source.params, ...params));
    return hydrateConnectionRows(db.prepare(`${sql} LIMIT ? OFFSET ?`).all(...source.params, ...params, limit, offset));
  }

  function countByTimeRange(from, to, { filters = {}, sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return 0;
    const { where, params } = buildWhereAndParams(from, to, buildFilterConditions(filters), sourceScope, 'c');
    const source = scopedSource(sourceScope, 'c', { from, to });
    return db.prepare(`${source.cte} SELECT COUNT(*) AS cnt FROM ${source.from}${where}`)
      .get(...source.params, ...params)?.cnt || 0;
  }

  function countFactsByTimeRange(from, to, { sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return { connections: 0, devices: 0, destinations: 0 };
    const { where, params } = buildWhereAndParams(from, to, { conditions: [], params: [] }, sourceScope, 'c');
    const source = scopedSource(sourceScope, 'c', { from, to });
    const row = db.prepare(`${source.cte}
      SELECT COUNT(*) AS connections,
             COUNT(DISTINCT COALESCE(NULLIF(srcMac, ''), src)) AS devices,
             COUNT(DISTINCT dst) AS destinations
      FROM ${source.from}${where}
    `).get(...source.params, ...params) || {};
    return {
      connections: row.connections || 0,
      devices: row.devices || 0,
      destinations: row.destinations || 0,
    };
  }

  /**
   * Whether the records go back to `from`. An Agent's are kept for seven days,
   * so the seven days before those are all but empty, and comparing with them
   * reported a hundred and fifty times as many connections.
   */
  function recordsReachBackTo(from, _to = null, { sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return false;
    const { first } = sourceScope?.sourceKind === 'agent'
      ? db.prepare('SELECT MIN(lastObservedAt) AS first FROM agent_observations WHERE agentId = ?').get(sourceScope.sourceId)
      : db.prepare('SELECT MIN(lastSeen) AS first FROM connections').get();
    return first != null && first <= from;
  }

  function createConnectionExportReader(from, to, { sourceScope = null } = {}) {
    const db = getDb();
    const dbPath = getDbPath();
    if (!db || dbPath === ':memory:') {
      return {
        countByTimeRange: () => countByTimeRange(from, to, { sourceScope }),
        queryByTimeRangePaged: (_from, _to, limit, offset, opts) =>
          queryByTimeRangePaged(from, to, limit, offset, { ...opts, sourceScope }),
        close() {},
      };
    }

    const snapshotDb = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      snapshotDb.pragma('query_only = ON');
      snapshotDb.exec('BEGIN');
      const { where, params } = buildWhereAndParams(from, to, { conditions: [], params: [] }, sourceScope, 'c');
      // Not the shared rows: they are a temporary table of the other connection.
      const source = connectionSource(sourceScope, 'c', { from, to });
      const count = snapshotDb.prepare(`${source.cte} SELECT COUNT(*) AS cnt FROM ${source.from}${where}`)
        .get(...source.params, ...params)?.cnt || 0;
      const pageStatement = snapshotDb.prepare(
        `${source.cte} SELECT ${connectionReadColumns('c')} FROM ${source.from}${where}
         ORDER BY c.lastSeen DESC LIMIT ? OFFSET ?`
      );
      let closed = false;
      return {
        countByTimeRange: () => count,
        queryByTimeRangePaged: (_from, _to, limit, offset) =>
          hydrateConnectionRows(pageStatement.all(...source.params, ...params, limit, offset)),
        close() {
          if (closed) return;
          closed = true;
          try { snapshotDb.exec('ROLLBACK'); } catch {}
          try { snapshotDb.close(); } catch {}
        },
      };
    } catch (error) {
      try { snapshotDb.exec('ROLLBACK'); } catch {}
      try { snapshotDb.close(); } catch {}
      throw error;
    }
  }

  /**
   * Destinations only an Agent saw, which no unscoped query reaches.
   *
   * `connectionSource()` unions Agent observations in only when a caller asks
   * for one Agent by id. Everything unscoped reads `connections` alone -- and
   * threat notification is unscoped, so the one path by which a person learns
   * a destination matched a feed has never looked at Agent-only traffic.
   *
   * Measured on the Hub 2026-08-26: 229,826 of 408,301 observations had no
   * correlated `connections` row, on a Hub that has a router. With no router
   * it is all of them.
   *
   * Bounded by time, like the scoped union beside it: this is asked on a
   * schedule over a recent window, not over the whole retained history.
   */
  function groupAgentOnlyDstByTimeRange(from, to) {
    const db = getDb();
    if (!db) return [];
    // No `dstHost`: the Agent keeps destination names on the Mac and never
    // sends one (P3-14, fixed by a test). The Hub can match these by address
    // only, and saying so here is better than a column that is always null.
    return db.prepare(`
      SELECT o.remoteAddress AS dst, COUNT(*) AS cnt
      FROM agents a
      CROSS JOIN agent_observations AS o INDEXED BY idx_agent_observations_time
      WHERE o.agentId = a.agentId
        AND o.lastObservedAt >= ? AND o.lastObservedAt <= ?
        AND NOT EXISTS (
          SELECT 1 FROM connection_agent_observations link
          WHERE link.agentId = o.agentId AND link.observationId = o.observationId
        )
      GROUP BY o.remoteAddress
    `).all(from, to).map((row) => ({ ...row, dstHost: null }));
  }

  function groupDstByTimeRange(from, to, { filters = {}, sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return [];
    const { where, params } = buildWhereAndParams(from, to, buildFilterConditions(filters), sourceScope, 'c');
    const source = scopedSource(sourceScope, 'c', { from, to });
    return db.prepare(
      `${source.cte} SELECT dst, MAX(dstHost) AS dstHost, COUNT(*) AS cnt FROM ${source.from}${where} GROUP BY dst`
    ).all(...source.params, ...params);
  }

  function groupServiceByTimeRange(from, to, { sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return [];
    const { where, params } = buildWhereAndParams(from, to, { conditions: [], params: [] }, sourceScope, 'c');
    const source = scopedSource(sourceScope, 'c', { from, to });
    return db.prepare(
      `${source.cte} SELECT dport, proto, COUNT(*) AS count FROM ${source.from}${where}
       GROUP BY dport, proto ORDER BY count DESC LIMIT 20`
    ).all(...source.params, ...params);
  }

  // Where the summary's map puts a given (small) set of destination IPs: the
  // same grouping as `byLocation`, so a row of one can be found in the other.
  function groupLocationsForDsts(from, to, dsts, { src = null, sourceScope = null } = {}) {
    const db = getDb();
    if (!db || !Array.isArray(dsts) || dsts.length === 0) return [];
    const capped = dsts.slice(0, 500);
    const time = timeRangeConditions(from, to);
    const scoped = sourceScopeCondition(sourceScope, 'c');
    const conditions = [
      ...time.conditions, `dst IN (${capped.map(() => '?').join(',')})`,
      'lat IS NOT NULL', 'lon IS NOT NULL',
    ];
    const params = [...time.params, ...capped];
    if (src != null) { conditions.push('src = ?'); params.push(src); }
    if (scoped.condition) conditions.push(scoped.condition);
    params.push(...scoped.params);
    const source = scopedSource(sourceScope, 'c', { from, to });
    return db.prepare(
      `${source.cte} SELECT DISTINCT ${MAP_TARGET_SQL} AS key, lat, lon
       FROM ${source.from} WHERE ${conditions.join(' AND ')}`
    ).all(...source.params, ...params);
  }

  // Which source devices contacted a given (small) set of destination IPs.
  // Used by the AI context to link devices to threat destinations. Bounded by
  // both the destination list size and a hard row cap so it never scans wide.
  function groupSrcForDstsByTimeRange(from, to, dsts, { sourceScope = null } = {}) {
    const db = getDb();
    if (!db || !Array.isArray(dsts) || dsts.length === 0) return [];
    const capped = dsts.slice(0, 50);
    const placeholders = capped.map(() => '?').join(',');
    const conditions = [];
    const params = [];
    const timeRange = timeRangeConditions(from, to);
    conditions.push(...timeRange.conditions);
    params.push(...timeRange.params);
    conditions.push(`dst IN (${placeholders})`);
    params.push(...capped);
    const scoped = sourceScopeCondition(sourceScope, 'c');
    if (scoped.condition) conditions.push(scoped.condition);
    params.push(...scoped.params);
    const where = ' WHERE ' + conditions.join(' AND ');
    const source = scopedSource(sourceScope, 'c', { from, to });
    return db.prepare(
      `${source.cte} SELECT dst, src,
              MAX(srcDnsName) AS srcDnsName,
              MAX(srcMdnsName) AS srcMdnsName,
              MAX(srcMac) AS srcMac,
              COUNT(*) AS cnt
       FROM ${source.from}${where}
       GROUP BY dst, src ORDER BY cnt DESC LIMIT 200`
    ).all(...source.params, ...params);
  }

  // Bounded source-device summary for AI context. Keep this separate from the
  // full graph summary so a manual AI request does not run its heavier queries.
  function groupSrcByTimeRange(from, to, limit = 30, { sourceScope = null } = {}) {
    const db = getDb();
    if (!db) return [];
    const cappedLimit = Math.max(1, Math.min(100, Number(limit) || 30));
    const { where, params } = buildWhereAndParams(from, to, { conditions: [], params: [] }, sourceScope, 'c');
    const source = scopedSource(sourceScope, 'c', { from, to });
    return db.prepare(
      `${source.cte} SELECT src,
              MAX(srcMac) AS srcMac,
              MAX(srcVendor) AS srcVendor,
              MAX(srcDnsName) AS srcDnsName,
              MAX(srcMdnsName) AS srcMdnsName,
              COUNT(*) AS count,
              MIN(firstSeen) AS firstSeen,
              MAX(lastSeen) AS lastSeen
       FROM ${source.from}${where}
       GROUP BY src ORDER BY count DESC LIMIT ?`
    ).all(...source.params, ...params, cappedLimit);
  }

  function listSourceDeviceKeys(sourceScope) {
    const db = getDb();
    if (!db || !sourceScope) return [];
    // The device list wants two columns: which addresses this source has seen,
    // and the MAC if a router also saw the flow. Asking connectionSource() for
    // them made an Agent scope rebuild the Agent's entire retained history --
    // the UNION branch synthesises a connection row per uncorrelated flow,
    // with six aggregates and a LEFT JOIN over 1.3 million observations -- and
    // it cannot use the time index, because this question has no time range.
    //
    // Measured on the production Hub 2026-09-20: 10,123 ms, for 32 pairs.
    // GET /api/devices runs it whenever the scope changes, and better-sqlite3
    // is synchronous, so choosing an Agent froze the Hub for everyone. Asked
    // directly, the same 32 pairs come back in 517 ms.
    if (sourceScope.sourceKind === 'agent') {
      return db.prepare(`
        SELECT DISTINCT c.src, c.srcMac
        FROM connections c
        WHERE EXISTS (
          SELECT 1 FROM connection_agent_observations link
          WHERE link.src = c.src AND link.dst = c.dst
            AND link.dport = c.dport AND link.proto = c.proto
            AND link.agentId = ?
        )
        UNION
        -- Flows only the Agent saw. No router observed them, so no MAC, which
        -- is what the synthesised rows carried for these anyway.
        SELECT DISTINCT o.localAddress AS src, NULL AS srcMac
        FROM agent_observations o
        WHERE o.agentId = ?
      `).all(sourceScope.sourceId, sourceScope.sourceId);
    }
    const source = scopedSource(sourceScope);
    const scoped = sourceScopeCondition(sourceScope, 'c');
    const where = scoped.condition ? ` WHERE ${scoped.condition}` : '';
    return db.prepare(
      `${source.cte} SELECT DISTINCT c.src, c.srcMac FROM ${source.from}${where}`
    ).all(...source.params, ...scoped.params);
  }

  function summarizeByTimeRange(from, to, { src = null, buckets = 60, sourceScope = null, timelineSource = 'observed' } = {}) {
    const startedAt = process.hrtime.bigint();
    const timings = {};
    const timed = (name, operation) => {
      const start = process.hrtime.bigint();
      const result = operation();
      timings[name] = Number(process.hrtime.bigint() - start) / 1e6;
      return result;
    };
    const db = getDb();
    if (!db) return {
      byDst: [],
      byDevice: [],
      timelineBasis: timelineSource === 'lastSeen' ? 'lastSeen' : 'observed',
      timelineBucketMs: null,
      timelineScopeFallback: false,
    };
    const source = scopedSource(sourceScope, 'connections', { from, to });
    const conditions = [];
    const params = [];
    const timeRange = timeRangeConditions(from, to);
    conditions.push(...timeRange.conditions);
    params.push(...timeRange.params);
    if (src != null) { conditions.push('src = ?'); params.push(src); }
    const scoped = sourceScopeCondition(sourceScope, 'connections');
    if (scoped.condition) conditions.push(scoped.condition);
    params.push(...scoped.params);
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    const targetExpr = MAP_TARGET_SQL;
    const countRow = timed('range', () => db.prepare(
      `${source.cte} SELECT COUNT(*) AS total, MIN(lastSeen) AS minLastSeen, MAX(lastSeen) AS maxLastSeen
       FROM ${source.from}${where}`
    ).get(...source.params, ...params) || {});
    const total = countRow.total || 0;
    const rangeFrom = from ?? countRow.minLastSeen ?? Date.now();
    const rangeTo = to ?? countRow.maxLastSeen ?? Date.now();
    // Drawn from the folded windows when nothing narrows the question -- see
    // the timeline query below for why the scoped path cannot use them.
    const useBuckets = timelineSource !== 'lastSeen'
      && !sourceScope && src == null && hasConnectionBuckets(db);

    // The chart covers what the record covers, which is not always what was
    // asked for.
    //
    // It ends at the last window that closed: the one in progress is still
    // collecting, and drawn anyway it is a bar at nearly nothing on the
    // right-hand edge of every chart, which reads as traffic having just
    // stopped. A five-minute view asks for a period shorter than one window,
    // so it is widened to that window rather than left empty.
    //
    // It starts where the record starts. Asked for fourteen days with seven
    // days recorded, drawing the whole period put 29 empty bars of 60 on the
    // left -- a flat line at zero for half the chart, which says there was no
    // traffic rather than that nobody was looking. The screen says what is
    // missing in words instead, and the bars show the part that was measured.
    const lastClosedWindow = Math.floor(Date.now() / FOLDED_WINDOW_MS) * FOLDED_WINDOW_MS - FOLDED_WINDOW_MS;
    const oldestRecorded = useBuckets ? connectionBucketCoverage(db).from : null;
    const timelineTo = useBuckets ? Math.min(rangeTo, lastClosedWindow) : rangeTo;
    const timelineFrom = useBuckets
      ? Math.min(Math.max(rangeFrom, oldestRecorded ?? rangeFrom), timelineTo)
      : rangeFrom;

    let bucketCount = Math.max(1, Math.min(240, Number(buckets) || 60));
    let bucketMs = Math.max(1, (Math.max(timelineTo, timelineFrom + 1) - timelineFrom) / bucketCount);

    // Never finer than the record. Traffic is folded into five-minute windows,
    // so asking for a two-and-a-half-minute bar means every second bar has
    // nothing to hold -- measured on a Hub, 31 of 60 bars came back empty and
    // the chart drew a row of spikes with zero between each pair. The values
    // were right; the shape was a lie about when traffic stopped.
    //
    // Always a whole number of windows, at every zoom. A bar that is not one
    // holds four windows sometimes and five others: measured over a day, that
    // alone swung neighbouring bars between 7,270 and 11,130 with no change in
    // traffic. The ripple is the bar width beating against the window width,
    // and it reads exactly like a rhythm in the network.
    if (useBuckets) {
      // The nearest whole number of windows, not the next one up. Six hours at
      // sixty bars asks for six minutes: rounding up gave ten-minute bars and
      // threw away half the detail the record actually holds, when five-minute
      // bars fit it exactly.
      bucketMs = Math.max(FOLDED_WINDOW_MS, Math.round(bucketMs / FOLDED_WINDOW_MS) * FOLDED_WINDOW_MS);
      // One bar per window, inclusive of the newest: `rangeTo` is a window's
      // start, and that window occupies a whole bar of its own.
      bucketCount = Math.max(1,
        Math.floor((Math.max(timelineTo, timelineFrom) - timelineFrom) / bucketMs) + 1);
    }

    const byDst = timed('destinations', () => db.prepare(
      `${source.cte} SELECT dst, dstHost, country, org,
              COUNT(*) AS count, MIN(firstSeen) AS firstSeen, MAX(lastSeen) AS lastSeen
       FROM ${source.from}${where}
       GROUP BY dst ORDER BY count DESC LIMIT 500`
    ).all(...source.params, ...params));
    const byDevice = timed('devices', () => db.prepare(
      `${source.cte} SELECT src, MAX(srcMac) AS srcMac, MAX(srcVendor) AS srcVendor,
              MAX(srcDnsName) AS srcDnsName, MAX(srcMdnsName) AS srcMdnsName,
              COUNT(*) AS count, MIN(firstSeen) AS firstSeen, MAX(lastSeen) AS lastSeen
       FROM ${source.from}${where}
       GROUP BY src ORDER BY count DESC LIMIT 200`
    ).all(...source.params, ...params));
    const deviceObservations = timed('observations', () => db.prepare(`
      ${source.cte}${source.cte ? ',' : 'WITH'} filtered_connections AS (SELECT * FROM ${source.from}${where})
      SELECT c.src, GROUP_CONCAT(DISTINCT o.routerId) AS observedByCsv
      FROM filtered_connections c
      JOIN connection_observations o
        ON o.src = c.src AND o.dst = c.dst AND o.dport = c.dport AND o.proto = c.proto
      GROUP BY c.src
    `).all(...source.params, ...params));
    const observationsByDevice = new Map(deviceObservations.map(row => [row.src, normalizeObservedBy(row.observedByCsv)]));
    for (const row of byDevice) {
      row.observedBy = observationsByDevice.get(row.src) || [];
      row.sources = compatibilitySource(row.observedBy);
    }
    const byTarget = timed('targets', () => db.prepare(
      `${source.cte} SELECT ${targetExpr} AS key, ${targetExpr} AS label,
              COUNT(*) AS count, MIN(firstSeen) AS firstSeen, MAX(lastSeen) AS lastSeen
       FROM ${source.from}${where}
       GROUP BY key ORDER BY count DESC LIMIT 1000`
    ).all(...source.params, ...params));
    const byEdge = timed('edges', () => db.prepare(
      `${source.cte} SELECT src, ${targetExpr} AS key,
              COUNT(*) AS count, MIN(firstSeen) AS firstSeen, MAX(lastSeen) AS lastSeen
       FROM ${source.from}${where}
       GROUP BY src, key ORDER BY count DESC LIMIT 3000`
    ).all(...source.params, ...params));
    const locationLimit = 500;
    const locationFilter = `${where}${where ? ' AND' : ' WHERE'} lat IS NOT NULL AND lon IS NOT NULL`;
    const byLocation = timed('locations', () => db.prepare(
      `${source.cte} SELECT ${targetExpr} AS key, ${targetExpr} AS org,
              country, city, lat, lon,
              COUNT(*) AS totalSessions, COUNT(DISTINCT src) AS srcCount,
              MAX(ttl) AS maxTtl, MIN(firstSeen) AS firstSeen, MAX(lastSeen) AS lastSeen,
              COUNT(*) OVER () AS totalGroups,
              SUM(COUNT(*)) OVER () AS allLocationSessions
       FROM ${source.from}${locationFilter}
       GROUP BY key, lat, lon ORDER BY totalSessions DESC LIMIT ?`
    ).all(...source.params, ...params, locationLimit));
    const locationTotalSessions = byLocation[0]?.allLocationSessions || 0;
    const locationShownSessions = byLocation.reduce((sum, row) => sum + (row.totalSessions || 0), 0);
    const locationTotalGroups = byLocation[0]?.totalGroups || 0;
    for (const row of byLocation) {
      delete row.totalGroups;
      delete row.allLocationSessions;
    }
    const appRows = timed('applications', () => {
      const hourFrom = Math.floor(rangeFrom / 3_600_000) * 3_600_000;
      const hourTo = Math.floor(rangeTo / 3_600_000) * 3_600_000;
      if (sourceScope?.sourceKind === 'router') {
        return db.prepare(`
          ${source.cte}${source.cte ? ',' : 'WITH'} filtered_connections AS (
            SELECT src, dst, dport, proto, dstHost
            FROM ${source.from}${where}
          ), identified_apps AS (
            SELECT fc.src, fc.dst, fc.dport, UPPER(fc.proto) AS proto,
              o.agentId, COALESCE(NULLIF(o.bundleId, ''), o.processName) AS appIdentity,
              MAX(o.processName) AS app
            FROM filtered_connections fc
            JOIN connection_agent_observations link
              ON link.src = fc.src AND link.dst = fc.dst
                AND link.dport = fc.dport AND link.proto = UPPER(fc.proto)
            JOIN agent_observations o
              ON o.agentId = link.agentId AND o.observationId = link.observationId
            WHERE o.lastObservedAt >= ? AND o.firstObservedAt <= ?
            GROUP BY fc.src, fc.dst, fc.dport, UPPER(fc.proto),
              o.agentId, COALESCE(NULLIF(o.bundleId, ''), o.processName)
          ), identified_connections AS (
            SELECT src, dst, dport, proto FROM identified_apps
            GROUP BY src, dst, dport, proto
          ), app_groups AS (
            SELECT app, 'agent' AS attribution,
              NULL AS dport, NULL AS proto, NULL AS dstHost, COUNT(*) AS count
            FROM identified_apps GROUP BY app
            UNION ALL
            SELECT NULL, 'inferred', fc.dport, fc.proto,
              COALESCE(NULLIF(fc.dstHost, ''), fc.dst), COUNT(*)
            FROM filtered_connections fc
            LEFT JOIN identified_connections ia
              ON ia.src = fc.src AND ia.dst = fc.dst
                AND ia.dport = fc.dport AND ia.proto = UPPER(fc.proto)
            WHERE ia.src IS NULL
            GROUP BY fc.dport, fc.proto, COALESCE(NULLIF(fc.dstHost, ''), fc.dst)
          ) SELECT * FROM app_groups ORDER BY count DESC
        `).all(...source.params, ...params, rangeFrom, rangeTo);
      }

      // Long periods read the daily rollup; short ones stay on the hourly rows,
      // which are exact within the hour -- see DAILY_APPS_FROM_MS.
      const useDaily = (rangeTo - rangeFrom) >= DAILY_APPS_FROM_MS && hasAgentAppDaily(db);
      const rollupTable = useDaily ? 'agent_app_daily' : 'agent_app_hourly';
      const bucketColumn = useDaily ? 'dayStart' : 'hourStart';
      const bucketFrom = useDaily
        ? Math.floor(rangeFrom / 86_400_000) * 86_400_000
        : hourFrom;
      const bucketTo = useDaily
        ? Math.floor(rangeTo / 86_400_000) * 86_400_000
        : hourTo;
      const rollupFilters = [
        `h.${bucketColumn} >= ?`, `h.${bucketColumn} <= ?`,
        'h.lastObservedAt >= ?', 'h.firstObservedAt <= ?',
      ];
      const rollupParams = [bucketFrom, bucketTo, rangeFrom, rangeTo];
      if (sourceScope?.sourceKind === 'agent') {
        rollupFilters.push('h.agentId = ?');
        rollupParams.push(sourceScope.sourceId);
      }
      if (src != null) {
        rollupFilters.push('h.localAddress = ?');
        rollupParams.push(src);
      }
      const fallback = sourceScope?.sourceKind === 'agent' ? '' : `
        UNION ALL
        SELECT NULL, 'inferred', fc.dport, fc.proto,
          COALESCE(NULLIF(fc.dstHost, ''), fc.dst), COUNT(*)
        FROM filtered_connections fc
        LEFT JOIN identified_connections ia
          ON ia.src = fc.src AND ia.dst = fc.dst
            AND ia.dport = fc.dport AND ia.proto = UPPER(fc.proto)
        WHERE ia.src IS NULL
        GROUP BY fc.dport, fc.proto, COALESCE(NULLIF(fc.dstHost, ''), fc.dst)`;
      const filteredCte = sourceScope?.sourceKind === 'agent' ? '' : `
        filtered_connections AS (
          SELECT src, dst, dport, proto, dstHost FROM ${source.from}${where}
        ),`;
      const prefix = sourceScope?.sourceKind === 'agent' ? 'WITH' : `${source.cte}${source.cte ? ',' : 'WITH'}`;
      const statement = db.prepare(`
        ${prefix} ${filteredCte} identified_apps AS (
          SELECT h.localAddress AS src, h.remoteAddress AS dst,
            h.remotePort AS dport, UPPER(h.networkProtocol) AS proto,
            h.agentId, h.appIdentity, MAX(h.processName) AS app
          FROM ${rollupTable} h
          WHERE ${rollupFilters.join(' AND ')}
          GROUP BY h.localAddress, h.remoteAddress, h.remotePort,
            UPPER(h.networkProtocol), h.agentId, h.appIdentity
        ), identified_connections AS (
          SELECT src, dst, dport, proto FROM identified_apps
          GROUP BY src, dst, dport, proto
        ), app_groups AS (
          SELECT app, 'agent' AS attribution,
            NULL AS dport, NULL AS proto, NULL AS dstHost, COUNT(*) AS count
          FROM identified_apps GROUP BY app
          ${fallback}
        ) SELECT * FROM app_groups ORDER BY count DESC
      `);
      const selectedParams = sourceScope?.sourceKind === 'agent'
        ? []
        : [...source.params, ...params];
      return statement.all(...selectedParams, ...rollupParams);
    });
    // What the chart used to do was bucket `connections` by lastSeen. That
    // table keeps one row per flow and moves lastSeen every time the flow is
    // seen again, so the answer was "when did each flow stop" -- everything
    // still running piles into the newest bucket and the curve can only slope
    // upward. Measured on one Hub, six hours rose from 156 to 1,115 with no
    // change in traffic (P3-155).
    //
    // `connection_buckets` holds each window counted from evidence that records
    // a time: the router half folded in the seconds after the window closed,
    // the agent half from the observation times the Agents keep. The two are
    // stored separately and summed here. The label is resolved here rather
    // than at fold time because `org` and `dstHost` arrive later from
    // enrichment.
    //
    // The scoped path is left on the old query on purpose: the fold is not
    // per-source, so it cannot answer "this Agent only". A wrong answer to a
    // narrower question is worse than the same answer as before.
    // `lastSeen` restores the original chart on request: it buckets flows by
    // their last sighting, which slopes upward on its own, but it reaches back
    // as far as `connections` does. A Hub whose observed record has only just
    // started may prefer the familiar shape to a short one (P3-155).
    const timeline = timed('timeline', () => (useBuckets
      ? (() => {
        // Counted by destination first, named afterwards. Naming inside the
        // query made SQLite group all of `connections` to answer for the few
        // thousand destinations on screen.
        const counted = db.prepare(
          `SELECT b.dst AS dst,
                  MIN(?, MAX(0, CAST((b.bucketStart - ?) / ? AS INTEGER))) AS bucket,
                  SUM(b.flows) AS count
           FROM connection_buckets b
           -- Inclusive at the top: a bucket covers [start, start + width), and
           -- rangeTo is often exactly the newest bucket's start (it defaults to
           -- the newest lastSeen). Excluding it dropped the most recent window,
           -- which is the one being looked at.
           WHERE b.bucketStart >= ? AND b.bucketStart <= ?
           GROUP BY dst, bucket`
        ).all(bucketCount - 1, timelineFrom, bucketMs, timelineFrom, timelineTo);

        const labels = destinationLabels.resolve(db, [...new Set(counted.map(r => r.dst))]);
        const folded = new Map();
        for (const row of counted) {
          const key = labels.get(row.dst) || row.dst;
          const at = folded.get(key) || (folded.set(key, new Map()), folded.get(key));
          at.set(row.bucket, (at.get(row.bucket) || 0) + row.count);
        }
        const out = [];
        for (const [key, byBucket] of folded) {
          for (const [bucket, count] of byBucket) out.push({ key, bucket, count });
        }
        // The old query ordered by bucket then size, and callers read it in
        // that order.
        out.sort((a, b) => a.bucket - b.bucket || b.count - a.count);
        return out;
      })()
      : db.prepare(
        `${source.cte} SELECT ${targetExpr} AS key,
                CASE
                  WHEN lastSeen < ? THEN 0
                  WHEN lastSeen >= ? THEN ?
                  ELSE CAST((lastSeen - ?) / ? AS INTEGER)
                END AS bucket,
                COUNT(*) AS count
         FROM ${source.from}${where}
         GROUP BY key, bucket ORDER BY bucket ASC, count DESC`
      ).all(...source.params, rangeFrom, rangeTo, bucketCount - 1, rangeFrom, bucketMs, ...params)));

    // Where the record begins, and where it begins covering everything. A
    // range reaching past either has to say so rather than let the reader take
    // a partial record for a complete one.
    const coverage = useBuckets ? connectionBucketCoverage(db) : { from: null, routerFrom: null };
    const recordedFrom = coverage.from;
    const timelineFullFrom = coverage.routerFrom;
    const result = {
      byDst,
      byDevice,
      byTarget,
      byEdge,
      byLocation,
      mapCoverage: {
        limit: locationLimit,
        totalGroups: locationTotalGroups,
        shownGroups: byLocation.length,
        totalSessions: locationTotalSessions,
        shownSessions: locationShownSessions,
        percent: locationTotalSessions ? (locationShownSessions / locationTotalSessions) * 100 : 0,
        capped: locationTotalGroups > byLocation.length,
      },
      appGroups: summarizeAppGroups(appRows),
      timelineFrom: recordedFrom,
      timelineFullFrom,
      // What the bars actually span, which the chart draws its axis from.
      timelineRange: { from: timelineFrom, to: timelineTo },
      // Windows in which no router answered. A bar there would say "nothing
      // was sent" about a stretch the record knows nothing about, which is
      // what a user read off the chart of a machine that had been down
      // (P3-157). Only reported for the folded chart: the last-seen
      // projection is not a record of windows, so it has no windows to miss.
      monitoringGaps: useBuckets
        ? timed('monitoringGaps', () => pollGaps(db, { from: timelineFrom, to: timelineTo }))
        : [],
      // The browser must not infer semantics from the shape of the values.
      // A scoped question cannot use the all-source folded record, so it
      // intentionally falls back to the legacy last-seen projection.
      timelineBasis: useBuckets ? 'observed' : 'lastSeen',
      timelineBucketMs: bucketMs,
      timelineScopeFallback: timelineSource !== 'lastSeen' && (sourceScope != null || src != null),
      timeline,
      total,
      buckets: bucketCount,
      from: rangeFrom,
      to: rangeTo,
    };
    timings.total = Number(process.hrtime.bigint() - startedAt) / 1e6;
    if (onSummaryTiming) onSummaryTiming({ ...timings });
    return result;
  }

  // Returns devices/destinations that appeared for the first time during [from, to].
  // Both queries group the whole connection table (1.7-2.1 s on a Hub with
  // 627,000 rows), so the route reads this on the read thread (P3-190).
  // "New" = the global MIN(firstSeen) across all history falls within the window.
  function queryNewNodes(from, to) {
    const db = getDb();
    if (!db) return { deviceCount: 0, destinationCount: 0, newDevices: [], newDestinations: [] };
    if (from == null || to == null) return { deviceCount: 0, destinationCount: 0, newDevices: [], newDestinations: [] };
    // Two steps (P3-190). Which sources and destinations first appeared in the
    // window is answered from (src, firstSeen) / (dst, firstSeen) alone when
    // those indexes exist (history-indexes.js); the descriptive columns are
    // then read only for the few that did, instead of for all 627,000 rows.
    const firstSeen = column => db.prepare(
      `SELECT ${column} AS key, MIN(firstSeen) AS firstSeen
       FROM connections GROUP BY ${column}
       HAVING MIN(firstSeen) >= ? AND MIN(firstSeen) <= ?
       ORDER BY firstSeen DESC`
    ).all(from, to);
    // The row the source was first seen on, as the single grouped query
    // returned it: SQLite takes bare columns from the MIN(firstSeen) row.
    const deviceRow = db.prepare(
      `SELECT src, srcMac, srcVendor, srcDnsName, srcMdnsName, firstSeen
       FROM connections WHERE src = ? ORDER BY firstSeen ASC LIMIT 1`
    );
    const destinationRow = db.prepare(
      `SELECT dst, MAX(dstHost) AS dstHost, MAX(country) AS country, MAX(org) AS org,
              MIN(firstSeen) AS firstSeen
       FROM connections WHERE dst = ?`
    );
    const newDevices = firstSeen('src').map(({ key }) => deviceRow.get(key));
    const newDestinations = firstSeen('dst').map(({ key }) => destinationRow.get(key));
    return {
      deviceCount: newDevices.length,
      destinationCount: newDestinations.length,
      newDevices,
      newDestinations,
    };
  }


  return {
    queryByTimeRange,
    queryByTimeRangePaged,
    countByTimeRange,
    countFactsByTimeRange,
    createConnectionExportReader,
    groupAgentOnlyDstByTimeRange,
    groupDstByTimeRange,
    groupLocationsForDsts,
    groupServiceByTimeRange,
    groupSrcForDstsByTimeRange,
    groupSrcByTimeRange,
    listSourceDeviceKeys,
    queryNewNodes,
    summarizeByTimeRange,
    recordsReachBackTo,
  };
}

module.exports = {
  createHistoryQueries,
  buildFilterConditions,
  buildWhereAndParams,
  escapeLikeValue,
  makeLikePat,
  connectionSource,
  sourceScopeCondition,
};
