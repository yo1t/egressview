'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MAX_ITEMS, checkNumbers } = require('../../src/ai-number-check');

const DAY = 86400000;
const context = {
  range: { from: DAY, to: 2 * DAY, durationMs: DAY },
  previousRange: { from: 0, to: DAY, durationMs: DAY },
  collection: { health: 'ok', enabledRouters: 2, readyRouters: 2 },
  current: { connections: 48210, devices: 23, destinations: 1874, safe: 48195, warn: 3, danger: 12 },
  previous: { connections: 45480, devices: 22, destinations: 1802, safe: 45478, warn: 2, danger: 0 },
  topServices: [{ port: 443, protocol: 'tcp', connections: 41330 }],
  topDestinations: [{ ip: '198.51.100.7', host: 'cdn.example.com', connections: 9021 }],
  threats: [{
    ip: '203.0.113.80', host: 'bad.example.net', level: 'danger', connections: 12,
    devices: [{ name: 'living-tv', ip: '192.0.2.31', mac: '00:11:22:aa:bb:01', connections: 12 }],
  }],
  deviceInventory: { totalKnown: 31, devices: [
    { name: 'nas', ip: '192.0.2.4', mac: '00:11:22:aa:bb:02', activeInRange: true, connections: 3120 },
    { name: 'living-tv', ip: '192.0.2.31', mac: '00:11:22:aa:bb:01', activeInRange: true, connections: 2604 },
  ] },
  networkTopology: null,
};
const check = (text, rest = {}) => checkNumbers({ text, context, ...rest });
const brief = (text, rest) => (check(text, rest)?.items || []).map(item => [item.said, item.status]);

describe('AIの回答の数字を、Hubの記録と照合する', () => {
  it('件数・台数・宛先の数を、期間と対象とともに見つける', () => {
    const result = check('接続は48,210件で、前の期間は45480回でした。\n- nas: 3,120件\n- 端末 23台、宛先 **1,874** 件');
    assert.deepEqual(result.items.map(item => [item.said, item.status, item.facts[0].kind, item.facts[0].period]), [
      ['48,210件', 'match', 'connections', 'current'],
      ['45480回', 'match', 'connections', 'previous'],
      ['3,120件', 'match', 'device', 'current'],
      ['23台', 'match', 'devices', 'current'],
      ['1,874', 'match', 'destinations', 'current'],
    ]);
    assert.deepEqual([result.total, result.open], [5, 0]);
    assert.deepEqual(result.items[2].facts[0].device, { ip: '192.0.2.4', mac: '00:11:22:aa:bb:02' });
    assert.equal(JSON.stringify(result).includes('"names"'), false);
  });

  it('位置は、表示する文章の中の位置で返す', () => {
    const text = '全角の４８，２１０件と **3,120** 件';
    const { items } = check(text);
    assert.deepEqual(items.map(item => text.slice(item.start, item.end)), ['４８，２１０件', '3,120']);
    const both = check('nas は3,120件です', { reason: '接続は48,210件です' });
    assert.deepEqual(both.items.map(item => [item.where, item.start]), [['reason', 3], ['text', 5]]);
  });

  it('割合・増減・倍・平均は、Hubが計算して比べる', () => {
    assert.deepEqual(brief('約6%増えました'), [['6%', 'calculated']]);
    assert.deepEqual(brief('接続は2,730件増えました'), [['2,730件', 'calculated']]);
    assert.deepEqual(brief('nas は全体の6.5%です'), [['6.5%', 'calculated']]);
    assert.deepEqual(brief('port 443 accounts for 85.7% of traffic'), [['85.7%', 'calculated']]);
    assert.deepEqual(brief('接続は前の日の1.06倍です'), [['1.06倍', 'calculated']]);
    assert.deepEqual(brief('1時間あたり約2,009件'), [['2,009件', 'calculated']]);
    assert.deepEqual(brief('接続は約4.8万件'), [['4.8万件', 'match']]);
    assert.deepEqual(brief('cdn.example.com へは約9,000件'), [['9,000件', 'match']]);
    assert.deepEqual(brief('接続は約9,000件'), [['9,000件', 'unknown']], '関係のない宛先の数と、たまたま近いだけ');
  });

  it('増えたのに減ったと書いた、割合を間違えたときは、計算した値を返す', () => {
    const fell = check('接続は6%減りました').items[0];
    assert.equal(fell.status, 'differs');
    assert.deepEqual([fell.calculated.from, fell.calculated.to], [45480, 48210]);
    const share = check('nas は全体の12%です').items[0];
    assert.equal(share.status, 'differs');
    assert.equal(share.calculated.actual.toFixed(1), '6.5');
  });

  it('ほかの端末の数字を書いたときは、本当の持ち主とその端末の数字を返す', () => {
    const [item] = check('living-tv の接続は3,120件でした').items;
    assert.equal(item.status, 'differs');
    assert.equal(item.facts[0].name, 'nas');
    assert.deepEqual([item.recorded.name, item.recorded.value], ['living-tv', 2604]);
  });

  it('記録に無い数字、AIに渡していない通信量、前の会話の数字を区別する', () => {
    assert.deepEqual(brief('接続は50,000件でした'), [['50,000件', 'unknown']]);
    assert.deepEqual(brief('端末は57台です'), [['57台', 'unknown']]);
    assert.deepEqual(brief('送信量は約4.2GBです'), [['4.2GB', 'notGiven']]);
    assert.deepEqual(brief('先週は39,874件でした', { earlier: ['接続は39,874件でした'] }), [['39,874件', 'earlier']]);
    assert.equal(check('接続は48,120です').open, 1, '単位が無くても、区切りのある数字は確かめる');
  });

  it('アドレス・ポート・日時・箇条書きの番号・小さな数の言い回しは数えない', () => {
    for (const text of [
      '2026年12月29日 10:30 に 192.0.2.31:8080 と 443番、ポート 8080 で通信しました',
      '確認すべき点が2件あります', '1. 端末を確かめる\n2. 記録を見る', 'MAC 00:11:22:33:44:55', 'CVE-2024-12345 と AS15169',
      '過去24時間と7日間', 'the last 24 hours, 30 minutes, 2026-12-29', 'cdn1000.example.com', '100%の保証はできません',
      '誤検知の可能性は80%です', 'HTTPS (8443) への通信', '',
    ]) assert.equal(check(text), null, text);
  });

  it('質問の数字を繰り返しただけ、しきい値の助言は、間違いとして出さない', () => {
    assert.equal(check('5,000件を超えたとは言えません', { question: '5,000件を超えた？' }), null);
    assert.equal(check('1日1GBを超えた場合は調べてください'), null);
    assert.equal(check('Check whether more than 10,000 connections appear'), null);
  });

  it('英語の回答も確かめる', () => {
    assert.deepEqual(brief('Connections rose 6% to 48,210, up from 45,480.'),
      [['6%', 'calculated'], ['48,210', 'match'], ['45,480', 'match']]);
    assert.deepEqual(brief('There were 23 devices and 60,000 connections.'),
      [['23 devices', 'match'], ['60,000 connections', 'unknown']]);
  });

  it('多すぎるときも、合わない数字を残す', () => {
    const result = check(`${'接続は48,210件。'.repeat(MAX_ITEMS + 5)}端末は57台。`);
    assert.equal(result.items.length, MAX_ITEMS);
    assert.equal(result.total, MAX_ITEMS + 6);
    assert.equal(result.items.at(-1).said, '57台');
  });

  it('とても長い回答でも、すぐ終わる', () => {
    const started = Date.now();
    check('9,999 '.repeat(20000));
    check(`${'1'.repeat(50000)}件`);
    assert.ok(Date.now() - started < 2000);
  });

  describe('Agentの送信量', () => {
    const agentTraffic = { computers: [
      {
        name: 'work-mac.local', sentToInternet: '855.3 MB', sentToPrivateNetwork: '49.3 GB',
        previousSentToInternet: '610.0 MB', previousSentToPrivateNetwork: '1.20 GB',
        topApps: [
          { name: 'Example Sync', sentToInternet: '512.0 MB', sentToPrivateNetwork: '0 B', previousSentToInternet: '256.0 MB' },
          { name: 'backupd', sentToInternet: '0 B', sentToPrivateNetwork: '48.1 GB', previousSentToInternet: '0 B' },
        ],
      },
      {
        name: 'desk-pc', sentToInternet: '104.0 MB', sentToPrivateNetwork: '9.10 MB',
        previousSentToInternet: null, previousSentToPrivateNetwork: null, topApps: [],
      },
    ] };
    const agents = [{ agentId: 'a1', hostName: 'work-mac.local' }, { agentId: 'a2', hostName: 'desk-pc' }];
    const given = { context: { ...context, agentTraffic }, agents };

    it('渡した値、丸めた値、別の単位の値を見つけ、どの端末のどのアプリかを返す', () => {
      const result = check('work-macは855.3 MBを送信し、Example Syncが512MBでした。\nwork-macのLAN内への送信は49,300MBです。\nwork-macの送信は約0.9GBです。', given);
      assert.deepEqual(result.items.map(item => [item.said, item.status, item.facts[0].kind, item.facts[0].to]), [
        ['855.3 MB', 'match', 'sent', 'internet'],
        ['512MB', 'match', 'appSent', 'internet'],
        ['49,300MB', 'match', 'sent', 'private'],
        ['0.9GB', 'match', 'sent', 'internet'],
      ]);
      assert.equal(result.items[1].facts[0].agentId, 'a1');
      assert.equal(result.items[1].facts[0].text, '512.0 MB');
    });

    it('増減と割合は、Hubが計算して比べる', () => {
      assert.deepEqual(brief('Example Syncの送信量は256MBから2倍に増えました', given), [['256MB', 'match'], ['2倍', 'calculated']]);
      assert.deepEqual(brief('work-macの送信は245.3MB増えました', given), [['245.3MB', 'calculated']]);
      assert.deepEqual(brief('Example Syncは送信量の45%です', given), [['45%', 'differs']]);
      assert.deepEqual(brief('Example Syncは送信量の59.9%です', given), [['59.9%', 'calculated']]);
      assert.deepEqual(brief('work-macの送信は40%減りました', given), [['40%', 'unknown']]);
    });

    it('記録の無い端末・受信量・ほかの端末の値は、一致としない', () => {
      assert.deepEqual(brief('nasの送信量は855.3 MBです', given), [['855.3 MB', 'unknown']]);
      assert.deepEqual(brief('work-macの受信は855.3 MBです', given), [['855.3 MB', 'received']]);
      const [item] = check('desk-pcは855.3 MBを送信しました', given).items;
      assert.deepEqual([item.status, item.facts[0].name, item.recorded.text], ['differs', 'work-mac.local', '104.0 MB']);
      assert.deepEqual(brief('desk-pcは3.0 GBを送信しました', given), [['3.0 GB', 'unknown']]);
    });

    it('件数の数字の確かめ方は変わらない', () => {
      assert.deepEqual(brief('接続は6%増え、nas は全体の6.5%を送信しました', given), [['6%', 'calculated'], ['6.5%', 'calculated']]);
      assert.deepEqual(brief('通信量は5GBです'), [['5GB', 'notGiven']]);
    });
  });
});
