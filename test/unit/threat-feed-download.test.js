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
    server = http.createServer((req, res) => { asked.push(req.headers['accept-encoding']); answer(res, req); });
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

  describe('an uncompressed list that is cut off', () => {
    const bytes = Buffer.from(list);
    const take = respond => download(respond, { acceptUncompressed: true });
    let ranges;
    // Sends at most `most` bytes per connection, then hangs up.
    const cutting = (most, { etag = () => '"one"' } = {}) => {
      ranges = [];
      return (res, req) => {
        const tag = etag(ranges.length);
        const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range || '')?.[1] ?? 0);
        const partial = from > 0 && req.headers['if-range'] === tag;
        ranges.push(req.headers.range);
        const rest = bytes.subarray(partial ? from : 0);
        res.writeHead(partial ? 206 : 200, {
          ETag: tag, 'Content-Length': rest.length,
          ...(partial && { 'Content-Range': `bytes ${from}-${bytes.length - 1}/${bytes.length}` }),
        });
        if (rest.length <= most) res.end(rest);
        else res.write(rest.subarray(0, most), () => setTimeout(() => res.destroy(), 20));
      };
    };

    it('goes on from where it stopped until it is whole', async () => {
      const { data } = await take(cutting(Math.ceil(bytes.length / 4) + 1));
      assert.equal(data, list, 'no byte twice, none missing, and no letter split');
      assert.equal(ranges.length, 4);
      assert.equal(ranges[0], undefined);
      assert.ok(ranges.slice(1).every(range => /^bytes=\d+-$/.test(range)));
    });

    it('never joins two editions of the list', async () => {
      await assert.rejects(take(cutting(30_000, { etag: n => `"${n}"` })), /changed while it was being downloaded/);
      assert.equal(ranges.length, 2);
    });

    it('stops when a connection brings nothing, or when parts cannot be asked for', async () => {
      await assert.rejects(take(cutting(0)));
      assert.equal(ranges.length, 1);
      await assert.rejects(take(cutting(30_000, { etag: () => 'W/"weak"' })));
      assert.equal(ranges.length, 1);
    });

    it('does not go on for ever', async () => {
      await assert.rejects(take(cutting(100)));
      assert.equal(ranges.length, 16);
    });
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
