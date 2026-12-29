'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const axios = require('axios');

const { createThreatFeedRefresh, HOUR_MS } = require('../../src/threat-feed-refresh');
const threatIntel = require('../../src/threat-intel');

const MINUTE = 60_000;
const quiet = { info() {}, warn() {}, error() {} };
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('asking again for a threat feed that did not come through', () => {
  // A clock that only moves when told to.
  function clock() {
    let now = 0;
    let next = 1;
    const due = new Map();
    const add = (fn, ms, every) => { due.set(next, { fn, at: now + ms, every }); return next++; };
    const remove = id => due.delete(id);
    return {
      timers: {
        setTimeout: (fn, ms) => add(fn, ms), clearTimeout: remove,
        setInterval: (fn, ms) => add(fn, ms, ms), clearInterval: remove,
      },
      async advance(ms) {
        const end = now + ms;
        for (;;) {
          const [id, job] = [...due].sort((a, b) => a[1].at - b[1].at)[0] || [];
          if (!job || job.at > end) break;
          now = job.at;
          if (job.every) job.at += job.every; else due.delete(id);
          job.fn();
          await settle();
        }
        now = end;
      },
      minute: () => now / MINUTE,
    };
  }

  async function started(answers) {
    const time = clock();
    const asked = [];
    let updates = 0;
    const refresh = createThreatFeedRefresh({
      logger: quiet,
      timers: time.timers,
      onUpdated: () => { updates += 1; },
      fetchFeeds: async options => {
        asked.push([time.minute(), options?.only ?? 'all']);
        if (options?.acceptUncompressed) asked.at(-1).push('uncompressed too');
        const answer = answers.length ? answers.shift() : [];
        return Array.isArray(answer) ? { failed: answer, postponed: [] } : answer.busy ? undefined : answer;
      },
    });
    await refresh.start();
    return { time, asked, refresh, updates: () => updates };
  }

  it('asks only for the failed feed, 5 and 15 minutes later, then waits for the hour', async () => {
    const { time, asked, updates } = await started([['urlhaus'], ['urlhaus'], ['urlhaus']]);
    await time.advance(59 * MINUTE);
    assert.deepEqual(asked, [[0, 'all'], [5, ['urlhaus']], [15, ['urlhaus']]]);
    assert.equal(updates(), 1, 'nothing new came, so nothing is matched again');
    await time.advance(MINUTE);
    assert.deepEqual(asked.at(-1), [60, 'all']);
  });

  it('stops once the feed came through, and matches again', async () => {
    const { time, asked, updates } = await started([['threatfox', 'urlhaus'], ['urlhaus'], []]);
    await time.advance(59 * MINUTE);
    assert.deepEqual(asked.slice(1), [[5, ['threatfox', 'urlhaus']], [15, ['urlhaus']]]);
    assert.equal(updates(), 3);
  });

  it('asks for nothing extra when every feed answered', async () => {
    const { time, asked } = await started([]);
    await time.advance(2 * HOUR_MS);
    assert.deepEqual(asked, [[0, 'all'], [60, 'all'], [120, 'all']]);
  });

  it('starts over after the next hourly fetch', async () => {
    const { time, asked } = await started([['urlhaus'], [], ['urlhaus'], []]);
    await time.advance(70 * MINUTE);
    assert.deepEqual(asked.map(([minute]) => minute), [0, 5, 60, 65]);
  });

  const putOff = { failed: [], postponed: ['urlhaus'] };

  it('asks every 2 minutes for 20 for a compressed list, then takes it as it comes', async () => {
    const { time, asked, updates } = await started([...Array(10).fill(putOff), []]);
    await time.advance(59 * MINUTE);
    assert.deepEqual(asked.map(([minute]) => minute), [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
    assert.deepEqual(asked.filter(entry => entry.includes('uncompressed too')), [[20, ['urlhaus'], 'uncompressed too']]);
    assert.equal(updates(), 2, 'the first fetch and the one that brought the list');
  });

  it('keeps the wait of a failed feed while another one is put off', async () => {
    const { time, asked } = await started([{ failed: ['threatfox'], postponed: ['urlhaus'] }, ['urlhaus'], [], []]);
    await time.advance(59 * MINUTE);
    assert.deepEqual(asked.slice(1), [[2, ['urlhaus']], [5, ['threatfox']], [7, ['urlhaus']]]);
  });

  it('asks a minute later when another fetch was running', async () => {
    const { time, asked } = await started([['urlhaus'], { busy: true }, []]);
    await time.advance(59 * MINUTE);
    assert.deepEqual(asked.map(([minute]) => minute), [0, 5, 6]);
  });

  it('does not lose the hourly fetch when another one was running', async () => {
    const { time, asked } = await started([[], { busy: true }, []]);
    await time.advance(70 * MINUTE);
    assert.deepEqual(asked, [[0, 'all'], [60, 'all'], [61, 'all']]);
  });

  it('leaves no timer behind when the Hub stops', async () => {
    const { time, asked, refresh } = await started([['urlhaus']]);
    refresh.stop();
    await time.advance(3 * HOUR_MS);
    assert.equal(asked.length, 1);
  });

  it('keeps the hourly fetch when one throws', async () => {
    const time = clock();
    let calls = 0;
    const refresh = createThreatFeedRefresh({
      logger: quiet, timers: time.timers, onUpdated() {},
      fetchFeeds: async () => { calls += 1; throw new Error('unexpected'); },
    });
    await refresh.start();
    await time.advance(HOUR_MS);
    assert.equal(calls, 2);
  });
});

describe('fetching some of the threat feeds', () => {
  const realGet = axios.get;
  const realKey = process.env.ABUSE_CH_AUTH_KEY;
  let urls;
  let respond;

  beforeEach(() => {
    threatIntel._resetForTest();
    process.env.ABUSE_CH_AUTH_KEY = 'made-up-key'; // pragma: allowlist secret
    urls = [];
    respond = () => ({ headers: { 'content-length': '1' }, data: '' });
    axios.get = async (url, options) => {
      const host = new URL(url).hostname;
      urls.push(host);
      const answer = respond(host);
      if (options.responseType !== 'stream') return answer;
      return { headers: {}, ...answer, data: Readable.from([Buffer.from(answer.data)]) };
    };
  });
  afterEach(() => {
    axios.get = realGet;
    if (realKey === undefined) delete process.env.ABUSE_CH_AUTH_KEY; else process.env.ABUSE_CH_AUTH_KEY = realKey;
    threatIntel._resetForTest();
  });

  const failWith = (host, error) => {
    respond = asked => { if (asked.startsWith(host)) throw error; return { headers: { 'content-length': '1' }, data: asked === 'www.spamhaus.org' ? '203.0.113.0/24 ; SBL1' : '' }; };
  };

  it('names the feed that was cut off, then asks for that one alone and leaves the rest', async () => {
    // What axios throws when a download stops part way: the status was 200.
    failWith('urlhaus', Object.assign(new Error('stream has been aborted'), { response: { status: 200 } }));
    assert.deepEqual((await threatIntel.fetchThreatIntel()).failed, ['urlhaus']);
    assert.equal(urls.length, 4);
    const before = Object.fromEntries(threatIntel.getStats().feeds.map(f => [f.name, f.lastAttemptAt]));

    urls = [];
    respond = () => ({ headers: { 'content-length': '60' }, data: '"1","2026-01-01","http://198.51.100.7/x","online"' });
    assert.deepEqual((await threatIntel.fetchThreatIntel({ only: ['urlhaus'] })).failed, []);
    assert.deepEqual(urls, ['urlhaus-api.abuse.ch']);
    assert.equal(threatIntel.matchThreatIntel('198.51.100.7', null)?.source, 'urlhaus');
    assert.equal(threatIntel.matchThreatIntel('203.0.113.9', null)?.source, 'spamhaus');
    const after = threatIntel.getStats().feeds;
    assert.equal(after.find(f => f.name === 'urlhaus').lastError, null);
    for (const f of after.filter(f => f.name !== 'urlhaus')) assert.equal(f.lastAttemptAt, before[f.name]);
  });

  it('puts off a large uncompressed list without calling it a failure, and takes it when told to', async () => {
    respond = () => ({ headers: { 'content-length': '77156220' }, data: '"1","2026-01-01","http://198.51.100.7/x","online"' });
    assert.deepEqual(await threatIntel.fetchThreatIntel({ only: ['urlhaus'] }), { failed: [], postponed: ['urlhaus'] });
    assert.equal(threatIntel.matchThreatIntel('198.51.100.7', null), null);
    assert.equal(threatIntel.getStats().feeds.find(f => f.name === 'urlhaus')?.lastError ?? null, null);
    assert.deepEqual(await threatIntel.fetchThreatIntel({ only: ['urlhaus'], acceptUncompressed: true }), { failed: [], postponed: [] });
    assert.equal(threatIntel.matchThreatIntel('198.51.100.7', null)?.source, 'urlhaus');
  });

  it('does not ask again when the server refused the request', async () => {
    for (const status of [401, 403, 404, 410, 429]) {
      failWith('threatfox', Object.assign(new Error(`status ${status}`), { response: { status } }));
      assert.deepEqual((await threatIntel.fetchThreatIntel()).failed, [], String(status));
    }
    failWith('threatfox', Object.assign(new Error('status 503'), { response: { status: 503 } }));
    assert.deepEqual((await threatIntel.fetchThreatIntel()).failed, ['threatfox']);
  });

  it('does not ask again for feeds that need a key when there is none', async () => {
    delete process.env.ABUSE_CH_AUTH_KEY;
    assert.deepEqual((await threatIntel.fetchThreatIntel()).failed, []);
    assert.equal(urls.length, 2);
  });
});
