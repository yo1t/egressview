'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const tVars = (key, vars) => `${key}:${JSON.stringify(vars)}`;
const NGINX_403 = '<html>\r\n<head><title>403 Forbidden</title></head>\r\n<body>\r\n<center><h1>403 Forbidden</h1></center>\r\n</body>\r\n</html>\r\n';

function htmlResponse(status, body = NGINX_403) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html' } });
}

describe('Hubの手前から返ったHTMLをJSONのエラーにする', () => {
  let mod;
  before(async () => {
    mod = await import(pathToFileURL(path.join(__dirname, '..', '..', 'public', 'js', 'api-response.js')).href);
  });

  it('WAFの403は、Hubに届かず拒否されたと書く', async () => {
    const res = mod.proxyErrorAsJson(htmlResponse(403), '/api/config/ai', tVars);
    assert.equal(res.status, 403);
    assert.equal(res.ok, false);
    const body = await res.json();
    assert.equal(body.error, 'err.proxyRefused:{"status":403}');
    assert.equal(body.proxyError, true);
  });

  it('再起動中の502は、少し待ってやり直すよう書く', async () => {
    const res = mod.proxyErrorAsJson(htmlResponse(502), '/sub/api/ai/test', tVars);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'err.proxyUnreachable:{"status":502}');
  });

  it('200でもHTMLならHubの応答ではないので、失敗として返す', async () => {
    const res = mod.proxyErrorAsJson(htmlResponse(200, '<html>portal</html>'), '/api/devices', tVars);
    assert.equal(res.ok, false);
    assert.equal(res.status, 502);
  });

  it('HubのJSONの応答と、API以外の応答はそのまま返す', () => {
    const json = new Response('{"error":"x"}', { status: 400, headers: { 'Content-Type': 'application/json' } });
    assert.equal(mod.proxyErrorAsJson(json, '/api/config/ai', tVars), json);
    const page = htmlResponse(200, '<html></html>');
    assert.equal(mod.proxyErrorAsJson(page, '/index.html', tVars), page);
    const csv = new Response('a,b', { status: 200, headers: { 'Content-Type': 'text/csv' } });
    assert.equal(mod.proxyErrorAsJson(csv, '/api/connections/export', tVars), csv);
  });
});
