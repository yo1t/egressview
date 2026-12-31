'use strict';
const { it, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { threatTagIn, canonicalThreatTag, withNote } = require('../../src/threat-tag');
const { alertFromLogRow } = require('../../src/mcp-tools');
const notifier = require('../../src/notifier');
const messages = require('../../src/data/i18n.json');

const root = path.join(__dirname, '..', '..');
const HOSTED = 'URLhaus: malware hosted on files.example.net';
const OLD = `${HOSTED} (正規サービス — 要パス確認)`;
const NEW = `${HOSTED} (legitimate service — check the URL path)`;
const JAPANESE = /[\u3040-\u30ff\u4e00-\u9fff]/;

function screenText(lang, tag) {
  const source = fs.readFileSync(path.join(root, 'public/js/threat-tag.js'), 'utf8')
    .replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const context = { t: key => messages[lang][key] };
  vm.createContext(context);
  vm.runInContext(source, context);
  return context.threatTagText(tag);
}

describe('threat tag notes', () => {
  it('以前に日本語で書かれた注記も、いまの注記も、同じ英語になる', () => {
    assert.equal(canonicalThreatTag(OLD), NEW);
    assert.equal(canonicalThreatTag(NEW), NEW);
    assert.equal(canonicalThreatTag('ThreatFox: X (正規サービス上 — 要パス確認)'), withNote('ThreatFox: X', 'shared'));
    assert.equal(canonicalThreatTag('ThreatFox: X (改ざんされた正規サイト)'), withNote('ThreatFox: X', 'compromised'));
  });

  it('注記のないタグ・JSON・空の値は変えない', () => {
    for (const tag of ['Feodo C2 (Emotet/Dridex/TrickBot)', '{"kind":"lan"}', '', null, undefined]) {
      assert.equal(threatTagIn('ja', tag), tag);
      assert.equal(screenText('en', tag), tag);
    }
  });

  it('画面は、保存された言語に関係なく、読む人の言語で出す', () => {
    for (const tag of [OLD, NEW, 'ThreatFox: X (正規サービス上 — 要パス確認)', 'ThreatFox: X (改ざんされた正規サイト)']) {
      assert.equal(screenText('en', tag), threatTagIn('en', tag));
      assert.equal(screenText('ja', tag), threatTagIn('ja', tag));
      assert.doesNotMatch(screenText('en', tag), JAPANESE);
      assert.match(screenText('ja', tag), JAPANESE);
    }
  });

  it('MCPは以前の行も英語で返す', () => {
    assert.equal(alertFromLogRow({ type: 'threat', threatTag: OLD }).detail, NEW);
  });
});

describe('threat tag notes in Slack', () => {
  let sent;
  const entry = {
    src: '192.0.2.10', dst: '198.51.100.7', dstHost: 'files.example.net', dport: 443, proto: 'tcp', lastSeen: Date.now(),
    threat: { source: 'urlhaus', tag: NEW, confidence: 'low' },
  };
  beforeEach(() => {
    sent = [];
    notifier._setHttpPost(async (...args) => { sent.push(JSON.stringify(args)); return { ok: true }; });
  });
  afterEach(() => {
    notifier.setThreatHistoryLoader(null);
    notifier.configure({ enabled: false, token: '', userId: '', language: 'ja' });
  });

  for (const [lang, words] of [['en', 'legitimate service — check the URL path'], ['ja', '正規サービス — 要パス確認']]) {
    it(`${lang} の通知はその言語の注記になる`, async () => {
      notifier.configure({ enabled: true, token: 'xoxb-x', userId: 'U01', language: lang });
      notifier.setThreatHistoryLoader(() => []);
      await notifier.notify({ ...entry, src: `192.0.2.${lang === 'en' ? 11 : 12}` });
      assert.ok(sent.some(body => body.includes(words)), sent.join('\n'));
    });
  }

  it('更新前に日本語で記録された一致を、更新後にもう一度知らせない', async () => {
    notifier.configure({ enabled: true, token: 'xoxb-x', userId: 'U01', language: 'en' });
    notifier.setThreatHistoryLoader(() => [{
      src: entry.src, threatSource: 'urlhaus', threatConfidence: 'low', threatTag: OLD, detectedAt: Date.now() - 3_600_000,
    }]);
    assert.equal(await notifier.notify(entry), false);
    assert.equal(sent.length, 0);
  });
});
