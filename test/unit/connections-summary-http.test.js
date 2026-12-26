'use strict';

// GET /api/connections/summary went undeclared because its tests called the
// handler directly with a stand-in `res`, so nothing ever reached it through
// Express and a declaration could not be verified. Production named it the
// busiest undeclared route (x660 in one 15-minute window, 2026-09-06).
//
// This exercises it over real HTTP so the response contract can be declared
// against something that is actually checked.

const assert = require('node:assert/strict');
const http = require('node:http');
const { describe, it, before, after } = require('node:test');
const express = require('express');

const connectionsRoutes = require('../../src/routes/connections');

// Shaped after what the production Hub actually answers, not after the
// minimum the route needs to run. A stub that returns less than production
// would let a contract pass here and fail there -- `total` comes from
// summarizeByTimeRange, so leaving it out of the stub hid it from the
// contract entirely.
function historyStub() {
  return {
    queryByTimeRange: () => [],
    queryByTimeRangePaged: () => [],
    countByTimeRange: () => 0,
    summarizeByTimeRange: () => ({
      byDst: [{ dst: '198.51.100.10', dstHost: 'example.test', count: 5 }],
      byDevice: [{ src: '203.0.113.20', count: 5 }],
      byTarget: [{ key: 'Example Org', label: 'Example Org', count: 5 }],
      byEdge: [{ src: '203.0.113.20', key: 'Example Org', count: 5 }],
      byLocation: [{ key: 'Example Org', country: 'JP', count: 5 }],
      mapCoverage: { placed: 5, unplaced: 0 },
      appGroups: [{ app: 'curl', count: 5, attribution: 'agent' }],
      timeline: [{ key: 'Example Org', bucket: 0, count: 5 }],
      timelineBasis: 'observed',
      timelineBucketMs: 300_000,
      timelineScopeFallback: false,
      total: 5,
      buckets: 60,
      from: 0,
      to: 1,
    }),
  };
}

describe('GET /api/connections/summary over HTTP', () => {
  let server;
  let base;

  before(async () => {
    const app = express();
    app.use('/api', connectionsRoutes({
      requireAdmin: (_req, _res, next) => next(),
      history: historyStub(),
    }));
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => new Promise(resolve => {
    // Node's fetch pool can keep the test connection alive after the last
    // assertion. Close it explicitly so this HTTP contract test cannot hold
    // the whole unit suite open.
    server.closeAllConnections?.();
    server.close(resolve);
  }));

  it('answers 200 with a JSON body', async () => {
    const response = await fetch(`${base}/api/connections/summary`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
  });

  it('carries byDst, byDevice and serverTime', async () => {
    const body = await (await fetch(`${base}/api/connections/summary`)).json();
    assert.ok(Array.isArray(body.byDst), 'byDst should be an array');
    assert.ok(Array.isArray(body.byDevice), 'byDevice should be an array');
    assert.equal(typeof body.serverTime, 'number');
    assert.equal(body.timelineBasis, 'observed');
    assert.equal(body.timelineBucketMs, 300_000);
    assert.equal(body.timelineScopeFallback, false);
  });

  // The reason the declaration was withheld: a contract nobody exercises is
  // not a check. This asserts the response satisfies the declared shape when
  // it travels through Express, not just when a test calls the function.
  it('satisfies the declared response contract', async () => {
    const { createRegistry } = require('../../src/response-contracts');
    const contract = createRegistry().lookup('GET /api/connections/summary', 200);
    assert.ok(contract, 'GET /api/connections/summary should now be declared');
    const body = await (await fetch(`${base}/api/connections/summary`)).json();
    const result = contract.schema.safeParse(body);
    assert.ok(
      result.success,
      `response does not match the contract: ${JSON.stringify(result.error?.issues?.slice(0, 3))}`
    );
  });
});

describe('GET /api/connections/summary marks threats on the map', () => {
  const place = (key, lat, extra = {}) => ({ key, org: key, lat, lon: 10, totalSessions: 2, ...extra });

  async function summary({ threatIntel, groupDst, locations, query = '' }) {
    const calls = [];
    const app = express();
    app.use('/api', connectionsRoutes({
      requireAdmin: (_req, _res, next) => next(),
      threatIntel,
      history: {
        ...historyStub(),
        summarizeByTimeRange: () => ({
          ...historyStub().summarizeByTimeRange(),
          byLocation: [place('Bad', 1), place('Bad', 2), place('Good', 1)],
        }),
        groupDstByTimeRange: (...args) => { calls.push(['dst', ...args]); return groupDst(); },
        groupLocationsForDsts: (...args) => { calls.push(['places', ...args]); return locations; },
      },
    }));
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/connections/summary${query}`);
      return { status: res.status, body: await res.json(), calls };
    } finally {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  }
  const matcher = verdicts => ({ matchThreatIntel: dst => verdicts[dst] || null });
  // The read cache is shared by the module: a period of its own for each case.
  let from = 1_000_000_000_000;
  const period = () => `?from=${from += 7 * 86_400_000}&to=${from + 3_600_000}&threatPlaces=1`;

  it('marks only the place a listed destination was at', async () => {
    const { body, calls } = await summary({
      query: period(),
      threatIntel: matcher({ '203.0.113.1': { confidence: 'high' } }),
      groupDst: () => [{ dst: '203.0.113.1', dstHost: null, cnt: 1 }, { dst: '203.0.113.2', dstHost: null, cnt: 1 }],
      locations: [{ key: 'Bad', lat: 2, lon: 10 }],
    });
    assert.deepEqual(body.byLocation.map(p => p.threat === true), [false, true, false]);
    assert.deepEqual(calls[1][3], ['203.0.113.1']);
  });

  it('leaves low confidence matches unmarked, and asks for no places then', async () => {
    const { body, calls } = await summary({
      query: period(),
      threatIntel: matcher({ '203.0.113.1': { confidence: 'low' } }),
      groupDst: () => [{ dst: '203.0.113.1', dstHost: null, cnt: 1 }],
      locations: [],
    });
    assert.ok(body.byLocation.every(p => p.threat === undefined));
    assert.equal(calls.length, 1);
  });

  it('keeps to the selected device', async () => {
    const { calls } = await summary({
      query: `${period()}&src=192.0.2.10`,
      threatIntel: matcher({ '203.0.113.1': { confidence: 'high' } }),
      groupDst: () => [{ dst: '203.0.113.1', dstHost: null, cnt: 1 }],
      locations: [],
    });
    assert.deepEqual(calls[0][3].filters, { src: { mode: 'exact', value: '192.0.2.10' } });
    assert.equal(calls[1][4].src, '192.0.2.10');
  });

  it('does not look for threats unless the map asks', async () => {
    const { calls } = await summary({
      query: period().replace('&threatPlaces=1', ''),
      threatIntel: matcher({}), groupDst: () => [], locations: [],
    });
    assert.equal(calls.length, 0);
  });

  it('still answers when the threats cannot be read', async () => {
    const { status, body } = await summary({
      query: period(),
      threatIntel: matcher({}),
      groupDst: () => { throw new Error('busy'); },
      locations: [],
    });
    assert.equal(status, 200);
    assert.equal(body.byLocation.length, 3);
  });
});

describe('matching a long list of destinations lets other requests in', () => {
  const groups = Array.from({ length: 1700 }, (_, i) => ({ dst: `198.51.${i >> 8}.${i & 255}`, dstHost: null, cnt: 2 }));

  for (const [path, check] of [
    ['summary?threatPlaces=1&', body => assert.equal(body.total, 0)],
    ['threat-counts?', body => assert.deepEqual([body.safe, body.warn, body.danger], [3396, 2, 2])],
    ['threat-connections?', body => assert.deepEqual(body.threats.map(t => t.dst), ['198.51.0.0', '198.51.6.163'])],
  ]) {
    it(`GET /api/connections/${path.split('?')[0]}`, async () => {
      let matched = 0;
      let matchedWhenOthersRan = null;
      const app = express();
      app.use('/api', connectionsRoutes({
        requireAdmin: (_req, _res, next) => next(),
        threatIntel: {
          matchThreatIntel(dst) {
            if (++matched === 1) setImmediate(() => { matchedWhenOthersRan = matched; });
            if (dst === '198.51.0.0') return { confidence: 'high' };
            return dst === '198.51.6.163' ? { confidence: 'low' } : null;
          },
        },
        history: {
          ...historyStub(),
          summarizeByTimeRange: () => ({
            ...historyStub().summarizeByTimeRange(), total: 0, byLocation: [{ key: 'A', lat: 1, lon: 1 }],
          }),
          groupDstByTimeRange: () => groups,
          groupLocationsForDsts: () => [],
        },
      }));
      const server = http.createServer(app);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        // A period no other case here uses: the read cache is shared.
        const from = 1_500_000_000_000 + path.length * 7 * 86_400_000;
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/connections/${path}from=${from}&to=${from + 3_600_000}`);
        assert.equal(res.status, 200);
        check(await res.json());
        assert.equal(matched, groups.length);
        assert.equal(matchedWhenOthersRan, 500);
      } finally {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
      }
    });
  }
});
