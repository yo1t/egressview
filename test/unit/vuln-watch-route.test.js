// Unit tests for src/routes/vuln-watch.js (P3-201..P3-203)
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const vulnWatchRoutes = require('../../src/routes/vuln-watch');

const requireAdmin = (req, res, next) => next();

function status() {
  return {
    kev: {
      catalogVersion: '2026.12.15', dateReleased: '2026-12-15T15:00:00.000Z', count: 1828,
      lastSuccessAt: 1, lastAttemptAt: 1, lastError: null,
      url: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
    },
    routers: [{
      id: 'r1', name: 'rtx', kind: 'yamaha', supported: true,
      firmware: { model: 'RTX830', version: '15.02.31' }, readAt: 1, error: null,
      evaluation: { kind: 'yamaha', verdict: 'none-in-table', affected: [], tableCheckedAt: '2026-12-17' },
      exposure: {
        readAt: 1, error: null,
        reading: {
          entries: [{
            id: 'port|tcp|22|192.168.1.5|22', kind: 'port', protocol: 'tcp', outsidePort: '22', insideAddress: '192.168.1.5',
            insidePort: '22', insideName: 'nas', sensitive: true, filtered: false,
          }],
          entryCount: 1, services: [{ service: 'ssh', restricted: true, filtered: false }], upnp: false, behindNat: null,
        },
      },
    }],
    advisoryTable: { checkedAt: '2026-12-17', vendorUrl: 'https://www.rtpro.yamaha.co.jp/RT/FAQ/Security/' },
    quietDevices: { lastCheckedWindow: null, checkedThrough: null },
  };
}

async function get(app, path) {
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: res.status, body: await res.json() };
  } finally {
    server.close();
  }
}

describe('vuln-watch route', () => {
  it('KEV・ルーター・静かな機器の状態を返す', async () => {
    const app = express();
    app.use('/api', vulnWatchRoutes({ requireAdmin, vulnWatch: { status } }));
    const { status: code, body } = await get(app, '/api/vuln-watch');
    assert.equal(code, 200);
    assert.equal(body.kev.count, 1828);
    assert.equal(body.routers[0].evaluation.verdict, 'none-in-table');
  });

  it('未知のクエリを拒否する', async () => {
    const app = express();
    app.use('/api', vulnWatchRoutes({ requireAdmin, vulnWatch: { status } }));
    const { status: code } = await get(app, '/api/vuln-watch?x=1');
    assert.equal(code, 400);
  });
});
