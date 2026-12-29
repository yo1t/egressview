'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

const { downloadCompressedList, LARGE_UNCOMPRESSED_BYTES } = require('../../src/threat-feed-download');

// A real server, because what matters is what happens on the connection.
describe('downloading a large threat list', () => {
  const list = '"1","2026-01-01","http://198.51.100.7/é","online"\n'.repeat(2000);
  let server;
  let base;
  let answer;
  let asked;

  before(async () => {
    server = http.createServer((req, res) => { asked.push(req.headers['accept-encoding']); answer(res); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/`;
  });
  after(() => { server.closeAllConnections(); server.close(); });

  const download = (respond, options) => { asked = []; answer = respond; return downloadCompressedList(base, options); };
  const closed = res => new Promise(resolve => res.on('close', resolve));

  it('asks for gzip and unpacks it', async () => {
    const { data } = await download(res => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end(zlib.gzipSync(list));
    });
    assert.equal(data, list);
    assert.deepEqual(asked, ['gzip']);
  });

  it('hangs up on a large uncompressed list instead of downloading it', async () => {
    let hungUp;
    let sent = 0;
    await assert.rejects(download(res => {
      hungUp = closed(res);
      res.writeHead(200, { 'Content-Length': LARGE_UNCOMPRESSED_BYTES * 2 });
      const chunk = Buffer.alloc(64 * 1024, 'x');
      const timer = setInterval(() => { sent += chunk.length; res.write(chunk); }, 5);
      res.on('close', () => clearInterval(timer));
    }), error => error.uncompressed === true);
    await hungUp;
    assert.ok(sent < LARGE_UNCOMPRESSED_BYTES / 4, `${sent} bytes were sent`);
  });

  it('takes an uncompressed list when told to, or when it is small', async () => {
    const chunked = res => { res.writeHead(200); res.write(list); res.end(); };
    await assert.rejects(download(chunked), error => error.uncompressed === true, 'length unknown');
    assert.equal((await download(chunked, { acceptUncompressed: true })).data, list);
    assert.equal((await download(res => {
      res.writeHead(200, { 'Content-Length': Buffer.byteLength(list) });
      res.end(list);
    })).data, list);
  });

  it('fails when the download is cut off, never returning part of a list', async () => {
    const packed = zlib.gzipSync(list);
    await assert.rejects(download(res => {
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': packed.length });
      res.write(packed.subarray(0, packed.length >> 1), () => setTimeout(() => res.destroy(), 20));
    }), error => !error.uncompressed);
    await assert.rejects(download(res => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end(packed.subarray(0, packed.length >> 1));
    }), error => !error.uncompressed);
  });

  it('gives up when no data comes, but not on a slow download', async () => {
    const packed = zlib.gzipSync(list);
    await assert.rejects(download(res => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.write(packed.subarray(0, 20));
    }, { idleTimeoutMs: 200 }), /no data for 0\.2 seconds/);

    const step = Math.ceil(packed.length / 8);
    const { data } = await download(res => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      let at = 0;
      const timer = setInterval(() => {
        res.write(packed.subarray(at, at += step));
        if (at >= packed.length) { clearInterval(timer); res.end(); }
      }, 60);
    }, { idleTimeoutMs: 300 });
    assert.equal(data, list, 'took longer than the limit in all, but never stopped');
  });

  it('keeps the status of a refusal', async () => {
    await assert.rejects(download(res => { res.writeHead(403); res.end('no'); }),
      error => error.response.status === 403);
  });
});
