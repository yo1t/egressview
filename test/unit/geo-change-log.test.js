'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { after, before, describe, it } = require('node:test');
const { createGeoChangeLog } = require('../../src/geo-change-log');
const enrichment = require('../../src/enrichment');

const tokyo = { lat: 35.6, lon: 139.7, countryCode: 'JP', city: 'Tokyo', expires: 1 };
const osaka = { lat: 34.7, lon: 135.5, countryCode: 'JP', city: 'Osaka', expires: 1 };
const unplaced = { lat: null, lon: null, expires: 1 };

describe('変わった位置の記録', () => {
  it('同じ場所の確認し直しは、変化として数えない', () => {
    const log = createGeoChangeLog();
    const start = log.cursor();
    assert.equal(log.record('203.0.113.1', tokyo, { ...tokyo, expires: 2 }), false);
    assert.equal(log.record('203.0.113.1', undefined, unplaced), false);
    assert.equal(log.cursor(), start);
  });

  it('何度も変わったアドレスは、最後の場所を1回だけ送る', () => {
    const log = createGeoChangeLog();
    const start = log.cursor();
    log.record('203.0.113.1', undefined, tokyo);
    const middle = log.cursor();
    log.record('203.0.113.2', undefined, tokyo);
    log.record('203.0.113.1', tokyo, osaka);
    assert.deepEqual(log.since(start).entries.map(entry => [entry[0], entry[4]]),
      [['203.0.113.2', 'Tokyo'], ['203.0.113.1', 'Osaka']]);
    assert.equal(log.since(middle).entries.length, 2, 'the move is news to one who knew the old place');
  });

  it('場所が分からなくなったアドレスは、消すものとして伝える', () => {
    const log = createGeoChangeLog();
    const start = log.cursor();
    log.record('203.0.113.1', tokyo, unplaced);
    assert.deepEqual(log.since(start).removed, ['203.0.113.1']);
    assert.deepEqual(log.since(start).entries, []);
  });

  it('忘れた変化より前からは続けさせず、後からは続けられる', () => {
    const log = createGeoChangeLog({ maxChanges: 2 });
    const start = log.cursor();
    log.record('203.0.113.1', undefined, tokyo);
    const afterFirst = log.cursor();
    log.record('203.0.113.2', undefined, tokyo);
    log.record('203.0.113.3', undefined, tokyo);
    assert.equal(log.since(start), null);
    assert.deepEqual(log.since(afterFirst).entries.map(entry => entry[0]), ['203.0.113.2', '203.0.113.3']);
  });

  it('別の起動や、まだ無い番号からは続けさせない', () => {
    const log = createGeoChangeLog();
    log.record('203.0.113.1', undefined, tokyo);
    const cursor = log.cursor();
    assert.equal(createGeoChangeLog().since(cursor), null);
    assert.equal(log.since(`${cursor.split('.')[0]}.2`), null);
    log.reset();
    assert.equal(log.since(cursor), null);
    assert.equal(log.isCurrent(cursor), false);
    assert.equal(log.isCurrent(log.cursor()), true);
  });
});

describe('位置を調べた結果が、記録に載る', () => {
  const realRequest = http.request;
  let answers = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-changes-'));
  const log = enrichment.getGeoChangeLog();

  before(() => {
    enrichment._initForTest();
    enrichment._setGeoFlushMsForTest(1);
    http.request = (_options, callback) => {
      const req = new EventEmitter();
      Object.assign(req, { write() {}, setTimeout() { return req; }, destroy() {} });
      req.end = () => setImmediate(() => {
        const res = new EventEmitter();
        Object.assign(res, { statusCode: 200, headers: {}, setEncoding() {}, resume() {} });
        callback(res);
        res.emit('data', JSON.stringify(answers));
        res.emit('end');
      });
      return req;
    };
  });
  after(() => {
    http.request = realRequest;
    enrichment._setGeoFlushMsForTest(2000);
    enrichment._initForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('見つかった場所だけが載り、同じ答えでは増えない', async () => {
    const start = log.cursor();
    answers = [
      { status: 'success', query: '8.8.8.8', lat: 37.4, lon: -122.1, countryCode: 'US', city: 'Mountain View' },
      { status: 'fail', query: '9.9.9.9' },
    ];
    await enrichment.lookupGeoBatch(['8.8.8.8', '9.9.9.9', '192.168.10.4']);
    assert.deepEqual(log.since(start).entries, [['8.8.8.8', 37.4, -122.1, 'US', 'Mountain View']]);
    assert.deepEqual(log.since(start).removed, []);

    const known = log.cursor();
    enrichment.getGeoCache().get('8.8.8.8').expires = 0;
    await enrichment.lookupGeoBatch(['8.8.8.8']);
    assert.equal(log.cursor(), known, 'a refresh with the same answer is not news');
  });

  it('データベースを開き直したら、前の続きは使えない', () => {
    enrichment.closeDb();
    enrichment.initDb(path.join(dir, 'hub.db'));
    const cursor = log.cursor();
    enrichment.reopen();
    assert.equal(log.since(cursor), null);
  });
});
