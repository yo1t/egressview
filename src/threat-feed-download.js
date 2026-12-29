'use strict';

// Downloading URLhaus's list, which is about 78 MB of text and 9 MB compressed.
//
// The server does not always have a compressed copy: at times it is missing for
// more than half an hour. The uncompressed list takes several minutes, and the
// connection is often closed from the other end after 60 seconds, whatever the
// client (2026-12-29). So the answer's headers are read first:
//   - a large uncompressed list is dropped before it is downloaded, because the
//     compressed one may be there a few minutes later;
//   - when it is to be taken anyway, a download that is cut off goes on from
//     where it stopped.

const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const axios = require('axios');

// No data for this long means the download has stalled.
const IDLE_TIMEOUT_MS = 30_000;
// Smaller than this, an uncompressed list is not worth asking for again.
const LARGE_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
// 78 MB arrived at 14 to 22 MB a minute, so 4 to 6 connections.
const MAX_RESUMES = 15;

/** The server is sending the large, uncompressed list; ask again shortly. */
function uncompressedError() {
  return Object.assign(new Error('the server sent the list uncompressed'), { uncompressed: true });
}

async function open(url, headers, idleTimeoutMs) {
  try {
    return await axios.get(url, {
      timeout: idleTimeoutMs,
      responseType: 'stream',
      // axios hides the encoding when it decompresses, and that is the question.
      decompress: false,
      headers,
    });
  } catch (error) {
    error.response?.data?.destroy?.();
    throw error;
  }
}

/** Adds what arrives to `chunks`, which keeps it when the download is cut off. */
async function read(body, chunks, { gunzip = false, idleTimeoutMs }) {
  // axios may also end a silent connection by itself, saying only "aborted".
  // Whichever comes first, the reason given is the same.
  let lastDataAt = Date.now();
  let idle;
  const heard = () => {
    lastDataAt = Date.now();
    clearTimeout(idle);
    idle = setTimeout(() => body.destroy(new Error('stalled')), idleTimeoutMs);
  };
  heard();
  body.on('data', heard);
  const collect = async source => { for await (const chunk of source) chunks.push(chunk); };
  try {
    await (gunzip ? pipeline(body, zlib.createGunzip(), collect) : pipeline(body, collect));
  } catch (error) {
    if (Date.now() - lastDataAt < idleTimeoutMs * 0.9) throw error;
    throw new Error(`no data for ${idleTimeoutMs / 1000} seconds`, { cause: error });
  } finally {
    clearTimeout(idle);
  }
}

const sizeOf = chunks => chunks.reduce((sum, chunk) => sum + chunk.length, 0);

/**
 * The uncompressed list, over as many connections as it takes. Each one must
 * bring something, and all must be of the same edition of the list.
 */
async function readResuming(url, first, idleTimeoutMs) {
  const etag = first.headers.etag;
  const total = Number(first.headers['content-length']);
  const canResume = Boolean(etag) && !etag.startsWith('W/') && total > 0;
  const chunks = [];
  let body = first.data;
  for (let resumes = 0; ; resumes += 1) {
    const before = sizeOf(chunks);
    let cutOff = null;
    try {
      await read(body, chunks, { idleTimeoutMs });
    } catch (error) {
      cutOff = error;
    }
    const received = sizeOf(chunks);
    if (!cutOff && (!canResume || received === total)) return chunks;
    if (!canResume || received === before || received >= total || resumes === MAX_RESUMES) {
      throw cutOff || new Error(`received ${received} of ${total} bytes`);
    }
    const next = await open(url, {
      'Accept-Encoding': 'identity', Range: `bytes=${received}-`, 'If-Range': etag,
    }, idleTimeoutMs);
    // A whole answer instead of the rest means the list was replaced.
    if (next.status !== 206 || next.headers['content-range'] !== `bytes ${received}-${total - 1}/${total}`) {
      next.data.destroy();
      throw new Error('the list changed while it was being downloaded');
    }
    body = next.data;
  }
}

/**
 * Resolves to `{ data }` like axios does for text. Rejects with an error marked
 * `uncompressed` when the list came uncompressed, unless told to take it.
 */
async function downloadCompressedList(url, { acceptUncompressed = false, idleTimeoutMs = IDLE_TIMEOUT_MS } = {}) {
  const response = await open(url, { 'Accept-Encoding': 'gzip' }, idleTimeoutMs);
  const body = response.data;
  const encoding = String(response.headers['content-encoding'] || 'identity').toLowerCase();
  const compressed = encoding === 'gzip' || encoding === 'x-gzip';
  if (!compressed && encoding !== 'identity') {
    body.destroy();
    throw new Error(`the server sent the list in an unexpected encoding (${encoding.slice(0, 20)})`);
  }
  if (compressed) {
    const chunks = [];
    await read(body, chunks, { gunzip: true, idleTimeoutMs });
    return { data: Buffer.concat(chunks).toString('utf8') };
  }
  const length = Number(response.headers['content-length']) || Infinity;
  if (!acceptUncompressed && length > LARGE_UNCOMPRESSED_BYTES) {
    body.destroy();
    throw uncompressedError();
  }
  return { data: Buffer.concat(await readResuming(url, response, idleTimeoutMs)).toString('utf8') };
}

module.exports = { downloadCompressedList, LARGE_UNCOMPRESSED_BYTES };
