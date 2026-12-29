'use strict';

// Downloading URLhaus's list, which is about 77 MB of text and 9 MB compressed.
//
// The server does not always have a compressed copy: in a 30-minute
// watch it was there for 2 or 3 minutes at a time (2026-12-29). At the
// speed it delivers, the uncompressed list takes 3 to 9 minutes and is usually cut
// off part way, while the compressed one takes well under a minute. So the
// answer's headers are read first, and a large uncompressed one is dropped
// before it is downloaded.

const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const axios = require('axios');

// No data for this long means the download has stalled.
const IDLE_TIMEOUT_MS = 30_000;
// Smaller than this, an uncompressed list is not worth asking for again.
const LARGE_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

/** The server is sending the large, uncompressed list; ask again shortly. */
function uncompressedError() {
  return Object.assign(new Error('the server sent the list uncompressed'), { uncompressed: true });
}

/**
 * Resolves to `{ data }` like axios does for text. Rejects with an error marked
 * `uncompressed` when the list came uncompressed, unless told to take it.
 */
async function downloadCompressedList(url, { acceptUncompressed = false, idleTimeoutMs = IDLE_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await axios.get(url, {
      timeout: idleTimeoutMs,
      responseType: 'stream',
      // axios hides the encoding when it decompresses, and that is the question.
      decompress: false,
      headers: { 'Accept-Encoding': 'gzip' },
    });
  } catch (error) {
    error.response?.data?.destroy?.();
    throw error;
  }

  const body = response.data;
  const encoding = String(response.headers['content-encoding'] || 'identity').toLowerCase();
  const compressed = encoding === 'gzip' || encoding === 'x-gzip';
  if (!compressed && encoding !== 'identity') {
    body.destroy();
    throw new Error(`the server sent the list in an unexpected encoding (${encoding.slice(0, 20)})`);
  }
  const length = Number(response.headers['content-length']) || Infinity;
  if (!compressed && !acceptUncompressed && length > LARGE_UNCOMPRESSED_BYTES) {
    body.destroy();
    throw uncompressedError();
  }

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
  const chunks = [];
  const collect = async source => { for await (const chunk of source) chunks.push(chunk); };
  try {
    await (compressed ? pipeline(body, zlib.createGunzip(), collect) : pipeline(body, collect));
  } catch (error) {
    if (Date.now() - lastDataAt < idleTimeoutMs * 0.9) throw error;
    throw new Error(`no data for ${idleTimeoutMs / 1000} seconds`, { cause: error });
  } finally {
    clearTimeout(idle);
  }
  return { data: Buffer.concat(chunks).toString('utf8') };
}

module.exports = { downloadCompressedList, LARGE_UNCOMPRESSED_BYTES };
