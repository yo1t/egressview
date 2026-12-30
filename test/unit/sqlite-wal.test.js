'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { applyWalPragmas, setAutoCheckpoint, WAL_SIZE_LIMIT_BYTES } = require('../../src/sqlite-wal');

function openTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egressview-wal-'));
  const db = new Database(path.join(dir, 'test.db'));
  return { db, dir };
}

describe('先行書き込みログに上限を置く', () => {
  it('WALモードにしたうえで、ログの上限を設定する', () => {
    const { db, dir } = openTempDb();
    try {
      applyWalPragmas(db);
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
      assert.equal(db.pragma('journal_size_limit', { simple: true }), WAL_SIZE_LIMIT_BYTES);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('既定の -1（上限なし）のままにしない', () => {
    // -1 is what left 530 MB on the production Hub: the checkpoint frees the
    // contents, and the file keeps its high-water mark for ever.
    const { db, dir } = openTempDb();
    try {
      assert.equal(db.pragma('journal_size_limit', { simple: true }), -1);
      applyWalPragmas(db);
      assert.notEqual(db.pragma('journal_size_limit', { simple: true }), -1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('チェックポイントのあと、ログは上限まで切り詰められる', () => {
    const { db, dir } = openTempDb();
    try {
      applyWalPragmas(db);
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, blob TEXT)');
      const insert = db.prepare('INSERT INTO t (blob) VALUES (?)');
      const payload = 'x'.repeat(4096);
      // Enough to push the log past the limit if nothing truncated it.
      const write = db.transaction(() => {
        for (let i = 0; i < 40_000; i++) insert.run(payload);
      });
      write();
      db.pragma('wal_checkpoint(TRUNCATE)');
      const walPath = `${db.name}-wal`;
      const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
      assert.ok(walBytes <= WAL_SIZE_LIMIT_BYTES,
        `WAL が上限を超えたまま: ${walBytes} > ${WAL_SIZE_LIMIT_BYTES}`);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('書き戻しを専用スレッドに任せている間は、どの接続も自分で書き戻さない', () => {
  it('起動時に開くすべての接続に、設定が届く', () => {
    const { runDbBootstrap } = require('../../src/db-bootstrap');
    const { createExposureWatch } = require('../../src/router-exposure');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egressview-wal-'));
    const dbPath = path.join(dir, 'hub.db');
    const opened = new Set();
    // Every module sets pragmas, prepares or creates something as it opens,
    // which is where each connection can be seen without being handed out.
    const watched = ['exec', 'pragma', 'prepare'];
    const originals = new Map(watched.map(name => [name, Database.prototype[name]]));
    for (const [name, original] of originals) {
      Database.prototype[name] = function (...args) { opened.add(this); return original.apply(this, args); };
    }
    const hubAccess = require('../../src/hub-access').createHubAccess();
    try {
      require('../../src/agent-identities').setPepper('t'.repeat(64));
      runDbBootstrap({
        dbPath,
        history: require('../../src/history'),
        sessions: require('../../src/sessions'),
        devices: require('../../src/devices'),
        enrichment: require('../../src/enrichment'),
        beacons: require('../../src/beacons'),
        authAudit: require('../../src/auth-audit'),
        apiIdentities: require('../../src/api-identities'),
        agentIdentities: require('../../src/agent-identities'),
        agentIngest: require('../../src/agent-ingest-store'),
        threatIntel: require('../../src/threat-intel'),
        kevCatalog: require('../../src/kev-catalog'),
        exposureWatch: createExposureWatch({}),
        hubAccess,
      });
      setAutoCheckpoint(false);
      const live = [...opened].filter(db => db.open && db.name === dbPath && !db.readonly);
      assert.ok(live.length >= 13, `開いた接続が少なすぎる: ${live.length}`);
      assert.deepEqual(live.map(db => db.pragma('wal_autocheckpoint', { simple: true })), live.map(() => 0));
      assert.deepEqual(live.map(db => db.pragma('journal_size_limit', { simple: true })),
        live.map(() => WAL_SIZE_LIMIT_BYTES));
    } finally {
      hubAccess.closeDb();
      for (const [name, original] of originals) Database.prototype[name] = original;
      setAutoCheckpoint(true);
      for (const db of opened) if (db.open) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('WALモードを自分で設定するモジュールを増やさない', () => {
    const src = path.join(__dirname, '../../src');
    // The MCP process keeps its audit in a file of its own, which no database
    // thread writes back.
    const allowed = new Set(['sqlite-wal.js', 'mcp-audit.js']);
    const own = fs.readdirSync(src, { recursive: true })
      .filter(file => file.endsWith('.js') && !allowed.has(path.basename(file)))
      .filter(file => /journal_mode\s*=\s*WAL/i.test(fs.readFileSync(path.join(src, file), 'utf8')));
    assert.deepEqual(own, [], 'src/sqlite-wal.js の applyWalPragmas を使う');
  });
});
