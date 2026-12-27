'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const Database = require('better-sqlite3');
const { takeVerdict, judgeAnswer, MAX_EVIDENCE } = require('../../src/ai-verdict');
const { ensureInboundProbesTable, storeInboundProbes } = require('../../src/agent-inbound-probes');
const { listDecoyAttempts } = require('../../src/decoy-ports');

const tv = { name: 'living-tv.example.internal', ip: '192.0.2.31', mac: '00:11:22:aa:bb:01' };
const nas = { name: 'nas', ip: '192.0.2.4', mac: '00:11:22:aa:bb:02' };
const threat = (extra = {}) => ({
  ip: '203.0.113.80', host: 'bad.example.net', level: 'danger', connections: 12, devices: [tv], ...extra,
});
const context = (extra = {}) => ({
  collection: { health: 'ok', enabledRouters: 2, readyRouters: 2 },
  current: { connections: 500 },
  topDestinations: [{ ip: '198.51.100.7', host: 'cdn.example.com', connections: 90 }],
  deviceInventory: { devices: [tv, nas].map(device => ({ ...device, activeInRange: true, connections: 40 })) },
  ...extra,
});
const judge = ({ level = 'normal', reason = '', text = '', question = '', records = {}, ctx = {}, checked = true } = {}) =>
  judgeAnswer({ said: { level, reason, text }, question, context: context(ctx), records, threatsChecked: checked });

describe('AI回答の見立て: 冒頭の行を読む', () => {
  it('同じ行の理由を取り、本文から外す', () => {
    assert.deepEqual(takeVerdict('[verdict:check] 理由です。\n\n状況\n本文'),
      { text: '状況\n本文', level: 'check', reason: '理由です。' });
  });

  it('次の行に書かれた理由も取るが、箇条書きや見出しは本文に残す', () => {
    assert.deepEqual(takeVerdict('**[verdict: normal]**\n変わりありません。\n- 詳細'),
      { text: '- 詳細', level: 'normal', reason: '変わりありません。' });
    assert.deepEqual(takeVerdict('`[verdict:unclear]`\n## 状況\n本文'),
      { text: '## 状況\n本文', level: 'unclear', reason: '' });
  });

  it('全角の括弧や箇条書きの中でも読み、2つ目の印は消す', () => {
    const read = takeVerdict('- 【verdict：check】 気になる点\n[verdict:normal]\n本文');
    assert.deepEqual([read.level, read.reason, read.text], ['check', '気になる点', '本文']);
  });

  it('印が無い・知らない語のときは「示さなかった」になる', () => {
    assert.deepEqual(takeVerdict('本文だけ'), { text: '本文だけ', level: 'missing', reason: '' });
    assert.equal(takeVerdict('[verdict:safe] 安全です').level, 'missing');
    assert.equal(takeVerdict(null).text, '');
  });
});

describe('AI回答の見立て: Hubの記録と比べる', () => {
  it('AIが「なし」でも、確度の高い宛先があれば確認をすすめ、AIの理由は出さない', () => {
    const verdict = judge({ reason: '異常はありません。', records: { threats: [threat()] } });
    assert.deepEqual([verdict.level, verdict.from, verdict.reason], ['check', 'hub', '']);
    assert.deepEqual(verdict.counts, { listed: 1, decoys: 0, investigating: 0 });
    assert.equal(verdict.evidence[0].ip, '203.0.113.80');
  });

  it('AIに渡していないおとりポートと「要調査」でも確認をすすめる', () => {
    const decoys = [{ agentId: 'a', hostName: 'work-pc', sourceAddress: nas.ip, ports: [3389] }];
    const candidates = [{ agentId: 'a', hostName: 'work-pc', application: 'sync', destination: 'x.example', bytesOut: 5, day: 1 }];
    const verdict = judge({ records: { decoys, candidates } });
    assert.deepEqual([verdict.level, verdict.from], ['check', 'hub']);
    assert.deepEqual(verdict.evidence.map(row => row.kind), ['decoy', 'candidate']);
    assert.equal(verdict.evidence[0].sourceName, 'nas');
  });

  it('確度の低い宛先だけなら、AIの見立てのまま', () => {
    const verdict = judge({ reason: '普段どおりです。', records: { threats: [threat({ level: 'warn' })] } });
    assert.deepEqual([verdict.level, verdict.from, verdict.reason], ['normal', 'ai', '普段どおりです。']);
  });

  it('1台について聞かれたら、その端末の記録だけで決め、ほかは別に数える', () => {
    const records = { threats: [threat()] };
    const other = judge({ question: 'nas は大丈夫？', records });
    assert.equal(other.level, 'normal');
    assert.deepEqual(other.elsewhere, { listed: 1, decoys: 0, investigating: 0 });
    assert.ok(other.evidence.every(row => row.ip !== '203.0.113.80'), 'ほかの端末の宛先を根拠に出さない');
    for (const question of ['living-tv は大丈夫？', '192.0.2.31について', 'example.net への通信は？']) {
      const same = judge({ question, records });
      assert.deepEqual([same.level, same.elsewhere], ['check', null], question);
    }
  });

  it('192.0.2.4 は 192.0.2.40 の質問に含めない', () => {
    const verdict = judge({ question: '192.0.2.40 は？', records: { threats: [threat({ devices: [nas] })] } });
    assert.equal(verdict.elsewhere, null, '知らない相手の質問は、全体の質問として扱う');
    assert.equal(verdict.level, 'check');
  });

  it('記録元が欠けているか通信が無いときの「なし」は、判断できないにする', () => {
    const missing = judge({ ctx: { collection: { health: 'partial', enabledRouters: 2, readyRouters: 1 } } });
    assert.deepEqual([missing.level, missing.gap], ['unclear', { kind: 'collection', missing: 1, total: 2 }]);
    assert.equal(judge({ ctx: { current: { connections: 0 } } }).gap.kind, 'noTraffic');
    const agentsOnly = judge({ ctx: { collection: { health: 'off', enabledRouters: 0, readyRouters: 0 } } });
    assert.equal(agentsOnly.level, 'normal', 'ルーターを使わないHubでも判断する');
  });

  it('脅威リストと照合できなかったことを伝える', () => {
    assert.equal(judge({ checked: false }).threatsChecked, false);
  });

  it('根拠は回答に出てきたHubの記録だけで、AIが作った宛先は出さない', () => {
    const verdict = judge({ text: '- nas から cdn.example.com と made-up.example.org（198.51.100.70）へ' });
    assert.deepEqual(verdict.evidence.map(row => [row.kind, row.host || row.devices[0].name]),
      [['destination', 'cdn.example.com'], ['device', 'nas']]);
  });

  it(`根拠は${MAX_EVIDENCE}件まで`, () => {
    const threats = Array.from({ length: 9 }, (_, n) => threat({ ip: `203.0.113.${n + 1}`, host: null }));
    const verdict = judge({ records: { threats } });
    assert.equal(verdict.evidence.length, MAX_EVIDENCE);
    assert.equal(verdict.counts.listed, 9);
  });
});

describe('おとりポートの記録', () => {
  it('期間内を端末ごとに1件にまとめ、多数のポートを探る動きは含めない', () => {
    const db = new Database(':memory:');
    ensureInboundProbesTable(db);
    const probe = (minute, extra) => ({
      windowStart: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(), windowSeconds: 60,
      localAddress: '192.0.2.9', sourceAddress: nas.ip, networkProtocol: 'tcp', distinctPorts: 1, packets: 1,
      samplePorts: [3389], ...extra,
    });
    storeInboundProbes(db, 'a', [
      probe(1), probe(2, { samplePorts: [23] }), probe(3, { sourceAddress: '192.0.2.8', samplePorts: [443] }),
      probe(4, { sourceAddress: '192.0.2.7', distinctPorts: 200 }), probe(5, { networkProtocol: 'udp' }),
      probe(30, { sourceAddress: '192.0.2.6' }),
    ]);
    const attempts = listDecoyAttempts(db, { from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 1, 0, 10) });
    assert.deepEqual(attempts.map(row => [row.agentId, row.sourceAddress, row.ports]), [['a', nas.ip, [23, 3389]]]);
    db.close();
  });
});
